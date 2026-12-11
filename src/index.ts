/**
 * Instagram Sales System — v2: Comment → DM → Buy (Node.js + TypeScript + Express)
 *
 * v2 builds on the working v1 backend (same webhook gateway, same
 * LOG_ONLY safe mode, same comment→DM→buy flow, same recipient filter
 * by IG_ID, same /api/stats shape, same server-rendered /panel).
 *
 * What's new in v2:
 *  - SQLite storage (src/db.ts, node:sqlite) — every DM/comment/order
 *    is saved, so conversations/threads exist. The v1 JSON log
 *    (data/store.json) is still written too and still drives
 *    /api/stats and /panel, so v1 behaviour is unchanged.
 *  - Per-store login (bcryptjs password hash + session cookie).
 *    All /api/* endpoints require auth except POST /api/auth/login.
 *  - Full API for the frontend panel (conversations, connections,
 *    comments, sources, orders, products, store info, agent kill
 *    switch, test mode, human reply composer, Meta OAuth).
 *  - Hybrid data plan: the webhook-fed DB is primary (real-time —
 *    webhooks arrive in under a second). When a conversation is
 *    opened (GET /api/conversations/:id) we ALSO fetch its latest
 *    messages live from Meta and merge anything missing (e.g. replies
 *    the owner sent from the phone app). See src/meta.ts.
 *  - Webhook inbox (src/db.ts webhook_events): every raw webhook body
 *    is saved BEFORE Meta gets its 200, so a crash between the ack and
 *    the processing can never lose a message — the startup recovery job
 *    re-processes anything left in received/processing status, with
 *    retries (max 3) and a human-queue flag on final failure.
 *  - Serves the built frontend from frontend/dist (same-origin /api)
 *    when it exists; the server still starts and /api still works
 *    without it.
 */
import 'dotenv/config';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express, { type NextFunction, type Request, type Response } from 'express';
import { getStats, loadStore, recordActivity, recordComment, recordDm, recordHuman, recordOrder, updateOrderFields as updateOrderFieldsJson, updateOrderStatus as updateOrderStatusJson, type OrderStatus } from './store.js';
import { renderPanel } from './panel.js';
import {
  addCommentReply, addMessage, clearDemoSeed, consumeOAuthState, createOAuthState, createSession, deleteSession,
  ensureConversation, getComment, getConversation, getDb, getHumanQueueForSender, getLastInbound,
  getLastOutboundAt, getLatestOpenOrderBySender, getLatestOrderBySender, getMessages, getSetting, getStore, getStoreInfo, initDb, insertHuman, insertOrder,
  insertWebhookEvent, kvDeleteExpired, listComments, listConversations, listOrders, listOrdersByPhone, listOrdersBySender, listPendingWebhookEvents,
  listProducts as listProductsDb, markWebhookEvent, messageExistsByMid, replaceProducts,
  saveConnection, setConversationMode, setSetting, setStoreInfo, updateMessageText, updateOrderFields as updateOrderFieldsDb, updateOrderStatus as updateOrderStatusDb, upsertComment, verifySession,
  verifyStorePassword, commentCountForPost,
  type CommentRow, type ConversationRow, type MessageRow, type OrderRow, type ProductRow, type WebhookEventRow,
} from './db.js';
import { createContextStore, type ContextStore, type OrderDraft, type PersistedBurst } from './context-store.js';
import { decryptToken, encryptToken } from './crypto.js';
import { fetchLiveThreadMessages } from './meta.js';
import { refreshStoreToken, refreshTokensIfNeeded, tokenDaysLeft } from './token-refresh.js';

// ---------------------------------------------------------------------------
// Config — all secrets come from env, never from code. See .env.example.
// ---------------------------------------------------------------------------
const PORT = Number(process.env.PORT ?? 3000);
const APP_SECRET = process.env.APP_SECRET ?? '';
const IG_APP_SECRET = process.env.IG_APP_SECRET ?? '';
const IG_APP_ID = process.env.IG_APP_ID ?? '';
const VERIFY_TOKEN = process.env.VERIFY_TOKEN ?? '';
const IG_ID = process.env.IG_ID ?? '';
const PAGE_ACCESS_TOKEN = process.env.PAGE_ACCESS_TOKEN ?? '';
const META_GRAPH_BASE = (process.env.META_GRAPH_BASE ?? 'https://graph.instagram.com').replace(/\/$/, '');
const META_API_VERSION = process.env.META_API_VERSION ?? 'v21.0';
const LOG_ONLY = (process.env.LOG_ONLY ?? 'true').toLowerCase() !== 'false';
// LLM provider — OpenRouter by default (OpenAI-compatible /chat/completions).
// LLM_API_KEY wins, then OPENROUTER_API_KEY, then the legacy OPENAI_API_KEY
// (kept working so an existing OpenAI key still answers). Keys are never
// logged. If the ONLY key present is the legacy OPENAI_API_KEY (no LLM_ /
// OPENROUTER_ key and no explicit base URL), the base defaults back to
// api.openai.com so that key keeps working; otherwise it is OpenRouter.
const LLM_KEY_SOURCE = process.env.LLM_API_KEY ? 'llm' : process.env.OPENROUTER_API_KEY ? 'openrouter' : process.env.OPENAI_API_KEY ? 'openai' : 'none';
const LLM_BASE_URL = (process.env.LLM_BASE_URL ?? (LLM_KEY_SOURCE === 'openai' ? 'https://api.openai.com/v1' : 'https://openrouter.ai/api/v1')).replace(/\/$/, '');
const LLM_API_KEY = process.env.LLM_API_KEY ?? process.env.OPENROUTER_API_KEY ?? process.env.OPENAI_API_KEY ?? '';
const LLM_MODEL = process.env.LLM_MODEL ?? process.env.OPENAI_MODEL ?? (LLM_KEY_SOURCE === 'openai' ? 'gpt-4o-mini' : 'qwen/qwen3.8-omni-flash');
// Voice-note transcription model (same /chat/completions endpoint, input_audio part).
const LLM_TRANSCRIBE_MODEL = process.env.LLM_TRANSCRIBE_MODEL ?? 'qwen/qwen3.8-omni-flash';
const SESSION_SECRET = process.env.SESSION_SECRET ?? '';
const FRONTEND_URL = process.env.FRONTEND_URL ?? '';

if (LOG_ONLY) console.log('[config] LOG_ONLY=true — test mode starts ON; turn it off in the panel to send.');
for (const [name, value] of [
  ['APP_SECRET', APP_SECRET],
  ['IG_APP_SECRET', IG_APP_SECRET],
] as const) {
  if (!value) console.warn(`[config] WARNING: ${name} is empty.`);
  else if (value.length !== 32) console.warn(`[config] WARNING: ${name} is set but length is ${value.length}, expected 32.`);
  else console.log(`[config] ${name} is set (length 32, as expected).`);
}
if (!APP_SECRET && !IG_APP_SECRET) {
  console.warn('[config] WARNING: no app secret is set — signature verification is disabled (demo only). Set APP_SECRET and IG_APP_SECRET in .env for production.');
}
if (!SESSION_SECRET) console.warn('[config] WARNING: SESSION_SECRET is not set — session cookies are unsigned random tokens (fine for local demo, set one in production).');
if (!process.env.TOKEN_ENC_KEY) console.warn('[config] WARNING: TOKEN_ENC_KEY is not set — OAuth tokens would be stored unencrypted and the connection marked not ready. Set it before connecting a real store.');

// Storage: SQLite, seeded on first boot (see src/db.ts).
initDb({ igId: IG_ID });

// Context memory (src/context-store.ts): order drafts, dedup mids,
// order cooldowns, pending bursts. Redis when REDIS_URL is set,
// SQLite context_kv otherwise. Created after initDb (SQLite backend
// needs the DB open).
const ctx: ContextStore = createContextStore();

// Buying-from-chat tuning (env-overridable; defaults in code comments):
//  - VELOCITY_WINDOW_MS: a second order by the same sender/phone inside
//    this window is suspicious (fake-order / duplicate territory).
//  - DUPLICATE_WINDOW_MS: same sender + same product inside this window
//    asks "did you order twice?" instead of recording a second order.
//  - ABANDONED_SWEEP_MS / ABANDONED_IDLE_MS: the sweep interval and how
//    long a draft must be idle before one gentle reminder, then close.
const VELOCITY_WINDOW_MS = Number(process.env.VELOCITY_WINDOW_MS ?? 10 * 60 * 1000);
const DUPLICATE_WINDOW_MS = Number(process.env.DUPLICATE_WINDOW_MS ?? 60 * 60 * 1000);
const ABANDONED_SWEEP_MS = Number(process.env.ABANDONED_SWEEP_MS ?? 15 * 60 * 1000);
const ABANDONED_IDLE_MS = Number(process.env.ABANDONED_IDLE_MS ?? 30 * 60 * 1000);
const MAX_INVALID_NAME = 3;
const MAX_INVALID_PHONE = 3;

/**
 * Effective dry-run: the dashboard test-mode switch is the control.
 * LOG_ONLY env only sets the safe default on first boot (a fresh DB seeds
 * test mode ON); after that the switch in the panel owns sending, so
 * turning test mode OFF in the dashboard really sends. Before this fix
 * LOG_ONLY permanently overrode the switch, so the switch moved but
 * nothing was ever sent while LOG_ONLY=true in Render — it looked broken.
 */
function isDryRun(): boolean {
  return getSetting('test_mode', LOG_ONLY ? '1' : '0') === '1';
}
function agentStopped(): boolean {
  return getSetting('agent_stopped', '0') === '1';
}
/** Token / IG id: the OAuth-connected store in the DB wins, env is fallback (test_n8n demo). */
function resolveToken(): string {
  const store = getStore();
  if (store?.access_token_enc) {
    const plain = decryptToken(store.access_token_enc);
    if (plain) return plain;
  }
  return PAGE_ACCESS_TOKEN;
}
function resolveIgId(): string {
  return getStore()?.ig_id || IG_ID;
}

// ---------------------------------------------------------------------------
// Catalog (v1 JSON — still the source for store/delivery/payment info)
// The PRODUCT list for replies comes from the DB (src/db.ts) so that edits
// made in the panel (PUT /api/products) change what the agent actually
// answers. The JSON file is only a fallback if the DB has no products.
// ---------------------------------------------------------------------------
type Product = {
  id: string;
  name_en: string;
  name_ar: string;
  price_sar: number;
  currency: string;
  sizes: string[];
  stock: Record<string, number>;
  fabric_en: string;
  fabric_ar: string;
};

function currencyLabel(cur: string): string {
  if (cur === 'SAR') return 'ريال';
  if (cur === 'MAD') return 'درهم';
  return cur;
}

/** Products the agent answers with — from the DB (panel-editable), JSON fallback. */
function replyProducts(): Product[] {
  try {
    const db = listProductsDb();
    if (db.length > 0) {
      return db.map((p) => {
        // ProductRow stores sizes/stock as JSON strings.
        const sizes: string[] = JSON.parse(p.sizes_json || '[]') as string[];
        // Normalize stock to a per-size object. A plain number means "total
        // stock" (what the panel table edits) — treat every size as available.
        // An empty object means "not tracked" — also available, not sold out.
        let stock: Record<string, number> = {};
        const raw: unknown = JSON.parse(p.stock_json || '{}');
        if (typeof raw === 'number') {
          for (const s of sizes) stock[s] = raw;
        } else if (raw && typeof raw === 'object') {
          stock = raw as Record<string, number>;
          if (Object.keys(stock).length === 0) for (const s of sizes) stock[s] = 1;
        } else {
          for (const s of sizes) stock[s] = 1;
        }
        return {
          id: p.id,
          name_en: p.name_en ?? p.name,
          name_ar: p.name_ar ?? p.name,
          price_sar: p.price,
          currency: p.currency ?? 'SAR',
          sizes,
          stock,
          fabric_en: p.fabric_en ?? '',
          fabric_ar: p.fabric_ar ?? '',
        };
      });
    }
  } catch (err) {
    console.warn('[catalog] DB products unreadable, falling back to JSON:', err);
  }
  return catalog.products.map((p) => ({ ...p, currency: catalog.currency }));
}
type Catalog = {
  store: { name_en: string; name_ar: string; country: string };
  currency: string;
  products: Product[];
  delivery: {
    saudi: { cost_sar: number; days: string };
    gulf: { cost_sar: number; days: string };
    note_en: string;
    note_ar: string;
  };
  payment: string[];
};

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.join(__dirname, '..');
const catalogPath = fs.existsSync(path.join(__dirname, 'products.json'))
  ? path.join(__dirname, 'products.json')
  : path.join(__dirname, '..', 'src', 'products.json'); // tsx dev: src/
const catalog: Catalog = JSON.parse(fs.readFileSync(catalogPath, 'utf-8')) as Catalog;

function findProduct(text: string): Product | undefined {
  const t = text.toLowerCase();
  const products = replyProducts();
  // Exact id or full product name first.
  const exact = products.find((p) => t.includes(p.id) || t.includes(p.name_en.toLowerCase()));
  if (exact) return exact;
  const isCaftan = t.includes('caftan') || t.includes('قفطان');
  const isAbaya = t.includes('abaya') || t.includes('عباية') || t.includes('عبايه');
  if (t.includes('classic') || t.includes('كلاسيك')) {
    return products.find((p) => p.id === (isCaftan ? 'caftan-classique-noir' : 'abaya-classic-black'));
  }
  if (t.includes('embroider') || t.includes('مطرز') || t.includes('brode') || t.includes('brodé')) {
    return products.find((p) => p.id === (isCaftan ? 'caftan-brode' : 'abaya-embroidery'));
  }
  if (t.includes('open') || t.includes('مفتوح')) {
    return products.find((p) => p.id === 'abaya-open-front');
  }
  if (t.includes('modern') || t.includes('moderne') || t.includes('عصري')) {
    return products.find((p) => p.id === 'caftan-moderne');
  }
  // Bare "the abaya" / "the caftan" with no qualifier → the flagship.
  if (isAbaya) return products.find((p) => p.id === 'abaya-classic-black');
  if (isCaftan) return products.find((p) => p.id === 'caftan-classique-noir');
  return undefined;
}

function formatProduct(p: Product): string {
  const inStock = p.sizes.filter((s) => (p.stock[s] ?? 0) > 0);
  const out = p.sizes.filter((s) => (p.stock[s] ?? 0) === 0);
  return [
    `${p.name_en} — ${p.name_ar}`,
    `Price: ${p.price_sar} ${p.currency} — السعر: ${p.price_sar} ${currencyLabel(p.currency)}`,
    `Fabric: ${p.fabric_en} — ${p.fabric_ar}`,
    `Sizes in stock: ${inStock.join(', ') || 'none'}${out.length ? ` (out of stock: ${out.join(', ')})` : ''}`,
    `Delivery: Saudi ${catalog.delivery.saudi.cost_sar} SAR (${catalog.delivery.saudi.days}) · Gulf ${catalog.delivery.gulf.cost_sar} SAR (${catalog.delivery.gulf.days})`,
    `Payment: ${catalog.payment.join(' · ')}`,
  ].join('\n');
}

function listProducts(): string {
  return replyProducts()
    .map((p) => `• ${p.name_en} — ${p.price_sar} ${p.currency} (${p.name_ar})`)
    .join('\n');
}

// ---------------------------------------------------------------------------
// Order state (in-memory for the demo; use Redis/Postgres in production)
// ---------------------------------------------------------------------------
/** In-progress order drafts live in the context store (src/context-store.ts:
 *  Redis when REDIS_URL is set, SQLite context_kv otherwise) — never only
 *  in memory, so a restart cannot lose a customer's half-finished order.
 *  The draft is loaded fresh for every message and saved after every
 *  change; `updatedAt` is the last customer-driven change. */
async function loadDraft(sender: string): Promise<OrderDraft> {
  return (await ctx.getOrderDraft(sender)) ?? { stage: 'idle', updatedAt: new Date().toISOString() };
}
async function saveDraft(sender: string, draft: OrderDraft): Promise<void> {
  draft.updatedAt = new Date().toISOString();
  await ctx.saveOrderDraft(sender, draft);
}
async function dropDraft(sender: string): Promise<void> {
  await ctx.deleteOrderDraft(sender);
}

/** Record an order in BOTH stores: the v1 JSON log (drives /api/stats + /panel)
 *  and the v2 SQLite DB (drives GET /api/orders). Same id in both. */
function recordOrderBoth(order: Parameters<typeof recordOrder>[0]) {
  const full = recordOrder(order);
  const prod = replyProducts().find((p) => p.id === full.productId);
  insertOrder({
    id: full.id, customer: full.customer, sender: full.sender, productId: full.productId,
    productName: full.productName, size: full.size, city: full.city, name: full.name,
    phone: full.phone, price: full.priceSar, currency: prod?.currency ?? 'SAR', status: full.status,
    payment: full.payment ?? '', createdAt: full.createdAt,
  });
  return full;
}

/** Change an order's status in BOTH stores (panel + DB agree). */
function setOrderStatusBoth(id: string, status: OrderStatus): void {
  updateOrderStatusDb(id, status);
  updateOrderStatusJson(id, status);
}

type OrderFieldPatch = Partial<{
  size: string; city: string; phone: string; productId: string;
  productName: string; price: number; payment: string; customer: string; name: string;
}>;

/** Change order fields in BOTH stores (DB uses `price`, JSON uses `priceSar`). */
function updateOrderFieldsBoth(id: string, fields: OrderFieldPatch): void {
  updateOrderFieldsDb(id, fields);
  const { price, ...rest } = fields;
  updateOrderFieldsJson(id, price !== undefined ? { ...rest, priceSar: price } : rest);
}

// ---------------------------------------------------------------------------
// Fake-order catching — phone + name validation (per-country rules).
// ---------------------------------------------------------------------------
/** Normalise a phone to E.164-ish "+<digits>" or null when it cannot even
 *  be parsed (wrong characters, <9 or >15 digits). */
function normalizePhone(raw: string): string | null {
  const cleaned = raw.replace(/[\s\-().]/g, '');
  if (!/^[+]?\d+$/.test(cleaned)) return null;
  let digits = cleaned.startsWith('+') ? cleaned.slice(1) : cleaned;
  if (cleaned.startsWith('00')) digits = cleaned.slice(2);
  if (digits.length < 9 || digits.length > 15) return null;
  return `+${digits}`;
}

type PhoneCheck =
  | { ok: true; normalized: string; country: 'SA' | 'MA' | 'EG' | 'other' }
  | { ok: false; reason: string };

/** Per-country rules: Saudi 9 digits starting with 5 after +966,
 *  Morocco 9 digits starting with 6/7 after +212, Egypt 10–11 digits
 *  starting with 1 after +20. With or without country code and spaces.
 *  Rejects all-same digits and anything under 9 digits. Other country
 *  codes with 9–15 digits are accepted (don't block legit Gulf/other
 *  customers); a bare number with no recognisable shape is rejected. */
function validatePhone(raw: string): PhoneCheck {
  const norm = normalizePhone(raw);
  if (!norm) return { ok: false, reason: 'too short or invalid characters' };
  const d = norm.slice(1);
  let national = d;
  let cc: 'SA' | 'MA' | 'EG' | null = null;
  if (d.startsWith('966')) { national = d.slice(3); cc = 'SA'; }
  else if (d.startsWith('212')) { national = d.slice(3); cc = 'MA'; }
  else if (d.startsWith('20')) { national = d.slice(2); cc = 'EG'; }
  else if (d.startsWith('0')) { national = d.slice(1); }
  if (/^(\d)\1+$/.test(national)) return { ok: false, reason: 'all digits are the same' };
  if (national.length < 9) return { ok: false, reason: 'too short — a real number has at least 9 digits' };
  if (cc === 'SA') {
    if (national.length !== 9 || !national.startsWith('5')) return { ok: false, reason: 'Saudi numbers are 9 digits starting with 5 after +966' };
    return { ok: true, normalized: norm, country: 'SA' };
  }
  if (cc === 'MA') {
    if (national.length !== 9 || !/^[67]/.test(national)) return { ok: false, reason: 'Moroccan numbers are 9 digits starting with 6 or 7 after +212' };
    return { ok: true, normalized: norm, country: 'MA' };
  }
  if (cc === 'EG') {
    if (!national.startsWith('1') || national.length < 10 || national.length > 11) return { ok: false, reason: 'Egyptian numbers are 10–11 digits starting with 1 after +20' };
    return { ok: true, normalized: norm, country: 'EG' };
  }
  if (national.length === 9 && national.startsWith('5')) return { ok: true, normalized: `+966${national}`, country: 'SA' };
  if (national.length === 9 && /^[67]/.test(national)) return { ok: true, normalized: `+212${national}`, country: 'MA' };
  if (national.length === 10 && national.startsWith('1')) return { ok: true, normalized: `+20${national}`, country: 'EG' };
  if (raw.trim().startsWith('+') || raw.trim().startsWith('00')) return { ok: true, normalized: norm, country: 'other' };
  return { ok: false, reason: 'unrecognised number — send it with the country code, e.g. +966 5…' };
}

const FAKE_NAMES = new Set(['test', 'testing', 'aaa', 'aaaa', 'xxx', 'xxxx', 'asdf', 'qwerty', 'test test', 'abc', 'abcd', 'name', 'no name', 'unknown']);

/** Nonsense-name check: rejects "test", "aaa", single letters,
 *  emoji-only names and anything with no letters at all. */
function isFakeName(name: string): boolean {
  const t = name.trim();
  if (t.length < 2) return true;
  if (FAKE_NAMES.has(t.toLowerCase())) return true;
  if (/^(.)\1+$/i.test(t)) return true;
  if (!/[A-Za-z\u0600-\u06FF]/.test(t)) return true;
  return false;
}

// ---------------------------------------------------------------------------
// Reply logic — rule-based first (deterministic, works without a key).
// Never invents prices: every price/size/stock answer comes from products.json.
// ---------------------------------------------------------------------------
const REFUND_WORDS = ['refund', 'استرجاع', 'ارجاع', 'إرجاع', 'complaint', 'شكوى', 'broken', 'wrong item', 'خطأ', 'damaged', 'تالف'];
const PRICE_WORDS = ['price', 'بكام', 'كم السعر', 'السعر', 'how much', 'how much is it', 'what is the price', 'whats the price', 'what’s the price', 'cost', 'ثمن', 'شحال', 'combien', 'ça coûte', 'ca coute', 'prix', 'le prix', 'بكم'];
const SIZE_WORDS = ['size', 'sizes', 'مقاس', 'مقاسات', 'taille', 'les tailles'];
const STOCK_WORDS = ['stock', 'available', 'متوفر', 'متوفرة', 'موجود', 'dispo', 'still available'];
const DELIVERY_WORDS = ['delivery', 'shipping', 'توصيل', 'شحن', 'livraison', 'توصيل', 'how long'];
const ORDER_WORDS = ['order', 'اطلب', 'أطلب', 'اريد', 'أريد', 'i want', 'buy', 'شراء', 'احجز', 'order it'];

function isArabic(text: string): boolean {
  return /[\u0600-\u06FF]/.test(text);
}

function humanHandoffReply(ar: boolean): string {
  return ar
    ? 'شكراً لتواصلك — سأحوّل طلبك لفريقنا وسيرد عليك شخص من المتجر قريباً. 🙏\nThank you — I’ve flagged this for our team and a human from the store will reply shortly.'
    : 'Thank you — I’ve flagged this for our team and a human from the store will reply shortly. 🙏\nشكراً لتواصلك — سأحوّل طلبك لفريقنا وسيرد عليك شخص من المتجر قريباً.';
}

/** Pure informational answers (price/size/stock/delivery) — no order
 *  state, no side effects. Used by ruleBasedReply and by the "??"
 *  follow-up, which re-answers the customer's last real question. */
function infoReply(text: string): string | null {
  const t = text.toLowerCase().trim();
  const product = findProduct(text);
  if (product && (PRICE_WORDS.some((w) => t.includes(w)) || SIZE_WORDS.some((w) => t.includes(w)) || STOCK_WORDS.some((w) => t.includes(w)))) {
    return `${formatProduct(product)}\n\nللطلب أرسل: "أريد الطلب".\nTo order, send: "I want to order".`;
  }
  if (PRICE_WORDS.some((w) => t.includes(w)) || SIZE_WORDS.some((w) => t.includes(w)) || STOCK_WORDS.some((w) => t.includes(w))) {
    return [
      'أهلاً! هذه منتجاتنا:',
      'Hello! Here are our products:',
      listProducts(),
      '',
      'أخبرني باسم المنتج وسأعطيك السعر والمقاسات المتوفرة والتوصيل.',
      'Tell me the product name and I’ll give you the price, available sizes and delivery.',
    ].join('\n');
  }
  if (DELIVERY_WORDS.some((w) => t.includes(w))) {
    return [
      `التوصيل في السعودية: ${catalog.delivery.saudi.cost_sar} ريال (${catalog.delivery.saudi.days})`,
      `Delivery in Saudi: ${catalog.delivery.saudi.cost_sar} SAR (${catalog.delivery.saudi.days})`,
      `دول الخليج: ${catalog.delivery.gulf.cost_sar} ريال (${catalog.delivery.gulf.days})`,
      `Gulf: ${catalog.delivery.gulf.cost_sar} SAR (${catalog.delivery.gulf.days})`,
      catalog.delivery.note_ar,
      catalog.delivery.note_en,
    ].join('\n');
  }
  return null;
}

/** A bare follow-up ("??", "؟؟", "and?") means "what about my question?" —
 *  its meaning depends on context: re-answer the customer's most recent
 *  real question from conversation history (price/size/delivery). Runs
 *  BEFORE the order state machine so a confused "??" mid-order is never
 *  saved as a name/phone/city. Returns null when there is no earlier
 *  informational question to re-answer. */
function historyFollowUpReply(sender: string, text: string): string | null {
  const t = text.trim();
  if (!/^[\?؟!\.\s]{1,5}$/.test(t)) return null;
  let rows: MessageRow[];
  try {
    rows = getMessages(sender).slice(-6);
  } catch {
    return null;
  }
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    if (row.direction !== 'inbound' || !row.text) continue;
    const prior = row.text.trim();
    if (prior === t) continue; // the "??" itself (just stored), or an earlier one
    const candidate = prior.replace(/^\[(voice|photo)\]\s*/, '');
    const answer = infoReply(candidate);
    if (answer) return answer;
  }
  return null;
}

// --- Buying-from-chat intercepts ------------------------------------------
// These run BEFORE the order state machine, so a cancel / change /
// question never gets swallowed as a name, phone or city. Every handler
// returns null when it does not apply.
const CANCEL_WORDS = ['cancel', 'annuler', 'إلغاء', 'الغي', 'الغاء', 'cancel my order', 'cancel the order', 'cancel order'];
const CHANGE_VERBS = ['change', 'modify', 'update', 'switch', 'غيّر', 'غير', 'بدّل', 'بدل', 'تغيير'];
const REFUSED_WORDS = ['refused', 'refuse the delivery', 'refuse delivery', "didn't accept", 'did not accept', "won't accept", 'رفضت', 'ما استلمت', 'لم استلم', 'لم أستلم', 'رفض الاستلام'];
const DISCOUNT_WORDS = ['discount', 'cheaper', 'lower price', 'negotiat', 'promo', 'خصم', 'تخفيض', 'أرخص', 'سعر أقل', 'سعر اقل'];
const RETURN_WORDS = ['return', 'exchange', 'استبدال', 'تبديل', 'ارجاع', 'إرجاع'];

/** Flag a conversation for a human in BOTH stores (JSON log + SQLite). */
function flagHuman(sender: string, text: string, type: 'refund' | 'complaint' | 'custom' | 'other', reason: string): void {
  recordHuman({ type, sender, username: '', text, reason });
  insertHuman({ type, sender, text, reason });
}

/** "cancel order 5" / "cancel Ahmed's order" / "change the order of X" —
 *  ISOLATION: a customer must never control another customer's order. */
function looksLikeOtherOrder(t: string): boolean {
  return /\border\s*#?\s*\d+\b/.test(t) || /\b(order of|order for)\b/.test(t) || /'s order\b/.test(t);
}

function isolationReply(ar: boolean): string {
  return ar
    ? 'عذراً، لا أستطيع تغيير إلا طلباتك أنت. إذا أردت إلغاء طلبك اكتب "إلغاء طلبي".\nSorry — I can only change your own orders. To cancel your order write "cancel my order".'
    : 'Sorry — I can only change your own orders. To cancel your order write "cancel my order".\nعذراً، لا أستطيع تغيير إلا طلباتك أنت.';
}

function alreadyOnItsWayReply(ar: boolean): string {
  return ar
    ? 'طلبك في الطريق بالفعل ولا يمكن إلغاؤه أو تغييره الآن. يمكنك طلب الإرجاع عند الاستلام، أو سأحوّل طلبك لفريقنا للمساعدة.\nYour order is already on its way and cannot be cancelled or changed now. You can request a return on delivery, or I can pass this to our team.'
    : 'Your order is already on its way and cannot be cancelled or changed now. You can request a return on delivery, or I can pass this to our team.\nطلبك في الطريق بالفعل ولا يمكن إلغاؤه أو تغييره الآن.';
}

function invalidPhoneReply(ar: boolean, reason: string): string {
  return ar
    ? `رقم الجوال غير صحيح (${reason}). من فضلك أرسل رقماً حقيقياً مع رمز الدولة (مثال: ‎+966 5...).\nThat phone number doesn’t look right (${reason}). Please send a real number with the country code (e.g. +966 5…).`
    : `That phone number doesn’t look right (${reason}). Please send a real number with the country code (e.g. +966 5…).\nرقم الجوال غير صحيح — أرسل رقماً حقيقياً مع رمز الدولة.`;
}

function paymentListReply(ar: boolean): string {
  const methods = catalog.payment.join(', ');
  return ar
    ? `طرق الدفع المتاحة: ${methods}. أي طريقة تريد؟\nAvailable payment methods: ${methods}. Which one would you like?`
    : `Available payment methods: ${methods}. Which one would you like?\nطرق الدفع المتاحة: ${methods}.`;
}

const PAYMENT_ALIASES: Record<string, string[]> = {
  cod: ['cod', 'cash on delivery', 'cash', 'الدفع عند الاستلام'],
  mada: ['mada', 'مدى'],
  visa: ['visa'],
  mastercard: ['mastercard', 'master card'],
  'apple pay': ['apple pay'],
  cih: ['cih'],
  attijari: ['attijari'],
  'cash plus': ['cash plus'],
};

/** Match a payment method the store actually offers (catalog.payment). */
function matchPaymentMethod(text: string): string | null {
  const t = text.toLowerCase();
  for (const method of catalog.payment) {
    const low = method.toLowerCase();
    const keys = [low];
    for (const [label, aliases] of Object.entries(PAYMENT_ALIASES)) {
      if (low.includes(label)) keys.push(...aliases);
    }
    if (keys.some((k) => k && t.includes(k))) return method;
  }
  return null;
}

/** The value after "to" / "إلى" / ":" — "change city to Jeddah" → "Jeddah". */
function extractValueAfter(text: string): string | null {
  const m = text.match(/(?:\bto\b|إلى|:)\s*(.+)$/i);
  const v = m?.[1]?.trim().replace(/[?.!]+$/, '');
  return v || null;
}

function extractSize(text: string): string | null {
  const m = text.toUpperCase().match(/\b(XXL|XL|XS|S|M|L)\b/);
  return m ? m[1] : null;
}

function extractPhoneToken(text: string): string | null {
  const m = text.match(/\+?[\d][\d\s\-().]{7,}/);
  return m ? m[0].trim() : null;
}

/** The product the customer last asked about by photo (vision), so
 *  "I want to order it" after a photo orders the right product. */
async function getLastProduct(sender: string): Promise<Product | undefined> {
  const id = await ctx.kvGet(`lastproduct:${sender}`);
  return id ? replyProducts().find((p) => p.id === id) : undefined;
}

async function rememberLastProduct(sender: string, productId: string): Promise<void> {
  try {
    await ctx.kvSet(`lastproduct:${sender}`, productId, 7 * 24 * 60 * 60 * 1000);
  } catch {
    // Non-fatal: the photo order falls back to asking which product.
    console.warn('[context] last-product memory failed (non-fatal).');
  }
}

/** The next question for an in-progress order (used after a mid-order
 *  change, so the customer is never left hanging). */
function pendingQuestion(draft: OrderDraft, ar: boolean): string {
  const p = replyProducts().find((x) => x.id === draft.productId);
  if (draft.stage === 'awaiting_name') return 'ما هو الاسم الكامل؟\nWhat is your full name?';
  if (draft.stage === 'awaiting_phone') return 'ما هو رقم الجوال؟\nWhat is your phone number?';
  if (draft.stage === 'awaiting_city') return 'ما هي المدينة؟ (مثال: الرياض / جدة / دبي)\nWhich city? (e.g. Riyadh / Jeddah / Dubai)';
  if (draft.stage === 'awaiting_size') {
    const sizes = p ? p.sizes.filter((s) => (p.stock[s] ?? 0) > 0).join(', ') : 'S, M, L, XL, XXL';
    return `ما هو المقاس؟ المتاح: ${sizes}\nWhat size? Available: ${sizes}`;
  }
  if (draft.stage === 'awaiting_duplicate_confirm') return duplicateQuestion(draft, ar);
  return '';
}

function duplicateQuestion(draft: OrderDraft, ar: boolean): string {
  const p = replyProducts().find((x) => x.id === draft.productId);
  return ar
    ? `لاحظت أنك طلبت ${p ? p.name_ar : 'هذا المنتج'} (${draft.size ?? ''}) قبل قليل. هل طلبت مرتين بالخطأ؟ أجب "نعم" لتأكيد الطلب الثاني، أو "لا" لإلغائه.\nIt looks like you already ordered this (${p ? p.name_en : 'this product'}, size ${draft.size ?? ''}) a short while ago. Did you order twice by mistake? Reply "yes" to confirm the second order, or "no" to cancel it.`
    : `It looks like you already ordered this (${p ? p.name_en : 'this product'}, size ${draft.size ?? ''}) a short while ago. Did you order twice by mistake? Reply "yes" to confirm the second order, or "no" to cancel it.\nلاحظت أنك طلبت هذا المنتج قبل قليل — هل طلبت مرتين بالخطأ؟ أجب "نعم" لتأكيد الطلب الثاني، أو "لا" لإلغائه.`;
}

/** A cancel COMMAND: the message consists of a cancel word (optionally
 *  preceded by "please" / "I want to" and followed by "my order" etc.).
 *  A plain substring match would misfire on a real name — "Sara Cancel"
 *  is a name, not a command. */
const CANCEL_COMMAND_RE = /^(?:(?:please|من فضلك|لو سمحت|i want to|i'd like to|i would like to|أريد|اريد|je veux|je voudrais)\s+)?(?:cancel(?:led)?|annuler|إلغاء|الغي|الغاء)(?:\s+(?:my|the|this|that|it|order|طلب|طلبي|الطلب|commande|ma|mon|la|le|please|من فضلك))*\s*[.!؟?]*$/i;

/** Cancel words at any stage. Never touches another customer's order. */
async function handleCancel(sender: string, text: string, draft: OrderDraft): Promise<string | null> {
  const t = text.toLowerCase().trim();
  if (!CANCEL_WORDS.some((w) => t.includes(w))) return null;
  const ar = isArabic(text);
  // "cancel order 5" / "cancel Ahmed's order" — isolation first, even
  // when the message is not a bare cancel command.
  if (looksLikeOtherOrder(t)) {
    flagHuman(sender, text, 'custom', 'Customer tried to cancel/change an order by number or another name — refused (isolation rule).');
    return isolationReply(ar);
  }
  if (!CANCEL_COMMAND_RE.test(t)) return null; // e.g. "Sara Cancel" is a name, not a command
  // Mid-order (no saved order yet) — drop the in-progress order.
  if (draft.stage !== 'idle') {
    await dropDraft(sender);
    console.log(`[cancel] In-progress order for ${sender} dropped by customer.`);
    return ar
      ? 'تم إلغاء طلبك. إذا أردت الطلب لاحقاً أرسل "أريد الطلب".\nYour order has been cancelled. Send "I want to order" anytime to order again.'
      : 'Your order has been cancelled. Send "I want to order" anytime to order again.\nتم إلغاء طلبك.';
  }
  // Saved order, still new/unconfirmed — cancel it.
  const open = getLatestOpenOrderBySender(sender);
  if (open) {
    setOrderStatusBoth(open.id, 'cancelled');
    console.log(`[cancel] Order ${open.id} for ${sender} cancelled by customer.`);
    return ar
      ? `تم إلغاء طلبك (${open.product_name ?? ''}) — لن يتم شحنه. إذا أردت الطلب مرة أخرى أرسل "أريد الطلب".\nYour order (${open.product_name ?? ''}) has been cancelled — it will not be shipped.`
      : `Your order (${open.product_name ?? ''}) has been cancelled — it will not be shipped.\nتم إلغاء طلبك.`;
  }
  // Already confirmed/shipped/delivered — do NOT cancel silently.
  const latest = getLatestOrderBySender(sender);
  if (latest && ['confirmed', 'shipped', 'delivered'].includes(latest.status)) {
    flagHuman(sender, text, 'other', `Customer asked to cancel an order that is already ${latest.status} — offered return / human help.`);
    return alreadyOnItsWayReply(ar);
  }
  return ar
    ? 'ليس لديك طلب حالي لإلغائه. إذا أردت الطلب أرسل "أريد الطلب".\nYou have no current order to cancel. Send "I want to order" to order.'
    : 'You have no current order to cancel. Send "I want to order" to order.\nليس لديك طلب حالي لإلغائه.';
}

type ChangeField = 'size' | 'city' | 'phone' | 'product' | 'payment' | 'address' | 'name' | 'bare';

function changeField(text: string): ChangeField | null {
  const t = text.toLowerCase();
  if (!CHANGE_VERBS.some((w) => t.includes(w))) return null;
  if (/\b(size|taille|مقاس)\b/.test(t)) return 'size';
  if (/\b(payment|pay|الدفع|طريقة الدفع)\b/.test(t)) return 'payment';
  if (/\b(city|address|ville|adresse|المدينة|العنوان)\b/.test(t)) return 'address';
  if (/\b(phone|number|numéro|téléphone|الجوال|الهاتف|الرقم)\b/.test(t)) return 'phone';
  if (/\b(name|الاسم)\b/.test(t)) return 'name';
  if (/\b(product|abaya|caftan|item|المنتج|العباية|القفطان)\b/.test(t)) return 'product';
  if (/\border\b/.test(t)) return 'bare';
  return null;
}

/** Change a field of the IN-PROGRESS order, then re-ask the pending
 *  question. When the change IS the answer to the pending question
 *  (e.g. "change city to Jeddah" while waiting for the city), it is fed
 *  to the state machine as the answer. */
async function changeDraftField(sender: string, text: string, draft: OrderDraft, field: Exclude<ChangeField, 'bare'>, ar: boolean): Promise<string> {
  if (field === 'product') {
    const p = findProduct(text);
    if (!p) return ar ? `أي منتج تريد؟\n${listProducts()}\nWhich product would you like?` : `Which product would you like?\n${listProducts()}`;
    draft.productId = p.id;
    await saveDraft(sender, draft);
    return `${ar ? `تم تغيير المنتج إلى ${p.name_ar} (${p.price_sar} ${p.currency}).` : `Product changed to ${p.name_en} (${p.price_sar} ${p.currency}).`}\n${pendingQuestion(draft, ar)}`;
  }
  if (field === 'payment') {
    const method = matchPaymentMethod(text);
    if (!method) return paymentListReply(ar);
    draft.payment = method;
    await saveDraft(sender, draft);
    return `${ar ? `تم تغيير طريقة الدفع إلى ${method}.` : `Payment method changed to ${method}.`}\n${pendingQuestion(draft, ar)}`;
  }
  if (field === 'size') {
    const size = extractSize(text);
    if (!size) return ar ? 'أي مقاس تريد؟ (مثال: M)\nWhich size would you like? (e.g. M)' : 'Which size would you like? (e.g. M)';
    if (draft.stage === 'awaiting_size') return handleSizeAnswer(sender, draft, size, ar);
    draft.size = size;
    await saveDraft(sender, draft);
    return `${ar ? `تم تغيير المقاس إلى ${size}.` : `Size changed to ${size}.`}\n${pendingQuestion(draft, ar)}`;
  }
  if (field === 'address') {
    const city = extractValueAfter(text);
    if (!city) return ar ? 'ما هي المدينة الجديدة؟\nWhat is the new city?' : 'What is the new city?';
    if (draft.stage === 'awaiting_city') {
      draft.city = city;
      draft.stage = 'awaiting_size';
      await saveDraft(sender, draft);
      return pendingQuestion(draft, ar);
    }
    draft.city = city;
    await saveDraft(sender, draft);
    return `${ar ? `تم تغيير مدينة التوصيل إلى ${city}.` : `Delivery city changed to ${city}.`}\n${pendingQuestion(draft, ar)}`;
  }
  if (field === 'phone') {
    const raw = extractPhoneToken(text);
    if (!raw) return ar ? 'ما هو رقم الجوال الجديد؟\nWhat is the new phone number?' : 'What is the new phone number?';
    const check = validatePhone(raw);
    if (!check.ok) return invalidPhoneReply(ar, check.reason);
    if (draft.stage === 'awaiting_phone') {
      draft.phone = check.normalized;
      draft.stage = 'awaiting_city';
      await saveDraft(sender, draft);
      return pendingQuestion(draft, ar);
    }
    draft.phone = check.normalized;
    await saveDraft(sender, draft);
    return `${ar ? `تم تغيير رقم الجوال إلى ${check.normalized}.` : `Phone number changed to ${check.normalized}.`}\n${pendingQuestion(draft, ar)}`;
  }
  // field === 'name'
  const name = extractValueAfter(text);
  if (!name || isFakeName(name)) return ar ? 'من فضلك أرسل الاسم الحقيقي الكامل.\nPlease send the real full name.' : 'Please send the real full name.';
  if (draft.stage === 'awaiting_name') {
    draft.name = name;
    draft.stage = 'awaiting_phone';
    await saveDraft(sender, draft);
    return pendingQuestion(draft, ar);
  }
  draft.name = name;
  await saveDraft(sender, draft);
  return `${ar ? `تم تغيير الاسم إلى ${name}.` : `Name changed to ${name}.`}\n${pendingQuestion(draft, ar)}`;
}

/** Change a field of the SAVED order (only the sender's own latest open
 *  order — new / needs_review). Confirmed/shipped/delivered cannot be
 *  changed silently; the customer gets the return/human offer instead. */
async function changeSavedOrder(sender: string, text: string, order: OrderRow, field: Exclude<ChangeField, 'bare'>, ar: boolean): Promise<string> {
  if (field === 'size') {
    const size = extractSize(text);
    if (!size) return ar ? 'أي مقاس تريد؟ (مثال: M)\nWhich size would you like? (e.g. M)' : 'Which size would you like? (e.g. M)';
    const p = replyProducts().find((x) => x.id === order.product_id);
    if (!p) {
      flagHuman(sender, text, 'custom', 'Customer asked to change the size of an order whose product is no longer in the catalog.');
      return humanHandoffReply(ar);
    }
    if (!p.sizes.includes(size)) {
      const avail = p.sizes.filter((s) => (p.stock[s] ?? 0) > 0).join(', ');
      return ar ? `المقاس ${size} غير متوفر لهذا المنتج. المتاح: ${avail}` : `Size ${size} is not available for this product. Available: ${avail}`;
    }
    if ((p.stock[size] ?? 0) <= 0) {
      const avail = p.sizes.filter((s) => (p.stock[s] ?? 0) > 0).join(', ');
      return ar ? `عذراً، المقاس ${size} غير متوفر حالياً. المتاح: ${avail}` : `Sorry, size ${size} is out of stock right now. Available: ${avail}`;
    }
    updateOrderFieldsBoth(order.id, { size });
    return ar ? `تم تغيير المقاس إلى ${size} لطلب ${p.name_ar}.` : `Size changed to ${size} for your ${p.name_en} order.`;
  }
  if (field === 'address') {
    const city = extractValueAfter(text);
    if (!city) return ar ? 'ما هي المدينة الجديدة؟\nWhat is the new city?' : 'What is the new city?';
    updateOrderFieldsBoth(order.id, { city });
    return ar ? `تم تغيير مدينة التوصيل إلى ${city}.` : `Delivery city changed to ${city}.`;
  }
  if (field === 'phone') {
    const raw = extractPhoneToken(text);
    if (!raw) return ar ? 'ما هو رقم الجوال الجديد؟\nWhat is the new phone number?' : 'What is the new phone number?';
    const check = validatePhone(raw);
    if (!check.ok) return invalidPhoneReply(ar, check.reason);
    updateOrderFieldsBoth(order.id, { phone: check.normalized });
    return ar ? `تم تغيير رقم الجوال إلى ${check.normalized}.` : `Phone number changed to ${check.normalized}.`;
  }
  if (field === 'product') {
    const p = findProduct(text);
    if (!p) return ar ? `أي منتج تريد؟\n${listProducts()}` : `Which product would you like?\n${listProducts()}`;
    updateOrderFieldsBoth(order.id, { productId: p.id, productName: p.name_en, price: p.price_sar });
    return ar ? `تم تغيير المنتج إلى ${p.name_ar} (${p.price_sar} ${p.currency}).` : `Product changed to ${p.name_en} (${p.price_sar} ${p.currency}).`;
  }
  if (field === 'payment') {
    const method = matchPaymentMethod(text);
    if (!method) return paymentListReply(ar);
    updateOrderFieldsBoth(order.id, { payment: method });
    return ar ? `تم تغيير طريقة الدفع إلى ${method}.` : `Payment method changed to ${method}.`;
  }
  // field === 'name'
  const name = extractValueAfter(text);
  if (!name || isFakeName(name)) return ar ? 'من فضلك أرسل الاسم الحقيقي الكامل.\nPlease send the real full name.' : 'Please send the real full name.';
  updateOrderFieldsBoth(order.id, { name, customer: name });
  return ar ? `تم تغيير الاسم إلى ${name}.` : `Name changed to ${name}.`;
}

async function handleChange(sender: string, text: string, draft: OrderDraft): Promise<string | null> {
  const field = changeField(text);
  if (!field) return null;
  const ar = isArabic(text);
  if (looksLikeOtherOrder(text.toLowerCase())) {
    flagHuman(sender, text, 'custom', 'Customer tried to cancel/change an order by number or another name — refused (isolation rule).');
    return isolationReply(ar);
  }
  if (field === 'bare') {
    return ar
      ? 'ماذا تريد تغييره — المقاس، المدينة، الجوال، المنتج أو الدفع؟\nWhat would you like to change — size, city, phone, product or payment?'
      : 'What would you like to change — size, city, phone, product or payment?\nماذا تريد تغييره — المقاس، المدينة، الجوال، المنتج أو الدفع؟';
  }
  if (draft.stage !== 'idle') return changeDraftField(sender, text, draft, field, ar);
  const open = getLatestOpenOrderBySender(sender);
  if (!open) {
    const latest = getLatestOrderBySender(sender);
    if (latest && ['confirmed', 'shipped', 'delivered'].includes(latest.status)) {
      flagHuman(sender, text, 'other', `Customer asked to change an order that is already ${latest.status} — offered return / human help.`);
      return alreadyOnItsWayReply(ar);
    }
    return ar
      ? 'ليس لديك طلب حالي لتغييره. إذا أردت الطلب أرسل "أريد الطلب".\nYou have no current order to change. Send "I want to order" to order.'
      : 'You have no current order to change. Send "I want to order" to order.\nليس لديك طلب حالي لتغييره.';
  }
  return changeSavedOrder(sender, text, open, field, ar);
}

function isStatusQuery(t: string): boolean {
  const orderWord = /\b(order|طلب|طلبي|commande)\b/.test(t);
  const whereWord = /\b(where is|where's|track|status|suivi|suivre|وين|أين|فين|حالة|تتبع|où est)\b/.test(t);
  return orderWord && whereWord;
}

function orderStatusReply(order: OrderRow, ar: boolean): string {
  const statusText: Record<string, [string, string]> = {
    new: ['الحالة: تم استلام طلبك — سيتصل بك المتجر للتأكيد قبل الشحن.', 'Order status: received — the store will call you to confirm before shipping.'],
    needs_review: ['الحالة: طلبك قيد المراجعة من فريق المتجر — سيتم تأكيده قريباً.', 'Order status: under review — the store team is reviewing your order and will confirm it shortly.'],
    confirmed: ['الحالة: تم تأكيد طلبك — يتم تجهيزه الآن.', 'Order status: confirmed — it is being prepared.'],
    shipped: ['الحالة: طلبك في الطريق إليك!', 'Order status: shipped — on its way to you!'],
    delivered: ['الحالة: تم توصيل طلبك. شكراً لك!', 'Order status: delivered — thank you!'],
    cancelled: ['الحالة: تم إلغاء طلبك.', 'Order status: cancelled.'],
    refused: ['الحالة: تم تسجيل رفض الاستلام — سيتواصل معك فريق المتجر.', 'Order status: refused delivery — the store team will contact you.'],
  };
  const [arText, enText] = statusText[order.status] ?? ['حالة طلبك قيد التحديث — سيتواصل معك المتجر.', 'Your order status is being updated — the store will contact you.'];
  const product = order.product_name ?? '';
  const size = order.size ? ` (${order.size})` : '';
  const city = order.city ? ` — ${order.city}` : '';
  return ar ? `${arText}\n${product}${size}${city}` : `${enText}\n${product}${size}${city}`;
}

async function handleStatusQuery(sender: string, text: string, draft: OrderDraft): Promise<string | null> {
  const t = text.toLowerCase();
  if (!isStatusQuery(t)) return null;
  const ar = isArabic(text);
  if (draft.stage !== 'idle') {
    const p = replyProducts().find((x) => x.id === draft.productId);
    return ar
      ? `طلبك قيد الإكمال: ${p ? p.name_ar : ''} — ${pendingQuestion(draft, ar)}`
      : `Your order is still being placed: ${p ? p.name_en : ''} — ${pendingQuestion(draft, ar)}`;
  }
  const order = getLatestOrderBySender(sender);
  if (!order) {
    return ar
      ? 'ليس لديك طلب حالي. إذا أردت الطلب أرسل "أريد الطلب".\nYou have no current order. Send "I want to order" to order.'
      : 'You have no current order. Send "I want to order" to order.\nليس لديك طلب حالي.';
  }
  return orderStatusReply(order, ar);
}

async function handleRefused(sender: string, text: string): Promise<string | null> {
  const t = text.toLowerCase();
  if (!REFUSED_WORDS.some((w) => t.includes(w))) return null;
  const ar = isArabic(text);
  const candidate = getLatestOpenOrderBySender(sender) ?? getLatestOrderBySender(sender);
  const live = candidate && ['new', 'needs_review', 'confirmed', 'shipped'].includes(candidate.status) ? candidate : null;
  if (live) {
    setOrderStatusBoth(live.id, 'refused');
    flagHuman(sender, text, 'complaint', `Customer refused delivery of ${live.product_name ?? 'an order'} — no reship without store confirmation.`);
    console.log(`[refused] Order ${live.id} for ${sender} marked refused.`);
  } else {
    flagHuman(sender, text, 'complaint', 'Customer mentioned refusing a delivery but no live order was found.');
  }
  return ar
    ? 'تم تسجيل ذلك — لن نعيد الشحن دون تأكيد منك. سيتواصل معك فريق المتجر.\nNoted — we will not reship without your confirmation. The store team will contact you.'
    : 'Noted — we will not reship without your confirmation. The store team will contact you.\nتم تسجيل ذلك — لن نعيد الشحن دون تأكيد منك.';
}

function handleDiscount(sender: string, text: string): string | null {
  const t = text.toLowerCase();
  if (!DISCOUNT_WORDS.some((w) => t.includes(w))) return null;
  const ar = isArabic(text);
  flagHuman(sender, text, 'custom', 'Customer asked for a discount / price negotiation — no discount without store approval.');
  return ar
    ? 'لا أستطيع تقديم خصم بنفسي — حوّلت طلبك لفريق المتجر وسيرد عليك قريباً.\nI can’t offer a discount myself — I’ve flagged this for the store team and they will reply shortly.'
    : 'I can’t offer a discount myself — I’ve flagged this for the store team and they will reply shortly.\nلا أستطيع تقديم خصم بنفسي — حوّلت طلبك لفريق المتجر وسيرد عليك قريباً.';
}

function handleReturns(sender: string, text: string): string | null {
  const t = text.toLowerCase();
  if (!RETURN_WORDS.some((w) => t.includes(w))) return null;
  const ar = isArabic(text);
  flagHuman(sender, text, 'custom', 'Customer asked for a return/exchange — human handling.');
  return humanHandoffReply(ar);
}

/** Record the order once every field is known. Fake-order checks run
 *  here (never before — the order is only real at completion):
 *  - gift: phone differs from the sender's order history
 *  - velocity: same sender (or same phone, other sender) ordered again
 *    inside VELOCITY_WINDOW_MS
 *  - refused history: this phone refused a delivery before
 *  Any flag → status 'needs_review' + human queue, never auto-shipped. */
async function completeOrder(sender: string, draft: OrderDraft, size: string): Promise<string> {
  const p = replyProducts().find((x) => x.id === draft.productId);
  if (!p) {
    flagHuman(sender, size, 'custom', 'Order completed but the product is no longer in the catalog — flagged for a human.');
    await dropDraft(sender);
    return humanHandoffReply(isArabic(size));
  }
  const price = p.price_sar;
  const flags: string[] = [];
  const windowStart = new Date(Date.now() - VELOCITY_WINDOW_MS).toISOString();
  const windowMin = Math.round(VELOCITY_WINDOW_MS / 60000);
  const phone = draft.phone ?? '';
  const priorBySender = listOrdersBySender(sender).filter((o) => o.status !== 'cancelled' && o.status !== 'refused');
  if (priorBySender.length > 0 && phone && priorBySender.some((o) => o.phone && o.phone !== phone)) {
    flags.push('phone differs from sender history (possible gift order)');
  }
  const recentBySender = priorBySender.filter((o) => o.created_at >= windowStart);
  if (recentBySender.length > 0) {
    flags.push(`velocity: sender placed ${recentBySender.length} order(s) in the last ${windowMin} minutes`);
  }
  const recentByPhoneOther = listOrdersByPhone(phone).filter((o) => o.created_at >= windowStart && o.status !== 'cancelled' && o.sender !== sender);
  if (recentByPhoneOther.length > 0) {
    flags.push(`velocity: same phone used by another sender (${recentByPhoneOther.length} order(s)) in the last ${windowMin} minutes`);
  }
  if (phone && listOrdersByPhone(phone).some((o) => o.status === 'refused')) {
    flags.push('phone has a past refused delivery');
  }
  const status: OrderStatus = flags.length > 0 ? 'needs_review' : 'new';
  const full = recordOrderBoth({
    customer: draft.name ?? sender, sender, productId: p.id, productName: p.name_en,
    size, city: draft.city ?? '', name: draft.name ?? '', phone, priceSar: price,
    status, payment: draft.payment ?? '',
  });
  // Order cooldown markers (fast path for the next velocity check; the
  // DB order history above is authoritative if these are lost).
  try {
    await ctx.kvSet(`cooldown:order:${sender}`, full.id, VELOCITY_WINDOW_MS);
    if (phone) await ctx.kvSet(`cooldown:order:phone:${phone}`, full.id, VELOCITY_WINDOW_MS);
  } catch {
    console.warn('[context] order cooldown marker failed (non-fatal — DB history is authoritative).');
  }
  if (flags.length > 0) {
    const reason = `Order flagged needs_review: ${flags.join('; ')}`;
    flagHuman(sender, `Order ${p.name_en} (${size}) — ${draft.name ?? ''}, ${phone}, ${draft.city ?? ''}`, 'custom', reason);
    console.log(`[fake-order] Order ${full.id} for ${sender} flagged needs_review: ${flags.join('; ')}`);
  }
  await dropDraft(sender);
  const lines = [
    'تم استلام طلبك! ✅',
    `${p.name_en} — ${p.name_ar}`,
    `Size: ${size} · Price: ${price} ${p.currency}`,
    `Name: ${draft.name ?? ''} · Phone: ${phone} · City: ${draft.city ?? ''}`,
  ];
  if (status === 'needs_review') {
    lines.push(
      'طلبك قيد المراجعة من فريقنا — سيتصلون بك للتأكيد قبل الشحن.',
      'Your order has been received and is being reviewed by our team — they will call you to confirm before shipping.',
    );
  } else {
    lines.push(
      'سنتصل بك للتأكيد قبل الشحن. الدفع عند الاستلام متاح في السعودية.',
      'Order received! We will call you to confirm before shipping. Cash on delivery is available in Saudi Arabia.',
    );
  }
  return lines.join('\n');
}

/** The size answer: validate, check stock, check for a duplicate order,
 *  then complete. Never confirms a size that is not in stock. */
async function handleSizeAnswer(sender: string, draft: OrderDraft, sizeRaw: string, ar: boolean): Promise<string> {
  const size = sizeRaw.trim().toUpperCase();
  const p = replyProducts().find((x) => x.id === draft.productId);
  if (!p) {
    flagHuman(sender, sizeRaw, 'custom', 'Order size given but the product is no longer in the catalog — flagged for a human.');
    await dropDraft(sender);
    return humanHandoffReply(ar);
  }
  if (!p.sizes.includes(size)) {
    const avail = p.sizes.filter((s) => (p.stock[s] ?? 0) > 0).join(', ');
    return ar
      ? `المقاس ${size} غير متوفر لهذا المنتج. المتاح: ${avail}\nSize ${size} is not available for this product. Available: ${avail}`
      : `Size ${size} is not available for this product. Available: ${avail}\nالمقاس ${size} غير متوفر لهذا المنتج. المتاح: ${avail}`;
  }
  if ((p.stock[size] ?? 0) <= 0) {
    const avail = p.sizes.filter((s) => (p.stock[s] ?? 0) > 0).join(', ');
    return ar
      ? `عذراً، المقاس ${size} غير متوفر حالياً. المتاح: ${avail} — اختر مقاساً آخر، أو أخبرني لأضعك في قائمة الانتظار.\nSorry, size ${size} is out of stock right now. Available: ${avail} — pick another size, or tell me and I’ll put you on the waitlist.`
      : `Sorry, size ${size} is out of stock right now. Available: ${avail} — pick another size, or tell me and I’ll put you on the waitlist.\nعذراً، المقاس ${size} غير متوفر حالياً. المتاح: ${avail}`;
  }
  // Duplicate: same sender + same product, still live, inside the window —
  // ask "did you order twice?" instead of recording a second order.
  const dupWindowStart = new Date(Date.now() - DUPLICATE_WINDOW_MS).toISOString();
  const dup = listOrdersBySender(sender).find(
    (o) => o.product_id === p.id && ['new', 'confirmed', 'needs_review', 'shipped'].includes(o.status) && o.created_at >= dupWindowStart,
  );
  if (dup) {
    draft.size = size;
    draft.stage = 'awaiting_duplicate_confirm';
    await saveDraft(sender, draft);
    return duplicateQuestion(draft, ar);
  }
  return completeOrder(sender, draft, size);
}

async function ruleBasedReply(sender: string, text: string): Promise<string | null> {
  // Bare follow-up ("??") — answer from history, before anything else.
  const followUp = historyFollowUpReply(sender, text);
  if (followUp) return followUp;
  const ar = isArabic(text);
  const t = text.toLowerCase().trim();
  // The draft is loaded fresh for every message (context store) and
  // saved after every change — a restart never loses a half-finished order.
  const state = await loadDraft(sender);

  // Intercepts first: cancel / change / status / refused / discount /
  // returns / refund must never be swallowed as a name, phone or city.
  const cancel = await handleCancel(sender, text, state);
  if (cancel) return cancel;
  const change = await handleChange(sender, text, state);
  if (change) return change;
  const statusQ = await handleStatusQuery(sender, text, state);
  if (statusQ) return statusQ;
  const refused = await handleRefused(sender, text);
  if (refused) return refused;
  const discount = handleDiscount(sender, text);
  if (discount) return discount;
  const returns = handleReturns(sender, text);
  if (returns) return returns;
  if (REFUND_WORDS.some((w) => t.includes(w))) return humanHandoffReply(ar);

  // Start a new order — or guard: a new order while one is in progress
  // asks the customer to finish or cancel first.
  if (ORDER_WORDS.some((w) => t.includes(w))) {
    if (state.stage !== 'idle') {
      return ar
        ? 'لديك طلب قيد الإكمال — أكمل هذا الطلب أولاً أو اكتب "إلغاء" لإلغائه.\nYou already have an order in progress — finish it first, or write "cancel" to cancel it.'
        : 'You already have an order in progress — finish it first, or write "cancel" to cancel it.\nلديك طلب قيد الإكمال — أكمل هذا الطلب أولاً أو اكتب "إلغاء" لإلغائه.';
    }
    const p = findProduct(text) ?? (await getLastProduct(sender)) ?? replyProducts()[0];
    state.stage = 'awaiting_name';
    state.productId = p.id;
    await saveDraft(sender, state);
    return [
      `ممتاز! لنكمل طلب ${p.name_ar} (${p.price_sar} ${p.currency}).`,
      'Great! Let’s complete your order.',
      'ما هو الاسم الكامل؟\nWhat is your full name?',
    ].join('\n');
  }

  // Order state machine — one step per message, draft saved each time.
  if (state.stage === 'awaiting_name') {
    if (isFakeName(text)) {
      state.nameAttempts = (state.nameAttempts ?? 0) + 1;
      await saveDraft(sender, state);
      if (state.nameAttempts === MAX_INVALID_NAME) {
        flagHuman(sender, text, 'custom', `Customer gave ${MAX_INVALID_NAME} invalid names in a row (fake-order signal) — asked for a real name.`);
      }
      return ar
        ? 'من فضلك أرسل اسمك الحقيقي الكامل (مثال: سارة أحمد).\nPlease send your real full name (e.g. Sara Ahmed).'
        : 'Please send your real full name (e.g. Sara Ahmed).\nمن فضلك أرسل اسمك الحقيقي الكامل.';
    }
    state.name = text.trim();
    state.nameAttempts = 0;
    state.stage = 'awaiting_phone';
    await saveDraft(sender, state);
    return 'شكراً! ما هو رقم الجوال؟\nThanks! What is your phone number?';
  }
  if (state.stage === 'awaiting_phone') {
    const check = validatePhone(text);
    if (!check.ok) {
      state.phoneAttempts = (state.phoneAttempts ?? 0) + 1;
      await saveDraft(sender, state);
      if (state.phoneAttempts === MAX_INVALID_PHONE) {
        flagHuman(sender, text, 'custom', `Customer gave ${MAX_INVALID_PHONE} invalid phone numbers in a row (fake-order signal) — asked for a real number.`);
      }
      return invalidPhoneReply(ar, check.reason);
    }
    state.phone = check.normalized;
    state.phoneAttempts = 0;
    state.stage = 'awaiting_city';
    await saveDraft(sender, state);
    return 'ما هي المدينة؟ (مثال: الرياض / جدة / دبي)\nWhich city? (e.g. Riyadh / Jeddah / Dubai)';
  }
  if (state.stage === 'awaiting_city') {
    state.city = text.trim();
    state.stage = 'awaiting_size';
    await saveDraft(sender, state);
    const p = replyProducts().find((x) => x.id === state.productId);
    const sizes = p ? p.sizes.filter((s) => (p.stock[s] ?? 0) > 0).join(', ') : 'S, M, L, XL, XXL';
    return `ما هو المقاس؟ المتاح: ${sizes}\nWhat size? Available: ${sizes}`;
  }
  if (state.stage === 'awaiting_size') {
    return handleSizeAnswer(sender, state, text, ar);
  }
  if (state.stage === 'awaiting_duplicate_confirm') {
    const tokens = t.split(/[\s,!.؟?]+/).filter(Boolean);
    const YES_WORDS = ['yes', 'yeah', 'yep', 'confirm', 'نعم', 'ايوه', 'أيوه', 'أكيد', 'اكيد', 'صح'];
    const NO_WORDS = ['no', 'nope', 'لا', 'الغي', 'إلغاء', 'الغاء'];
    const yes = tokens.some((tok) => YES_WORDS.includes(tok));
    const no = tokens.some((tok) => NO_WORDS.includes(tok));
    if (yes && !no) return completeOrder(sender, state, state.size ?? '');
    if (no) {
      await dropDraft(sender);
      return ar
        ? 'تمام — ألغيت الطلب المكرر. طلبك الأول ما زال قائماً.\nOK — the duplicate order was cancelled. Your first order is still active.'
        : 'OK — the duplicate order was cancelled. Your first order is still active.\nتمام — ألغيت الطلب المكرر.';
    }
    return duplicateQuestion(state, ar);
  }

  const info = infoReply(text);
  if (info) return info;
  // Greetings (Arabic / French / English) — answered by rules, zero LLM cost.
  const GREETINGS = ['hi', 'hello', 'hello there', 'hey', 'salam', 'سلام', 'السلام عليكم', 'مرحبا', 'أهلا', 'اهلا', 'هلا', 'صباح الخير', 'bonjour', 'salut', 'bonsoir', 'good morning', 'good evening'];
  if (GREETINGS.some((w) => t === w || t.startsWith(w))) {
    return [
      `أهلاً بك في ${catalog.store.name_ar}! 👋`,
      `Welcome to ${catalog.store.name_en}!`,
      listProducts(),
      '',
      'اسأل عن السعر أو المقاس أو التوصيل، أو اكتب "أريد الطلب" للطلب.',
      'Ask about price, size or delivery, or send "I want to order" to order.',
    ].join('\n');
  }

  // No specific rule matched — return null so the caller can try the LLM.
  // The generic help text is only used when the LLM also has no answer.
  return null;
}

/** Generic help text — the last resort when rules AND the LLM have no answer. */
function genericFallbackReply(): string {
  return [
    'أهلاً! يمكنني مساعدتك في السعر والمقاسات والتوفر والتوصيل والطلب.',
    'Hello! I can help with price, sizes, stock, delivery and ordering.',
    listProducts(),
    'ما المنتج الذي تريده؟\nWhich product would you like?',
  ].join('\n');
}

/** Store info (delivery/returns/payment/hours/about) from the panel, as AI context. Empty when unset. */
function storeInfoPrompt(): string {
  try {
    const info = getStoreInfo() as Record<string, string>;
    const parts: string[] = [];
    if (info?.delivery) parts.push(`Delivery: ${info.delivery}`);
    if (info?.returns) parts.push(`Returns: ${info.returns}`);
    if (info?.payment) parts.push(`Payment: ${info.payment}`);
    if (info?.hours) parts.push(`Hours: ${info.hours}`);
    if (info?.about) parts.push(`About the store: ${info.about}`);
    return parts.length > 0 ? `Store information (use this when customers ask):\n${parts.join('\n')}` : '';
  } catch {
    return '';
  }
}

// ---------------------------------------------------------------------------
// LLM — OpenRouter by default (OpenAI-compatible /chat/completions).
// Rules answer first (zero cost); the LLM only sees what rules cannot.
// Temperature 0.3 and max_tokens 300 on EVERY LLM call (see callLlm).
// Keys are never logged — only the model name and token usage.
// ---------------------------------------------------------------------------
type LlmStats = { rules_answered: number; llm_answered: number; llm_calls: number; llm_input_tokens: number; llm_output_tokens: number };
const EMPTY_LLM_STATS: LlmStats = { rules_answered: 0, llm_answered: 0, llm_calls: 0, llm_input_tokens: 0, llm_output_tokens: 0 };

function getLlmStats(): LlmStats {
  try {
    const raw = getSetting('llm_stats', '');
    if (raw) return { ...EMPTY_LLM_STATS, ...(JSON.parse(raw) as Partial<LlmStats>) };
  } catch {
    // Corrupted stats — start fresh.
  }
  return { ...EMPTY_LLM_STATS };
}
function bumpLlmStats(partial: Partial<LlmStats>): void {
  const s = getLlmStats();
  for (const [k, v] of Object.entries(partial) as [keyof LlmStats, number][]) {
    s[k] = (s[k] ?? 0) + (v ?? 0);
  }
  try {
    setSetting('llm_stats', JSON.stringify(s));
  } catch (err) {
    console.warn('[llm] could not persist llm_stats:', err);
  }
}

/** Guardrails + catalog. The model must only talk about this store. */
function buildSystemPrompt(): string {
  return [
    `You are the sales agent for ${catalog.store.name_en} (${catalog.store.name_ar}).`,
    'Answer in the customer’s language (Arabic, French or English). Be short, direct and friendly — one or two short sentences when possible, never a long paragraph.',
    'STRICT SCOPE — answer ONLY about this store: its products, prices, sizes, stock, delivery, payment and orders. If the customer asks about anything else (news, homework, general knowledge, other stores, politics, anything unrelated), politely refuse and steer back to the products, for example: "I can only help with the store’s products — want to see them?"',
    'NEVER invent a price, size or stock level. Only use these products and prices:',
    replyProducts().map((p) => `${p.name_en} (${p.name_ar}): ${p.price_sar} ${p.currency}, sizes ${p.sizes.join('/')}, stock ${JSON.stringify(p.stock)}, fabric ${p.fabric_en}`).join('\n'),
    `Delivery: Saudi ${catalog.delivery.saudi.cost_sar} SAR, Gulf ${catalog.delivery.gulf.cost_sar} SAR. Payment: ${catalog.payment.join(', ')}.`,
    storeInfoPrompt(),
    'NEVER promise a refund or a return — refunds and complaints go to a human from the store. Say you will pass it to the team.',
    'If they want to order, collect name, phone, city, size — one question at a time.',
  ].join('\n');
}

/** Last 6 messages of the conversation as LLM context (inbound=user, outbound=assistant). */
function conversationHistory(conversationId: string, currentText?: string): { role: 'user' | 'assistant'; content: string }[] {
  try {
    const rows = getMessages(conversationId).slice(-6);
    const history = rows
      .map((r) => ({ role: (r.direction === 'inbound' ? 'user' : 'assistant') as 'user' | 'assistant', content: (r.text ?? '').trim() }))
      .filter((m) => m.content.length > 0);
    // The current inbound was already stored in the DB — drop it so the
    // same text is not sent twice (once as history, once as the new turn).
    if (currentText && history.length > 0) {
      const last = history[history.length - 1];
      if (last.role === 'user' && last.content === currentText.trim()) history.pop();
    }
    return history;
  } catch {
    return [];
  }
}

/** One OpenAI-compatible chat-completions call. Temperature 0.3 and
 *  max_tokens 300 on EVERY call. Logs model + token usage, updates stats.
 *  Returns the reply text, or null when there is no key / the call fails. */
async function callLlm(opts: { model: string; messages: unknown[] }): Promise<{ content: string | null }> {
  if (!LLM_API_KEY) return { content: null };
  try {
    const res = await fetch(`${LLM_BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${LLM_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: opts.model, messages: opts.messages, temperature: 0.3, max_tokens: 300 }),
      signal: AbortSignal.timeout(30000),
    });
    if (!res.ok) {
      // 429 is rate limiting, not a generic failure — log it distinctly
      // and do NOT retry here (the caller falls back to rules once).
      if (res.status === 429) console.warn(`[llm] ${opts.model} 429 rate-limited — falling back to rules (no retry).`);
      else console.warn(`[llm] ${opts.model} failed (${res.status}) — falling back to rules.`);
      return { content: null };
    }
    const data = (await res.json()) as {
      choices?: { message?: { content?: string } }[];
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    const usage = data.usage ?? {};
    bumpLlmStats({
      llm_calls: 1,
      llm_input_tokens: usage.prompt_tokens ?? 0,
      llm_output_tokens: usage.completion_tokens ?? 0,
    });
    console.log(`[llm] model=${opts.model} in=${usage.prompt_tokens ?? '?'} out=${usage.completion_tokens ?? '?'}`);
    return { content: data.choices?.[0]?.message?.content?.trim() || null };
  } catch (err) {
    console.warn(`[llm] ${opts.model} error — falling back to rules:`, (err as Error)?.message ?? err);
    return { content: null };
  }
}

/**
 * Price validation for LLM replies (gap review G17): a number that looks
 * like a price must be a real catalog price or a real delivery cost.
 * Only 3–4 digit numbers are checked (delivery "24h" and similar short
 * numbers are not prices), plus 2-digit numbers explicitly followed by
 * a currency word. A reply that invents a price fails validation and
 * goes to a human instead of being sent.
 */
function validateLlmReply(reply: string): boolean {
  const allowed = new Set<number>([
    ...replyProducts().map((p) => p.price_sar),
    catalog.delivery.saudi.cost_sar,
    catalog.delivery.gulf.cost_sar,
  ]);
  const nums = [
    ...[...reply.matchAll(/(\d{3,4})/g)].map((m) => Number(m[1])),
    ...[...reply.matchAll(/(\d{2})\s*(SAR|MAD|ريال|درهم|ر\.س|riyal|dirham)/gi)].map((m) => Number(m[1])),
  ];
  return nums.every((n) => allowed.has(n));
}

async function aiReply(sender: string, text: string): Promise<string | null> {
  if (!LLM_API_KEY) return null;
  const { content } = await callLlm({
    model: LLM_MODEL,
    messages: [
      { role: 'system', content: buildSystemPrompt() },
      ...conversationHistory(sender, text),
      { role: 'user', content: text },
    ],
  });
  return content;
}

/** Photo (vision): the customer sent a picture — ask the model which
 *  catalog product it is. Returns the reply plus a short description of
 *  what the model saw (stored in the DB so the panel shows "[photo] ..."). */
async function aiVisionReply(
  sender: string,
  caption: string,
  image: { base64: string; mime: string },
): Promise<{ reply: string; description: string } | null> {
  if (!LLM_API_KEY) return null;
  const question = 'which product in our catalog is this? Give its price, sizes and delivery, short and friendly.';
  const textPart = caption.trim() ? `${caption.trim()}\n${question}` : question;
  const { content } = await callLlm({
    model: LLM_MODEL,
    messages: [
      { role: 'system', content: buildSystemPrompt() },
      ...conversationHistory(sender, caption),
      {
        role: 'user',
        content: [
          { type: 'image_url', image_url: { url: `data:${image.mime};base64,${image.base64}` } },
          { type: 'text', text: textPart },
        ],
      },
    ],
  });
  if (!content) return null;
  const description = content.split('\n').map((l) => l.trim()).find((l) => l.length > 0)?.slice(0, 120) ?? '';
  return { reply: content, description };
}

/** Download a Meta attachment (photo / voice note) with the store token.
 *  Attachment URLs are time-limited and may require auth, so try the
 *  Bearer token first and fall back to a plain fetch. Never logs the URL. */
async function downloadAttachment(url: string, token: string): Promise<{ base64: string; mime: string } | null> {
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

/**
 * Voice notes — transcription to TEXT first, always.
 * We reuse the same OpenAI-compatible /chat/completions endpoint with an
 * `input_audio` content part ({type:'input_audio', input_audio:{data, format:'mp3'}}),
 * so no separate transcription API or key is needed. The model is
 * LLM_TRANSCRIBE_MODEL (default qwen/qwen3.8-omni-flash): the
 * cheapest multimodal Gemini, fast and accurate enough for short voice
 * notes in Arabic/French/English, and it keeps voice cost near zero.
 * The transcript then goes through the NORMAL pipeline (rules first,
 * then LLM) — the model never "understands sounds", it only reads text.
 * Returns the transcript, or null when transcription fails / is empty
 * (the caller then asks the customer to type instead — no retry loop).
 */
async function transcribeAudio(url: string, token: string): Promise<string | null> {
  if (!LLM_API_KEY) return null;
  const audio = await downloadAttachment(url, token);
  if (!audio) {
    console.log('[voice] Could not download the voice note — asking the customer to type instead.');
    return null;
  }
  const { content } = await callLlm({
    model: LLM_TRANSCRIBE_MODEL,
    messages: [
      { role: 'system', content: 'Transcribe this voice message exactly, word for word, in the language the customer speaks. Return ONLY the transcription, no explanation, no extra words.' },
      { role: 'user', content: [{ type: 'input_audio', input_audio: { data: audio.base64, format: 'mp3' } }] },
    ],
  });
  if (!content) console.log('[voice] Transcription came back empty — asking the customer to type instead.');
  return content;
}

// ---------------------------------------------------------------------------
// Meta send — split on 1,000 BYTES (not characters), never mid-emoji.
// In dry-run mode (LOG_ONLY env OR test mode) this only logs.
// Returns true when sent (or dry-run logged), false on a live failure.
// ---------------------------------------------------------------------------
function splitMessage(text: string, maxBytes = 1000): string[] {
  const parts: string[] = [];
  let current = '';
  for (const line of text.split('\n')) {
    const candidate = current ? `${current}\n${line}` : line;
    if (Buffer.byteLength(candidate, 'utf8') <= maxBytes) {
      current = candidate;
    } else {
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
  }
  if (current) parts.push(current);
  return parts;
}

async function sendToMeta(recipientId: string, text: string): Promise<boolean> {
  const igId = resolveIgId();
  const token = resolveToken();
  for (const part of splitMessage(text)) {
    if (isDryRun()) {
      console.log(`[DRY RUN] Would send to ${recipientId}: ${JSON.stringify(part)}`);
      continue;
    }
    if (!igId || !token) {
      console.error('[send] Missing IG_ID or access token — cannot send.');
      return false;
    }
    const url = `${META_GRAPH_BASE}/${META_API_VERSION}/${igId}/messages`;
    // Retry transient failures (max 3 attempts, ~500ms then ~1000ms).
    // NEVER retry the 24-hour window or other 400 validation errors —
    // Meta will reject those every time, so retrying only burns calls.
    // A 429 (rate limit) gets ONE extra wait honoring Retry-After, not
    // counted as an attempt — hammering a rate limit only extends it.
    let sent = false;
    let rateLimitedOnce = false;
    for (let attempt = 1; attempt <= 3 && !sent; attempt++) {
      let metaRes: globalThis.Response | null = null;
      let bodyText = '';
      try {
        metaRes = await fetch(url, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ recipient: { id: recipientId }, message: { text: part } }),
        });
        bodyText = await metaRes.text();
      } catch (err) {
        console.warn(`[send] attempt ${attempt}/3 to ${recipientId} failed (network):`, (err as Error)?.message ?? err);
      }
      if (metaRes?.ok) {
        console.log('[send] Sent to', recipientId, '—', metaRes.status);
        sent = true;
        break;
      }
      const status = metaRes?.status ?? 0;
      const lower = bodyText.toLowerCase();
      const is24h = lower.includes('24-hour') || lower.includes('24 hour') || lower.includes('outside of allowed window') || lower.includes('window');
      if (status === 429 && !rateLimitedOnce) {
        rateLimitedOnce = true;
        const retryAfter = Number(metaRes?.headers?.get('retry-after') ?? 5);
        const waitMs = Math.min(Math.max(Number.isFinite(retryAfter) ? retryAfter * 1000 : 5000, 1000), 60000);
        console.warn(`[send] Meta rate-limited (429) — waiting ${waitMs}ms once (Retry-After), then retrying (not counted as an attempt).`);
        await new Promise((r) => setTimeout(r, waitMs));
        attempt--; // the for-loop's ++ cancels this: the wait cost no attempt
        continue;
      }
      if (status === 400 || is24h) {
        console.error(`[send] Meta send failed (not retrying — ${is24h ? '24-hour window, ' : ''}HTTP ${status}):`, bodyText.slice(0, 300));
        return false;
      }
      if (attempt < 3) {
        console.log(`[send] attempt ${attempt}/3 to ${recipientId} failed (HTTP ${status}) — retrying...`);
        await new Promise((r) => setTimeout(r, 500 * attempt));
      } else {
        console.error(`[send] Meta send failed after 3 attempts (HTTP ${status}):`, bodyText.slice(0, 300));
        return false;
      }
    }
    if (!sent) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// COMMENT → DM (v1)
// ---------------------------------------------------------------------------
const COMMENT_INTENT_WORDS: Record<string, string[]> = {
  price: ['price', 'بكام', 'كم السعر', 'السعر', 'how much', 'how much is it', 'cost', 'ثمن', 'شحال', 'prix', 'le prix', 'بكم', 'combien', 'ça coûte', 'ca coute'],
  size: ['size', 'sizes', 'مقاس', 'مقاسات', 'taille', 'les tailles', 'size?'],
  delivery: ['delivery', 'shipping', 'توصيل', 'شحن', 'livraison', 'livrer', 'how long', 'توصيل'],
  availability: ['stock', 'available', 'متوفر', 'متوفرة', 'موجود', 'dispo', 'still available', 'dispo?', 'كاين', 'مزال كاين'],
  colour: ['colour', 'color', 'couleur', 'لون', 'الوان', 'ألوان'],
};
const COMMENT_COMPLAINT_WORDS = ['refund', 'استرجاع', 'ارجاع', 'complaint', 'شكوى', 'damaged', 'تالف', 'scam', 'نصاب', 'never received', 'لم يصل'];

function detectCommentIntent(text: string): string | null {
  const t = text.toLowerCase();
  for (const [intent, words] of Object.entries(COMMENT_INTENT_WORDS)) {
    if (words.some((w) => t.includes(w))) return intent;
  }
  if (text.includes('؟') || text.includes('?')) return 'price';
  return null;
}

function publicCommentReply(): string {
  return 'Sent you the details in DM ❤️ — تم إرسال التفاصيل في الخاص ❤️';
}

function privateCommentReply(text: string): string {
  const product = findProduct(text);
  const detail = product
    ? formatProduct(product)
    : ['أهلاً! هذه منتجاتنا:', 'Hello! Here are our products:', listProducts()].join('\n');
  return [
    detail,
    '',
    'للطلب أرسل في الخاص: الاسم + الجوال + المدينة + المقاس.',
    'To order, DM us: name + phone + city + size.',
  ].join('\n');
}

async function sendPublicCommentReply(commentId: string, text: string): Promise<boolean> {
  if (isDryRun()) {
    console.log(`[DRY RUN] Would post public reply to comment ${commentId}: ${JSON.stringify(text)}`);
    return true;
  }
  const token = resolveToken();
  if (!token) return false;
  const url = `${META_GRAPH_BASE}/${META_API_VERSION}/${commentId}/replies`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: text }),
  });
  if (!res.ok) console.error('[comment] Public reply failed:', res.status, await res.text());
  return res.ok;
}

async function sendPrivateCommentReply(commentId: string, text: string): Promise<boolean> {
  if (isDryRun()) {
    console.log(`[DRY RUN] Would send private reply to comment ${commentId}: ${JSON.stringify(text)}`);
    return true;
  }
  const token = resolveToken();
  if (!token) return false;
  const url = `${META_GRAPH_BASE}/${META_API_VERSION}/${commentId}/private_replies`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: text }),
  });
  if (!res.ok) console.error('[comment] Private reply failed:', res.status, await res.text());
  return res.ok;
}

type CommentFilter = { ok: true; id: string; postId: string; username: string; text: string } | { ok: false; reason: string };

function filterComment(value: any): CommentFilter {
  const id = value?.id;
  const text = value?.text;
  if (!id) return { ok: false, reason: 'comment without id' };
  if (!text || typeof text !== 'string' || text.trim().length < 2) return { ok: false, reason: 'empty/spam comment — ignored' };
  const fromId = value?.from?.id;
  const username = value?.from?.username ?? '';
  if (IG_ID && fromId === IG_ID) return { ok: false, reason: 'comment from the business itself' };
  if (loadStore().comments.some((c) => c.id === id)) {
    return { ok: false, reason: `duplicate comment ${id} — already replied once` };
  }
  return { ok: true, id, postId: value?.media?.id ?? '', username, text };
}

async function handleComment(value: any): Promise<void> {
  const filtered = filterComment(value);
  if (!filtered.ok) {
    console.log(`[comment] Ignored: ${filtered.reason}`);
    return;
  }
  const { id, postId, username, text } = filtered;
  if (COMMENT_COMPLAINT_WORDS.some((w) => text.toLowerCase().includes(w))) {
    const item = recordHuman({ type: 'complaint', sender: value?.from?.id ?? '', username, text, reason: 'complaint in a public comment — needs a human' });
    insertHuman({ id: item.id, type: item.type, sender: item.sender, username: item.username, text: item.text, reason: item.reason, status: item.status, createdAt: item.createdAt });
    upsertComment({ id, postId, username, text, intent: '', status: 'new', buyingIntent: false });
    await sendPublicCommentReply(id, 'Sorry about this — our team will reply to you in DM shortly. 🙏');
    console.log(`[comment] Complaint from ${username} flagged for human, no sales reply sent.`);
    return;
  }
  const intent = detectCommentIntent(text);
  if (!intent) {
    upsertComment({ id, postId, username, text, intent: '', status: 'ignored', buyingIntent: false });
    console.log(`[comment] Ignored: no buying intent in "${text}"`);
    return;
  }
  recordComment({ id, postId, username, text, intent, publicReplied: true, privateReplied: true, createdAt: new Date().toISOString() });
  // Rules answered this comment (price/size/delivery) — zero LLM cost.
  bumpLlmStats({ rules_answered: 1 });
  console.log(`[rules] answered comment ${id} (zero LLM cost)`);
  const store = getStore();
  // Send FIRST, mark ai_replied only after both sends succeed (gap
  // review G15): if Meta is down, the comment must not look replied —
  // it goes to 'failed' and a human instead (fail-safe, never lost).
  // In LOG_ONLY the sends always report success, so dry-run behaviour
  // is unchanged.
  const publicOk = await sendPublicCommentReply(id, publicCommentReply());
  const privateOk = await sendPrivateCommentReply(id, privateCommentReply(text));
  if (!publicOk || !privateOk) {
    upsertComment({ id, postId, username, text, intent, status: 'failed', buyingIntent: true, replies: [] });
    const item = recordHuman({ type: 'other', sender: value?.from?.id ?? '', username, text, reason: 'comment reply failed to send (Meta may be down) — needs a human' });
    insertHuman({ id: item.id, type: item.type, sender: item.sender, username: item.username, text: item.text, reason: item.reason, status: item.status, createdAt: item.createdAt });
    console.log(`[comment] ${username} (${intent}): reply FAILED to send — flagged for a human.`);
    return;
  }
  upsertComment({
    id, postId, username, text, intent, status: 'ai_replied', buyingIntent: true,
    replies: [
      { author: store.name, text: publicCommentReply(), at: new Date().toISOString(), ai: true },
      { author: store.name, text: privateCommentReply(text), at: new Date().toISOString(), ai: true },
    ],
  });
  console.log(`[comment] ${username} (${intent}): public + ONE private reply logged.`);
}

// ---------------------------------------------------------------------------
// Webhook filtering — THE gateway (v1, unchanged).
// ---------------------------------------------------------------------------
type Attachment = { type: string; payload?: { url?: string; sticker_id?: string | number } };
type FilterResult = { ok: true; sender: string; text: string; attachments: Attachment[] } | { ok: false; reason: string };
const seenMids = new Set<string>();

function filterEvent(entry: any): FilterResult {
  const messaging = entry?.messaging?.[0];
  if (!messaging) return { ok: false, reason: 'no messaging[0] — not a DM event (entry ignored)' };
  if (messaging.delivery) return { ok: false, reason: 'delivery receipt — no reply needed' };
  if (messaging.read) return { ok: false, reason: 'read receipt — no reply needed' };
  if (messaging.reaction) return { ok: false, reason: 'reaction — no reply needed (v1)' };
  const msg = messaging.message;
  if (!msg) return { ok: false, reason: 'no message object (postback/comment event — ignored in v1)' };
  if (msg.is_echo) return { ok: false, reason: 'is_echo — our own reply, ignored to avoid a loop' };
  const sender = messaging.sender?.id;
  if (!sender) return { ok: false, reason: 'no sender id' };
  if (IG_ID && sender === IG_ID) return { ok: false, reason: 'sender is the business itself' };
  const attachments: Attachment[] = Array.isArray(msg.attachments)
    ? msg.attachments.filter((a: any) => a && typeof a.type === 'string')
    : [];
  const text = typeof msg.text === 'string' ? msg.text : '';
  // Photos (vision) and voice notes (transcription) are accepted; a
  // sticker is an image attachment with a sticker_id — it is not a
  // product photo, so it is ignored like any other unsupported type.
  const hasImage = attachments.some((a) => a.type === 'image' && a.payload?.url && !a.payload?.sticker_id);
  const hasAudio = attachments.some((a) => a.type === 'audio' && a.payload?.url);
  if (!text.trim() && !hasImage && !hasAudio) {
    if (attachments.length > 0) {
      const kinds = [...new Set(attachments.map((a) => a.type))].join(',');
      const isSticker = attachments.some((a) => a.type === 'image' && a.payload?.sticker_id);
      return { ok: false, reason: isSticker ? 'sticker — no reply needed' : `unsupported attachment (${kinds}) — ignored` };
    }
    return { ok: false, reason: 'non-text message (no text or supported attachment) — ignored' };
  }
  // In-memory dedup CHECK only — the mid is added to seenMids in handleDm
  // AFTER the message is stored (see there: adding it here would make an
  // inbox retry look like a duplicate of a message that was never saved).
  if (msg.mid && seenMids.has(msg.mid)) return { ok: false, reason: `duplicate mid ${msg.mid} — already processed` };
  return { ok: true, sender, text, attachments };
}

// ---------------------------------------------------------------------------
// DM reply pipeline — rules first, LLM only when rules have no answer.
// ---------------------------------------------------------------------------
const VOICE_TYPE_INSTEAD_REPLY =
  'عذراً، لم أستطع سماع الرسالة الصوتية — هل يمكنك كتابتها نصاً؟ 🙏\nSorry, I couldn’t hear the voice message — could you type it as text instead? 🙏';

/** Meta only allows free-form replies within 24h of the customer's last message. */
function within24h(conversationId: string): boolean {
  const last = getLastInbound(conversationId);
  if (!last) return false;
  return Date.now() - new Date(last.created_at).getTime() <= 24 * 60 * 60 * 1000;
}

function flagOutside24h(sender: string, text: string): void {
  const item = recordHuman({
    type: 'other', sender, username: sender, text,
    reason: 'last customer message is older than 24h — Meta window closed, needs a human',
  });
  insertHuman({ id: item.id, type: item.type, sender: item.sender, username: item.username, text: item.text, reason: item.reason, status: item.status, createdAt: item.createdAt });
  console.log(`[24h] Not replying to ${sender}: last inbound is older than 24h — flagged for a human.`);
}

/** Meta send failed after sendToMeta's own 3 internal attempts: the reply
 *  never went out, so the chat goes to the human queue (fail-safe — never
 *  silently lost). The 24h-window case is excluded: sendAutoReply flags
 *  that one itself, so it must not be flagged twice. */
function flagSendFailed(sender: string, reply: string): void {
  const item = recordHuman({
    type: 'other', sender, username: sender, text: reply,
    reason: 'auto-reply could not be sent after 3 attempts (Meta send failed) — needs a human',
  });
  insertHuman({ id: item.id, type: item.type, sender: item.sender, username: item.username, text: item.text, reason: item.reason, status: item.status, createdAt: item.createdAt });
  console.error(`[send] Reply to ${sender} failed after 3 attempts — flagged for a human, nothing lost.`);
}

/** Send an auto-reply (rules or AI) behind the 24h gate. Stores the
 *  outbound message only when it was actually sent (or dry-run logged).
 *  Tri-state result so the caller can tell a genuine send failure (flag
 *  for a human) from the 24h window (already flagged inside, once). */
type SendResult = 'sent' | 'send-failed' | 'window-closed';
async function sendAutoReply(convId: string, sender: string, reply: string): Promise<SendResult> {
  if (!within24h(convId)) {
    flagOutside24h(sender, reply);
    return 'window-closed';
  }
  const sent = await sendToMeta(sender, reply);
  if (sent) {
    addMessage({
      conversationId: convId, senderId: resolveIgId() || 'store', direction: 'outbound',
      authorType: 'ai', text: reply,
    });
    return 'sent';
  }
  return 'send-failed';
}

// Debouncing ("bouncing" = DEBOUNCING): one sender's rapid messages get
// ONE reply, computed from the whole burst — never one reply per message.
// Two stages:
//   1. Burst detection (~500ms): the first message waits a short moment.
//      A lone message is answered after this short hold, so a normal
//      question still gets a fast reply.
//   2. Burst mode (~2500ms, sliding): if a second message arrives inside
//      stage 1, the timer resets to 2500ms on EVERY new message, so the
//      burst keeps collecting until the sender pauses. Only then is ONE
//      reply computed from the combined text and sent.
// Messages are saved to the DB IMMEDIATELY at receipt — only the reply
// is delayed. Rules are evaluated at receipt too (so the order state
// machine advances line by line), but the reply is held: at flush, a
// burst that rules fully answered sends its LATEST rule reply, and a
// burst with anything rules could not answer gets ONE combined LLM call.
const DETECT_MS = 500;
const BURST_MS = 2500;
type PendingBurst = {
  sender: string; convId: string;
  texts: string[];
  ruleReply: string | null;
  needsLlm: boolean;
  image: { base64: string; mime: string } | null;
  photoMessageId: number | null;
  burstMode: boolean;
  timer: ReturnType<typeof setTimeout>;
};
const pendingBursts = new Map<string, PendingBurst>();

// Per-sender LLM call cap (spam flood guard, gap review G5): max 10 LLM
// calls per sender per rolling hour. In-memory only — a restart resets
// the count, which fails open (a spammer gets 10 more calls) rather
// than failing closed (a real customer locked out). Counts LLM calls
// only, never rules answers.
const llmCallsBySender = new Map<string, { count: number; resetAt: number }>();

function armBurstTimer(burst: PendingBurst): void {
  const delay = burst.burstMode ? BURST_MS : DETECT_MS;
  burst.timer = setTimeout(() => {
    pendingBursts.delete(burst.sender);
    // Delete the persisted copy BEFORE flushing: a crash after this
    // point loses the reply (the messages are stored and visible), a
    // crash before it leaves the burst for the startup recovery to
    // flush exactly once.
    void ctx.deletePendingBurst(burst.sender).catch(() => undefined);
    void flushBurst(burst);
  }, delay);
  // Unref'd so a pending burst never keeps the process (or a test) alive.
  burst.timer.unref?.();
}

/** Persist a burst so a crash before the timer fires does not lose it.
 *  Non-fatal: the burst still flushes from memory; only the
 *  crash-recovery copy is lost (the messages are stored in the DB). */
async function persistBurst(burst: PendingBurst): Promise<void> {
  try {
    await ctx.savePendingBurst(burst.sender, {
      texts: burst.texts, ruleReply: burst.ruleReply, needsLlm: burst.needsLlm,
      image: burst.image, photoMessageId: burst.photoMessageId, burstMode: burst.burstMode,
      updatedAt: new Date().toISOString(),
    });
  } catch {
    console.warn('[context] pending-burst persist failed (non-fatal).');
  }
}

async function queueReply(sender: string, convId: string, msg: {
  text?: string; ruleReply: string | null; needsLlm: boolean;
  image?: { base64: string; mime: string } | null; photoMessageId?: number | null;
}): Promise<void> {
  const existing = pendingBursts.get(sender);
  if (existing) {
    if (msg.text !== undefined) existing.texts.push(msg.text);
    if (msg.ruleReply !== null) existing.ruleReply = msg.ruleReply;
    if (msg.needsLlm) existing.needsLlm = true;
    if (msg.image) existing.image = msg.image;
    if (msg.photoMessageId) existing.photoMessageId = msg.photoMessageId;
    // A second message inside the detection window means a burst:
    // switch to the long sliding window, reset on every new message.
    if (!existing.burstMode) {
      existing.burstMode = true;
      console.log(`[debounce] ${sender}: burst detected — collecting for up to ${BURST_MS}ms after the last message.`);
    }
    clearTimeout(existing.timer);
    armBurstTimer(existing);
    await persistBurst(existing);
    return;
  }
  // No in-memory burst — adopt a persisted one (left by a crash before
  // the timer fired) instead of starting fresh and losing the context.
  let adopted: PersistedBurst | null = null;
  try {
    adopted = await ctx.getPendingBurst(sender);
  } catch {
    // Context store unavailable — proceed in-memory only (fail-safe:
    // the messages are stored; the persisted burst, if any, is flushed
    // by the startup recovery instead).
  }
  const burst: PendingBurst = {
    sender, convId,
    texts: adopted ? [...adopted.texts] : [],
    ruleReply: adopted ? adopted.ruleReply : null,
    needsLlm: adopted ? adopted.needsLlm : false,
    image: adopted ? adopted.image : null,
    photoMessageId: adopted ? adopted.photoMessageId : null,
    burstMode: adopted ? adopted.burstMode : false,
    timer: null as unknown as ReturnType<typeof setTimeout>,
  };
  if (msg.text !== undefined) burst.texts.push(msg.text);
  if (msg.ruleReply !== null) burst.ruleReply = msg.ruleReply;
  if (msg.needsLlm) burst.needsLlm = true;
  if (msg.image) burst.image = msg.image;
  if (msg.photoMessageId) burst.photoMessageId = msg.photoMessageId;
  if (burst.texts.length > 1 && !burst.burstMode) {
    burst.burstMode = true;
    console.log(`[debounce] ${sender}: burst detected — collecting for up to ${BURST_MS}ms after the last message.`);
  }
  pendingBursts.set(sender, burst);
  armBurstTimer(burst);
  await persistBurst(burst);
}

async function flushBurst(burst: PendingBurst): Promise<void> {
  // The operator may have paused / taken over while the burst waited.
  if (agentStopped()) {
    console.log(`[debounce] ${burst.sender}: agent stopped while waiting — burst dropped, messages already stored.`);
    return;
  }
  const mode = getConversation(burst.sender)?.mode ?? 'ai';
  if (mode !== 'ai') {
    console.log(`[debounce] ${burst.sender}: conversation is now in ${mode} mode — burst dropped, no auto-reply.`);
    return;
  }
  if (!within24h(burst.convId)) {
    flagOutside24h(burst.sender, burst.texts.join('\n'));
    return;
  }
  const combined = burst.texts.map((t) => t.trim()).filter(Boolean).join('\n');
  // A burst with anything rules could not answer gets ONE combined LLM
  // call — the model sees the whole context (burst + last-6 history).
  if (burst.needsLlm) {
    // Spam flood guard (gap review G5): max 10 LLM calls per sender per
    // hour. Past that, the chat goes to a human with a short handoff —
    // never an 11th call.
    const now = Date.now();
    const cap = llmCallsBySender.get(burst.sender);
    if (cap && cap.resetAt <= now) llmCallsBySender.delete(burst.sender);
    const cur = llmCallsBySender.get(burst.sender) ?? { count: 0, resetAt: now + 60 * 60 * 1000 };
    if (cur.count >= 10) {
      flagHuman(burst.sender, combined, 'other', 'sender sent 10+ LLM questions in an hour — possible spam/flood');
      console.log(`[spam] ${burst.sender}: LLM cap reached (10/hour) — flagged for a human, short handoff sent.`);
      const handoff = humanHandoffReply(isArabic(combined));
      console.log(`[reply] To ${burst.sender}: ${JSON.stringify(handoff)}`);
      if ((await sendAutoReply(burst.convId, burst.sender, handoff)) === 'send-failed') {
        flagSendFailed(burst.sender, handoff);
      }
      return;
    }
    cur.count += 1;
    llmCallsBySender.set(burst.sender, cur);
    let reply: string | null = null;
    if (burst.image) {
      const vision = await aiVisionReply(burst.sender, combined, burst.image);
      if (vision) {
        reply = vision.reply;
        if (burst.photoMessageId) {
          updateMessageText(burst.photoMessageId, `[photo] ${vision.description}`.trim());
        }
        // Remember the identified product so "I want to order it" after
        // a photo orders the right product.
        const identified = findProduct(vision.description) ?? findProduct(vision.reply);
        if (identified) await rememberLastProduct(burst.sender, identified.id);
      } else {
        console.log(`[photo] Vision failed for ${burst.sender} — falling back to the text LLM.`);
      }
    }
    if (!reply && combined) reply = await aiReply(burst.sender, combined);
    if (reply && !validateLlmReply(reply)) {
      flagHuman(burst.sender, combined, 'custom', 'LLM reply failed price validation (mentions a price not in the catalog) — flagged for a human instead of sending it.');
      console.log(`[gap] LLM reply failed price validation for ${burst.sender} — flagged for human.`);
      reply = null;
    }
    if (!reply) {
      // FAIL SAFE: rules had no answer AND the LLM gave nothing usable
      // (failed call, garbled reply) — never invent a reply. Flag for
      // a human and send only the short handoff message.
      flagHuman(burst.sender, combined, 'custom', 'LLM gave no usable reply and rules had no answer — flagged for a human instead of inventing one.');
      console.log(`[gap] LLM gave no usable reply for ${burst.sender} — flagged for human, handoff sent.`);
      const handoff = humanHandoffReply(isArabic(combined));
      console.log(`[reply] To ${burst.sender}: ${JSON.stringify(handoff)}`);
      if ((await sendAutoReply(burst.convId, burst.sender, handoff)) === 'send-failed') {
        flagSendFailed(burst.sender, handoff);
      }
      return;
    }
    bumpLlmStats({ llm_answered: 1 });
    const finalReply = reply;
    console.log(`[reply] To ${burst.sender}: ${JSON.stringify(finalReply)}`);
    if ((await sendAutoReply(burst.convId, burst.sender, finalReply)) === 'send-failed') {
      flagSendFailed(burst.sender, finalReply);
    }
    return;
  }
  // Every message in the burst was answered by rules: send ONE reply —
  // the latest one. The order state machine already advanced line by
  // line at receipt, so the latest reply is the next question (or the
  // order confirmation) — never a stale earlier question.
  const ruleReply = burst.ruleReply ?? genericFallbackReply();
  bumpLlmStats({ rules_answered: 1 });
  console.log(`[rules] answered ${burst.sender} (zero LLM cost)`);
  console.log(`[reply] To ${burst.sender}: ${JSON.stringify(ruleReply)}`);
  if ((await sendAutoReply(burst.convId, burst.sender, ruleReply)) === 'send-failed') {
    flagSendFailed(burst.sender, ruleReply);
  }
}

/** FAIL SAFE: an unsupported attachment (e.g. a video) is a real customer
 *  message — store it and flag it for a human instead of dropping it
 *  silently. Stickers stay ignored (they need no reply). */
async function flagUnsupportedAttachment(entry: any, reason: string): Promise<void> {
  const msg = entry?.messaging?.[0];
  const sender = msg?.sender?.id as string | undefined;
  const mid = msg?.message?.mid as string | undefined;
  if (!sender) return;
  if (mid && (messageExistsByMid(mid) || seenMids.has(mid))) return;
  let conv;
  try {
    conv = ensureConversation(sender, sender);
  } catch {
    return;
  }
  const kind = reason.match(/\(([^)]+)\)/)?.[1] ?? 'attachment';
  const text = `[${kind}]`;
  const sentAt = msg?.timestamp ? new Date(Number(msg.timestamp)).toISOString() : new Date().toISOString();
  try {
    addMessage({
      conversationId: conv.id, senderId: sender, direction: 'inbound',
      authorType: 'customer', text, externalId: mid ?? null, sentAt,
    });
    if (mid) {
      seenMids.add(mid);
      if (seenMids.size > 5000) seenMids.clear();
      try {
        await ctx.markSeenMid(mid);
      } catch {
        /* best-effort mirror — messageExistsByMid is authoritative */
      }
    }
  } catch {
    /* already stored by a concurrent delivery */
  }
  recordDm(sender);
  flagHuman(sender, text, 'other', `Unsupported attachment (${kind}) in DM — flagged for a human instead of dropping it.`);
  console.log(`[gap] Unsupported attachment (${kind}) from ${sender} stored and flagged for a human.`);
  // Acknowledge briefly so the customer is not left hanging — the human
  // takes it from here. Goes through the normal debounce (one reply).
  // The test suite accepts a handoff-style reply (or none) for these.
  try {
    await queueReply(sender, conv.id, {
      ruleReply: 'Thanks — a human from the store will look at this shortly 🙏\nشكراً — سيرد عليك شخص من المتجر قريباً.',
      needsLlm: false,
    });
  } catch {
    /* acknowledgement is best-effort — the message is stored + flagged */
  }
}

/** A duplicate mid means this message was already stored. Normally the
 *  reply is already queued or sent — but if the server crashed between
 *  "stored" and "reply queued" (the ack-then-crash hole's last gap),
 *  the customer would silently get no reply. Recover it:
 *  - a reply already sent, or a burst still queued (in memory or
 *    persisted) → nothing to do;
 *  - the order draft was already advanced by this message → rules ran
 *    but the reply was lost; flag a human (the reply cannot be safely
 *    reconstructed without re-running the state machine);
 *  - otherwise the rules never ran for this message → evaluate them
 *    once now and queue the reply (safe: price/greeting/info answers
 *    and order starts are idempotent when the draft was untouched). */
async function maybeRecoverLostReply(sender: string, mid: string): Promise<void> {
  let rows: MessageRow[];
  try {
    rows = getMessages(sender);
  } catch {
    return;
  }
  const inbound = rows.find((r) => r.external_id === mid && r.direction === 'inbound');
  if (!inbound) return;
  if (rows.some((r) => r.direction === 'outbound' && r.created_at > inbound.created_at)) return;
  if (pendingBursts.has(sender)) return;
  let persisted: PersistedBurst | null = null;
  try {
    persisted = await ctx.getPendingBurst(sender);
  } catch {
    /* context store unavailable — proceed with the draft check */
  }
  if (persisted) return;
  let draft: OrderDraft | null = null;
  try {
    draft = await ctx.getOrderDraft(sender);
  } catch {
    return;
  }
  const text = (inbound.text ?? '').replace(/^\[(voice|photo)\]\s*/, '');
  if (draft && draft.updatedAt >= inbound.created_at) {
    flagHuman(sender, text, 'custom', 'Message recovered after a crash but its reply was lost (order state already advanced) — please reply to the customer.');
    console.log(`[gap] Duplicate ${mid} from ${sender} had no reply and the order draft already advanced — flagged for human.`);
    return;
  }
  console.log(`[gap] Duplicate ${mid} from ${sender} had no reply — re-evaluating rules once.`);
  const conv = ensureConversation(sender, sender);
  const rule = await ruleBasedReply(sender, text);
  await queueReply(sender, conv.id, { text, ruleReply: rule, needsLlm: rule === null });
}

async function handleDm(entry: any): Promise<void> {
  const result = filterEvent(entry);
  if (!result.ok) {
    console.log(`[filter] Ignored: ${result.reason}`);
    if (result.reason.startsWith('unsupported attachment')) {
      await flagUnsupportedAttachment(entry, result.reason);
    }
    return;
  }
  // Persistent dedup (in addition to the in-memory seenMids): a
  // retried webhook must never store or reply twice.
  const mid = entry?.messaging?.[0]?.message?.mid as string | undefined;
  if (mid && messageExistsByMid(mid)) {
    console.log(`[filter] Ignored: duplicate mid ${mid} — already stored`);
    // Crash recovery: the original processing may have died after
    // storing but before the reply was queued — the customer would
    // silently get no reply. Recover it (or flag a human) instead.
    await maybeRecoverLostReply(result.sender, mid);
    return;
  }
  const sender = result.sender;
  const attachments = result.attachments ?? [];
  const imageAtt = attachments.find((a) => a.type === 'image' && a.payload?.url && !a.payload?.sticker_id);
  const audioAtt = attachments.find((a) => a.type === 'audio' && a.payload?.url);
  const token = resolveToken();

  // --- Voice note: transcribe to text FIRST (never "understand sounds").
  let effectiveText = result.text;
  let inboundText = result.text;
  let transcriptionFailed = false;
  if (audioAtt?.payload?.url) {
    const transcript = await transcribeAudio(audioAtt.payload.url, token);
    if (transcript) {
      effectiveText = transcript;
      inboundText = `[voice] ${transcript}`;
    } else {
      transcriptionFailed = true;
      inboundText = '[voice]';
    }
  }

  // --- Photo: download now; vision runs later, only if rules have no answer.
  let downloadedImage: { base64: string; mime: string } | null = null;
  if (!audioAtt && imageAtt?.payload?.url) {
    downloadedImage = await downloadAttachment(imageAtt.payload.url, token);
    if (!downloadedImage) console.log(`[photo] Could not download the image from ${sender} — continuing with text only.`);
    inboundText = result.text ? `[photo] ${result.text}` : '[photo]';
  }

  // Store the inbound exactly once (addMessage also dedupes by mid).
  const ts = entry?.messaging?.[0]?.timestamp;
  const sentAt = ts ? new Date(Number(ts)).toISOString() : new Date().toISOString();
  const conv = ensureConversation(sender);
  const storedInbound = addMessage({
    conversationId: conv.id, senderId: sender, direction: 'inbound',
    authorType: 'customer', text: inboundText, externalId: mid ?? null, sentAt,
  });
  // Mark the mid seen ONLY now that the message is stored: if anything
  // above threw, the mid must NOT be marked — otherwise an inbox retry
  // would see "duplicate" and skip a message that was never saved.
  // The has() check also closes the concurrent-duplicate race: two
  // identical deliveries in flight (voice/photo awaits between the
  // check and the store) — the second one stored nothing new (addMessage
  // dedupes by external_id), so it returns here without a second reply.
  if (mid) {
    if (seenMids.has(mid)) {
      console.log(`[filter] Ignored: duplicate mid ${mid} — already stored`);
      return;
    }
    seenMids.add(mid);
    if (seenMids.size > 5000) seenMids.clear();
    // Mirror the mid into the context store (dedup survives a restart;
    // messageExistsByMid in the DB is the authoritative check).
    try {
      await ctx.markSeenMid(mid);
    } catch {
      /* best-effort mirror */
    }
  }
  recordDm(sender);
  console.log(`[inbox] From ${sender}: ${JSON.stringify(inboundText)}`);

  const isRefund = REFUND_WORDS.some((w) => effectiveText.toLowerCase().includes(w));
  if (isRefund) {
    const item = recordHuman({
      type: /refund|استرجاع|ارجاع/.test(effectiveText) ? 'refund' : 'complaint',
      sender, username: sender, text: effectiveText,
      reason: 'refund/complaint in DM — never auto-promise',
    });
    insertHuman({ id: item.id, type: item.type, sender: item.sender, username: item.username, text: item.text, reason: item.reason, status: item.status, createdAt: item.createdAt });
  }
  if (agentStopped()) {
    console.log('[agent] STOPPED — message recorded, no auto-reply sent.');
    return;
  }
  const mode = getConversation(sender)?.mode ?? 'ai';
  if (mode === 'paused') {
    console.log(`[mode] Conversation ${sender} is paused — message recorded, no auto-reply.`);
    return;
  }
  if (mode === 'human') {
    console.log(`[mode] Conversation ${sender} is in human mode — message recorded and queued for a human, no auto-reply.`);
    return;
  }

  // Voice transcription failed: ask the customer to type (rules text,
  // zero LLM retry loop — never re-transcribe the same note). It still
  // goes through the debounce so a burst still gets one reply.
  if (transcriptionFailed) {
    console.log(`[voice] Transcription failed for ${sender} — asking them to type instead.`);
    await queueReply(sender, conv.id, { ruleReply: VOICE_TYPE_INSTEAD_REPLY, needsLlm: false });
    return;
  }

  // RULES FIRST — evaluated now, once per message; the order state
  // machine advances here, line by line, exactly once per message.
  // Greetings, price, size/stock, delivery, order flow and refunds
  // never reach the LLM. The REPLY itself is held by the debounce below:
  // at flush, an all-rules burst sends its latest rule reply, and a
  // burst with anything rules could not answer gets ONE combined LLM call
  // (vision first when the burst has a photo).
  const rule = await ruleBasedReply(sender, effectiveText);
  await queueReply(sender, conv.id, {
    text: effectiveText,
    ruleReply: rule,
    needsLlm: rule === null,
    image: downloadedImage,
    photoMessageId: downloadedImage ? storedInbound.id : null,
  });
}

// ---------------------------------------------------------------------------
// Signature verification — HMAC SHA-256 over the RAW body (v1, unchanged).
// ---------------------------------------------------------------------------
function verifySignature(req: Request): boolean {
  const secrets = [APP_SECRET, IG_APP_SECRET].filter(Boolean);
  if (secrets.length === 0) return true;
  const sig = req.headers['x-hub-signature-256'] as string | undefined;
  if (!sig?.startsWith('sha256=')) {
    console.warn(`[webhook] Signature check failed: no valid X-Hub-Signature-256 header (got: ${sig ? `present, ${sig.length} chars` : 'missing'}).`);
    return false;
  }
  const raw = (req as any).rawBody as Buffer | undefined;
  if (!raw) {
    console.warn('[webhook] Signature check failed: raw body missing, cannot verify.');
    return false;
  }
  for (const secret of secrets) {
    const expected = `sha256=${crypto.createHmac('sha256', secret).update(raw).digest('hex')}`;
    if (sig.length === expected.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return true;
  }
  console.warn(
    `[webhook] Signature mismatch: received ${sig.length} chars, expected 71 chars, APP_SECRET length ${APP_SECRET.length}, IG_APP_SECRET length ${IG_APP_SECRET.length}. ` +
      'Neither secret matches — for Instagram Login apps Meta signs with the Instagram app secret (Instagram > API setup with Instagram login > Business login settings), not the Meta App Secret in Settings > Basic.',
  );
  return false;
}

// ---------------------------------------------------------------------------
// Auth — session cookie. Token is a random value stored in the sessions
// table; when SESSION_SECRET is set the cookie also carries an HMAC so a
// forged cookie is rejected before the DB lookup.
// ---------------------------------------------------------------------------
function signToken(token: string): string {
  if (!SESSION_SECRET) return token;
  const mac = crypto.createHmac('sha256', SESSION_SECRET).update(token).digest('hex');
  return `${token}.${mac}`;
}
function parseSessionCookie(req: Request): string | null {
  const raw = req.headers.cookie ?? '';
  const m = raw.match(/(?:^|;\s*)session=([^;]+)/);
  if (!m) return null;
  const value = decodeURIComponent(m[1]);
  if (!SESSION_SECRET) return value;
  const idx = value.lastIndexOf('.');
  if (idx < 0) return null;
  const token = value.slice(0, idx);
  const mac = value.slice(idx + 1);
  const expected = crypto.createHmac('sha256', SESSION_SECRET).update(token).digest('hex');
  if (mac.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(expected))) return null;
  return token;
}

type AuthedRequest = Request & { store?: ReturnType<typeof getStore> };

function requireAuth(req: AuthedRequest, res: Response, next: NextFunction): void {
  const token = parseSessionCookie(req);
  if (!token) {
    res.status(401).json({ error: 'unauthorized', message: 'Please log in first.' });
    return;
  }
  const store = verifySession(token);
  if (!store) {
    res.status(401).json({ error: 'unauthorized', message: 'Session expired — please log in again.' });
    return;
  }
  req.store = store;
  next();
}

function setSessionCookie(res: Response, token: string): void {
  res.setHeader('Set-Cookie', `session=${encodeURIComponent(signToken(token))}; HttpOnly; Path=/; SameSite=Lax; Max-Age=604800`);
}
function clearSessionCookie(res: Response): void {
  res.setHeader('Set-Cookie', 'session=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0');
}

// ---------------------------------------------------------------------------
// View mappers — DB rows -> frontend contract (frontend/src/lib/data.ts)
// ---------------------------------------------------------------------------
const CONNECTION_ID = 'conn-ig';

function conversationView(row: ConversationRow) {
  const store = getStore();
  const lastInbound = getLastInbound(row.id);
  const lastOutboundAt = getLastOutboundAt(row.id);
  const unread = !!lastInbound && (!lastOutboundAt || new Date(lastInbound.created_at).getTime() > new Date(lastOutboundAt).getTime());
  return {
    id: row.id,
    connectionId: CONNECTION_ID,
    contactId: row.sender_id,
    contactName: row.contact_name,
    platform: 'instagram' as const,
    accountName: store.name,
    accountId: store.username ? `@${store.username}` : (store.ig_id ?? ''),
    kind: 'dm' as const,
    mode: row.mode as 'ai' | 'human' | 'paused',
    status: row.status as 'open' | 'closed',
    lastMessage: row.last_message,
    lastMessageAt: row.last_message_at,
    unread,
  };
}

function messageView(row: MessageRow, conv: ConversationRow) {
  const store = getStore();
  return {
    id: String(row.id),
    externalMessageId: row.external_id,
    eventType: row.event_type,
    direction: row.direction as 'inbound' | 'outbound',
    contentType: row.content_type,
    text: row.text,
    authorType: row.author_type as 'customer' | 'ai' | 'human' | 'system',
    authorName: row.direction === 'outbound' ? store.name : (conv.contact_name ?? undefined),
    sentAt: row.sent_at,
    createdAt: row.created_at,
  };
}

function connectionView() {
  const store = getStore();
  const hasToken = !!resolveToken();
  const encrypted = store.token_encrypted === 1;
  // Token expiry: daysLeft is null when no expiry is on file (e.g. the
  // env-fallback demo token). An expired token is never "ready" — the
  // store must reconnect, auto-refresh cannot save it.
  const daysLeft = tokenDaysLeft(store);
  const expired = daysLeft !== null && daysLeft < 0;
  const ready = hasToken && !expired && (encrypted || !!PAGE_ACCESS_TOKEN);
  const messagesEnabled = getSetting('capability_messages', '1') === '1';
  const commentsEnabled = getSetting('capability_comments', '1') === '1';
  let readinessNote: string | null = null;
  if (!hasToken) readinessNote = 'Instagram is not connected yet — use Connect Instagram to link the store account.';
  else if (expired) readinessNote = 'Token expired — reconnect Instagram.';
  else if (!ready) readinessNote = 'Token stored unencrypted — set TOKEN_ENC_KEY and reconnect Instagram.';
  const lastOutbound = getDb().prepare("SELECT MAX(sent_at) AS t FROM messages WHERE direction = 'outbound'").get() as any;
  // Identity rule: the card shows the CONNECTED Instagram account, never
  // the seed. stores.username is the panel login name seeded as 'test_n8n'
  // — that is NOT the connected account. The OAuth callback saves the real
  // handle in ig_username; that is what the panel must show.
  const connectedHandle = store.ig_username ? `@${store.ig_username}` : null;
  return {
    id: CONNECTION_ID,
    platform: 'instagram' as const,
    externalAccountId: store.ig_id ?? IG_ID ?? '',
    externalAccountName: connectedHandle ?? store.name,
    status: !hasToken ? ('pending' as const) : expired ? ('error' as const) : ('active' as const),
    ready,
    readinessNote,
    daysLeft,
    lastRefreshedAt: store.token_refreshed_at ?? null,
    connectedAt: store.created_at,
    lastSuccessAt: lastOutbound?.t ?? null,
    lastErrorAt: null,
    metadata: { username: connectedHandle, ig_id: store.ig_id ?? IG_ID ?? null },
    capabilities: [
      { capability: 'messages' as const, enabled: messagesEnabled, permissionStatus: hasToken ? ('available' as const) : ('pending_review' as const), available: messagesEnabled },
      { capability: 'comments' as const, enabled: commentsEnabled, permissionStatus: hasToken ? ('available' as const) : ('pending_review' as const), available: commentsEnabled },
    ],
  };
}

function commentView(row: CommentRow) {
  const replies = JSON.parse(row.replies_json || '[]') as { author: string; text: string; at: string; ai: boolean }[];
  return {
    id: row.id,
    connectionId: CONNECTION_ID,
    platform: 'instagram' as const,
    contactName: row.username ?? '',
    text: row.text ?? '',
    status: row.status as 'new' | 'ai_replied' | 'human_replied' | 'private' | 'ignored',
    buyingIntent: row.buying_intent === 1,
    at: row.created_at,
    post: {
      name: row.post_name ?? (row.post_id ? `Post ${row.post_id}` : 'Post'),
      commentCount: row.post_id ? commentCountForPost(row.post_id) : 1,
      at: row.created_at,
    },
    replies,
    convertedConversationId: row.converted_conversation_id ?? undefined,
  };
}

function orderView(row: OrderRow) {
  return {
    id: row.id,
    customer: row.customer,
    sender: row.sender,
    productId: row.product_id,
    productName: row.product_name,
    size: row.size,
    city: row.city,
    name: row.name,
    phone: row.phone,
    priceSar: row.price,
    price: row.price,
    currency: row.currency,
    status: row.status,
    payment: row.payment,
    createdAt: row.created_at,
  };
}

function productView(row: ProductRow) {
  return {
    id: row.id,
    name: row.name,
    name_en: row.name_en,
    name_ar: row.name_ar,
    name_fr: row.name_fr,
    price: row.price,
    price_sar: row.currency === 'SAR' ? row.price : undefined,
    price_mad: row.currency === 'MAD' ? row.price : undefined,
    currency: row.currency,
    sizes: JSON.parse(row.sizes_json || '[]'),
    stock: JSON.parse(row.stock_json || '{}'),
    fabric_en: row.fabric_en,
    fabric_ar: row.fabric_ar,
  };
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------
const app = express();
app.set('trust proxy', true);
app.use(
  express.json({
    verify: (req: any, _res, buf) => {
      req.rawBody = buf;
    },
  }),
);

// Health check — moved to /api/health so that GET / serves the SPA
// (express.static serves frontend/dist/index.html for "/"). The old v1
// health JSON lived at /; use /api/health for uptime checks now.
app.get('/api/health', (_req: Request, res: Response) => {
  res.json({ ok: true, service: 'instagram-sales-system-v2', log_only: isDryRun(), store: catalog.store.name_en });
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

// Stats (v1 shape, unchanged) — now behind login.
app.get('/api/stats', (_req: Request, res: Response) => {
  const s = loadStore();
  res.json({
    ok: true,
    stats: getStats(),
    llm: getLlmStats(),
    orders: s.orders.slice().reverse(),
    humanQueue: s.humanQueue.filter((h) => h.status === 'open'),
    activity: s.activity.slice(0, 20),
  });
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
  const sent = await sendToMeta(conv.sender_id, text.trim());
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
  const productCount = listProductsDb().length;
  res.json({
    sources: [
      {
        id: 'src-sheets', type: 'google_sheets', name: 'Product sheet',
        state: sheetsImported ? 'ready' : 'needs_setup',
        detail: sheetsImported
          ? `Product data imported from Google Sheets${sheetsLastSync ? ` — last sync ${sheetsLastSync}` : ''}.`
          : 'No Google Sheet has been imported yet. Products currently come from the built-in catalog.',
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
  const row = updateOrderStatusDb(req.params.id, status);
  if (!row) {
    res.status(404).json({ error: 'not_found', message: 'Order not found.' });
    return;
  }
  updateOrderStatusJson(req.params.id, status as OrderStatus);
  res.json({ order: orderView(row) });
});

app.get('/api/products', (_req: Request, res: Response) => {
  res.json({ products: listProductsDb().map(productView) });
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
  res.json({ storeInfo: setStoreInfo(raw as Record<string, any>) });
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

// ---------------------------------------------------------------------------
// Meta OAuth — "Connect Instagram" (Instagram Login).
// GET /auth/meta/:platform/start?capabilities=messages,comments&format=json
//   -> {authorizationUrl} (or a 302 redirect when format != json)
// GET /auth/meta/instagram/callback?code=...&state=...
//   -> exchanges the code for a long-lived token, encrypts + saves it,
//      subscribes the account to webhooks, redirects to the frontend.
// Both require login (per-store).
// ---------------------------------------------------------------------------
const OAUTH_SCOPES: Record<string, string> = {
  messages: 'instagram_business_manage_messages',
  comments: 'instagram_business_manage_comments',
};

app.use('/auth/meta', requireAuth);

app.get('/auth/meta/:platform/start', (req: AuthedRequest, res: Response) => {
  const platform = req.params.platform;
  if (platform !== 'instagram') {
    res.status(400).json({ error: 'unsupported_platform', message: `Platform '${platform}' is not supported yet — only 'instagram'.` });
    return;
  }
  if (!IG_APP_ID) {
    res.status(400).json({ error: 'missing_ig_app_id', message: 'IG_APP_ID is not set on the server. Add it to .env / Render env vars.' });
    return;
  }
  const caps = String(req.query.capabilities ?? '')
    .split(',').map((s) => s.trim()).filter(Boolean);
  const scopes = new Set<string>(['instagram_business_basic']);
  if (caps.length === 0) {
    scopes.add(OAUTH_SCOPES.messages);
    scopes.add(OAUTH_SCOPES.comments);
  } else {
    for (const c of caps) if (OAUTH_SCOPES[c]) scopes.add(OAUTH_SCOPES[c]);
  }
  const redirectUri = `${req.protocol}://${req.get('host')}/auth/meta/instagram/callback`;
  const state = createOAuthState(req.store?.id ?? 'store-1');
  // Business Login for Instagram: the login page lives at instagram.com,
  // NOT facebook.com/dialog/oauth. The Facebook dialog takes the Meta App ID
  // as client_id, so sending it the Instagram App ID fails with
  // "invalid app id". instagram.com/oauth/authorize takes the Instagram
  // App ID — and enable_fb_login=0 forces a pure Instagram login.
  const url = new URL('https://www.instagram.com/oauth/authorize');
  url.searchParams.set('client_id', IG_APP_ID);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('scope', [...scopes].join(','));
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('state', state);
  url.searchParams.set('enable_fb_login', '0');
  if (String(req.query.format ?? '') === 'json') {
    res.json({ authorizationUrl: url.toString() });
    return;
  }
  res.redirect(url.toString());
});

app.get('/auth/meta/instagram/callback', async (req: Request, res: Response) => {
  const { code, state } = req.query as Record<string, string | undefined>;
  const redirectUri = `${req.protocol}://${req.get('host')}/auth/meta/instagram/callback`;
  const frontendBase = FRONTEND_URL || '/';
  const fail = (message: string) => res.redirect(`${frontendBase}${frontendBase.includes('?') ? '&' : '?'}connected=instagram&error=${encodeURIComponent(message)}`);
  if (!code || !state || !consumeOAuthState(state)) {
    fail('Invalid or expired OAuth state — please try connecting again.');
    return;
  }
  const clientSecret = IG_APP_SECRET || APP_SECRET;
  try {
    // 1. Short-lived token.
    const shortRes = await fetch(`${META_GRAPH_BASE}/oauth/access_token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: IG_APP_ID, client_secret: clientSecret, grant_type: 'authorization_code',
        redirect_uri: redirectUri, code,
      }),
      signal: AbortSignal.timeout(10000),
    });
    if (!shortRes.ok) throw new Error(`short-lived token exchange failed: ${shortRes.status} ${await shortRes.text()}`);
    const shortData = (await shortRes.json()) as { access_token: string; user_id?: string };
    // 2. Long-lived token.
    const longRes = await fetch(
      `${META_GRAPH_BASE}/access_token?${new URLSearchParams({
        grant_type: 'ig_exchange_token', client_secret: clientSecret, access_token: shortData.access_token,
      })}`,
      { signal: AbortSignal.timeout(10000) },
    );
    if (!longRes.ok) throw new Error(`long-lived token exchange failed: ${longRes.status} ${await longRes.text()}`);
    const longData = (await longRes.json()) as { access_token: string; expires_in?: number };
    // 3. Who is this account?
    const meRes = await fetch(
      `${META_GRAPH_BASE}/me?${new URLSearchParams({ fields: 'id,username', access_token: longData.access_token })}`,
      { signal: AbortSignal.timeout(10000) },
    );
    if (!meRes.ok) throw new Error(`fetching /me failed: ${meRes.status}`);
    const me = (await meRes.json()) as { id: string; username?: string };
    // 4. Encrypt + save. Without TOKEN_ENC_KEY we still store it (the
    //    store asked to connect) but LOUDLY warn and mark not ready.
    const enc = encryptToken(longData.access_token);
    if (!enc) {
      console.warn('[oauth] ⚠️  TOKEN_ENC_KEY is not set — Instagram token stored UNENCRYPTED and connection marked NOT READY. Set TOKEN_ENC_KEY and reconnect.');
    }
    const expiresAt = longData.expires_in
      ? new Date(Date.now() + longData.expires_in * 1000).toISOString()
      : null;
    saveConnection({
      igId: me.id, igUsername: me.username ?? null,
      tokenEnc: enc ?? longData.access_token, tokenEncrypted: !!enc,
      tokenExpiresAt: expiresAt, tokenRefreshedAt: new Date().toISOString(), ready: !!enc,
      note: enc ? null : 'Token stored unencrypted — set TOKEN_ENC_KEY and reconnect Instagram.',
    });
    // First real connection: the demo seed must not masquerade as this
    // store's reality — fake orders, fake numbers and fake prices go away.
    // clearDemoSeed only removes seed rows; real rows are never touched.
    const cleared = clearDemoSeed();
    const clearedTotal = Object.values(cleared).reduce((a, b) => a + b, 0);
    if (clearedTotal > 0) console.log(`[oauth] Cleared demo seed: ${JSON.stringify(cleared)}`);
    // The panel shows the connected account, not the demo store name.
    if (me.username && getStore().name === 'Abaya Store — Demo') {
      getDb().prepare('UPDATE stores SET name = ? WHERE id = ?').run(`@${me.username}`, 'store-1');
    }
    // 5. Subscribe the account to webhooks (messages + comments).
    try {
      const subRes = await fetch(`${META_GRAPH_BASE}/${META_API_VERSION}/${me.id}/subscribed_apps`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${longData.access_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ subscribed_fields: 'messages,comments' }),
        signal: AbortSignal.timeout(10000),
      });
      if (!subRes.ok) console.warn('[oauth] Webhook subscription failed:', subRes.status, await subRes.text());
      else console.log(`[oauth] Instagram connected: ${me.username ?? me.id} (${me.id}) — subscribed to messages + comments.`);
    } catch (err) {
      console.warn('[oauth] Webhook subscription error (token still saved):', err);
    }
    res.redirect(`${frontendBase}${frontendBase.includes('?') ? '&' : '?'}connected=instagram`);
  } catch (err) {
    console.error('[oauth] Callback failed:', err);
    fail('Instagram connection failed — please try again.');
  }
});

// ---------------------------------------------------------------------------
// Webhook inbox — closes the ack-then-crash hole (see src/db.ts).
// Order: verify signature -> INSERT the raw event (status=received) ->
// return 200 -> process from the saved record. One sync SQLite insert
// is milliseconds, far inside Meta's timeout, so saving first never
// causes a Meta retry. If the server crashes anywhere after the insert,
// the event is still in the table and the startup recovery job below
// re-processes it; mid dedup (in-memory seenMids + messageExistsByMid)
// makes a re-process unable to double-store or double-reply.
// A processing failure retries from the saved record with backoff, max
// WEBHOOK_MAX_ATTEMPTS attempts, then the event is marked failed and
// every sender in it is flagged for the human queue — never silently
// dropped. (If the server is fully down when Meta sends, Meta gets no
// 200 and retries on its own — that case was already safe.)
// ---------------------------------------------------------------------------
const WEBHOOK_MAX_ATTEMPTS = 3;
const WEBHOOK_RETRY_DELAYS_MS = [1000, 2000]; // after attempt 1, then 2

/** The old setImmediate body, extracted so the live path and the startup
 *  recovery job run the exact same code. Throws on failure (the caller
 *  counts the attempt and schedules the retry). */
async function processWebhookPayload(body: any): Promise<void> {
  const entries = Array.isArray(body?.entry) ? body.entry : [];
  for (const entry of entries) {
    const dmRecipient = entry?.messaging?.[0]?.recipient?.id;
    if (IG_ID && dmRecipient && dmRecipient !== IG_ID) {
      console.log(`[filter] Ignored: DM for different IG account ${dmRecipient} — this server is for ${IG_ID}`);
      continue;
    }
    const hasChanges = Array.isArray(entry?.changes) && entry.changes.length > 0;
    if (IG_ID && hasChanges && entry?.id && entry.id !== IG_ID) {
      console.log(`[filter] Ignored: comment for different IG account ${entry.id} — this server is for ${IG_ID}`);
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
    const item = recordHuman({
      type: 'other', sender, username: sender,
      text: text || '(webhook event could not be processed)',
      reason: 'webhook processing failed after 3 attempts — needs a human, nothing was lost',
    });
    insertHuman({ id: item.id, type: item.type, sender: item.sender, username: item.username, text: item.text, reason: item.reason, status: item.status, createdAt: item.createdAt });
  }
  console.error(`[inbox] Webhook event ${id} FAILED after ${attempts} attempts — flagged ${senders.length} sender(s) for a human.`);
}

/** Process one saved inbox record (live path and recovery share this). */
async function processWebhookEventRecord(record: { id: number; raw_json: string; attempts: number }): Promise<void> {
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
async function recoverPendingWebhookEvents(): Promise<void> {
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

// ---------------------------------------------------------------------------
// Frontend static serving (same-origin /api). If frontend/dist does not
// exist yet (built by a separate agent in parallel), the server still
// starts and /api still works.
// ---------------------------------------------------------------------------
const frontendDist = path.join(projectRoot, 'frontend', 'dist');
if (fs.existsSync(path.join(frontendDist, 'index.html'))) {
  console.log('[server] Serving frontend from frontend/dist');
  app.use(express.static(frontendDist));
  app.get('*', (req: Request, res: Response) => {
    if (req.path.startsWith('/api') || req.path.startsWith('/webhook') || req.path === '/panel') {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    res.sendFile(path.join(frontendDist, 'index.html'));
  });
} else {
  console.log('[server] frontend/dist not found — API-only mode (frontend built separately).');
  app.get('*', (req: Request, res: Response) => {
    if (req.path.startsWith('/api')) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    res.status(404).send('Frontend not built yet — API is running. See /api/stats (login required).');
  });
}


/** Startup recovery for pending debounce bursts (crash between "message
 *  saved" and "reply sent"): adopt each stale burst and flush it once
 *  after a short delay, so nothing is dropped silently. Senders with a
 *  live in-memory burst are skipped — their timer owns the reply. */
async function recoverPendingBursts(): Promise<void> {
  let pending: Array<{ sender: string; burst: PersistedBurst }>;
  try {
    pending = await ctx.listPendingBursts();
  } catch (err) {
    console.warn('[debounce] Recovery: could not list pending bursts:', err);
    return;
  }
  if (pending.length === 0) return;
  console.log(`[debounce] Recovery: flushing ${pending.length} stale pending burst(s).`);
  for (const { sender, burst } of pending) {
    if (pendingBursts.has(sender)) continue;
    const adopted: PendingBurst = {
      sender, convId: sender, texts: burst.texts, ruleReply: burst.ruleReply,
      needsLlm: burst.needsLlm, image: burst.image, photoMessageId: burst.photoMessageId,
      burstMode: true, timer: null as unknown as ReturnType<typeof setTimeout>,
    };
    pendingBursts.set(sender, adopted);
    adopted.timer = setTimeout(() => {
      pendingBursts.delete(sender);
      void ctx.deletePendingBurst(sender).catch(() => undefined);
      void flushBurst(adopted);
    }, 500);
    adopted.timer.unref?.();
  }
}

/** Abandoned-order sweep: in-progress drafts idle longer than
 *  ABANDONED_IDLE_MS get at most ONE gentle reminder, then the draft is
 *  closed on the next sweep. Never reminds in human/paused mode, when
 *  the agent is stopped, or outside Meta's 24h window. */
async function sweepAbandonedDrafts(): Promise<void> {
  let drafts: Array<{ sender: string; draft: OrderDraft }>;
  try {
    drafts = await ctx.listOrderDrafts();
  } catch {
    return;
  }
  const now = Date.now();
  for (const { sender, draft } of drafts) {
    const idleMs = now - new Date(draft.updatedAt).getTime();
    if (idleMs < ABANDONED_IDLE_MS) continue;
    if (agentStopped()) continue;
    const mode = getConversation(sender)?.mode ?? 'ai';
    if (mode !== 'ai') continue;
    if (!draft.remindedAt) {
      if (!within24h(sender)) {
        await ctx.deleteOrderDraft(sender).catch(() => undefined);
        console.log(`[abandoned] Order draft for ${sender} closed (24h window closed, no reminder possible).`);
        continue;
      }
      const p = replyProducts().find((x) => x.id === draft.productId);
      const reminder = [
        `Still there? 🙂 You were ordering ${p ? p.name_en : 'a product'} — reply with the next detail and I'll complete your order.`,
        `ما زلت هنا؟ 🙂 كنت تطلب ${p ? p.name_ar : 'منتجاً'} — أرسل التفاصيل التالية وسأكمل طلبك.`,
      ].join('\n');
      const result = await sendAutoReply(sender, sender, reminder);
      if (result === 'sent') {
        draft.remindedAt = new Date().toISOString();
        // Save directly (NOT saveDraft — that resets updatedAt, the
        // idle clock; the draft must stay "idle" so the next sweep
        // closes it if the customer still does not answer).
        await ctx.saveOrderDraft(sender, draft).catch(() => undefined);
        console.log(`[abandoned] Gentle reminder sent to ${sender} (idle ${Math.round(idleMs / 60000)} min).`);
      } else {
        console.log(`[abandoned] Reminder to ${sender} not sent (${result}) — will retry next sweep.`);
      }
      continue;
    }
    await ctx.deleteOrderDraft(sender).catch(() => undefined);
    console.log(`[abandoned] Order draft for ${sender} closed after one reminder (idle ${Math.round(idleMs / 60000)} min).`);
  }
  try {
    kvDeleteExpired();
  } catch {
    /* tidy-up only */
  }
}

app.listen(PORT, () => {
  // Webhook inbox recovery FIRST: re-process anything left in
  // received/processing by a crash before this boot (see above).
  void recoverPendingWebhookEvents().catch((err) => console.error('[inbox] Recovery failed:', err));
  // Pending-burst recovery: flush stale bursts left by a crash (see above).
  void recoverPendingBursts().catch((err) => console.error('[debounce] Burst recovery failed:', err));
  // Abandoned-order sweep: once at startup, then every ABANDONED_SWEEP_MS.
  void sweepAbandonedDrafts().catch(() => {});
  const abandonedTimer = setInterval(() => {
    void sweepAbandonedDrafts().catch(() => {});
  }, ABANDONED_SWEEP_MS);
  abandonedTimer.unref?.();
  // Token auto-renewal: once at startup, then every 24h. Render free
  // sleeps, so the interval alone is not reliable — the job also runs
  // opportunistically on every GET /api/connections read (see above).
  void refreshTokensIfNeeded({ base: META_GRAPH_BASE }).catch(() => {});
  const refreshTimer = setInterval(() => {
    void refreshTokensIfNeeded({ base: META_GRAPH_BASE }).catch(() => {});
  }, 24 * 60 * 60 * 1000);
  refreshTimer.unref?.();
  const stats = getStats();
  console.log(`[server] Instagram sales system v2 listening on http://localhost:${PORT}`);
  console.log(`[server] Webhook: GET/POST http://localhost:${PORT}/webhook`);
  console.log(`[server] Panel: http://localhost:${PORT}/panel — Stats: http://localhost:${PORT}/api/stats (login required)`);
  console.log(
    `[server] Store: ${catalog.store.name_en} — ${catalog.products.length} products, LOG_ONLY=${LOG_ONLY}, testMode=${getSetting('test_mode', '1') === '1'}, log: ${stats.commentsHandled} comments, ${stats.dmsStarted} DMs, ${stats.ordersTaken} orders (${stats.totalValueSar} SAR)`,
  );
});
