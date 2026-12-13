/**
 * catalog.ts — the products the agent sells, straight from the DB
 * (edited in the panel or imported from CSV / Google Sheets).
 *
 * Product matching is generic: it scores each product by how many words of
 * its names (EN / AR / FR), id and optional `keywords` appear in the
 * customer's message. No product ids are hard-coded, so a new store's
 * catalog works the moment it is saved.
 */
import { listProducts as listProductRows, type ProductRow } from '../db.js';
import { currencyLabelAr } from './countries.js';
import { getStoreProfile } from './store-profile.js';
import type { Lang } from '../agent/lang.js';
import { msg } from '../agent/messages.js';

export type Product = {
  id: string;
  name_en: string;
  name_ar: string;
  name_fr: string;
  price: number;
  currency: string;
  sizes: string[];
  /** Per-size stock. Untracked stock is expanded to 1 per size (available). */
  stock: Record<string, number>;
  fabric_en: string;
  fabric_ar: string;
  keywords: string[];
};

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  try {
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

export function toProduct(row: ProductRow): Product {
  const sizes = parseJson<string[]>(row.sizes_json, []);
  const raw = parseJson<unknown>(row.stock_json, {});
  let stock: Record<string, number> = {};
  if (typeof raw === 'number') {
    for (const s of sizes) stock[s] = raw; // a plain number = total stock
  } else if (raw && typeof raw === 'object' && Object.keys(raw).length > 0) {
    stock = raw as Record<string, number>;
  } else {
    for (const s of sizes) stock[s] = 1; // not tracked = available
  }
  const extra = parseJson<Record<string, unknown>>(row.raw_json, {});
  const keywords = Array.isArray(extra.keywords)
    ? extra.keywords.filter((k): k is string => typeof k === 'string')
    : typeof extra.keywords === 'string' ? extra.keywords.split(/[,،]/).map((k) => k.trim()).filter(Boolean) : [];
  return {
    id: row.id,
    name_en: row.name_en ?? row.name,
    name_ar: row.name_ar ?? row.name,
    name_fr: row.name_fr ?? '',
    price: row.price,
    currency: row.currency,
    sizes,
    stock,
    fabric_en: row.fabric_en ?? '',
    fabric_ar: row.fabric_ar ?? '',
    keywords,
  };
}

export function getProducts(): Product[] {
  try {
    return listProductRows().map(toProduct);
  } catch (err) {
    console.warn('[catalog] products unreadable:', err);
    return [];
  }
}

export function getProduct(id: string | undefined | null): Product | undefined {
  return id ? getProducts().find((p) => p.id === id) : undefined;
}

export function availableSizes(p: Product): string[] {
  return p.sizes.filter((s) => (p.stock[s] ?? 0) > 0);
}

// ---------------------------------------------------------------------------
// Matching
// ---------------------------------------------------------------------------
const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'want', 'order', 'this', 'that', 'please', 'price', 'size', 'have', 'you',
  'le', 'la', 'les', 'des', 'une', 'pour', 'avec', 'من', 'في', 'على', 'عن', 'هل', 'كم', 'ابي', 'أبي', 'اريد', 'أريد',
]);

/** Lowercase, strip accents / Arabic diacritics + tatweel, unify alef/ta-marbuta/ya. */
export function normalizeText(s: string): string {
  return s
    .toLowerCase()
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[ً-ٟـ]/g, '')
    .replace(/[أإآ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي');
}

/** Drop the Arabic definite article and its common prefixes: العباية / بالعباية / والعباية → عباية. */
function stripArticle(t: string): string {
  const m = /^(?:وال|بال|فال|كال|لل|ال)(.{3,})$/u.exec(t);
  return m ? m[1] : t;
}

function tokens(s: string): string[] {
  return normalizeText(s)
    .split(/[^\p{L}\p{N}]+/u)
    .map(stripArticle)
    .filter((t) => t.length >= 3 && !STOP_WORDS.has(t));
}

/** "classic" ~ "classique", "embroider" ~ "embroidered", "مطرز" ~ "مطرزه". */
function similar(a: string, b: string): boolean {
  if (a === b) return true;
  const min = Math.min(a.length, b.length);
  if (min < 4) return false;
  let i = 0;
  while (i < min && a[i] === b[i]) i++;
  return i >= 4 && i >= Math.ceil(min * 0.7);
}

function productTerms(p: Product): string[] {
  return [...new Set(tokens([p.name_en, p.name_ar, p.name_fr, p.id.replace(/[-_]/g, ' '), ...p.keywords].join(' ')))];
}

/**
 * The product a message talks about, or undefined. Highest score wins; a
 * tie (e.g. "the abaya" when every product is an abaya) goes to the first
 * product in catalog order — the store's flagship.
 */
export function findProduct(text: string, products: Product[] = getProducts()): Product | undefined {
  const words = tokens(text);
  if (words.length === 0) return undefined;
  const normalized = normalizeText(text);
  let best: Product | undefined;
  let bestScore = 0;
  for (const p of products) {
    if (normalized.includes(p.id.toLowerCase()) || normalized.includes(normalizeText(p.name_en))) {
      return p; // exact id or full name
    }
    const terms = productTerms(p);
    const score = terms.filter((term) => words.some((w) => similar(w, term))).length;
    if (score > bestScore) {
      best = p;
      bestScore = score;
    }
  }
  return best;
}

// ---------------------------------------------------------------------------
// Formatting — ONE language per reply (the customer's). Labels live in
// agent/messages.ts so every customer-facing word is in one file.
// ---------------------------------------------------------------------------
/** The product's name in the customer's language (falls back to English). */
export function productName(p: Product, lang: Lang): string {
  if (lang === 'ar' && p.name_ar) return p.name_ar;
  if (lang === 'fr' && p.name_fr) return p.name_fr;
  return p.name_en || p.name_ar;
}

export function priceText(price: number, currency: string, lang: Lang): string {
  return lang === 'ar' ? `${price} ${currencyLabelAr(currency)}` : `${price} ${currency}`;
}

export function formatProduct(p: Product, lang: Lang): string {
  const profile = getStoreProfile();
  const inStock = availableSizes(p);
  const out = p.sizes.filter((s) => (p.stock[s] ?? 0) === 0);
  const lines = [productName(p, lang), `${msg.label.price(lang)}: ${priceText(p.price, p.currency, lang)}`];
  const fabric = lang === 'ar' ? p.fabric_ar || p.fabric_en : p.fabric_en || p.fabric_ar;
  if (fabric) lines.push(`${msg.label.fabric(lang)}: ${fabric}`);
  if (p.sizes.length > 0) {
    const outText = out.length ? ` (${msg.label.outOfStock(lang)}: ${out.join(', ')})` : '';
    lines.push(`${msg.label.sizes(lang)}: ${inStock.join(', ') || msg.label.none(lang)}${outText}`);
  }
  if (profile.delivery) lines.push(`${msg.label.delivery(lang)}: ${profile.delivery}`);
  lines.push(`${msg.label.payment(lang)}: ${profile.payment.join(' · ')}`);
  return lines.join('\n');
}

export function listProductsText(lang: Lang): string {
  return getProducts().map((p) => `• ${productName(p, lang)} — ${priceText(p.price, p.currency, lang)}`).join('\n');
}
