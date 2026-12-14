/**
 * api.ts — the panel's REST API. Everything under /api requires login,
 * except POST /api/auth/login and GET /api/health.
 */
import type { Express, NextFunction, Request, Response } from 'express';
import { LOG_ONLY } from '../config.js';
import {
  addCommentReply, addMessage, createSession, deleteSession, getComment, getConversation, getHumanQueueForSender,
  getLastInbound, getMessages, getSetting, getStore, getStoreInfo, listComments, listConversations, listOrders,
  listProducts, messageExistsByMid, replaceProducts, resolveHuman, setConversationMode, setSetting, setStoreInfo,
  updateOrderStatus, verifyStorePassword,
} from '../db.js';
import { agentStopped, isDryRun, resolveIgId, resolveToken } from '../core/account.js';
import { exportPack } from '../core/store-pack.js';
import { renderEvalPage, startModelComparison } from '../eval/model-compare.js';
import { COUNTRIES, isCountryCode } from '../core/countries.js';
import { getStoreProfile } from '../core/store-profile.js';
import { getLlmStats } from '../agent/llm.js';
import { sendDirectMessage, sendPublicCommentReply } from '../channels/instagram.js';
import { fetchLiveThreadMessages } from '../meta.js';
import { META_API_VERSION, META_GRAPH_BASE } from '../config.js';
import { refreshStoreToken, refreshTokensIfNeeded } from '../token-refresh.js';
import { getDashboard } from '../services/dashboard.js';
import { renderPanel } from '../panel.js';
import { clearSessionCookie, parseSessionCookie, requireAuth, setSessionCookie, type AuthedRequest } from './auth.js';
import { CONNECTION_ID, commentView, connectionView, conversationView, messageView, orderView, productView } from './views.js';

export function registerApiRoutes(app: Express): void {
  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({ ok: true, service: 'instagram-sales-system-v2', log_only: isDryRun(), store: getStore()?.name ?? null });
  });

  // Legacy server panel — behind login since the LLM upgrade (gap review
  // G18): it shows orders, customer names/phones and the human queue, so
  // it must not be public. Logged-out browsers get a JSON 401 (same as
  // /api/*); the React panel at / is the normal login path.
  app.get('/panel', requireAuth, (_req: Request, res: Response) => {
    res.status(200).send(renderPanel());
  });

  // ---------------------------------------------------------------------------
  // Auth endpoints
  // ---------------------------------------------------------------------------
  // Login brute-force guard (gap review G18): 5 failed logins from one
  // IP block it for 15 minutes. In-memory only — a restart clears it,
  // which fails open rather than locking a real owner out.
  const loginFails = new Map<string, { count: number; blockedUntil: number }>();

  app.post('/api/auth/login', (req: Request, res: Response) => {
    const key = req.ip ?? 'unknown';
    const fail = loginFails.get(key);
    if (fail && fail.blockedUntil > Date.now()) {
      res.status(429).json({ error: 'too_many_attempts', message: 'Too many failed logins — try again in 15 minutes.' });
      return;
    }
    const { password } = req.body ?? {};
    if (typeof password !== 'string' || !verifyStorePassword(password)) {
      const cur = loginFails.get(key) ?? { count: 0, blockedUntil: 0 };
      cur.count += 1;
      if (cur.count >= 5) cur.blockedUntil = Date.now() + 15 * 60 * 1000;
      loginFails.set(key, cur);
      res.status(401).json({ error: 'invalid_password', message: 'Wrong password.' });
      return;
    }
    loginFails.delete(key);
    const store = getStore();
    const { token } = createSession(store.id);
    setSessionCookie(res, token);
    res.json({ ok: true, store: { name: store.name, username: store.username }, user: { name: store.name } });
  });

  app.post('/api/auth/logout', requireAuth, (req: AuthedRequest, res: Response) => {
    const token = parseSessionCookie(req);
    if (token) deleteSession(token);
    clearSessionCookie(res);
    res.json({ ok: true });
  });

  app.get('/api/auth/me', requireAuth, (req: AuthedRequest, res: Response) => {
    const store = req.store ?? getStore();
    res.json({ store: { name: store.name, username: store.username }, user: { name: store.name } });
  });

  // All other /api/* endpoints require auth.
  app.use('/api', (req: AuthedRequest, res: Response, next: NextFunction) => {
    if (req.method === 'POST' && req.path === '/auth/login') return next();
    return requireAuth(req, res, next);
  });

  // Dashboard numbers — all from the DB. ?days=7|30 limits the period (default: all time).
  app.get('/api/stats', (req: Request, res: Response) => {
    const days = Number(req.query.days ?? 0);
    const since = Number.isFinite(days) && days > 0 ? new Date(Date.now() - days * 86400000).toISOString() : undefined;
    const chartDays = days > 0 ? Math.min(Math.round(days), 90) : 30;
    const profile = getStoreProfile();
    const d = getDashboard(since, chartDays);
    res.json({
      ok: true, ...d, days: days > 0 ? days : null, llm: getLlmStats(), agentStopped: agentStopped(), testMode: isDryRun(),
      currency: profile.currency, country: profile.country, storeName: profile.name,
    });
  });

  // Human queue — the owner marks an item done from the dashboard.
  app.post('/api/human/:id/resolve', (req: Request, res: Response) => {
    if (!resolveHuman(req.params.id)) {
      res.status(404).json({ error: 'not_found', message: 'Item not found.' });
      return;
    }
    res.json({ ok: true });
  });

  // --- Conversations ---------------------------------------------------------
  app.get('/api/conversations', (_req: Request, res: Response) => {
    res.json({ conversations: listConversations().map(conversationView) });
  });

  app.get('/api/conversations/:id', async (req: Request, res: Response) => {
    const conv = getConversation(req.params.id);
    if (!conv) {
      res.status(404).json({ error: 'not_found', message: 'Conversation not found.' });
      return;
    }
    // Hybrid merge: pull the thread's latest messages live from Meta and
    // merge anything missing into the DB (fills gaps like owner replies
    // sent from the phone app). Read-only, short timeout; a Meta failure
    // only logs a warning — the DB thread is always returned.
    const token = resolveToken();
    const igId = resolveIgId();
    if (token && igId) {
      try {
        const live = await fetchLiveThreadMessages({
          base: META_GRAPH_BASE, version: META_API_VERSION, token, igId, senderId: conv.sender_id,
        });
        let merged = 0;
        for (const m of live) {
          if (m.mid && messageExistsByMid(m.mid)) continue;
          const isStore = m.fromId === igId;
          addMessage({
            conversationId: conv.id,
            senderId: m.fromId || conv.sender_id,
            direction: isStore ? 'outbound' : 'inbound',
            authorType: isStore ? 'human' : 'customer',
            text: m.text,
            externalId: m.mid,
            sentAt: m.createdAt,
          });
          merged++;
        }
        if (merged) console.log(`[live-merge] ${merged} new message(s) merged into conversation ${conv.id}`);
      } catch (err) {
        console.warn(`[live-merge] Meta fetch failed for ${conv.id} — returning DB data:`, (err as Error)?.message ?? err);
      }
    }
    const fresh = getConversation(req.params.id) ?? conv;
    res.json({ conversation: conversationView(fresh), messages: getMessages(conv.id).map((m) => messageView(m, fresh)) });
  });

  app.patch('/api/conversations/:id/mode', (req: Request, res: Response) => {
    const { mode } = req.body ?? {};
    if (!['ai', 'human', 'paused'].includes(mode)) {
      res.status(400).json({ error: 'invalid_mode', message: "mode must be 'ai', 'human' or 'paused'." });
      return;
    }
    const updated = setConversationMode(req.params.id, mode);
    if (!updated) {
      res.status(404).json({ error: 'not_found', message: 'Conversation not found.' });
      return;
    }
    res.json({ conversation: conversationView(updated) });
  });

  app.get('/api/conversations/:id/contact', (req: Request, res: Response) => {
    const conv = getConversation(req.params.id);
    if (!conv) {
      res.status(404).json({ error: 'not_found', message: 'Conversation not found.' });
      return;
    }
    const store = getStore();
    const notes = getHumanQueueForSender(conv.sender_id).map((h) => ({
      author: 'Store team',
      text: `${h.type}: ${h.text} — ${h.reason}`,
      at: h.created_at,
    }));
    res.json({
      name: conv.contact_name ?? conv.sender_id,
      platform: 'instagram',
      connectedAccount: `${store.name}${store.username ? ` · @${store.username}` : ''}`,
      lastActivity: conv.last_message_at,
      assignedOperator: null,
      status: conv.status,
      customFields: [],
      notes,
    });
  });

  app.post('/api/conversations/:id/messages', async (req: Request, res: Response) => {
    const conv = getConversation(req.params.id);
    if (!conv) {
      res.status(404).json({ error: 'not_found', message: 'Conversation not found.' });
      return;
    }
    const { text } = req.body ?? {};
    if (typeof text !== 'string' || !text.trim()) {
      res.status(400).json({ error: 'invalid_message', message: 'text is required.' });
      return;
    }
    // 24-hour messaging window: Meta only allows free-form replies within
    // 24h of the customer's last message.
    const lastInbound = getLastInbound(conv.id);
    if (!lastInbound) {
      res.status(400).json({ error: 'no_inbound_message', message: 'This conversation has no customer message yet — the store can only reply after the customer messages first.' });
      return;
    }
    const ageMs = Date.now() - new Date(lastInbound.created_at).getTime();
    if (ageMs > 24 * 60 * 60 * 1000) {
      res.status(403).json({
        error: 'outside_24h_window',
        message: `The customer's last message was ${Math.round(ageMs / 3600000)}h ago — Meta only allows replies within 24 hours. Ask the customer to message again, or reply from the Instagram app.`,
      });
      return;
    }
    const sent = await sendDirectMessage(conv.sender_id, text.trim());
    if (!sent) {
      res.status(502).json({ error: 'meta_send_failed', message: 'Meta rejected the message. Check the connection and try again.' });
      return;
    }
    const stored = addMessage({
      conversationId: conv.id, senderId: resolveIgId() || 'store', direction: 'outbound',
      authorType: 'human', text: text.trim(),
    });
    res.json({ message: messageView(stored, conv) });
  });

  // --- Connections -----------------------------------------------------------
  app.get('/api/connections', (_req: Request, res: Response) => {
    // Opportunistic token renewal: Render free sleeps, so the 24h interval
    // alone is not reliable. This is fire-and-forget and only calls Meta
    // when a token is actually due (60-min cooldown) — it never slows the read.
    void refreshTokensIfNeeded({ base: META_GRAPH_BASE, opportunistic: true }).catch(() => {});
    res.json({ connections: [connectionView()] });
  });

  // Manual token refresh — the panel's "Refresh now" button. Auth required
  // (global /api guard). Only the 24h minimum-age rule applies here.
  app.post('/api/connections/:id/refresh-token', async (req: Request, res: Response) => {
    if (req.params.id !== CONNECTION_ID) {
      res.status(404).json({ ok: false, error: 'not_found', message: 'Connection not found.' });
      return;
    }
    const store = getStore();
    const outcome = await refreshStoreToken(store, { base: META_GRAPH_BASE, force: true });
    if (outcome.status === 'refreshed') {
      res.json({ ok: true, expiresAt: outcome.expiresAt, daysLeft: outcome.daysLeft });
      return;
    }
    if (outcome.status === 'too_soon') {
      res.json({ ok: false, error: 'too_soon', message: 'Token was renewed recently — Meta only allows a refresh 24h after the last one. Try again later.' });
      return;
    }
    if (outcome.status === 'expired') {
      res.status(400).json({ ok: false, error: 'token_expired', message: 'Token expired — reconnect Instagram.' });
      return;
    }
    if (outcome.status === 'no_token') {
      res.status(400).json({ ok: false, error: 'not_connected', message: 'Instagram is not connected yet — use Connect Instagram first.' });
      return;
    }
    res.status(502).json({ ok: false, error: 'refresh_failed', message: 'Token refresh failed — try again later.' });
  });

  app.patch('/api/connections/:id/capability', (req: Request, res: Response) => {
    if (req.params.id !== CONNECTION_ID) {
      res.status(404).json({ error: 'not_found', message: 'Connection not found.' });
      return;
    }
    const { capability, enabled } = req.body ?? {};
    if (!['messages', 'comments'].includes(capability) || typeof enabled !== 'boolean') {
      res.status(400).json({ error: 'invalid_capability', message: "capability must be 'messages' or 'comments' and enabled must be a boolean." });
      return;
    }
    setSetting(`capability_${capability}`, enabled ? '1' : '0');
    res.json({ connection: connectionView() });
  });

  app.post('/api/connections/:id/comments/:commentId/replies', async (req: Request, res: Response) => {
    if (req.params.id !== CONNECTION_ID) {
      res.status(404).json({ error: 'not_found', message: 'Connection not found.' });
      return;
    }
    const comment = getComment(req.params.commentId);
    if (!comment) {
      res.status(404).json({ error: 'not_found', message: 'Comment not found.' });
      return;
    }
    const { message } = req.body ?? {};
    if (typeof message !== 'string' || !message.trim()) {
      res.status(400).json({ error: 'invalid_message', message: 'message is required.' });
      return;
    }
    const sent = await sendPublicCommentReply(comment.id, message.trim());
    if (!sent) {
      res.status(502).json({ error: 'meta_send_failed', message: 'Meta rejected the reply. Check the connection and try again.' });
      return;
    }
    const store = getStore();
    const updated = addCommentReply(comment.id, { author: store.name, text: message.trim(), at: new Date().toISOString(), ai: false }, 'human_replied');
    res.json({ ok: true, comment: updated ? commentView(updated) : commentView(comment) });
  });

  // --- Comments --------------------------------------------------------------
  app.get('/api/comments', (_req: Request, res: Response) => {
    res.json({ comments: listComments().map(commentView) });
  });

  // --- Sources (honest, derived from real state — never fake counts) ---------
  app.get('/api/sources', (_req: Request, res: Response) => {
    const sheetsImported = getSetting('sheets_imported', '0') === '1';
    const sheetsLastSync = getSetting('sheets_last_sync', '') || null;
    const csvImported = getSetting('csv_imported', '0') === '1';
    const csvFileName = getSetting('csv_file_name', '') || null;
    const info = getStoreInfo();
    const infoFields = ['delivery', 'returns', 'payment', 'hours', 'about'].filter((k) => typeof info[k] === 'string' && info[k].trim());
    const productCount = listProducts().length;
    res.json({
      sources: [
        {
          id: 'src-sheets', type: 'google_sheets', name: 'Product sheet',
          state: sheetsImported ? 'ready' : 'needs_setup',
          detail: sheetsImported
            ? `Product data imported from Google Sheets${sheetsLastSync ? ` — last sync ${sheetsLastSync}` : ''}.`
            : 'No Google Sheet has been imported yet. Products are edited in the panel.',
          lastSync: sheetsLastSync,
          recordsSynced: sheetsImported ? productCount : null,
          actionNeeded: sheetsImported ? null : 'Import a Google Sheet (or a CSV) to sync your product catalog.',
        },
        {
          id: 'src-csv', type: 'file', name: 'CSV upload',
          state: csvImported ? 'ready' : 'needs_setup',
          detail: csvImported ? `CSV file imported${csvFileName ? `: ${csvFileName}` : ''}.` : 'No CSV file has been uploaded yet.',
          lastSync: null,
          recordsSynced: csvImported ? productCount : null,
          actionNeeded: csvImported ? null : 'Upload a CSV of products to replace the catalog.',
          fileName: csvFileName,
        },
        {
          id: 'src-docs', type: 'documents', name: 'Store info',
          state: infoFields.length > 0 ? 'ready' : 'needs_setup',
          detail: infoFields.length > 0
            ? `Store info is set (${infoFields.join(', ')}). The agent answers delivery, returns and payment questions from it.`
            : 'Store info is empty — fill in delivery, returns and payment in the panel.',
          lastSync: null,
          recordsSynced: infoFields.length,
          actionNeeded: infoFields.length > 0 ? null : 'Fill in the Store info box in the panel.',
        },
      ],
    });
  });

  // --- Orders / products / store info ---------------------------------------
  app.get('/api/orders', (_req: Request, res: Response) => {
    res.json({ orders: listOrders().map(orderView) });
  });

  /** The store updates an order's status in the panel (new → confirmed →
   *  shipped → delivered, or cancelled / refused / needs_review / abandoned);
   *  the agent answers "where is my order?" from the DB. */
  const ORDER_STATUSES = ['new', 'confirmed', 'shipped', 'delivered', 'cancelled', 'refused', 'needs_review', 'needs_human', 'abandoned'] as const;
  app.patch('/api/orders/:id/status', (req: Request, res: Response) => {
    const { status } = req.body ?? {};
    if (typeof status !== 'string' || !(ORDER_STATUSES as readonly string[]).includes(status)) {
      res.status(400).json({ error: 'invalid_status', message: `status must be one of: ${ORDER_STATUSES.join(', ')}.` });
      return;
    }
    const row = updateOrderStatus(req.params.id, status);
    if (!row) {
      res.status(404).json({ error: 'not_found', message: 'Order not found.' });
      return;
    }
    res.json({ order: orderView(row) });
  });

  app.get('/api/products', (_req: Request, res: Response) => {
    res.json({ products: listProducts().map(productView) });
  });

  app.put('/api/products', (req: Request, res: Response) => {
    const raw = Array.isArray(req.body) ? req.body : req.body?.products;
    if (!Array.isArray(raw)) {
      res.status(400).json({ error: 'invalid_products', message: 'Body must be {products: [...]}.' });
      return;
    }
    const cleaned: {
      id: string; name: string; name_en?: string | null; name_ar?: string | null; name_fr?: string | null;
      price: number; currency: string; sizes?: string[]; stock?: Record<string, number>;
      fabric_en?: string | null; fabric_ar?: string | null; raw?: any;
    }[] = [];
    for (const [i, p] of raw.entries()) {
      const name = p?.name ?? p?.name_en;
      const price = p?.price ?? p?.price_sar ?? p?.price_mad;
      const currency = p?.currency ?? 'SAR';
      if (typeof name !== 'string' || !name.trim()) {
        res.status(400).json({ error: 'invalid_product', message: `Product ${i}: name is required.` });
        return;
      }
      if (typeof price !== 'number' || !Number.isFinite(price) || price <= 0) {
        res.status(400).json({ error: 'invalid_product', message: `Product ${i} (${name}): price must be a number greater than 0.` });
        return;
      }
      if (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency.trim().toUpperCase())) {
        res.status(400).json({ error: 'invalid_product', message: `Product ${i} (${name}): currency must be a 3-letter code like SAR or MAD.` });
        return;
      }
      const id = typeof p?.id === 'string' && p.id.trim()
        ? p.id.trim()
        : `prod-${name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || i}`;
      // Stock may be a plain number (total stock — what the panel table edits)
      // or a per-size object. A number is stored as-is; the reply logic
      // expands it to every size. Anything else becomes {} (not tracked).
      const stock = typeof p?.stock === 'number' ? p.stock : (p?.stock && typeof p.stock === 'object' ? p.stock : {});
      cleaned.push({
        id, name: name.trim(), name_en: p?.name_en ?? name.trim(), name_ar: p?.name_ar ?? null,
        name_fr: p?.name_fr ?? null, price, currency: currency.trim().toUpperCase(),
        sizes: Array.isArray(p?.sizes) ? p.sizes : [], stock,
        fabric_en: p?.fabric_en ?? null, fabric_ar: p?.fabric_ar ?? null, raw: p,
      });
    }
    res.json({ products: replaceProducts(cleaned).map(productView) });
  });

  app.get('/api/store-info', (_req: Request, res: Response) => {
    res.json({ storeInfo: getStoreInfo() });
  });

  app.put('/api/store-info', (req: Request, res: Response) => {
    const raw = req.body?.storeInfo ?? req.body;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      res.status(400).json({ error: 'invalid_store_info', message: 'Body must be {storeInfo: {delivery, returns, payment, hours, about}}.' });
      return;
    }
    const info = { ...(raw as Record<string, any>) };
    if (info.country !== undefined && info.country !== '' && !isCountryCode(info.country)) {
      res.status(400).json({ error: 'invalid_country', message: `country must be one of: ${Object.keys(COUNTRIES).join(', ')}.` });
      return;
    }
    if (typeof info.currency === 'string') info.currency = info.currency.trim().toUpperCase();
    res.json({ storeInfo: setStoreInfo(info) });
  });

  // The whole store setup as one file (save it as stores/<name>.json and
  // set STORE_PACK=<name> on Render so it survives restarts).
  // Model comparison (eval): same Darija/French test chats through 3 models,
  // side by side. Behind login (all /api is). Runs in the background.
  app.get('/api/eval', (_req: Request, res: Response) => {
    res.status(200).type('html').send(renderEvalPage());
  });
  app.post('/api/eval/run', (_req: Request, res: Response) => {
    const r = startModelComparison();
    if (!r.started) {
      res.status(409).type('html').send(`<p>Not started: ${r.reason}. <a href="/api/eval">Back</a></p>`);
      return;
    }
    res.redirect(303, '/api/eval');
  });

  app.get('/api/store-pack', (_req: Request, res: Response) => {
    res.setHeader('Content-Disposition', 'attachment; filename="store-pack.json"');
    res.json(exportPack());
  });

  app.get('/api/countries', (_req: Request, res: Response) => {
    res.json({ countries: Object.values(COUNTRIES).map((c) => ({ code: c.code, name_en: c.name_en, name_ar: c.name_ar, currency: c.currency, dial: c.dial })) });
  });

  // --- Agent kill switch + test mode ----------------------------------------
  app.post('/api/agent/stop', (_req: Request, res: Response) => {
    setSetting('agent_stopped', '1');
    console.log('[agent] STOPPED by operator — webhooks will be recorded but not auto-replied to.');
    res.json({ agentStopped: true });
  });

  app.post('/api/agent/start', (_req: Request, res: Response) => {
    setSetting('agent_stopped', '0');
    console.log('[agent] STARTED by operator — auto-replies resumed.');
    res.json({ agentStopped: false });
  });

  app.get('/api/agent/test-mode', (_req: Request, res: Response) => {
    res.json({ testMode: getSetting('test_mode', '1') === '1' });
  });

  app.put('/api/agent/test-mode', (req: Request, res: Response) => {
    const { testMode } = req.body ?? {};
    if (typeof testMode !== 'boolean') {
      res.status(400).json({ error: 'invalid_test_mode', message: 'testMode must be a boolean.' });
      return;
    }
    setSetting('test_mode', testMode ? '1' : '0');
    console.log(`[agent] testMode set to ${testMode} (effective dry-run is ${isDryRun()}).`);
    res.json({ testMode, logOnlyEnv: LOG_ONLY, dryRun: isDryRun() });
  });
}
