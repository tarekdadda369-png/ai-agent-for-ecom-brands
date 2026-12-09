/**
 * token-refresh.ts — automatic Instagram long-lived token renewal.
 *
 * Why: an Instagram long-lived User token lasts 60 days and, once it
 * expires, it CANNOT be refreshed — the store must log in again. If
 * nobody notices, the store silently stops receiving DMs. So the server
 * renews tokens by itself; no human has to remember anything.
 *
 * How (Meta rules, verified against Meta docs 2026-12-08):
 * - GET {META_GRAPH_BASE}/refresh_access_token?grant_type=ig_refresh_token
 *   &access_token={token} — no version prefix on this endpoint.
 * - The token must be at least 24 hours old and not yet expired.
 * - The response returns a new access_token + expires_in (about 60 days).
 *   Each refresh restarts the 60 days. expires_in is read from the
 *   response, never hard-coded.
 *
 * When we refresh (per store):
 * - Token age >= 24h AND (age > 7 days OR expiring within 14 days).
 *   Refreshing a token older than 7 days keeps every token at least
 *   53 days from expiry, so a missed week or two does no harm.
 * - Expired tokens are NEVER refreshed (Meta can't) — the connection is
 *   marked not ready with a "reconnect Instagram" note instead.
 *
 * Triggers: once at server startup, every 24h (in-process interval),
 * and opportunistically on every GET /api/connections read (cheap —
 * it only calls Meta when a token is actually due; a 60-minute
 * cooldown stops repeated attempts after a transient failure).
 * Render free sleeps, so the interval alone is not reliable — the
 * startup + opportunistic triggers are what actually cover it.
 *
 * Never logs token values. Read-only Meta call — safe in any mode.
 */
import { decryptToken, encryptToken } from './crypto.js';
import { getStore, saveConnection, updateConnectionStatus, type StoreRow } from './db.js';

export const TOKEN_MIN_AGE_MS = 24 * 60 * 60 * 1000; // Meta: token must be 24h+ old to refresh
export const TOKEN_REFRESH_AFTER_MS = 7 * 24 * 60 * 60 * 1000; // refresh once older than 7 days
export const TOKEN_EXPIRING_SOON_MS = 14 * 24 * 60 * 60 * 1000; // ...or expiring within 14 days
export const TOKEN_LIFETIME_MS = 60 * 24 * 60 * 60 * 1000; // fallback estimate ONLY (real expiry comes from expires_in)

const REFRESH_TIMEOUT_MS = 10000;
const OPPORTUNISTIC_COOLDOWN_MS = 60 * 60 * 1000; // don't re-attempt more than hourly on reads

/** Whole days until the stored token expires. Negative = expired, null = unknown. */
export function tokenDaysLeft(store: Pick<StoreRow, 'token_expires_at'> | null | undefined): number | null {
  if (!store?.token_expires_at) return null;
  const ms = new Date(store.token_expires_at).getTime() - Date.now();
  if (Number.isNaN(ms)) return null;
  return Math.floor(ms / 86400000);
}

/** How old the current token is, in ms. Uses token_refreshed_at when known;
 * otherwise estimates from token_expires_at assuming a 60-day lifetime. */
export function tokenAgeMs(store: Pick<StoreRow, 'token_expires_at' | 'token_refreshed_at'> | null | undefined): number | null {
  if (!store) return null;
  if (store.token_refreshed_at) {
    const ms = Date.now() - new Date(store.token_refreshed_at).getTime();
    return Number.isNaN(ms) ? null : ms;
  }
  if (store.token_expires_at) {
    const remaining = new Date(store.token_expires_at).getTime() - Date.now();
    if (Number.isNaN(remaining)) return null;
    return TOKEN_LIFETIME_MS - remaining;
  }
  return null;
}

export type RefreshOutcome =
  | { status: 'refreshed'; expiresAt: string; daysLeft: number }
  | { status: 'too_soon'; ageMs: number }
  | { status: 'not_due' }
  | { status: 'expired' }
  | { status: 'no_token' }
  | { status: 'failed'; error: string };

function metaBase(opts?: { base?: string }): string {
  return (opts?.base ?? process.env.META_GRAPH_BASE ?? 'https://graph.instagram.com').replace(/\/$/, '');
}

function isExpiredTokenError(body: any): boolean {
  const err = body?.error;
  if (!err) return false;
  if (err.code === 190) return true;
  const msg = `${err.message ?? ''} ${err.error_user_title ?? ''}`.toLowerCase();
  return msg.includes('expired') || msg.includes('invalid oauth') || msg.includes('session has expired');
}

/**
 * Refresh one store's token. `force` (manual endpoint) skips the
 * "older than 7 days / expiring soon" rule but still enforces the 24h
 * minimum age and the expired-token rule.
 */
export async function refreshStoreToken(
  store: StoreRow,
  opts?: { base?: string; force?: boolean },
): Promise<RefreshOutcome> {
  const plain = decryptToken(store.access_token_enc);
  if (!plain) return { status: 'no_token' };
  const daysLeft = tokenDaysLeft(store);
  if (daysLeft !== null && daysLeft < 0) {
    // Expired tokens cannot be refreshed — mark it, don't hammer Meta.
    updateConnectionStatus({ ready: false, note: 'Token expired — reconnect Instagram.' });
    console.warn(`[token-refresh] Token for store ${store.id} is expired — marked not ready, reconnect needed.`);
    return { status: 'expired' };
  }
  const age = tokenAgeMs(store);
  if (age === null) {
    console.warn(`[token-refresh] Store ${store.id}: token age unknown (no expiry on file) — skipping refresh.`);
    return { status: 'failed', error: 'unknown_token_age' };
  }
  if (age < TOKEN_MIN_AGE_MS) return { status: 'too_soon', ageMs: age };
  if (!opts?.force) {
    const expiringSoon = daysLeft !== null && daysLeft * 86400000 <= TOKEN_EXPIRING_SOON_MS;
    if (age <= TOKEN_REFRESH_AFTER_MS && !expiringSoon) return { status: 'not_due' };
  }
  const url = `${metaBase(opts)}/refresh_access_token?${new URLSearchParams({
    grant_type: 'ig_refresh_token',
    access_token: plain,
  })}`;
  let res: Response;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS) });
  } catch (err) {
    lastFailedAttemptAt = Date.now();
    console.warn('[token-refresh] Refresh request failed (network/timeout):', (err as Error)?.message ?? err);
    return { status: 'failed', error: 'network_error' };
  }
  let body: any = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  if (!res.ok || !body?.access_token || typeof body.expires_in !== 'number') {
    if (body && isExpiredTokenError(body)) {
      updateConnectionStatus({ ready: false, note: 'Token expired — reconnect Instagram.' });
      console.warn(`[token-refresh] Meta says the token for store ${store.id} is expired/revoked — marked not ready, reconnect needed.`);
      return { status: 'expired' };
    }
    lastFailedAttemptAt = Date.now();
    console.warn('[token-refresh] Refresh failed:', res.status, body?.error?.message ?? 'unexpected response');
    return { status: 'failed', error: 'meta_error' };
  }
  const expiresAt = new Date(Date.now() + body.expires_in * 1000).toISOString();
  const enc = encryptToken(body.access_token);
  saveConnection({
    igId: store.ig_id ?? '',
    igUsername: store.ig_username ?? null,
    tokenEnc: enc ?? body.access_token,
    tokenEncrypted: !!enc,
    tokenExpiresAt: expiresAt,
    tokenRefreshedAt: new Date().toISOString(),
    ready: !!enc,
    note: enc ? null : 'Token stored unencrypted — set TOKEN_ENC_KEY and reconnect Instagram.',
  });
  if (!enc) console.warn('[token-refresh] TOKEN_ENC_KEY is not set — refreshed token stored UNENCRYPTED.');
  const newDaysLeft = Math.floor(body.expires_in / 86400);
  console.log(`[token-refresh] Token refreshed for store ${store.id} — new expiry in ${newDaysLeft} days.`);
  return { status: 'refreshed', expiresAt, daysLeft: newDaysLeft };
}

// --- Scheduled / opportunistic job ---------------------------------------

let refreshInFlight: Promise<RefreshOutcome[]> | null = null;
let lastFailedAttemptAt = 0;

/**
 * Refresh every store token that is due. Single store in v2, but written
 * as a loop so multi-store is just "load all stores" later.
 * `opportunistic` (GET /api/connections read) respects a 60-minute
 * cooldown so a transient failure is not retried on every page load.
 * Concurrent triggers share one in-flight run.
 */
export async function refreshTokensIfNeeded(opts?: { base?: string; opportunistic?: boolean }): Promise<RefreshOutcome[]> {
  if (opts?.opportunistic && Date.now() - lastFailedAttemptAt < OPPORTUNISTIC_COOLDOWN_MS) return [];
  if (refreshInFlight) return refreshInFlight;
  refreshInFlight = (async () => {
    const outcomes: RefreshOutcome[] = [];
    try {
      const store = getStore();
      if (!store?.access_token_enc) return outcomes; // no DB token (env fallback) — nothing to renew
      const daysLeft = tokenDaysLeft(store);
      if (daysLeft !== null && daysLeft < 0) {
        // Expired: mark not ready once, never attempt a refresh.
        if (store.connection_ready !== 0) {
          updateConnectionStatus({ ready: false, note: 'Token expired — reconnect Instagram.' });
          console.warn(`[token-refresh] Token for store ${store.id} expired — marked not ready, reconnect needed.`);
        }
        return outcomes;
      }
      const outcome = await refreshStoreToken(store, { base: opts?.base });
      outcomes.push(outcome);
    } catch (err) {
      console.warn('[token-refresh] Job error:', (err as Error)?.message ?? err);
    }
    return outcomes;
  })();
  try {
    return await refreshInFlight;
  } finally {
    refreshInFlight = null;
  }
}
