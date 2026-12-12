/**
 * store.ts — demo seed data (types + rows) for a fresh database.
 *
 * The runtime data lives in SQLite (src/db.ts). This file only describes
 * the demo abaya store that db.ts loads into an EMPTY database when
 * SEED_DEMO is not "false" — so a demo panel is never blank. Production
 * sets SEED_DEMO=false and starts with an empty store.
 */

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
