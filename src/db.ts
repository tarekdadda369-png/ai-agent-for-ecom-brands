/**
 * db.ts — v2 SQLite storage. ONE module owns all SQL.
 *
 * Node 24 built-in `node:sqlite` (DatabaseSync) — no native builds.
 * Tables: stores, sessions, oauth_states, conversations, messages,
 * comments, orders, products, store_info, settings, human_queue,
 * webhook_events (the webhook inbox — see src/index.ts).
 *
 * Swapping later: this module is the only place that touches SQL.
 * To move to Postgres/Supabase, replace the DatabaseSync calls here
 * with a pg/Supabase client behind the same exported functions —
 * index.ts never writes SQL directly. (Supabase free tier is the
 * planned production store; SQLite is the local/demo store.)
 *
 * Seeding (first boot, empty DB only): from the v1 JSON seed
 * (data/store.json, or STORE_DATA_FILE when set, else the same
 * seedStore() generator in store.ts) — 12 comments → 9 DMs → 5 orders,
 * 3,100 SAR — plus src/products.json (3 abayas, SAR) and
 * src/products-caftan.json (3 caftans, MAD). Single store first:
 * the test_n8n demo store. The demo password comes from env
 * SEED_PASSWORD (default 'demo-1234' for LOCAL testing only — the
 * operator must change it; never commit a real password).
 */
import { DatabaseSync } from 'node:sqlite';
import bcrypt from 'bcryptjs';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { seedStore, type StoreData } from './store.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.join(__dirname, '..');

export function dbPath(): string {
  if (process.env.DB_PATH) return process.env.DB_PATH;
  return path.join(projectRoot, 'data', 'sales.db');
}

function resolveSeedFile(name: string): string | null {
  // src/ in dev (tsx), dist/ after build — try both layouts.
  const candidates = [
    path.join(__dirname, name),
    path.join(projectRoot, 'src', name),
    path.join(projectRoot, name),
  ];
  for (const c of candidates) if (fs.existsSync(c)) return c;
  return null;
}

function readJsonFile(file: string): any | null {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf-8'));
  } catch {
    return null;
  }
}

let db: DatabaseSync | null = null;

export function getDb(): DatabaseSync {
  if (!db) throw new Error('db not initialised — call initDb() first');
  return db;
}

const nowIso = () => new Date().toISOString();
const uid = (p: string) => `${p}-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;

export type DbConfig = {
  seedPassword?: string;
  storeName?: string;
  storeUsername?: string;
  igId?: string;
};

export function initDb(cfg: DbConfig = {}): void {
  if (db) return;
  const file = dbPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec(`
    CREATE TABLE IF NOT EXISTS stores (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, username TEXT NOT NULL,
      password_hash TEXT NOT NULL, ig_id TEXT, ig_username TEXT,
      access_token_enc TEXT, token_encrypted INTEGER NOT NULL DEFAULT 0,
      token_expires_at TEXT, token_refreshed_at TEXT,
      connection_ready INTEGER NOT NULL DEFAULT 0,
      readiness_note TEXT, created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token TEXT PRIMARY KEY, store_id TEXT NOT NULL, expires_at TEXT NOT NULL, created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS oauth_states (
      state TEXT PRIMARY KEY, store_id TEXT NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS conversations (
      id TEXT PRIMARY KEY, store_id TEXT NOT NULL, sender_id TEXT NOT NULL,
      contact_name TEXT, platform TEXT NOT NULL DEFAULT 'instagram',
      mode TEXT NOT NULL DEFAULT 'ai', status TEXT NOT NULL DEFAULT 'open',
      last_message TEXT, last_message_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT, conversation_id TEXT NOT NULL,
      sender_id TEXT NOT NULL, direction TEXT NOT NULL, author_type TEXT NOT NULL,
      event_type TEXT NOT NULL DEFAULT 'message', content_type TEXT NOT NULL DEFAULT 'text',
      text TEXT, external_id TEXT UNIQUE, sent_at TEXT NOT NULL, created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_messages_conv ON messages(conversation_id, created_at);
    CREATE TABLE IF NOT EXISTS comments (
      id TEXT PRIMARY KEY, store_id TEXT NOT NULL, post_id TEXT, username TEXT,
      text TEXT, intent TEXT, status TEXT NOT NULL DEFAULT 'new',
      buying_intent INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL,
      post_name TEXT, replies_json TEXT NOT NULL DEFAULT '[]',
      converted_conversation_id TEXT
    );
    CREATE TABLE IF NOT EXISTS orders (
      id TEXT PRIMARY KEY, store_id TEXT NOT NULL, customer TEXT, sender TEXT,
      product_id TEXT, product_name TEXT, size TEXT, city TEXT, name TEXT,
      phone TEXT, price REAL NOT NULL DEFAULT 0, currency TEXT NOT NULL DEFAULT 'SAR',
      status TEXT NOT NULL DEFAULT 'new', payment TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS context_kv (
      key TEXT PRIMARY KEY, value TEXT NOT NULL,
      expires_at TEXT, updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_context_kv_expires ON context_kv(expires_at);
    CREATE TABLE IF NOT EXISTS products (
      id TEXT PRIMARY KEY, store_id TEXT NOT NULL, name TEXT NOT NULL,
      name_en TEXT, name_ar TEXT, name_fr TEXT, price REAL NOT NULL,
      currency TEXT NOT NULL, sizes_json TEXT NOT NULL DEFAULT '[]',
      stock_json TEXT NOT NULL DEFAULT '{}', fabric_en TEXT, fabric_ar TEXT,
      raw_json TEXT NOT NULL DEFAULT '{}', updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS store_info (
      id TEXT PRIMARY KEY, store_id TEXT NOT NULL, data_json TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS human_queue (
      id TEXT PRIMARY KEY, store_id TEXT NOT NULL, type TEXT NOT NULL,
      sender TEXT, username TEXT, text TEXT, reason TEXT,
      status TEXT NOT NULL DEFAULT 'open', created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS webhook_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT, raw_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'received', attempts INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_webhook_events_status ON webhook_events(status, created_at);
  `);
  // Lightweight migration: DBs created before token auto-refresh have no
  // token_refreshed_at column. ADD COLUMN is idempotent via the check.
  const cols = db.prepare('PRAGMA table_info(stores)').all() as { name: string }[];
  if (!cols.some((c) => c.name === 'token_refreshed_at')) {
    db.exec('ALTER TABLE stores ADD COLUMN token_refreshed_at TEXT');
  }
  // Webhook inbox migration: DBs created before the inbox have no
  // webhook_events table — CREATE TABLE IF NOT EXISTS above creates it
  // on next boot, so no data is lost and no ALTER is needed.
  // Orders: payment method (COD, Mada, Visa, ...) — empty = not given.
  const orderCols = getDb().prepare('PRAGMA table_info(orders)').all() as { name: string }[];
  if (!orderCols.some((c) => c.name === 'payment')) {
    getDb().exec("ALTER TABLE orders ADD COLUMN payment TEXT NOT NULL DEFAULT ''");
  }
  seedIfEmpty(cfg);
}

function settingDefault(key: string, value: string): void {
  db!.prepare('INSERT OR IGNORE INTO settings(key, value) VALUES (?, ?)').run(key, value);
}

function seedIfEmpty(cfg: DbConfig): void {
  const storeCount = (db!.prepare('SELECT COUNT(*) AS n FROM stores').get() as any).n as number;
  if (storeCount > 0) return;
  const seedPassword = cfg.seedPassword ?? process.env.SEED_PASSWORD ?? 'demo-1234';
  const storeName = cfg.storeName ?? 'Abaya Store — Demo';
  const storeUsername = cfg.storeUsername ?? 'test_n8n';
  const igId = cfg.igId ?? process.env.IG_ID ?? '';
  const hash = bcrypt.hashSync(seedPassword, 10);
  db!.prepare(
    'INSERT INTO stores(id, name, username, password_hash, ig_id, connection_ready, readiness_note, created_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)',
  ).run('store-1', storeName, storeUsername, hash, igId || null,
    igId ? null : 'Instagram not connected yet — use Connect Instagram.',
    nowIso());
  settingDefault('agent_stopped', '0');
  settingDefault('test_mode', '1');
  settingDefault('capability_messages', '1');
  settingDefault('capability_comments', '1');
  settingDefault('sheets_imported', '0');
  settingDefault('csv_imported', '0');
  settingDefault('sheets_last_sync', '');
  settingDefault('csv_file_name', '');

  // --- Seed from the v1 JSON log (fake conversations / orders / comments).
  // SEED_DEMO=false (production) skips it so the panel only ever shows
  // real Instagram data; the store login and sample catalog are still made.
  const seedDemo = (process.env.SEED_DEMO ?? 'true').toLowerCase() !== 'false';
  let seed: StoreData | null = null;
  const jsonFile = process.env.STORE_DATA_FILE && fs.existsSync(process.env.STORE_DATA_FILE)
    ? process.env.STORE_DATA_FILE
    : path.join(projectRoot, 'data', 'store.json');
  if (seedDemo) {
    if (fs.existsSync(jsonFile)) seed = readJsonFile(jsonFile) as StoreData;
    if (!seed) seed = seedStore();
  } else {
    seed = { comments: [], dms: [], orders: [], humanQueue: [], activity: [] };
  }

  const insertConv = db!.prepare(
    'INSERT OR IGNORE INTO conversations(id, store_id, sender_id, contact_name, platform, mode, status, last_message, last_message_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  );
  for (const dm of seed.dms ?? []) {
    insertConv.run(dm.sender, 'store-1', dm.sender, dm.username || dm.sender, 'instagram', 'ai', 'open',
      null, dm.lastMessageAt ?? dm.startedAt, dm.startedAt, dm.lastMessageAt ?? dm.startedAt);
  }
  const insertComment = db!.prepare(
    'INSERT OR IGNORE INTO comments(id, store_id, post_id, username, text, intent, status, buying_intent, created_at, post_name, replies_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  );
  for (const c of seed.comments ?? []) {
    const replies = c.publicReplied || c.privateReplied
      ? JSON.stringify([{ author: storeName, text: 'Sent you the details in DM ❤️ — تم إرسال التفاصيل في الخاص ❤️', at: c.createdAt, ai: true }])
      : '[]';
    insertComment.run(c.id, 'store-1', c.postId, c.username, c.text, c.intent,
      c.publicReplied || c.privateReplied ? 'ai_replied' : 'new',
      c.intent ? 1 : 0, c.createdAt, c.postId ? `Post ${c.postId}` : 'Post', replies);
  }
  const insertOrder = db!.prepare(
    'INSERT OR IGNORE INTO orders(id, store_id, customer, sender, product_id, product_name, size, city, name, phone, price, currency, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  );
  for (const o of seed.orders ?? []) {
    insertOrder.run(o.id, 'store-1', o.customer, o.sender, o.productId, o.productName, o.size, o.city, o.name, o.phone, o.priceSar, 'SAR', o.status, o.createdAt);
  }
  const insertHuman = db!.prepare(
    'INSERT OR IGNORE INTO human_queue(id, store_id, type, sender, username, text, reason, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
  );
  for (const h of seed.humanQueue ?? []) {
    insertHuman.run(h.id, 'store-1', h.type, h.sender, h.username, h.text, h.reason, h.status, h.createdAt);
  }

  // --- Seed products from both catalogs.
  const products: any[] = [];
  const abayaFile = resolveSeedFile('products.json');
  const abaya = abayaFile ? readJsonFile(abayaFile) : null;
  if (abaya?.products) {
    for (const p of abaya.products) {
      products.push({ id: p.id, name: p.name_en, name_en: p.name_en, name_ar: p.name_ar, name_fr: null,
        price: p.price_sar, currency: abaya.currency ?? 'SAR', sizes: p.sizes ?? [], stock: p.stock ?? {},
        fabric_en: p.fabric_en, fabric_ar: p.fabric_ar, raw: p });
    }
  }
  const caftanFile = resolveSeedFile('products-caftan.json');
  const caftan = caftanFile ? readJsonFile(caftanFile) : null;
  if (caftan?.products) {
    for (const p of caftan.products) {
      products.push({ id: p.id, name: p.name_en, name_en: p.name_en, name_ar: p.name_ar, name_fr: p.name_fr ?? null,
        price: p.price_mad, currency: caftan.currency ?? 'MAD', sizes: p.sizes ?? [], stock: p.stock ?? {},
        fabric_en: p.fabric_en, fabric_ar: p.fabric_ar, raw: p });
    }
  }
  const insertProduct = db!.prepare(
    'INSERT OR IGNORE INTO products(id, store_id, name, name_en, name_ar, name_fr, price, currency, sizes_json, stock_json, fabric_en, fabric_ar, raw_json, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  );
  for (const p of products) {
    insertProduct.run(p.id, 'store-1', p.name, p.name_en, p.name_ar, p.name_fr, p.price, p.currency,
      JSON.stringify(p.sizes), JSON.stringify(p.stock), p.fabric_en, p.fabric_ar, JSON.stringify(p.raw), nowIso());
  }

  // --- Seed store info (plain words) from the abaya catalog.
  const delivery = abaya?.delivery
    ? `Saudi: ${abaya.delivery.saudi?.cost_sar ?? ''} SAR (${abaya.delivery.saudi?.days ?? ''}) · Gulf: ${abaya.delivery.gulf?.cost_sar ?? ''} SAR (${abaya.delivery.gulf?.days ?? ''}). ${abaya.delivery.note_en ?? ''}`
    : '';
  const storeInfo = {
    delivery,
    returns: 'Returns and refunds are handled by a human from the store — the agent never promises a refund, it flags the chat for the store team.',
    payment: (abaya?.payment ?? ['Cash on delivery']).join(', '),
    hours: '',
    about: `${storeName} — demo store for the Comment → DM → Buy system.`,
  };
  db!.prepare('INSERT OR IGNORE INTO store_info(id, store_id, data_json, updated_at) VALUES (?, ?, ?, ?)')
    .run('default', 'store-1', JSON.stringify(storeInfo), nowIso());
  console.log(`[db] Seeded SQLite store: ${seed.comments?.length ?? 0} comments, ${seed.dms?.length ?? 0} DMs, ${seed.orders?.length ?? 0} orders, ${products.length} products.`);
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------
export function getSetting(key: string, fallback = ''): string {
  const row = getDb().prepare('SELECT value FROM settings WHERE key = ?').get(key) as any;
  return row ? String(row.value) : fallback;
}
export function setSetting(key: string, value: string): void {
  getDb().prepare('INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
}

// ---------------------------------------------------------------------------
// Stores / sessions / OAuth states
// ---------------------------------------------------------------------------
export type StoreRow = {
  id: string; name: string; username: string; password_hash: string;
  ig_id: string | null; ig_username: string | null; access_token_enc: string | null;
  token_encrypted: number; token_expires_at: string | null; token_refreshed_at: string | null;
  connection_ready: number; readiness_note: string | null; created_at: string;
};

export function getStore(): StoreRow {
  return getDb().prepare('SELECT * FROM stores ORDER BY id LIMIT 1').get() as StoreRow;
}
export function verifyStorePassword(password: string): boolean {
  const store = getStore();
  if (!store?.password_hash) return false;
  try {
    return bcrypt.compareSync(password, store.password_hash);
  } catch {
    return false;
  }
}
export function createSession(storeId: string): { token: string; expiresAt: string } {
  const token = crypto.randomBytes(32).toString('hex');
  const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
  getDb().prepare('INSERT INTO sessions(token, store_id, expires_at, created_at) VALUES (?, ?, ?, ?)')
    .run(token, storeId, expiresAt, nowIso());
  return { token, expiresAt };
}
export function verifySession(token: string): StoreRow | null {
  const row = getDb().prepare('SELECT * FROM sessions WHERE token = ?').get(token) as any;
  if (!row || new Date(row.expires_at).getTime() < Date.now()) return null;
  return getStore();
}
export function deleteSession(token: string): void {
  getDb().prepare('DELETE FROM sessions WHERE token = ?').run(token);
}
export function createOAuthState(storeId: string): string {
  const state = crypto.randomBytes(24).toString('hex');
  const expiresAt = new Date(Date.now() + 15 * 60 * 1000).toISOString();
  getDb().prepare('INSERT INTO oauth_states(state, store_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
    .run(state, storeId, nowIso(), expiresAt);
  return state;
}
export function consumeOAuthState(state: string): boolean {
  const row = getDb().prepare('SELECT * FROM oauth_states WHERE state = ?').get(state) as any;
  if (!row) return false;
  getDb().prepare('DELETE FROM oauth_states WHERE state = ?').run(state);
  return new Date(row.expires_at).getTime() >= Date.now();
}
export function saveConnection(opts: {
  igId: string; igUsername?: string | null; tokenEnc: string | null;
  tokenEncrypted: boolean; tokenExpiresAt?: string | null; tokenRefreshedAt?: string | null;
  ready: boolean; note?: string | null;
}): void {
  getDb().prepare(
    'UPDATE stores SET ig_id = ?, ig_username = ?, access_token_enc = ?, token_encrypted = ?, token_expires_at = ?, token_refreshed_at = ?, connection_ready = ?, readiness_note = ? WHERE id = ?',
  ).run(opts.igId, opts.igUsername ?? null, opts.tokenEnc, opts.tokenEncrypted ? 1 : 0,
    opts.tokenExpiresAt ?? null, opts.tokenRefreshedAt ?? null, opts.ready ? 1 : 0, opts.note ?? null, 'store-1');
}

/**
 * clearDemoSeed() — remove the first-boot demo seed so a real connected
 * account never sees fake numbers, fake orders or fake prices.
 * Only touches rows the seeder created (seed-prefixed ids, the 6 demo
 * catalog products, the demo store-info text). Real rows are never
 * matched, so it is safe to call on every successful OAuth connect.
 */
export function clearDemoSeed(): Record<string, number> {
  const db = getDb();
  const del = (sql: string) => (db.prepare(sql).run().changes ?? 0) as number;
  return {
    messages: del(`DELETE FROM messages WHERE conversation_id LIKE 'cust-seed-%'`),
    conversations: del(`DELETE FROM conversations WHERE id LIKE 'cust-seed-%'`),
    comments: del(`DELETE FROM comments WHERE id LIKE 'c-seed-%'`),
    orders: del(`DELETE FROM orders WHERE id LIKE 'ord-seed-%'`),
    humanQueue: del(`DELETE FROM human_queue WHERE id LIKE 'hq-seed-%'`),
    products: del(`DELETE FROM products WHERE id IN ('abaya-classic-black','abaya-embroidery','abaya-open-front','caftan-classique-noir','caftan-brode','caftan-moderne')`),
    // The demo store-info text only — never a loaded store pack's info (its
    // delivery fees, payment and policies are real for the demo/client shop).
    storeInfo: getSetting('store_pack_applied', '') ? 0 : del(`DELETE FROM store_info WHERE id = 'default'`),
  };
}

/** Mark a connection ready / not-ready without touching the token. */
export function updateConnectionStatus(opts: { ready: boolean; note?: string | null }): void {
  getDb().prepare(
    'UPDATE stores SET connection_ready = ?, readiness_note = ? WHERE id = ?',
  ).run(opts.ready ? 1 : 0, opts.note ?? null, 'store-1');
}

// ---------------------------------------------------------------------------
// Conversations & messages
// ---------------------------------------------------------------------------
export type ConversationRow = {
  id: string; store_id: string; sender_id: string; contact_name: string | null;
  platform: string; mode: string; status: string; last_message: string | null;
  last_message_at: string | null; created_at: string; updated_at: string;
};

export function ensureConversation(senderId: string, contactName?: string): ConversationRow {
  const d = getDb();
  d.prepare(
    'INSERT OR IGNORE INTO conversations(id, store_id, sender_id, contact_name, platform, mode, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(senderId, 'store-1', senderId, contactName ?? senderId, 'instagram', 'ai', 'open', nowIso(), nowIso());
  if (contactName) {
    d.prepare('UPDATE conversations SET contact_name = ? WHERE id = ? AND (contact_name IS NULL OR contact_name = ?)')
      .run(contactName, senderId, senderId);
  }
  return d.prepare('SELECT * FROM conversations WHERE id = ?').get(senderId) as ConversationRow;
}

export function getConversation(id: string): ConversationRow | null {
  return (getDb().prepare('SELECT * FROM conversations WHERE id = ?').get(id) as ConversationRow) ?? null;
}

export function listConversations(): ConversationRow[] {
  return getDb().prepare(
    'SELECT * FROM conversations ORDER BY COALESCE(last_message_at, created_at) DESC, created_at DESC',
  ).all() as ConversationRow[];
}

export function setConversationMode(id: string, mode: string): ConversationRow | null {
  getDb().prepare('UPDATE conversations SET mode = ?, updated_at = ? WHERE id = ?').run(mode, nowIso(), id);
  return getConversation(id);
}

export type MessageInput = {
  conversationId: string; senderId: string; direction: 'inbound' | 'outbound';
  authorType: 'customer' | 'ai' | 'human' | 'system'; text: string;
  externalId?: string | null; eventType?: string; sentAt?: string;
};
export type MessageRow = {
  id: number; conversation_id: string; sender_id: string; direction: string;
  author_type: string; event_type: string; content_type: string; text: string | null;
  external_id: string | null; sent_at: string; created_at: string;
};

export function messageExistsByMid(mid: string): boolean {
  const row = getDb().prepare('SELECT id FROM messages WHERE external_id = ?').get(mid) as any;
  return !!row;
}

export function addMessage(input: MessageInput): MessageRow {
  const d = getDb();
  const sentAt = input.sentAt ?? nowIso();
  // Dedupe by mid: a live-merge or a webhook retry must never double-store.
  if (input.externalId) {
    const existing = d.prepare('SELECT * FROM messages WHERE external_id = ?').get(input.externalId) as MessageRow | undefined;
    if (existing) return existing;
  }
  const res = d.prepare(
    'INSERT INTO messages(conversation_id, sender_id, direction, author_type, event_type, content_type, text, external_id, sent_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(input.conversationId, input.senderId, input.direction, input.authorType,
    input.eventType ?? 'message', 'text', input.text, input.externalId ?? null, sentAt, sentAt);
  d.prepare('UPDATE conversations SET last_message = ?, last_message_at = ?, updated_at = ? WHERE id = ?')
    .run(input.text, sentAt, nowIso(), input.conversationId);
  return d.prepare('SELECT * FROM messages WHERE id = ?').get(Number(res.lastInsertRowid)) as MessageRow;
}

export function getMessages(conversationId: string): MessageRow[] {
  return getDb().prepare(
    'SELECT * FROM messages WHERE conversation_id = ? ORDER BY created_at ASC, id ASC',
  ).all(conversationId) as MessageRow[];
}

/** Rewrite a stored message's text (used for photos: the inbound is first
 *  stored as "[photo]", then updated with what the vision model saw).
 *  Updates the row only — never a second row for the same mid. */
export function updateMessageText(id: number, text: string): void {
  const d = getDb();
  d.prepare('UPDATE messages SET text = ? WHERE id = ?').run(text, id);
  const row = d.prepare('SELECT conversation_id FROM messages WHERE id = ?').get(id) as { conversation_id: string } | undefined;
  if (row) {
    d.prepare('UPDATE conversations SET last_message = ? WHERE id = ? AND last_message_at = (SELECT sent_at FROM messages WHERE id = ?)').run(text, row.conversation_id, id);
  }
}

export function getLastInbound(conversationId: string): MessageRow | null {
  return (getDb().prepare(
    "SELECT * FROM messages WHERE conversation_id = ? AND direction = 'inbound' ORDER BY created_at DESC, id DESC LIMIT 1",
  ).get(conversationId) as MessageRow) ?? null;
}

export function getLastOutboundAt(conversationId: string): string | null {
  const row = getDb().prepare(
    "SELECT MAX(sent_at) AS t FROM messages WHERE conversation_id = ? AND direction = 'outbound'",
  ).get(conversationId) as any;
  return row?.t ?? null;
}

// ---------------------------------------------------------------------------
// Comments
// ---------------------------------------------------------------------------
export type CommentRow = {
  id: string; store_id: string; post_id: string | null; username: string | null;
  text: string | null; intent: string | null; status: string; buying_intent: number;
  created_at: string; post_name: string | null; replies_json: string;
  converted_conversation_id: string | null;
};

export function upsertComment(c: {
  id: string; postId?: string; username?: string; text: string; intent?: string;
  status: string; buyingIntent: boolean; createdAt?: string; postName?: string;
  replies?: { author: string; text: string; at: string; ai: boolean }[];
}): CommentRow {
  const d = getDb();
  const createdAt = c.createdAt ?? nowIso();
  d.prepare(
    `INSERT INTO comments(id, store_id, post_id, username, text, intent, status, buying_intent, created_at, post_name, replies_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET status = excluded.status, replies_json = excluded.replies_json`,
  ).run(c.id, 'store-1', c.postId ?? '', c.username ?? '', c.text, c.intent ?? '', c.status,
    c.buyingIntent ? 1 : 0, createdAt, c.postName ?? (c.postId ? `Post ${c.postId}` : 'Post'),
    JSON.stringify(c.replies ?? []));
  return d.prepare('SELECT * FROM comments WHERE id = ?').get(c.id) as CommentRow;
}

export function getComment(id: string): CommentRow | null {
  return (getDb().prepare('SELECT * FROM comments WHERE id = ?').get(id) as CommentRow) ?? null;
}

export function listComments(): CommentRow[] {
  return getDb().prepare('SELECT * FROM comments ORDER BY created_at DESC').all() as CommentRow[];
}

export function commentCountForPost(postId: string): number {
  const row = getDb().prepare('SELECT COUNT(*) AS n FROM comments WHERE post_id = ?').get(postId) as any;
  return Number(row?.n ?? 0);
}

export function addCommentReply(id: string, reply: { author: string; text: string; at: string; ai: boolean }, status: string): CommentRow | null {
  const row = getComment(id);
  if (!row) return null;
  const replies = JSON.parse(row.replies_json || '[]') as any[];
  replies.push(reply);
  getDb().prepare('UPDATE comments SET replies_json = ?, status = ? WHERE id = ?')
    .run(JSON.stringify(replies), status, id);
  return getComment(id);
}

// ---------------------------------------------------------------------------
// Orders / products / store info / human queue
// ---------------------------------------------------------------------------
export type OrderRow = {
  id: string; store_id: string; customer: string | null; sender: string | null;
  product_id: string | null; product_name: string | null; size: string | null;
  city: string | null; name: string | null; phone: string | null;
  price: number; currency: string; status: string; payment: string; created_at: string;
};

export function insertOrder(o: {
  id?: string; customer?: string; sender?: string; productId?: string; productName?: string;
  size?: string; city?: string; name?: string; phone?: string; price: number;
  currency?: string; status?: string; payment?: string; createdAt?: string;
}): OrderRow {
  const id = o.id ?? uid('ord');
  getDb().prepare(
    'INSERT OR IGNORE INTO orders(id, store_id, customer, sender, product_id, product_name, size, city, name, phone, price, currency, status, payment, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(id, 'store-1', o.customer ?? '', o.sender ?? '', o.productId ?? '', o.productName ?? '',
    o.size ?? '', o.city ?? '', o.name ?? '', o.phone ?? '', o.price, o.currency ?? 'SAR',
    o.status ?? 'new', o.payment ?? '', o.createdAt ?? nowIso());
  return getDb().prepare('SELECT * FROM orders WHERE id = ?').get(id) as OrderRow;
}

export function getOrderById(id: string): OrderRow | null {
  return (getDb().prepare('SELECT * FROM orders WHERE id = ?').get(id) as OrderRow | undefined) ?? null;
}

export function listOrders(): OrderRow[] {
  return getDb().prepare('SELECT * FROM orders ORDER BY created_at DESC').all() as OrderRow[];
}

/** Latest order for a sender (any status), or null. */
export function getLatestOrderBySender(sender: string): OrderRow | null {
  return (getDb().prepare('SELECT * FROM orders WHERE sender = ? ORDER BY id DESC LIMIT 1').get(sender) as OrderRow | undefined) ?? null;
}

/** Latest order a customer can still change/cancel: new or needs_review. */
export function getLatestOpenOrderBySender(sender: string): OrderRow | null {
  return (getDb().prepare("SELECT * FROM orders WHERE sender = ? AND status IN ('new', 'needs_review') ORDER BY id DESC LIMIT 1").get(sender) as OrderRow | undefined) ?? null;
}

export function listOrdersBySender(sender: string): OrderRow[] {
  return getDb().prepare('SELECT * FROM orders WHERE sender = ? ORDER BY id DESC').all(sender) as OrderRow[];
}

export function listOrdersByPhone(phone: string): OrderRow[] {
  return getDb().prepare('SELECT * FROM orders WHERE phone = ? ORDER BY id DESC').all(phone) as OrderRow[];
}

export function updateOrderStatus(id: string, status: string): OrderRow | null {
  getDb().prepare('UPDATE orders SET status = ? WHERE id = ?').run(status, id);
  return getOrderById(id);
}

const ORDER_FIELD_COLUMNS: Record<string, string> = {
  size: 'size', city: 'city', phone: 'phone', productId: 'product_id',
  productName: 'product_name', price: 'price', payment: 'payment', customer: 'customer',
  name: 'name',
};

/** Update order fields (whitelisted columns only — never from customer text). */
export function updateOrderFields(id: string, fields: Partial<{
  size: string; city: string; phone: string; productId: string;
  productName: string; price: number; payment: string; customer: string; name: string;
}>): OrderRow | null {
  const sets: string[] = [];
  const vals: any[] = [];
  for (const [key, col] of Object.entries(ORDER_FIELD_COLUMNS)) {
    const v = (fields as Record<string, unknown>)[key];
    if (v === undefined) continue;
    sets.push(`${col} = ?`);
    vals.push(v);
  }
  if (sets.length === 0) return getOrderById(id);
  vals.push(id);
  getDb().prepare(`UPDATE orders SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
  return getOrderById(id);
}

// ---------------------------------------------------------------------------
// context_kv — the SQLite backend for src/context-store.ts (order drafts,
// dedup mids, cooldown markers, pending bursts). Expired rows are ignored
// on read and pruned lazily.
// ---------------------------------------------------------------------------
export function kvGet(key: string): string | null {
  const row = getDb().prepare('SELECT value, expires_at FROM context_kv WHERE key = ?').get(key) as { value: string; expires_at: string | null } | undefined;
  if (!row) return null;
  if (row.expires_at && new Date(row.expires_at).getTime() <= Date.now()) {
    kvDelete(key);
    return null;
  }
  return row.value;
}

export function kvSet(key: string, value: string, ttlMs?: number): void {
  const now = new Date().toISOString();
  const expiresAt = ttlMs ? new Date(Date.now() + ttlMs).toISOString() : null;
  getDb().prepare(
    'INSERT INTO context_kv(key, value, expires_at, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, expires_at = excluded.expires_at, updated_at = excluded.updated_at',
  ).run(key, value, expiresAt, now);
}

export function kvDelete(key: string): void {
  getDb().prepare('DELETE FROM context_kv WHERE key = ?').run(key);
}

export function kvKeys(prefix: string): string[] {
  const rows = getDb().prepare(
    'SELECT key FROM context_kv WHERE key LIKE ? AND (expires_at IS NULL OR expires_at > ?) ORDER BY key',
  ).all(`${prefix}%`, new Date().toISOString()) as { key: string }[];
  return rows.map((r) => r.key);
}

export function kvDeleteExpired(): void {
  getDb().prepare('DELETE FROM context_kv WHERE expires_at IS NOT NULL AND expires_at <= ?').run(new Date().toISOString());
}

export type ProductRow = {
  id: string; store_id: string; name: string; name_en: string | null; name_ar: string | null;
  name_fr: string | null; price: number; currency: string; sizes_json: string;
  stock_json: string; fabric_en: string | null; fabric_ar: string | null;
  raw_json: string; updated_at: string;
};

export function listProducts(): ProductRow[] {
  return getDb().prepare('SELECT * FROM products ORDER BY name ASC').all() as ProductRow[];
}

export function replaceProducts(products: {
  id: string; name: string; name_en?: string | null; name_ar?: string | null; name_fr?: string | null;
  price: number; currency: string; sizes?: string[]; stock?: number | Record<string, number> | null;
  fabric_en?: string | null; fabric_ar?: string | null; raw?: any;
}[]): ProductRow[] {
  const d = getDb();
  const keep = new Set(products.map((p) => p.id));
  for (const existing of listProducts()) {
    if (!keep.has(existing.id)) d.prepare('DELETE FROM products WHERE id = ?').run(existing.id);
  }
  const upsert = d.prepare(
    `INSERT INTO products(id, store_id, name, name_en, name_ar, name_fr, price, currency, sizes_json, stock_json, fabric_en, fabric_ar, raw_json, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET name = excluded.name, name_en = excluded.name_en, name_ar = excluded.name_ar,
       name_fr = excluded.name_fr, price = excluded.price, currency = excluded.currency,
       sizes_json = excluded.sizes_json, stock_json = excluded.stock_json,
       fabric_en = excluded.fabric_en, fabric_ar = excluded.fabric_ar, raw_json = excluded.raw_json, updated_at = excluded.updated_at`,
  );
  for (const p of products) {
    upsert.run(p.id, 'store-1', p.name, p.name_en ?? null, p.name_ar ?? null, p.name_fr ?? null,
      p.price, p.currency, JSON.stringify(p.sizes ?? []), JSON.stringify(p.stock ?? {}),
      p.fabric_en ?? null, p.fabric_ar ?? null, JSON.stringify(p.raw ?? p), nowIso());
  }
  return listProducts();
}

export function getStoreInfo(): Record<string, any> {
  const row = getDb().prepare("SELECT data_json FROM store_info WHERE id = 'default'").get() as any;
  try {
    return row ? JSON.parse(row.data_json) : {};
  } catch {
    return {};
  }
}

export function setStoreInfo(data: Record<string, any>): Record<string, any> {
  getDb().prepare(
    "INSERT INTO store_info(id, store_id, data_json, updated_at) VALUES ('default', 'store-1', ?, ?) ON CONFLICT(id) DO UPDATE SET data_json = excluded.data_json, updated_at = excluded.updated_at",
  ).run(JSON.stringify(data), nowIso());
  return getStoreInfo();
}

export function insertHuman(item: {
  id?: string; type: string; sender?: string; username?: string; text?: string; reason?: string; status?: string; createdAt?: string;
}): void {
  const id = item.id ?? uid('hq');
  getDb().prepare(
    'INSERT OR IGNORE INTO human_queue(id, store_id, type, sender, username, text, reason, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(id, 'store-1', item.type, item.sender ?? '', item.username ?? '', item.text ?? '',
    item.reason ?? '', item.status ?? 'open', item.createdAt ?? nowIso());
}

export function getHumanQueueForSender(sender: string): { id: string; type: string; username: string; text: string; reason: string; status: string; created_at: string }[] {
  return getDb().prepare('SELECT * FROM human_queue WHERE sender = ? ORDER BY created_at DESC').all(sender) as any[];
}

// ---------------------------------------------------------------------------
// Webhook inbox — the ack-then-crash hole, closed.
// Meta gets its 200 only AFTER the raw event is saved here. If the server
// crashes between the ack and the processing, the event is still in this
// table (status received/processing) and the startup recovery job
// re-processes it. Statuses: received -> processing -> done, or -> failed
// after WEBHOOK_MAX_ATTEMPTS tries (see src/index.ts).
// ---------------------------------------------------------------------------
export type WebhookEventStatus = 'received' | 'processing' | 'done' | 'failed';
export type WebhookEventRow = {
  id: number; raw_json: string; status: WebhookEventStatus; attempts: number; created_at: string;
};

/** Save a raw webhook body (already stringified) BEFORE acking Meta. */
export function insertWebhookEvent(rawJson: string): number {
  const res = getDb().prepare(
    "INSERT INTO webhook_events(raw_json, status, attempts, created_at) VALUES (?, 'received', 0, ?)",
  ).run(rawJson, nowIso());
  return Number(res.lastInsertRowid);
}

/** Events that still need (re-)processing: crashed mid-flight or retrying. */
export function listPendingWebhookEvents(): WebhookEventRow[] {
  return getDb().prepare(
    "SELECT * FROM webhook_events WHERE status IN ('received', 'processing') ORDER BY created_at ASC, id ASC",
  ).all() as WebhookEventRow[];
}

export function markWebhookEvent(id: number, status: WebhookEventStatus, attempts: number): void {
  getDb().prepare('UPDATE webhook_events SET status = ?, attempts = ? WHERE id = ?')
    .run(status, attempts, id);
}

// ---------------------------------------------------------------------------
// Dashboard queries — the panel's numbers come ONLY from these tables.
// ---------------------------------------------------------------------------
export type HumanRow = {
  id: string; type: string; sender: string; username: string; text: string;
  reason: string; status: string; created_at: string;
};

export function listOpenHuman(): HumanRow[] {
  return getDb().prepare("SELECT * FROM human_queue WHERE status = 'open' ORDER BY created_at DESC").all() as HumanRow[];
}

export function resolveHuman(id: string): boolean {
  const res = getDb().prepare("UPDATE human_queue SET status = 'resolved' WHERE id = ?").run(id);
  return Number(res.changes ?? 0) > 0;
}

export type FunnelCounts = {
  comments: number; dms: number; orders: number; revenue: { currency: string; total: number }[]; openHuman: number;
};

/** Comments with buying intent, DM conversations, live orders, revenue per currency. */
export function funnelCounts(sinceIso?: string): FunnelCounts {
  const d = getDb();
  const since = sinceIso ?? '0000';
  const n = (sql: string) => Number((d.prepare(sql).get(since) as any).n);
  return {
    comments: n('SELECT COUNT(*) AS n FROM comments WHERE buying_intent = 1 AND created_at >= ?'),
    // A DM counts once the customer wrote in it (a comment's private reply alone opens a conversation, not a DM).
    dms: n("SELECT COUNT(*) AS n FROM conversations c WHERE c.created_at >= ? AND NOT (EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id = c.id) AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id = c.id AND m.direction = 'inbound'))"),
    orders: n("SELECT COUNT(*) AS n FROM orders WHERE status NOT IN ('cancelled') AND created_at >= ?"),
    revenue: d.prepare(
      "SELECT currency, SUM(price) AS total FROM orders WHERE status NOT IN ('cancelled', 'refused') AND created_at >= ? GROUP BY currency ORDER BY total DESC",
    ).all(since) as { currency: string; total: number }[],
    openHuman: Number((d.prepare("SELECT COUNT(*) AS n FROM human_queue WHERE status = 'open'").get() as any).n),
  };
}

/** Orders per day (last N days) for the dashboard chart. */
export function ordersPerDay(days: number): { day: string; orders: number; revenue: number }[] {
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
  return getDb().prepare(
    "SELECT substr(created_at, 1, 10) AS day, COUNT(*) AS orders, SUM(price) AS revenue FROM orders WHERE status NOT IN ('cancelled') AND created_at >= ? GROUP BY day ORDER BY day",
  ).all(since) as { day: string; orders: number; revenue: number }[];
}

export type ActivityRow = {
  ts: string;
  type: 'order' | 'comment' | 'dm' | 'human';
  /** Who: customer name / @username / sender id. */
  actor: string;
  /** What: product (+size) for orders, comment text, flag reason. */
  subject: string;
  amount: number | null;
  currency: string | null;
  status: string | null;
  /** Conversation id (= Instagram sender id) when there is one. */
  ref: string | null;
  /** One-line English summary (legacy /panel). */
  detail: string;
};

/** Recent activity feed built from real rows (orders, comments, new chats, human flags). */
export function recentActivity(limit: number): ActivityRow[] {
  const rows = getDb().prepare(`
    SELECT * FROM (
      SELECT created_at AS ts, 'order' AS type, COALESCE(NULLIF(name, ''), customer, '') AS actor,
        COALESCE(product_name, '') || CASE WHEN size IS NOT NULL AND size <> '' THEN ' · ' || size ELSE '' END AS subject,
        price AS amount, currency, status, sender AS ref FROM orders
      UNION ALL
      SELECT created_at, 'comment', COALESCE(username, ''), COALESCE(text, ''), NULL, NULL, status, NULL
        FROM comments WHERE buying_intent = 1 OR status = 'new'
      UNION ALL
      SELECT created_at, 'dm', COALESCE(NULLIF(contact_name, ''), sender_id), '', NULL, NULL, NULL, id FROM conversations
      UNION ALL
      SELECT created_at, 'human', COALESCE(NULLIF(username, ''), sender, ''), COALESCE(reason, ''), NULL, NULL, status, sender
        FROM human_queue
    ) ORDER BY ts DESC LIMIT ?`).all(limit) as Omit<ActivityRow, 'detail'>[];
  return rows.map((r) => ({ ...r, detail: activityDetail(r) }));
}

function activityDetail(r: Omit<ActivityRow, 'detail'>): string {
  switch (r.type) {
    case 'order':
      return `Order — ${r.actor}: ${r.subject} — ${r.amount ?? 0} ${r.currency ?? ''} [${r.status}]`;
    case 'comment':
      return `${r.actor}: ${r.subject} → ${r.status}`;
    case 'dm':
      return `New chat from ${r.actor}`;
    default:
      return `${r.subject} — ${r.actor} [${r.status}]`;
  }
}

/** Delete every row of the model-comparison test customers (sender ids
 *  starting with the given prefix, e.g. "eval-"), so a test run never
 *  leaves fake chats, orders or hand-offs in the dashboard. */
export function deleteSendersWithPrefix(prefix: string): void {
  if (!/^[a-z]+-$/.test(prefix)) throw new Error('unsafe prefix');
  const like = `${prefix}%`;
  const db = getDb();
  db.prepare('DELETE FROM messages WHERE conversation_id LIKE ?').run(like);
  db.prepare('DELETE FROM conversations WHERE id LIKE ?').run(like);
  db.prepare('DELETE FROM orders WHERE sender LIKE ?').run(like);
  db.prepare('DELETE FROM human_queue WHERE sender LIKE ?').run(like);
}
