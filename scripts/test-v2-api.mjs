#!/usr/bin/env node
/**
 * Test the v2 backend: auth, conversations/messages, modes, comments,
 * products, orders, store info, sources, agent stop/start, test mode,
 * human reply composer (+ 24h window), Meta OAuth start, the
 * hybrid live-merge on GET /api/conversations/:id (stub Meta server),
 * and Instagram token auto-refresh + manual refresh (stub refresh
 * endpoint). Spawns the server itself (tsx, LOG_ONLY=true, temp DB +
 * temp store file). Pass = every check prints PASS. Run: npm run test:v2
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
const PASSWORD = 'v2-test-pass';
const PORT = 3100 + Math.floor(Math.random() * 800);
const BASE = `http://localhost:${PORT}`;
const root = path.dirname(fileURLToPath(import.meta.url)) + '/..';
const STORE_FILE = `/tmp/ig-v2-store-${process.pid}.json`;
const DB_FILE = `/tmp/ig-v2-db-${process.pid}.db`;
for (const f of [STORE_FILE, DB_FILE]) { try { fs.unlinkSync(f); } catch { /* fresh */ } }

// --- Stub Meta Graph API (live-merge + token refresh): /me/conversations,
// thread messages, /refresh_access_token (no version prefix, like Meta).
let refreshCalls = 0;
const stub = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://stub');
  res.setHeader('Content-Type', 'application/json');
  if (url.pathname === '/refresh_access_token') {
    if (url.searchParams.get('grant_type') !== 'ig_refresh_token') {
      res.statusCode = 400;
      res.end(JSON.stringify({ error: { message: 'Invalid grant_type', type: 'OAuthException', code: 100 } }));
      return;
    }
    if (url.searchParams.get('access_token') === 'revoked-token') {
      res.statusCode = 400;
      res.end(JSON.stringify({ error: { message: 'Error validating access token: Session has expired on Sunday', type: 'OAuthException', code: 190, fbtrace_id: 'test' } }));
      return;
    }
    refreshCalls++;
    res.end(JSON.stringify({ access_token: `refreshed-token-${refreshCalls}`, token_type: 'bearer', expires_in: 5184000 }));
    return;
  }
  if (url.pathname === '/v21.0/me/conversations') {
    res.end(JSON.stringify({ data: [
      { id: 'thread-1', participants: { data: [{ id: '999' }, { id: 'cust-live-1' }] } },
    ] }));
    return;
  }
  if (url.pathname === '/v21.0/thread-1/messages') {
    res.end(JSON.stringify({ data: [
      { id: 'mid-live-1', created_time: '2026-12-08T21:00:00+0000', from: { id: 'cust-live-1' }, message: 'Live message from Meta' },
      { id: 'mid-live-2', created_time: '2026-12-08T21:01:00+0000', from: { id: '999' }, message: 'Owner reply from phone app' },
    ] }));
    return;
  }
  res.statusCode = 404;
  res.end(JSON.stringify({ error: 'not found in stub' }));
});
await new Promise((r) => stub.listen(0, '127.0.0.1', r));
const STUB_BASE = `http://127.0.0.1:${stub.address().port}`;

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
const msg = (mid, sender, text) => ({
  object: 'instagram',
  entry: [{ id: '12345', time: Date.now(), messaging: [{ sender: { id: sender }, recipient: { id: '999' }, timestamp: Date.now(), message: { mid, text } }] }],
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
    IG_APP_ID: 'test-app-id', VERIFY_TOKEN, LOG_ONLY: 'true', REPLY_DEBOUNCE_MS: '500', AGENT_MODE: 'rules', FLOOD_MAX_PER_MIN: '1000', OPENAI_API_KEY: '',
    IG_ID: '999', PAGE_ACCESS_TOKEN: 'test-page-token', STORE_DATA_FILE: STORE_FILE,
    DB_PATH: DB_FILE, SEED_PASSWORD: PASSWORD, SESSION_SECRET: 'test-session-secret',
    TOKEN_ENC_KEY: ENC_KEY, META_GRAPH_BASE: STUB_BASE,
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

// --- Token helpers (mirror src/crypto.ts: AES-256-GCM, 'enc:v1:' prefix).
const encToken = (plain) => {
  const key = Buffer.from(ENC_KEY, 'hex');
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return 'enc:v1:' + Buffer.concat([iv, cipher.getAuthTag(), ct]).toString('base64');
};
const decToken = (enc) => {
  if (!enc) return null;
  if (!enc.startsWith('enc:v1:')) return enc;
  const key = Buffer.from(ENC_KEY, 'hex');
  const buf = Buffer.from(enc.slice('enc:v1:'.length), 'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, buf.subarray(0, 12));
  decipher.setAuthTag(buf.subarray(12, 28));
  return Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]).toString('utf8');
};
const readStoreToken = () => {
  const d = new DatabaseSync(DB_FILE);
  const row = d.prepare('SELECT access_token_enc, token_expires_at, token_refreshed_at, connection_ready, readiness_note FROM stores WHERE id = ?').get('store-1');
  d.close();
  return row ? { token: decToken(row.access_token_enc), expiresAt: row.token_expires_at, refreshedAt: row.token_refreshed_at, ready: row.connection_ready, note: row.readiness_note } : null;
};
const setDbToken = ({ token, expiresAt, refreshedAt, ready = 1, note = null }) => {
  const d = new DatabaseSync(DB_FILE);
  d.prepare('UPDATE stores SET access_token_enc = ?, token_encrypted = 1, token_expires_at = ?, token_refreshed_at = ?, connection_ready = ?, readiness_note = ? WHERE id = ?')
    .run(encToken(token), expiresAt, refreshedAt, ready, note, 'store-1');
  d.close();
};
const daysFromNow = (days) => new Date(Date.now() + days * 86400000).toISOString();
const daysAgo = (days) => new Date(Date.now() - days * 86400000).toISOString();

try {
  for (let i = 0; i < 30; i++) { if (logs.includes('listening')) break; await sleep(500); }

  // --- Auth.
  let r = await api('/api/stats');
  check('1. GET /api/stats without login -> 401', r.status === 401);
  r = await api('/api/conversations');
  check('2. GET /api/conversations without login -> 401', r.status === 401);
  r = await api('/auth/meta/instagram/start?format=json');
  check('3. GET /auth/meta/instagram/start without login -> 401', r.status === 401);
  r = await api('/api/auth/login', { method: 'POST', body: JSON.stringify({ password: 'wrong' }) });
  check('4. login with wrong password -> 401', r.status === 401);
  r = await api('/api/auth/login', { method: 'POST', body: JSON.stringify({ password: PASSWORD }) });
  check('5. login works + sets session cookie', r.status === 200 && !!r.setCookie?.includes('session=') && r.setCookie.includes('HttpOnly'));
  if (r.setCookie) cookie = r.setCookie.split(';')[0];
  r = await api('/api/auth/me');
  check('6. GET /api/auth/me returns store + user', r.status === 200 && r.json?.store?.name === 'Abaya Store — Demo' && r.json?.user?.name === 'Abaya Store — Demo');

  // --- Seeded reads.
  r = await api('/api/stats');
  check('7. stats seed: 12 comments / 9 DMs / 5 orders / 3100 SAR', r.status === 200 && r.json?.stats?.commentsHandled === 12 && r.json?.stats?.dmsStarted === 9 && r.json?.stats?.ordersTaken === 5 && r.json?.stats?.totalValueSar === 3100);
  r = await api('/api/conversations');
  check('8. GET /api/conversations -> 9 seeded conversations', r.status === 200 && Array.isArray(r.json?.conversations) && r.json.conversations.length === 9 && r.json.conversations[0].mode === 'ai');
  r = await api('/api/products');
  const originalProducts = r.json?.products ?? [];
  check('9. GET /api/products -> 6 products (3 abayas + 3 caftans)', r.status === 200 && originalProducts.length === 6);
  r = await api('/api/orders');
  check('10. GET /api/orders -> 5 orders, newest first', r.status === 200 && r.json?.orders?.length === 5 && r.json.orders[0].id === 'ord-seed-05');
  r = await api('/api/store-info');
  check('11. GET /api/store-info has delivery + payment', r.status === 200 && typeof r.json?.storeInfo?.delivery === 'string' && r.json.storeInfo.delivery.length > 0);
  r = await api('/api/sources');
  const sheets = r.json?.sources?.find((s) => s.type === 'google_sheets');
  const docs = r.json?.sources?.find((s) => s.type === 'documents');
  check('12. GET /api/sources honest: sheets needs_setup, recordsSynced null (not faked)', r.status === 200 && r.json?.sources?.length === 3 && sheets?.state === 'needs_setup' && sheets?.recordsSynced === null && docs?.state === 'ready');
  r = await api('/api/connections');
  const conn = r.json?.connections?.[0];
  check('13. GET /api/connections -> 1 Instagram connection, ready, both capabilities', r.status === 200 && r.json?.connections?.length === 1 && conn?.platform === 'instagram' && conn?.ready === true && conn?.readinessNote === null && conn?.capabilities?.length === 2);
  check('13b. Connection identity shows reality: no OAuth yet -> name is the store name, username is null (never the seeded test_n8n login name)', conn?.externalAccountName === 'Abaya Store — Demo' && conn?.metadata?.username === null);
  r = await api('/api/comments');
  check('14. GET /api/comments -> 12 seeded, real ai_replied statuses', r.status === 200 && r.json?.comments?.length === 12 && r.json.comments.every((c) => c.status === 'ai_replied') && r.json.comments[0].buyingIntent === true);

  // --- Products CRUD.
  r = await api('/api/products', { method: 'PUT', body: JSON.stringify({ products: [{ name: 'Bad', price: -5, currency: 'SAR' }] }) });
  check('15. PUT /api/products rejects bad price (400)', r.status === 400);
  r = await api('/api/products', { method: 'PUT', body: JSON.stringify({ products: [
    { id: 'p1', name: 'Test Abaya', price: 100, currency: 'SAR', sizes: ['M'] },
    { id: 'p2', name: 'Test Caftan', price: 200, currency: 'MAD', sizes: ['L'] },
  ] }) });
  check('16. PUT /api/products replaces list (2 products)', r.status === 200 && r.json?.products?.length === 2);
  r = await api('/api/products', { method: 'PUT', body: JSON.stringify({ products: originalProducts }) });
  check('17. PUT /api/products restores the 6 seeded products', r.status === 200 && r.json?.products?.length === 6);

  // --- Store info write.
  r = await api('/api/store-info', { method: 'PUT', body: JSON.stringify({ storeInfo: { delivery: 'Riyadh 24h', returns: '7 days', payment: 'COD', hours: '9-9', about: 'Test store' } }) });
  check('18. PUT /api/store-info persists', r.status === 200 && r.json?.storeInfo?.delivery === 'Riyadh 24h');
  r = await api('/api/store-info', { method: 'PUT', body: JSON.stringify({ storeInfo: { delivery: 'Saudi: 25 SAR (2-4 days)', returns: 'Handled by a human', payment: 'COD, Mada', hours: '', about: 'Demo' } }) });
  check('19. PUT /api/store-info restores seed values', r.status === 200);

  // --- Capability toggle.
  r = await api('/api/connections/conn-ig/capability', { method: 'PATCH', body: JSON.stringify({ capability: 'comments', enabled: false }) });
  check('20. PATCH capability comments=false persists', r.status === 200 && r.json?.connection?.capabilities?.find((c) => c.capability === 'comments')?.enabled === false);
  r = await api('/api/connections/conn-ig/capability', { method: 'PATCH', body: JSON.stringify({ capability: 'comments', enabled: true }) });
  check('21. PATCH capability comments=true restores', r.status === 200 && r.json?.connection?.capabilities?.find((c) => c.capability === 'comments')?.enabled === true);

  // --- Comment reply (human).
  r = await api('/api/connections/conn-ig/comments/c-seed-01/replies', { method: 'POST', body: JSON.stringify({ message: 'Hello from the store team!' }) });
  check('22. POST comment reply -> human_replied (LOG_ONLY, logged not sent)', r.status === 200 && r.json?.comment?.status === 'human_replied');
  r = await api('/api/comments');
  check('23. comment list shows human_replied after reply', r.json?.comments?.find((c) => c.id === 'c-seed-01')?.status === 'human_replied');
  r = await api('/api/connections/conn-ig/comments/nope/replies', { method: 'POST', body: JSON.stringify({ message: 'hi' }) });
  check('24. POST comment reply to unknown comment -> 404', r.status === 404);

  // --- Webhook DM creates a conversation with stored messages.
  let w = await postWebhook(msg('mid-api-1', 'cust-api-1', 'بكام العباية الكلاسيك؟'));
  check('25. webhook DM -> 200', w.status === 200);
  await sleep(600);
  r = await api('/api/conversations');
  const conv1 = r.json?.conversations?.find((c) => c.id === 'cust-api-1');
  check('26. webhook DM appears in GET /api/conversations', !!conv1 && (conv1.lastMessage ?? '').includes('620'));
  r = await api('/api/conversations/cust-api-1');
  const thread1 = r.json?.messages ?? [];
  check('27. thread has inbound + AI outbound stored', r.status === 200 && thread1.some((m) => m.direction === 'inbound' && m.authorType === 'customer') && thread1.some((m) => m.direction === 'outbound' && m.authorType === 'ai'));
  r = await api('/api/conversations/cust-api-1/contact');
  check('28. GET contact: name/platform/customFields empty/notes array', r.status === 200 && r.json?.platform === 'instagram' && Array.isArray(r.json?.customFields) && r.json.customFields.length === 0 && Array.isArray(r.json?.notes));

  // --- Mode: human pauses auto-reply, persists.
  r = await api('/api/conversations/cust-api-1/mode', { method: 'PATCH', body: JSON.stringify({ mode: 'human' }) });
  check('29. PATCH mode human -> 200', r.status === 200 && r.json?.conversation?.mode === 'human');
  r = await api('/api/conversations/cust-api-1');
  check('30. mode change persists on re-read', r.json?.conversation?.mode === 'human');
  const outboundBefore = (r.json?.messages ?? []).filter((m) => m.direction === 'outbound').length;
  w = await postWebhook(msg('mid-api-2', 'cust-api-1', 'What sizes?'));
  await sleep(600);
  r = await api('/api/conversations/cust-api-1');
  const outboundAfter = (r.json?.messages ?? []).filter((m) => m.direction === 'outbound').length;
  check('31. human mode: webhook DM stored, NO auto-reply', outboundAfter === outboundBefore && (r.json?.messages ?? []).some((m) => m.text === 'What sizes?'));
  r = await api('/api/conversations/cust-api-1/mode', { method: 'PATCH', body: JSON.stringify({ mode: 'ai' }) });
  check('32. PATCH mode back to ai', r.status === 200 && r.json?.conversation?.mode === 'ai');

  // --- Human reply composer (LOG_ONLY: logged, not sent, but stored).
  r = await api('/api/conversations/cust-api-1/messages', { method: 'POST', body: JSON.stringify({ text: 'Hi, this is the store — sizes M and L are in stock!' }) });
  check('33. POST human message -> stored with authorType human', r.status === 200 && r.json?.message?.authorType === 'human' && r.json?.message?.direction === 'outbound');
  check('34. human reply was only logged (LOG_ONLY)', logs.includes('[DRY RUN] Would send to cust-api-1'));

  // --- 24h window: backdate the last inbound, human reply must refuse.
  {
    const d = new DatabaseSync(DB_FILE);
    const old = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString();
    d.prepare("UPDATE messages SET created_at = ?, sent_at = ? WHERE conversation_id = 'cust-api-1' AND direction = 'inbound'").run(old, old);
    d.close();
  }
  r = await api('/api/conversations/cust-api-1/messages', { method: 'POST', body: JSON.stringify({ text: 'Too late?' }) });
  check('35. human reply >24h after last inbound -> 403 outside_24h_window', r.status === 403 && r.json?.error === 'outside_24h_window');
  w = await postWebhook(msg('mid-api-3', 'cust-api-1', 'Hello again'));
  await sleep(600);
  r = await api('/api/conversations/cust-api-1/messages', { method: 'POST', body: JSON.stringify({ text: 'Welcome back!' }) });
  check('36. human reply works again after a fresh inbound', r.status === 200 && r.json?.message?.authorType === 'human');

  // --- Agent kill switch.
  r = await api('/api/agent/stop', { method: 'POST', body: '{}' });
  check('37. POST /api/agent/stop -> agentStopped true', r.status === 200 && r.json?.agentStopped === true);
  w = await postWebhook(msg('mid-stop-1', 'cust-stop-1', 'بكام العباية الكلاسيك؟'));
  await sleep(600);
  r = await api('/api/conversations/cust-stop-1');
  check('38. agent stopped: DM recorded, no auto-reply', r.status === 200 && (r.json?.messages ?? []).length === 1 && r.json.messages[0].direction === 'inbound');
  r = await api('/api/agent/start', { method: 'POST', body: '{}' });
  check('39. POST /api/agent/start -> agentStopped false', r.status === 200 && r.json?.agentStopped === false);
  w = await postWebhook(msg('mid-stop-2', 'cust-stop-1', 'بكام العباية الكلاسيك؟'));
  await sleep(600);
  r = await api('/api/conversations/cust-stop-1');
  check('40. agent started: auto-reply resumes', (r.json?.messages ?? []).some((m) => m.direction === 'outbound'));

  // --- Test mode toggle (LOG_ONLY env stays true, so dry-run stays on).
  r = await api('/api/agent/test-mode');
  check('41. GET /api/agent/test-mode -> true by default', r.status === 200 && r.json?.testMode === true);
  r = await api('/api/agent/test-mode', { method: 'PUT', body: JSON.stringify({ testMode: false }) });
  check('42. PUT test-mode false turns sending ON (dashboard owns it; LOG_ONLY env is only the first-boot default)', r.status === 200 && r.json?.testMode === false && r.json?.dryRun === false);
  r = await api('/api/agent/test-mode', { method: 'PUT', body: JSON.stringify({ testMode: true }) });
  check('43. PUT test-mode true restores', r.status === 200 && r.json?.testMode === true);

  // --- OAuth start.
  r = await api('/auth/meta/instagram/start?capabilities=messages,comments&format=json');
  check('44. OAuth start returns authorizationUrl with app id + scopes', r.status === 200 && typeof r.json?.authorizationUrl === 'string' && r.json.authorizationUrl.includes('instagram.com/oauth/authorize') && r.json.authorizationUrl.includes('client_id=test-app-id') && r.json.authorizationUrl.includes('instagram_business_manage_messages') && r.json.authorizationUrl.includes('enable_fb_login=0'));
  r = await api('/auth/meta/whatsapp/start?format=json');
  check('45. OAuth start for unsupported platform -> 400', r.status === 400);

  // --- Hybrid live-merge: stub Meta returns 2 extra messages for cust-live-1.
  w = await postWebhook(msg('mid-live-0', 'cust-live-1', 'Hi from live test'));
  await sleep(600);
  r = await api('/api/conversations/cust-live-1');
  const liveMsgs = r.json?.messages ?? [];
  const hasLive1 = liveMsgs.some((m) => m.externalMessageId === 'mid-live-1' && m.text === 'Live message from Meta');
  const hasLive2 = liveMsgs.some((m) => m.externalMessageId === 'mid-live-2' && m.authorType === 'human');
  check('46. live-merge: extra Meta messages appear in the thread', hasLive1 && hasLive2);
  const countFirst = liveMsgs.length;
  r = await api('/api/conversations/cust-live-1');
  const countSecond = (r.json?.messages ?? []).length;
  check('47. live-merge: second open adds NO duplicates', countSecond === countFirst && countFirst >= 4);

  // --- Webhook verification + legacy panel still work.
  const v = await fetch(`${BASE}/webhook?hub.mode=subscribe&hub.verify_token=${VERIFY_TOKEN}&hub.challenge=CHALLENGE123`);
  check('48. GET webhook verification still returns challenge', v.status === 200 && (await v.text()) === 'CHALLENGE123');
  // /panel is behind login since the LLM upgrade (gap review G18): it
  // shows orders + customer names/phones, so it must not be public.
  const panelAnon = await fetch(`${BASE}/panel`);
  check('49a. GET /panel without login -> 401', panelAnon.status === 401);
  const panel = await fetch(`${BASE}/panel`, { headers: { Cookie: cookie } });
  check('49b. GET /panel with login still renders (legacy)', panel.status === 200 && (await panel.text()).includes('Funnel'));
  check('50. dry-run: no real Meta send attempted', !logs.includes('graph.instagram.com/v21.0') || logs.includes('[DRY RUN]') || logs.includes('127.0.0.1'));

  // --- Panel edits change what the agent answers (DB is the reply source).
  r = await api('/api/products');
  const edited = (r.json?.products ?? []).map((p) =>
    p.id === 'abaya-classic-black' ? { ...p, price: 650 } : p);
  r = await api('/api/products', { method: 'PUT', body: JSON.stringify({ products: edited }) });
  check('51. PUT /api/products changes Classic Black Abaya price to 650', r.status === 200 && r.json?.products?.find((p) => p.id === 'abaya-classic-black')?.price === 650);
  w = await postWebhook(msg('mid-price-1', 'cust-price-1', 'بكام العباية الكلاسيك؟'));
  await sleep(600);
  r = await api('/api/conversations/cust-price-1');
  const priceReply = (r.json?.messages ?? []).find((m) => m.direction === 'outbound');
  check('52. auto-reply quotes the NEW panel price 650 (not the old 620)', !!priceReply && (priceReply.text ?? '').includes('650') && !(priceReply.text ?? '').includes('620'));

  // --- Token refresh: expiry is exposed, manual + auto renewal work.
  r = await api('/api/connections');
  const connSeed = r.json?.connections?.[0];
  check('55. GET /api/connections includes daysLeft null + lastRefreshedAt null (no DB token yet)', connSeed?.daysLeft === null && connSeed?.lastRefreshedAt === null);
  r = await api('/api/connections/conn-ig/refresh-token', { method: 'POST', body: '{}' });
  check('56. POST refresh-token without a DB token -> not_connected', r.status === 400 && r.json?.error === 'not_connected');
  r = await api('/api/connections/nope/refresh-token', { method: 'POST', body: '{}' });
  check('57. POST refresh-token unknown connection -> 404', r.status === 404);
  const savedCookie = cookie;
  cookie = '';
  r = await api('/api/connections/conn-ig/refresh-token', { method: 'POST', body: '{}' });
  check('58. POST refresh-token without login -> 401', r.status === 401);
  cookie = savedCookie;

  // Old token (10 days old, 50 days left) -> manual refresh succeeds.
  setDbToken({ token: 'old-token-1', expiresAt: daysFromNow(50), refreshedAt: daysAgo(10) });
  r = await api('/api/connections/conn-ig/refresh-token', { method: 'POST', body: '{}' });
  const refreshed1 = readStoreToken();
  check('59. manual refresh of 10-day-old token -> ok, daysLeft 60, expiry ~60d', r.status === 200 && r.json?.ok === true && r.json?.daysLeft === 60 && Math.abs(new Date(r.json.expiresAt).getTime() - (Date.now() + 5184000 * 1000)) < 60000);
  check('60. refreshed token + expiry saved in DB', refreshed1?.token === 'refreshed-token-1' && refreshed1?.expiresAt === r.json?.expiresAt && refreshed1?.refreshedAt && (Date.now() - new Date(refreshed1.refreshedAt).getTime()) < 60000);
  r = await api('/api/connections/conn-ig/refresh-token', { method: 'POST', body: '{}' });
  check('61. immediate re-refresh -> too_soon, token unchanged', r.status === 200 && r.json?.ok === false && r.json?.error === 'too_soon' && readStoreToken()?.token === 'refreshed-token-1');

  // Fresh token (1h old) -> too soon, no Meta call, token unchanged.
  setDbToken({ token: 'fresh-token-x', expiresAt: daysFromNow(59), refreshedAt: new Date(Date.now() - 60 * 60 * 1000).toISOString() });
  const callsBeforeFresh = refreshCalls;
  r = await api('/api/connections/conn-ig/refresh-token', { method: 'POST', body: '{}' });
  check('62. fresh token (<24h old) -> too_soon, no Meta call, token unchanged', r.json?.error === 'too_soon' && refreshCalls === callsBeforeFresh && readStoreToken()?.token === 'fresh-token-x');

  // Auto job: old token again -> a plain GET /api/connections renews it.
  setDbToken({ token: 'old-token-2', expiresAt: daysFromNow(50), refreshedAt: daysAgo(10) });
  r = await api('/api/connections');
  check('63. GET /api/connections still 200 with old token (opportunistic refresh is fire-and-forget)', r.status === 200);
  await sleep(900);
  const autoRefreshed = readStoreToken();
  check('64. opportunistic auto-refresh renewed the token (no manual call)', autoRefreshed?.token === 'refreshed-token-2' && autoRefreshed?.expiresAt && (new Date(autoRefreshed.expiresAt).getTime() - Date.now()) > 59 * 86400000);

  // Meta says the token is revoked (OAuth 190) -> expired, marked not ready.
  setDbToken({ token: 'revoked-token', expiresAt: daysFromNow(50), refreshedAt: daysAgo(10) });
  r = await api('/api/connections/conn-ig/refresh-token', { method: 'POST', body: '{}' });
  const revoked = readStoreToken();
  check('65. Meta 190 revoked token -> token_expired + marked not ready with reconnect note', r.status === 400 && r.json?.error === 'token_expired' && revoked?.token === 'revoked-token' && revoked?.ready === 0 && (revoked?.note ?? '').includes('reconnect'));

  // Expired token (expiry yesterday) -> refused without calling Meta.
  const callsBeforeExpired = refreshCalls;
  setDbToken({ token: 'expired-token-x', expiresAt: daysAgo(1), refreshedAt: daysAgo(70), ready: 1, note: null });
  r = await api('/api/connections/conn-ig/refresh-token', { method: 'POST', body: '{}' });
  const expiredRow = readStoreToken();
  check('66. expired token -> token_expired, no Meta call, token unchanged, not ready', r.status === 400 && r.json?.error === 'token_expired' && refreshCalls === callsBeforeExpired && expiredRow?.token === 'expired-token-x' && expiredRow?.ready === 0 && (expiredRow?.note ?? '').includes('reconnect'));
  r = await api('/api/connections');
  const connExpired = r.json?.connections?.[0];
  check('67. GET /api/connections shows expired token: daysLeft negative, ready false, status error', typeof connExpired?.daysLeft === 'number' && connExpired.daysLeft < 0 && connExpired?.ready === false && connExpired?.status === 'error' && (connExpired?.readinessNote ?? '').includes('reconnect'));

  // Restore a healthy token state for the rest of the suite.
  setDbToken({ token: 'healthy-token', expiresAt: daysFromNow(55), refreshedAt: daysAgo(5) });

  // --- Logout closes the session.
  r = await api('/api/auth/logout', { method: 'POST', body: '{}' });
  check('53. logout -> 200', r.status === 200);
  cookie = '';
  r = await api('/api/stats');
  check('54. after logout /api/stats -> 401 again', r.status === 401);
} catch (err) {
  console.error('Test error:', err);
  failed = true;
} finally {
  try { process.kill(-server.pid, 'SIGTERM'); } catch { /* group already dead */ }
  server.kill('SIGTERM');
  stub.close();
  for (const f of [STORE_FILE, DB_FILE, DB_FILE + '-wal', DB_FILE + '-shm']) { try { fs.unlinkSync(f); } catch { /* ignore */ } }
}
console.log(`\n${failed ? '❌ SOME V2 TESTS FAILED' : '✅ ALL V2 TESTS PASSED'} (${checks} checks)`);
process.exit(failed ? 1 : 0);
