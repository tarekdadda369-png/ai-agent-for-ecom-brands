/**
 * limits.ts — rate limiting and anti-spam for the DM agent.
 *
 * Counters live in the context store (SQLite or Redis) with a TTL, so a
 * server restart does NOT reset them (an in-memory Map would).
 *
 *  - Flood guard: more than FLOOD_MAX_PER_MIN messages in one minute from
 *    one sender → that sender is muted for FLOOD_MUTE_MS (messages are still
 *    saved, no auto-reply) and the chat goes to the human list once.
 *  - Per-sender AI cap: LLM_PER_SENDER_HOURLY AI replies per hour.
 *  - Global AI cap: LLM_DAILY_CAP AI calls per day for the whole store
 *    (a cost ceiling: past it, the backup rules answer).
 *  - Input cap: each message is cut to MAX_INPUT_CHARS before the AI sees it
 *    (cost + prompt-injection surface).
 */
import { FLOOD_MAX_PER_MIN, FLOOD_MUTE_MS, LLM_DAILY_CAP, LLM_PER_SENDER_HOURLY, MAX_INPUT_CHARS } from '../config.js';
import { ctx } from './context.js';
import { flagHuman } from './human.js';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

async function bump(key: string, ttlMs: number): Promise<number> {
  const store = ctx();
  const n = Number((await store.kvGet(key)) ?? 0) + 1;
  await store.kvSet(key, String(n), ttlMs);
  return n;
}

/** Call once per inbound message. True = this sender is (now) muted. */
export async function floodCheck(sender: string, text: string): Promise<boolean> {
  try {
    if (await ctx().kvGet(`mute:${sender}`)) return true;
    const minute = Math.floor(Date.now() / 60000);
    const n = await bump(`rl:in:${sender}:${minute}`, 2 * 60000);
    if (n > FLOOD_MAX_PER_MIN) {
      await ctx().kvSet(`mute:${sender}`, '1', FLOOD_MUTE_MS);
      flagHuman(sender, text, 'other', `Flood: ${n} messages in one minute — auto-replies paused for ${Math.round(FLOOD_MUTE_MS / 60000)} min (possible spam).`);
      console.log(`[spam] ${sender}: ${n} messages in a minute — muted for ${Math.round(FLOOD_MUTE_MS / 60000)} min, flagged for a human.`);
      return true;
    }
  } catch {
    /* limits fail OPEN: a broken counter must never block a real customer */
  }
  return false;
}

export type LlmBudget = 'ok' | 'sender' | 'global';

/** Reserve one AI call. 'sender' / 'global' = over the limit, do not call. */
export async function takeLlmBudget(sender: string): Promise<LlmBudget> {
  try {
    const hour = Math.floor(Date.now() / HOUR);
    const day = new Date().toISOString().slice(0, 10);
    const store = ctx();
    const senderUsed = Number((await store.kvGet(`rl:llm:${sender}:${hour}`)) ?? 0);
    if (senderUsed >= LLM_PER_SENDER_HOURLY) return 'sender';
    const dayUsed = Number((await store.kvGet(`rl:llm:day:${day}`)) ?? 0);
    if (dayUsed >= LLM_DAILY_CAP) return 'global';
    await bump(`rl:llm:${sender}:${hour}`, HOUR);
    await bump(`rl:llm:day:${day}`, DAY);
  } catch {
    /* fail open */
  }
  return 'ok';
}

export function clipInput(text: string): string {
  return text.length > MAX_INPUT_CHARS ? `${text.slice(0, MAX_INPUT_CHARS)}…` : text;
}
