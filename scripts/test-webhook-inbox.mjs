#!/usr/bin/env node
/**
 * Test the webhook inbox (ack-then-crash hole, closed).
 *
 * The server must save every raw webhook body to the webhook_events
 * table BEFORE returning 200 to Meta, then process from the saved
 * record. If it crashes between the ack and the processing, the event
 * stays in received/processing status and the startup recovery job
 * re-processes it (mid dedup: never double-store or double-reply).
 * A processing failure retries from the saved record with backoff,
 * max 3 attempts, then the event is marked failed and the sender is
 * flagged for the human queue.
 *
 * Two server boots share one throwaway DB so the restart path is real:
 *   Phase A: boot #1, send a normal DM -> its row is status done.
 *   Phase B: kill boot #1, insert three pending rows directly into
 *     the DB while the server is DOWN, boot #2 on the same DB:
 *     - R2 valid DM (cust-recover-1)  -> recovered: stored + 1 reply, done
 *     - R3 valid JSON, bad timestamp  -> throws on every attempt: 3
 *       attempts, then failed + human-queue item for cust-retry-1
 *     - R4 malformed JSON             -> can never parse: failed at once
 *       (attempts 1, no retries — retrying could never succeed)
 *
 * Pass = every check prints PASS. Run: npm run test:inbox
 * LOG_ONLY stays true throughout — no real Instagram DM is ever sent.
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const SECRET = 'test-secret';
const IG_SECRET = 'ig-test-secret';
const VERIFY_TOKEN = 'test-token';
const root = path.dirname(fileURLToPath(import.meta.url)) + '/..';
const STORE_FILE = `/tmp/ig-inbox-store-${process.pid}.json`;
const DB_FILE = `/tmp/ig-inbox-db-${process.pid}.db`;
for (const f of [STORE_FILE, DB_FILE]) { try { fs.unlinkSync(f); } catch { /* fresh */ } }

function sign(body, secret = SECRET) {
  return 'sha256=' + crypto.createHmac('sha256', secret).update(body).digest('hex');
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = false;
let checks = 0;
const check = (name, ok) => { checks++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`); if (!ok) failed = true; };

const dmPayload = (mid, sender, text, timestamp = Date.now()) => ({
  object: 'instagram',
  entry: [{ id: '12345', time: Date.now(), messaging: [{ sender: { id: sender }, recipient: { id: '999' }, timestamp, message: { mid, text } }] }],
});

function startServer() {
  const port = 3100 + Math.floor(Math.random() * 800);
  const server = spawn('npx', ['tsx', 'src/index.ts'], {
    cwd: root,
    detached: true,
    env: { ...process.env, PORT: String(port), APP_SECRET: SECRET, IG_APP_SECRET: IG_SECRET, VERIFY_TOKEN, LOG_ONLY: 'true', REPLY_DEBOUNCE_MS: '500', AGENT_MODE: 'rules', FLOOD_MAX_PER_MIN: '1000', OPENAI_API_KEY: '', IG_ID: '999', STORE_DATA_FILE: STORE_FILE, DB_PATH: DB_FILE },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const state = { server, base: `http://localhost:${port}`, logs: '' };
  server.stdout.on('data', (d) => { state.logs += d.toString(); process.stdout.write(d); });
  server.stderr.on('data', (d) => { state.logs += d.toString(); process.stderr.write(d); });
  return state;
}
async function waitListening(state) {
  for (let i = 0; i < 30; i++) { if (state.logs.includes('listening')) return true; await sleep(500); }
  return false;
}
function killServer(state) {
  try { process.kill(-state.server.pid, 'SIGTERM'); } catch { /* group already dead */ }
  state.server.kill('SIGTERM');
}
async function postWebhook(base, payload, secret = SECRET) {
  const body = JSON.stringify(payload);
  const res = await fetch(`${base}/webhook`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': sign(body, secret) },
    body,
  });
  return { status: res.status, text: await res.text() };
}
function dbRow(sql, ...params) {
  const d = new DatabaseSync(DB_FILE);
  try { return d.prepare(sql).get(...params) ?? null; }
  finally { d.close(); }
}
function dbAll(sql, ...params) {
  const d = new DatabaseSync(DB_FILE);
  try { return d.prepare(sql).all(...params); }
  finally { d.close(); }
}
function dbRun(sql, ...params) {
  const d = new DatabaseSync(DB_FILE);
  try { return Number(d.prepare(sql).run(...params).lastInsertRowid); }
  finally { d.close(); }
}

let boot1 = null;
let boot2 = null;
try {
  // --- Phase A: boot #1, normal DM -> row saved, then done.
  boot1 = startServer();
  check('1. boot #1 listening', await waitListening(boot1));
  const w = await postWebhook(boot1.base, dmPayload('mid-inbox-1', 'cust-inbox-1', 'بكام العباية الكلاسيك؟'));
  check('2. Phase A: DM -> 200 EVENT_RECEIVED', w.status === 200 && w.text === 'EVENT_RECEIVED');
  await sleep(4000); // debounce (500ms detect) + reply + inbox marking
  check('3. Phase A: price reply logged (620 SAR)', boot1.logs.includes('[reply] To cust-inbox-1:') && boot1.logs.includes('620'));
  const rowA = dbRow("SELECT * FROM webhook_events WHERE raw_json LIKE '%mid-inbox-1%'");
  check('4. Phase A: inbox row exists, status done, attempts 1, raw holds the mid',
    !!rowA && rowA.status === 'done' && rowA.attempts === 1 && (rowA.raw_json ?? '').includes('mid-inbox-1'));

  // --- Kill boot #1, plant three pending rows while the server is DOWN.
  killServer(boot1);
  boot1 = null;
  await sleep(1000);
  const rowR2 = dbRun(
    'INSERT INTO webhook_events(raw_json, status, attempts, created_at) VALUES (?, ?, ?, ?)',
    JSON.stringify(dmPayload('mid-inbox-recover-1', 'cust-recover-1', 'بكام العباية الكلاسيك؟')),
    'received', 0, new Date().toISOString(),
  );
  const rowR3 = dbRun(
    'INSERT INTO webhook_events(raw_json, status, attempts, created_at) VALUES (?, ?, ?, ?)',
    JSON.stringify(dmPayload('mid-inbox-retry-1', 'cust-retry-1', 'hello', 'not-a-time')),
    'received', 0, new Date().toISOString(),
  );
  const rowR4 = dbRun(
    'INSERT INTO webhook_events(raw_json, status, attempts, created_at) VALUES (?, ?, ?, ?)',
    'this is not json{{', 'received', 0, new Date().toISOString(),
  );
  check('5. planted 3 pending rows while down (valid / bad-timestamp / malformed)',
    rowR2 > 0 && rowR3 > 0 && rowR4 > 0);

  // --- Phase B: boot #2 on the SAME DB — recovery runs at startup.
  boot2 = startServer();
  check('6. boot #2 listening', await waitListening(boot2));
  // R3 needs ~3s (attempt 1 -> 1s -> attempt 2 -> 2s -> attempt 3 fails).
  await sleep(9000);
  check('7. recovery: valid pending DM was processed ([inbox] logged)',
    boot2.logs.includes('[inbox] From cust-recover-1:'));
  check('8. recovery: valid pending DM got exactly 1 reply (620 SAR, no double-reply)',
    boot2.logs.split('[reply] To cust-recover-1:').length - 1 === 1 && boot2.logs.includes('620'));
  const r2 = dbRow('SELECT * FROM webhook_events WHERE id = ?', rowR2);
  check('9. recovery: valid row now done, attempts 1',
    !!r2 && r2.status === 'done' && r2.attempts === 1);
  const stored = dbRow('SELECT * FROM messages WHERE external_id = ?', 'mid-inbox-recover-1');
  check('10. recovery: recovered DM stored once in messages (dedup held)',
    !!stored && stored.direction === 'inbound');
  const r3 = dbRow('SELECT * FROM webhook_events WHERE id = ?', rowR3);
  check('11. retry: bad-timestamp row failed after exactly 3 attempts',
    !!r3 && r3.status === 'failed' && r3.attempts === 3);
  const flagged = dbRow("SELECT * FROM human_queue WHERE sender = ? AND status = 'open'", 'cust-retry-1');
  check('12. retry: sender flagged for the human queue after final failure',
    !!flagged && (flagged.reason ?? '').includes('3 attempts'));
  const r4 = dbRow('SELECT * FROM webhook_events WHERE id = ?', rowR4);
  check('13. malformed: unparseable row failed at once (attempts 1, no pointless retries)',
    !!r4 && r4.status === 'failed' && r4.attempts === 1);
  const rowA2 = dbRow("SELECT * FROM webhook_events WHERE raw_json LIKE '%mid-inbox-1%'");
  check('14. Phase A row still done after restart (recovery did not re-process it)',
    !!rowA2 && rowA2.status === 'done' && rowA2.attempts === 1);
  const total = dbRow('SELECT COUNT(*) AS n FROM webhook_events');
  check('15. exactly 4 inbox rows total (1 live + 3 planted, no duplicates)',
    Number(total?.n ?? -1) === 4);
} catch (err) {
  console.error('Test error:', err);
  failed = true;
} finally {
  if (boot1) killServer(boot1);
  if (boot2) killServer(boot2);
  await sleep(500);
  for (const f of [STORE_FILE, DB_FILE, DB_FILE + '-wal', DB_FILE + '-shm']) { try { fs.unlinkSync(f); } catch { /* ignore */ } }
}
console.log(`\n${failed ? '❌ SOME INBOX TESTS FAILED' : '✅ ALL INBOX TESTS PASSED'} (${checks} checks)`);
process.exit(failed ? 1 : 0);
