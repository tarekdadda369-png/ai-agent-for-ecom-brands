// src/context-store.ts — Context memory: in-progress order drafts, dedup
// sets, per-sender order cooldowns and pending debounce bursts.
//
// Two backends behind one small async interface:
//   * Redis (when REDIS_URL is set) — ioredis, Upstash free tier is the
//     recommended host. The URL is NEVER logged (it contains a password).
//   * SQLite (when REDIS_URL is unset) — a context_kv table in the same
//     DB (src/db.ts), so local dev and Render free keep working.
// The in-memory Map/Set in src/index.ts remain only as a fast cache,
// never as the only copy of this state — a restart must not lose an
// in-progress order, a dedup record, or a pending burst.
import { Redis } from 'ioredis';
import { kvDelete, kvDeleteExpired, kvGet, kvKeys, kvSet } from './db.js';

export type OrderStage =
  | 'idle'
  | 'awaiting_name'
  | 'awaiting_phone'
  | 'awaiting_city'
  | 'awaiting_size'
  | 'awaiting_duplicate_confirm'
  /** Everything collected (AI agent): waiting for the customer's "yes". */
  | 'awaiting_confirm';

/** One customer's in-progress order. `updatedAt` is the last time the
 *  customer sent a message that moved the order (drives the abandoned
 *  sweep); `remindedAt` is set only when the single gentle reminder was
 *  actually sent. `phoneAttempts`/`nameAttempts` count invalid answers
 *  so repeated junk gets flagged for a human instead of looping forever. */
export interface OrderDraft {
  stage: OrderStage;
  productId?: string;
  name?: string;
  phone?: string;
  city?: string;
  size?: string;
  payment?: string;
  remindedAt?: string | null;
  phoneAttempts?: number;
  nameAttempts?: number;
  /** When the AI showed the full summary and asked "confirm?". place_order
   *  only works in a LATER customer turn, and any change to the details
   *  clears it (the customer must see the new summary). */
  confirmAskedAt?: string | null;
  updatedAt: string;
}

/** A debounce burst that has not been flushed yet. Persisted so a crash
 *  between "message saved" and "reply sent" can be recovered on startup
 *  (flush the burst once, never drop it silently). The timer itself stays
 *  in-process; this is only the state the timer needs to rebuild. */
export interface PersistedBurst {
  texts: string[];
  ruleReply: string | null;
  needsLlm: boolean;
  image: { base64: string; mime: string } | null;
  photoMessageId: number | null;
  burstMode: boolean;
  /** When the first message of the burst arrived (caps the total wait). */
  firstAt?: string;
  updatedAt: string;
}

export type ContextStoreBackend = 'redis' | 'sqlite';

export interface ContextStore {
  readonly backend: ContextStoreBackend;
  getOrderDraft(sender: string): Promise<OrderDraft | null>;
  saveOrderDraft(sender: string, draft: OrderDraft): Promise<void>;
  deleteOrderDraft(sender: string): Promise<void>;
  listOrderDrafts(): Promise<Array<{ sender: string; draft: OrderDraft }>>;
  hasSeenMid(mid: string): Promise<boolean>;
  markSeenMid(mid: string): Promise<void>;
  /** Generic key/value with an optional TTL (ms) — used for cooldown
   *  markers and the last-product suggestion. */
  kvGet(key: string): Promise<string | null>;
  kvSet(key: string, value: string, ttlMs?: number): Promise<void>;
  kvDelete(key: string): Promise<void>;
  savePendingBurst(sender: string, burst: PersistedBurst): Promise<void>;
  getPendingBurst(sender: string): Promise<PersistedBurst | null>;
  deletePendingBurst(sender: string): Promise<void>;
  listPendingBursts(): Promise<Array<{ sender: string; burst: PersistedBurst }>>;
  close(): Promise<void>;
}

/** Minimal key/value surface both backends must provide. Keys are always
 *  namespaced (`ig:`) by KvContextStore, never by the backends. */
interface KvBackend {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlMs?: number): Promise<void>;
  del(key: string): Promise<void>;
  keys(prefix: string): Promise<string[]>;
  close(): Promise<void>;
}

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

class RedisKvBackend implements KvBackend {
  private client: Redis;

  constructor(url: string) {
    // lazyConnect + no offline queue: a command fails fast instead of
    // hanging forever when Redis is unreachable (the caller then fails
    // safe — the webhook inbox retry + human flag cover that case).
    // retryStrategy returns null so ioredis does not reconnect forever.
    this.client = new Redis(url, {
      lazyConnect: true,
      enableOfflineQueue: false,
      maxRetriesPerRequest: 2,
      retryStrategy: () => null,
    });
    this.client.on('error', () => {
      // Deliberately no error details: ioredis errors can contain the
      // host, and we never log anything derived from REDIS_URL.
      console.warn('[context] Redis connection error — check REDIS_URL (not logged).');
    });
  }

  async get(key: string): Promise<string | null> {
    try {
      return await this.client.get(key);
    } catch {
      throw new Error('context store (redis) unavailable');
    }
  }

  async set(key: string, value: string, ttlMs?: number): Promise<void> {
    try {
      if (ttlMs) await this.client.set(key, value, 'PX', ttlMs);
      else await this.client.set(key, value);
    } catch {
      throw new Error('context store (redis) unavailable');
    }
  }

  async del(key: string): Promise<void> {
    try {
      await this.client.del(key);
    } catch {
      throw new Error('context store (redis) unavailable');
    }
  }

  async keys(prefix: string): Promise<string[]> {
    try {
      const out: string[] = [];
      let cursor = '0';
      do {
        const [next, batch] = await this.client.scan(cursor, 'MATCH', `${prefix}*`, 'COUNT', 100);
        cursor = next;
        out.push(...batch);
      } while (cursor !== '0');
      return out;
    } catch {
      throw new Error('context store (redis) unavailable');
    }
  }

  async close(): Promise<void> {
    try {
      this.client.disconnect();
    } catch {
      /* already disconnected */
    }
  }
}

class SqliteKvBackend implements KvBackend {
  async get(key: string): Promise<string | null> {
    return kvGet(key);
  }

  async set(key: string, value: string, ttlMs?: number): Promise<void> {
    kvSet(key, value, ttlMs);
  }

  async del(key: string): Promise<void> {
    kvDelete(key);
  }

  async keys(prefix: string): Promise<string[]> {
    return kvKeys(prefix);
  }

  async close(): Promise<void> {
    try {
      kvDeleteExpired();
    } catch {
      /* tidy-up only */
    }
  }
}

function parseJson<T>(raw: string | null): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

class KvContextStore implements ContextStore {
  readonly backend: ContextStoreBackend;

  constructor(private kv: KvBackend, backend: ContextStoreBackend) {
    this.backend = backend;
  }

  private k(key: string): string {
    return `ig:${key}`;
  }

  private draftKey(sender: string): string {
    return this.k(`order:draft:${sender}`);
  }

  private burstKey(sender: string): string {
    return this.k(`burst:${sender}`);
  }

  async getOrderDraft(sender: string): Promise<OrderDraft | null> {
    return parseJson<OrderDraft>(await this.kv.get(this.draftKey(sender)));
  }

  async saveOrderDraft(sender: string, draft: OrderDraft): Promise<void> {
    const toSave: OrderDraft = { ...draft, updatedAt: draft.updatedAt ?? new Date().toISOString() };
    await this.kv.set(this.draftKey(sender), JSON.stringify(toSave));
  }

  async deleteOrderDraft(sender: string): Promise<void> {
    await this.kv.del(this.draftKey(sender));
  }

  async listOrderDrafts(): Promise<Array<{ sender: string; draft: OrderDraft }>> {
    const prefix = this.k('order:draft:');
    const keys = await this.kv.keys(prefix);
    const out: Array<{ sender: string; draft: OrderDraft }> = [];
    for (const key of keys) {
      const draft = parseJson<OrderDraft>(await this.kv.get(key));
      if (draft) out.push({ sender: key.slice(prefix.length), draft });
    }
    return out;
  }

  async hasSeenMid(mid: string): Promise<boolean> {
    return (await this.kv.get(this.k(`mid:${mid}`))) !== null;
  }

  async markSeenMid(mid: string): Promise<void> {
    await this.kv.set(this.k(`mid:${mid}`), '1', SEVEN_DAYS_MS);
  }

  async kvGet(key: string): Promise<string | null> {
    return this.kv.get(this.k(key));
  }

  async kvSet(key: string, value: string, ttlMs?: number): Promise<void> {
    await this.kv.set(this.k(key), value, ttlMs);
  }

  async kvDelete(key: string): Promise<void> {
    await this.kv.del(this.k(key));
  }

  async savePendingBurst(sender: string, burst: PersistedBurst): Promise<void> {
    await this.kv.set(this.burstKey(sender), JSON.stringify(burst));
  }

  async getPendingBurst(sender: string): Promise<PersistedBurst | null> {
    return parseJson<PersistedBurst>(await this.kv.get(this.burstKey(sender)));
  }

  async deletePendingBurst(sender: string): Promise<void> {
    await this.kv.del(this.burstKey(sender));
  }

  async listPendingBursts(): Promise<Array<{ sender: string; burst: PersistedBurst }>> {
    const prefix = this.k('burst:');
    const keys = await this.kv.keys(prefix);
    const out: Array<{ sender: string; burst: PersistedBurst }> = [];
    for (const key of keys) {
      const burst = parseJson<PersistedBurst>(await this.kv.get(key));
      if (burst) out.push({ sender: key.slice(prefix.length), burst });
    }
    return out;
  }

  async close(): Promise<void> {
    await this.kv.close();
  }
}

/** Pick the backend once at startup. REDIS_URL set → Redis (Upstash free
 *  tier recommended); unset → SQLite. The URL itself is never logged. */
export function createContextStore(): ContextStore {
  const url = process.env.REDIS_URL?.trim();
  if (url) {
    console.log('[context] Redis backend selected (REDIS_URL is set).');
    return new KvContextStore(new RedisKvBackend(url), 'redis');
  }
  console.log('[context] SQLite backend selected (REDIS_URL is not set).');
  return new KvContextStore(new SqliteKvBackend(), 'sqlite');
}
