/**
 * context.ts — the one context store (order drafts, dedup mids, pending
 * bursts, cooldowns). Redis when REDIS_URL is set, SQLite otherwise.
 * Created lazily, after initDb(), on first use.
 */
import { createContextStore, type ContextStore } from '../context-store.js';

let instance: ContextStore | null = null;

export function ctx(): ContextStore {
  if (!instance) instance = createContextStore();
  return instance;
}
