/**
 * instagram.ts — everything that WRITES to Meta (Instagram Graph API):
 * DMs, public comment replies, private replies, attachment downloads.
 *
 * Every write goes through the dry-run gate (panel test mode). Messages are
 * split on 1,000 BYTES (never mid-emoji). Transient failures retry 3x with
 * backoff; 400 / 24-hour-window errors never retry; a 429 waits once.
 */
import { META_API_VERSION, META_GRAPH_BASE } from '../config.js';
import { isDryRun, resolveIgId, resolveToken } from '../core/account.js';

export function splitMessage(text: string, maxBytes = 1000): string[] {
  const parts: string[] = [];
  let current = '';
  for (const line of text.split('\n')) {
    const candidate = current ? `${current}\n${line}` : line;
    if (Buffer.byteLength(candidate, 'utf8') <= maxBytes) {
      current = candidate;
      continue;
    }
    if (current) parts.push(current);
    let rest = line;
    while (Buffer.byteLength(rest, 'utf8') > maxBytes) {
      let cut = maxBytes;
      while (cut > 0 && Buffer.byteLength(rest.slice(0, cut), 'utf8') > maxBytes) cut--;
      parts.push(rest.slice(0, cut));
      rest = rest.slice(cut);
    }
    current = rest;
  }
  if (current) parts.push(current);
  return parts;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Send a DM. True when sent (or dry-run logged), false on a live failure. */
export async function sendDirectMessage(recipientId: string, text: string): Promise<boolean> {
  const igId = resolveIgId();
  const token = resolveToken();
  for (const part of splitMessage(text)) {
    if (isDryRun()) {
      console.log(`[DRY RUN] Would send to ${recipientId}: ${JSON.stringify(part)}`);
      continue;
    }
    if (!igId || !token) {
      console.error('[send] Missing IG account id or access token — cannot send. Connect Instagram in the panel.');
      return false;
    }
    const url = `${META_GRAPH_BASE}/${META_API_VERSION}/${igId}/messages`;
    let sent = false;
    let rateLimitedOnce = false;
    for (let attempt = 1; attempt <= 3 && !sent; attempt++) {
      let res: globalThis.Response | null = null;
      let body = '';
      try {
        res = await fetch(url, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ recipient: { id: recipientId }, message: { text: part } }),
          signal: AbortSignal.timeout(15000),
        });
        body = await res.text();
      } catch (err) {
        console.warn(`[send] attempt ${attempt}/3 to ${recipientId} failed (network):`, (err as Error)?.message ?? err);
      }
      if (res?.ok) {
        console.log('[send] Sent to', recipientId, '—', res.status);
        sent = true;
        break;
      }
      const status = res?.status ?? 0;
      const lower = body.toLowerCase();
      const is24h = lower.includes('24-hour') || lower.includes('24 hour') || lower.includes('outside of allowed window') || lower.includes('window');
      if (status === 429 && !rateLimitedOnce) {
        rateLimitedOnce = true;
        const retryAfter = Number(res?.headers?.get('retry-after') ?? 5);
        const waitMs = Math.min(Math.max(Number.isFinite(retryAfter) ? retryAfter * 1000 : 5000, 1000), 60000);
        console.warn(`[send] Meta rate-limited (429) — waiting ${waitMs}ms once, then retrying (not counted as an attempt).`);
        await sleep(waitMs);
        attempt--;
        continue;
      }
      if (status === 400 || is24h) {
        console.error(`[send] Meta send failed (not retrying — ${is24h ? '24-hour window, ' : ''}HTTP ${status}):`, body.slice(0, 300));
        return false;
      }
      if (attempt < 3) {
        console.log(`[send] attempt ${attempt}/3 to ${recipientId} failed (HTTP ${status}) — retrying...`);
        await sleep(500 * attempt);
      } else {
        console.error(`[send] Meta send failed after 3 attempts (HTTP ${status}):`, body.slice(0, 300));
        return false;
      }
    }
    if (!sent) return false;
  }
  return true;
}

async function postComment(kind: 'replies', commentId: string, text: string): Promise<boolean> {
  if (isDryRun()) {
    console.log(`[DRY RUN] Would post public reply to comment ${commentId}: ${JSON.stringify(text)}`);
    return true;
  }
  const token = resolveToken();
  if (!token) return false;
  try {
    const res = await fetch(`${META_GRAPH_BASE}/${META_API_VERSION}/${commentId}/${kind}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: text }),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) console.error(`[comment] ${kind} failed:`, res.status, (await res.text()).slice(0, 300));
    return res.ok;
  } catch (err) {
    console.error(`[comment] ${kind} failed (network):`, (err as Error)?.message ?? err);
    return false;
  }
}

export const sendPublicCommentReply = (commentId: string, text: string) => postComment('replies', commentId, text);

/**
 * Private reply = ONE DM to the commenter (Meta allows only one until they
 * answer). Instagram Login API: POST /{ig-id}/messages with
 * recipient.comment_id (the old /{comment}/private_replies is Facebook-Login
 * only and fails with "Unsupported post request"). Meta answers with the
 * commenter's DM id (recipient_id): that is the id their DMs will come from.
 */
export async function sendPrivateCommentReply(commentId: string, text: string): Promise<{ ok: boolean; recipientId: string | null }> {
  // One message only: keep it under the 1,000-byte limit.
  let body = text;
  while (Buffer.byteLength(body, 'utf8') > 1000) body = body.slice(0, -1);
  if (isDryRun()) {
    console.log(`[DRY RUN] Would send private reply to comment ${commentId}: ${JSON.stringify(body)}`);
    return { ok: true, recipientId: null };
  }
  const igId = resolveIgId();
  const token = resolveToken();
  if (!igId || !token) return { ok: false, recipientId: null };
  try {
    const res = await fetch(`${META_GRAPH_BASE}/${META_API_VERSION}/${igId}/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ recipient: { comment_id: commentId }, message: { text: body } }),
      signal: AbortSignal.timeout(15000),
    });
    const raw = await res.text();
    if (!res.ok) {
      console.error('[comment] private reply failed:', res.status, raw.slice(0, 300));
      return { ok: false, recipientId: null };
    }
    let recipientId: string | null = null;
    try { recipientId = JSON.parse(raw)?.recipient_id ?? null; } catch { /* keep null */ }
    console.log(`[comment] private reply sent to comment ${commentId}`);
    return { ok: true, recipientId };
  } catch (err) {
    console.error('[comment] private reply failed (network):', (err as Error)?.message ?? err);
    return { ok: false, recipientId: null };
  }
}

/** Download a Meta attachment (photo / voice). Bearer token first, then plain. Never logs the URL. */
export async function downloadAttachment(url: string): Promise<{ base64: string; mime: string } | null> {
  const token = resolveToken();
  const attempts: Record<string, string>[] = token ? [{ Authorization: `Bearer ${token}` }, {}] : [{}];
  for (const headers of attempts) {
    try {
      const res = await fetch(url, { headers, signal: AbortSignal.timeout(15000) });
      if (!res.ok) {
        console.warn(`[attachment] download failed (HTTP ${res.status}) — ${headers.Authorization ? 'retrying without token' : 'giving up'}.`);
        continue;
      }
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length === 0) continue;
      const mime = res.headers.get('content-type')?.split(';')[0]?.trim() || 'application/octet-stream';
      return { base64: buf.toString('base64'), mime };
    } catch (err) {
      console.warn('[attachment] download error:', (err as Error)?.message ?? err);
    }
  }
  return null;
}

/** "Seen" + "typing…" bubble while the agent prepares a reply. Best effort:
 *  one try, short timeout, never retried, never blocks the reply. */
export async function sendSenderAction(recipientId: string, action: 'mark_seen' | 'typing_on' | 'typing_off'): Promise<void> {
  if (isDryRun()) return;
  const igId = resolveIgId();
  const token = resolveToken();
  if (!igId || !token) return;
  try {
    await fetch(`${META_GRAPH_BASE}/${META_API_VERSION}/${igId}/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ recipient: { id: recipientId }, sender_action: action }),
      signal: AbortSignal.timeout(5000),
    });
  } catch {
    /* cosmetic only */
  }
}
