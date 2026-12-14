/**
 * Instagram Sales Agent — Comment → DM → Order, for any store in the Arab world.
 *
 * Architecture (each layer only depends on the ones below it):
 *
 *   http/        Express routes: webhook gateway, panel API, OAuth, auth
 *   pipeline/    webhook inbox (durable) → comments.ts / dm.ts (debounce)
 *   agent/       rules.ts (deterministic sales flow) → llm.ts (fallback only)
 *   channels/    instagram.ts — every write to Meta (dry-run gated, retried)
 *   services/    dashboard.ts — numbers for the panel
 *   core/        account, catalog, store profile, countries, human queue, context
 *   db.ts        the ONLY module that runs SQL (SQLite; backed up by Litestream)
 *
 * Patterns: Repository (db.ts), Pipeline + Chain of Responsibility (rules
 * intercepts), State Machine (order drafts), Outbox/Inbox (webhook_events),
 * Debounce, Retry with backoff, Circuit-style fail-safe to the human queue.
 */
import fs from 'node:fs';
import path from 'node:path';
import express, { type Request, type Response } from 'express';
import { ABANDONED_SWEEP_MS, IG_ID, META_GRAPH_BASE, PORT, PROJECT_ROOT, logConfigWarnings } from './config.js';
import { getSetting, initDb } from './db.js';
import { getStoreProfile } from './core/store-profile.js';
import { loadStorePackOnBoot } from './core/store-pack.js';
import { getStats } from './services/dashboard.js';
import { recoverPendingBursts, sweepAbandonedDrafts } from './pipeline/dm.js';
import { recoverPendingWebhookEvents, registerWebhookRoutes } from './pipeline/webhook-inbox.js';
import { startModelComparison } from './eval/model-compare.js';
import { refreshAccountName } from './core/posts.js';
import { registerApiRoutes } from './http/api.js';
import { registerOAuthRoutes } from './http/oauth.js';
import { refreshTokensIfNeeded } from './token-refresh.js';

logConfigWarnings();
initDb({ igId: IG_ID });
loadStorePackOnBoot();

const app = express();
app.set('trust proxy', true);
app.use(express.json({
  limit: '2mb',
  verify: (req: any, _res, buf) => {
    req.rawBody = buf; // signature check needs the exact bytes
  },
}));

registerApiRoutes(app);
registerOAuthRoutes(app);
registerWebhookRoutes(app);

// The React panel (frontend/dist), same origin as /api.
const frontendDist = path.join(PROJECT_ROOT, 'frontend', 'dist');
if (fs.existsSync(path.join(frontendDist, 'index.html'))) {
  console.log('[server] Serving frontend from frontend/dist');
  app.use(express.static(frontendDist, { index: 'index.html', maxAge: '1h' }));
  app.get('*', (req: Request, res: Response) => {
    if (req.path.startsWith('/api') || req.path.startsWith('/webhook') || req.path === '/panel') {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    res.sendFile(path.join(frontendDist, 'index.html'));
  });
} else {
  console.log('[server] frontend/dist not found — API-only mode.');
  app.get('*', (req: Request, res: Response) => {
    if (req.path.startsWith('/api')) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    res.status(404).send('Frontend not built yet — API is running.');
  });
}

function every(ms: number, job: () => Promise<unknown>): void {
  void job().catch(() => {});
  setInterval(() => void job().catch(() => {}), ms).unref?.();
}

app.listen(PORT, () => {
  // Recovery first: nothing a crash left behind is lost.
  void recoverPendingWebhookEvents().catch((err) => console.error('[inbox] Recovery failed:', err));
  void recoverPendingBursts().catch((err) => console.error('[debounce] Burst recovery failed:', err));
  void refreshAccountName(); // shop name = the connected Instagram account's name
  // RUN_EVAL_ON_START=true: run the model comparison once after boot (results in
  // the logs as [eval] lines and on /api/eval). Costs a few cents per run, and
  // a free-plan service reruns it on every wake, so remove the setting after.
  if (process.env.RUN_EVAL_ON_START === 'true') {
    setTimeout(() => {
      const r = startModelComparison();
      console.log(`[eval] auto-start: ${r.started ? 'started' : `not started (${r.reason})`}`);
    }, 5000);
  }
  every(ABANDONED_SWEEP_MS, sweepAbandonedDrafts);
  every(24 * 60 * 60 * 1000, () => refreshTokensIfNeeded({ base: META_GRAPH_BASE }));
  const stats = getStats();
  const profile = getStoreProfile();
  console.log(`[server] Instagram sales agent listening on http://localhost:${PORT}`);
  console.log(`[server] Webhook: GET/POST http://localhost:${PORT}/webhook`);
  console.log(
    `[server] Store: ${profile.name} (${profile.country.name_en}, ${profile.currency}) — testMode=${getSetting('test_mode', '1') === '1'} — ${stats.commentsHandled} comments, ${stats.dmsStarted} DMs, ${stats.ordersTaken} orders`,
  );
});
