/**
 * Instagram Sales System — v1: Comment → DM → Buy (Node.js + TypeScript + Express)
 *
 * What this is:
 *  The demo DM agent, extended into the full system Tarek sells:
 *   1. COMMENTS: a buyer comments "بكام؟" / "Le prix svp" on a post →
 *      one short public reply + ONE private reply in DM with price/sizes/
 *      delivery (Meta: 1 private reply per comment, within 7 days).
 *   2. DM → BUY: the DM agent answers from the real catalog, takes the
 *      order (name → phone → city → size) and logs it to data/store.json.
 *   3. PANEL: GET /panel shows Comments handled / DMs started / Orders
 *      taken + value, the funnel with drop-off, orders needing confirm,
 *      and chats needing a human — all read from the same log file.
 *
 *  A customer DMs the store -> Meta POSTs a webhook -> we filter it ->
 *  we reply (rule-based by default, OpenAI if a key is set) -> we send
 *  the reply back through the Graph API.
 *
 * Why code beats n8n here (see README.md):
 *  - Meta fires a webhook on EVERY trigger (message, echo, delivery,
 *    read, reaction, postback, comment...). n8n runs the whole workflow
 *    on each one; here we filter in ~10 lines before any AI / API work.
 *  - One codebase clones per client (catalog + prompt + token), instead
 *    of one fragile visual workflow per client.
 *  - Real dedup, signature verification, async ack and byte-splitting
 *    are all first-class in code; in n8n they are extra nodes that
 *    break silently.
 *
 * Meta rules honoured in this demo (see README for sources):
 *  - Professional accounts only (Business / Creator). No cold DMs:
 *    we only ever reply to someone who messaged first.
 *  - 24-hour messaging window: you may reply freely for 24h after the
 *    customer's last message. After that, ordinary replies are blocked
 *    (a human-agent tag extends it to 7 days, and needs separate
 *    Meta approval — not implemented here). This demo does not track
 *    the window per sender; production TODO in README.
 *  - 1,000-byte limit per message: splitMessage() splits on byte
 *    length, never mid-emoji.
 *  - Always return 200 to Meta FAST, then process async — otherwise
 *    Meta retries and the customer gets duplicate replies.
 */
import 'dotenv/config';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express, { type Request, type Response } from 'express';
import { getStats, loadStore, recordActivity, recordComment, recordDm, recordHuman, recordOrder } from './store.js';
import { renderPanel } from './panel.js';

// ---------------------------------------------------------------------------
// Config — all secrets come from env, never from code. See .env.example.
// ---------------------------------------------------------------------------
const PORT = Number(process.env.PORT ?? 3000);
const APP_SECRET = process.env.APP_SECRET ?? '';
// Instagram app secret — DIFFERENT from APP_SECRET. Apps using the
// Instagram API with Instagram Login get a second, nested secret on the
// Instagram product's API setup page (Instagram > API setup with
// Instagram login > Business login settings, next to the Instagram App
// ID). Meta signs Instagram-Login webhooks with THAT secret, not the
// Meta App Secret in Settings > Basic. Verified against Meta docs and
// multiple Instagram-Login integrations: using only APP_SECRET makes
// every webhook 403 with a correct-looking 32-char secret.
const IG_APP_SECRET = process.env.IG_APP_SECRET ?? '';
const VERIFY_TOKEN = process.env.VERIFY_TOKEN ?? '';
const IG_ID = process.env.IG_ID ?? '';
const PAGE_ACCESS_TOKEN = process.env.PAGE_ACCESS_TOKEN ?? '';
const META_GRAPH_BASE = (process.env.META_GRAPH_BASE ?? 'https://graph.instagram.com').replace(/\/$/, '');
const META_API_VERSION = process.env.META_API_VERSION ?? 'v21.0';
const LOG_ONLY = (process.env.LOG_ONLY ?? 'true').toLowerCase() !== 'false';
const OPENAI_API_KEY = process.env.OPENAI_API_KEY ?? '';
const OPENAI_MODEL = process.env.OPENAI_MODEL ?? 'gpt-4o-mini';

if (LOG_ONLY) console.log('[config] LOG_ONLY=true — replies will be logged, NOT sent to Meta.');
// Lengths only — secret values themselves are never logged.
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

// ---------------------------------------------------------------------------
// Catalog
// ---------------------------------------------------------------------------
type Product = {
  id: string;
  name_en: string;
  name_ar: string;
  price_sar: number;
  sizes: string[];
  stock: Record<string, number>;
  fabric_en: string;
  fabric_ar: string;
};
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
const catalogPath = fs.existsSync(path.join(__dirname, 'products.json'))
  ? path.join(__dirname, 'products.json')
  : path.join(__dirname, '..', 'src', 'products.json'); // tsx dev: src/
const catalog: Catalog = JSON.parse(fs.readFileSync(catalogPath, 'utf-8')) as Catalog;

function findProduct(text: string): Product | undefined {
  const t = text.toLowerCase();
  // Match by id fragment or by English/Arabic name words.
  return catalog.products.find((p) => {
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
    `Price: ${p.price_sar} ${catalog.currency} — السعر: ${p.price_sar} ريال`,
    `Fabric: ${p.fabric_en} — ${p.fabric_ar}`,
    `Sizes in stock: ${inStock.join(', ') || 'none'}${out.length ? ` (out of stock: ${out.join(', ')})` : ''}`,
    `Delivery: Saudi ${catalog.delivery.saudi.cost_sar} SAR (${catalog.delivery.saudi.days}) · Gulf ${catalog.delivery.gulf.cost_sar} SAR (${catalog.delivery.gulf.days})`,
    `Payment: ${catalog.payment.join(' · ')}`,
  ].join('\n');
}

function listProducts(): string {
  return catalog.products
    .map((p) => `• ${p.name_en} — ${p.price_sar} ${catalog.currency} (${p.name_ar})`)
    .join('\n');
}

// ---------------------------------------------------------------------------
// Order state (in-memory for the demo; use Redis/Postgres in production)
// ---------------------------------------------------------------------------
type OrderStage = 'idle' | 'awaiting_name' | 'awaiting_phone' | 'awaiting_city' | 'awaiting_size';
type OrderState = { stage: OrderStage; productId?: string; name?: string; phone?: string; city?: string };
const orders = new Map<string, OrderState>();
const getOrder = (sender: string): OrderState => orders.get(sender) ?? { stage: 'idle' };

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

  // --- Order flow: continue a started order before answering new questions.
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
      const p = catalog.products.find((x) => x.id === state.productId);
      const sizes = p ? p.sizes.filter((s) => (p.stock[s] ?? 0) > 0).join(', ') : 'S, M, L, XL, XXL';
      return `ما هو المقاس؟ المتاح: ${sizes}\nWhat size? Available: ${sizes}`;
    }
    if (state.stage === 'awaiting_size') {
      const size = text.trim().toUpperCase();
      const p = catalog.products.find((x) => x.id === state.productId);
      const price = p ? p.price_sar : 0;
      // v1: the order is captured into the log (data/store.json) the moment
      // it is complete — this is what the panel counts and shows.
      if (p) {
        recordOrder({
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
        `Size: ${size} · Price: ${price} ${catalog.currency}`,
        `Name: ${state.name ?? ''} · Phone: ${state.phone ?? ''} · City: ${state.city ?? ''}`,
        'سنتصل بك للتأكيد قبل الشحن. الدفع عند الاستلام متاح في السعودية.',
        'Order received! We will call you to confirm before shipping. Cash on delivery is available in Saudi Arabia.',
      ].join('\n');
    }
  }

  // --- Human handoff: refunds / complaints / custom — never auto-promise.
  if (REFUND_WORDS.some((w) => t.includes(w))) return humanHandoffReply(ar);

  // --- Start an order.
  if (ORDER_WORDS.some((w) => t.includes(w))) {
    const p = findProduct(text) ?? catalog.products[0];
    orders.set(sender, { stage: 'awaiting_name', productId: p.id });
    return [
      `ممتاز! لنكمل طلب ${p.name_ar} (${p.price_sar} ${catalog.currency}).`,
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

  // Fallback: never invent. Ask a clarifying question.
  return [
    'أهلاً! يمكنني مساعدتك في السعر والمقاسات والتوفر والتوصيل والطلب.',
    'Hello! I can help with price, sizes, stock, delivery and ordering.',
    listProducts(),
    'ما المنتج الذي تريده؟\nWhich product would you like?',
  ].join('\n');
}

// --- Optional OpenAI: used only if a key is set; any failure falls back
// to the rule-based reply above, so the demo never breaks without a key.
async function aiReply(sender: string, text: string): Promise<string | null> {
  if (!OPENAI_API_KEY) return null;
  try {
    const system = [
      `You are the sales agent for ${catalog.store.name_en} (${catalog.store.name_ar}), Saudi Arabia.`,
      'Answer in the customer’s language (Arabic or English). Be short, friendly, helpful.',
      'ONLY use these products/prices — never invent a price, size or stock level:',
      catalog.products.map((p) => `${p.name_en} (${p.name_ar}): ${p.price_sar} SAR, sizes ${p.sizes.join('/')}, stock ${JSON.stringify(p.stock)}, fabric ${p.fabric_en}`).join('\n'),
      `Delivery: Saudi ${catalog.delivery.saudi.cost_sar} SAR, Gulf ${catalog.delivery.gulf.cost_sar} SAR. Payment: ${catalog.payment.join(', ')}.`,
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
// In LOG_ONLY mode this only logs. Set LOG_ONLY=false + real tokens to send.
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
      // A single long line: split it by byte-safe chunks.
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

async function sendToMeta(recipientId: string, text: string): Promise<void> {
  for (const part of splitMessage(text)) {
    if (LOG_ONLY) {
      console.log(`[DRY RUN] Would send to ${recipientId}: ${JSON.stringify(part)}`);
      continue;
    }
    if (!IG_ID || !PAGE_ACCESS_TOKEN) {
      console.error('[send] Missing IG_ID or PAGE_ACCESS_TOKEN — cannot send.');
      return;
    }
    // Instagram API with Instagram Login: graph.instagram.com/{ig-id}/messages
    // Facebook-Login route: graph.facebook.com/{page-id}/messages — same body,
    // just change META_GRAPH_BASE in .env.
    const url = `${META_GRAPH_BASE}/${META_API_VERSION}/${IG_ID}/messages`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${PAGE_ACCESS_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ recipient: { id: recipientId }, message: { text: part } }),
    });
    if (!res.ok) console.error('[send] Meta send failed:', res.status, await res.text());
    else console.log('[send] Sent to', recipientId, '—', res.status);
  }
}

// ---------------------------------------------------------------------------
// COMMENT → DM (v1) — the first half of the funnel.
//
// Meta rule: when someone comments on a post/reel/story/ad, the app may
// send ONE private reply to that person, within 7 days of the comment
// (during a Live, only while it is on air). A second private reply to
// the same comment is not allowed — so we dedup by comment id in
// data/store.json (recordComment returns false the second time).
// The public reply is short on purpose: the details live in the DM,
// which is where the sale happens.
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
  // A question mark or a bare "prix?"-style comment with no keyword is
  // still a buying question — treat it as price intent, not spam.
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

async function sendPublicCommentReply(commentId: string, text: string): Promise<void> {
  if (LOG_ONLY) {
    console.log(`[DRY RUN] Would post public reply to comment ${commentId}: ${JSON.stringify(text)}`);
    return;
  }
  if (!IG_ID || !PAGE_ACCESS_TOKEN) return;
  const url = `${META_GRAPH_BASE}/${META_API_VERSION}/${commentId}/replies`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${PAGE_ACCESS_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: text }),
  });
  if (!res.ok) console.error('[comment] Public reply failed:', res.status, await res.text());
}

async function sendPrivateCommentReply(commentId: string, text: string): Promise<void> {
  if (LOG_ONLY) {
    console.log(`[DRY RUN] Would send private reply to comment ${commentId}: ${JSON.stringify(text)}`);
    return;
  }
  if (!IG_ID || !PAGE_ACCESS_TOKEN) return;
  // Meta private replies endpoint: POST /{comment-id}/private_replies
  const url = `${META_GRAPH_BASE}/${META_API_VERSION}/${commentId}/private_replies`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${PAGE_ACCESS_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: text }),
  });
  if (!res.ok) console.error('[comment] Private reply failed:', res.status, await res.text());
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
  // Dedup: one public + one private reply per comment, ever.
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
  // Complaints / refunds in public: do NOT send a sales reply. Apologise
  // briefly in public and flag a human — a wrong public reply is worse
  // than no reply.
  if (COMMENT_COMPLAINT_WORDS.some((w) => text.toLowerCase().includes(w))) {
    recordHuman({ type: 'complaint', sender: value?.from?.id ?? '', username, text, reason: 'complaint in a public comment — needs a human' });
    await sendPublicCommentReply(id, 'Sorry about this — our team will reply to you in DM shortly. 🙏');
    console.log(`[comment] Complaint from ${username} flagged for human, no sales reply sent.`);
    return;
  }
  const intent = detectCommentIntent(text);
  if (!intent) {
    console.log(`[comment] Ignored: no buying intent in "${text}"`);
    return;
  }
  // Record FIRST (dedup), then send — so a retry can never double-send.
  recordComment({ id, postId, username, text, intent, publicReplied: true, privateReplied: true, createdAt: new Date().toISOString() });
  await sendPublicCommentReply(id, publicCommentReply());
  await sendPrivateCommentReply(id, privateCommentReply(text));
  console.log(`[comment] ${username} (${intent}): public + ONE private reply logged.`);
}

// ---------------------------------------------------------------------------
// Webhook filtering — THE gateway. Meta sends a webhook on EVERY trigger:
// message, echo of our own reply, delivery receipt, read receipt,
// reaction, postback, comment... If we reply to all of them we spam
// the customer and burn AI cost. So: filter first, AI last.
// ---------------------------------------------------------------------------
type FilterResult = { ok: true; sender: string; text: string } | { ok: false; reason: string };
const seenMids = new Set<string>();

function filterEvent(entry: any): FilterResult {
  const messaging = entry?.messaging?.[0];
  if (!messaging) return { ok: false, reason: 'no messaging[0] — not a DM event (entry ignored)' };
  // Delivery / read receipts: { delivery: {...} } / { read: {...} }
  if (messaging.delivery) return { ok: false, reason: 'delivery receipt — no reply needed' };
  if (messaging.read) return { ok: false, reason: 'read receipt — no reply needed' };
  if (messaging.reaction) return { ok: false, reason: 'reaction — no reply needed (v1)' };
  const msg = messaging.message;
  if (!msg) return { ok: false, reason: 'no message object (postback/comment event — ignored in v1)' };
  // Echo: Meta sends us a copy of OUR OWN reply. Replying to it = infinite loop.
  if (msg.is_echo) return { ok: false, reason: 'is_echo — our own reply, ignored to avoid a loop' };
  const sender = messaging.sender?.id;
  if (!sender) return { ok: false, reason: 'no sender id' };
  // Never reply to ourselves / the business account.
  if (IG_ID && sender === IG_ID) return { ok: false, reason: 'sender is the business itself' };
  // v1 handles text only; attachments / stickers / voice need separate handling.
  if (!msg.text || typeof msg.text !== 'string') {
    return { ok: false, reason: 'non-text message (attachment/sticker/voice) — ignored in v1' };
  }
  // Duplicate delivery: Meta may retry a webhook. Same mid = same message.
  if (msg.mid) {
    if (seenMids.has(msg.mid)) return { ok: false, reason: `duplicate mid ${msg.mid} — already processed` };
    seenMids.add(msg.mid);
    if (seenMids.size > 5000) seenMids.clear(); // bounded in-memory dedup (demo)
  }
  return { ok: true, sender, text: msg.text };
}

// ---------------------------------------------------------------------------
// Signature verification — HMAC SHA-256 over the RAW body.
// Must use the raw body, not the parsed JSON, or the hash will not match.
// Tries BOTH secrets: the Meta App Secret (APP_SECRET) and the Instagram
// app secret (IG_APP_SECRET). Instagram-Login webhooks are signed with
// the Instagram app secret, so APP_SECRET alone 403s every delivery even
// when it is correct. Accepting either is safe: both belong to this app.
// ---------------------------------------------------------------------------
function verifySignature(req: Request): boolean {
  const secrets = [APP_SECRET, IG_APP_SECRET].filter(Boolean);
  if (secrets.length === 0) return true; // demo without secrets (warned at startup)
  const sig = req.headers['x-hub-signature-256'] as string | undefined;
  if (!sig?.startsWith('sha256=')) {
    // Lengths only — secrets and signature values are never logged.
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
// Server
// ---------------------------------------------------------------------------
const app = express();
// Capture the raw body BEFORE express.json() parses it — needed for HMAC.
app.use(
  express.json({
    verify: (req: any, _res, buf) => {
      req.rawBody = buf;
    },
  }),
);

app.get('/', (_req: Request, res: Response) => {
  res.json({ ok: true, service: 'instagram-sales-system-v1', log_only: LOG_ONLY, store: catalog.store.name_en });
});

// Control + tracking panel (GET /panel) — see src/panel.ts.
// No auth in v1 (demo only). Production TODO: per-client login.
app.get('/panel', (_req: Request, res: Response) => {
  res.status(200).send(renderPanel());
});

// Machine-readable stats for the panel / tests / future dashboard.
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

// Meta webhook verification (GET): Meta calls this once when you subscribe.
// It sends hub.mode=subscribe, hub.verify_token, hub.challenge.
// We echo hub.challenge ONLY when the token matches — otherwise 403.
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
// If we do AI work before responding, Meta times out and retries -> duplicates.
app.post('/webhook', (req: Request, res: Response) => {
  if (!verifySignature(req)) {
    console.warn('[webhook] Invalid X-Hub-Signature-256 — rejected.');
    res.sendStatus(403);
    return;
  }
  // Ack first.
  res.status(200).send('EVENT_RECEIVED');
  // Process async so Meta never waits on us.
  setImmediate(async () => {
    const entries = Array.isArray(req.body?.entry) ? req.body.entry : [];
    for (const entry of entries) {
      // --- Recipient filter: Meta sends webhooks for EVERY Instagram
      // account connected to the app. This server serves ONE store
      // (IG_ID). Ignore events for any other account — e.g. the owner's
      // personal account — so we never log or reply as the wrong store.
      // DMs carry the recipient in messaging[0].recipient.id; comments
      // carry the account in entry.id. When IG_ID is unset (tests),
      // nothing is filtered here.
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
      // --- Feed comments (Comment → DM): entry.changes, field 'comments'.
      // This is a DIFFERENT shape from messaging[] — handle it first.
      const changes = Array.isArray(entry?.changes) ? entry.changes : [];
      for (const change of changes) {
        if (change?.field === 'comments' && change?.value) {
          await handleComment(change.value);
        } else if (change?.field) {
          console.log(`[filter] Ignored change field: ${change.field}`);
        }
      }
      if (changes.length > 0) continue; // comment entries carry no messaging[]

      // --- DMs (DM → Buy).
      const result = filterEvent(entry);
      if (!result.ok) {
        console.log(`[filter] Ignored: ${result.reason}`);
        continue;
      }
      // v1 tracking: first message from a sender = a DM started.
      recordDm(result.sender);
      console.log(`[inbox] From ${result.sender}: ${JSON.stringify(result.text)}`);
      const reply = (await aiReply(result.sender, result.text)) ?? ruleBasedReply(result.sender, result.text);
      // v1 tracking: refund / complaint / custom → human queue (the reply
      // itself already tells the customer a human will follow up).
      if (REFUND_WORDS.some((w) => result.text.toLowerCase().includes(w))) {
        recordHuman({
          type: /refund|استرجاع|ارجاع/.test(result.text) ? 'refund' : 'complaint',
          sender: result.sender,
          username: result.sender,
          text: result.text,
          reason: 'refund/complaint in DM — never auto-promise',
        });
      }
      console.log(`[reply] To ${result.sender}: ${JSON.stringify(reply)}`);
      await sendToMeta(result.sender, reply);
    }
  });
});

app.listen(PORT, () => {
  const stats = getStats();
  console.log(`[server] Instagram sales system v1 listening on http://localhost:${PORT}`);
  console.log(`[server] Webhook: GET/POST http://localhost:${PORT}/webhook`);
  console.log(`[server] Panel: http://localhost:${PORT}/panel — Stats: http://localhost:${PORT}/api/stats`);
  console.log(
    `[server] Store: ${catalog.store.name_en} — ${catalog.products.length} products, LOG_ONLY=${LOG_ONLY}, log: ${stats.commentsHandled} comments, ${stats.dmsStarted} DMs, ${stats.ordersTaken} orders (${stats.totalValueSar} SAR)`,
  );
});
