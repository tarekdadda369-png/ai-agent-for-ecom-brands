/**
 * comments.ts — COMMENT → DM. A buying comment ("price?", "بكام؟") gets ONE
 * public reply ("sent you the details in DM") and ONE private reply with the
 * product details. Complaints go to a human, never a sales reply. Each
 * comment id is answered once (DB dedup), the store's own comments are ignored.
 */
import { getComment, getStore, upsertComment } from '../db.js';
import { findProduct, formatProduct, listProductsText } from '../core/catalog.js';
import { detectLang, type Lang } from '../agent/lang.js';
import { msg } from '../agent/messages.js';
import { isOwnAccount } from '../core/account.js';
import { flagHuman } from '../core/human.js';
import { bumpLlmStats } from '../agent/llm.js';
import { sendPrivateCommentReply, sendPublicCommentReply } from '../channels/instagram.js';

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

/** A comment is answered in its own language (Arabic when unclear). */
const commentLang = (text: string): Lang => detectLang(text) ?? 'ar';

function publicCommentReply(text: string): string {
  return msg.commentPublic(commentLang(text));
}

function privateCommentReply(text: string): string {
  const lang = commentLang(text);
  const product = findProduct(text);
  const detail = product ? formatProduct(product, lang) : msg.catalog(lang, listProductsText(lang));
  return `${detail}\n\n${msg.commentPrivateFooter(lang)}`;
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
  const intent = detectCommentIntent(text);
  if (!intent) {
    upsertComment({ id, postId, username, text, intent: '', status: 'ignored', buyingIntent: false });
    console.log(`[comment] Ignored: no buying intent in "${text}"`);
    return;
  }
  // Rules answered this comment (price/size/delivery) — zero LLM cost.
  bumpLlmStats({ rules_answered: 1 });
  console.log(`[rules] answered comment ${id} (zero LLM cost)`);
  const store = getStore();
  // Send FIRST, mark ai_replied only after both sends succeed (gap
  // review G15): if Meta is down, the comment must not look replied —
  // it goes to 'failed' and a human instead (fail-safe, never lost).
  // In LOG_ONLY the sends always report success, so dry-run behaviour
  // is unchanged.
  const publicOk = await sendPublicCommentReply(id, publicCommentReply(text));
  const privateOk = await sendPrivateCommentReply(id, privateCommentReply(text));
  if (!publicOk || !privateOk) {
    upsertComment({ id, postId, username, text, intent, status: 'failed', buyingIntent: true, replies: [] });
    flagHuman(value?.from?.id ?? '', text, 'other', 'comment reply failed to send (Meta may be down) — needs a human', username);
    console.log(`[comment] ${username} (${intent}): reply FAILED to send — flagged for a human.`);
    return;
  }
  upsertComment({
    id, postId, username, text, intent, status: 'ai_replied', buyingIntent: true,
    replies: [
      { author: store.name, text: publicCommentReply(text), at: new Date().toISOString(), ai: true },
      { author: store.name, text: privateCommentReply(text), at: new Date().toISOString(), ai: true },
    ],
  });
  console.log(`[comment] ${username} (${intent}): public + ONE private reply logged.`);
}