/**
 * webhook-inbox.ts — the Meta webhook gateway with a durable inbox.
 * Every raw event is SAVED before Meta gets its 200, then processed from
 * the saved record (retry x3, then the human queue). A crash can never lose
 * a customer message; the startup recovery re-processes leftovers.
 * Only events for THIS store's account(s) are processed.
 */
import type { Express, Request, Response } from 'express';
import { insertWebhookEvent, listPendingWebhookEvents, markWebhookEvent, type WebhookEventRow } from '../db.js';
import { ownAccountIds } from '../core/account.js';
import { flagHuman } from '../core/human.js';
import { verifySignature } from '../http/signature.js';
import { VERIFY_TOKEN } from '../config.js';
import { handleComment } from './comments.js';
import { handleDm } from './dm.js';

const WEBHOOK_MAX_ATTEMPTS = 3;
const WEBHOOK_RETRY_DELAYS_MS = [1000, 2000]; // after attempt 1, then 2

/** The old setImmediate body, extracted so the live path and the startup
 *  recovery job run the exact same code. Throws on failure (the caller
 *  counts the attempt and schedules the retry). */
async function processWebhookPayload(body: any): Promise<void> {
  const entries = Array.isArray(body?.entry) ? body.entry : [];
  for (const entry of entries) {
    const dmRecipient = entry?.messaging?.[0]?.recipient?.id;
    const own = ownAccountIds();
    if (own.size > 0 && dmRecipient && !own.has(dmRecipient)) {
      console.log(`[filter] Ignored: DM for different IG account ${dmRecipient} — this server is for ${[...own].join(', ')}`);
      continue;
    }
    const hasChanges = Array.isArray(entry?.changes) && entry.changes.length > 0;
    if (own.size > 0 && hasChanges && entry?.id && !own.has(entry.id)) {
      console.log(`[filter] Ignored: comment for different IG account ${entry.id} — this server is for ${[...own].join(', ')}`);
      continue;
    }
    const changes = Array.isArray(entry?.changes) ? entry.changes : [];
    for (const change of changes) {
      if (change?.field === 'comments' && change?.value) {
        await handleComment(change.value);
      } else if (change?.field) {
        console.log(`[filter] Ignored change field: ${change.field}`);
      }
    }
    if (changes.length > 0) continue;

    await handleDm(entry);
  }
}

function sendersFromPayload(body: any): { sender: string; text: string }[] {
  const out = new Map<string, string>();
  for (const entry of Array.isArray(body?.entry) ? body.entry : []) {
    const m = entry?.messaging?.[0];
    if (m?.sender?.id) out.set(m.sender.id, typeof m.message?.text === 'string' ? m.message.text : '');
    const c = entry?.changes?.[0]?.value;
    if (c?.from?.id) out.set(c.from.id, typeof c.text === 'string' ? c.text : '');
  }
  return [...out.entries()].map(([sender, text]) => ({ sender, text }));
}

/** Final failure: mark failed and flag every sender for a human. */
function failWebhookEvent(id: number, attempts: number, body: any | null, err: unknown): void {
  markWebhookEvent(id, 'failed', attempts);
  const senders = body ? sendersFromPayload(body) : [];
  if (senders.length === 0) {
    console.error(`[inbox] Webhook event ${id} FAILED after ${attempts} attempt(s) (no sender to flag):`, err);
    return;
  }
  for (const { sender, text } of senders) {
    flagHuman(sender, text || '(webhook event could not be processed)', 'other', 'webhook processing failed after 3 attempts — needs a human, nothing was lost');
  }
  console.error(`[inbox] Webhook event ${id} FAILED after ${attempts} attempts — flagged ${senders.length} sender(s) for a human.`);
}

/** Process one saved inbox record (live path and recovery share this). */
export async function processWebhookEventRecord(record: { id: number; raw_json: string; attempts: number }): Promise<void> {
  const attempts = record.attempts + 1;
  let body: any = null;
  try {
    body = JSON.parse(record.raw_json);
  } catch (err) {
    // Unparseable JSON can never succeed — fail immediately (no retries),
    // still logged and marked, never silently dropped.
    console.error(`[inbox] Webhook event ${record.id} has invalid JSON and can never be processed:`, (err as Error)?.message ?? err);
    return failWebhookEvent(record.id, attempts, null, err);
  }
  markWebhookEvent(record.id, 'processing', attempts);
  try {
    await processWebhookPayload(body);
  } catch (err) {
    console.error(`[inbox] Webhook event ${record.id} failed (attempt ${attempts}/${WEBHOOK_MAX_ATTEMPTS}):`, err);
    if (attempts >= WEBHOOK_MAX_ATTEMPTS) return failWebhookEvent(record.id, attempts, body, err);
    markWebhookEvent(record.id, 'received', attempts);
    const delay = WEBHOOK_RETRY_DELAYS_MS[attempts - 1] ?? 2000;
    const timer = setTimeout(() => {
      void processWebhookEventRecord({ id: record.id, raw_json: record.raw_json, attempts });
    }, delay);
    timer.unref?.();
    console.log(`[inbox] Webhook event ${record.id} will retry in ${delay}ms (attempt ${attempts + 1}/${WEBHOOK_MAX_ATTEMPTS}).`);
    return;
  }
  markWebhookEvent(record.id, 'done', attempts);
  console.log(`[inbox] Webhook event ${record.id} processed (attempt ${attempts}).`);
}

/** Startup recovery: re-process anything left in received/processing by
 *  a crash (or a retry timer that never fired). Runs once at boot. */
export async function recoverPendingWebhookEvents(): Promise<void> {
  let pending: WebhookEventRow[];
  try {
    pending = listPendingWebhookEvents();
  } catch (err) {
    console.warn('[inbox] Recovery: could not list pending webhook events:', err);
    return;
  }
  if (pending.length === 0) {
    console.log('[inbox] Recovery: no pending webhook events.');
    return;
  }
  console.log(`[inbox] Recovery: re-processing ${pending.length} pending webhook event(s) left in received/processing status.`);
  for (const row of pending) {
    try {
      await processWebhookEventRecord({ id: row.id, raw_json: row.raw_json, attempts: row.attempts });
    } catch (err) {
      console.error(`[inbox] Recovery: event ${row.id} threw while re-processing:`, err);
    }
  }
}

export function registerWebhookRoutes(app: Express): void {
  // Meta webhook verification (GET): Meta calls this once when you subscribe.
  app.get('/webhook', (req: Request, res: Response) => {
    const mode = req.query['hub.mode'];
    const token = req.query['hub.verify_token'];
    const challenge = req.query['hub.challenge'];
    if (mode === 'subscribe' && token === VERIFY_TOKEN) {
      console.log('[webhook] Verification OK — returning challenge.');
      res.status(200).send(challenge);
    } else {
      console.warn('[webhook] Verification failed: mode/token mismatch.');
      res.sendStatus(403);
    }
  });

  // Meta webhook receiver (POST): verify, SAVE the raw event to the inbox,
  // ack 200, then process from the saved record. The 200 comes only after
  // the save, so a crash between the ack and the processing can never lose
  // the message — the startup recovery job re-processes the saved record.
  app.post('/webhook', (req: Request, res: Response) => {
    if (!verifySignature(req)) {
      console.warn('[webhook] Invalid X-Hub-Signature-256 — rejected.');
      res.sendStatus(403);
      return;
    }
    const rawJson = JSON.stringify(req.body ?? {});
    let eventId: number;
    try {
      eventId = insertWebhookEvent(rawJson);
    } catch (err) {
      console.error('[inbox] Could not save webhook event — NOT acking (Meta will retry):', err);
      res.sendStatus(500);
      return;
    }
    res.status(200).send('EVENT_RECEIVED');
    setImmediate(() => {
      void processWebhookEventRecord({ id: eventId, raw_json: rawJson, attempts: 0 });
    });
  });
}
