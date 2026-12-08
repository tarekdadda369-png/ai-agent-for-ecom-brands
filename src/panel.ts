/**
 * panel.ts — the control + tracking panel, served at GET /panel.
 *
 * Design rules for a store owner (not a developer):
 *  - 3 big numbers only: Comments handled, DMs started, Orders taken + value.
 *  - The funnel (Comments → DMs → Orders) with drop-off, so they SEE where
 *    money is lost. That is the renewal argument.
 *  - Two working lists: orders that need confirming, and chats that need
 *    a human. Everything else is a log.
 *  - Arabic + English labels, mobile-friendly, no external assets
 *    (no CDN, no fonts to download — it works on a shop owner's phone).
 *  - Data comes ONLY from data/store.json via getStats()/loadStore().
 *    Nothing is hard-coded or fake, except the clearly-marked seed rows.
 *
 * Production TODO: put /panel behind auth (per-client login), and serve
 * one panel per client. Today there is no auth — demo only, do not
 * expose this panel publicly with real customer names/phones.
 */
import { getStats, loadStore, type Stats } from './store.js';

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function timeAgo(iso: string): string {
  const mins = Math.max(1, Math.round((Date.now() - new Date(iso).getTime()) / 60000));
  if (mins < 60) return `${mins}m ago`;
  const h = Math.round(mins / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.round(h / 24)}d ago`;
}

export function renderPanel(): string {
  const stats: Stats = getStats();
  const store = loadStore();
  const ordersToConfirm = store.orders.filter((o) => o.status === 'new').slice().reverse();
  const recentOrders = store.orders.slice().reverse().slice(0, 8);
  const humanOpen = store.humanQueue.filter((h) => h.status === 'open');
  const activity = store.activity.slice(0, 12);
  const f = stats.funnel;

  const orderRows = recentOrders
    .map(
      (o) => `<tr><td>${esc(o.id)}</td><td>${esc(o.productName)} (${esc(o.size)})</td><td>${esc(o.name)} · ${esc(o.city)}</td><td>${o.priceSar} SAR</td><td><span class="badge ${o.status}">${o.status === 'new' ? 'needs confirm' : o.status}</span></td><td>${timeAgo(o.createdAt)}</td></tr>`,
    )
    .join('');
  const humanRows = humanOpen.length
    ? humanOpen
        .map(
          (h) => `<tr><td><span class="badge human">${h.type}</span></td><td>${esc(h.username)}</td><td>${esc(h.text)}</td><td>${esc(h.reason)}</td><td>${timeAgo(h.createdAt)}</td></tr>`,
        )
        .join('')
    : '<tr><td colspan="5">No chats need a human right now. 🎉 — لا توجد محادثات تحتاج تدخل بشري حالياً.</td></tr>';
  const activityRows = activity
    .map((a) => `<li><span class="tag ${a.type}">${a.type}</span> ${esc(a.detail)} <em>${timeAgo(a.ts)}</em></li>`)
    .join('');

  return `<!DOCTYPE html>
<html lang="en" dir="ltr">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Control Panel — لوحة التحكم | Abaya Store</title>
<style>
  *{box-sizing:border-box} body{margin:0;font-family:system-ui,-apple-system,"Segoe UI",Arial,sans-serif;background:#f6f4f1;color:#222}
  header{background:#1a1a1a;color:#fff;padding:18px 20px} header h1{margin:0;font-size:20px} header p{margin:4px 0 0;color:#bbb;font-size:13px}
  .wrap{max-width:960px;margin:0 auto;padding:16px}
  .cards{display:grid;grid-template-columns:repeat(3,1fr);gap:12px;margin:16px 0}
  @media(max-width:640px){.cards{grid-template-columns:1fr}}
  .card{background:#fff;border:1px solid #e5ddd5;border-radius:12px;padding:16px}
  .card .num{font-size:34px;font-weight:800;line-height:1} .card .lbl{font-weight:700;margin-top:6px} .card .sub{color:#777;font-size:13px}
  .funnel{background:#fff;border:1px solid #e5ddd5;border-radius:12px;padding:16px;margin-bottom:12px}
  .bar{display:flex;align-items:center;gap:10px;margin:8px 0} .bar .name{width:150px;font-weight:600} .bar .track{flex:1;background:#eee;border-radius:8px;height:22px;overflow:hidden} .bar .fill{height:100%;background:#8a6d3b} .bar .fill.dm{background:#4a7a5c} .bar .fill.order{background:#2f5d8a} .bar .pct{width:52px;text-align:right;font-weight:700}
  h2{font-size:17px;margin:20px 0 8px} table{width:100%;border-collapse:collapse;background:#fff;border-radius:12px;overflow:hidden;font-size:14px} th,td{padding:10px;border-bottom:1px solid #eee;text-align:left;vertical-align:top} th{background:#faf7f3;color:#555}
  .tablewrap{overflow-x:auto;border:1px solid #e5ddd5;border-radius:12px}
  .badge{display:inline-block;padding:2px 8px;border-radius:20px;font-size:12px;font-weight:700;background:#eef3ee;color:#2f5d3a} .badge.new{background:#fff3cd;color:#7a5b00} .badge.confirmed{background:#dbeafe;color:#1e40af} .badge.human{background:#fde2e2;color:#8a1f1f}
  ul.log{list-style:none;padding:0;margin:0;background:#fff;border:1px solid #e5ddd5;border-radius:12px} ul.log li{padding:10px 14px;border-bottom:1px solid #f0ece8;font-size:14px} ul.log li em{color:#999;font-size:12px}
  .tag{display:inline-block;padding:1px 7px;border-radius:12px;font-size:11px;font-weight:700;background:#eee} .tag.order{background:#dbeafe} .tag.comment{background:#fef3c7} .tag.dm{background:#dcfce7} .tag.human{background:#fde2e2}
  footer{color:#999;font-size:12px;padding:16px 0 32px} .demo{font-size:12px;color:#8a6d3b}
</style>
</head>
<body>
<header><h1>📊 Control Panel — لوحة التحكم</h1><p>Comment → DM → Buy · Abaya Store — Demo · All numbers come from the live log (data/store.json)</p></header>
<div class="wrap">
  <div class="cards">
    <div class="card"><div class="num">${stats.commentsHandled}</div><div class="lbl">Comments handled</div><div class="sub">التعليقات التي تم الرد عليها</div></div>
    <div class="card"><div class="num">${stats.dmsStarted}</div><div class="lbl">DMs started</div><div class="sub">المحادثات التي بدأت في الخاص</div></div>
    <div class="card"><div class="num">${stats.ordersTaken} · ${stats.totalValueSar} SAR</div><div class="lbl">Orders taken</div><div class="sub">الطلبات + القيمة الإجمالية · ${stats.ordersTaken} orders</div></div>
  </div>

  <div class="funnel">
    <h2 style="margin-top:0">Funnel — القمع: where do buyers drop off?</h2>
    <div class="bar"><span class="name">💬 Comments</span><div class="track"><div class="fill" style="width:100%"></div></div><span class="pct">${f.comments}</span></div>
    <div class="bar"><span class="name">📩 DMs started</span><div class="track"><div class="fill dm" style="width:${f.comments ? Math.round((f.dms / f.comments) * 100) : 0}%"></div></div><span class="pct">${f.dms} (${f.dmRate}%)</span></div>
    <div class="bar"><span class="name">🛍️ Orders</span><div class="track"><div class="fill order" style="width:${f.comments ? Math.round((f.orders / f.comments) * 100) : 0}%"></div></div><span class="pct">${f.orders} (${f.orderRate}% of DMs)</span></div>
    <p style="color:#666;font-size:13px">Read it as: ${f.comments} people commented → ${f.dms} came to DM (${f.dmRate}%) → ${f.orders} ordered (${f.orderRate}% of DMs). The gap between comments and DMs is the money the system recovers.</p>
  </div>

  <h2>🛍️ Orders needing confirmation (${ordersToConfirm.length}) — طلبات بانتظار التأكيد</h2>
  <div class="tablewrap"><table><tr><th>ID</th><th>Product</th><th>Customer</th><th>Price</th><th>Status</th><th>When</th></tr>${orderRows || '<tr><td colspan="6">No orders yet.</td></tr>'}</table></div>

  <h2>🧑‍💼 Chats needing a human (${humanOpen.length}) — محادثات تحتاج تدخل بشري</h2>
  <div class="tablewrap"><table><tr><th>Type</th><th>Customer</th><th>Message</th><th>Why</th><th>When</th></tr>${humanRows}</table></div>

  <h2>📜 Recent activity — آخر النشاطات</h2>
  <ul class="log">${activityRows}</ul>

  <footer><span class="demo">Demo data: 5 seeded orders from the demo abaya store are marked in data/store.json. New comments, DMs and orders append to the same file — nothing on this page is hard-coded.</span><br>Production TODO: put this panel behind a per-client login. Do not expose it publicly with real customer names / phones.</footer>
</div>
</body>
</html>`;
}
