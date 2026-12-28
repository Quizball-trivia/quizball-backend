import { logger } from '../../core/logger.js';
import { sql } from '../../db/index.js';

// What a football card says, in every language: the name in the reader's letters, and country, league and club from
// fifa_card_words. A word that is not there stays as it stands on the card.

type Db = typeof sql;
export const CARD_LOCALES = ['en', 'es', 'ka', 'tr', 'ru', 'pt', 'de', 'fr', 'el', 'it', 'id', 'ar'] as const;
export type WordKind = 'nation' | 'league' | 'club';

const CYRILLIC = /\p{Script=Cyrillic}/u;
/** Whole names in one script (no letter of another). */
const GREEK_NAME = /^[\p{Script=Greek}\p{M}\s.'’-]+$/u;
const ARABIC_NAME = /^[\p{Script=Arabic}\p{M}\s.'’-]+$/u;
/** The full name in a script among the accepted names: the one with the most words (a surname alone is shorter). */
const longest = (accepted: readonly string[], script: RegExp): string | null =>
  accepted.filter((alias) => /\p{L}/u.test(alias) && script.test(alias))
    .reduce<string | null>((best, alias) => (!best || alias.trim().split(/\s+/).length > best.trim().split(/\s+/).length ? alias : best), null);

/** Pure: the name on a card in a language; null when its letters are not there. Russian, Greek and Arabic names live only in `accepted`. */
export function nameIn(card: { name: string; name_ka: string | null; accepted: readonly string[] }, locale: string | undefined): string | null {
  if (locale === 'ka') return card.name_ka || null;
  if (locale === 'ru') return card.accepted.find((alias) => CYRILLIC.test(alias)) ?? null;
  if (locale === 'el') return longest(card.accepted, GREEK_NAME);
  if (locale === 'ar') return longest(card.accepted, ARABIC_NAME);
  return card.name;
}

export interface CardWords {
  /** The word in a language, else in English, else as it stands on the card. */
  say(kind: WordKind, word: string, locale: string | undefined): string;
  /** A word nobody has to translate (a card without a league) is there. */
  has(kind: WordKind, word: string, locale: string): boolean;
}
/** Pure: the words of the table, ready to be asked. */
export function wordsFrom(rows: ReadonlyArray<{ kind: string; word: string; labels: Record<string, string> }>): CardWords {
  const by = new Map(rows.map((r) => [`${r.kind}:${r.word}`, r.labels]));
  return {
    say: (kind, word, locale) => { const l = by.get(`${kind}:${word}`); return (locale && l?.[locale]) || l?.en || word; },
    has: (kind, word, locale) => !word || !!by.get(`${kind}:${word}`)?.[locale],
  };
}
export const cardWords = async (db: Db): Promise<CardWords> => wordsFrom(await db<Array<{ kind: string; word: string; labels: Record<string, string> }>>`SELECT kind, word, labels FROM fifa_card_words`);

const [KEPT_MS, ASKED_MS] = [10 * 60_000, 30_000];
let known: { at: number; words: CardWords | null } | null = null;
let on: { at: number; yes: boolean } | null = null;
/** Whether HQ deals the days: asked again after half a minute, so that switching it off is felt at once. No when nobody can say. */
async function hqDeals(now: number): Promise<boolean> {
  if (on && now - on.at < ASKED_MS) return on.yes;
  try {
    const [row] = await sql<Array<{ yes: boolean }>>`SELECT value = 'true'::jsonb AS yes FROM harness.policies WHERE key = 'days.card-detective.store'`;
    on = { at: now, yes: row?.yes === true };
  } catch (error) {
    on = { at: now, yes: false };
    throw error;
  }
  return on.yes;
}
/**
 * For the game: a few hundred words that hardly ever change. Null as long as HQ does not deal the days (days.card-detective.store)
 * or no word is loaded: then a card is sent exactly as it was before there were words.
 */
export async function gameWords(now = Date.now()): Promise<CardWords | null> {
  let deals = false;
  try {
    deals = await hqDeals(now);
    if (!deals) return null;
    if (known && now - known.at < KEPT_MS) return known.words;
    const rows = await sql<Array<{ kind: string; word: string; labels: Record<string, string> }>>`SELECT kind, word, labels FROM fifa_card_words`;
    known = { at: now, words: rows.length ? wordsFrom(rows) : null };
    return known.words;
  } catch (error) {
    logger.warn({ err: error }, 'The words of the football cards are unavailable');
    if (!deals) return null;
    if (known) known.at = now - KEPT_MS + ASKED_MS;
    return known?.words ?? null;
  }
}
