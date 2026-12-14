/**
 * comments.ts — COMMENT → DM. A buying comment ("price?", "بكام؟") gets ONE
 * public reply ("sent you the details in DM") and ONE private reply with the
 * product details. Complaints go to a human, never a sales reply. Each
 * comment id is answered once (DB dedup), the store's own comments are ignored.
 */
import { addMessage, ensureConversation, getComment, getStore, upsertComment } from '../db.js';
import { formatProduct, listProductsText, type Product } from '../core/catalog.js';
import { getPostProduct } from '../core/posts.js';
import { ctx } from '../core/context.js';
import { syncStage } from '../agent/agent.js';
import { detectLang, type Lang } from '../agent/lang.js';
import { msg } from '../agent/messages.js';
import { isOwnAccount } from '../core/account.js';
import { flagHuman } from '../core/human.js';
import { bumpLlmStats } from '../agent/llm.js';
import { sendPrivateCommentReply, sendPublicCommentReply } from '../channels/instagram.js';

const COMMENT_INTENT_WORDS: Record<string, string[]> = {
  price: ['price', 'بكام', 'كم السعر', 'السعر', 'سعر', 'how much', 'how much is it', 'cost', 'ثمن', 'الثمن', 'شحال', 'بشحال', 'بقداش', 'قداش', 'شكد', 'كم', 'prix', 'le prix', 'بكم', 'combien', 'ça coûte', 'ca coute', 'chhal', 'ch7al', 'bchhal', 'b9adach', '9adach', 'bkam', 'kam', 'prx'],
  order: ['نطلب', 'نحب نطلب', 'بغيت', 'نحب', 'حاب', 'حابة', 'ابي', 'أبي', 'اريد', 'أريد', 'اطلب', 'commande', 'commander', 'je veux', 'order', 'bghit', 'nheb', 'n7ab', 'nab', 'dm', 'خاص', 'privé', 'prive', 'inbox', 'كيفاش', 'كيف نطلب'],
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

/** A comment is answered in its own language (Arabic when unclear). */
const commentLang = (text: string): Lang => detectLang(text) ?? 'ar';

function publicCommentReply(text: string): string {
  return msg.commentPublic(commentLang(text));
}

/** First DM: the post's product (price, details, delivery) + what we need to order. */
function privateCommentReply(text: string, product: Product | null): string {
  const lang = commentLang(text);
  const detail = product ? formatProduct(product, lang) : msg.catalog(lang, listProductsText(lang));
  return `${detail}\n\n${msg.commentPrivateFooter(lang, !!product && product.sizes.length > 0)}`;
}

/** The DM conversation starts where the comment left off: the AI sees the
 *  first DM in the history, knows the product (order draft + memory line),
 *  and never asks "which product?" again. Best effort: never blocks. */
async function linkCommentToDm(fromId: string, username: string, text: string, product: Product | null, privateText: string): Promise<void> {
  if (!fromId) return;
  try {
    ensureConversation(fromId, username || fromId);
    addMessage({ conversationId: fromId, senderId: 'store', direction: 'outbound', authorType: 'ai', text: privateText });
    if (!product) return;
    const week = 7 * 24 * 3600_000;
    await ctx().kvSet(`frompost:${fromId}`, JSON.stringify({ product: product.name_en, productId: product.id, comment: text }), week);
    await ctx().kvSet(`lastproduct:${fromId}`, product.id, week);
    const draft = (await ctx().getOrderDraft(fromId)) ?? { stage: 'idle' as const, updatedAt: new Date().toISOString() };
    if (draft.stage === 'idle') {
      draft.productId = product.id;
      syncStage(draft);
      draft.updatedAt = new Date().toISOString();
      await ctx().saveOrderDraft(fromId, draft);
    }
  } catch (err) {
    console.warn('[comment] Could not link the comment to the DM conversation:', (err as Error).message);
  }
}

type CommentFilter = { ok: true; id: string; postId: string; username: string; text: string } | { ok: false; reason: string };

function filterComment(value: any): CommentFilter {
  const id = value?.id;
  const text = value?.text;
  if (!id) return { ok: false, reason: 'comment without id' };
  if (!text || typeof text !== 'string' || text.trim().length < 2) return { ok: false, reason: 'empty/spam comment — ignored' };
  const fromId = value?.from?.id;
  const username = value?.from?.username ?? '';
  if (isOwnAccount(fromId)) return { ok: false, reason: 'comment from the business itself' };
  if (getComment(id)) {
    return { ok: false, reason: `duplicate comment ${id} — already replied once` };
  }
  return { ok: true, id, postId: value?.media?.id ?? '', username, text };
}

export async function handleComment(value: any): Promise<void> {
  const filtered = filterComment(value);
  if (!filtered.ok) {
    console.log(`[comment] Ignored: ${filtered.reason}`);
    return;
  }
  const { id, postId, username, text } = filtered;
  if (COMMENT_COMPLAINT_WORDS.some((w) => text.toLowerCase().includes(w))) {
    flagHuman(value?.from?.id ?? '', text, 'complaint', 'complaint in a public comment — needs a human', username);
    upsertComment({ id, postId, username, text, intent: '', status: 'new', buyingIntent: false });
    await sendPublicCommentReply(id, msg.commentComplaint(commentLang(text)));
    console.log(`[comment] Complaint from ${username} flagged for human, no sales reply sent.`);
    return;
  }
  // Every real comment gets "check your DM" + the post's product in DM (the
  // shop's choice: price only in private). Only emoji-only / tag-only
  // comments ("@friend", "😍😍") are left alone — no words, nothing to answer.
  const detected = detectCommentIntent(text);
  const hasWords = /[\p{L}\p{N}]{2,}/u.test(text.replace(/@[\w.]+/g, ''));
  if (!detected && !hasWords) {
    upsertComment({ id, postId, username, text, intent: '', status: 'ignored', buyingIntent: false });
    console.log(`[comment] Ignored: emoji/tag only "${text}"`);
    return;
  }
  const intent = detected ?? 'interest';
  const buying = !!detected;
  // Rules answered this comment (price/size/delivery) — zero LLM cost.
  bumpLlmStats({ rules_answered: 1 });
  console.log(`[rules] answered comment ${id} (zero LLM cost)`);
  const store = getStore();
  // Send FIRST, mark ai_replied only after both sends succeed (gap
  // review G15): if Meta is down, the comment must not look replied —
  // it goes to 'failed' and a human instead (fail-safe, never lost).
  // In LOG_ONLY the sends always report success, so dry-run behaviour
  // is unchanged.
  // Which product is this post about? (pinned → caption → only product → comment text)
  const { product } = await getPostProduct(postId, text);
  const privateText = privateCommentReply(text, product);
  // Public: never the price, only "we answered you in DM". Private: the details.
  const publicOk = await sendPublicCommentReply(id, publicCommentReply(text));
  const priv = await sendPrivateCommentReply(id, privateText);
  const privateOk = priv.ok;
  if (!publicOk || !privateOk) {
    upsertComment({ id, postId, username, text, intent, status: 'failed', buyingIntent: buying, replies: [] });
    flagHuman(value?.from?.id ?? '', text, 'other', 'comment reply failed to send (Meta may be down) — needs a human', username);
    console.log(`[comment] ${username} (${intent}): reply FAILED to send — flagged for a human.`);
    return;
  }
  upsertComment({
    id, postId, username, text, intent, status: 'ai_replied', buyingIntent: buying,
    replies: [
      { author: store.name, text: publicCommentReply(text), at: new Date().toISOString(), ai: true },
      { author: store.name, text: privateText, at: new Date().toISOString(), ai: true },
    ],
  });
  // The DM thread id = the id Meta gave back for the private reply (falls back to the comment's from.id).
  if (privateOk) await linkCommentToDm(priv.recipientId ?? value?.from?.id ?? '', username, text, product, privateText);
  console.log(`[comment] ${username} (${intent}): public + ONE private reply logged.`);
}