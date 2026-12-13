/**
 * lang.ts — which language to answer in.
 *
 * The agent answers in ONE language: the customer's. Arabic script and
 * Arabizi (Darija / Gulf / Egyptian written in Latin letters: "chhal",
 * "nheb", "slm") → Arabic; French words → French; English words → English.
 *
 * Short neutral messages ("M", "Oran", a phone number, "??", "done") say
 * nothing about the language, so the customer's last known language is
 * remembered per sender (context store, 30 days). A brand-new customer
 * who only sent something neutral gets the store's default (Arabic).
 */
import { ctx } from '../core/context.js';

export type Lang = 'ar' | 'fr' | 'en';
export const LANGS: Lang[] = ['ar', 'fr', 'en'];

const ARABIC_SCRIPT = /[؀-ۿ]/;
/** Arabizi: Arabic dialect in Latin letters (Maghreb, Gulf, Egypt, Levant). */
const ARABIZI = /\b(slm|slt|salam|salamo|salamou|cha?h?al|ch7al|cha7al|bch7al|bchhal|9adach|kadach|9addah|bkam|bikam|bghit|nbghi|nheb|n7eb|nhab|habit|wach|wech|wesh|kayn|kayen|kain|3andkom|3ndkom|3la|m3a|bezaf|bzaf|chokran|choukran|shukran|sahit|saha|yak|inchallah|nchallah|wallah|khoya|khti|ukhti|habibti|mabghitch|ma bghitch|nlghi|ndir|tawsil|twsil)\b/;
const FRENCH = /\b(je|j'|j’|veux|voudrais|voudrai|commande|commander|prix|combien|merci|bonjour|bonsoir|salut|svp|stp|s'il|s’il|vous|taille|tailles|livraison|annuler|annule|annulez|annulé|oui|disponible|dispo|est-ce|c'est|c’est|pour|avec|quelle|quel|ma|mon|mes|votre|vos|ville|nom|numéro|telephone|téléphone)\b/;
const ENGLISH = /\b(i|i'm|i’m|want|wanna|order|please|pls|plz|price|how|what|where|when|size|sizes|hello|hi|hey|thanks|thank|yes|yeah|cancel|delivery|shipping|my|the|is|do|does|you|can|available|much|buy|need)\b/;

/** The language a message is written in, or null when it gives no clue. */
export function detectLang(text: string): Lang | null {
  if (ARABIC_SCRIPT.test(text)) return 'ar';
  const t = text.toLowerCase();
  if (ARABIZI.test(t)) return 'ar';
  if (FRENCH.test(t) || /[éèêàçùâîô]/.test(t)) return 'fr';
  if (ENGLISH.test(t)) return 'en';
  return null;
}

const LANG_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** The language to answer this sender in, and remember it for next time. */
export async function resolveLang(sender: string, text: string): Promise<Lang> {
  const detected = detectLang(text);
  try {
    if (detected) {
      await ctx().kvSet(`lang:${sender}`, detected, LANG_TTL_MS);
      return detected;
    }
    const saved = await ctx().kvGet(`lang:${sender}`);
    if (saved === 'ar' || saved === 'fr' || saved === 'en') return saved;
  } catch {
    /* context store unavailable — fall through to the detected/default language */
  }
  return detected ?? 'ar';
}

/** Read-only: the remembered language (for replies sent outside a message, e.g. reminders). */
export async function savedLang(sender: string): Promise<Lang> {
  try {
    const saved = await ctx().kvGet(`lang:${sender}`);
    if (saved === 'ar' || saved === 'fr' || saved === 'en') return saved;
  } catch {
    /* default below */
  }
  return 'ar';
}
