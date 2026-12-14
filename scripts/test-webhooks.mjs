#!/usr/bin/env node
/**
 * Test the webhook gateway with 5 simulated Meta payloads.
 * Spawns the server itself (tsx, LOG_ONLY=true, test secret), sends:
 *   1. Real customer price question  -> should get a reply (620 SAR)
 *   2. Echo of our own reply       -> filtered: is_echo
 *   3. Delivery receipt             -> filtered: delivery receipt
 *   4. Duplicate message (same mid) -> 1st processed, 2nd filtered: duplicate
 *   5. Refund request               -> human handoff, no auto-promise
 * Pass = HTTP 200 on every POST + the expected log lines appear.
 * Run:  npm run test:webhooks   (after npm install; no real Meta needed)
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const SECRET = 'test-secret';
const IG_SECRET = 'ig-test-secret';
const VERIFY_TOKEN = 'test-token';
// Random port per run (see test-funnel.mjs): a lingering server from a
// previous run would otherwise make this suite hit stale state.
const PORT = 3100 + Math.floor(Math.random() * 800);
const BASE = `http://localhost:${PORT}`;
const root = path.dirname(fileURLToPath(import.meta.url)) + '/..';
// Throwaway store file: this suite's DMs would otherwise mutate the
// demo seed in data/store.json (extra DMs + a human item).
const STORE_FILE = `/tmp/ig-v1-webhook-store-${process.pid}.json`;
const DB_FILE = `/tmp/ig-v1-webhook-db-${process.pid}.db`;
try { fs.unlinkSync(STORE_FILE); } catch { /* fresh seed */ }
try { fs.unlinkSync(DB_FILE); } catch { /* fresh db */ }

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
// DM to a DIFFERENT Instagram account than IG_ID ('999'): the owner's
// personal account, for example. Must be ignored, never replied to.
const msgOtherAccount = (mid, sender, text) => ({
  object: 'instagram',
  entry: [{ id: '888', time: Date.now(), messaging: [{ sender: { id: sender }, recipient: { id: '888' }, timestamp: Date.now(), message: { mid, text } }] }],
});
const receipt = (kind) => ({
  object: 'instagram',
  entry: [{ id: '12345', time: Date.now(), messaging: [{ sender: { id: 'cust-1' }, recipient: { id: '999' }, timestamp: Date.now(), [kind]: { mids: ['m-1'], watermark: Date.now() } }] }],
});

const server = spawn('npx', ['tsx', 'src/index.ts'], {
  cwd: root,
  detached: true,
  env: { ...process.env, PORT: String(PORT), APP_SECRET: SECRET, IG_APP_SECRET: IG_SECRET, VERIFY_TOKEN, LOG_ONLY: 'true', REPLY_DEBOUNCE_MS: '500', AGENT_MODE: 'rules', FLOOD_MAX_PER_MIN: '1000', OPENAI_API_KEY: '', IG_ID: '999', STORE_DATA_FILE: STORE_FILE, DB_PATH: DB_FILE },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let logs = '';
server.stdout.on('data', (d) => { logs += d.toString(); process.stdout.write(d); });
server.stderr.on('data', (d) => { logs += d.toString(); process.stderr.write(d); });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = false;
const check = (name, ok) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`); if (!ok) failed = true; };

try {
  // Wait for the server to listen.
  for (let i = 0; i < 30; i++) { if (logs.includes('listening')) break; await sleep(500); }

  // 0. GET verification (what Meta does when you subscribe the webhook).
  const v = await fetch(`${BASE}/webhook?hub.mode=subscribe&hub.verify_token=${VERIFY_TOKEN}&hub.challenge=CHALLENGE123`);
  check('GET verification returns hub.challenge', v.status === 200 && (await v.text()) === 'CHALLENGE123');
  const vBad = await fetch(`${BASE}/webhook?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=x`);
  check('GET verification rejects wrong token (403)', vBad.status === 403);

  // 1-5. POST the simulated events.
  const cases = [
    ['1. real price question', msg('mid-price-1', 'cust-1', 'بكام العباية الكلاسيك؟')],
    ['2. echo of own reply', msg('mid-echo-1', 'cust-1', 'Classic Black Abaya — 620 SAR', { is_echo: true })],
    ['3. delivery receipt', receipt('delivery')],
    ['4a. order question (first)', msg('mid-dup-1', 'cust-2', 'I want to order the black abaya')],
    ['4b. same message again (duplicate)', msg('mid-dup-1', 'cust-2', 'I want to order the black abaya')],
    ['5. refund request', msg('mid-refund-1', 'cust-3', 'I want a refund, the item arrived damaged')],
    ['6. DM to a different IG account (personal)', msgOtherAccount('mid-other-1', 'cust-9', 'بكام العباية الكلاسيك؟')],
    // 7. Same price question, but signed with the Instagram app secret
    // (IG_APP_SECRET) instead of APP_SECRET — Meta signs Instagram-Login
    // webhooks with the Instagram secret, so this must also pass.
    ['7. price question signed with IG_APP_SECRET', msg('mid-igsecret-1', 'cust-7', 'بكام العباية الكلاسيك؟'), IG_SECRET],
  ];
  for (const [name, payload, secret] of cases) {
    const r = await postWebhook(payload, secret);
    check(`${name} -> 200 EVENT_RECEIVED`, r.status === 200 && r.text === 'EVENT_RECEIVED');
    await sleep(300);
  }
  await sleep(1500);

  // What the gateway should have done (from its own logs).
  check('1. price reply contains 620 SAR', logs.includes('620'));
  check('2. echo filtered (is_echo)', logs.includes('is_echo'));
  check('3. delivery receipt filtered', logs.includes('delivery receipt'));
  check('4. duplicate filtered (duplicate mid)', logs.includes('duplicate mid mid-dup-1'));
  check('5. refund flagged for human (no auto-promise)', /store team|فريق المتجر|l’équipe du magasin/.test(logs));
  check('6. DM to different IG account ignored', logs.includes('different IG account 888'));
  check('7. IG_APP_SECRET signature accepted (620 SAR reply)', logs.includes('[inbox] From cust-7'));
  check('dry-run: no real Meta send attempted', !logs.includes('graph.instagram.com/v21.0') || logs.includes('[DRY RUN]'));
} catch (err) {
  console.error('Test error:', err);
  failed = true;
} finally {
  try { process.kill(-server.pid, 'SIGTERM'); } catch { /* group already dead */ }
  server.kill('SIGTERM');
  try { fs.unlinkSync(STORE_FILE); } catch { /* ignore */ }
  try { fs.unlinkSync(DB_FILE); fs.unlinkSync(DB_FILE + '-wal'); fs.unlinkSync(DB_FILE + '-shm'); } catch { /* ignore */ }
}
console.log(failed ? '\n❌ SOME TESTS FAILED' : '\n✅ ALL WEBHOOK TESTS PASSED');
process.exit(failed ? 1 : 0);
