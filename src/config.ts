/**
 * config.ts — every environment variable in one place. Secrets come from
 * env only, never from code (see .env.example). Nothing here logs a value.
 */
import 'dotenv/config';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const env = process.env;

export const PORT = Number(env.PORT ?? 3000);
export const APP_SECRET = env.APP_SECRET ?? '';
export const IG_APP_SECRET = env.IG_APP_SECRET ?? '';
export const IG_APP_ID = env.IG_APP_ID ?? '';
export const VERIFY_TOKEN = env.VERIFY_TOKEN ?? '';
/** Fallback IG business id (env). The OAuth-connected account in the DB wins. */
export const IG_ID = env.IG_ID ?? '';
/** Fallback token (env). The OAuth-connected token in the DB wins. */
export const PAGE_ACCESS_TOKEN = env.PAGE_ACCESS_TOKEN ?? '';
export const META_GRAPH_BASE = (env.META_GRAPH_BASE ?? 'https://graph.instagram.com').replace(/\/$/, '');
export const META_API_VERSION = env.META_API_VERSION ?? 'v21.0';
/** Only the first-boot default for test mode — the panel switch owns sending after that. */
export const LOG_ONLY = (env.LOG_ONLY ?? 'true').toLowerCase() !== 'false';
export const SESSION_SECRET = env.SESSION_SECRET ?? '';
export const FRONTEND_URL = env.FRONTEND_URL ?? '';

// LLM provider — any OpenAI-compatible /chat/completions endpoint.
// LLM_API_KEY wins, then OPENROUTER_API_KEY, then the legacy OPENAI_API_KEY.
// If the ONLY key is OPENAI_API_KEY, the base URL defaults to api.openai.com.
const LLM_KEY_SOURCE = env.LLM_API_KEY ? 'llm' : env.OPENROUTER_API_KEY ? 'openrouter' : env.OPENAI_API_KEY ? 'openai' : 'none';
export const LLM_BASE_URL = (env.LLM_BASE_URL ?? (LLM_KEY_SOURCE === 'openai' ? 'https://api.openai.com/v1' : 'https://openrouter.ai/api/v1')).replace(/\/$/, '');
export const LLM_API_KEY = env.LLM_API_KEY ?? env.OPENROUTER_API_KEY ?? env.OPENAI_API_KEY ?? '';
export const LLM_MODEL = env.LLM_MODEL ?? env.OPENAI_MODEL ?? (LLM_KEY_SOURCE === 'openai' ? 'gpt-4o-mini' : 'qwen/qwen3.8-omni-flash');
export const LLM_TRANSCRIBE_MODEL = env.LLM_TRANSCRIBE_MODEL ?? 'qwen/qwen3.8-omni-flash';

// Buying-from-chat tuning (env-overridable).
export const VELOCITY_WINDOW_MS = Number(env.VELOCITY_WINDOW_MS ?? 10 * 60 * 1000);
export const DUPLICATE_WINDOW_MS = Number(env.DUPLICATE_WINDOW_MS ?? 60 * 60 * 1000);
export const ABANDONED_SWEEP_MS = Number(env.ABANDONED_SWEEP_MS ?? 15 * 60 * 1000);
/** How long a lone DM waits for a second message before the reply goes out
 *  (people often send "done" then "??" a second apart: one reply, not two). */
export const REPLY_DEBOUNCE_MS = Number(env.REPLY_DEBOUNCE_MS ?? 1500);
export const ABANDONED_IDLE_MS = Number(env.ABANDONED_IDLE_MS ?? 30 * 60 * 1000);
export const MAX_INVALID_NAME = 3;
export const MAX_INVALID_PHONE = 3;

const here = path.dirname(fileURLToPath(import.meta.url));
/** Repo root (works from src/ under tsx and from dist/ after build). */
export const PROJECT_ROOT = path.join(here, '..');

/** Startup diagnostics — lengths and presence only, never a value. */
export function logConfigWarnings(): void {
  if (LOG_ONLY) console.log('[config] LOG_ONLY=true — test mode starts ON; turn it off in the panel to send.');
  for (const [name, value] of [['APP_SECRET', APP_SECRET], ['IG_APP_SECRET', IG_APP_SECRET]] as const) {
    if (!value) console.warn(`[config] WARNING: ${name} is empty.`);
    else if (value.length !== 32) console.warn(`[config] WARNING: ${name} is set but length is ${value.length}, expected 32.`);
    else console.log(`[config] ${name} is set (length 32, as expected).`);
  }
  if (!APP_SECRET && !IG_APP_SECRET) {
    console.warn('[config] WARNING: no app secret is set — signature verification is disabled (demo only).');
  }
  if (!SESSION_SECRET) console.warn('[config] WARNING: SESSION_SECRET is not set — set one in production.');
  if (!env.TOKEN_ENC_KEY) console.warn('[config] WARNING: TOKEN_ENC_KEY is not set — OAuth tokens would be stored unencrypted.');
  if (!LLM_API_KEY) console.warn('[config] No LLM key — the agent answers with rules only and hands everything else to a human.');
}
