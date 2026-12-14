/**
 * store-profile.ts — the store's business facts, read from the panel's
 * "Store info" (DB, editable by the owner). This is what makes the agent
 * work for ANY store in ANY Arab country: nothing about delivery, payment,
 * country or currency is hard-coded in the reply logic.
 */
import { getSetting, getStore, getStoreInfo, listProducts } from '../db.js';
import { COUNTRIES, countryForCurrency, isCountryCode, type Country, type CountryCode } from './countries.js';

export type StoreProfile = {
  name: string;
  country: Country;
  currency: string;
  delivery: string;
  returns: string;
  payment: string[];
  hours: string;
  about: string;
};

function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : '';
}

/** "COD, Mada · Visa / Mastercard\nApple Pay" → ["COD", "Mada", "Visa / Mastercard", "Apple Pay"]. */
export function splitPaymentMethods(raw: string): string[] {
  return raw.split(/[,\n·;،]+/).map((s) => s.trim()).filter(Boolean);
}

export function getStoreProfile(): StoreProfile {
  const info = (() => {
    try {
      return getStoreInfo() as Record<string, unknown>;
    } catch {
      return {};
    }
  })();
  const firstCurrency = (() => {
    try {
      return listProducts()[0]?.currency;
    } catch {
      return undefined;
    }
  })();
  const code: CountryCode = isCountryCode(info.country)
    ? info.country
    : countryForCurrency(str(info.currency) || firstCurrency) ?? 'SA';
  const country = COUNTRIES[code];
  const payment = splitPaymentMethods(str(info.payment));
  return {
    // The connected Instagram account's name wins over the store pack's name.
    name: getSetting('account_display_name', '') || str(info.name) || getStore()?.name || 'Store',
    country,
    currency: str(info.currency).toUpperCase() || firstCurrency || country.currency,
    delivery: str(info.delivery),
    returns: str(info.returns),
    payment: payment.length > 0 ? payment : ['الدفع عند الاستلام (COD)'],
    hours: str(info.hours),
    about: str(info.about),
  };
}

/** Numbers that legitimately appear in store texts (delivery fees etc.). */
export function numbersInStoreTexts(p: StoreProfile = getStoreProfile()): number[] {
  return [...`${p.delivery} ${p.returns} ${p.about}`.matchAll(/\d+(?:\.\d+)?/g)].map((m) => Number(m[0]));
}
