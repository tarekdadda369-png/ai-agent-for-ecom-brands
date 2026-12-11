/**
 * store.ts — the v1 data log for the Comment → DM → Buy system.
 *
 * v1 uses ONE JSON file (data/store.json) instead of a database, on purpose:
 *  - Tarek has no big coding background and the pilot stores have <50 products.
 *  - A JSON file is inspectable: open it and you can SEE every comment,
 *    DM, order and human handoff. A store owner can understand it.
 *  - The panel reads ONLY from this file — nothing on the panel is fake.
 *    The file is seeded with 5 demo orders so the panel is not empty on
 *    first run; every new event appends to the same file.
 *
 * Production TODO: replace this file with Postgres (one row per client)
 * when there are 10+ live clients, or when two servers run at once.
 * The functions below are the seam: swap load/save for SQL calls and
 * nothing else in the codebase changes.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export type OrderStatus = 'new' | 'confirmed' | 'needs_human' | 'needs_review' | 'shipped' | 'delivered' | 'refused' | 'abandoned' | 'cancelled';
export type Order = {
  id: string;
  customer: string;
  sender: string;
  productId: string;
  productName: string;
  size: string;
  city: string;
  name: string;
  phone: string;
  priceSar: number;
  status: OrderStatus;
  payment?: string;
  createdAt: string;
};
export type CommentRecord = {
  id: string;
  postId: string;
  username: string;
  text: string;
  intent: string;
  publicReplied: boolean;
  privateReplied: boolean;
  createdAt: string;
};
export type DmRecord = { sender: string; username: string; startedAt: string; lastMessageAt: string };
export type HumanItem = {
  id: string;
  type: 'refund' | 'complaint' | 'custom' | 'other';
  sender: string;
  username: string;
  text: string;
  reason: string;
  status: 'open' | 'resolved';
  createdAt: string;
};
export type Activity = { ts: string; type: string; detail: string };
export type StoreData = {
  comments: CommentRecord[];
  dms: DmRecord[];
  orders: Order[];
  humanQueue: HumanItem[];
  activity: Activity[];
};

function dataFilePath(): string {
  if (process.env.STORE_DATA_FILE) return process.env.STORE_DATA_FILE;
  // src/ in dev (tsx), dist/ after build — data/ sits at the project root.
  const here = __dirname;
  return path.join(here, '..', 'data', 'store.json');
}

const now = () => new Date().toISOString();
const hoursAgo = (h: number) => new Date(Date.now() - h * 60 * 60 * 1000).toISOString();

/** Seed data — clearly demo rows from the demo abaya store, so the panel
 *  is demonstrable before the first real customer arrives. */
export function seedStore(): StoreData {
  const comments: CommentRecord[] = [
    { id: 'c-seed-01', postId: 'm-seed-1', username: 'sara.q', text: 'بكام العباية الكلاسيك؟', intent: 'price', publicReplied: true, privateReplied: true, createdAt: hoursAgo(26) },
    { id: 'c-seed-02', postId: 'm-seed-1', username: 'layla.m', text: 'Le prix svp', intent: 'price', publicReplied: true, privateReplied: true, createdAt: hoursAgo(25) },
    { id: 'c-seed-03', postId: 'm-seed-1', username: 'nour.a', text: 'Les tailles svp?', intent: 'size', publicReplied: true, privateReplied: true, createdAt: hoursAgo(24) },
    { id: 'c-seed-04', postId: 'm-seed-2', username: 'huda.k', text: 'فيه توصيل لجدة؟', intent: 'delivery', publicReplied: true, privateReplied: true, createdAt: hoursAgo(23) },
    { id: 'c-seed-05', postId: 'm-seed-2', username: 'ريم', text: 'السعر والتوصيل للرياض', intent: 'price', publicReplied: true, privateReplied: true, createdAt: hoursAgo(22) },
    { id: 'c-seed-06', postId: 'm-seed-2', username: 'amira.s', text: 'Is it still available in M?', intent: 'availability', publicReplied: true, privateReplied: true, createdAt: hoursAgo(21) },
    { id: 'c-seed-07', postId: 'm-seed-1', username: 'jana.h', text: 'كم السعر؟', intent: 'price', publicReplied: true, privateReplied: true, createdAt: hoursAgo(20) },
    { id: 'c-seed-08', postId: 'm-seed-3', username: 'mariam.d', text: 'What fabric is it?', intent: 'price', publicReplied: true, privateReplied: true, createdAt: hoursAgo(19) },
    { id: 'c-seed-09', postId: 'm-seed-3', username: 'souad.b', text: 'شحال التوصيل؟', intent: 'delivery', publicReplied: true, privateReplied: true, createdAt: hoursAgo(18) },
    { id: 'c-seed-10', postId: 'm-seed-1', username: 'dana.r', text: 'بكام المطرزة؟', intent: 'price', publicReplied: true, privateReplied: true, createdAt: hoursAgo(12) },
    { id: 'c-seed-11', postId: 'm-seed-2', username: 'lina.f', text: 'Taille L dispo ?', intent: 'availability', publicReplied: true, privateReplied: true, createdAt: hoursAgo(9) },
    { id: 'c-seed-12', postId: 'm-seed-3', username: 'aya.n', text: 'price please', intent: 'price', publicReplied: true, privateReplied: true, createdAt: hoursAgo(5) },
  ];
  const dms: DmRecord[] = Array.from({ length: 9 }, (_, i) => ({
    sender: `cust-seed-${i + 1}`,
    username: ['sara.q', 'layla.m', 'nour.a', 'huda.k', 'ريم', 'amira.s', 'jana.h', 'dana.r', 'lina.f'][i],
    startedAt: hoursAgo(26 - i * 2),
    lastMessageAt: hoursAgo(24 - i * 2),
  }));
  const orders: Order[] = [
    { id: 'ord-seed-01', customer: 'sara.q', sender: 'cust-seed-1', productId: 'abaya-classic-black', productName: 'Classic Black Abaya', size: 'M', city: 'Riyadh', name: 'Sara', phone: '+966500000001', priceSar: 620, status: 'confirmed', createdAt: hoursAgo(25) },
    { id: 'ord-seed-02', customer: 'layla.m', sender: 'cust-seed-2', productId: 'abaya-embroidery', productName: 'Embroidered Abaya', size: 'S', city: 'Jeddah', name: 'Layla', phone: '+966500000002', priceSar: 780, status: 'confirmed', createdAt: hoursAgo(23) },
    { id: 'ord-seed-03', customer: 'nour.a', sender: 'cust-seed-3', productId: 'abaya-open-front', productName: 'Open-Front Abaya', size: 'L', city: 'Riyadh', name: 'Nour', phone: '+966500000003', priceSar: 540, status: 'new', createdAt: hoursAgo(11) },
    { id: 'ord-seed-04', customer: 'dana.r', sender: 'cust-seed-8', productId: 'abaya-classic-black', productName: 'Classic Black Abaya', size: 'XL', city: 'Dammam', name: 'Dana', phone: '+966500000004', priceSar: 620, status: 'new', createdAt: hoursAgo(8) },
    { id: 'ord-seed-05', customer: 'lina.f', sender: 'cust-seed-9', productId: 'abaya-open-front', productName: 'Open-Front Abaya', size: 'M', city: 'Dubai', name: 'Lina', phone: '+971500000005', priceSar: 540, status: 'new', createdAt: hoursAgo(4) },
  ];
  return {
    comments,
    dms,
    orders,
    humanQueue: [
      { id: 'hq-seed-01', type: 'refund', sender: 'cust-seed-6', username: 'amira.s', text: 'I want a refund, the item arrived damaged', reason: 'refund requested — never auto-promise', status: 'open', createdAt: hoursAgo(20) },
      { id: 'hq-seed-02', type: 'custom', sender: 'cust-seed-7', username: 'jana.h', text: 'Can you make it in a custom length?', reason: 'custom request — needs a human', status: 'resolved', createdAt: hoursAgo(15) },
    ],
    activity: [
      { ts: hoursAgo(5), type: 'comment', detail: 'aya.n asked price → public + private reply sent' },
      { ts: hoursAgo(4), type: 'order', detail: 'Order ord-seed-05 — Open-Front Abaya (M) — 540 SAR — Lina, Dubai' },
      { ts: hoursAgo(8), type: 'order', detail: 'Order ord-seed-04 — Classic Black Abaya (XL) — 620 SAR — Dana, Dammam' },
      { ts: hoursAgo(9), type: 'comment', detail: 'lina.f asked availability (size L) → public + private reply sent' },
      { ts: hoursAgo(11), type: 'order', detail: 'Order ord-seed-03 — Open-Front Abaya (L) — 540 SAR — Nour, Riyadh' },
      { ts: hoursAgo(12), type: 'comment', detail: 'dana.r asked price (Embroidered) → public + private reply sent' },
      { ts: hoursAgo(15), type: 'human', detail: 'Custom-length request from jana.h → resolved by human' },
      { ts: hoursAgo(20), type: 'human', detail: 'Refund request from amira.s → flagged for human (open)' },
      { ts: hoursAgo(23), type: 'order', detail: 'Order ord-seed-02 — Embroidered Abaya (S) — 780 SAR — Layla, Jeddah' },
      { ts: hoursAgo(25), type: 'order', detail: 'Order ord-seed-01 — Classic Black Abaya (M) — 620 SAR — Sara, Riyadh' },
    ],
  };
}

let data: StoreData | null = null;

export function loadStore(): StoreData {
  if (data) return data;
  const file = dataFilePath();
  try {
    if (fs.existsSync(file)) {
      data = JSON.parse(fs.readFileSync(file, 'utf-8')) as StoreData;
      return data;
    }
  } catch (err) {
    console.warn('[store] Could not read store file, re-seeding:', err);
  }
  data = seedStore();
  saveStore();
  return data;
}

export function saveStore(): void {
  if (!data) return;
  const file = dataFilePath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf-8');
}

export function recordActivity(type: string, detail: string): void {
  const s = loadStore();
  s.activity.unshift({ ts: now(), type, detail });
  if (s.activity.length > 200) s.activity.length = 200;
  saveStore();
}

export function recordComment(rec: CommentRecord): boolean {
  const s = loadStore();
  if (s.comments.some((c) => c.id === rec.id)) return false; // dedup: 1 reply per comment
  s.comments.push(rec);
  recordActivity('comment', `${rec.username} asked ${rec.intent} → public + private reply sent`);
  saveStore();
  return true;
}

export function recordDm(sender: string, username = ''): boolean {
  const s = loadStore();
  const existing = s.dms.find((d) => d.sender === sender);
  if (existing) {
    existing.lastMessageAt = now();
    saveStore();
    return false;
  }
  s.dms.push({ sender, username, startedAt: now(), lastMessageAt: now() });
  recordActivity('dm', `New DM started from ${username || sender}`);
  saveStore();
  return true;
}

export function recordOrder(order: Omit<Order, 'id' | 'createdAt'>): Order {
  const s = loadStore();
  const full: Order = { ...order, id: `ord-${Date.now().toString(36)}`, createdAt: now() };
  s.orders.push(full);
  recordActivity('order', `Order ${full.id} — ${full.productName} (${full.size}) — ${full.priceSar} SAR — ${full.name}, ${full.city}`);
  saveStore();
  return full;
}

/** Change an order's status in the JSON log. Returns false if unknown. */
export function updateOrderStatus(id: string, status: OrderStatus): boolean {
  const s = loadStore();
  const order = s.orders.find((o) => o.id === id);
  if (!order) return false;
  order.status = status;
  recordActivity('order', `Order ${id} status → ${status}`);
  saveStore();
  return true;
}

/** Change order fields (size/city/phone/product/payment) in the JSON log. */
export function updateOrderFields(id: string, fields: Partial<Pick<Order, 'size' | 'city' | 'phone' | 'productId' | 'productName' | 'priceSar' | 'payment' | 'customer' | 'name'>>): boolean {
  const s = loadStore();
  const order = s.orders.find((o) => o.id === id);
  if (!order) return false;
  Object.assign(order, fields);
  recordActivity('order', `Order ${id} updated (${Object.keys(fields).join(', ')})`);
  saveStore();
  return true;
}

export function recordHuman(item: Omit<HumanItem, 'id' | 'createdAt' | 'status'>): HumanItem {
  const s = loadStore();
  const full: HumanItem = { ...item, id: `hq-${Date.now().toString(36)}`, createdAt: now(), status: 'open' };
  s.humanQueue.push(full);
  recordActivity('human', `${item.reason} from ${item.username} → flagged for human (open)`);
  saveStore();
  return full;
}

export type Stats = {
  commentsHandled: number;
  dmsStarted: number;
  ordersTaken: number;
  totalValueSar: number;
  funnel: { comments: number; dms: number; orders: number; dmRate: number; orderRate: number };
  openHuman: number;
};

export function getStats(): Stats {
  const s = loadStore();
  const ordersTaken = s.orders.filter((o) => o.status !== 'cancelled').length;
  const totalValueSar = s.orders
    .filter((o) => o.status !== 'cancelled')
    .reduce((sum, o) => sum + o.priceSar, 0);
  const comments = s.comments.length;
  const dms = s.dms.length;
  return {
    commentsHandled: comments,
    dmsStarted: dms,
    ordersTaken,
    totalValueSar,
    funnel: {
      comments,
      dms,
      orders: ordersTaken,
      dmRate: comments ? Math.round((dms / comments) * 100) : 0,
      orderRate: dms ? Math.round((ordersTaken / dms) * 100) : 0,
    },
    openHuman: s.humanQueue.filter((h) => h.status === 'open').length,
  };
}
