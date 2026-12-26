import { z } from 'zod';
import { foldLatin } from '../../lib/latin-fold.js';
import { ROOM_LOCALES } from '../room/room.types.js';

// The title and the answers of a goal that goes into the game by itself. They are written here, in every language, from
// the row our football database has on the match and the names stored with it. Nothing of the texts the goal had is read,
// so nothing in them can be wrong. Where one name is missing, the goal waits for a person.

type Locale = (typeof ROOM_LOCALES)[number];
/** Lower-case, without accents, one space between words; every alphabet stays. */
export const simple = (s: string): string => foldLatin(s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()).replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** The years a line names, also as '88. */
export const yearsIn = (text: string): number[] => [...text.matchAll(/(?<!\d)(?:19|20)\d{2}(?!\d)|['’‘](\d{2})(?!\d)/g)].map((m) => (m[1] ? Number(m[1]) + (Number(m[1]) < 40 ? 2000 : 1900) : Number(m[0])));

/** A man or a side: every name we have stored, `latin` for all languages and the rest for their own, and in `say` the one of them that we write in each language. */
export const namedSchema = z.object({ latin: z.array(z.string().min(1)).min(1).max(60), say: z.record(z.string(), z.string()).optional() }).catchall(z.array(z.string().min(1)).max(60));
export type Named = z.infer<typeof namedSchema>;
const key = (s: string) => simple(s.replace(/&/g, ' '));
const has = (list: unknown, name: string) => Array.isArray(list) && key(name) !== '' && list.some((n) => key(String(n)) === key(name));
/** Whether this is him by a whole name of his. A surname alone may be his brother's. */
export const isNamed = (text: string, who: Named): boolean => has(who.latin, text) || has(who.en, text);
const sameOne = (a: Named, b: Named) => a.latin.some((n) => isNamed(n, b));

/** A goal that was scored, as an answer names it. */
/** The footballer behind a name: his row among the people of our football database, which holds no country and no club. */
export const personSchema = z.object({ id: z.string().regex(/^(?:pid|wd|tm):\S+$/), name: z.string().min(1) }).nullable().default(null);
export const goalNamedSchema = z.object({ scorer: namedSchema, person: personSchema, home: namedSchema, away: namedSchema, played: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), source: z.string().min(1) });
export type GoalNamed = z.infer<typeof goalNamedSchema>;

/** Between the two sides: a sign or a word after which no language bends the name. */
const VERSUS: Readonly<Partial<Record<Locale, string>>> = { en: 'vs', es: 'vs', id: 'vs', pt: 'x', ar: 'ضد' };
const SCRIPT: Readonly<Partial<Record<Locale, RegExp>>> = { ka: /^[\p{Script=Georgian}\p{N}\p{P}\s]+$/u, ru: /^[\p{Script=Cyrillic}\p{N}\p{P}\s]+$/u, el: /^[\p{Script=Greek}\p{M}\p{N}\p{P}\s]+$/u, ar: /^[\p{Script=Arabic}\p{M}\p{N}\p{P}\s]+$/u };
const LATIN = /^[\p{Script=Latin}\p{M}\p{N}\p{P}\s&]+$/u;
/** One name and nothing beside it: no comma, no bracket, no dash that could begin another part, no year or score. */
const ONE_NAME = /^(?=.{2,40}$)(?!.*(?:\s[-–—]|[-–—]\s|\s{2}|\d{3}|\d\D+\d))[\p{L}\p{M}\p{N} .'’&·-]+$/u;
/** The name we write for him in this language; null when there is none, or when it is not one of the stored ones in the letters of that language. */
function written(who: Named, l: Locale): string | null {
  const name = who.say?.[l]?.trim() ?? '';
  return ONE_NAME.test(name) && (SCRIPT[l] ?? LATIN).test(name) && [...who.latin, ...((who[l] as string[] | undefined) ?? [])].includes(name) ? name : null;
}

export interface Built { title: Record<string, string>; options: Array<{ id: string; text: Record<string, string>; is_correct: boolean }> }
/** Pure: the title and the four answers of this goal in every language, or what is missing for them. */
export function builtTexts(goal: GoalNamed, wrong: readonly GoalNamed[]): Built | { missing: string[] } {
  if (wrong.length !== 3) return { missing: [`Our football database has ${wrong.length} other goals to stand beside it as wrong answers; it takes 3`] };
  const all = [goal, ...wrong];
  const year = (g: GoalNamed) => g.played.slice(0, 4);
  const sides = all.flatMap((g) => [g.home, g.away]);
  const no = (why: string) => ({ missing: [why] });
  for (const g of all) {
    if (sameOne(g.home, g.away)) return no(`Our football database has ${g.home.latin[0]} on both sides of one match`);
    if (sides.some((s) => sameOne(g.scorer, s))) return no(`${g.scorer.latin[0]} is the name of a side, not of a man`);
    if (!g.person || !isNamed(g.person.name, g.scorer)) return no(`Our football database has no footballer behind the name ${g.scorer.latin[0]}`);
  }
  if (all.some((a) => all.some((b) => (a.person!.id === b.person!.id) !== sameOne(a.scorer, b.scorer)))) return no('Two footballers of the answers have one name, or one has two');
  // The same man against the same side in the same year would be a second right answer.
  const same = (a: GoalNamed, b: GoalNamed) => sameOne(a.scorer, b.scorer) && year(a) === year(b) && ((sameOne(a.home, b.home) && sameOne(a.away, b.away)) || (sameOne(a.home, b.away) && sameOne(a.away, b.home)));
  if (all.some((a, i) => all.some((b, j) => j > i && same(a, b)))) return no('Two of the answers name the same goal');
  const missing = new Set<string>();
  const texts = all.map((g) => Object.fromEntries(ROOM_LOCALES.map((l) => {
    const [scorer, home, away] = [g.scorer, g.home, g.away].map((who) => { const name = written(who, l); if (!name) missing.add(`We have no name to write for ${who.latin[0]} in “${l}”`); return name; });
    return [l, `${scorer} — ${home} ${VERSUS[l] ?? '–'} ${away}${l === 'ar' ? '،' : ','} ${year(g)}`];
  })));
  if (missing.size) return { missing: [...missing] };
  for (const l of ROOM_LOCALES) if (new Set(texts.map((t) => key(t[l]!))).size !== texts.length) return no(`Two of the answers read the same in “${l}”`);
  return { title: texts[0]!, options: texts.map((text, i) => ({ id: 'abcd'[i]!, text, is_correct: i === 0 })) };
}
