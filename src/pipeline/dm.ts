/**
 * dm.ts — the DM pipeline: filter → store → debounce → AI agent (or rules) → reply.
 *
 *  AI MODE (AGENT_MODE=llm, default with a key): messages are only stored on
 *  arrival; when the customer pauses (REPLY_DEBOUNCE_MS, 10 s) the whole
 *  burst goes to the agent (agent.ts) in ONE call. Rules answer only bare
 *  greetings / thanks, and take over when the AI is down (degraded mode).
 *  RULES MODE (AGENT_MODE=rules): the original behaviour below.
 *
 *  - Every inbound is saved immediately (dedup by Meta mid, in memory + DB).
 *  - Voice notes are transcribed to text first; photos go to vision only
 *    when the rules have no answer.
 *  - Debounce: a burst of messages from one sender gets ONE reply.
 *  - Rules answer first (zero cost); the LLM only sees what rules cannot.
 *  - Fail-safe: no usable answer, a send failure or a closed 24h window
 *    puts the chat in the human queue — never an invented reply.
 */
import { ABANDONED_IDLE_MS, AGENT_MODE, REPLY_BURST_MS, REPLY_DEBOUNCE_MS, REPLY_MAX_WAIT_MS } from '../config.js';
import {
  addMessage, ensureConversation, getConversation, getLastInbound, getMessages, kvDeleteExpired,
  messageExistsByMid, updateMessageText, type MessageRow,
} from '../db.js';
import type { OrderDraft, PersistedBurst } from '../context-store.js';
import { agentStopped, isOwnAccount, resolveIgId } from '../core/account.js';
import { findProduct, getProducts, listProductsText, productName } from '../core/catalog.js';
import { ctx } from '../core/context.js';
import { flagHuman } from '../core/human.js';
import { aiReply, aiVisionReply, bumpLlmStats, llmEnabled, transcribeAudio, validateLlmReply } from '../agent/llm.js';
import { REFUND_WORDS, genericFallbackReply, humanHandoffReply, pendingQuestionFor, rememberLastProduct, ruleBasedReply, simpleReply } from '../agent/rules.js';
import { runAgent } from '../agent/agent.js';
import { resolveLang, savedLang } from '../agent/lang.js';
import { clipInput, floodCheck, takeLlmBudget } from '../core/limits.js';
import { msg } from '../agent/messages.js';
import { downloadAttachment, sendDirectMessage, sendSenderAction } from '../channels/instagram.js';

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
  if (isOwnAccount(sender)) return { ok: false, reason: 'sender is the business itself' };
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

/** Meta only allows free-form replies within 24h of the customer's last message. */
export function within24h(conversationId: string): boolean {
  const last = getLastInbound(conversationId);
  if (!last) return false;
  return Date.now() - new Date(last.created_at).getTime() <= 24 * 60 * 60 * 1000;
}

function flagOutside24h(sender: string, text: string): void {
  flagHuman(sender, text, 'other', 'last customer message is older than 24h — Meta window closed, needs a human');
  console.log(`[24h] Not replying to ${sender}: last inbound is older than 24h — flagged for a human.`);
}

/** Meta send failed after sendToMeta's own 3 internal attempts: the reply
 *  never went out, so the chat goes to the human queue (fail-safe — never
 *  silently lost). The 24h-window case is excluded: sendAutoReply flags
 *  that one itself, so it must not be flagged twice. */
function flagSendFailed(sender: string, reply: string): void {
  flagHuman(sender, reply, 'other', 'auto-reply could not be sent after 3 attempts (Meta send failed) — needs a human');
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
  const sent = await sendDirectMessage(sender, reply);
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
const DETECT_MS = REPLY_DEBOUNCE_MS;
const BURST_MS = REPLY_BURST_MS;
type PendingBurst = {
  sender: string; convId: string;
  texts: string[];
  ruleReply: string | null;
  needsLlm: boolean;
  image: { base64: string; mime: string } | null;
  photoMessageId: number | null;
  burstMode: boolean;
  /** ms timestamp of the burst's first message (caps the total wait). */
  firstAt: number;
  timer: ReturnType<typeof setTimeout>;
};
const pendingBursts = new Map<string, PendingBurst>();

function armBurstTimer(burst: PendingBurst): void {
  // Sliding window, but never more than REPLY_MAX_WAIT_MS after the first message.
  const base = burst.burstMode ? BURST_MS : DETECT_MS;
  const delay = Math.max(0, Math.min(base, burst.firstAt + REPLY_MAX_WAIT_MS - Date.now()));
  burst.timer = setTimeout(() => {
    pendingBursts.delete(burst.sender);
    // Delete the persisted copy BEFORE flushing: a crash after this
    // point loses the reply (the messages are stored and visible), a
    // crash before it leaves the burst for the startup recovery to
    // flush exactly once.
    void ctx().deletePendingBurst(burst.sender).catch(() => undefined);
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
    await ctx().savePendingBurst(burst.sender, {
      texts: burst.texts, ruleReply: burst.ruleReply, needsLlm: burst.needsLlm,
      image: burst.image, photoMessageId: burst.photoMessageId, burstMode: burst.burstMode,
      firstAt: new Date(burst.firstAt).toISOString(), updatedAt: new Date().toISOString(),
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
    adopted = await ctx().getPendingBurst(sender);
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
    firstAt: adopted?.firstAt ? new Date(adopted.firstAt).getTime() : Date.now(),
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
  if (AGENT_MODE === 'llm' && burst.needsLlm) {
    await flushWithAgent(burst, combined);
    return;
  }
  // RULES MODE: a burst with anything rules could not answer gets ONE
  // combined LLM call — the model sees the whole context (burst + history).
  if (burst.needsLlm) {
    // Rate limit (limits.ts): per-sender hourly + store-wide daily AI caps.
    // Over the per-sender cap → a person takes over (possible spam).
    const budget = await takeLlmBudget(burst.sender);
    if (budget !== 'ok') {
      if (budget === 'sender') flagHuman(burst.sender, combined, 'other', 'sender is over the hourly AI limit — possible spam/flood');
      console.log(`[spam] ${burst.sender}: AI ${budget} limit reached — short handoff sent.`);
      const handoff = humanHandoffReply(await savedLang(burst.sender));
      console.log(`[reply] To ${burst.sender}: ${JSON.stringify(handoff)}`);
      if ((await sendAutoReply(burst.convId, burst.sender, handoff)) === 'send-failed') {
        flagSendFailed(burst.sender, handoff);
      }
      return;
    }
    let reply: string | null = null;
    if (burst.image) {
      const vision = await aiVisionReply(burst.sender, combined, burst.image, await savedLang(burst.sender));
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
    if (!reply && combined) reply = await aiReply(burst.sender, combined, await savedLang(burst.sender));
    // The model asked for a human ([HANDOFF]): flag it for real, so the
    // agent never says "I'll tell the team" without anyone being told.
    if (reply && /\[HANDOFF\]/i.test(reply)) {
      reply = reply.replace(/\s*\[HANDOFF\]\s*/gi, ' ').trim();
      flagHuman(burst.sender, combined, 'custom', 'The AI could not handle this request and handed it to a human.');
      console.log(`[handoff] AI handed ${burst.sender} to a human.`);
      if (!reply) reply = humanHandoffReply(await savedLang(burst.sender));
    }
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
      const handoff = humanHandoffReply(await savedLang(burst.sender));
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
  const ruleReply = burst.ruleReply ?? genericFallbackReply(await savedLang(burst.sender));
  bumpLlmStats({ rules_answered: 1 });
  console.log(`[rules] answered ${burst.sender} (zero LLM cost)`);
  console.log(`[reply] To ${burst.sender}: ${JSON.stringify(ruleReply)}`);
  if ((await sendAutoReply(burst.convId, burst.sender, ruleReply)) === 'send-failed') {
    flagSendFailed(burst.sender, ruleReply);
  }
}

async function sendReply(burst: PendingBurst, reply: string): Promise<void> {
  console.log(`[reply] To ${burst.sender}: ${JSON.stringify(reply)}`);
  if ((await sendAutoReply(burst.convId, burst.sender, reply)) === 'send-failed') {
    flagSendFailed(burst.sender, reply);
  }
}

/**
 * AI MODE (AGENT_MODE=llm): one reply for the whole burst.
 *   1. a bare greeting / "thank you" → fixed template (zero cost)
 *   2. rate limits → over the limit: backup rules (store-wide cap) or a person (sender cap)
 *   3. the AI agent with tools (retries + fallback model inside)
 *   4. AI down → DEGRADED: the backup rules answer, message by message
 *   5. nothing usable → a person, never an invented reply
 */
async function flushWithAgent(burst: PendingBurst, combined: string): Promise<void> {
  const sender = burst.sender;
  await resolveLang(sender, combined);
  if (burst.texts.length === 1 && !burst.image) {
    const simple = await simpleReply(sender, burst.texts[0]);
    if (simple) {
      bumpLlmStats({ rules_answered: 1 });
      console.log(`[rules] answered ${sender} (template, zero AI cost)`);
      await sendReply(burst, simple);
      return;
    }
  }
  const budget = await takeLlmBudget(sender);
  if (budget === 'sender') {
    flagHuman(sender, combined, 'other', 'sender is over the hourly AI limit — possible spam/flood');
    console.log(`[spam] ${sender}: hourly AI limit reached — handed to a person.`);
    await sendReply(burst, humanHandoffReply(await savedLang(sender)));
    return;
  }
  let outcome: Awaited<ReturnType<typeof runAgent>> = null;
  if (budget === 'ok') {
    void sendSenderAction(sender, 'typing_on');
    outcome = await runAgent(sender, burst.texts, burst.image);
  } else {
    console.log(`[limits] Store-wide daily AI cap reached — backup rules answer ${sender}.`);
  }
  if (outcome?.kind === 'invalid_price') {
    flagHuman(sender, combined, 'custom', 'AI reply mentioned a price that is not in the catalog — not sent, a person should reply.');
    console.log(`[gap] AI reply failed the price check for ${sender} — handed to a person.`);
    await sendReply(burst, humanHandoffReply(await savedLang(sender)));
    return;
  }
  if (outcome?.kind === 'reply') {
    if (outcome.handedOff) console.log(`[handoff] AI handed ${sender} to a person.`);
    bumpLlmStats({ llm_answered: 1 });
    await sendReply(burst, outcome.reply);
    return;
  }
  // DEGRADED MODE — the AI is unavailable: the backup rules take each
  // message in order (the order draft is shared, so an order continues).
  if (budget === 'ok') console.log(`[degraded] AI unavailable for ${sender} — backup rules answer.`);
  let ruleReply: string | null = null;
  for (const text of burst.texts) {
    const r = await ruleBasedReply(sender, text).catch(() => null);
    if (r) ruleReply = r;
  }
  if (ruleReply) {
    bumpLlmStats({ rules_answered: 1 });
    await sendReply(burst, ruleReply);
    return;
  }
  flagHuman(sender, combined, 'custom', 'AI unavailable and the backup rules had no answer — a person should reply.');
  await sendReply(burst, humanHandoffReply(await savedLang(sender)));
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
  // Instagram's own auto cards: when a customer types a phone number or a
  // link, Instagram adds a separate "template" card (e.g. a WhatsApp button)
  // right after the text. It is not something the customer sent — ignore it.
  if (kind.split(',').every((k) => AUTO_CARD_KINDS.has(k.trim()))) {
    console.log(`[filter] Instagram auto card (${kind}) from ${sender} — ignored, no reply.`);
    return;
  }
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
        await ctx().markSeenMid(mid);
      } catch {
        /* best-effort mirror — messageExistsByMid is authoritative */
      }
    }
  } catch {
    /* already stored by a concurrent delivery */
  }
  const lang = await savedLang(sender);
  // A shared post / reel / product card is the customer pointing at a
  // product ("this one!") — not a problem for a human. Keep the order
  // going if one is in progress, otherwise ask which product it is.
  if (kind.split(',').some((k) => SHARED_POST_KINDS.has(k.trim()))) {
    if (AGENT_MODE === 'llm') {
      console.log(`[share] ${sender} shared a post (${kind}) — the AI answers with the chat context.`);
      await queueReply(sender, conv.id, {
        text: '(The customer shared a post or reel from Instagram. You cannot see it: ask which product they mean, or continue the order in progress.)',
        ruleReply: null, needsLlm: true,
      }).catch(() => undefined);
      return;
    }
    const next = await pendingQuestionFor(sender, lang).catch(() => null);
    const reply = next ?? msg.sharedPost(lang, listProductsText(lang));
    console.log(`[share] ${sender} shared a post (${kind}) — ${next ? 're-asked the pending order question' : 'asked which product'}.`);
    await queueReply(sender, conv.id, { ruleReply: reply, needsLlm: false }).catch(() => undefined);
    return;
  }
  flagHuman(sender, text, 'other', `Unsupported attachment (${kind}) in DM — flagged for a human instead of dropping it.`);
  console.log(`[gap] Unsupported attachment (${kind}) from ${sender} stored and flagged for a human.`);
  // Acknowledge briefly so the customer is not left hanging — the human
  // takes it from here. Goes through the normal debounce (one reply).
  try {
    await queueReply(sender, conv.id, { ruleReply: msg.unsupportedAttachment(lang), needsLlm: false });
  } catch {
    /* acknowledgement is best-effort — the message is stored + flagged */
  }
}

/** Attachment types Instagram uses when a customer shares a post, a reel
 *  or a product card into the chat. */
const SHARED_POST_KINDS = new Set(['share', 'ig_reel', 'reel', 'fallback', 'ig_post', 'post']);
/** Cards Instagram generates by itself (phone number → WhatsApp button, etc.). */
const AUTO_CARD_KINDS = new Set(['template']);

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
    persisted = await ctx().getPendingBurst(sender);
  } catch {
    /* context store unavailable — proceed with the draft check */
  }
  if (persisted) return;
  let draft: OrderDraft | null = null;
  try {
    draft = await ctx().getOrderDraft(sender);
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
  if (AGENT_MODE === 'llm') {
    await queueReply(sender, conv.id, { text, ruleReply: null, needsLlm: true });
    return;
  }
  const rule = await ruleBasedReply(sender, text);
  await queueReply(sender, conv.id, { text, ruleReply: rule, needsLlm: rule === null });
}

export async function handleDm(entry: any): Promise<void> {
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

  // --- Voice note: transcribe to text FIRST (never "understand sounds").
  let effectiveText = result.text;
  let inboundText = result.text;
  let transcriptionFailed = false;
  if (audioAtt?.payload?.url) {
    const audio = llmEnabled() ? await downloadAttachment(audioAtt.payload.url) : null;
    if (!audio) console.log('[voice] Could not download the voice note — asking the customer to type instead.');
    const transcript = audio ? await transcribeAudio(audio) : null;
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
    downloadedImage = await downloadAttachment(imageAtt.payload.url);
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
      await ctx().markSeenMid(mid);
    } catch {
      /* best-effort mirror */
    }
  }
  console.log(`[inbox] From ${sender}: ${JSON.stringify(inboundText)}`);

  const isRefund = REFUND_WORDS.some((w) => effectiveText.toLowerCase().includes(w));
  if (isRefund) {
    flagHuman(sender, effectiveText, /refund|استرجاع|ارجاع/.test(effectiveText) ? 'refund' : 'complaint', 'refund/complaint in DM — never auto-promise');
  }
  if (agentStopped()) {
    console.log('[agent] STOPPED — message recorded, no auto-reply sent.');
    return;
  }
  // Anti-spam: a sender flooding messages is muted for a while (stored, not answered).
  if (await floodCheck(sender, effectiveText)) {
    console.log(`[spam] ${sender} is muted (flood) — message recorded, no auto-reply.`);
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
    await queueReply(sender, conv.id, { ruleReply: msg.voiceTypeInstead(await savedLang(sender)), needsLlm: false });
    return;
  }

  // RULES FIRST — evaluated now, once per message; the order state
  // machine advances here, line by line, exactly once per message.
  // Greetings, price, size/stock, delivery, order flow and refunds
  // never reach the LLM. The REPLY itself is held by the debounce below:
  // at flush, an all-rules burst sends its latest rule reply, and a
  // burst with anything rules could not answer gets ONE combined LLM call
  // (vision first when the burst has a photo).
  // AI MODE: nothing is decided per message — the whole burst goes to the
  // agent when the customer pauses (debounce), so it reads the context.
  if (AGENT_MODE === 'llm') {
    await queueReply(sender, conv.id, {
      text: clipInput(effectiveText), ruleReply: null, needsLlm: true,
      image: downloadedImage, photoMessageId: downloadedImage ? storedInbound.id : null,
    });
    return;
  }
  const rule = await ruleBasedReply(sender, effectiveText);
  await queueReply(sender, conv.id, {
    text: effectiveText,
    ruleReply: rule,
    needsLlm: rule === null,
    image: downloadedImage,
    photoMessageId: downloadedImage ? storedInbound.id : null,
  });
}

/** Startup recovery for pending debounce bursts (crash between "message
 *  saved" and "reply sent"): adopt each stale burst and flush it once
 *  after a short delay, so nothing is dropped silently. Senders with a
 *  live in-memory burst are skipped — their timer owns the reply. */
export async function recoverPendingBursts(): Promise<void> {
  let pending: Array<{ sender: string; burst: PersistedBurst }>;
  try {
    pending = await ctx().listPendingBursts();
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
      burstMode: true, firstAt: Date.now(), timer: null as unknown as ReturnType<typeof setTimeout>,
    };
    pendingBursts.set(sender, adopted);
    adopted.timer = setTimeout(() => {
      pendingBursts.delete(sender);
      void ctx().deletePendingBurst(sender).catch(() => undefined);
      void flushBurst(adopted);
    }, 500);
    adopted.timer.unref?.();
  }
}

/** Abandoned-order sweep: in-progress drafts idle longer than
 *  ABANDONED_IDLE_MS get at most ONE gentle reminder, then the draft is
 *  closed on the next sweep. Never reminds in human/paused mode, when
 *  the agent is stopped, or outside Meta's 24h window. */
export async function sweepAbandonedDrafts(): Promise<void> {
  let drafts: Array<{ sender: string; draft: OrderDraft }>;
  try {
    drafts = await ctx().listOrderDrafts();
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
        await ctx().deleteOrderDraft(sender).catch(() => undefined);
        console.log(`[abandoned] Order draft for ${sender} closed (24h window closed, no reminder possible).`);
        continue;
      }
      const p = getProducts().find((x) => x.id === draft.productId);
      const lang = await savedLang(sender);
      const reminder = msg.abandonedReminder(lang, p ? productName(p, lang) : '…');
      const result = await sendAutoReply(sender, sender, reminder);
      if (result === 'sent') {
        draft.remindedAt = new Date().toISOString();
        // Save directly (NOT saveDraft — that resets updatedAt, the
        // idle clock; the draft must stay "idle" so the next sweep
        // closes it if the customer still does not answer).
        await ctx().saveOrderDraft(sender, draft).catch(() => undefined);
        console.log(`[abandoned] Gentle reminder sent to ${sender} (idle ${Math.round(idleMs / 60000)} min).`);
      } else {
        console.log(`[abandoned] Reminder to ${sender} not sent (${result}) — will retry next sweep.`);
      }
      continue;
    }
    await ctx().deleteOrderDraft(sender).catch(() => undefined);
    console.log(`[abandoned] Order draft for ${sender} closed after one reminder (idle ${Math.round(idleMs / 60000)} min).`);
  }
  try {
    kvDeleteExpired();
  } catch {
    /* tidy-up only */
  }
}