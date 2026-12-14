/**
 * llm.ts — the language model, used ONLY when the rules have no answer.
 * Any OpenAI-compatible /chat/completions endpoint (OpenRouter by default).
 * Guardrails: store-only scope, never invent a price (checked in code by
 * validateLlmReply), never promise a refund. Temperature 0.3, max 300 tokens.
 * Keys are never logged — only the model name and token usage.
 */
import { LLM_API_KEY, LLM_BASE_URL, LLM_FALLBACK_MODEL, LLM_MODEL, LLM_REASONING, LLM_TRANSCRIBE_MODEL } from '../config.js';
import { getLatestOrderBySender, getMessages, getSetting, setSetting } from '../db.js';
import type { Lang } from './lang.js';
import { getProducts } from '../core/catalog.js';
import { getStoreProfile, numbersInStoreTexts } from '../core/store-profile.js';

export type LlmStats = { rules_answered: number; llm_answered: number; llm_calls: number; llm_input_tokens: number; llm_output_tokens: number };
const EMPTY: LlmStats = { rules_answered: 0, llm_answered: 0, llm_calls: 0, llm_input_tokens: 0, llm_output_tokens: 0 };

export function llmEnabled(): boolean {
  return !!LLM_API_KEY;
}

export function getLlmStats(): LlmStats {
  try {
    const raw = getSetting('llm_stats', '');
    if (raw) return { ...EMPTY, ...(JSON.parse(raw) as Partial<LlmStats>) };
  } catch {
    /* corrupted — start fresh */
  }
  return { ...EMPTY };
}

export function bumpLlmStats(partial: Partial<LlmStats>): void {
  const s = getLlmStats();
  for (const [k, v] of Object.entries(partial) as [keyof LlmStats, number][]) s[k] = (s[k] ?? 0) + (v ?? 0);
  try {
    setSetting('llm_stats', JSON.stringify(s));
  } catch (err) {
    console.warn('[llm] could not persist llm_stats:', err);
  }
}

const LANG_NAME: Record<Lang, string> = { ar: 'Arabic (in the customer’s own dialect)', fr: 'French', en: 'English' };

/** What the agent knows about THIS customer's order, for the model. */
function customerContext(conversationId: string): string {
  try {
    const order = getLatestOrderBySender(conversationId);
    if (!order) return 'This customer has no order yet.';
    const ageH = Math.round((Date.now() - new Date(order.created_at).getTime()) / 3600000);
    return `This customer's latest order: ${order.product_name ?? ''}${order.size ? ` size ${order.size}` : ''}, status "${order.status}", placed ${ageH}h ago. Do not ask them to order it again.`;
  } catch {
    return '';
  }
}

export function buildSystemPrompt(lang: Lang = 'ar', conversationId?: string): string {
  const p = getStoreProfile();
  const facts = [
    p.delivery && `Delivery: ${p.delivery}`,
    `Payment methods: ${p.payment.join(', ')}`,
    p.returns && `Returns: ${p.returns}`,
    p.hours && `Hours: ${p.hours}`,
    p.about && `About the store: ${p.about}`,
  ].filter(Boolean);
  return [
    `You are the sales assistant of "${p.name}", an online store in ${p.country.name_en} that sells on Instagram.`,
    `Reply ONLY in ${LANG_NAME[lang]} — one language, never a translation underneath. Be short, warm and direct: one or two short sentences.`,
    'STRICT SCOPE — answer ONLY about this store: its products, prices, sizes, stock, delivery, payment and orders. For anything else (news, homework, politics, other stores, general knowledge) politely refuse and steer back to the products.',
    'NEVER invent a price, size, stock level, delivery fee or discount. Only use these facts:',
    'Products:',
    getProducts().map((x) => `- ${x.name_en}${x.name_ar && x.name_ar !== x.name_en ? ` (${x.name_ar})` : ''}: ${x.price} ${x.currency}${x.sizes.length ? `, sizes ${x.sizes.join('/')}, in stock ${JSON.stringify(x.stock)}` : ''}${x.fabric_en ? `, ${x.fabric_en}` : ''}`).join('\n') || '- (no products listed yet)',
    ...facts,
    conversationId ? customerContext(conversationId) : '',
    'You CANNOT change, cancel or refund orders yourself. If the customer asks for something you cannot do (cancel, refund, a complaint, a custom request), say a person from the store will reply, and END your reply with the tag [HANDOFF]. Only use [HANDOFF] in that case.',
    'NEVER promise a refund, return or discount.',
    'If the customer wants to order and has no order in progress, tell them to write "I want to order" (Arabic: "أريد الطلب", French: "je veux commander").',
  ].filter(Boolean).join('\n');
}

/** Last 6 messages of the conversation (inbound=user, outbound=assistant). */
export function conversationHistory(conversationId: string, currentText?: string): { role: 'user' | 'assistant'; content: string }[] {
  try {
    const history = getMessages(conversationId).slice(-6)
      .map((r) => ({ role: (r.direction === 'inbound' ? 'user' : 'assistant') as 'user' | 'assistant', content: (r.text ?? '').trim() }))
      .filter((m) => m.content.length > 0);
    if (currentText && history.length > 0) {
      const last = history[history.length - 1];
      if (last.role === 'user' && last.content === currentText.trim()) history.pop();
    }
    return history;
  } catch {
    return [];
  }
}

async function callLlm(opts: { model: string; messages: unknown[] }): Promise<string | null> {
  if (!LLM_API_KEY) return null;
  try {
    const res = await fetch(`${LLM_BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${LLM_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: opts.model, messages: opts.messages, temperature: 0.3, max_tokens: 300 }),
      signal: AbortSignal.timeout(30000),
    });
    if (!res.ok) {
      if (res.status === 429) console.warn(`[llm] ${opts.model} 429 rate-limited — falling back to rules (no retry).`);
      else console.warn(`[llm] ${opts.model} failed (${res.status}) — falling back to rules.`);
      return null;
    }
    const data = (await res.json()) as {
      choices?: { message?: { content?: string } }[];
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    const usage = data.usage ?? {};
    bumpLlmStats({ llm_calls: 1, llm_input_tokens: usage.prompt_tokens ?? 0, llm_output_tokens: usage.completion_tokens ?? 0 });
    console.log(`[llm] model=${opts.model} in=${usage.prompt_tokens ?? '?'} out=${usage.completion_tokens ?? '?'}`);
    return data.choices?.[0]?.message?.content?.trim() || null;
  } catch (err) {
    console.warn(`[llm] ${opts.model} error — falling back to rules:`, (err as Error)?.message ?? err);
    return null;
  }
}

// ---------------------------------------------------------------------------
// Tool-calling client for the agent (agent.ts) — with resilience:
//   retry the main model (backoff 1s, 3s) on 429 / 5xx / timeout / network,
//   then try LLM_FALLBACK_MODEL (another company) once, then give up (null)
//   so the caller can use the backup rules. 4xx other than 429 never retries
//   (a bad request stays bad).
// ---------------------------------------------------------------------------
export type ToolCall = { id: string; type: 'function'; function: { name: string; arguments: string } };
export type ChatMessage =
  | { role: 'system' | 'user'; content: string | unknown[] }
  | { role: 'assistant'; content: string | null; tool_calls?: ToolCall[] }
  | { role: 'tool'; tool_call_id: string; content: string };
export type ToolSpec = { type: 'function'; function: { name: string; description: string; parameters: Record<string, unknown> } };

const RETRY_DELAYS_MS = [1000, 3000];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export type Usage = { in: number; out: number };
async function chatOnce(model: string, messages: ChatMessage[], tools?: ToolSpec[]): Promise<{ ok: true; message: { content?: string | null; tool_calls?: ToolCall[] }; usage: Usage } | { ok: false; retryable: boolean }> {
  try {
    const body: Record<string, unknown> = { model, messages, temperature: 0.3, max_tokens: 400 };
    if (tools?.length) body.tools = tools;
    if (LLM_REASONING) body.reasoning = { effort: LLM_REASONING };
    const started = Date.now();
    const res = await fetch(`${LLM_BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${LLM_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30000),
    });
    if (!res.ok) {
      console.warn(`[llm] ${model} failed (${res.status}).`);
      return { ok: false, retryable: res.status === 429 || res.status >= 500 };
    }
    const data = (await res.json()) as {
      choices?: { message?: { content?: string | null; tool_calls?: ToolCall[] } }[];
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    const usage = data.usage ?? {};
    bumpLlmStats({ llm_calls: 1, llm_input_tokens: usage.prompt_tokens ?? 0, llm_output_tokens: usage.completion_tokens ?? 0 });
    console.log(`[llm] model=${model} in=${usage.prompt_tokens ?? '?'} out=${usage.completion_tokens ?? '?'} ms=${Date.now() - started}`);
    const message = data.choices?.[0]?.message;
    if (!message) return { ok: false, retryable: true };
    return { ok: true, message, usage: { in: usage.prompt_tokens ?? 0, out: usage.completion_tokens ?? 0 } };
  } catch (err) {
    console.warn(`[llm] ${model} error:`, (err as Error)?.message ?? err);
    return { ok: false, retryable: true };
  }
}

/** One assistant turn (text and/or tool calls), or null when every model failed. */
export async function chatWithTools(
  messages: ChatMessage[], tools?: ToolSpec[], opts: { model?: string; noFallback?: boolean } = {},
): Promise<{ content?: string | null; tool_calls?: ToolCall[]; model: string; usage: Usage } | null> {
  if (!LLM_API_KEY) return null;
  const main = opts.model ?? LLM_MODEL;
  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
    const r = await chatOnce(main, messages, tools);
    if (r.ok) return { ...r.message, model: main, usage: r.usage };
    if (!r.retryable || attempt === RETRY_DELAYS_MS.length) break;
    await sleep(RETRY_DELAYS_MS[attempt]);
  }
  if (!opts.noFallback && LLM_FALLBACK_MODEL && LLM_FALLBACK_MODEL !== main) {
    console.warn(`[llm] main model failed — trying the fallback model ${LLM_FALLBACK_MODEL}.`);
    const r = await chatOnce(LLM_FALLBACK_MODEL, messages, tools);
    if (r.ok) return { ...r.message, model: LLM_FALLBACK_MODEL, usage: r.usage };
  }
  return null;
}

/**
 * Price guard: every number in the reply that looks like a price must be a
 * catalog price, a number from the store's own texts (delivery fees), a
 * price + fee total, or a number the model was GIVEN (knownText: the prompt,
 * the customer's messages — so repeating a phone number is fine).
 * "6 500" / "6,500" / "6.500" are read as 6500. Fails → a human, not the customer.
 */
export function validateLlmReply(reply: string, knownText = ''): boolean {
  const join = (t: string) => t.replace(/(\d{1,3})[ ,.\u202f\u00a0](\d{3})(?!\d)/g, '$1$2');
  const prices = getProducts().map((p) => p.price);
  const fees = numbersInStoreTexts();
  const allowed = new Set<number>([...prices, ...fees, ...prices.flatMap((p) => fees.map((f) => p + f))]);
  for (const m of join(knownText).matchAll(/\d+/g)) allowed.add(Number(m[0]));
  const currencyWords = 'SAR|AED|KWD|QAR|BHD|OMR|EGP|JOD|IQD|MAD|DZD|DA|TND|LYD|USD|ريال|درهم|دينار|دج|جنيه|ر\\.س|riyal|dirham|dinar|pound';
  const text = join(reply);
  const nums = [
    ...[...text.matchAll(/(?<![\d+])(\d{3,6})(?!\d)/g)].map((m) => Number(m[1])),
    ...[...text.matchAll(new RegExp(`(?<!\\d)(\\d{1,2})\\s*(${currencyWords})(?![A-Za-z])`, 'gi'))].map((m) => Number(m[1])),
  ];
  return nums.every((n) => allowed.has(n));
}

export async function aiReply(conversationId: string, text: string, lang: Lang = 'ar'): Promise<string | null> {
  return callLlm({
    model: LLM_MODEL,
    messages: [{ role: 'system', content: buildSystemPrompt(lang, conversationId) }, ...conversationHistory(conversationId, text), { role: 'user', content: text }],
  });
}

/** Photo: which catalog product is this? Returns the reply + a short description for the panel. */
export async function aiVisionReply(
  conversationId: string,
  caption: string,
  image: { base64: string; mime: string },
  lang: Lang = 'ar',
): Promise<{ reply: string; description: string } | null> {
  const question = 'which product in our catalog is this? Give its price, sizes and delivery, short and friendly.';
  const content = await callLlm({
    model: LLM_MODEL,
    messages: [
      { role: 'system', content: buildSystemPrompt(lang, conversationId) },
      ...conversationHistory(conversationId, caption),
      {
        role: 'user',
        content: [
          { type: 'image_url', image_url: { url: `data:${image.mime};base64,${image.base64}` } },
          { type: 'text', text: caption.trim() ? `${caption.trim()}\n${question}` : question },
        ],
      },
    ],
  });
  if (!content) return null;
  const description = content.split('\n').map((l) => l.trim()).find((l) => l.length > 0)?.slice(0, 120) ?? '';
  return { reply: content, description };
}

/** Voice note → text (then the normal rules → LLM pipeline). Null on failure. */
export async function transcribeAudio(audio: { base64: string }): Promise<string | null> {
  const content = await callLlm({
    model: LLM_TRANSCRIBE_MODEL,
    messages: [
      { role: 'system', content: 'Transcribe this voice message exactly, word for word, in the language the customer speaks. Return ONLY the transcription, no explanation, no extra words.' },
      { role: 'user', content: [{ type: 'input_audio', input_audio: { data: audio.base64, format: 'mp3' } }] },
    ],
  });
  if (!content) console.log('[voice] Transcription came back empty — asking the customer to type instead.');
  return content;
}
