#!/usr/bin/env node
/**
 * Replays a REAL test chat (Algeria, Dec 2026) that exposed bugs, plus the
 * language rules. Runs the real server (LOG_ONLY) with STORE_PACK=demo-dz.
 *
 * Bugs this guards against:
 *   - replies in two languages at once (Arabic + English) → ONE language
 *   - a shared post sent the chat to a human mid-order → order continues
 *   - Saudi payment methods (Mada, Apple Pay) shown to an Algerian store
 *   - "done" then "??" after an order → polite answer, no "write I want to order"
 *   - "i zqnt to annule" (typo + French) was not seen as a cancel → asks, then cancels
 *   - store setup lost when the free server sleeps → loaded from stores/demo-dz.json
 *
 * Run: npm run test:realchat
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const SECRET = 'test-secret';
const VERIFY_TOKEN = 'test-token';
const PORT = 4100 + Math.floor(Math.random() * 800);
const BASE = `http://localhost:${PORT}`;
const root = path.dirname(fileURLToPath(import.meta.url)) + '/..';
const DB_FILE = `/tmp/ig-realchat-db-${process.pid}.db`;
const STORE_FILE = `/tmp/ig-realchat-store-${process.pid}.json`;
for (const f of [DB_FILE, STORE_FILE]) { try { fs.unlinkSync(f); } catch { /* fresh */ } }

const sign = (body) => 'sha256=' + crypto.createHmac('sha256', SECRET).update(body).digest('hex');
let midSeq = 0;
async function post(sender, message) {
  const body = JSON.stringify({
    object: 'instagram',
    entry: [{ id: '999', time: Date.now(), messaging: [{ sender: { id: sender }, recipient: { id: '999' }, timestamp: Date.now(), message: { mid: `mid-rc-${++midSeq}`, ...message } }] }],
  });
  const res = await fetch(`${BASE}/webhook`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': sign(body) }, body });
  return res.status;
}

const server = spawn('npx', ['tsx', 'src/index.ts'], {
  cwd: root,
  detached: true,
  env: {
    ...process.env, PORT: String(PORT), APP_SECRET: SECRET, VERIFY_TOKEN, LOG_ONLY: 'true', REPLY_DEBOUNCE_MS: '500', AGENT_MODE: 'rules', FLOOD_MAX_PER_MIN: '1000',
    OPENAI_API_KEY: '', LLM_API_KEY: '', IG_ID: '999', DB_PATH: DB_FILE, STORE_DATA_FILE: STORE_FILE,
    SEED_DEMO: 'false', STORE_PACK: 'demo-dz',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let logs = '';
server.stdout.on("data", (d) => { logs += d.toString(); });
server.stderr.on('data', (d) => { logs += d.toString(); });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = false;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !detail ? '' : `\n      got: ${detail}`}`);
  if (!ok) failed = true;
};

/** Send one DM and return the reply text(s) sent back to that sender. */
async function dm(sender, text, waitMs = 1400) {
  const mark = logs.length;
  await post(sender, { text });
  await sleep(waitMs);
  return replies(mark, sender);
}
async function share(sender, waitMs = 1400) {
  const mark = logs.length;
  await post(sender, { attachments: [{ type: 'share', payload: { url: 'https://www.instagram.com/p/abc/' } }] });
  await sleep(waitMs);
  return replies(mark, sender);
}
function replies(mark, sender) {
  const out = [];
  const re = new RegExp(`\\[reply\\] To ${sender}: (".*")`, 'g');
  for (const m of logs.slice(mark).matchAll(re)) out.push(JSON.parse(m[1]));
  return out.join('\n');
}
const ARABIC = /[؀-ۿ]/;

try {
  for (let i = 0; i < 40; i++) { if (logs.includes('listening')) break; await sleep(500); }
  check('0. store pack demo-dz loaded at boot', /\[pack\] Loaded store pack "demo-dz"/.test(logs));

  // --- The real chat, in French (the customer is Algerian) -----------------
  const S = 'cust-dz-1';
  let r = await dm(S, 'bonjour, je veux commander l’abaya noire');
  check('1. French order start → French, asks the full name', /nom complet/i.test(r) && !ARABIC.test(r), r);
  check('1b. Algerian price in DZD (not 620)', /6500 DZD/.test(r), r);
  r = await dm(S, 'Tarek Dadda');
  check('2. name (neutral text) keeps French → asks the phone', /téléphone/i.test(r) && !ARABIC.test(r), r);
  r = await dm(S, '0564784502');
  check('3. Algerian phone accepted → asks the city (Oran in examples)', /Dans quelle ville/.test(r) && /Oran/.test(r), r);
  {
    // Instagram adds its own "WhatsApp" card (type template) after a typed phone number.
    const mark = logs.length;
    await post(S, { attachments: [{ type: 'template', payload: { generic: { elements: [{ title: 'WhatsApp' }] } } }] });
    await sleep(1400);
    check('3b. Instagram auto card after the phone → ignored: no reply, no human flag',
      replies(mark, S) === '' && /Instagram auto card \(template\)/.test(logs.slice(mark)) && !/Unsupported attachment/.test(logs.slice(mark)), logs.slice(mark));
  }
  r = await share(S);
  check('4. shared post mid-order → re-asks the city, no human hand-off', /Dans quelle ville/.test(r) && !/équipe|personne du magasin/.test(r), r);
  check('4b. shared post not flagged as unsupported', !new RegExp(`Unsupported attachment \\(share\\) from ${S}`).test(logs));
  r = await dm(S, 'oran');
  check('5. city → asks the size', /Quelle taille/.test(r), r);
  r = await dm(S, 'M');
  check('6. order confirmed in French', /Commande reçue/.test(r), r);
  check('6b. no English duplicate line, product named once', !/Order received/.test(r) && (r.match(/Abaya noire classique/g) ?? []).length === 1, r);
  check('6c. no Saudi payment methods for Algeria', !/Mada|Apple Pay/i.test(r), r);
  r = await dm(S, 'done');
  check('7. "done" after the order → "your order is saved", not "write I want to order"', /commande est enregistrée/i.test(r) && !/je veux commander/.test(r), r);
  r = await dm(S, '??');
  check('8. "??" after the order → order status, no hand-off', /Commande reçue|commande/i.test(r) && !/équipe/.test(r), r);
  r = await dm(S, 'i zqnt to annule');
  check('9. typo cancel "i zqnt to annule" → asks to confirm', /Voulez-vous annuler/.test(r), r);
  check('9b. nothing cancelled yet', !/\[cancel\] Order .* for cust-dz-1/.test(logs));
  r = await dm(S, 'oui');
  check('10. "oui" → order cancelled', /annulée/.test(r) && /\[cancel\] Order .* for cust-dz-1 cancelled/.test(logs), r);

  // --- Language rules --------------------------------------------------------
  r = await dm('cust-ar-1', 'السلام عليكم');
  check('11. Arabic greeting → Arabic only, store name from the pack', ARABIC.test(r) && /Lumière Boutique/.test(r) && !/Welcome/.test(r), r);
  r = await dm('cust-dz-2', 'chhal l pyjama');
  check('12. Darija in Latin letters ("chhal") → Arabic reply with the price', ARABIC.test(r) && /3200/.test(r), r);
  r = await dm('cust-en-1', 'hi');
  check('13. English greeting → English only', /Welcome to Lumière Boutique/.test(r) && !/أهلاً|Bienvenue/.test(r), r);
  r = await dm('cust-en-1', 'how much is the satin set?');
  check('14. English price question → English product card', /Satin Set/.test(r) && /4800 DZD/.test(r) && !ARABIC.test(r.split('\n').slice(0, 2).join(' ')), r);

  // --- Clear cancel still acts at once, and a no keeps the order -----------
  const K = 'cust-en-2';
  await dm(K, 'I want to order the winter pyjamas');
  await dm(K, 'Sara Ahmed');
  await dm(K, '+213 661 23 45 67');
  await dm(K, 'Algiers');
  r = await dm(K, 'L');
  check('15. English order placed', /Order received/.test(r), r);
  r = await dm(K, 'cancle it');
  check('16. typo "cancle it" → asks to confirm', /Do you want to cancel/.test(r), r);
  r = await dm(K, 'no');
  check('17. "no" keeps the order', /still active/.test(r) && !/\[cancel\] Order .* for cust-en-2/.test(logs), r);
  r = await dm(K, 'cancel my order');
  check('18. clear "cancel my order" cancels at once', /has been cancelled/.test(r), r);
} catch (err) {
  console.error('Test error:', err);
  failed = true;
} finally {
  try { process.kill(-server.pid, 'SIGTERM'); } catch { /* already dead */ }
  for (const f of [DB_FILE, STORE_FILE]) { try { fs.unlinkSync(f); } catch { /* gone */ } }
}
console.log(failed ? '\n❌ SOME REAL-CHAT TESTS FAILED' : '\n✅ ALL REAL-CHAT TESTS PASSED');
process.exit(failed ? 1 : 0);
