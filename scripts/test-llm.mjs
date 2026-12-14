#!/usr/bin/env node
/**
 * Test the LLM upgrade of the Instagram Comment → DM → Buy system.
 *
 * Spawns the real server (tsx, LOG_ONLY=true, temp DB + temp store file)
 * plus a LOCAL STUB LLM server that stands in for OpenRouter
 * (POST /chat/completions, OpenAI-compatible JSON). The stub records
 * every request body so we can assert model / temperature / max_tokens,
 * and returns canned responses based on the request:
 *   - image_url part   -> a vision description of the abaya
 *   - input_audio part -> the canned transcript "بكام العباية؟"
 *   - user text with "election" -> a polite refusal (unrelated question)
 *   - anything else    -> a generic short reply
 * It also serves GET /fake-image.jpg and GET /fake-audio.mp3 so the
 * server can "download" DM attachments from the stub.
 *
 * What is asserted (contract):
 *   a. temperature 0.3 + max_tokens 300 on every LLM call; chat calls
 *      use LLM_MODEL (qwen/qwen3.8-omni-flash), the transcription call
 *      uses LLM_TRANSCRIBE_MODEL (qwen/qwen3.8-omni-flash).
 *   b. Image DM accepted, vision call made (image_url part), reply logged.
 *   c. Voice DM transcribed (input_audio part), answered via rules
 *      (620 SAR price in the reply) with exactly 1 LLM call for that DM.
 *   d. 5 rapid DMs from one sender -> exactly 1 "[reply]" log line,
 *      but all 5 messages stored. Debounce (clarified by Tarek:
 *      "bouncing" = DEBOUNCING): a mixed burst ("hi" / "How are you" /
 *      "I'm curious") is saved immediately, answered ONCE from the
 *      COMBINED burst text — the LLM stub must receive a message
 *      containing all three texts; a burst mid-order feeds its lines
 *      through the order state machine in order with a single final
 *      reply; "??" after a question re-answers that question from
 *      history (rules); the LLM receives the burst + last-6 history,
 *      not just the last message. Debounce is two-stage: a lone message
 *      is answered after a short (~500ms) detection hold, a detected
 *      burst waits ~2.5s after its last message.
 *   e. Same mid delivered twice -> 1 stored message + 1 reply.
 *   f. Greeting DM + price comment -> ZERO stub calls (rules answer).
 *   g. Unrelated question DM -> polite refusal, exactly 1 stub call.
 *   h. GET /api/stats `llm` counters move (rules_answered / llm_answered
 *      / llm_calls / input+output tokens).
 *   Fail-safe: when the system does not know what to do — an LLM call
 *   fails, the LLM returns a garbled (empty) reply, or the message type
 *   is unexpected — the chat goes to the human queue and nothing is lost
 *   silently. Never invent a reply to cover a gap: no generic fallback
 *   is sent; the conversation is flagged for a human (recordHuman /
 *   insertHuman, as the refund path does) and either a short handoff
 *   message is sent or nothing, and it is logged.
 *
 *   Webhook inbox (ack-then-crash hole): the raw event is saved before
 *   the 200 is returned, so a crash between ack and processing loses
 *   nothing — a restarted server recovers the pending event exactly
 *   once; a Meta send that fails after 3 retries flags the human queue.
 *
 * Pass = every check prints PASS. Run: npm run test:llm
 * LOG_ONLY stays true throughout — no real Instagram DM is ever sent,
 * and OPENAI_API_KEY is empty so the OpenAI path cannot be used.
 * (One dedicated server instance in the send-fail section runs
 * LOG_ONLY=false with Meta pointed at the local stub only — still
 * never real Meta.)
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const SECRET = 'test-secret';
const IG_SECRET = 'ig-test-secret';
const VERIFY_TOKEN = 'test-token';
const PASSWORD = 'llm-test-pass';
const PORT = 3100 + Math.floor(Math.random() * 800);
const BASE = `http://localhost:${PORT}`;
const root = path.dirname(fileURLToPath(import.meta.url)) + '/..';
const STORE_FILE = `/tmp/ig-llm-store-${process.pid}.json`;
const DB_FILE = `/tmp/ig-llm-db-${process.pid}.db`;
for (const f of [STORE_FILE, DB_FILE]) { try { fs.unlinkSync(f); } catch { /* fresh */ } }

const LLM_MODEL = 'qwen/qwen3.8-omni-flash';
const LLM_TRANSCRIBE_MODEL = 'qwen/qwen3.8-omni-flash';

// ---------------------------------------------------------------------------
// Stub LLM server (stands in for OpenRouter) + fake attachment hosting.
// ---------------------------------------------------------------------------
const llmCalls = []; // { path, body }
const metaSendCalls = []; // { recipient, path } — fake Meta Graph send attempts
let imageDownloads = 0;
let audioDownloads = 0;
let videoDownloads = 0;

function collectParts(messages) {
  const parts = [];
  for (const m of messages ?? []) {
    const c = m?.content;
    if (typeof c === 'string') parts.push({ type: 'text', text: c });
    else if (Array.isArray(c)) parts.push(...c);
  }
  return parts;
}
function userText(messages) {
  return collectParts(messages)
    .filter((p) => p.type === 'text')
    .map((p) => p.text ?? '')
    .join('\n');
}

const stub = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://stub');
  if (req.method === 'GET' && url.pathname === '/fake-image.jpg') {
    imageDownloads++;
    // Minimal valid JPEG bytes (SOI + JFIF header + EOI).
    const jpeg = Buffer.from([
      0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
      0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xff, 0xd9,
    ]);
    res.setHeader('Content-Type', 'image/jpeg');
    res.end(jpeg);
    return;
  }
  if (req.method === 'GET' && url.pathname === '/fake-audio.mp3') {
    audioDownloads++;
    res.setHeader('Content-Type', 'audio/mpeg');
    res.end(Buffer.from('ID3\x03\x00\x00\x00\x00\x00\x00fake-audio-bytes', 'latin1'));
    return;
  }
  if (req.method === 'GET' && url.pathname === '/fake-video.mp4') {
    videoDownloads++;
    res.setHeader('Content-Type', 'video/mp4');
    res.end(Buffer.from('fake-video-bytes', 'latin1'));
    return;
  }
  if (req.method === 'POST' && (url.pathname === '/chat/completions' || url.pathname === '/v1/chat/completions')) {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      let body = {};
      try { body = JSON.parse(raw); } catch { /* keep {} */ }
      llmCalls.push({ path: url.pathname, body });
      const utext = userText(body.messages);
      // Fail-safe triggers (the attempt is recorded before failing).
      if (/TRIGGER-LLM-FAIL/.test(utext)) {
        res.statusCode = 500;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: { message: 'stub forced failure', type: 'server_error', code: 500 } }));
        return;
      }
      const parts = collectParts(body.messages);
      let content;
      if (/TRIGGER-GARBLED/.test(utext)) {
        content = ''; // garbled LLM reply: empty content
      } else if (parts.some((p) => p.type === 'image_url')) {
        content = 'Classic Black Abaya, black, long';
      } else if (parts.some((p) => p.type === 'input_audio')) {
        content = 'بكام العباية؟';
      } else if (/election/i.test(userText(body.messages))) {
        content = "I'm here to help with our products — I can only help with prices, sizes, delivery and orders. Which product would you like?";
      } else {
        content = 'Thanks for your message! Our Classic Black Abaya is 620 SAR — ask me about sizes or delivery.';
      }
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({
        id: 'chatcmpl-stub',
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model: body.model ?? LLM_MODEL,
        choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 40, completion_tokens: 12, total_tokens: 52 },
      }));
    });
    return;
  }
  // Fake Meta Graph send endpoint (for the LOG_ONLY=false send-fail
  // server only — the main server never calls it). Records every send
  // attempt; returns 500 for the send-fail sender so the retry + human
  // flag path is exercised, 200 for anyone else. The 500 body must NOT
  // mention the 24-hour window (that error is never retried).
  if (req.method === 'POST' && /^\/v21\.0\/[^/]+\/messages$/.test(url.pathname)) {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      let body = {};
      try { body = JSON.parse(raw); } catch { /* keep {} */ }
      const recipient = body?.recipient?.id ?? '';
      metaSendCalls.push({ recipient, path: url.pathname });
      if (recipient === 'cust-sendfail-1') {
        res.statusCode = 500;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: { message: 'An unexpected error has occurred. Please retry your request.', type: 'OAuthException', code: 1 } }));
        return;
      }
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ message_id: `mid-sent-${metaSendCalls.length}` }));
    });
    return;
  }
  res.statusCode = 404;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify({ error: `stub has no route ${req.method} ${url.pathname}` }));
});
await new Promise((r) => stub.listen(0, '127.0.0.1', r));
const STUB_BASE = `http://127.0.0.1:${stub.address().port}`;

// ---------------------------------------------------------------------------
// Harness (same pattern as scripts/test-webhooks.mjs).
// ---------------------------------------------------------------------------
function sign(body, secret = SECRET) {
  return 'sha256=' + crypto.createHmac('sha256', secret).update(body).digest('hex');
}
async function postWebhook(payload, secret = SECRET) {
  const body = JSON.stringify(payload);
  const res = await fetch(`${BASE}/webhook`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': sign(body, secret) },
    body,
  });
  return { status: res.status, text: await res.text() };
}
const msg = (mid, sender, text, extra = {}) => ({
  object: 'instagram',
  entry: [{ id: '12345', time: Date.now(), messaging: [{ sender: { id: sender }, recipient: { id: '999' }, timestamp: Date.now(), message: { mid, text, ...extra } }] }],
});
const msgAttachments = (mid, sender, attachments) => ({
  object: 'instagram',
  entry: [{ id: '12345', time: Date.now(), messaging: [{ sender: { id: sender }, recipient: { id: '999' }, timestamp: Date.now(), message: { mid, attachments } }] }],
});
const comment = (id, username, text) => ({
  object: 'instagram',
  entry: [{ id: '999', time: Date.now(), changes: [{ field: 'comments', value: { id, text, media: { id: 'media-llm-1' }, from: { id: `user-${username}`, username } } }] }],
});

let cookie = '';
const api = async (p, opts = {}) => {
  const res = await fetch(`${BASE}${p}`, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}), ...(opts.headers ?? {}) },
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-json */ }
  return { status: res.status, json, text, setCookie: res.headers.get('set-cookie') };
};

const ENC_KEY = crypto.randomBytes(32).toString('hex');
// Shared server env: the main server, the crash-recovery server (same
// DB/port) and the send-fail server (own port/DB, LOG_ONLY=false) all
// start from this. `extra` overrides individual vars per instance.
const serverEnv = (extra = {}) => ({
  ...process.env, PORT: String(PORT), APP_SECRET: SECRET, IG_APP_SECRET: IG_SECRET,
  VERIFY_TOKEN, LOG_ONLY: 'true', REPLY_DEBOUNCE_MS: '500', AGENT_MODE: 'rules', FLOOD_MAX_PER_MIN: '1000',
  // Prove the OpenRouter path is used, not OpenAI: no OpenAI key at all.
  OPENAI_API_KEY: '', OPENROUTER_API_KEY: '',
  LLM_BASE_URL: STUB_BASE, LLM_API_KEY: 'test-key',
  LLM_MODEL, LLM_TRANSCRIBE_MODEL,
  IG_ID: '999', STORE_DATA_FILE: STORE_FILE, DB_PATH: DB_FILE,
  SEED_PASSWORD: PASSWORD, SESSION_SECRET: 'test-session-secret', TOKEN_ENC_KEY: ENC_KEY,
  ...extra,
});
const server = spawn('npx', ['tsx', 'src/index.ts'], {
  cwd: root,
  detached: true,
  env: serverEnv(),
  stdio: ['ignore', 'pipe', 'pipe'],
});
let logs = '';
let logs2 = ''; // crash-recovery server (second instance, same DB)
let server2 = null;
let server3 = null; // dedicated LOG_ONLY=false send-fail server
server.stdout.on('data', (d) => { logs += d.toString(); process.stdout.write(d); });
server.stderr.on('data', (d) => { logs += d.toString(); process.stderr.write(d); });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = false;
let checks = 0;
const check = (name, ok) => { checks++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`); if (!ok) failed = true; };
// Count occurrences of `needle` in logs added after `mark` (logs.length snapshot).
const countFrom = (mark, needle) => logs.slice(mark).split(needle).length - 1;
const replyLinesFrom = (mark, sender) =>
  logs.slice(mark).split('\n').filter((l) => l.includes(`[reply] To ${sender}:`))
    .map((l) => {
      // Return the parsed reply TEXT only — the log-line prefix contains
      // the sender id itself (e.g. cust-election-1), which would false-positive
      // a "does the reply mention election?" check.
      const prefix = `[reply] To ${sender}: `;
      const raw = l.slice(l.indexOf(prefix) + prefix.length);
      try { return JSON.parse(raw); } catch { return raw; }
    });
const hasImagePart = (call) => collectParts(call.body?.messages).some((p) => p.type === 'image_url');
const hasAudioPart = (call) => collectParts(call.body?.messages).some((p) => p.type === 'input_audio');

try {
  for (let i = 0; i < 30; i++) { if (logs.includes('listening')) break; await sleep(500); }
  check('0. server listening', logs.includes('listening'));

  // --- Login + baseline stats.
  let r = await api('/api/auth/login', { method: 'POST', body: JSON.stringify({ password: PASSWORD }) });
  check('1. login works + sets session cookie', r.status === 200 && !!r.setCookie?.includes('session='));
  if (r.setCookie) cookie = r.setCookie.split(';')[0];
  r = await api('/api/stats');
  const llm0 = r.json?.llm ?? null;
  check('2. GET /api/stats has top-level llm object with 5 numeric counters',
    r.status === 200 && llm0 !== null &&
    ['rules_answered', 'llm_answered', 'llm_calls', 'llm_input_tokens', 'llm_output_tokens']
      .every((k) => typeof llm0[k] === 'number'));
  const base = { ...(llm0 ?? { rules_answered: 0, llm_answered: 0, llm_calls: 0, llm_input_tokens: 0, llm_output_tokens: 0 }) };

  // --- (f) Greeting DM -> rules, ZERO stub calls.
  let mark = logs.length;
  const callsBeforeGreet = llmCalls.length;
  let w = await postWebhook(msg('mid-llm-greet-1', 'cust-greet-1', 'السلام عليكم'));
  check('3. greeting DM -> 200 EVENT_RECEIVED', w.status === 200 && w.text === 'EVENT_RECEIVED');
  await sleep(3500); // replies are debounced ~2.5s: wait past the window
  check('4. greeting DM: ZERO calls to the LLM stub (rules answer greetings)',
    llmCalls.length === callsBeforeGreet);
  check('5. greeting DM: reply logged',
    replyLinesFrom(mark, 'cust-greet-1').length === 1);
  r = await api('/api/stats');
  check('6. greeting DM: rules_answered increased by 1',
    (r.json?.llm?.rules_answered ?? -1) === base.rules_answered + 1);
  const rulesAfterGreet = r.json?.llm?.rules_answered ?? base.rules_answered;

  // --- (f) Price comment -> rules, ZERO stub calls.
  mark = logs.length;
  const callsBeforeComment = llmCalls.length;
  w = await postWebhook(comment('c-llm-1', 'llmbuyer', 'بكام؟'));
  check('7. price comment -> 200 EVENT_RECEIVED', w.status === 200 && w.text === 'EVENT_RECEIVED');
  await sleep(900);
  check('8. price comment: public + private reply logged',
    logs.slice(mark).includes('Would post public reply to comment c-llm-1') &&
    logs.slice(mark).includes('Would send private reply to comment c-llm-1'));
  check('9. price comment: ZERO calls to the LLM stub (rules answer price)',
    llmCalls.length === callsBeforeComment);
  r = await api('/api/stats');
  check('10. price comment: rules_answered increased again',
    (r.json?.llm?.rules_answered ?? -1) === rulesAfterGreet + 1);

  // --- (g) Unrelated question DM -> LLM refusal, exactly 1 stub call.
  mark = logs.length;
  const callsBeforeElection = llmCalls.length;
  const llmBeforeElection = (await api('/api/stats')).json?.llm ?? {};
  w = await postWebhook(msg('mid-llm-election-1', 'cust-election-1', 'who will win the election?'));
  check('11. unrelated-question DM -> 200 EVENT_RECEIVED', w.status === 200 && w.text === 'EVENT_RECEIVED');
  await sleep(3500); // LLM-path replies wait out the ~2.5s coalescing window first
  check('12. unrelated question: exactly 1 stub call',
    llmCalls.length === callsBeforeElection + 1);
  const electionReplies = replyLinesFrom(mark, 'cust-election-1');
  check('13. unrelated question: exactly 1 reply logged',
    electionReplies.length === 1);
  const electionReply = electionReplies.join('\n');
  check('14. unrelated question: reply is a polite refusal steering back to products',
    /only help with/i.test(electionReply) && /products/i.test(electionReply));
  check('15. unrelated question: reply does NOT answer the election question',
    !/election/i.test(electionReply));
  r = await api('/api/stats');
  const llmAfterElection = r.json?.llm ?? {};
  check('16. unrelated question: llm_answered +1, llm_calls +1, tokens logged from stub usage',
    (llmAfterElection.llm_answered ?? -1) === (llmBeforeElection.llm_answered ?? 0) + 1 &&
    (llmAfterElection.llm_calls ?? -1) === (llmBeforeElection.llm_calls ?? 0) + 1 &&
    (llmAfterElection.llm_input_tokens ?? -1) === (llmBeforeElection.llm_input_tokens ?? 0) + 40 &&
    (llmAfterElection.llm_output_tokens ?? -1) === (llmBeforeElection.llm_output_tokens ?? 0) + 12);

  // --- (b) Photo DM -> vision call, reply logged, stored as "[photo]...".
  mark = logs.length;
  const callsBeforePhoto = llmCalls.length;
  const imgBefore = imageDownloads;
  w = await postWebhook(msgAttachments('mid-llm-photo-1', 'cust-photo-1',
    [{ type: 'image', payload: { url: `${STUB_BASE}/fake-image.jpg` } }]));
  check('17. photo DM -> 200 EVENT_RECEIVED', w.status === 200 && w.text === 'EVENT_RECEIVED');
  await sleep(3500); // vision call + reply wait out the ~2.5s window
  check('18. photo DM: server downloaded the image from the stub',
    imageDownloads === imgBefore + 1);
  const photoCalls = llmCalls.slice(callsBeforePhoto);
  check('19. photo DM: a vision call was made (stub saw an image_url part)',
    photoCalls.some(hasImagePart));
  check('20. photo DM: reply logged',
    replyLinesFrom(mark, 'cust-photo-1').length >= 1);
  r = await api('/api/conversations/cust-photo-1');
  const photoInbound = (r.json?.messages ?? []).find((m) => m.direction === 'inbound');
  check('21. photo DM: stored message text starts with "[photo]"',
    r.status === 200 && typeof photoInbound?.text === 'string' && photoInbound.text.startsWith('[photo]'));

  // --- (c) Voice DM -> transcription call only, rules answer the price.
  mark = logs.length;
  const callsBeforeVoice = llmCalls.length;
  const audioBefore = audioDownloads;
  w = await postWebhook(msgAttachments('mid-llm-voice-1', 'cust-voice-1',
    [{ type: 'audio', payload: { url: `${STUB_BASE}/fake-audio.mp3` } }]));
  check('22. voice DM -> 200 EVENT_RECEIVED', w.status === 200 && w.text === 'EVENT_RECEIVED');
  await sleep(3500); // transcription + rules reply wait out the ~2.5s window
  check('23. voice DM: server downloaded the audio from the stub',
    audioDownloads === audioBefore + 1);
  const voiceCalls = llmCalls.slice(callsBeforeVoice);
  check('24. voice DM: exactly 1 LLM call for the whole DM (transcription only)',
    voiceCalls.length === 1);
  check('25. voice DM: that call carried an input_audio part (transcription)',
    voiceCalls.length === 1 && hasAudioPart(voiceCalls[0]));
  const voiceReplies = replyLinesFrom(mark, 'cust-voice-1');
  check('26. voice DM: reply logged and answers the transcribed price question (620 SAR)',
    voiceReplies.length === 1 && voiceReplies.join('\n').includes('620'));

  // --- (d) Coalescing: 5 rapid DMs from one sender -> exactly 1 reply.
  mark = logs.length;
  const senders = [];
  for (let i = 1; i <= 5; i++) {
    const res = await postWebhook(msg(`mid-llm-coal-${i}`, 'cust-coal-1', 'بكام العباية الكلاسيك؟'));
    senders.push(res.status);
    await sleep(100);
  }
  check('27. coalescing: all 5 rapid DMs -> 200 EVENT_RECEIVED',
    senders.every((s) => s === 200));
  await sleep(5000); // coalescing window (~2.5s) must flush
  check('28. coalescing: exactly 1 "[reply]" log line for the 5 rapid DMs',
    replyLinesFrom(mark, 'cust-coal-1').length === 1);
  check('29. coalescing: all 5 messages still stored (5 "[inbox]" lines)',
    countFrom(mark, '[inbox] From cust-coal-1:') === 5);

  // --- (e) Dedup: same mid twice -> 1 stored message + 1 reply.
  mark = logs.length;
  w = await postWebhook(msg('mid-llm-dup-1', 'cust-dedup-1', 'بكام العباية الكلاسيك؟'));
  check('30. dedup: first delivery -> 200', w.status === 200);
  await sleep(700);
  w = await postWebhook(msg('mid-llm-dup-1', 'cust-dedup-1', 'بكام العباية الكلاسيك؟'));
  check('31. dedup: second delivery of same mid -> 200', w.status === 200);
  await sleep(3500); // debounced reply must have arrived by now
  check('32. dedup: exactly 1 "[inbox]" line for the duplicated mid',
    countFrom(mark, '[inbox] From cust-dedup-1:') === 1);
  check('33. dedup: exactly 1 "[reply]" line to that sender',
    replyLinesFrom(mark, 'cust-dedup-1').length === 1);
  r = await api('/api/conversations/cust-dedup-1');
  const dupStored = (r.json?.messages ?? []).filter((m) => m.externalMessageId === 'mid-llm-dup-1');
  check('34. dedup: thread stores the message once (externalMessageId mid-llm-dup-1)',
    r.status === 200 && dupStored.length === 1);

  // --- Debounce (clarified: "bouncing" = DEBOUNCING). One sender, 3
  // different messages in a burst ("hi" / "How are you" / "I'm curious"):
  // messages must be saved IMMEDIATELY, the reply DELAYED ~2.5s, and
  // exactly ONE reply computed from the COMBINED burst (the LLM stub
  // must receive a message containing all three texts — not just a
  // greeting to "hi" alone, and not just the last line).
  mark = logs.length;
  const callsBeforeBurst = llmCalls.length;
  const burstSender = 'cust-burst-1';
  const burstTexts = ['hi', 'How are you', "I'm curious"];
  let burstOk = true;
  for (let i = 0; i < burstTexts.length; i++) {
    const res = await postWebhook(msg(`mid-llm-burst-${i + 1}`, burstSender, burstTexts[i]));
    if (res.status !== 200) burstOk = false;
    await sleep(100);
  }
  check('35. mixed burst: all 3 rapid DMs -> 200 EVENT_RECEIVED', burstOk);
  await sleep(1200); // inside the ~2.5s window: saved already, no reply yet
  r = await api(`/api/conversations/${burstSender}`);
  const burstMsgs = r.json?.messages ?? [];
  check('36. debounce: burst messages saved IMMEDIATELY (3 inbound in thread after ~1.2s)',
    r.status === 200 && burstMsgs.filter((m) => m.direction === 'inbound').length === 3);
  check('37. debounce: NO reply yet inside the window (0 outbound, 0 "[reply]" lines)',
    burstMsgs.filter((m) => m.direction === 'outbound').length === 0 &&
    replyLinesFrom(mark, burstSender).length === 0);
  await sleep(4000); // window (~2.5s) must have flushed by now
  const burstReplies = replyLinesFrom(mark, burstSender);
  check('38. debounce: exactly 1 "[reply]" log line for the 3-message burst',
    burstReplies.length === 1);
  // Follow-up (Tarek): the burst reply must reflect ALL THREE messages —
  // the LLM stub must have received the combined burst text, not just
  // the last line ("I'm curious") and not just a greeting to "hi".
  const burstCalls = llmCalls.slice(callsBeforeBurst);
  check('39. debounce: exactly 1 LLM call for the mixed burst (combined context)',
    burstCalls.length === 1);
  const burstUserTurns = (burstCalls[0]?.body?.messages ?? [])
    .filter((m) => m?.role === 'user')
    .map((m) => (typeof m.content === 'string' ? m.content : ''));
  check('40. debounce: LLM call carries the COMBINED burst text (all three messages)',
    burstCalls.length === 1 &&
    burstUserTurns.some((c) => c.includes('How are you') && c.includes("I'm curious") && c.startsWith('hi')));

  // --- Debounce + order state machine: a burst mid-order must feed its
  // lines through awaiting_name -> phone -> city IN ORDER, but send only
  // ONE reply at the end (the size prompt). A combined "name\nphone"
  // blob must NOT be saved as the name.
  mark = logs.length;
  w = await postWebhook(msg('mid-llm-order-0', 'cust-order-1', 'I want to order the black abaya'));
  check('41. order burst: order-start DM -> 200 EVENT_RECEIVED', w.status === 200 && w.text === 'EVENT_RECEIVED');
  await sleep(3500); // debounced reply (name prompt) must have arrived
  const orderStartReplies = replyLinesFrom(mark, 'cust-order-1');
  check('42. order burst: single reply asks for the full name',
    orderStartReplies.length === 1 && /الاسم|full name/i.test(orderStartReplies.join('\n')));
  mark = logs.length;
  const orderLines = ['Sara Test', '+966500000099', 'Riyadh']; // name, phone, city
  let orderBurstOk = true;
  for (let i = 0; i < orderLines.length; i++) {
    const res = await postWebhook(msg(`mid-llm-order-${i + 1}`, 'cust-order-1', orderLines[i]));
    if (res.status !== 200) orderBurstOk = false;
    await sleep(100);
  }
  check('43. order burst: name+phone+city burst -> 200 each', orderBurstOk);
  await sleep(5000); // window flush
  const orderBurstReplies = replyLinesFrom(mark, 'cust-order-1');
  check('44. order burst: exactly 1 reply for the 3-line burst (not one per line)',
    orderBurstReplies.length === 1);
  check('45. order burst: that one reply is the size prompt (machine advanced 3 steps)',
    orderBurstReplies.length === 1 && (/المقاس|What size/i.test(orderBurstReplies[0])));
  mark = logs.length;
  w = await postWebhook(msg('mid-llm-order-4', 'cust-order-1', 'M'));
  check('46. order burst: size DM -> 200 EVENT_RECEIVED', w.status === 200 && w.text === 'EVENT_RECEIVED');
  await sleep(4000);
  const orderDoneReplies = replyLinesFrom(mark, 'cust-order-1');
  check('47. order burst: size DM completes the order (confirmation reply)',
    orderDoneReplies.length === 1 && /تم استلام طلبك|Order received|Commande reçue/.test(orderDoneReplies.join('\n')));
  r = await api('/api/orders');
  const placed = (r.json?.orders ?? []).find((o) => o.sender === 'cust-order-1');
  check('48. order burst: order stored line-by-line (name Sara Test, phone, Riyadh, M, 620)',
    !!placed && placed.name === 'Sara Test' && placed.phone === '+966500000099' &&
    placed.city === 'Riyadh' && placed.size === 'M' && placed.priceSar === 620);

  // --- Reply context: the LLM must receive the burst + last-6 history,
  // not just the last message. Same sender asks a price question (rules),
  // then an unrelated question: the LLM call for the latter must carry
  // the earlier price question in its messages.
  w = await postWebhook(msg('mid-llm-ctx-1', 'cust-ctx-1', 'بكام العباية الكلاسيك؟'));
  check('49. context: price DM -> 200 EVENT_RECEIVED', w.status === 200 && w.text === 'EVENT_RECEIVED');
  await sleep(3500);
  const callsBeforeCtx = llmCalls.length;
  mark = logs.length;
  w = await postWebhook(msg('mid-llm-ctx-2', 'cust-ctx-1', 'who will win the election?'));
  check('50. context: unrelated DM after a price question -> 200 EVENT_RECEIVED', w.status === 200 && w.text === 'EVENT_RECEIVED');
  await sleep(3500); // LLM-path replies wait out the ~2.5s coalescing window first
  const ctxCalls = llmCalls.slice(callsBeforeCtx);
  check('51. context: exactly 1 new stub call for the unrelated question',
    ctxCalls.length === 1);
  const ctxMessages = JSON.stringify(ctxCalls[0]?.body?.messages ?? []);
  check('52. context: LLM call carries the earlier price question (last-6 history)',
    ctxCalls.length === 1 && ctxMessages.includes('بكام العباية الكلاسيك؟'));
  check('53. context: LLM call carries the current question too',
    ctxCalls.length === 1 && ctxMessages.includes('election'));

  // --- (a) Every LLM call the stub received: params + endpoint + model.
  check('54. every stub call: temperature 0.3 AND max_tokens 300',
    llmCalls.length > 0 && llmCalls.every((c) => c.body?.temperature === 0.3 && c.body?.max_tokens === 300));
  check('55. non-transcription calls use LLM_MODEL qwen/qwen3.8-omni-flash',
    llmCalls.filter((c) => !hasAudioPart(c)).every((c) => c.body?.model === LLM_MODEL));
  check('56. transcription call(s) use LLM_TRANSCRIBE_MODEL qwen/qwen3.8-omni-flash',
    llmCalls.filter(hasAudioPart).length >= 1 &&
    llmCalls.filter(hasAudioPart).every((c) => c.body?.model === LLM_TRANSCRIBE_MODEL));
  check('57. every stub call hit POST /chat/completions (OpenRouter path)',
    llmCalls.length > 0 && llmCalls.every((c) => c.path === '/chat/completions'));
  check('58. stub saw exactly 5 LLM calls total (unrelated + vision + transcription + mixed burst + context-unrelated)',
    llmCalls.length === 5);

  // --- (h) Final stats: counters consistent with what the stub saw.
  r = await api('/api/stats');
  const llmFinal = r.json?.llm ?? {};
  check('59. final stats: llm_calls equals the calls the stub received',
    llmFinal.llm_calls === llmCalls.length);
  check('60. final stats: llm_answered >= 1 and rules_answered >= baseline + 2',
    (llmFinal.llm_answered ?? 0) >= 1 && (llmFinal.rules_answered ?? 0) >= base.rules_answered + 2);
  check('61. final stats: token counters grew (input + output > baseline)',
    (llmFinal.llm_input_tokens ?? 0) > base.llm_input_tokens &&
    (llmFinal.llm_output_tokens ?? 0) > base.llm_output_tokens);

  // --- Follow-up (Tarek): "??" after a price question. "??" alone means
  // nothing — its meaning comes from context, so rules must re-answer
  // the customer's last real question from history, not a generic
  // greeting. Both DMs are rules-only (ZERO new stub calls).
  mark = logs.length;
  const callsBeforeQ = llmCalls.length;
  w = await postWebhook(msg('mid-llm-qq-1', 'cust-qq-1', 'what is the price?'));
  check('62. follow-up "??": price DM -> 200 EVENT_RECEIVED', w.status === 200 && w.text === 'EVENT_RECEIVED');
  await sleep(3500);
  const qqPriceReplies = replyLinesFrom(mark, 'cust-qq-1');
  check('63. follow-up "??": price question answered with the price (620 SAR)',
    qqPriceReplies.length === 1 && qqPriceReplies.join('\n').includes('620'));
  mark = logs.length;
  w = await postWebhook(msg('mid-llm-qq-2', 'cust-qq-1', '??'));
  check('64. follow-up "??": bare "??" DM -> 200 EVENT_RECEIVED', w.status === 200 && w.text === 'EVENT_RECEIVED');
  await sleep(3500);
  const qqReplies = replyLinesFrom(mark, 'cust-qq-1');
  check('65. follow-up "??": exactly 1 reply to the "??"',
    qqReplies.length === 1);
  check('66. follow-up "??": reply is about the price (620 SAR), not a generic greeting',
    qqReplies.length === 1 && qqReplies.join('\n').includes('620'));
  check('67. follow-up "??": ZERO stub calls for the price + "??" pair (rules + history)',
    llmCalls.length === callsBeforeQ);

  // --- Follow-up (Tarek): burst of name+phone mid-order. The state
  // machine must advance TWO stages (name saved, phone saved) but send
  // ONE reply at the end — the city question. The city question plus
  // the single reply is the observable proof the two values were saved
  // separately (a merged "name\nphone" blob would have asked for the
  // phone instead, and two replies would mean no debouncing).
  const ordersBeforeOrd2 = (await api('/api/stats')).json?.stats?.ordersTaken;
  mark = logs.length;
  w = await postWebhook(msg('mid-llm-ord2-0', 'cust-ord2-1', 'I want to order the black abaya'));
  check('68. order 2-line burst: order-start DM -> 200 EVENT_RECEIVED', w.status === 200 && w.text === 'EVENT_RECEIVED');
  await sleep(3500);
  const ord2Start = replyLinesFrom(mark, 'cust-ord2-1');
  check('69. order 2-line burst: single reply asks for the full name',
    ord2Start.length === 1 && /الاسم|full name/i.test(ord2Start.join('\n')));
  mark = logs.length;
  const ord2Lines = ['Layla Test', '0551112223'];
  let ord2Ok = true;
  for (let i = 0; i < ord2Lines.length; i++) {
    const res = await postWebhook(msg(`mid-llm-ord2-${i + 1}`, 'cust-ord2-1', ord2Lines[i]));
    if (res.status !== 200) ord2Ok = false;
    await sleep(100);
  }
  check('70. order 2-line burst: name+phone burst -> 200 each', ord2Ok);
  await sleep(5000); // burst window (~2.5s) must have flushed by now
  const ord2Replies = replyLinesFrom(mark, 'cust-ord2-1');
  check('71. order 2-line burst: exactly 1 reply for the name+phone burst',
    ord2Replies.length === 1);
  check('72. order 2-line burst: that one reply asks for the city (two stages advanced)',
    ord2Replies.length === 1 && (/المدينة|Which city/i.test(ord2Replies[0])));
  r = await api('/api/stats');
  check('73. order 2-line burst: no order placed yet (still mid-order, city not given)',
    (r.json?.stats?.ordersTaken ?? -1) === ordersBeforeOrd2);
  r = await api('/api/conversations/cust-ord2-1');
  const ord2Inbound = (r.json?.messages ?? []).filter((m) => m.direction === 'inbound').map((m) => m.text ?? '');
  check('74. order 2-line burst: name and phone stored as separate messages',
    ord2Inbound.includes('Layla Test') && ord2Inbound.includes('0551112223'));

  // --- Fail-safe: when the system does not know what to do, the chat
  // goes to the human queue and nothing is lost silently. Never invent
  // a reply to cover a gap. (i) LLM call fails, (ii) LLM returns a
  // garbled (empty) reply, (iii) unexpected message type (video).
  // In each case: no generic/invented reply, the gap is logged, the
  // message is still stored, and an open human-queue item exists.
  const statsBeforeFail = (await api('/api/stats')).json ?? {};
  const openHumanBefore = (statsBeforeFail.humanQueue ?? []).length;
  const llmAnsweredBeforeFail = statsBeforeFail.llm?.llm_answered ?? 0;
  const isHandoffOrNothing = (replies) =>
    replies.length === 0 || replies.every((t) => /team will reply|store team|flagged|human|فريقنا|فريق المتجر|l’équipe/i.test(t));

  // (i) LLM call fails (stub HTTP 500), no rules answer.
  mark = logs.length;
  const callsBeforeFail = llmCalls.length;
  w = await postWebhook(msg('mid-llm-fail-1', 'cust-fail-1', 'Please TRIGGER-LLM-FAIL now'));
  check('75. fail-safe: LLM-failure DM -> 200 EVENT_RECEIVED', w.status === 200 && w.text === 'EVENT_RECEIVED');
  await sleep(4000); // LLM path waits out the ~2.5s coalescing window first
  check('76. fail-safe: the LLM call was attempted (1 new stub call)',
    llmCalls.length === callsBeforeFail + 1);
  const failReplies = replyLinesFrom(mark, 'cust-fail-1');
  check('77. fail-safe: NO invented reply for the failed LLM call (no reply, or handoff only)',
    isHandoffOrNothing(failReplies));
  check('78. fail-safe: the gap was logged (human / fail-safe / flagged)',
    /human|fail-safe|failsafe|flagged/i.test(logs.slice(mark)));
  r = await api('/api/conversations/cust-fail-1');
  check('79. fail-safe: the failed-LLM message was still stored (nothing lost)',
    r.status === 200 && (r.json?.messages ?? []).some((m) => m.externalMessageId === 'mid-llm-fail-1' && m.direction === 'inbound'));

  // (ii) LLM returns a garbled (empty) reply, no rules answer.
  mark = logs.length;
  const callsBeforeGarbled = llmCalls.length;
  w = await postWebhook(msg('mid-llm-fail-2', 'cust-fail-2', 'Please TRIGGER-GARBLED now'));
  check('80. fail-safe: garbled-reply DM -> 200 EVENT_RECEIVED', w.status === 200 && w.text === 'EVENT_RECEIVED');
  await sleep(4000);
  check('81. fail-safe: the garbled LLM call was attempted (1 new stub call)',
    llmCalls.length === callsBeforeGarbled + 1);
  const garbledReplies = replyLinesFrom(mark, 'cust-fail-2');
  check('82. fail-safe: NO invented reply for the garbled LLM reply (no reply, or handoff only)',
    isHandoffOrNothing(garbledReplies));
  check('83. fail-safe: the garbled gap was logged (human / fail-safe / flagged)',
    /human|fail-safe|failsafe|flagged/i.test(logs.slice(mark)));
  r = await api('/api/conversations/cust-fail-2');
  check('84. fail-safe: the garbled-reply message was still stored (nothing lost)',
    r.status === 200 && (r.json?.messages ?? []).some((m) => m.externalMessageId === 'mid-llm-fail-2' && m.direction === 'inbound'));

  // (iii) Unexpected message type: video attachment (not image/audio/text).
  mark = logs.length;
  const videoBefore = videoDownloads;
  w = await postWebhook(msgAttachments('mid-llm-video-1', 'cust-fail-3',
    [{ type: 'video', payload: { url: `${STUB_BASE}/fake-video.mp4` } }]));
  check('85. fail-safe: video DM -> 200 EVENT_RECEIVED', w.status === 200 && w.text === 'EVENT_RECEIVED');
  await sleep(4000);
  const videoReplies = replyLinesFrom(mark, 'cust-fail-3');
  check('86. fail-safe: NO invented reply for the unexpected type (no reply, or handoff only)',
    isHandoffOrNothing(videoReplies));
  check('87. fail-safe: the unexpected type was logged (human / unknown / unsupported / video)',
    /human|unknown|unsupported|video/i.test(logs.slice(mark)));
  r = await api('/api/conversations/cust-fail-3');
  check('88. fail-safe: the video message was still stored (nothing lost)',
    r.status === 200 && (r.json?.messages ?? []).some((m) => m.externalMessageId === 'mid-llm-video-1' && m.direction === 'inbound'));

  // Final: one open human-queue item per gap, and no LLM answer counted
  // for the attempts that produced no answer.
  r = await api('/api/stats');
  const openHumanAfter = (r.json?.humanQueue ?? []).length;
  check('89. fail-safe: human queue grew by 3 (LLM fail + garbled + video)',
    openHumanAfter === openHumanBefore + 3);
  check('90. fail-safe: one open human item per fail-safe sender',
    ['cust-fail-1', 'cust-fail-2', 'cust-fail-3'].every((s) =>
      (r.json?.humanQueue ?? []).some((h) => h.sender === s && h.status === 'open')));
  check('91. fail-safe: llm_answered did NOT increase for the failed/garbled attempts',
    (r.json?.llm?.llm_answered ?? -1) === llmAnsweredBeforeFail);

  // --- Webhook inbox: failed Meta send. A dedicated server instance
  // runs LOG_ONLY=false with Meta pointed at the local stub ONLY
  // (never real Meta). The stub's send route returns 500 for this
  // sender, so the send must be retried 3 times and then the
  // conversation flagged for a human. The main LOG_ONLY server is
  // untouched by this section.
  const PORT3 = PORT + 1000;
  const BASE3 = `http://localhost:${PORT3}`;
  const STORE_FILE3 = `/tmp/ig-llm-sendfail-store-${process.pid}.json`;
  const DB_FILE3 = `/tmp/ig-llm-sendfail-db-${process.pid}.db`;
  for (const f of [STORE_FILE3, DB_FILE3]) { try { fs.unlinkSync(f); } catch { /* fresh */ } }
  let cookie3 = '';
  const api3 = async (p, opts = {}) => {
    const res = await fetch(`${BASE3}${p}`, {
      ...opts,
      headers: { 'Content-Type': 'application/json', ...(cookie3 ? { Cookie: cookie3 } : {}), ...(opts.headers ?? {}) },
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* non-json */ }
    return { status: res.status, json, text, setCookie: res.headers.get('set-cookie') };
  };
  const postWebhook3 = async (payload, secret = SECRET) => {
    const body = JSON.stringify(payload);
    const res = await fetch(`${BASE3}/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': sign(body, secret) },
      body,
    });
    return { status: res.status, text: await res.text() };
  };
  server3 = spawn('npx', ['tsx', 'src/index.ts'], {
    cwd: root,
    detached: true,
    // PAGE_ACCESS_TOKEN: sendToMeta refuses to fetch without a token
    // (it bails before the first attempt). The stub ignores auth, so
    // any dummy token lets the send really be attempted against it.
    env: serverEnv({ PORT: String(PORT3), LOG_ONLY: 'false', REPLY_DEBOUNCE_MS: '500', AGENT_MODE: 'rules', FLOOD_MAX_PER_MIN: '1000', META_GRAPH_BASE: STUB_BASE, PAGE_ACCESS_TOKEN: 'test-page-token', STORE_DATA_FILE: STORE_FILE3, DB_PATH: DB_FILE3 }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs3 = '';
  server3.stdout.on('data', (d) => { logs3 += d.toString(); process.stdout.write(d); });
  server3.stderr.on('data', (d) => { logs3 += d.toString(); process.stderr.write(d); });
  for (let i = 0; i < 30; i++) { if (logs3.includes('listening')) break; await sleep(500); }
  check('92. send-fail: dedicated LOG_ONLY=false server (stubbed Meta) listening', logs3.includes('listening'));
  r = await api3('/api/auth/login', { method: 'POST', body: JSON.stringify({ password: PASSWORD }) });
  if (r.setCookie) cookie3 = r.setCookie.split(';')[0];
  const loginOk3 = r.status === 200 && !!cookie3;
  // A fresh DB seeds test mode ON, so the dashboard switch ALSO gates
  // sends (effective dry-run = test mode; LOG_ONLY env is only the
  // first-boot default). Turn it off so this instance really attempts
  // the Meta send (stubbed Meta only).
  r = await api3('/api/agent/test-mode', { method: 'PUT', body: JSON.stringify({ testMode: false }) });
  check('93. send-fail: login works + test-mode OFF (dryRun false, sends really attempt)',
    loginOk3 && r.status === 200 && r.json?.testMode === false && r.json?.dryRun === false);
  const sendsBefore = metaSendCalls.filter((c) => c.recipient === 'cust-sendfail-1').length;
  w = await postWebhook3(msg('mid-llm-sendfail-1', 'cust-sendfail-1', 'بكام العباية الكلاسيك؟'));
  check('94. send-fail: DM -> 200 EVENT_RECEIVED', w.status === 200 && w.text === 'EVENT_RECEIVED');
  await sleep(5000); // debounce (~500ms) + 3 send attempts with backoff (~500ms + ~1000ms)
  const sendsForFail = metaSendCalls.filter((c) => c.recipient === 'cust-sendfail-1').length - sendsBefore;
  console.log(`[test] send-fail: Meta send attempts recorded for cust-sendfail-1: ${sendsForFail}.`);
  check('95. send-fail: Meta send was retried (3 attempts for the one reply)',
    sendsForFail === 3);
  r = await api3('/api/stats');
  check('96. send-fail: conversation flagged for a human after 3 failed attempts',
    (r.json?.humanQueue ?? []).some((h) => h.sender === 'cust-sendfail-1' && h.status === 'open'));
  r = await api3('/api/conversations/cust-sendfail-1');
  check('97. send-fail: NO outbound reply stored (send failed, nothing invented)',
    r.status === 200 && (r.json?.messages ?? []).filter((m) => m.direction === 'outbound').length === 0);
  // Tear down the dedicated server (its DB/files are separate).
  try { process.kill(-server3.pid, 'SIGTERM'); } catch { /* already dead */ }
  server3.kill('SIGTERM');
  server3 = null;
  for (const f of [STORE_FILE3, DB_FILE3, DB_FILE3 + '-wal', DB_FILE3 + '-shm']) { try { fs.unlinkSync(f); } catch { /* ignore */ } }

  // --- Buying from chat: fake data, cancel, isolation, multi-item,
  // size change, abandoned orders, duplicate orders, order status.
  // The backend worker is building these in parallel; each check
  // asserts on observable behaviour (reply text + GET /api/orders),
  // not on internals. Helpers: one DM step (post + wait for the
  // debounced reply), and a full order flow (start -> name -> phone
  // -> city -> size). Steps are spaced ~2.2s apart so each gets its
  // own debounced reply (the burst window is ~500ms).
  const buyDm = async (mid, sender, text, waitMs = 2200) => {
    const m = logs.length;
    const res = await postWebhook(msg(mid, sender, text));
    await sleep(waitMs);
    return { ok200: res.status === 200 && res.text === 'EVENT_RECEIVED', replies: replyLinesFrom(m, sender) };
  };
  const placeOrder = async (tag, sender, productText, name, phone, city, size) => {
    const start = await buyDm(`${tag}-0`, sender, productText);
    const nameStep = await buyDm(`${tag}-1`, sender, name);
    const phoneStep = await buyDm(`${tag}-2`, sender, phone);
    const cityStep = await buyDm(`${tag}-3`, sender, city);
    const done = await buyDm(`${tag}-4`, sender, size);
    return { start, nameStep, phoneStep, cityStep, done };
  };
  const ordersFor = async (sender) => {
    const rr = await api('/api/orders');
    return (rr.json?.orders ?? []).filter((o) => o.sender === sender);
  };

  // (1) Fake phone rejected: "123" at the phone step must NOT advance
  // the order to the city step.
  const fp = await buyDm('mid-llm-buyfp-0', 'cust-buy-phone', 'I want to order the black abaya');
  check('102. buy: fake phone — order start asks for the full name',
    fp.ok200 && fp.replies.length === 1 && /اسم|full name/i.test(fp.replies.join('\n')));
  const fpName = await buyDm('mid-llm-buyfp-1', 'cust-buy-phone', 'Sara Test');
  check('103. buy: fake phone — valid name advances to the phone step',
    fpName.ok200 && fpName.replies.length === 1 && /phone|جوال/i.test(fpName.replies.join('\n')));
  const fpPhone = await buyDm('mid-llm-buyfp-2', 'cust-buy-phone', '123');
  check('104. buy: fake phone — "123" is rejected (re-asks for a real phone, no city prompt)',
    fpPhone.ok200 && fpPhone.replies.length === 1 &&
    /phone|جوال|رقم/i.test(fpPhone.replies.join('\n')) &&
    !/المدينة|Which city/i.test(fpPhone.replies.join('\n')));
  const fpPhone2 = await buyDm('mid-llm-buyfp-3', 'cust-buy-phone', '0551112223');
  check('105. buy: fake phone — a valid phone after the rejection advances to the city step',
    fpPhone2.ok200 && fpPhone2.replies.length === 1 && /المدينة|Which city/i.test(fpPhone2.replies.join('\n')));

  // (2) Fake name rejected: "aaa" at the name step must NOT advance
  // the order to the phone step.
  const fn = await buyDm('mid-llm-buyfn-0', 'cust-buy-name', 'I want to order the black abaya');
  check('106. buy: fake name — order start asks for the full name',
    fn.ok200 && fn.replies.length === 1 && /اسم|full name/i.test(fn.replies.join('\n')));
  const fnName = await buyDm('mid-llm-buyfn-1', 'cust-buy-name', 'aaa');
  check('107. buy: fake name — "aaa" is rejected (re-asks for a real name, no phone prompt)',
    fnName.ok200 && fnName.replies.length === 1 &&
    /name|اسم/i.test(fnName.replies.join('\n')) &&
    !/phone|جوال/i.test(fnName.replies.join('\n')));
  const fnName2 = await buyDm('mid-llm-buyfn-2', 'cust-buy-name', 'Layla Test');
  check('108. buy: fake name — a valid name after the rejection advances to the phone step',
    fnName2.ok200 && fnName2.replies.length === 1 && /phone|جوال/i.test(fnName2.replies.join('\n')));

  // (3) Cancel own order works — English, full order, then cancel.
  const co = await placeOrder('mid-llm-buyco', 'cust-buy-cancel', 'I want to order the black abaya', 'Sara Cancel', '0551112223', 'Riyadh', 'M');
  check('109. buy: cancel own — order placed first (confirmation reply)',
    co.done.ok200 && co.done.replies.length === 1 && /تم استلام طلبك|Order received|Commande reçue/.test(co.done.replies.join('\n')));
  const coCancel = await buyDm('mid-llm-buyco-5', 'cust-buy-cancel', 'cancel my order');
  check('110. buy: cancel own — reply confirms the cancellation',
    coCancel.ok200 && coCancel.replies.length === 1 && /cancel|إلغاء|ملغي|cancelled/i.test(coCancel.replies.join('\n')));
  const coOrdersAfter = await ordersFor('cust-buy-cancel');
  check('111. buy: cancel own — the order status becomes cancelled (GET /api/orders)',
    coOrdersAfter.length >= 1 && coOrdersAfter[coOrdersAfter.length - 1].status === 'cancelled');

  // (3b) Cancel mid-order in Arabic: "إلغاء" at the phone step must
  // cancel the in-progress order (no order recorded, flow resets).
  const ca = await buyDm('mid-llm-buyca-0', 'cust-buy-cancel-ar', 'I want to order the black abaya');
  check('112. buy: cancel Arabic — order start asks for the full name',
    ca.ok200 && ca.replies.length === 1 && /اسم|full name/i.test(ca.replies.join('\n')));
  const caName = await buyDm('mid-llm-buyca-1', 'cust-buy-cancel-ar', 'Omar Test');
  check('113. buy: cancel Arabic — valid name advances to the phone step',
    caName.ok200 && caName.replies.length === 1 && /phone|جوال/i.test(caName.replies.join('\n')));
  const caCancel = await buyDm('mid-llm-buyca-2', 'cust-buy-cancel-ar', 'إلغاء');
  check('114. buy: cancel Arabic — reply confirms the cancellation in Arabic',
    caCancel.ok200 && caCancel.replies.length === 1 && /إلغاء|ملغي|تم إلغاء|ألغيت/i.test(caCancel.replies.join('\n')));
  const caOrders = await ordersFor('cust-buy-cancel-ar');
  check('115. buy: cancel Arabic — no order was recorded for the cancelled flow',
    caOrders.length === 0);
  const caAfter = await buyDm('mid-llm-buyca-3', 'cust-buy-cancel-ar', 'بكام العباية؟');
  check('116. buy: cancel Arabic — flow reset (a price question after cancel gets a price reply, not an order step)',
    caAfter.ok200 && caAfter.replies.length === 1 && /620/.test(caAfter.replies.join('\n')) &&
    !/ما هو المقاس|What size|ما هي المدينة|Which city/i.test(caAfter.replies.join('\n')));

  // (4) Cancel another's order refused (isolation): B has an open
  // order; A (no order) tries to cancel — A must be refused politely
  // and B's order must stay open.
  const isoB = await placeOrder('mid-llm-buyiso-b', 'cust-buy-iso-b', 'I want to order the black abaya', 'Badr Iso', '0552223334', 'Jeddah', 'L');
  check('117. buy: cancel other — B places an order first (confirmation reply)',
    isoB.done.ok200 && isoB.done.replies.length === 1 && /تم استلام طلبك|Order received|Commande reçue/.test(isoB.done.replies.join('\n')));
  const isoA = await buyDm('mid-llm-buyiso-a-0', 'cust-buy-iso-a', 'cancel order');
  check('118. buy: cancel other — A is refused politely (only your own orders / no order to cancel), no new order started',
    isoA.ok200 && isoA.replies.length === 1 &&
    /only.*your own|your own order|no order to cancel|no current order|ليس لديك طلب|طلباتك فقط/i.test(isoA.replies.join('\n')) &&
    !/اسم|full name/i.test(isoA.replies.join('\n')));
  const isoBOrders = await ordersFor('cust-buy-iso-b');
  const isoAOrders = await ordersFor('cust-buy-iso-a');
  check('119. buy: cancel other — B\'s order is still open (new) and A has no order',
    isoBOrders.length === 1 && isoBOrders[0].status === 'new' && isoAOrders.length === 0);

  // (5) Multi-item order: two different products, two recorded orders.
  const mi = await placeOrder('mid-llm-buymi-1', 'cust-buy-multi', 'I want to order the black abaya', 'Maha Multi', '0553334445', 'Riyadh', 'M');
  check('120. buy: multi-item — first order placed (confirmation reply)',
    mi.done.ok200 && mi.done.replies.length === 1 && /تم استلام طلبك|Order received|Commande reçue/.test(mi.done.replies.join('\n')));
  const mi2 = await placeOrder('mid-llm-buymi-2', 'cust-buy-multi', 'I want to order the embroidered abaya', 'Maha Multi', '0553334445', 'Riyadh', 'M');
  check('121. buy: multi-item — second order placed (confirmation reply)',
    mi2.done.ok200 && mi2.done.replies.length === 1 && /تم استلام طلبك|Order received|Commande reçue/.test(mi2.done.replies.join('\n')));
  const miOrders = await ordersFor('cust-buy-multi');
  check('122. buy: multi-item — both items recorded (two orders, different products)',
    miOrders.length === 2 &&
    new Set(miOrders.map((o) => o.productId)).size === 2 &&
    miOrders.some((o) => o.productId === 'abaya-classic-black') &&
    miOrders.some((o) => o.productId === 'abaya-embroidery'));

  // (6) Change size mid-order: order placed with M, then "change size
  // to L" must update the recorded order and confirm the new size.
  const cs = await placeOrder('mid-llm-buycs', 'cust-buy-size', 'I want to order the black abaya', 'Sara Size', '0554445556', 'Riyadh', 'M');
  check('123. buy: change size — order placed with size M first (confirmation reply)',
    cs.done.ok200 && cs.done.replies.length === 1 && /تم استلام طلبك|Order received|Commande reçue/.test(cs.done.replies.join('\n')));
  const csChange = await buyDm('mid-llm-buycs-5', 'cust-buy-size', 'change size to L');
  check('124. buy: change size — reply confirms the new size L',
    csChange.ok200 && csChange.replies.length === 1 && /changed|تم تغيير|new size|المقاس الجديد/i.test(csChange.replies.join('\n')));
  const csOrders = await ordersFor('cust-buy-size');
  check('125. buy: change size — the recorded order now carries size L',
    csOrders.length === 1 && csOrders[0].size === 'L');

  // (7) Abandoned order: an in-progress order left idle must NOT get
  // auto-confirmed or auto-shipped. There is no test-timeout env var
  // exposed by the backend, so the timeout duration itself cannot be
  // tested in this suite — this asserts the observable half instead
  // (no order, no further reply after a 6s idle wait).
  const abStatsBefore = (await api('/api/stats')).json?.stats?.ordersTaken;
  const ab = await buyDm('mid-llm-buyab-0', 'cust-buy-abandon', 'I want to order the black abaya');
  check('126. buy: abandoned — order start asks for the full name',
    ab.ok200 && ab.replies.length === 1 && /اسم|full name/i.test(ab.replies.join('\n')));
  const abName = await buyDm('mid-llm-buyab-1', 'cust-buy-abandon', 'Nadia Test');
  check('127. buy: abandoned — valid name advances to the phone step',
    abName.ok200 && abName.replies.length === 1 && /phone|جوال/i.test(abName.replies.join('\n')));
  const abMark = logs.length;
  await sleep(6000); // idle: longer than any debounce / send window
  check('128. buy: abandoned — after 6s idle, no order was auto-recorded (ordersTaken unchanged)',
    (await api('/api/stats')).json?.stats?.ordersTaken === abStatsBefore);
  check('129. buy: abandoned — after 6s idle, no further reply was sent to the customer',
    replyLinesFrom(abMark, 'cust-buy-abandon').length === 0);

  // (8) Duplicate order detection: same sender orders the same
  // product twice in quick succession — the system must ask "did you
  // order twice?" (or equivalent) instead of silently creating a
  // second shippable order.
  const du = await placeOrder('mid-llm-buydu-1', 'cust-buy-dup', 'I want to order the black abaya', 'Sara Dup', '0555556667', 'Riyadh', 'M');
  check('130. buy: duplicate — first order placed (confirmation reply)',
    du.done.ok200 && du.done.replies.length === 1 && /تم استلام طلبك|Order received|Commande reçue/.test(du.done.replies.join('\n')));
  const du2 = await placeOrder('mid-llm-buydu-2', 'cust-buy-dup', 'I want to order the black abaya', 'Sara Dup', '0555556667', 'Riyadh', 'M');
  const du2All = [du2.start, du2.nameStep, du2.phoneStep, du2.cityStep, du2.done].map((s) => s.replies.join('\n')).join('\n');
  check('131. buy: duplicate — the second order flow asks "did you order twice?" (or equivalent)',
    /twice|already ordered|duplicate|مكرر|طلبت.*مرتين|same order again|ordered.*before/i.test(du2All));
  const duOrders = await ordersFor('cust-buy-dup');
  check('132. buy: duplicate — at most one shippable (new) order for that sender + product',
    duOrders.filter((o) => o.productId === 'abaya-classic-black' && o.status === 'new').length <= 1);

  // (9) "Where is my order?" returns the sender's OWN latest order
  // status and never another sender's order (isolation).
  const tx = await placeOrder('mid-llm-buytx-1', 'cust-buy-track-x', 'I want to order the black abaya', 'Sara Track', '0556667778', 'Riyadh', 'M');
  check('133. buy: order status — X places an order first (confirmation reply)',
    tx.done.ok200 && tx.done.replies.length === 1 && /تم استلام طلبك|Order received|Commande reçue/.test(tx.done.replies.join('\n')));
  const ty = await placeOrder('mid-llm-buytx-2', 'cust-buy-track-y', 'I want to order the embroidered abaya', 'Yara Track', '0557778889', 'Jeddah', 'M');
  check('134. buy: order status — Y places a different order first (confirmation reply)',
    ty.done.ok200 && ty.done.replies.length === 1 && /تم استلام طلبك|Order received|Commande reçue/.test(ty.done.replies.join('\n')));
  const txAsk = await buyDm('mid-llm-buytx-3', 'cust-buy-track-x', 'where is my order?');
  check('135. buy: order status — X gets the status of their own order (not a new-order prompt)',
    txAsk.ok200 && txAsk.replies.length === 1 &&
    /status|الحالة|قيد التنفيذ|confirmed|being prepared|on its way|in progress/i.test(txAsk.replies.join('\n')) &&
    !/اسم|full name/i.test(txAsk.replies.join('\n')));
  const tyAsk = await buyDm('mid-llm-buytx-4', 'cust-buy-track-y', 'where is my order?');
  check('136. buy: order status — Y gets their own order only (Embroidered, no leak of X\'s Classic Black / name / phone)',
    tyAsk.ok200 && tyAsk.replies.length === 1 &&
    /Embroidered|مطرز|780/i.test(tyAsk.replies.join('\n')) &&
    !/Classic Black|كلاسيك|Sara Track|0556667778/i.test(tyAsk.replies.join('\n')));

  // --- Webhook inbox (ack-then-crash hole). The 200 is returned before
  // processing runs; if the server crashes in between, the message must
  // NOT be lost: the raw event is saved to the inbox BEFORE the 200,
  // and a fresh server instance starting on the SAME DB must recover
  // the pending event and handle it exactly once (1 stored message,
  // 1 reply). We simulate the crash by SIGKILL-ing the first server
  // right after the 200 — before its debounced reply can fire — then
  // starting a second instance on the same DB_PATH/STORE_DATA_FILE.
  // This section is last: it kills the main server.
  mark = logs.length;
  w = await postWebhook(msg('mid-llm-crash-1', 'cust-crash-1', 'بكام العباية الكلاسيك؟'));
  check('98. inbox crash: DM -> 200 EVENT_RECEIVED', w.status === 200 && w.text === 'EVENT_RECEIVED');
  try { process.kill(-server.pid, 'SIGKILL'); } catch { /* already dead */ }
  server.kill('SIGKILL');
  await new Promise((resolve) => { server.once('exit', resolve); setTimeout(resolve, 5000); });
  await sleep(800); // let the port free up
  // Diagnostic (not an assertion — the kill/store race is timing): did
  // the first server store the message before it died? Read AFTER the
  // exit wait, so the dead server's stdout pipe has delivered its
  // final lines (reading right after the 200 would race the pipe).
  const server1StoredCrash = logs.slice(mark).includes('[inbox] From cust-crash-1:');
  console.log(`[test] crash simulation: first server ${server1StoredCrash ? 'HAD stored the message before the kill (reply still pending)' : 'had NOT stored the message before the kill (inbox must save it)'}.`);
  server2 = spawn('npx', ['tsx', 'src/index.ts'], {
    cwd: root,
    detached: true,
    env: serverEnv(),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server2.stdout.on('data', (d) => { logs2 += d.toString(); process.stdout.write(d); });
  server2.stderr.on('data', (d) => { logs2 += d.toString(); process.stderr.write(d); });
  for (let i = 0; i < 30; i++) { if (logs2.includes('listening')) break; await sleep(500); }
  check('99. inbox crash: second server started on the same DB', logs2.includes('listening'));
  await sleep(4000); // startup recovery + debounce must have run by now
  r = await api('/api/conversations/cust-crash-1');
  const crashMsgs = r.json?.messages ?? [];
  check('100. inbox crash: pending DM handled exactly once after restart (1 stored message)',
    r.status === 200 && crashMsgs.filter((m) => m.direction === 'inbound').length === 1);
  const crashReplies = crashMsgs.filter((m) => m.direction === 'outbound');
  check('101. inbox crash: exactly 1 reply after recovery (price, 620 SAR)',
    crashReplies.length === 1 && crashReplies.map((m) => m.text ?? '').join(' ').includes('620'));
} catch (err) {
  console.error('Test error:', err);
  failed = true;
} finally {
  try { process.kill(-server.pid, 'SIGTERM'); } catch { /* group already dead */ }
  server.kill('SIGTERM');
  for (const s of [server2, server3]) {
    if (!s) continue;
    try { process.kill(-s.pid, 'SIGTERM'); } catch { /* already dead */ }
    s.kill('SIGTERM');
  }
  stub.close();
  for (const f of [STORE_FILE, DB_FILE, DB_FILE + '-wal', DB_FILE + '-shm']) { try { fs.unlinkSync(f); } catch { /* ignore */ } }
}
console.log(`\n${failed ? '❌ SOME LLM TESTS FAILED' : '✅ ALL LLM TESTS PASSED'} (${checks} checks)`);
process.exit(failed ? 1 : 0);
