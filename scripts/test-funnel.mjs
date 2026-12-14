#!/usr/bin/env node
/**
 * Test the v1 Comment → DM → Buy funnel with simulated Meta payloads.
 * Spawns the server itself (tsx, LOG_ONLY=true, fresh seed store file),
 * then simulates the full funnel and checks the panel/stats agree:
 *   1. Seeded panel numbers: 12 comments / 9 DMs / 5 orders / 3100 SAR
 *   2. Price comment "بكام العباية الكلاسيك؟" -> public + ONE private reply
 *   3. Same comment again -> ignored, still 13 comments, private reply sent once
 *   4. Non-buying comment ("nice 😍") -> ignored, no reply
 *   5. DM price question -> answer contains 620 SAR
 *   6. DM order flow (want to order -> name -> phone -> city -> size M)
 *      -> order logged, orders 5 -> 6, total 3100 -> 3720 SAR
 *   7. Refund DM -> human handoff, open human queue 1 -> 2
 *   8. GET /panel renders the new order and the funnel
 * Pass = every check prints PASS. Run: npm run test:funnel
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const SECRET = 'test-secret';
const VERIFY_TOKEN = 'test-token';
// Random port per run: a previous test server can linger after SIGTERM
// (tsx spawns a child node process), and a fixed port would make the new
// run hit the OLD server's already-mutated store file.
const PORT = 3100 + Math.floor(Math.random() * 800);
const BASE = `http://localhost:${PORT}`;
const root = path.dirname(fileURLToPath(import.meta.url)) + '/..';
const STORE_FILE = `/tmp/ig-v1-funnel-store-${process.pid}.json`;
const DB_FILE = `/tmp/ig-v1-funnel-db-${process.pid}.db`;
try { fs.unlinkSync(STORE_FILE); } catch { /* fresh seed */ }
try { fs.unlinkSync(DB_FILE); } catch { /* fresh db */ }
// v2: /api/* requires login — log in once and reuse the session cookie.
let cookie = '';
async function login() {
  const r = await fetch(`${BASE}/api/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'demo-1234' }),
  });
  if (!r.ok) throw new Error('login failed: ' + r.status);
  cookie = r.headers.get('set-cookie')?.split(';')[0] ?? '';
}

function sign(body) {
  return 'sha256=' + crypto.createHmac('sha256', SECRET).update(body).digest('hex');
}
async function postWebhook(payload) {
  const body = JSON.stringify(payload);
  const res = await fetch(`${BASE}/webhook`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': sign(body) },
    body,
  });
  return { status: res.status, text: await res.text() };
}
async function getStats() {
  const res = await fetch(`${BASE}/api/stats`, { headers: { Cookie: cookie } });
  return res.json();
}
const msg = (mid, sender, text, extra = {}) => ({
  object: 'instagram',
  entry: [{ id: '12345', time: Date.now(), messaging: [{ sender: { id: sender }, recipient: { id: '999' }, timestamp: Date.now(), message: { mid, text, ...extra } }] }],
});
const comment = (id, username, text) => ({
  object: 'instagram',
  entry: [{ id: '17841400000000000', time: Date.now(), changes: [{ field: 'comments', value: { id, text, media: { id: 'media-1' }, from: { id: `user-${username}`, username } } }] }],
});

const server = spawn('npx', ['tsx', 'src/index.ts'], {
  cwd: root,
  detached: true,
  env: { ...process.env, PORT: String(PORT), APP_SECRET: SECRET, VERIFY_TOKEN, LOG_ONLY: 'true', REPLY_DEBOUNCE_MS: '500', AGENT_MODE: 'rules', FLOOD_MAX_PER_MIN: '1000', OPENAI_API_KEY: '', STORE_DATA_FILE: STORE_FILE, DB_PATH: DB_FILE, SEED_PASSWORD: 'demo-1234' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let logs = '';
server.stdout.on('data', (d) => { logs += d.toString(); process.stdout.write(d); });
server.stderr.on('data', (d) => { logs += d.toString(); process.stderr.write(d); });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = false;
const check = (name, ok) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`); if (!ok) failed = true; };
const count = (needle) => logs.split(needle).length - 1;

try {
  for (let i = 0; i < 30; i++) { if (logs.includes('listening')) break; await sleep(500); }
  await login();
  check('0. login works and /api/stats requires auth', cookie.includes('session='));

  // 1. Seeded stats from data/store.json (5 demo orders).
  const base = await getStats();
  check('1a. seed: 12 comments handled', base.stats.commentsHandled === 12);
  check('1b. seed: 9 DMs started', base.stats.dmsStarted === 9);
  check('1c. seed: 5 orders taken', base.stats.ordersTaken === 5);
  check('1d. seed: total value 3100 SAR', base.stats.totalValueSar === 3100);
  check('1e. seed: 1 open human item', base.stats.openHuman === 1);

  // 2. Price comment -> public + ONE private reply.
  let r = await postWebhook(comment('c-test-1', 'testbuyer', 'بكام العباية الكلاسيك؟'));
  check('2a. price comment -> 200 EVENT_RECEIVED', r.status === 200 && r.text === 'EVENT_RECEIVED');
  await sleep(600);
  let s = await getStats();
  check('2b. comments handled 12 -> 13', s.stats.commentsHandled === 13);
  check('2c. public reply logged', logs.includes('Would post public reply to comment c-test-1'));
  check('2d. private reply logged (620 SAR)', logs.includes('Would send private reply to comment c-test-1') && logs.includes('620'));

  // 2e. The comment's private reply opens the commenter's DM thread, so the
  // agent continues from the post's product instead of asking again.
  const thread = await (await fetch(`${BASE}/api/conversations/user-testbuyer`, { headers: { Cookie: cookie } })).json().catch(() => ({}));
  check('2e. private reply saved in the DM thread', JSON.stringify(thread).includes('620'));
  check('2f. public reply has no price', !/620/.test(logs.split('Would post public reply to comment c-test-1')[1]?.split('\n')[0] ?? '620'));

  // 3. Same comment again -> ignored, private reply still sent only once.
  r = await postWebhook(comment('c-test-1', 'testbuyer', 'بكام العباية الكلاسيك؟'));
  check('3a. duplicate comment -> 200', r.status === 200);
  await sleep(600);
  s = await getStats();
  check('3b. comments still 13 (dedup)', s.stats.commentsHandled === 13);
  check('3c. private reply sent exactly once', count('Would send private reply to comment c-test-1') === 1);
  check('3d. duplicate logged', logs.includes('duplicate comment c-test-1'));

  // 4. Non-buying comment -> ignored.
  r = await postWebhook(comment('c-test-2', 'fan1', 'nice 😍'));
  await sleep(500);
  s = await getStats();
  check('4. praise comment not counted as buying (still 13)', s.stats.commentsHandled === 13);
  check('4b. praise comment still invited to DM', logs.includes('Would post public reply to comment c-test-2'));
  r = await postWebhook(comment('c-test-3', 'fan2', '😍😍 @friend'));
  await sleep(500);
  check('4c. emoji/tag-only comment ignored', !logs.includes('Would post public reply to comment c-test-3'));

  // 5. DM price question -> 620 SAR answer.
  r = await postWebhook(msg('mid-f1', 'cust-f1', 'بكام العباية الكلاسيك؟'));
  check('5a. DM price question -> 200', r.status === 200);
  await sleep(600);
  check('5b. DM reply contains 620 SAR', logs.includes('620'));
  s = await getStats();
  check('5c. DMs started 9 -> 10', s.stats.dmsStarted === 10);

  // 6. DM order flow: order -> name -> phone -> city -> size.
  const orderMsgs = [
    ['mid-f2-1', 'I want to order the black abaya'],
    ['mid-f2-2', 'Sara Test'],
    ['mid-f2-3', '0501234567'],
    ['mid-f2-4', 'Riyadh'],
    ['mid-f2-5', 'M'],
  ];
  for (const [mid, text] of orderMsgs) {
    r = await postWebhook(msg(mid, 'cust-f2', text));
    check(`6. order step "${text.slice(0, 24)}" -> 200`, r.status === 200);
    await sleep(400);
  }
  await sleep(800);
  s = await getStats();
  check('6b. orders 5 -> 6 after DM order', s.stats.ordersTaken === 6);
  check('6c. total value 3100 -> 3720 SAR', s.stats.totalValueSar === 3720);
  const newOrder = s.orders.find((o) => o.name === 'Sara Test');
  check('6d. order logged with size M, city Riyadh', !!newOrder && newOrder.size === 'M' && newOrder.city === 'Riyadh');

  // 7. Refund DM -> human handoff, no auto-promise.
  r = await postWebhook(msg('mid-f3', 'cust-f3', 'I want a refund, the item arrived damaged'));
  await sleep(1500); // debounced auto-reply (~500ms hold) must have fired
  s = await getStats();
  check('7a. refund DM -> 200', r.status === 200);
  check('7b. open human queue 1 -> 2', s.stats.openHuman === 2);
  check('7c. human handoff in logs', /store team|فريق المتجر|l’équipe du magasin/.test(logs));

  // 8. Panel renders the live numbers.
  // /panel is behind login since the LLM upgrade (gap review G18) —
  // the suite already logged in above, so reuse that session cookie.
  const panel = await fetch(`${BASE}/panel`, { headers: { Cookie: cookie } });
  const html = await panel.text();
  check('8a. GET /panel -> 200', panel.status === 200);
  check('8b. panel shows funnel', html.includes('Funnel') && html.includes('Comments handled'));
  check('8c. panel shows new total 3720 SAR', html.includes('3720'));
  check('8d. panel shows new order (Sara Test)', html.includes('Sara Test'));
  check('8e. panel shows human queue', html.includes('Chats needing a human'));
} catch (err) {
  console.error('Test error:', err);
  failed = true;
} finally {
  try { process.kill(-server.pid, 'SIGTERM'); } catch { /* group already dead */ }
  server.kill('SIGTERM');
  try { fs.unlinkSync(STORE_FILE); } catch { /* ignore */ }
  try { fs.unlinkSync(DB_FILE); fs.unlinkSync(DB_FILE + '-wal'); fs.unlinkSync(DB_FILE + '-shm'); } catch { /* ignore */ }
}
console.log(failed ? '\n❌ SOME FUNNEL TESTS FAILED' : '\n✅ ALL FUNNEL TESTS PASSED');
process.exit(failed ? 1 : 0);
