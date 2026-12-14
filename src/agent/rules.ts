/**
 * rules.ts — the deterministic sales agent (zero LLM cost).
 *
 * Pipeline for one customer message (ruleBasedReply):
 *   1. bare follow-up ("??")            → re-answer the last real question
 *   2. pending yes/no ("cancel your order?") → act on the answer
 *   3. intercepts (never swallowed as a name/phone/city):
 *      cancel · change · order status · refused delivery · discount ·
 *      returns · refund/complaint      → answer or hand to a human
 *   4. "I want to order"                → start the order state machine
 *   5. order state machine              → name → phone → city → size → done
 *   6. thanks / done after an order, info (price/size/stock/delivery), greetings
 *   7. null                             → the caller asks the LLM
 *
 * WHAT the agent says lives in messages.ts (one file, 3 languages);
 * this file only decides WHICH message to send. Every reply is in the
 * customer's language (lang.ts). Order state lives in the context store
 * (survives restarts). Every fact (products, delivery, payment, country,
 * currency) comes from the DB via catalog.ts / store-profile.ts.
 * Safety rules: never promise a refund or discount, a customer can only
 * touch their own orders, suspicious orders go to review, not shipping.
 */
import { DUPLICATE_WINDOW_MS, MAX_INVALID_NAME, MAX_INVALID_PHONE, VELOCITY_WINDOW_MS } from '../config.js';
import {
  getLatestOpenOrderBySender, getLatestOrderBySender, getMessages, insertOrder, listOrdersByPhone, listOrdersBySender,
  updateOrderFields, updateOrderStatus, type MessageRow, type OrderRow,
} from '../db.js';
import type { OrderDraft } from '../context-store.js';
import {
  availableSizes, findProduct, formatProduct, getProducts, listProductsText, normalizeText, priceText, productName, type Product,
} from '../core/catalog.js';
import { ctx } from '../core/context.js';
import { validatePhone } from '../core/countries.js';
import { flagHuman } from '../core/human.js';
import { getStoreProfile } from '../core/store-profile.js';
import { resolveLang, type Lang } from './lang.js';
import { msg, NO_WORDS, YES_WORDS } from './messages.js';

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

const FAKE_NAMES = new Set([
  'test', 'testing', 'aaa', 'aaaa', 'xxx', 'xxxx', 'asdf', 'qwerty', 'test test', 'abc', 'abcd', 'name', 'no name', 'unknown',
  'ok', 'okay', 'done', 'yes', 'no', 'merci', 'thanks', 'oui', 'non',
]);

/** Nonsense-name check: rejects "test", "aaa", single letters,
 *  emoji-only names and anything with no letters at all. */
export function isFakeName(name: string): boolean {
  const t = name.trim();
  if (t.length < 2) return true;
  if (FAKE_NAMES.has(t.toLowerCase())) return true;
  if (/^(.)\1+$/i.test(t)) return true;
  if (!/[A-Za-zÀ-ſ؀-ۿ]/.test(t)) return true;
  return false;
}

// ---------------------------------------------------------------------------
// Keyword lists — how the agent recognises what the customer wants.
// Add a word here (any language / dialect) and the matching rule fires.
// ---------------------------------------------------------------------------
export const REFUND_WORDS = ['refund', 'rembours', 'استرجاع', 'ارجاع', 'إرجاع', 'complaint', 'plainte', 'شكوى', 'broken', 'wrong item', 'خطأ', 'damaged', 'abîmé', 'abime', 'تالف'];
const PRICE_WORDS = ['price', 'how much', 'cost', 'prix', 'combien', 'ça coûte', 'ca coute', 'tarif', 'بكام', 'كم السعر', 'السعر', 'سعر', 'ثمن', 'الثمن', 'شحال', 'بشحال', 'شكد', 'بكم', 'قديش', 'بقداش', 'قداش', 'chhal', 'ch7al', 'bch7al', 'cha7al', '9adach', 'kadach', 'bkam', 'bikam'];
const SIZE_WORDS = ['size', 'sizes', 'taille', 'tailles', 'مقاس', 'مقاسات', 'قياس', 'قياسات', 'pointure'];
const STOCK_WORDS = ['stock', 'available', 'dispo', 'disponible', 'still available', 'متوفر', 'متوفرة', 'موجود', 'كاين', 'kayn', 'kayen'];
const DELIVERY_WORDS = ['delivery', 'shipping', 'how long', 'livraison', 'livrez', 'expédition', 'توصيل', 'التوصيل', 'شحن', 'twsil', 'tawsil'];
const ORDER_WORDS = ['order', 'commander', 'je veux', 'je voudrais', 'اطلب', 'أطلب', 'اريد', 'أريد', 'i want', 'buy', 'شراء', 'احجز', 'order it', 'بغيت', 'نحب', 'nheb', 'n7eb', 'bghit', 'نطلب', 'ابغى', 'أبغى'];
const GREETINGS = ['hi', 'hello', 'hey', 'salam', 'slm', 'salut', 'bonjour', 'bonsoir', 'coucou', 'cc', 'wesh', 'good morning', 'good evening', 'سلام', 'السلام عليكم', 'مرحبا', 'أهلا', 'اهلا', 'هلا', 'صباح الخير', 'مساء الخير'];
const THANKS_RE = /^(thanks?|thank you|thx|merci( beaucoup)?|ok(ay)?|d'?accord|done|top|parfait|super|great|perfect|cool|شكرا|شكراً|مشكور|تمام|تم|مرسي|يعطيك العافية|بارك الله فيك|saha|sahit|choukran|chokran|shukran|mrc)[\s!.🙏❤️🤍👍😊]*$/i;

const CHANGE_VERBS = ['change', 'modify', 'update', 'switch', 'changer', 'modifier', 'غيّر', 'غير', 'بدّل', 'بدل', 'تغيير', 'بدلي', 'بدلو'];
const REFUSED_WORDS = ['refused', 'refuse the delivery', 'refuse delivery', "didn't accept", 'did not accept', "won't accept", 'refusé', 'رفضت', 'ما استلمت', 'لم استلم', 'لم أستلم', 'رفض الاستلام'];
const DISCOUNT_WORDS = ['discount', 'cheaper', 'lower price', 'negotiat', 'promo', 'remise', 'réduction', 'reduction', 'moins cher', 'خصم', 'تخفيض', 'أرخص', 'ارخص', 'سعر أقل', 'سعر اقل'];
const RETURN_WORDS = ['return', 'exchange', 'échange', 'echange', 'retour', 'استبدال', 'تبديل', 'ارجاع', 'إرجاع'];

/** Cancel in any form, including typos: cancel, cancle, annule, annuler,
 *  إلغاء / الغي / نلغي, كنسل (Gulf), nlghi (Darija). */
const CANCEL_LATIN_RE = /\b(cancel\w*|cancl\w*|cansel\w*|cancle\w*|kansel\w*|annul\w*|anule\w*|anull\w*|nlghi\w*|lghi\w*)\b/i;
const CANCEL_ARABIC_RE = /(^|[\s,.!?؟،و])(الغ|نلغ|تلغ|يلغ|كنسل|ابطل الطلب|بطلت الطلب)/;
function hasCancelWord(text: string): boolean {
  return CANCEL_LATIN_RE.test(text) || CANCEL_ARABIC_RE.test(normalizeText(text));
}

/** A clear cancel COMMAND: the whole message is the cancel request
 *  ("please cancel my order", "annuler", "إلغاء طلبي"). Strong enough to
 *  cancel a saved order at once. Anything looser asks "are you sure?". */
const CANCEL_COMMAND_RE = /^(?:(?:please|pls|من فضلك|لو سمحت|i want to|i'd like to|i would like to|أريد|اريد|je veux|je voudrais|svp)\s+)?(?:cancel(?:led)?|annuler|إلغاء|الغي|الغاء)(?:\s+(?:my|the|this|that|it|order|طلب|طلبي|الطلب|commande|ma|mon|la|le|please|svp|من فضلك))*\s*[.!؟?]*$/i;

export function isArabic(text: string): boolean {
  return /[؀-ۿ]/.test(text);
}

export function humanHandoffReply(lang: Lang): string {
  return msg.handoff(lang);
}

const has = (t: string, words: string[]) => words.some((w) => t.includes(w));

/** Pure informational answers (price/size/stock/delivery) — no order
 *  state, no side effects. Used by ruleBasedReply and by the "??"
 *  follow-up, which re-answers the customer's last real question. */
export function infoReply(text: string, lang: Lang): string | null {
  const t = text.toLowerCase().trim();
  const product = findProduct(text);
  const asksInfo = has(t, PRICE_WORDS) || has(t, SIZE_WORDS) || has(t, STOCK_WORDS);
  if (product && asksInfo) return `${formatProduct(product, lang)}\n\n${msg.howToOrder(lang)}`;
  if (asksInfo) return msg.catalog(lang, listProductsText(lang));
  if (has(t, DELIVERY_WORDS)) {
    const profile = getStoreProfile();
    if (!profile.delivery) return null; // not filled in the panel — let the LLM / a human answer
    return `${msg.label.delivery(lang)}: ${profile.delivery}\n${msg.label.payment(lang)}: ${profile.payment.join(' · ')}`;
  }
  return null;
}

/** A bare follow-up ("??", "؟؟") means "what about my question?" —
 *  re-answer the customer's most recent real question from history.
 *  Runs BEFORE the order state machine so a confused "??" mid-order is
 *  never saved as a name/phone/city. Null when there is nothing to re-answer. */
function historyFollowUpReply(sender: string, text: string, lang: Lang): string | null {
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
    const answer = infoReply(prior.replace(/^\[(voice|photo)\]\s*/, ''), lang);
    if (answer) return answer;
  }
  return null;
}

/** "cancel order 5" / "cancel Ahmed's order" / "change the order of X" —
 *  ISOLATION: a customer must never control another customer's order. */
function looksLikeOtherOrder(t: string): boolean {
  return /\border\s*#?\s*\d+\b/.test(t) || /\b(order of|order for)\b/.test(t) || /'s order\b/.test(t);
}

const PAYMENT_ALIASES: Record<string, string[]> = {
  cod: ['cod', 'cash on delivery', 'cash', 'الدفع عند الاستلام', 'à la livraison', 'a la livraison'],
  mada: ['mada', 'مدى'],
  visa: ['visa'],
  mastercard: ['mastercard', 'master card'],
  'apple pay': ['apple pay'],
  cih: ['cih'],
  attijari: ['attijari'],
  'cash plus': ['cash plus'],
  ccp: ['ccp', 'baridimob', 'baridi mob', 'بريدي موب'],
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

/** The value after "to" / "إلى" / ":" / "à" — "change city to Jeddah" → "Jeddah". */
function extractValueAfter(text: string): string | null {
  const m = text.match(/(?:\bto\b|\bà\b|\bpar\b|إلى|الى|:)\s*(.+)$/i);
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

function tokensOf(t: string): string[] {
  return t.toLowerCase().split(/[\s,!.؟?]+/).filter(Boolean);
}
function saidYes(t: string): boolean {
  const tok = tokensOf(t);
  return tok.some((x) => YES_WORDS.includes(x)) && !tok.some((x) => NO_WORDS.includes(x));
}
function saidNo(t: string): boolean {
  return tokensOf(t).some((x) => NO_WORDS.includes(x));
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

function cityQuestion(lang: Lang): string {
  return msg.askCity(lang, getStoreProfile().country.cities.join(' / '));
}

function sizeQuestion(p: Product | undefined, lang: Lang): string {
  return msg.askSize(lang, p ? availableSizes(p).join(', ') : 'S, M, L, XL, XXL');
}

/** The next question for an in-progress order (used after a mid-order
 *  change or a shared post, so the customer is never left hanging). */
export function pendingQuestion(draft: OrderDraft, lang: Lang): string {
  const p = getProducts().find((x) => x.id === draft.productId);
  if (draft.stage === 'awaiting_name') return msg.askName(lang);
  if (draft.stage === 'awaiting_phone') return msg.askPhoneAgain(lang);
  if (draft.stage === 'awaiting_city') return cityQuestion(lang);
  if (draft.stage === 'awaiting_size') return sizeQuestion(p, lang);
  if (draft.stage === 'awaiting_duplicate_confirm') return duplicateQuestion(draft, lang);
  if (draft.stage === 'awaiting_confirm') {
    const summary = [p ? productName(p, lang) : '', draft.size, p ? priceText(p.price, p.currency, lang) : '', draft.name, draft.phone, draft.city].filter(Boolean).join(' · ');
    return msg.confirmOrder(lang, summary);
  }
  return '';
}

/** The next question of the customer's in-progress order, or null when
 *  no order is being placed. Used by the DM pipeline (shared posts). */
export async function pendingQuestionFor(sender: string, lang: Lang): Promise<string | null> {
  const draft = await loadDraft(sender);
  return draft.stage === 'idle' ? null : pendingQuestion(draft, lang) || null;
}

function duplicateQuestion(draft: OrderDraft, lang: Lang): string {
  const p = getProducts().find((x) => x.id === draft.productId);
  return msg.duplicateQuestion(lang, p ? productName(p, lang) : '', draft.size ?? '');
}

/** A saved order's product name in the customer's language. */
function orderProductName(order: OrderRow, lang: Lang): string {
  const p = getProducts().find((x) => x.id === order.product_id);
  return p ? productName(p, lang) : order.product_name ?? '';
}

/** "oran" → "Oran", "el bayadh" → "El Bayadh" (Latin only; Arabic unchanged). */
export function tidyCity(raw: string): string {
  return raw.trim().replace(/\s+/g, ' ').replace(/(^|[\s-])([a-zà-ÿ])/g, (_m, sep: string, c: string) => sep + c.toUpperCase());
}

const withNext = (first: string, draft: OrderDraft, lang: Lang) => [first, pendingQuestion(draft, lang)].filter(Boolean).join('\n');

// ---------------------------------------------------------------------------
// Cancel — clear commands act at once; anything looser ("i zqnt to annule")
// asks "are you sure?" first, so a typo never cancels an order by accident
// and a real cancel is never missed.
// ---------------------------------------------------------------------------
const PENDING_CANCEL_TTL_MS = 60 * 60 * 1000;
const pendingCancelKey = (sender: string) => `pendingcancel:${sender}`;

function cancelOrderNow(sender: string, order: OrderRow, lang: Lang): string {
  updateOrderStatus(order.id, 'cancelled');
  console.log(`[cancel] Order ${order.id} for ${sender} cancelled by customer.`);
  return `${msg.orderCancelled(lang, orderProductName(order, lang))}\n${msg.howToOrder(lang)}`;
}

async function handleCancel(sender: string, text: string, draft: OrderDraft, lang: Lang): Promise<string | null> {
  const t = text.toLowerCase().trim();
  if (!hasCancelWord(text)) return null;
  // "cancel order 5" / "cancel Ahmed's order" — isolation first.
  if (looksLikeOtherOrder(t)) {
    flagHuman(sender, text, 'custom', 'Customer tried to cancel/change an order by number or another name — refused (isolation rule).');
    return msg.isolation(lang);
  }
  const clearCommand = CANCEL_COMMAND_RE.test(t);
  // While we wait for a NAME, only a clear command cancels: "Sara Cancel"
  // is a name. Elsewhere a short message with a cancel word is a cancel
  // request; a long one ("can I cancel later if…") goes to the LLM.
  if (draft.stage === 'awaiting_name' && !clearCommand) return null;
  if (!clearCommand && tokensOf(t).length > 8) return null;
  // Mid-order (no saved order yet) — drop the in-progress order.
  if (draft.stage !== 'idle') {
    await dropDraft(sender);
    console.log(`[cancel] In-progress order for ${sender} dropped by customer.`);
    return msg.draftCancelled(lang);
  }
  // Saved order, still new/unconfirmed.
  const open = getLatestOpenOrderBySender(sender);
  if (open) {
    if (clearCommand) return cancelOrderNow(sender, open, lang);
    await ctx().kvSet(pendingCancelKey(sender), open.id, PENDING_CANCEL_TTL_MS);
    return msg.confirmCancel(lang, orderProductName(open, lang));
  }
  // Already confirmed/shipped/delivered — do NOT cancel silently.
  const latest = getLatestOrderBySender(sender);
  if (latest && ['confirmed', 'shipped', 'delivered'].includes(latest.status)) {
    flagHuman(sender, text, 'other', `Customer asked to cancel an order that is already ${latest.status} — needs a human.`);
    return msg.alreadyOnItsWay(lang);
  }
  return msg.noOrderToCancel(lang);
}

/** The answer to "Do you want to cancel your order?" (yes / no). */
async function handlePendingCancel(sender: string, text: string, lang: Lang): Promise<string | null> {
  let orderId: string | null = null;
  try {
    orderId = await ctx().kvGet(pendingCancelKey(sender));
  } catch {
    return null;
  }
  if (!orderId) return null;
  const t = text.toLowerCase();
  const yes = saidYes(t) || CANCEL_COMMAND_RE.test(t.trim());
  const no = !yes && saidNo(t);
  await ctx().kvDelete(pendingCancelKey(sender)).catch(() => undefined);
  if (!yes && !no) return null; // the customer moved on — treat the message normally
  if (no) return msg.cancelKept(lang);
  const order = getLatestOpenOrderBySender(sender);
  if (!order || order.id !== orderId) {
    const latest = getLatestOrderBySender(sender);
    if (latest && ['confirmed', 'shipped', 'delivered'].includes(latest.status)) {
      flagHuman(sender, text, 'other', `Customer confirmed a cancel but the order is already ${latest.status} — needs a human.`);
      return msg.alreadyOnItsWay(lang);
    }
    return msg.noOrderToCancel(lang);
  }
  return cancelOrderNow(sender, order, lang);
}

// ---------------------------------------------------------------------------
// Change a field of the order (in progress or saved).
// ---------------------------------------------------------------------------
type ChangeField = 'size' | 'city' | 'phone' | 'product' | 'payment' | 'address' | 'name' | 'bare';

function changeField(text: string): ChangeField | null {
  const t = text.toLowerCase();
  if (!has(t, CHANGE_VERBS)) return null;
  if (/\b(size|taille|مقاس|قياس)\b/.test(t)) return 'size';
  if (/\b(payment|pay|paiement|الدفع|طريقة الدفع)\b/.test(t)) return 'payment';
  if (/\b(city|address|ville|adresse|المدينة|العنوان)\b/.test(t)) return 'address';
  if (/\b(phone|number|numéro|numero|téléphone|telephone|الجوال|الهاتف|الرقم)\b/.test(t)) return 'phone';
  if (/\b(name|nom|الاسم)\b/.test(t)) return 'name';
  if (/\b(product|produit|abaya|caftan|item|article|المنتج|العباية|القفطان)\b/.test(t)) return 'product';
  if (/\b(order|commande)\b/.test(t)) return 'bare';
  return null;
}

/** Change a field of the IN-PROGRESS order, then re-ask the pending
 *  question. When the change IS the answer to the pending question
 *  (e.g. "change city to Jeddah" while waiting for the city), it is fed
 *  to the state machine as the answer. */
async function changeDraftField(sender: string, text: string, draft: OrderDraft, field: Exclude<ChangeField, 'bare'>, lang: Lang): Promise<string> {
  if (field === 'product') {
    const p = findProduct(text);
    if (!p) return msg.whichProduct(lang, listProductsText(lang));
    draft.productId = p.id;
    await saveDraft(sender, draft);
    return withNext(msg.changed(lang, 'product', `${productName(p, lang)} (${priceText(p.price, p.currency, lang)})`), draft, lang);
  }
  if (field === 'payment') {
    const method = matchPaymentMethod(text);
    if (!method) return msg.paymentList(lang, getStoreProfile().payment.join(', '));
    draft.payment = method;
    await saveDraft(sender, draft);
    return withNext(msg.changed(lang, 'payment', method), draft, lang);
  }
  if (field === 'size') {
    const size = extractSize(text);
    if (!size) return msg.whichSize(lang);
    if (draft.stage === 'awaiting_size') return handleSizeAnswer(sender, draft, size, lang);
    draft.size = size;
    await saveDraft(sender, draft);
    return withNext(msg.changed(lang, 'size', size), draft, lang);
  }
  if (field === 'address') {
    const city = extractValueAfter(text);
    if (!city) return msg.newCity(lang);
    draft.city = city;
    if (draft.stage === 'awaiting_city') {
      draft.stage = 'awaiting_size';
      await saveDraft(sender, draft);
      return pendingQuestion(draft, lang);
    }
    await saveDraft(sender, draft);
    return withNext(msg.changed(lang, 'city', city), draft, lang);
  }
  if (field === 'phone') {
    const raw = extractPhoneToken(text);
    if (!raw) return msg.newPhone(lang);
    const check = validatePhone(raw, getStoreProfile().country.code);
    if (!check.ok) return msg.invalidPhone(lang, check.reason, getStoreProfile().country.dial);
    draft.phone = check.normalized;
    if (draft.stage === 'awaiting_phone') {
      draft.stage = 'awaiting_city';
      await saveDraft(sender, draft);
      return pendingQuestion(draft, lang);
    }
    await saveDraft(sender, draft);
    return withNext(msg.changed(lang, 'phone', check.normalized), draft, lang);
  }
  // field === 'name'
  const name = extractValueAfter(text);
  if (!name || isFakeName(name)) return msg.realName(lang);
  draft.name = name;
  if (draft.stage === 'awaiting_name') {
    draft.stage = 'awaiting_phone';
    await saveDraft(sender, draft);
    return pendingQuestion(draft, lang);
  }
  await saveDraft(sender, draft);
  return withNext(msg.changed(lang, 'name', name), draft, lang);
}

/** Change a field of the SAVED order (only the sender's own latest open
 *  order — new / needs_review). Confirmed/shipped/delivered cannot be
 *  changed silently; the customer gets the human offer instead. */
async function changeSavedOrder(sender: string, text: string, order: OrderRow, field: Exclude<ChangeField, 'bare'>, lang: Lang): Promise<string> {
  if (field === 'size') {
    const size = extractSize(text);
    if (!size) return msg.whichSize(lang);
    const p = getProducts().find((x) => x.id === order.product_id);
    if (!p) {
      flagHuman(sender, text, 'custom', 'Customer asked to change the size of an order whose product is no longer in the catalog.');
      return msg.handoff(lang);
    }
    const avail = availableSizes(p).join(', ');
    if (!p.sizes.includes(size)) return msg.sizeNotOffered(lang, size, avail);
    if ((p.stock[size] ?? 0) <= 0) return msg.sizeOutOfStock(lang, size, avail);
    updateOrderFields(order.id, { size });
    return msg.changed(lang, 'size', size);
  }
  if (field === 'address') {
    const city = extractValueAfter(text);
    if (!city) return msg.newCity(lang);
    updateOrderFields(order.id, { city });
    return msg.changed(lang, 'city', city);
  }
  if (field === 'phone') {
    const raw = extractPhoneToken(text);
    if (!raw) return msg.newPhone(lang);
    const check = validatePhone(raw, getStoreProfile().country.code);
    if (!check.ok) return msg.invalidPhone(lang, check.reason, getStoreProfile().country.dial);
    updateOrderFields(order.id, { phone: check.normalized });
    return msg.changed(lang, 'phone', check.normalized);
  }
  if (field === 'product') {
    const p = findProduct(text);
    if (!p) return msg.whichProduct(lang, listProductsText(lang));
    updateOrderFields(order.id, { productId: p.id, productName: p.name_en, price: p.price });
    return msg.changed(lang, 'product', `${productName(p, lang)} (${priceText(p.price, p.currency, lang)})`);
  }
  if (field === 'payment') {
    const method = matchPaymentMethod(text);
    if (!method) return msg.paymentList(lang, getStoreProfile().payment.join(', '));
    updateOrderFields(order.id, { payment: method });
    return msg.changed(lang, 'payment', method);
  }
  // field === 'name'
  const name = extractValueAfter(text);
  if (!name || isFakeName(name)) return msg.realName(lang);
  updateOrderFields(order.id, { name, customer: name });
  return msg.changed(lang, 'name', name);
}

async function handleChange(sender: string, text: string, draft: OrderDraft, lang: Lang): Promise<string | null> {
  const field = changeField(text);
  if (!field) return null;
  if (looksLikeOtherOrder(text.toLowerCase())) {
    flagHuman(sender, text, 'custom', 'Customer tried to cancel/change an order by number or another name — refused (isolation rule).');
    return msg.isolation(lang);
  }
  if (field === 'bare') return msg.changeWhat(lang);
  if (draft.stage !== 'idle') return changeDraftField(sender, text, draft, field, lang);
  const open = getLatestOpenOrderBySender(sender);
  if (!open) {
    const latest = getLatestOrderBySender(sender);
    if (latest && ['confirmed', 'shipped', 'delivered'].includes(latest.status)) {
      flagHuman(sender, text, 'other', `Customer asked to change an order that is already ${latest.status} — needs a human.`);
      return msg.alreadyOnItsWay(lang);
    }
    return msg.noOrderToChange(lang);
  }
  return changeSavedOrder(sender, text, open, field, lang);
}

// ---------------------------------------------------------------------------
// Order status, refused delivery, discount, returns.
// ---------------------------------------------------------------------------
function isStatusQuery(t: string): boolean {
  const orderWord = /\b(order|commande|colis|طلب|طلبي|الطلب|الطلبية|طلبيتي)\b/.test(t);
  const whereWord = /\b(where is|where's|track|status|suivi|suivre|où est|ou est|وين|أين|فين|حالة|تتبع|وصل)\b/.test(t);
  return orderWord && whereWord;
}

async function handleStatusQuery(sender: string, text: string, draft: OrderDraft, lang: Lang): Promise<string | null> {
  if (!isStatusQuery(text.toLowerCase())) return null;
  if (draft.stage !== 'idle') {
    const p = getProducts().find((x) => x.id === draft.productId);
    return msg.statusInProgress(lang, p ? productName(p, lang) : '', pendingQuestion(draft, lang));
  }
  const order = getLatestOrderBySender(sender);
  if (!order) return msg.noCurrentOrder(lang);
  const details = [orderProductName(order, lang), order.size ? ` (${order.size})` : '', order.city ? ` — ${order.city}` : ''].join('');
  return `${msg.status(lang, order.status)}\n${details}`;
}

async function handleRefused(sender: string, text: string, lang: Lang): Promise<string | null> {
  if (!has(text.toLowerCase(), REFUSED_WORDS)) return null;
  const candidate = getLatestOpenOrderBySender(sender) ?? getLatestOrderBySender(sender);
  const live = candidate && ['new', 'needs_review', 'confirmed', 'shipped'].includes(candidate.status) ? candidate : null;
  if (live) {
    updateOrderStatus(live.id, 'refused');
    flagHuman(sender, text, 'complaint', `Customer refused delivery of ${live.product_name ?? 'an order'} — no reship without store confirmation.`);
    console.log(`[refused] Order ${live.id} for ${sender} marked refused.`);
  } else {
    flagHuman(sender, text, 'complaint', 'Customer mentioned refusing a delivery but no live order was found.');
  }
  return msg.refusedNoted(lang);
}

function handleDiscount(sender: string, text: string, lang: Lang): string | null {
  if (!has(text.toLowerCase(), DISCOUNT_WORDS)) return null;
  flagHuman(sender, text, 'custom', 'Customer asked for a discount / price negotiation — no discount without store approval.');
  return msg.discount(lang);
}

function handleReturns(sender: string, text: string, lang: Lang): string | null {
  if (!has(text.toLowerCase(), RETURN_WORDS)) return null;
  flagHuman(sender, text, 'custom', 'Customer asked for a return/exchange — human handling.');
  return msg.handoff(lang);
}

// ---------------------------------------------------------------------------
// Completing an order.
// ---------------------------------------------------------------------------
/** Record the order once every field is known. Fake-order checks run
 *  here (never before — the order is only real at completion):
 *  - gift: phone differs from the sender's order history
 *  - velocity: same sender (or same phone, other sender) ordered again
 *    inside VELOCITY_WINDOW_MS
 *  - refused history: this phone refused a delivery before
 *  Any flag → status 'needs_review' + human queue, never auto-shipped. */
/** Save the order from a complete draft (shared by the rules and the AI's
 *  place_order tool, so both run the same fake-order checks). Null when the
 *  product is gone from the catalog. Drops the draft on success. */
export async function createOrderFromDraft(sender: string, draft: OrderDraft, size: string): Promise<{ id: string; status: 'new' | 'needs_review'; product: Product; flags: string[] } | null> {
  const p = getProducts().find((x) => x.id === draft.productId);
  if (!p) return null;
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
  const id = `ord-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  insertOrder({
    id, customer: draft.name ?? sender, sender, productId: p.id, productName: p.name_en,
    size, city: draft.city ?? '', name: draft.name ?? '', phone, price, currency: p.currency,
    status, payment: draft.payment ?? '', createdAt: new Date().toISOString(),
  });
  // Order cooldown markers (fast path for the next velocity check; the
  // DB order history above is authoritative if these are lost).
  try {
    await ctx().kvSet(`cooldown:order:${sender}`, id, VELOCITY_WINDOW_MS);
    if (phone) await ctx().kvSet(`cooldown:order:phone:${phone}`, id, VELOCITY_WINDOW_MS);
  } catch {
    console.warn('[context] order cooldown marker failed (non-fatal — DB history is authoritative).');
  }
  if (flags.length > 0) {
    const reason = `Order flagged needs_review: ${flags.join('; ')}`;
    flagHuman(sender, `Order ${p.name_en} (${size}) — ${draft.name ?? ''}, ${phone}, ${draft.city ?? ''}`, 'custom', reason);
    console.log(`[fake-order] Order ${id} for ${sender} flagged needs_review: ${flags.join('; ')}`);
  }
  console.log(`[order] Order ${id} saved for ${sender} (${status}).`);
  await dropDraft(sender);
  return { id, status, product: p, flags };
}

/** A same-product order from this sender that is still live, inside the duplicate window. */
export function findDuplicateOrder(sender: string, productId: string | undefined): OrderRow | undefined {
  const dupWindowStart = new Date(Date.now() - DUPLICATE_WINDOW_MS).toISOString();
  return listOrdersBySender(sender).find(
    (o) => o.product_id === productId && ['new', 'confirmed', 'needs_review', 'shipped'].includes(o.status) && o.created_at >= dupWindowStart,
  );
}

async function completeOrder(sender: string, draft: OrderDraft, size: string, lang: Lang): Promise<string> {
  const created = await createOrderFromDraft(sender, draft, size);
  if (!created) {
    flagHuman(sender, size, 'custom', 'Order completed but the product is no longer in the catalog — flagged for a human.');
    await dropDraft(sender);
    return msg.handoff(lang);
  }
  const p = created.product;
  const payment = draft.payment ?? getStoreProfile().payment.join(' / ');
  const receipt = msg.orderReceived(lang, {
    product: productName(p, lang), size, price: priceText(p.price, p.currency, lang),
    name: draft.name ?? '', phone: draft.phone ?? '', city: draft.city ?? '', payment,
  });
  return created.status === 'needs_review' ? `${receipt}\n${msg.orderUnderReview(lang)}` : receipt;
}

/** The size answer: validate, check stock, check for a duplicate order,
 *  then complete. Never confirms a size that is not in stock. */
async function handleSizeAnswer(sender: string, draft: OrderDraft, sizeRaw: string, lang: Lang): Promise<string> {
  const size = (extractSize(sizeRaw) ?? sizeRaw.trim()).toUpperCase();
  const p = getProducts().find((x) => x.id === draft.productId);
  if (!p) {
    flagHuman(sender, sizeRaw, 'custom', 'Order size given but the product is no longer in the catalog — flagged for a human.');
    await dropDraft(sender);
    return msg.handoff(lang);
  }
  const avail = availableSizes(p).join(', ');
  if (!p.sizes.includes(size)) return msg.sizeNotOffered(lang, size, avail);
  if ((p.stock[size] ?? 0) <= 0) return msg.sizeOutOfStock(lang, size, avail);
  // Duplicate: same sender + same product, still live, inside the window —
  // ask "did you order twice?" instead of recording a second order.
  const dup = findDuplicateOrder(sender, p.id);
  if (dup) {
    draft.size = size;
    draft.stage = 'awaiting_duplicate_confirm';
    await saveDraft(sender, draft);
    return duplicateQuestion(draft, lang);
  }
  return completeOrder(sender, draft, size, lang);
}

/** "thanks" / "done" / "ok" / "merci" on their own. */
function thanksReply(sender: string, text: string, lang: Lang): string | null {
  if (!THANKS_RE.test(text.trim())) return null;
  const latest = getLatestOrderBySender(sender);
  const recent = latest && ['new', 'needs_review', 'confirmed'].includes(latest.status)
    && Date.now() - new Date(latest.created_at).getTime() < 24 * 60 * 60 * 1000;
  return recent ? msg.thanksAfterOrder(lang) : msg.thanks(lang);
}

// ---------------------------------------------------------------------------
// The entry point.
// ---------------------------------------------------------------------------
export async function ruleBasedReply(sender: string, text: string): Promise<string | null> {
  const lang = await resolveLang(sender, text);
  const t = text.toLowerCase().trim();
  // The draft is loaded fresh for every message (context store) and
  // saved after every change — a restart never loses a half-finished order.
  const state = await loadDraft(sender);
  // Bare follow-up ("??") — answer from history, before anything else.
  const followUp = historyFollowUpReply(sender, text, lang);
  if (followUp) return followUp;
  if (/^[\?؟!\.\s]{1,5}$/.test(t)) {
    // "??" with no earlier question: re-ask the order step, or say where the order is.
    if (state.stage !== 'idle') return pendingQuestion(state, lang);
    const latest = getLatestOrderBySender(sender);
    if (latest && Date.now() - new Date(latest.created_at).getTime() < 7 * 24 * 60 * 60 * 1000) {
      return `${msg.status(lang, latest.status)}\n${orderProductName(latest, lang)}${latest.size ? ` (${latest.size})` : ''}`;
    }
  }

  // A yes/no we asked for ("Do you want to cancel your order?").
  const pendingCancel = await handlePendingCancel(sender, text, lang);
  if (pendingCancel) return pendingCancel;

  // Intercepts first: cancel / change / status / refused / discount /
  // returns / refund must never be swallowed as a name, phone or city.
  const cancel = await handleCancel(sender, text, state, lang);
  if (cancel) return cancel;
  const change = await handleChange(sender, text, state, lang);
  if (change) return change;
  const statusQ = await handleStatusQuery(sender, text, state, lang);
  if (statusQ) return statusQ;
  const refused = await handleRefused(sender, text, lang);
  if (refused) return refused;
  const discount = handleDiscount(sender, text, lang);
  if (discount) return discount;
  const returns = handleReturns(sender, text, lang);
  if (returns) return returns;
  if (has(t, REFUND_WORDS)) return msg.handoff(lang);

  // Start a new order — or guard: a new order while one is in progress
  // asks the customer to finish or cancel first.
  if (has(t, ORDER_WORDS)) {
    if (state.stage !== 'idle') return msg.orderInProgress(lang);
    const p = findProduct(text) ?? (await getLastProduct(sender)) ?? getProducts()[0];
    if (!p) {
      flagHuman(sender, text, 'custom', 'Customer wants to order but the catalog is empty — add products in the panel.');
      return msg.handoff(lang);
    }
    state.stage = 'awaiting_name';
    state.productId = p.id;
    await saveDraft(sender, state);
    return msg.orderStart(lang, productName(p, lang), priceText(p.price, p.currency, lang));
  }

  // Order state machine — one step per message, draft saved each time.
  if (state.stage === 'awaiting_name') {
    if (isFakeName(text)) {
      state.nameAttempts = (state.nameAttempts ?? 0) + 1;
      await saveDraft(sender, state);
      if (state.nameAttempts === MAX_INVALID_NAME) {
        flagHuman(sender, text, 'custom', `Customer gave ${MAX_INVALID_NAME} invalid names in a row (fake-order signal) — asked for a real name.`);
      }
      return msg.fakeName(lang);
    }
    state.name = text.trim();
    state.nameAttempts = 0;
    state.stage = 'awaiting_phone';
    await saveDraft(sender, state);
    return msg.askPhone(lang);
  }
  if (state.stage === 'awaiting_phone') {
    const check = validatePhone(text, getStoreProfile().country.code);
    if (!check.ok) {
      state.phoneAttempts = (state.phoneAttempts ?? 0) + 1;
      await saveDraft(sender, state);
      if (state.phoneAttempts === MAX_INVALID_PHONE) {
        flagHuman(sender, text, 'custom', `Customer gave ${MAX_INVALID_PHONE} invalid phone numbers in a row (fake-order signal) — asked for a real number.`);
      }
      return msg.invalidPhone(lang, check.reason, getStoreProfile().country.dial);
    }
    state.phone = check.normalized;
    state.phoneAttempts = 0;
    state.stage = 'awaiting_city';
    await saveDraft(sender, state);
    return cityQuestion(lang);
  }
  if (state.stage === 'awaiting_city') {
    state.city = tidyCity(text);
    state.stage = 'awaiting_size';
    await saveDraft(sender, state);
    const p = getProducts().find((x) => x.id === state.productId);
    // Products without sizes (perfume, bags, cosmetics…) skip the size step.
    if (p && p.sizes.length === 0) return completeOrder(sender, state, '', lang);
    return sizeQuestion(p, lang);
  }
  if (state.stage === 'awaiting_size') {
    return handleSizeAnswer(sender, state, text, lang);
  }
  if (state.stage === 'awaiting_confirm') {
    // Left by the AI agent (all details collected) when the AI is down now.
    if (saidYes(t)) return completeOrder(sender, state, state.size ?? '', lang);
    if (saidNo(t) || hasCancelWord(text)) {
      await dropDraft(sender);
      return msg.draftCancelled(lang);
    }
    return pendingQuestion(state, lang);
  }
  if (state.stage === 'awaiting_duplicate_confirm') {
    if (saidYes(t)) return completeOrder(sender, state, state.size ?? '', lang);
    if (saidNo(t) || hasCancelWord(text)) {
      await dropDraft(sender);
      return msg.duplicateCancelled(lang);
    }
    return duplicateQuestion(state, lang);
  }

  const thanks = thanksReply(sender, text, lang);
  if (thanks) return thanks;
  const info = infoReply(text, lang);
  if (info) return info;
  // Greetings (Arabic / French / English / Darija) — zero LLM cost.
  if (GREETINGS.some((w) => t === w || t.startsWith(`${w} `) || t.startsWith(`${w}!`) || t.startsWith(`${w},`) || (isArabic(w) && t.startsWith(w)))) {
    return msg.welcome(lang, getStoreProfile().name, listProductsText(lang));
  }

  // No specific rule matched — return null so the caller can try the LLM.
  return null;
}

/** Only "thank you" words — NOT "ok / done / تم", which depend on context
 *  ("تم" = done, "تم ؟؟" = is it done?) and go to the AI. */
const PURE_THANKS_RE = /^(thanks?|thank you|thx|merci( beaucoup)?|شكرا|شكراً|مشكور|يعطيك العافية|بارك الله فيك|saha|sahit|choukran|chokran|shukran|mrc)[\s!.🙏❤️🤍👍😊]*$/i;
const GREETING_TAIL = /^[\s!.,،👋🙏😊🌸❤️🤍]*$/u;

/**
 * AI mode (AGENT_MODE=llm): the ONLY messages answered by a fixed template —
 * a bare greeting or a bare "thank you" when no order is in progress.
 * Everything else (questions, orders, "تم ؟؟", typos…) goes to the AI.
 */
export async function simpleReply(sender: string, text: string): Promise<string | null> {
  const t = text.toLowerCase().trim();
  if (!t) return null;
  const draft = await loadDraft(sender);
  if (draft.stage !== 'idle') return null;
  const lang = await resolveLang(sender, text);
  if (PURE_THANKS_RE.test(t)) return thanksReply(sender, t, lang);
  const greeting = GREETINGS.find((w) => t.startsWith(w) && GREETING_TAIL.test(t.slice(w.length)));
  if (greeting) return msg.welcome(lang, getStoreProfile().name, listProductsText(lang));
  return null;
}

/** Generic help text — the last resort when rules AND the LLM have no answer. */
export function genericFallbackReply(lang: Lang): string {
  return msg.genericFallback(lang, listProductsText(lang));
}
