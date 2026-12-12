/**
 * account.ts — which Instagram account this server speaks for, its token,
 * and the operator switches (test mode, agent stop).
 *
 * The OAuth-connected account saved in the DB always wins; the env vars
 * (IG_ID / PAGE_ACCESS_TOKEN) are only a fallback for a store connected by
 * hand. Webhook filters MUST use ownAccountIds(), never the env IG_ID alone:
 * after "Connect Instagram" the real account id lives only in the DB, and
 * filtering on the env id silently dropped every DM to the connected account.
 */
import { IG_ID, LOG_ONLY, PAGE_ACCESS_TOKEN } from '../config.js';
import { decryptToken } from '../crypto.js';
import { getSetting, getStore } from '../db.js';

export function resolveToken(): string {
  const store = getStore();
  if (store?.access_token_enc) {
    const plain = decryptToken(store.access_token_enc);
    if (plain) return plain;
  }
  return PAGE_ACCESS_TOKEN;
}

/** The account id used to SEND (connected account first, env fallback). */
export function resolveIgId(): string {
  return getStore()?.ig_id || IG_ID;
}

/** Every id that means "this store" (connected account + env fallback). */
export function ownAccountIds(): Set<string> {
  const ids = new Set<string>();
  const connected = getStore()?.ig_id;
  if (connected) ids.add(connected);
  if (IG_ID) ids.add(IG_ID);
  return ids;
}

export function isOwnAccount(id: string | undefined | null): boolean {
  return !!id && ownAccountIds().has(id);
}

/** Dry-run = the panel's test-mode switch (LOG_ONLY only sets the first-boot default). */
export function isDryRun(): boolean {
  return getSetting('test_mode', LOG_ONLY ? '1' : '0') === '1';
}

export function agentStopped(): boolean {
  return getSetting('agent_stopped', '0') === '1';
}
