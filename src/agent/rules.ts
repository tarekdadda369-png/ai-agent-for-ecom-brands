/**
 * rules.ts — the deterministic sales agent (zero LLM cost).
 *
 * Pipeline for one customer message (ruleBasedReply):
 *   1. bare follow-up ("??")            → re-answer the last real question
 *   2. intercepts (never swallowed as a name/phone/city):
 *      cancel · change · order status · refused delivery · discount ·
 *      returns · refund/complaint      → answer or hand to a human
 *   3. "I want to order"                → start the order state machine
 *   4. order state machine              → name → phone → city → size → done
 *   5. info (price / size / stock / delivery) and greetings
 *   6. null                             → the caller asks the LLM
 *
 * Order state lives in the context store (survives restarts). Every fact
 * (products, delivery, payment, country, currency) comes from the DB via
 * catalog.ts / store-profile.ts — nothing store-specific is hard-coded.
 * Safety rules: never promise a refund or discount, a customer can only
 * touch their own orders, suspicious orders go to review, not shipping.
 */
import { DUPLICATE_WINDOW_MS, MAX_INVALID_NAME, MAX_INVALID_PHONE, VELOCITY_WINDOW_MS } from '../config.js';
import {
  getLatestOpenOrderBySender, getLatestOrderBySender, getMessages, insertOrder, listOrdersByPhone, listOrdersBySender,
  updateOrderFields, updateOrderStatus, type MessageRow, type OrderRow,
} from '../db.js';
import type { OrderDraft } from '../context-store.js';
import { availableSizes, findProduct, formatProduct, getProducts, listProductsText, type Product } from '../core/catalog.js';
import { ctx } from '../core/context.js';
import { validatePhone } from '../core/countries.js';
import { flagHuman } from '../core/human.js';
import { getStoreProfile } from '../core/store-profile.js';

function cityQuestion(): string {
  const c = getStoreProfile().country;
  return `ما هي المدينة؟ (مثال: ${c.cities.join(' / ')})\nWhich city? (e.g. ${c.cities.join(' / ')})`;
}

async function loadDraft(sender: string): Promise<OrderDraft> {
  return (await ctx().getOrderDraft(sender)) ?? { stage: 'idle', updatedAt: new Date().toISOString() };
}
async function saveDraft(sender: string, draft: OrderDraft): Promise<void> {
  draft.updatedAt = new Date().toISOString();
  await ctx().saveOrderDraft(sender, draft);
}
async function dropDraft(sender: string): Promise<void> {
  await ctx().deleteOrderDraft(sender);
}

const FAKE_NAMES = new Set(['test', 'testing', 'aaa', 'aaaa', 'xxx', 'xxxx', 'asdf', 'qwerty', 'test test', 'abc', 'abcd', 'name', 'no name', 'unknown']);

/** Nonsense-name check: rejects "test", "aaa", single letters,
 *  emoji-only names and anything with no letters at all. */
export function isFakeName(name: string): boolean {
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
export const REFUND_WORDS = ['refund', 'استرجاع', 'ارجاع', 'إرجاع', 'complaint', 'شكوى', 'broken', 'wrong item', 'خطأ', 'damaged', 'تالف'];
const PRICE_WORDS = ['price', 'بكام', 'كم السعر', 'السعر', 'how much', 'how much is it', 'what is the price', 'whats the price', 'what’s the price', 'cost', 'ثمن', 'شحال', 'combien', 'ça coûte', 'ca coute', 'prix', 'le prix', 'بكم'];
const SIZE_WORDS = ['size', 'sizes', 'مقاس', 'مقاسات', 'taille', 'les tailles'];
const STOCK_WORDS = ['stock', 'available', 'متوفر', 'متوفرة', 'موجود', 'dispo', 'still available'];
const DELIVERY_WORDS = ['delivery', 'shipping', 'توصيل', 'شحن', 'livraison', 'توصيل', 'how long'];
const ORDER_WORDS = ['order', 'اطلب', 'أطلب', 'اريد', 'أريد', 'i want', 'buy', 'شراء', 'احجز', 'order it'];

export function isArabic(text: string): boolean {
  return /[\u0600-\u06FF]/.test(text);
}

export function humanHandoffReply(ar: boolean): string {
  return ar
    ? 'شكراً لتواصلك — سأحوّل طلبك لفريقنا وسيرد عليك شخص من المتجر قريباً. 🙏\nThank you — I’ve flagged this for our team and a human from the store will reply shortly.'
    : 'Thank you — I’ve flagged this for our team and a human from the store will reply shortly. 🙏\nشكراً لتواصلك — سأحوّل طلبك لفريقنا وسيرد عليك شخص من المتجر قريباً.';
}

/** Pure informational answers (price/size/stock/delivery) — no order
 *  state, no side effects. Used by ruleBasedReply and by the "??"
 *  follow-up, which re-answers the customer's last real question. */
export function infoReply(text: string): string | null {
  const t = text.toLowerCase().trim();
  const product = findProduct(text);
  if (product && (PRICE_WORDS.some((w) => t.includes(w)) || SIZE_WORDS.some((w) => t.includes(w)) || STOCK_WORDS.some((w) => t.includes(w)))) {
    return `${formatProduct(product)}\n\nللطلب أرسل: "أريد الطلب".\nTo order, send: "I want to order".`;
  }
  if (PRICE_WORDS.some((w) => t.includes(w)) || SIZE_WORDS.some((w) => t.includes(w)) || STOCK_WORDS.some((w) => t.includes(w))) {
    return [
      'أهلاً! هذه منتجاتنا:',
      'Hello! Here are our products:',
      listProductsText(),
      '',
      'أخبرني باسم المنتج وسأعطيك السعر والمقاسات المتوفرة والتوصيل.',
      'Tell me the product name and I’ll give you the price, available sizes and delivery.',
    ].join('\n');
  }
  if (DELIVERY_WORDS.some((w) => t.includes(w))) {
    const profile = getStoreProfile();
    if (!profile.delivery) return null; // not filled in the panel — let the LLM / a human answer
    return [`التوصيل / Delivery:`, profile.delivery, `الدفع / Payment: ${profile.payment.join(' · ')}`].join('\n');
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
    ? `رقم الجوال غير صحيح (${reason}). من فضلك أرسل رقماً حقيقياً مع رمز الدولة (مثال: ‎+${getStoreProfile().country.dial} …).\nThat phone number doesn’t look right (${reason}). Please send a real number with the country code (e.g. +${getStoreProfile().country.dial} …).`
    : `That phone number doesn’t look right (${reason}). Please send a real number with the country code (e.g. +${getStoreProfile().country.dial} …).\nرقم الجوال غير صحيح — أرسل رقماً حقيقياً مع رمز الدولة.`;
}

function paymentListReply(ar: boolean): string {
  const methods = getStoreProfile().payment.join(', ');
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

/** Match a payment method the store actually offers (Store info → payment). */
function matchPaymentMethod(text: string): string | null {
  const t = text.toLowerCase();
  for (const method of getStoreProfile().payment) {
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
export async function getLastProduct(sender: string): Promise<Product | undefined> {
  const id = await ctx().kvGet(`lastproduct:${sender}`);
  return id ? getProducts().find((p) => p.id === id) : undefined;
}

export async function rememberLastProduct(sender: string, productId: string): Promise<void> {
  try {
    await ctx().kvSet(`lastproduct:${sender}`, productId, 7 * 24 * 60 * 60 * 1000);
  } catch {
    // Non-fatal: the photo order falls back to asking which product.
    console.warn('[context] last-product memory failed (non-fatal).');
  }
}

/** The next question for an in-progress order (used after a mid-order
 *  change, so the customer is never left hanging). */
function pendingQuestion(draft: OrderDraft, ar: boolean): string {
  const p = getProducts().find((x) => x.id === draft.productId);
  if (draft.stage === 'awaiting_name') return 'ما هو الاسم الكامل؟\nWhat is your full name?';
  if (draft.stage === 'awaiting_phone') return 'ما هو رقم الجوال؟\nWhat is your phone number?';
  if (draft.stage === 'awaiting_city') return cityQuestion();
  if (draft.stage === 'awaiting_size') {
    const sizes = p ? availableSizes(p).join(', ') : 'S, M, L, XL, XXL';
    return `ما هو المقاس؟ المتاح: ${sizes}\nWhat size? Available: ${sizes}`;
  }
  if (draft.stage === 'awaiting_duplicate_confirm') return duplicateQuestion(draft, ar);
  return '';
}

function duplicateQuestion(draft: OrderDraft, ar: boolean): string {
  const p = getProducts().find((x) => x.id === draft.productId);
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
    updateOrderStatus(open.id, 'cancelled');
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
    if (!p) return ar ? `أي منتج تريد؟\n${listProductsText()}\nWhich product would you like?` : `Which product would you like?\n${listProductsText()}`;
    draft.productId = p.id;
    await saveDraft(sender, draft);
    return `${ar ? `تم تغيير المنتج إلى ${p.name_ar} (${p.price} ${p.currency}).` : `Product changed to ${p.name_en} (${p.price} ${p.currency}).`}\n${pendingQuestion(draft, ar)}`;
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
    const check = validatePhone(raw, getStoreProfile().country.code);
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
    const p = getProducts().find((x) => x.id === order.product_id);
    if (!p) {
      flagHuman(sender, text, 'custom', 'Customer asked to change the size of an order whose product is no longer in the catalog.');
      return humanHandoffReply(ar);
    }
    if (!p.sizes.includes(size)) {
      const avail = availableSizes(p).join(', ');
      return ar ? `المقاس ${size} غير متوفر لهذا المنتج. المتاح: ${avail}` : `Size ${size} is not available for this product. Available: ${avail}`;
    }
    if ((p.stock[size] ?? 0) <= 0) {
      const avail = availableSizes(p).join(', ');
      return ar ? `عذراً، المقاس ${size} غير متوفر حالياً. المتاح: ${avail}` : `Sorry, size ${size} is out of stock right now. Available: ${avail}`;
    }
    updateOrderFields(order.id, { size });
    return ar ? `تم تغيير المقاس إلى ${size} لطلب ${p.name_ar}.` : `Size changed to ${size} for your ${p.name_en} order.`;
  }
  if (field === 'address') {
    const city = extractValueAfter(text);
    if (!city) return ar ? 'ما هي المدينة الجديدة؟\nWhat is the new city?' : 'What is the new city?';
    updateOrderFields(order.id, { city });
    return ar ? `تم تغيير مدينة التوصيل إلى ${city}.` : `Delivery city changed to ${city}.`;
  }
  if (field === 'phone') {
    const raw = extractPhoneToken(text);
    if (!raw) return ar ? 'ما هو رقم الجوال الجديد؟\nWhat is the new phone number?' : 'What is the new phone number?';
    const check = validatePhone(raw, getStoreProfile().country.code);
    if (!check.ok) return invalidPhoneReply(ar, check.reason);
    updateOrderFields(order.id, { phone: check.normalized });
    return ar ? `تم تغيير رقم الجوال إلى ${check.normalized}.` : `Phone number changed to ${check.normalized}.`;
  }
  if (field === 'product') {
    const p = findProduct(text);
    if (!p) return ar ? `أي منتج تريد؟\n${listProductsText()}` : `Which product would you like?\n${listProductsText()}`;
    updateOrderFields(order.id, { productId: p.id, productName: p.name_en, price: p.price });
    return ar ? `تم تغيير المنتج إلى ${p.name_ar} (${p.price} ${p.currency}).` : `Product changed to ${p.name_en} (${p.price} ${p.currency}).`;
  }
  if (field === 'payment') {
    const method = matchPaymentMethod(text);
    if (!method) return paymentListReply(ar);
    updateOrderFields(order.id, { payment: method });
    return ar ? `تم تغيير طريقة الدفع إلى ${method}.` : `Payment method changed to ${method}.`;
  }
  // field === 'name'
  const name = extractValueAfter(text);
  if (!name || isFakeName(name)) return ar ? 'من فضلك أرسل الاسم الحقيقي الكامل.\nPlease send the real full name.' : 'Please send the real full name.';
  updateOrderFields(order.id, { name, customer: name });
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
    const p = getProducts().find((x) => x.id === draft.productId);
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
    updateOrderStatus(live.id, 'refused');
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
  const p = getProducts().find((x) => x.id === draft.productId);
  if (!p) {
    flagHuman(sender, size, 'custom', 'Order completed but the product is no longer in the catalog — flagged for a human.');
    await dropDraft(sender);
    return humanHandoffReply(isArabic(size));
  }
  const price = p.price;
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
  const status = flags.length > 0 ? 'needs_review' : 'new';
  const full = { id: `ord-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}` };
  insertOrder({
    id: full.id, customer: draft.name ?? sender, sender, productId: p.id, productName: p.name_en,
    size, city: draft.city ?? '', name: draft.name ?? '', phone, price, currency: p.currency,
    status, payment: draft.payment ?? '', createdAt: new Date().toISOString(),
  });
  // Order cooldown markers (fast path for the next velocity check; the
  // DB order history above is authoritative if these are lost).
  try {
    await ctx().kvSet(`cooldown:order:${sender}`, full.id, VELOCITY_WINDOW_MS);
    if (phone) await ctx().kvSet(`cooldown:order:phone:${phone}`, full.id, VELOCITY_WINDOW_MS);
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
    size ? `Size: ${size} · Price: ${price} ${p.currency}` : `Price: ${price} ${p.currency}`,
    `Name: ${draft.name ?? ''} · Phone: ${phone} · City: ${draft.city ?? ''}`,
  ];
  if (status === 'needs_review') {
    lines.push(
      'طلبك قيد المراجعة من فريقنا — سيتصلون بك للتأكيد قبل الشحن.',
      'Your order has been received and is being reviewed by our team — they will call you to confirm before shipping.',
    );
  } else {
    lines.push(
      'سنتصل بك للتأكيد قبل الشحن.',
      `Order received! We will call you to confirm before shipping. Payment: ${getStoreProfile().payment.join(' · ')}.`,
    );
  }
  return lines.join('\n');
}

/** The size answer: validate, check stock, check for a duplicate order,
 *  then complete. Never confirms a size that is not in stock. */
async function handleSizeAnswer(sender: string, draft: OrderDraft, sizeRaw: string, ar: boolean): Promise<string> {
  const size = sizeRaw.trim().toUpperCase();
  const p = getProducts().find((x) => x.id === draft.productId);
  if (!p) {
    flagHuman(sender, sizeRaw, 'custom', 'Order size given but the product is no longer in the catalog — flagged for a human.');
    await dropDraft(sender);
    return humanHandoffReply(ar);
  }
  if (!p.sizes.includes(size)) {
    const avail = availableSizes(p).join(', ');
    return ar
      ? `المقاس ${size} غير متوفر لهذا المنتج. المتاح: ${avail}\nSize ${size} is not available for this product. Available: ${avail}`
      : `Size ${size} is not available for this product. Available: ${avail}\nالمقاس ${size} غير متوفر لهذا المنتج. المتاح: ${avail}`;
  }
  if ((p.stock[size] ?? 0) <= 0) {
    const avail = availableSizes(p).join(', ');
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

export async function ruleBasedReply(sender: string, text: string): Promise<string | null> {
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
    const p = findProduct(text) ?? (await getLastProduct(sender)) ?? getProducts()[0];
    if (!p) {
      flagHuman(sender, text, 'custom', 'Customer wants to order but the catalog is empty — add products in the panel.');
      return humanHandoffReply(ar);
    }
    state.stage = 'awaiting_name';
    state.productId = p.id;
    await saveDraft(sender, state);
    return [
      `ممتاز! لنكمل طلب ${p.name_ar} (${p.price} ${p.currency}).`,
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
    const check = validatePhone(text, getStoreProfile().country.code);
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
    return cityQuestion();
  }
  if (state.stage === 'awaiting_city') {
    state.city = text.trim();
    state.stage = 'awaiting_size';
    await saveDraft(sender, state);
    const p = getProducts().find((x) => x.id === state.productId);
    // Products without sizes (perfume, bags, cosmetics…) skip the size step.
    if (p && p.sizes.length === 0) return completeOrder(sender, state, '');
    const sizes = p ? availableSizes(p).join(', ') : 'S, M, L, XL, XXL';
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
      `أهلاً بك في ${getStoreProfile().name}! 👋`,
      `Welcome to ${getStoreProfile().name}!`,
      listProductsText(),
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
export function genericFallbackReply(): string {
  return [
    'أهلاً! يمكنني مساعدتك في السعر والمقاسات والتوفر والتوصيل والطلب.',
    'Hello! I can help with price, sizes, stock, delivery and ordering.',
    listProductsText(),
    'ما المنتج الذي تريده؟\nWhich product would you like?',
  ].join('\n');
}