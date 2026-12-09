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
import { getStats, loadStore, recordActivity, recordComment, recordDm, recordHuman, recordOrder } from './store.js';
import { renderPanel } from './panel.js';
import {
  addCommentReply, addMessage, consumeOAuthState, createOAuthState, createSession, deleteSession,
  ensureConversation, getComment, getConversation, getDb, getHumanQueueForSender, getLastInbound,
  getLastOutboundAt, getMessages, getSetting, getStore, getStoreInfo, initDb, insertHuman, insertOrder,
  listComments, listConversations, listOrders, listProducts as listProductsDb, messageExistsByMid, replaceProducts,
  saveConnection, setConversationMode, setSetting, setStoreInfo, upsertComment, verifySession,
  verifyStorePassword, commentCountForPost,
  type CommentRow, type ConversationRow, type MessageRow, type OrderRow, type ProductRow,
} from './db.js';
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
const OPENAI_API_KEY = process.env.OPENAI_API_KEY ?? '';
const OPENAI_MODEL = process.env.OPENAI_MODEL ?? 'gpt-4o-mini';
const SESSION_SECRET = process.env.SESSION_SECRET ?? '';
const FRONTEND_URL = process.env.FRONTEND_URL ?? '';

if (LOG_ONLY) console.log('[config] LOG_ONLY=true — replies will be logged, NOT sent to Meta.');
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

/** Effective dry-run: env LOG_ONLY OR the persisted test-mode switch.
 *  testMode=false alone does NOT send while LOG_ONLY env is still true. */
function isDryRun(): boolean {
  return LOG_ONLY || getSetting('test_mode', '1') === '1';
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
  return replyProducts().find((p) => {
    if (t.includes(p.id)) return true;
    if (t.includes(p.name_en.toLowerCase())) return true;
    if (t.includes('classic') || t.includes('كلاسيك')) return p.id === 'abaya-classic-black';
    if (t.includes('embroider') || t.includes('مطرز')) return p.id === 'abaya-embroidery';
    if (t.includes('open') || t.includes('مفتوح')) return p.id === 'abaya-open-front';
    return false;
  });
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
type OrderStage = 'idle' | 'awaiting_name' | 'awaiting_phone' | 'awaiting_city' | 'awaiting_size';
type OrderState = { stage: OrderStage; productId?: string; name?: string; phone?: string; city?: string };
const orders = new Map<string, OrderState>();
const getOrder = (sender: string): OrderState => orders.get(sender) ?? { stage: 'idle' };

/** Record an order in BOTH stores: the v1 JSON log (drives /api/stats + /panel)
 *  and the v2 SQLite DB (drives GET /api/orders). Same id in both. */
function recordOrderBoth(order: Parameters<typeof recordOrder>[0]) {
  const full = recordOrder(order);
  const prod = replyProducts().find((p) => p.id === full.productId);
  insertOrder({
    id: full.id, customer: full.customer, sender: full.sender, productId: full.productId,
    productName: full.productName, size: full.size, city: full.city, name: full.name,
    phone: full.phone, price: full.priceSar, currency: prod?.currency ?? 'SAR', status: full.status, createdAt: full.createdAt,
  });
  return full;
}

// ---------------------------------------------------------------------------
// Reply logic — rule-based first (deterministic, works without a key).
// Never invents prices: every price/size/stock answer comes from products.json.
// ---------------------------------------------------------------------------
const REFUND_WORDS = ['refund', 'استرجاع', 'ارجاع', 'إرجاع', 'complaint', 'شكوى', 'broken', 'wrong item', 'خطأ', 'damaged', 'تالف'];
const PRICE_WORDS = ['price', 'بكام', 'كم السعر', 'السعر', 'how much', 'cost', 'ثمن', 'شحال'];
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

function ruleBasedReply(sender: string, text: string): string {
  const ar = isArabic(text);
  const t = text.toLowerCase().trim();
  const state = getOrder(sender);

  if (state.stage !== 'idle') {
    if (state.stage === 'awaiting_name') {
      state.name = text.trim();
      state.stage = 'awaiting_phone';
      return 'شكراً! ما هو رقم الجوال؟\nThanks! What is your phone number?';
    }
    if (state.stage === 'awaiting_phone') {
      state.phone = text.trim();
      state.stage = 'awaiting_city';
      return 'ما هي المدينة؟ (مثال: الرياض / جدة / دبي)\nWhich city? (e.g. Riyadh / Jeddah / Dubai)';
    }
    if (state.stage === 'awaiting_city') {
      state.city = text.trim();
      state.stage = 'awaiting_size';
      const p = replyProducts().find((x) => x.id === state.productId);
      const sizes = p ? p.sizes.filter((s) => (p.stock[s] ?? 0) > 0).join(', ') : 'S, M, L, XL, XXL';
      return `ما هو المقاس؟ المتاح: ${sizes}\nWhat size? Available: ${sizes}`;
    }
    if (state.stage === 'awaiting_size') {
      const size = text.trim().toUpperCase();
      const p = replyProducts().find((x) => x.id === state.productId);
      const price = p ? p.price_sar : 0;
      if (p) {
        recordOrderBoth({
          customer: state.name ?? sender,
          sender,
          productId: p.id,
          productName: p.name_en,
          size,
          city: state.city ?? '',
          name: state.name ?? '',
          phone: state.phone ?? '',
          priceSar: price,
          status: 'new',
        });
      }
      orders.set(sender, { stage: 'idle' });
      return [
        'تم استلام طلبك! ✅',
        p ? `${p.name_en} — ${p.name_ar}` : '',
        `Size: ${size} · Price: ${price} ${p?.currency ?? catalog.currency}`,
        `Name: ${state.name ?? ''} · Phone: ${state.phone ?? ''} · City: ${state.city ?? ''}`,
        'سنتصل بك للتأكيد قبل الشحن. الدفع عند الاستلام متاح في السعودية.',
        'Order received! We will call you to confirm before shipping. Cash on delivery is available in Saudi Arabia.',
      ].join('\n');
    }
  }

  if (REFUND_WORDS.some((w) => t.includes(w))) return humanHandoffReply(ar);

  if (ORDER_WORDS.some((w) => t.includes(w))) {
    const p = findProduct(text) ?? replyProducts()[0];
    orders.set(sender, { stage: 'awaiting_name', productId: p.id });
    return [
      `ممتاز! لنكمل طلب ${p.name_ar} (${p.price_sar} ${p.currency}).`,
      'Great! Let’s complete your order.',
      'ما هو الاسم الكامل؟\nWhat is your full name?',
    ].join('\n');
  }

  const product = findProduct(text);
  if (product && (PRICE_WORDS.some((w) => t.includes(w)) || SIZE_WORDS.some((w) => t.includes(w)) || STOCK_WORDS.some((w) => t.includes(w)))) {
    return `${formatProduct(product)}\n\nللطلب أرسل: "أريد الطلب" + المقاس والمدينة.\nTo order, send: "I want to order" + size and city.`;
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
  if (['hi', 'hello', 'salam', 'سلام', 'مرحبا', 'هلا', 'hey'].some((w) => t === w || t.startsWith(w))) {
    return [
      `أهلاً بك في ${catalog.store.name_ar}! 👋`,
      `Welcome to ${catalog.store.name_en}!`,
      listProducts(),
      '',
      'اسأل عن السعر أو المقاس أو التوصيل، أو اكتب "أريد الطلب" للطلب.',
      'Ask about price, size or delivery, or send "I want to order" to order.',
    ].join('\n');
  }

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

async function aiReply(sender: string, text: string): Promise<string | null> {
  if (!OPENAI_API_KEY) return null;
  try {
    const system = [
      `You are the sales agent for ${catalog.store.name_en} (${catalog.store.name_ar}), Saudi Arabia.`,
      'Answer in the customer’s language (Arabic or English). Be short, friendly, helpful.',
      'ONLY use these products/prices — never invent a price, size or stock level:',
      replyProducts().map((p) => `${p.name_en} (${p.name_ar}): ${p.price_sar} ${p.currency}, sizes ${p.sizes.join('/')}, stock ${JSON.stringify(p.stock)}, fabric ${p.fabric_en}`).join('\n'),
      `Delivery: Saudi ${catalog.delivery.saudi.cost_sar} SAR, Gulf ${catalog.delivery.gulf.cost_sar} SAR. Payment: ${catalog.payment.join(', ')}.`,
      storeInfoPrompt(),
      'If the customer asks for a refund, complains, or wants something custom, say you will pass it to a human — do not promise a refund.',
      'If they want to order, collect name, phone, city, size — one question at a time.',
    ].join('\n');
    const res = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${OPENAI_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: OPENAI_MODEL,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: text },
        ],
        temperature: 0.3,
        max_tokens: 400,
      }),
    });
    if (!res.ok) {
      console.warn('[ai] OpenAI failed, falling back to rules:', res.status);
      return null;
    }
    const data = (await res.json()) as { choices?: { message?: { content?: string } }[] };
    return data.choices?.[0]?.message?.content?.trim() || null;
  } catch (err) {
    console.warn('[ai] OpenAI error, falling back to rules:', err);
    return null;
  }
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
    const res = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ recipient: { id: recipientId }, message: { text: part } }),
    });
    if (!res.ok) {
      console.error('[send] Meta send failed:', res.status, await res.text());
      return false;
    }
    console.log('[send] Sent to', recipientId, '—', res.status);
  }
  return true;
}

// ---------------------------------------------------------------------------
// COMMENT → DM (v1)
// ---------------------------------------------------------------------------
const COMMENT_INTENT_WORDS: Record<string, string[]> = {
  price: ['price', 'بكام', 'كم السعر', 'السعر', 'how much', 'cost', 'ثمن', 'شحال', 'prix', 'le prix', 'بكم'],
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
  const store = getStore();
  upsertComment({
    id, postId, username, text, intent, status: 'ai_replied', buyingIntent: true,
    replies: [
      { author: store.name, text: publicCommentReply(), at: new Date().toISOString(), ai: true },
      { author: store.name, text: privateCommentReply(text), at: new Date().toISOString(), ai: true },
    ],
  });
  await sendPublicCommentReply(id, publicCommentReply());
  await sendPrivateCommentReply(id, privateCommentReply(text));
  console.log(`[comment] ${username} (${intent}): public + ONE private reply logged.`);
}

// ---------------------------------------------------------------------------
// Webhook filtering — THE gateway (v1, unchanged).
// ---------------------------------------------------------------------------
type FilterResult = { ok: true; sender: string; text: string } | { ok: false; reason: string };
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
  if (!msg.text || typeof msg.text !== 'string') {
    return { ok: false, reason: 'non-text message (attachment/sticker/voice) — ignored in v1' };
  }
  if (msg.mid) {
    if (seenMids.has(msg.mid)) return { ok: false, reason: `duplicate mid ${msg.mid} — already processed` };
    seenMids.add(msg.mid);
    if (seenMids.size > 5000) seenMids.clear();
  }
  return { ok: true, sender, text: msg.text };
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
  return {
    id: CONNECTION_ID,
    platform: 'instagram' as const,
    externalAccountId: store.ig_id ?? IG_ID ?? '',
    externalAccountName: store.name,
    status: !hasToken ? ('pending' as const) : expired ? ('error' as const) : ('active' as const),
    ready,
    readinessNote,
    daysLeft,
    lastRefreshedAt: store.token_refreshed_at ?? null,
    connectedAt: store.created_at,
    lastSuccessAt: lastOutbound?.t ?? null,
    lastErrorAt: null,
    metadata: { username: store.username ? `@${store.username}` : null, ig_id: store.ig_id ?? IG_ID ?? null },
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

// Legacy server panel (public, as in v1 — TODO: put behind login).
app.get('/panel', (_req: Request, res: Response) => {
  res.status(200).send(renderPanel());
});

// ---------------------------------------------------------------------------
// Auth endpoints
// ---------------------------------------------------------------------------
app.post('/api/auth/login', (req: Request, res: Response) => {
  const { password } = req.body ?? {};
  if (typeof password !== 'string' || !verifyStorePassword(password)) {
    res.status(401).json({ error: 'invalid_password', message: 'Wrong password.' });
    return;
  }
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
  console.log(`[agent] testMode set to ${testMode} (LOG_ONLY env is ${LOG_ONLY}; effective dry-run is ${isDryRun()}).`);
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
  const url = new URL('https://www.facebook.com/v21.0/dialog/oauth');
  url.searchParams.set('client_id', IG_APP_ID);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('scope', [...scopes].join(','));
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('state', state);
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

// Meta webhook receiver (POST): verify, ack 200 IMMEDIATELY, process async.
app.post('/webhook', (req: Request, res: Response) => {
  if (!verifySignature(req)) {
    console.warn('[webhook] Invalid X-Hub-Signature-256 — rejected.');
    res.sendStatus(403);
    return;
  }
  res.status(200).send('EVENT_RECEIVED');
  setImmediate(async () => {
    const entries = Array.isArray(req.body?.entry) ? req.body.entry : [];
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

      const result = filterEvent(entry);
      if (!result.ok) {
        console.log(`[filter] Ignored: ${result.reason}`);
        continue;
      }
      // Persistent dedup (in addition to the in-memory seenMids): a
      // retried webhook must never store or reply twice.
      const mid = entry?.messaging?.[0]?.message?.mid as string | undefined;
      if (mid && messageExistsByMid(mid)) {
        console.log(`[filter] Ignored: duplicate mid ${mid} — already stored`);
        continue;
      }
      const ts = entry?.messaging?.[0]?.timestamp;
      const sentAt = ts ? new Date(Number(ts)).toISOString() : new Date().toISOString();
      const conv = ensureConversation(result.sender);
      addMessage({
        conversationId: conv.id, senderId: result.sender, direction: 'inbound',
        authorType: 'customer', text: result.text, externalId: mid ?? null, sentAt,
      });
      recordDm(result.sender);
      console.log(`[inbox] From ${result.sender}: ${JSON.stringify(result.text)}`);
      const isRefund = REFUND_WORDS.some((w) => result.text.toLowerCase().includes(w));
      if (isRefund) {
        const item = recordHuman({
          type: /refund|استرجاع|ارجاع/.test(result.text) ? 'refund' : 'complaint',
          sender: result.sender,
          username: result.sender,
          text: result.text,
          reason: 'refund/complaint in DM — never auto-promise',
        });
        insertHuman({ id: item.id, type: item.type, sender: item.sender, username: item.username, text: item.text, reason: item.reason, status: item.status, createdAt: item.createdAt });
      }
      if (agentStopped()) {
        console.log('[agent] STOPPED — message recorded, no auto-reply sent.');
        continue;
      }
      const mode = getConversation(result.sender)?.mode ?? 'ai';
      if (mode === 'paused') {
        console.log(`[mode] Conversation ${result.sender} is paused — message recorded, no auto-reply.`);
        continue;
      }
      if (mode === 'human') {
        console.log(`[mode] Conversation ${result.sender} is in human mode — message recorded and queued for a human, no auto-reply.`);
        continue;
      }
      const reply = (await aiReply(result.sender, result.text)) ?? ruleBasedReply(result.sender, result.text);
      console.log(`[reply] To ${result.sender}: ${JSON.stringify(reply)}`);
      const sent = await sendToMeta(result.sender, reply);
      if (sent) {
        addMessage({
          conversationId: conv.id, senderId: resolveIgId() || 'store', direction: 'outbound',
          authorType: 'ai', text: reply,
        });
      }
    }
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


app.listen(PORT, () => {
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
