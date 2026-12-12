/**
 * dashboard.ts — every number the panel shows, computed from the DB.
 * (There used to be a second JSON log; it drifted from the DB and showed
 * fake seed numbers in production. The DB is now the only source.)
 */
import { funnelCounts, listOpenHuman, listOrders, ordersPerDay, recentActivity, type OrderRow } from '../db.js';

export type Stats = {
  commentsHandled: number;
  dmsStarted: number;
  ordersTaken: number;
  /** Legacy name: sum of non-cancelled order prices (all currencies). */
  totalValueSar: number;
  revenue: { currency: string; total: number }[];
  funnel: { comments: number; dms: number; orders: number; dmRate: number; orderRate: number };
  openHuman: number;
};

const pct = (a: number, b: number) => (b ? Math.round((a / b) * 100) : 0);

export function getStats(sinceIso?: string): Stats {
  const c = funnelCounts(sinceIso);
  const totalValue = listOrders()
    .filter((o) => o.status !== 'cancelled' && (!sinceIso || o.created_at >= sinceIso))
    .reduce((sum, o) => sum + (o.price ?? 0), 0);
  return {
    commentsHandled: c.comments,
    dmsStarted: c.dms,
    ordersTaken: c.orders,
    totalValueSar: totalValue,
    revenue: c.revenue,
    funnel: { comments: c.comments, dms: c.dms, orders: c.orders, dmRate: pct(c.dms, c.comments), orderRate: pct(c.orders, c.dms) },
    openHuman: c.openHuman,
  };
}

/** Legacy order shape the panel and /api/stats already use. */
export function legacyOrderView(o: OrderRow) {
  return {
    id: o.id, customer: o.customer, sender: o.sender, productId: o.product_id, productName: o.product_name,
    size: o.size, city: o.city, name: o.name, phone: o.phone, priceSar: o.price, price: o.price,
    currency: o.currency, status: o.status, payment: o.payment, createdAt: o.created_at,
  };
}

/** chartDays: how many days the orders-per-day chart covers (gaps are zero-filled). */
export function getDashboard(sinceIso?: string, chartDays = 14) {
  return {
    stats: getStats(sinceIso),
    orders: listOrders().map(legacyOrderView),
    humanQueue: listOpenHuman().map((h) => ({
      id: h.id, type: h.type, sender: h.sender, username: h.username, text: h.text,
      reason: h.reason, status: h.status, createdAt: h.created_at,
    })),
    activity: recentActivity(20),
    daily: fillDays(ordersPerDay(chartDays), chartDays),
  };
}

/** One row per calendar day (UTC), oldest first — days without orders are 0. */
function fillDays(rows: { day: string; orders: number; revenue: number }[], days: number) {
  const byDay = new Map(rows.map((r) => [r.day, r]));
  const out: { day: string; orders: number; revenue: number }[] = [];
  for (let i = days - 1; i >= 0; i--) {
    const day = new Date(Date.now() - i * 86400000).toISOString().slice(0, 10);
    const r = byDay.get(day);
    out.push({ day, orders: r?.orders ?? 0, revenue: r?.revenue ?? 0 });
  }
  return out;
}
