/**
 * countries.ts — per-country data for the Arab markets we sell to:
 * phone rules (fake-order catching), currency, example cities.
 * Add a country here and it works everywhere (phone check, prompts, panel).
 */
export type CountryCode =
  | 'SA' | 'AE' | 'KW' | 'QA' | 'BH' | 'OM' | 'EG' | 'JO' | 'LB' | 'IQ'
  | 'MA' | 'DZ' | 'TN' | 'LY';

export type Country = {
  code: CountryCode;
  name_en: string;
  name_ar: string;
  dial: string;            // without +
  nationalLength: number[]; // allowed national-number lengths (no trunk 0)
  startsWith: RegExp;       // first digit(s) of a mobile number
  currency: string;         // ISO 4217
  currencyAr: string;
  cities: string[];         // examples shown when asking for the city
};

export const COUNTRIES: Record<CountryCode, Country> = {
  SA: { code: 'SA', name_en: 'Saudi Arabia', name_ar: 'السعودية', dial: '966', nationalLength: [9], startsWith: /^5/, currency: 'SAR', currencyAr: 'ريال', cities: ['Riyadh', 'Jeddah', 'Dammam'] },
  AE: { code: 'AE', name_en: 'UAE', name_ar: 'الإمارات', dial: '971', nationalLength: [9], startsWith: /^5/, currency: 'AED', currencyAr: 'درهم إماراتي', cities: ['Dubai', 'Abu Dhabi', 'Sharjah'] },
  KW: { code: 'KW', name_en: 'Kuwait', name_ar: 'الكويت', dial: '965', nationalLength: [8], startsWith: /^[569]/, currency: 'KWD', currencyAr: 'دينار', cities: ['Kuwait City', 'Hawalli', 'Salmiya'] },
  QA: { code: 'QA', name_en: 'Qatar', name_ar: 'قطر', dial: '974', nationalLength: [8], startsWith: /^[3567]/, currency: 'QAR', currencyAr: 'ريال قطري', cities: ['Doha', 'Al Wakrah', 'Al Rayyan'] },
  BH: { code: 'BH', name_en: 'Bahrain', name_ar: 'البحرين', dial: '973', nationalLength: [8], startsWith: /^[36]/, currency: 'BHD', currencyAr: 'دينار بحريني', cities: ['Manama', 'Muharraq', 'Riffa'] },
  OM: { code: 'OM', name_en: 'Oman', name_ar: 'عُمان', dial: '968', nationalLength: [8], startsWith: /^[79]/, currency: 'OMR', currencyAr: 'ريال عماني', cities: ['Muscat', 'Salalah', 'Sohar'] },
  EG: { code: 'EG', name_en: 'Egypt', name_ar: 'مصر', dial: '20', nationalLength: [10], startsWith: /^1/, currency: 'EGP', currencyAr: 'جنيه', cities: ['Cairo', 'Alexandria', 'Giza'] },
  JO: { code: 'JO', name_en: 'Jordan', name_ar: 'الأردن', dial: '962', nationalLength: [9], startsWith: /^7/, currency: 'JOD', currencyAr: 'دينار أردني', cities: ['Amman', 'Irbid', 'Zarqa'] },
  LB: { code: 'LB', name_en: 'Lebanon', name_ar: 'لبنان', dial: '961', nationalLength: [7, 8], startsWith: /^[37]/, currency: 'USD', currencyAr: 'دولار', cities: ['Beirut', 'Tripoli', 'Sidon'] },
  IQ: { code: 'IQ', name_en: 'Iraq', name_ar: 'العراق', dial: '964', nationalLength: [10], startsWith: /^7/, currency: 'IQD', currencyAr: 'دينار عراقي', cities: ['Baghdad', 'Erbil', 'Basra'] },
  MA: { code: 'MA', name_en: 'Morocco', name_ar: 'المغرب', dial: '212', nationalLength: [9], startsWith: /^[67]/, currency: 'MAD', currencyAr: 'درهم', cities: ['Casablanca', 'Rabat', 'Marrakech'] },
  DZ: { code: 'DZ', name_en: 'Algeria', name_ar: 'الجزائر', dial: '213', nationalLength: [9], startsWith: /^[567]/, currency: 'DZD', currencyAr: 'دينار جزائري', cities: ['Algiers', 'Oran', 'Constantine'] },
  TN: { code: 'TN', name_en: 'Tunisia', name_ar: 'تونس', dial: '216', nationalLength: [8], startsWith: /^[2459]/, currency: 'TND', currencyAr: 'دينار تونسي', cities: ['Tunis', 'Sfax', 'Sousse'] },
  LY: { code: 'LY', name_en: 'Libya', name_ar: 'ليبيا', dial: '218', nationalLength: [9], startsWith: /^9/, currency: 'LYD', currencyAr: 'دينار ليبي', cities: ['Tripoli', 'Benghazi', 'Misrata'] },
};

const BY_CURRENCY: Record<string, CountryCode> = Object.fromEntries(
  Object.values(COUNTRIES).filter((c) => c.code !== 'LB').map((c) => [c.currency, c.code]),
) as Record<string, CountryCode>;

export function isCountryCode(v: unknown): v is CountryCode {
  return typeof v === 'string' && v in COUNTRIES;
}

export function countryForCurrency(cur: string | undefined | null): CountryCode | null {
  return cur ? BY_CURRENCY[cur.toUpperCase()] ?? null : null;
}

export function currencyLabelAr(cur: string): string {
  const code = countryForCurrency(cur);
  return code ? COUNTRIES[code].currencyAr : cur;
}

// ---------------------------------------------------------------------------
// Phone validation (fake-order catching)
// ---------------------------------------------------------------------------
export type PhoneCheck =
  | { ok: true; normalized: string; country: CountryCode | 'other' }
  | { ok: false; reason: string };

/** Digits only, international prefix stripped ("+", "00"). Null if not a phone at all. */
function digitsOf(raw: string): { digits: string; international: boolean } | null {
  const cleaned = raw.replace(/[\s\-().]/g, '').replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)));
  if (!/^[+]?\d+$/.test(cleaned)) return null;
  if (cleaned.startsWith('+')) return { digits: cleaned.slice(1), international: true };
  if (cleaned.startsWith('00')) return { digits: cleaned.slice(2), international: true };
  return { digits: cleaned, international: false };
}

/**
 * Validate a customer phone number.
 * - With a country code (+966…, 00212…): checked against that country's rules.
 * - Without one: checked against the STORE's country first (a Kuwaiti store's
 *   customers write 8-digit local numbers), then every other country we know.
 * - Rejects all-same digits and anything too short to be real.
 */
export function validatePhone(raw: string, storeCountry: CountryCode = 'SA'): PhoneCheck {
  const parsed = digitsOf(raw);
  if (!parsed || parsed.digits.length < 7 || parsed.digits.length > 15) {
    return { ok: false, reason: 'too short or invalid characters' };
  }
  const { digits, international } = parsed;
  const fits = (c: Country, national: string) => c.nationalLength.includes(national.length) && c.startsWith.test(national);

  if (international) {
    const country = Object.values(COUNTRIES)
      .sort((a, b) => b.dial.length - a.dial.length)
      .find((c) => digits.startsWith(c.dial));
    if (country) {
      const national = digits.slice(country.dial.length).replace(/^0/, '');
      if (/^(\d)\1+$/.test(national)) return { ok: false, reason: 'all digits are the same' };
      if (!fits(country, national)) {
        return { ok: false, reason: `${country.name_en} numbers are ${country.nationalLength.join(' or ')} digits after +${country.dial}` };
      }
      return { ok: true, normalized: `+${country.dial}${national}`, country: country.code };
    }
    if (digits.length < 9) return { ok: false, reason: 'too short — a real number has at least 9 digits' };
    if (/^(\d)\1+$/.test(digits)) return { ok: false, reason: 'all digits are the same' };
    return { ok: true, normalized: `+${digits}`, country: 'other' };
  }

  const national = digits.replace(/^0/, '');
  if (/^(\d)\1+$/.test(national)) return { ok: false, reason: 'all digits are the same' };
  const home = COUNTRIES[storeCountry];
  const candidates = [home, ...Object.values(COUNTRIES).filter((c) => c.code !== storeCountry)];
  const match = candidates.find((c) => fits(c, national));
  if (match) return { ok: true, normalized: `+${match.dial}${national}`, country: match.code };
  if (national.length < home.nationalLength[0]) {
    return { ok: false, reason: `too short — a ${home.name_en} number has ${home.nationalLength.join(' or ')} digits` };
  }
  return { ok: false, reason: `unrecognised number — send it with the country code, e.g. +${home.dial} …` };
}
