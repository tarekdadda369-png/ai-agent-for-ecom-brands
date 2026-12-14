/**
 * store-pack.ts — a whole store setup (store info + products) in ONE file.
 *
 * Why: the free Render server forgets its database every time it sleeps.
 * A pack in stores/<name>.json is part of the code, so it is never lost:
 * set STORE_PACK=<name> on Render and every boot loads that store.
 * It is also how you make a demo per lead: copy a pack, put the lead's
 * products and prices in it, switch STORE_PACK, record the video.
 *
 * With a database that survives restarts (paid plan / Litestream), a pack
 * is applied only once — the owner's later edits in the panel are kept.
 */
import fs from 'node:fs';
import path from 'node:path';
import { PROJECT_ROOT } from '../config.js';
import { getSetting, getStoreInfo, listProducts, replaceProducts, setSetting, setStoreInfo } from '../db.js';
import { COUNTRIES, isCountryCode } from './countries.js';

export type PackProduct = {
  id: string;
  name_en: string;
  name_ar?: string;
  name_fr?: string;
  price: number;
  currency: string;
  sizes?: string[];
  /** Per-size stock ({"M": 3}), a total number, or omitted (= available). */
  stock?: Record<string, number> | number;
  fabric_en?: string;
  fabric_ar?: string;
  keywords?: string[];
};

export type StorePack = {
  storeInfo: {
    name: string;
    country: string;
    currency?: string;
    delivery?: string;
    payment?: string;
    returns?: string;
    hours?: string;
    about?: string;
  };
  products: PackProduct[];
};

const PACK_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const APPLIED_KEY = 'store_pack_applied';

export function packPath(name: string): string | null {
  if (!PACK_NAME_RE.test(name)) return null;
  return path.join(PROJECT_ROOT, 'stores', `${name}.json`);
}

/** Validate a pack. Returns a list of problems (empty = valid). */
export function validatePack(pack: unknown): string[] {
  const errors: string[] = [];
  const p = pack as Partial<StorePack> | null;
  if (!p || typeof p !== 'object') return ['the file is not a JSON object'];
  if (!p.storeInfo || typeof p.storeInfo.name !== 'string' || !p.storeInfo.name.trim()) errors.push('storeInfo.name is required');
  if (!p.storeInfo || !isCountryCode(p.storeInfo.country)) errors.push(`storeInfo.country must be one of ${Object.keys(COUNTRIES).join(', ')}`);
  if (!Array.isArray(p.products) || p.products.length === 0) errors.push('products must be a non-empty list');
  for (const [i, prod] of (Array.isArray(p.products) ? p.products : []).entries()) {
    if (!prod?.id || !prod?.name_en) errors.push(`products[${i}]: id and name_en are required`);
    if (typeof prod?.price !== 'number' || prod.price <= 0) errors.push(`products[${i}]: price must be a number > 0`);
    if (!/^[A-Z]{3}$/.test(String(prod?.currency ?? ''))) errors.push(`products[${i}]: currency must be a 3-letter code (DZD, IQD…)`);
  }
  return errors;
}

export function applyPack(pack: StorePack): void {
  const country = COUNTRIES[pack.storeInfo.country as keyof typeof COUNTRIES];
  setStoreInfo({
    ...pack.storeInfo,
    currency: (pack.storeInfo.currency ?? country.currency).toUpperCase(),
    payment: pack.storeInfo.payment ?? 'الدفع عند الاستلام (COD)',
  });
  replaceProducts(pack.products.map((p) => ({
    id: p.id, name: p.name_en, name_en: p.name_en, name_ar: p.name_ar ?? null, name_fr: p.name_fr ?? null,
    price: p.price, currency: p.currency, sizes: p.sizes ?? [], stock: p.stock ?? {},
    fabric_en: p.fabric_en ?? null, fabric_ar: p.fabric_ar ?? null, raw: p,
  })));
}

/** Boot: load stores/$STORE_PACK.json once per database. Never throws. */
export function loadStorePackOnBoot(name = process.env.STORE_PACK?.trim() ?? ''): void {
  if (!name) return;
  const file = packPath(name);
  if (!file || !fs.existsSync(file)) {
    console.warn(`[pack] STORE_PACK="${name}" but stores/${name}.json was not found — keeping the current store.`);
    return;
  }
  // Self-heal: an older connect wiped the pack's store info — load it again.
  if (getSetting(APPLIED_KEY, '') === name && !getStoreInfo()?.name) {
    console.warn(`[pack] Store info of "${name}" is missing — loading the pack again.`);
    setSetting(APPLIED_KEY, '');
  }
  if (getSetting(APPLIED_KEY, '') === name) {
    console.log(`[pack] Store pack "${name}" already loaded in this database — keeping the panel's edits.`);
    return;
  }
  try {
    const pack = JSON.parse(fs.readFileSync(file, 'utf8')) as StorePack;
    const errors = validatePack(pack);
    if (errors.length > 0) {
      console.warn(`[pack] stores/${name}.json is invalid — not loaded: ${errors.join('; ')}`);
      return;
    }
    applyPack(pack);
    setSetting(APPLIED_KEY, name);
    console.log(`[pack] Loaded store pack "${name}": ${pack.storeInfo.name} (${pack.storeInfo.country}), ${pack.products.length} products.`);
  } catch (err) {
    console.warn(`[pack] Could not load stores/${name}.json:`, (err as Error).message);
  }
}

/** The current store as a pack — download it from the panel, save it in stores/. */
export function exportPack(): StorePack {
  const info = getStoreInfo() as StorePack['storeInfo'];
  return {
    storeInfo: { ...info },
    products: listProducts().map((r) => {
      const parse = <T>(raw: string | null | undefined, fallback: T): T => {
        try { return raw ? (JSON.parse(raw) as T) : fallback; } catch { return fallback; }
      };
      const extra = parse<Record<string, unknown>>(r.raw_json, {});
      const keywords = Array.isArray(extra.keywords) ? (extra.keywords as string[]) : undefined;
      return {
        id: r.id, name_en: r.name_en ?? r.name, name_ar: r.name_ar ?? undefined, name_fr: r.name_fr ?? undefined,
        price: r.price, currency: r.currency, sizes: parse<string[]>(r.sizes_json, []),
        stock: parse<Record<string, number> | number>(r.stock_json, {}),
        fabric_en: r.fabric_en ?? undefined, fabric_ar: r.fabric_ar ?? undefined, ...(keywords ? { keywords } : {}),
      };
    }),
  };
}
