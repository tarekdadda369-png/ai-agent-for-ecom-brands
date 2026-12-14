#!/usr/bin/env node
/**
 * Test the buying-from-chat rules of the Instagram Comment → DM → Buy system.
 *
 * Spawns the real server (tsx, LOG_ONLY=true, temp DB + temp store file)
 * plus a LOCAL STUB LLM server (vision + voice transcription only — the
 * buying rules themselves cost zero LLM calls). The stub records every
 * request so the photo/voice order paths can be verified.
 *
 * What is asserted (Tarek's buying-from-chat requirements):
 *   1. Fake order catching: phone validation per country (Saudi 9 digits
 *      starting with 5 after +966, Morocco 9 digits starting with 6/7
 *      after +212, Egypt 10-11 digits starting with 1 after +20; with
 *      or without country code and spaces; all-same digits and <9 digits
 *      rejected), nonsense-name check ("test", "aaa", emoji-only), and
 *      velocity / refused-history / gift flags -> status needs_review +
 *      human queue, never auto-confirmed.
 *   2. Cancel order: mid-order (draft dropped), saved new/unconfirmed
 *      (status cancelled), already confirmed/shipped (NOT cancelled
 *      silently — "already on the way" + return/human offer).
 *   3. Isolation: cancel/change apply ONLY to the sender's own latest
 *      open order; "cancel order 5" / "change Ahmed's order" is refused
 *      politely and flagged; no order numbers/IDs ever appear in DMs.
 *   4. Context memory: in-progress drafts live in the context store
 *      (SQLite context_kv here — REDIS_URL is unset, so the SQLite
 *      backend is exercised); the abandoned-order sweep sends at most
 *      ONE gentle reminder, then closes the draft.
 *   5. Full case list: change product/size/city/phone/payment mid-order
 *      and on a saved order, second-order guard, multi-item (second
 *      order), duplicate order ("did you order twice?"), out-of-stock
 *      size (Embroidered L is 0), "where is my order?" (status from DB,
 *      PATCH /api/orders/:id/status), discount/returns (human), refused
 *      delivery (status refused, no reship), order via photo (vision)
 *      and via voice note (transcription).
 *
 * Pass = every check prints PASS. Run: npm run test:buying
 * LOG_ONLY stays true throughout — no real Instagram DM is ever sent.
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const SECRET = 'test-secret';
const IG_SECRET = 'ig-test-secret';
const VERIFY_TOKEN = 'test-token';
const PASSWORD = 'buying-test-pass';
const PORT = 3200 + Math.floor(Math.random() * 800);
const BASE = `http://localhost:${PORT}`;
const root = path.dirname(fileURLToPath(import.meta.url)) + '/..';
const STORE_FILE = `/tmp/ig-buying-store-${process.pid}.json`;
const DB_FILE = `/tmp/ig-buying-db-${process.pid}.db`;
for (const f of [STORE_FILE, DB_FILE]) { try { fs.unlinkSync(f); } catch { /* fresh */ } }

// ---------------------------------------------------------------------------
// Stub LLM server — vision + transcription only (buying rules are free).
// ---------------------------------------------------------------------------
const llmCalls = [];
function collectParts(messages) {
  const parts = [];
  for (const m of messages ?? []) {
    const c = m?.content;
    if (typeof c === 'string') parts.push({ type: 'text', text: c });
    else if (Array.isArray(c)) parts.push(...c);
  }
  return parts;
}
const stub = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://stub');
  if (req.method === 'GET' && url.pathname === '/fake-image.jpg') {
    const jpeg = Buffer.from([
      0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
      0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xff, 0xd9,
    ]);
    res.setHeader('Content-Type', 'image/jpeg');
    res.end(jpeg);
    return;
  }
  if (req.method === 'GET' && url.pathname === '/fake-audio.mp3') {
    res.setHeader('Content-Type', 'audio/mpeg');
    res.end(Buffer.from('ID3\x03\x00\x00\x00\x00\x00\x00fake-audio-bytes', 'latin1'));
    return;
  }
  if (req.method === 'POST' && (url.pathname === '/chat/completions' || url.pathname === '/v1/chat/completions')) {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      let body = {};
      try { body = JSON.parse(raw); } catch { /* keep {} */ }
      llmCalls.push({ path: url.pathname, body });
      const parts = collectParts(body.messages);
      let content;
      if (parts.some((p) => p.type === 'image_url')) {
        content = 'Classic Black Abaya, black, long';
      } else if (parts.some((p) => p.type === 'input_audio')) {
        content = 'I want to order the black abaya';
      } else {
        content = 'Thanks for your message! Our Classic Black Abaya is 620 SAR — ask me about sizes or delivery.';
      }
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({
        id: 'chatcmpl-stub',
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model: body.model ?? 'qwen/qwen3.8-omni-flash',
        choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 40, completion_tokens: 12, total_tokens: 52 },
      }));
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
// Harness (same pattern as scripts/test-llm.mjs).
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
const server = spawn('npx', ['tsx', 'src/index.ts'], {
  cwd: root,
  detached: true,
  env: {
    ...process.env, PORT: String(PORT), APP_SECRET: SECRET, IG_APP_SECRET: IG_SECRET,
    VERIFY_TOKEN, LOG_ONLY: 'true', REPLY_DEBOUNCE_MS: '500', AGENT_MODE: 'rules', FLOOD_MAX_PER_MIN: '1000',
    OPENAI_API_KEY: '', OPENROUTER_API_KEY: '',
    LLM_BASE_URL: STUB_BASE, LLM_API_KEY: 'test-key',
    LLM_MODEL: 'qwen/qwen3.8-omni-flash', LLM_TRANSCRIBE_MODEL: 'qwen/qwen3.8-omni-flash',
    IG_ID: '999', STORE_DATA_FILE: STORE_FILE, DB_PATH: DB_FILE,
    SEED_PASSWORD: PASSWORD, SESSION_SECRET: 'test-session-secret', TOKEN_ENC_KEY: ENC_KEY,
    // Abandoned sweep: fast interval for the test, 30s idle threshold
    // (scenarios below backdate the draft instead of waiting 30s).
    ABANDONED_SWEEP_MS: '2000', ABANDONED_IDLE_MS: '30000',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let logs = '';
server.stdout.on('data', (d) => { logs += d.toString(); process.stdout.write(d); });
server.stderr.on('data', (d) => { logs += d.toString(); process.stderr.write(d); });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = false;
let checks = 0;
const check = (name, ok) => { checks++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`); if (!ok) failed = true; };
const replyLinesFrom = (mark, sender) =>
  logs.slice(mark).split('\n').filter((l) => l.includes(`[reply] To ${sender}:`))
    .map((l) => {
      const prefix = `[reply] To ${sender}: `;
      const raw = l.slice(l.indexOf(prefix) + prefix.length);
      try { return JSON.parse(raw); } catch { return raw; }
    });

let midCounter = 0;
/** Send one DM and wait for the (debounced, rules) reply. Returns the
 *  reply texts logged for this sender since the send. */
async function dm(sender, text, waitMs = 1300) {
  const mark = logs.length;
  const mid = `mid-buy-${++midCounter}`;
  const w = await postWebhook(msg(mid, sender, text));
  if (w.status !== 200) console.log(`[test] WARNING webhook ${sender} ${JSON.stringify(text)} -> ${w.status}`);
  await sleep(waitMs);
  return replyLinesFrom(mark, sender);
}
/** Send one attachment DM (photo / voice) — LLM path, longer wait. */
async function dmAttach(sender, attachments, waitMs = 3500) {
  const mark = logs.length;
  const mid = `mid-buy-${++midCounter}`;
  const w = await postWebhook(msgAttachments(mid, sender, attachments));
  if (w.status !== 200) console.log(`[test] WARNING attachment webhook ${sender} -> ${w.status}`);
  await sleep(waitMs);
  return replyLinesFrom(mark, sender);
}
/** Run a full order flow; returns the last reply (the confirmation). */
async function runOrder(sender, { productText, name, phone, city, size }) {
  await dm(sender, productText ?? 'I want to order the classic black abaya');
  await dm(sender, name);
  await dm(sender, phone);
  await dm(sender, city);
  return dm(sender, size);
}

// --- Direct DB reads (human queue, drafts, messages) — the panel API
// has no human-queue endpoint, and drafts live in context_kv.
let dbConn = null;
const dbAll = (q, ...params) => dbConn.prepare(q).all(...params);
const dbGet = (q, ...params) => dbConn.prepare(q).get(...params);
const dbRun = (q, ...params) => dbConn.prepare(q).run(...params);
const ordersFor = async (sender) => {
  const r = await api('/api/orders');
  return (r.json?.orders ?? []).filter((o) => o.sender === sender);
};
const humanFor = (sender) => dbAll('SELECT * FROM human_queue WHERE sender = ?', sender);
const draftFor = (sender) => {
  const row = dbGet('SELECT value FROM context_kv WHERE key = ?', `ig:order:draft:${sender}`);
  return row ? JSON.parse(row.value) : null;
};
const outboundFor = (sender) => dbAll(
  'SELECT text FROM messages WHERE conversation_id = ? AND direction = ? ORDER BY id ASC', sender, 'outbound',
);

try {
  for (let i = 0; i < 30; i++) { if (logs.includes('listening')) break; await sleep(500); }
  check('0. server listening', logs.includes('listening'));
  dbConn = new DatabaseSync(DB_FILE);
  dbConn.exec('PRAGMA busy_timeout = 3000');

  let r = await api('/api/auth/login', { method: 'POST', body: JSON.stringify({ password: PASSWORD }) });
  check('1. login works + sets session cookie', r.status === 200 && !!r.setCookie?.includes('session='));
  if (r.setCookie) cookie = r.setCookie.split(';')[0];

  // --- 1. Phone validation --------------------------------------------------
  let replies = await dm('buy-phone-1', 'I want to order the classic black abaya');
  check('2. order start asks for the full name', replies.join('\n').includes('full name'));
  replies = await dm('buy-phone-1', 'Sara Test');
  check('3. name accepted -> asks for phone', replies.join('\n').includes('phone number'));
  replies = await dm('buy-phone-1', '123');
  check('4. too-short phone rejected, asks for a real number',
    /real number|غير صحيح/i.test(replies.join('\n')));
  replies = await dm('buy-phone-1', '0501234567');
  check('5. Saudi national number accepted -> asks for city', replies.join('\n').includes('Which city'));
  await dm('buy-phone-1', 'Riyadh');
  replies = await dm('buy-phone-1', 'M');
  check('6. order placed after valid phone', /تم استلام طلبك|Order received|Commande reçue/.test(replies.join('\n')));
  let orders = await ordersFor('buy-phone-1');
  check('7. order stored with normalized phone +966501234567, status new',
    orders.length === 1 && orders[0].phone === '+966501234567' && orders[0].status === 'new');

  // All-same-digits phone rejected, then a valid +966 number.
  await dm('buy-phone-2', 'I want to order the classic black abaya');
  await dm('buy-phone-2', 'Layla Test');
  replies = await dm('buy-phone-2', '0555555555');
  check('8. all-same-digits phone rejected',
    /real number|غير صحيح|same/i.test(replies.join('\n')));
  await dm('buy-phone-2', '+966500000001');
  await dm('buy-phone-2', 'Jeddah');
  replies = await dm('buy-phone-2', 'L');
  check('9. order placed after a valid +966 number', /تم استلام طلبك|Order received|Commande reçue/.test(replies.join('\n')));
  orders = await ordersFor('buy-phone-2');
  check('10. +966 number stored normalized', orders.length === 1 && orders[0].phone === '+966500000001');

  // Morocco (+212, 9 digits starting with 6) with spaces.
  await dm('buy-phone-3', 'I want to order the classic black abaya');
  await dm('buy-phone-3', 'Salma Test');
  replies = await dm('buy-phone-3', '+212 612 345 678');
  check('11. Moroccan number accepted -> asks for city', replies.join('\n').includes('Which city'));
  await dm('buy-phone-3', 'Casablanca');
  await dm('buy-phone-3', 'M');
  orders = await ordersFor('buy-phone-3');
  check('12. Moroccan number stored normalized +212612345678', orders.length === 1 && orders[0].phone === '+212612345678');

  // Egypt (+20, 10 digits starting with 1) with spaces.
  await dm('buy-phone-4', 'I want to order the classic black abaya');
  await dm('buy-phone-4', 'Mona Test');
  replies = await dm('buy-phone-4', '+20 101 234 5678');
  check('13. Egyptian number accepted -> asks for city', replies.join('\n').includes('Which city'));
  await dm('buy-phone-4', 'Cairo');
  await dm('buy-phone-4', 'S');
  orders = await ordersFor('buy-phone-4');
  check('14. Egyptian number stored normalized +201012345678', orders.length === 1 && orders[0].phone === '+201012345678');

  // --- 1b. Nonsense-name check ----------------------------------------------
  await dm('buy-name-1', 'I want to order the classic black abaya');
  replies = await dm('buy-name-1', 'test');
  check('15. name "test" rejected, asks for a real name', /real full name|الحقيقي/i.test(replies.join('\n')));
  replies = await dm('buy-name-1', 'aaa');
  check('16. name "aaa" rejected', /real full name|الحقيقي/i.test(replies.join('\n')));
  replies = await dm('buy-name-1', '😀😀');
  check('17. emoji-only name rejected', /real full name|الحقيقي/i.test(replies.join('\n')));
  check('18. three invalid names in a row flag the human queue (fake-order signal)',
    humanFor('buy-name-1').some((h) => /invalid names/i.test(h.reason)));
  replies = await dm('buy-name-1', 'Sara');
  check('19. real name accepted -> asks for phone', replies.join('\n').includes('phone number'));

  // --- 2. Cancel order --------------------------------------------------------
  await dm('buy-cancel-1', 'I want to order the classic black abaya');
  replies = await dm('buy-cancel-1', 'cancel');
  check('20. cancel mid-order confirms the cancellation', /cancelled|إلغاء/i.test(replies.join('\n')));
  check('21. cancel mid-order drops the draft', draftFor('buy-cancel-1') === null);
  replies = await dm('buy-cancel-1', 'M');
  check('22. after mid-order cancel, the order does not continue',
    !/تم استلام طلبك|Order received|Commande reçue/.test(replies.join('\n')));
  orders = await ordersFor('buy-cancel-1');
  check('23. no order saved for the cancelled mid-order', orders.length === 0);

  replies = await runOrder('buy-cancel-2', { name: 'Sara Test', phone: '+966500000002', city: 'Riyadh', size: 'M' });
  check('24. saved order placed', /تم استلام طلبك|Order received|Commande reçue/.test(replies.join('\n')));
  replies = await dm('buy-cancel-2', 'cancel my order');
  check('25. cancel saved new order confirms', /cancelled|إلغاء/i.test(replies.join('\n')));
  orders = await ordersFor('buy-cancel-2');
  check('26. saved order status is cancelled', orders.length === 1 && orders[0].status === 'cancelled');

  await runOrder('buy-cancel-3', { name: 'Sara Test', phone: '+966500000003', city: 'Riyadh', size: 'M' });
  orders = await ordersFor('buy-cancel-3');
  r = await api(`/api/orders/${orders[0].id}/status`, { method: 'PATCH', body: JSON.stringify({ status: 'confirmed' }) });
  check('27. PATCH status to confirmed works', r.status === 200 && r.json?.order?.status === 'confirmed');
  replies = await dm('buy-cancel-3', 'cancel');
  check('28. cancel of a confirmed order is NOT silent — "already on the way"',
    /already on (its|the) way|on its way/i.test(replies.join('\n')));
  orders = await ordersFor('buy-cancel-3');
  check('29. confirmed order stays confirmed after a cancel attempt', orders[0].status === 'confirmed');

  // --- 3. Isolation ------------------------------------------------------------
  await runOrder('buy-iso-1', { name: 'Sara Test', phone: '+966500000004', city: 'Riyadh', size: 'M' });
  replies = await dm('buy-iso-2', 'cancel order 5');
  check('30. "cancel order 5" refused — only your own orders',
    /only change your own orders/i.test(replies.join('\n')));
  check('31. isolation attempt flags the human queue',
    humanFor('buy-iso-2').some((h) => /isolation/i.test(h.reason)));
  replies = await dm('buy-iso-2', 'cancel');
  check('32. a sender with no order gets "no current order"', /no current order/i.test(replies.join('\n')));
  orders = await ordersFor('buy-iso-1');
  check('33. the other customer\'s order is untouched (still new)', orders.length === 1 && orders[0].status === 'new');

  // --- 5. Change commands (mid-order + saved) -----------------------------------
  await dm('buy-change-1', 'I want to order the classic black abaya');
  await dm('buy-change-1', 'Sara Test');
  await dm('buy-change-1', '+966500000011');
  await dm('buy-change-1', 'Riyadh');
  replies = await dm('buy-change-1', 'change city to Jeddah');
  check('34. change city mid-order: city updated, size question re-asked',
    /What size|المقاس/i.test(replies.join('\n')));
  replies = await dm('buy-change-1', 'M');
  check('35. order completes after the mid-order change', /تم استلام طلبك|Order received|Commande reçue/.test(replies.join('\n')));
  orders = await ordersFor('buy-change-1');
  check('36. saved order has the changed city Jeddah', orders.length === 1 && orders[0].city === 'Jeddah');

  await runOrder('buy-change-2', { name: 'Sara Test', phone: '+966500000013', city: 'Riyadh', size: 'M' });
  replies = await dm('buy-change-2', 'change size to L');
  check('37. change size on a saved order confirms', /تم تغيير|changed/i.test(replies.join('\n')));
  orders = await ordersFor('buy-change-2');
  check('38. saved order size is now L', orders[0].size === 'L');
  replies = await dm('buy-change-2', 'change size to XS');
  check('39. change to an unavailable size offers the available sizes',
    /Available|المتاح/i.test(replies.join('\n')));
  orders = await ordersFor('buy-change-2');
  check('40. size stays L after a failed change', orders[0].size === 'L');

  // --- 5. Out of stock mid-order --------------------------------------------------
  await dm('buy-stock-1', 'I want to order the embroidered abaya');
  await dm('buy-stock-1', 'Sara Test');
  await dm('buy-stock-1', '+966500000012');
  await dm('buy-stock-1', 'Riyadh');
  replies = await dm('buy-stock-1', 'L');
  check('41. out-of-stock size (Embroidered L) is refused, alternatives offered',
    /out of stock|غير متوفر/i.test(replies.join('\n')));
  orders = await ordersFor('buy-stock-1');
  check('42. no order placed for the out-of-stock size', orders.length === 0);
  replies = await dm('buy-stock-1', 'M');
  check('43. another size completes the order', /تم استلام طلبك|Order received|Commande reçue/.test(replies.join('\n')));
  orders = await ordersFor('buy-stock-1');
  check('44. order placed with size M', orders.length === 1 && orders[0].size === 'M');

  // --- 5. Second-order guard -------------------------------------------------------
  await dm('buy-guard-1', 'I want to order the classic black abaya');
  await dm('buy-guard-1', 'Sara Test');
  replies = await dm('buy-guard-1', 'I want to order the embroidered abaya');
  check('45. new order while one is in progress asks to finish/cancel first',
    /already have an order in progress|finish it first/i.test(replies.join('\n')));
  replies = await dm('buy-guard-1', '+966500000021');
  check('46. draft survives the guard — phone advances to the city question',
    replies.join('\n').includes('Which city'));

  // --- 5. Multi-order / duplicate / velocity / gift / refused -----------------
  replies = await runOrder('buy-multi-1', { name: 'Sara Test', phone: '+966500000022', city: 'Riyadh', size: 'M' });
  check('47. multi-order: first order placed (confirmation reply)', /تم استلام طلبك|Order received|Commande reçue/.test(replies.join('\n')));
  replies = await runOrder('buy-multi-1', { productText: 'I want to order the embroidered abaya', name: 'Sara Test', phone: '+966500000022', city: 'Riyadh', size: 'S' });
  check('48. multi-order: second order placed (confirmation reply)', /تم استلام طلبك|Order received|Commande reçue/.test(replies.join('\n')));
  orders = await ordersFor('buy-multi-1');
  check('49. multi-order: two orders, different products',
    orders.length === 2 && new Set(orders.map((o) => o.productId)).size === 2);
  check('50. multi-order: the second order (same sender, <10 min) is needs_review (velocity)',
    orders.some((o) => o.status === 'needs_review'));

  await runOrder('buy-dup-1', { name: 'Sara Test', phone: '+966500000023', city: 'Riyadh', size: 'M' });
  replies = await runOrder('buy-dup-1', { name: 'Sara Test', phone: '+966500000023', city: 'Riyadh', size: 'M' });
  check('51. duplicate: second identical order asks "did you order twice?"',
    /twice|مرتين|already ordered|duplicate/i.test(replies.join('\n')));
  replies = await dm('buy-dup-1', 'no');
  check('52. duplicate: "no" cancels the duplicate', /duplicate order was cancelled|ألغيت الطلب المكرر/i.test(replies.join('\n')));
  orders = await ordersFor('buy-dup-1');
  check('53. duplicate: still exactly one order after "no"', orders.length === 1);
  replies = await runOrder('buy-dup-1', { name: 'Sara Test', phone: '+966500000023', city: 'Riyadh', size: 'M' });
  check('54. duplicate: third flow asks again', /twice|مرتين|already ordered|duplicate/i.test(replies.join('\n')));
  replies = await dm('buy-dup-1', 'yes');
  check('55. duplicate: "yes" confirms the second order', /تم استلام طلبك|Order received|Commande reçue/.test(replies.join('\n')));
  orders = await ordersFor('buy-dup-1');
  check('56. duplicate: two orders after "yes", second is needs_review (velocity)',
    orders.length === 2 && orders.some((o) => o.status === 'needs_review'));

  await runOrder('buy-vel-1', { name: 'Sara Test', phone: '+966500000024', city: 'Riyadh', size: 'M' });
  await runOrder('buy-vel-1', { productText: 'I want to order the embroidered abaya', name: 'Sara Test', phone: '+966500000024', city: 'Riyadh', size: 'S' });
  orders = await ordersFor('buy-vel-1');
  check('57. velocity: second order within 10 min is needs_review',
    orders.length === 2 && orders.some((o) => o.status === 'needs_review'));
  check('58. velocity: human queue reason mentions velocity',
    humanFor('buy-vel-1').some((h) => /velocity/i.test(h.reason)));

  await runOrder('buy-gift-1', { name: 'Sara Test', phone: '+966500000031', city: 'Riyadh', size: 'M' });
  await runOrder('buy-gift-1', { productText: 'I want to order the embroidered abaya', name: 'Sara Test', phone: '+966500000032', city: 'Riyadh', size: 'S' });
  orders = await ordersFor('buy-gift-1');
  check('59. gift: order with a phone different from sender history is needs_review',
    orders.length === 2 && orders.some((o) => o.status === 'needs_review'));
  check('60. gift: human queue reason mentions the phone differing (possible gift)',
    humanFor('buy-gift-1').some((h) => /differs|gift/i.test(h.reason)));

  await runOrder('buy-ref-1', { name: 'Sara Test', phone: '+966500000041', city: 'Riyadh', size: 'M' });
  replies = await dm('buy-ref-1', 'I refused the delivery');
  check('61. refused delivery: acknowledged, no reship without confirmation',
    /Noted|تم تسجيل/i.test(replies.join('\n')));
  orders = await ordersFor('buy-ref-1');
  check('62. refused delivery: order status is refused', orders.length === 1 && orders[0].status === 'refused');
  check('63. refused delivery: flagged for a human',
    humanFor('buy-ref-1').some((h) => /refused/i.test(h.reason)));
  await runOrder('buy-ref-1', { productText: 'I want to order the embroidered abaya', name: 'Sara Test', phone: '+966500000041', city: 'Riyadh', size: 'S' });
  orders = await ordersFor('buy-ref-1');
  check('64. refused history: a new order with the same phone is needs_review',
    orders.length === 2 && orders.some((o) => o.status === 'needs_review'));
  check('65. refused history: human queue reason mentions the past refusal',
    humanFor('buy-ref-1').some((h) => /past refused/i.test(h.reason)));

  // --- 5. "Where is my order?" + PATCH status API --------------------------------
  await runOrder('buy-where-1', { name: 'Sara Test', phone: '+966500000042', city: 'Riyadh', size: 'M' });
  replies = await dm('buy-where-1', 'where is my order?');
  check('66. order status: answers with the status (received), no order id leaked',
    /received|استلام/i.test(replies.join('\n')) && !/ord-/i.test(replies.join('\n')));
  orders = await ordersFor('buy-where-1');
  r = await api(`/api/orders/${orders[0].id}/status`, { method: 'PATCH', body: JSON.stringify({ status: 'confirmed' }) });
  check('67. PATCH status to confirmed works', r.status === 200 && r.json?.order?.status === 'confirmed');
  replies = await dm('buy-where-1', 'where is my order?');
  check('68. order status: reflects the confirmed status', /confirmed|تم تأكيد/i.test(replies.join('\n')));
  replies = await dm('buy-where-2', 'where is my order?');
  check('69. order status: no order -> says so', /no current order/i.test(replies.join('\n')));

  // --- 5. Discount / returns (human) ------------------------------------------------
  replies = await dm('buy-disc-1', 'can I get a discount on the black abaya?');
  check('70. discount: no discount without store approval, team flagged',
    /discount/i.test(replies.join('\n')) && /team|فريق/i.test(replies.join('\n')));
  check('71. discount: flagged for a human',
    humanFor('buy-disc-1').some((h) => /discount/i.test(h.reason)));

  replies = await dm('buy-ret-1', 'I want to return the abaya');
  check('72. returns: handoff to the store team', /team|flagged/i.test(replies.join('\n')));
  check('73. returns: flagged for a human',
    humanFor('buy-ret-1').some((h) => /return/i.test(h.reason)));

  // --- 5. Change address / payment on a saved order -----------------------------------
  await runOrder('buy-addr-1', { name: 'Sara Test', phone: '+966500000043', city: 'Riyadh', size: 'M' });
  replies = await dm('buy-addr-1', 'change my address to Jeddah');
  check('74. change address: confirms the new city', /Jeddah/i.test(replies.join('\n')));
  orders = await ordersFor('buy-addr-1');
  check('75. change address: saved order city is Jeddah', orders[0].city === 'Jeddah');

  await runOrder('buy-pay-1', { name: 'Sara Test', phone: '+966500000044', city: 'Riyadh', size: 'M' });
  replies = await dm('buy-pay-1', 'change payment to Mada');
  check('76. change payment: confirms Mada', /Mada/i.test(replies.join('\n')));
  orders = await ordersFor('buy-pay-1');
  check('77. change payment: saved order payment is Mada', /Mada/i.test(orders[0].payment ?? ''));
  const payOrderId = orders[0].id;

  // --- PATCH /api/orders/:id/status: validation + auth ----------------------------------
  r = await api(`/api/orders/${payOrderId}/status`, { method: 'PATCH', body: JSON.stringify({ status: 'shipped' }) });
  check('78. PATCH status to shipped works', r.status === 200 && r.json?.order?.status === 'shipped');
  r = await api(`/api/orders/${payOrderId}/status`, { method: 'PATCH', body: JSON.stringify({ status: 'bogus' }) });
  check('79. PATCH invalid status -> 400', r.status === 400);
  r = await api('/api/orders/ord-does-not-exist/status', { method: 'PATCH', body: JSON.stringify({ status: 'shipped' }) });
  check('80. PATCH unknown order -> 404', r.status === 404);
  const savedCookie = cookie;
  cookie = '';
  r = await api(`/api/orders/${payOrderId}/status`, { method: 'PATCH', body: JSON.stringify({ status: 'delivered' }) });
  check('81. PATCH without login -> 401', r.status === 401);
  cookie = savedCookie;

  // --- 4. Abandoned order: one reminder max, then close ----------------------------------
  await dm('buy-aband-1', 'I want to order the classic black abaya');
  replies = await dm('buy-aband-1', 'Sara Test');
  check('82. abandoned: order start + name work', replies.join('\n').includes('phone number'));
  const draftRow = dbGet('SELECT value FROM context_kv WHERE key = ?', 'ig:order:draft:buy-aband-1');
  check('83. abandoned: draft lives in the context store (SQLite backend)', !!draftRow);
  const draftJson = JSON.parse(draftRow.value);
  draftJson.updatedAt = new Date(Date.now() - 40 * 60 * 1000).toISOString();
  dbRun('UPDATE context_kv SET value = ? WHERE key = ?', JSON.stringify(draftJson), 'ig:order:draft:buy-aband-1');
  await sleep(6000); // sweep runs every 2s: reminder, then close
  const reminded = outboundFor('buy-aband-1').filter((m) => /Still there/i.test(m.text ?? ''));
  check('84. abandoned: exactly one gentle reminder sent',
    reminded.length === 1);
  check('85. abandoned: draft closed after the reminder (no silent drop, no second reminder)',
    draftFor('buy-aband-1') === null);
  replies = await dm('buy-aband-1', '+966500000051');
  check('86. abandoned: after close, the order does not continue',
    !replies.join('\n').includes('Which city') && !/تم استلام طلبك|Order received|Commande reçue/.test(replies.join('\n')));

  // --- 5. Order via photo (vision) and via voice note --------------------------------------
  replies = await dmAttach('buy-photo-1', [{ type: 'image', payload: { url: `${STUB_BASE}/fake-image.jpg` } }]);
  check('87. photo order: vision identifies the Classic Black Abaya', /Classic Black Abaya/i.test(replies.join('\n')));
  const photoMsg = dbGet(
    "SELECT text FROM messages WHERE conversation_id = ? AND direction = 'inbound' ORDER BY id DESC LIMIT 1", 'buy-photo-1',
  );
  check('88. photo order: stored message text starts with [photo]', (photoMsg?.text ?? '').startsWith('[photo]'));
  replies = await dm('buy-photo-1', 'I want to order it');
  check('89. photo order: "I want to order it" asks for the name', replies.join('\n').includes('full name'));
  await dm('buy-photo-1', 'Sara Test');
  await dm('buy-photo-1', '+966500000061');
  await dm('buy-photo-1', 'Riyadh');
  replies = await dm('buy-photo-1', 'M');
  check('90. photo order: order completes', /تم استلام طلبك|Order received|Commande reçue/.test(replies.join('\n')));
  orders = await ordersFor('buy-photo-1');
  check('91. photo order: the ordered product is the one from the photo',
    orders.length === 1 && orders[0].productId === 'abaya-classic-black');

  replies = await dmAttach('buy-voice-1', [{ type: 'audio', payload: { url: `${STUB_BASE}/fake-audio.mp3` } }]);
  check('92. voice order: transcription starts the order (asks for the name)',
    replies.join('\n').includes('full name'));
  await dm('buy-voice-1', 'Sara Test');
  await dm('buy-voice-1', '+966500000062');
  await dm('buy-voice-1', 'Riyadh');
  replies = await dm('buy-voice-1', 'M');
  check('93. voice order: order completes', /تم استلام طلبك|Order received|Commande reçue/.test(replies.join('\n')));
  orders = await ordersFor('buy-voice-1');
  check('94. voice order: the ordered product is the Classic Black Abaya',
    orders.length === 1 && orders[0].productId === 'abaya-classic-black');

  // --- 5. Change product mid-order ---------------------------------------------------------
  await dm('buy-prod-1', 'I want to order the classic black abaya');
  await dm('buy-prod-1', 'Sara Test');
  replies = await dm('buy-prod-1', 'change product to embroidered');
  check('95. change product mid-order: product changed, phone question re-asked',
    /phone number|الجوال/i.test(replies.join('\n')));
  await dm('buy-prod-1', '+966500000063');
  await dm('buy-prod-1', 'Riyadh');
  replies = await dm('buy-prod-1', 'S');
  check('96. change product mid-order: order completes', /تم استلام طلبك|Order received|Commande reçue/.test(replies.join('\n')));
  orders = await ordersFor('buy-prod-1');
  check('97. change product mid-order: the ordered product is the Embroidered Abaya',
    orders.length === 1 && /Embroidered/i.test(orders[0].productName ?? ''));
} catch (err) {
  console.error('Test error:', err);
  failed = true;
} finally {
  try { process.kill(-server.pid, 'SIGTERM'); } catch { /* group already dead */ }
  server.kill('SIGTERM');
  stub.close();
  try { if (dbConn) dbConn.close(); } catch { /* ignore */ }
  for (const f of [STORE_FILE, DB_FILE, DB_FILE + '-wal', DB_FILE + '-shm']) { try { fs.unlinkSync(f); } catch { /* ignore */ } }
}
console.log(`\n${failed ? '❌ SOME BUYING TESTS FAILED' : '✅ ALL BUYING TESTS PASSED'} (${checks} checks)`);
process.exit(failed ? 1 : 0);
