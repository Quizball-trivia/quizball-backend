import { z } from 'zod';
import { currentFootballerNames, namesPending, type FootballerNames } from '../footballers/footballers.names.js';
import { nameList, readName, readPartOfOne, type NameList } from '../name-reader/name-reader.js';
import { currentTeamNames } from '../name-reader/name-teams.js';
import { normalizeAnswer } from '../name-reader/name-text.js';

export const ULTIMO_LOCALES = ['es', 'en', 'ka', 'tr'] as const;
export type UltimoLocale = (typeof ULTIMO_LOCALES)[number];
/** es/en/ka/tr are required; ru is optional until every category carries it. */
export type LocalizedText = Record<UltimoLocale, string> & { ru?: string; pt?: string; de?: string; id?: string; ar?: string; it?: string; fr?: string; el?: string };

const text = z.string().trim().min(1).max(200);
const localized = z.object({ es: text, en: text, ka: text, tr: text, ru: text.optional(), pt: text.optional(), de: text.optional(), id: text.optional(), ar: text.optional(), it: text.optional(), fr: text.optional(), el: text.optional() });
/** An answer name must be typeable in the answer box (UL_ANSWER_MAX_LENGTH). */
const name = z.string().trim().min(1).max(60);

/**
 * One closed-list category, the unit of both the solo days and the duel pool. Aliases may be in any of the four
 * locales; no normalised name may belong to two answers of one category (the validator and this schema refuse it).
 */
export const ultimoCategorySchema = z.object({
  id: z.string().min(1).max(80),
  difficulty: z.enum(['easy', 'medium', 'hard']),
  title: localized,
  hint: localized,
  /** Who suggested the category (a person's name, shown as-is in every locale), when it came from a player. */
  credit: name.optional(),
  answers: z.array(z.object({
    id: z.string().min(1).max(80),
    display: z.object({ es: name, en: name, ka: name, tr: name, ru: name.optional(), pt: name.optional(), de: name.optional(), id: name.optional(), ar: name.optional(), it: name.optional(), fr: name.optional(), el: name.optional() }),
    aliases: z.array(name).max(40),
  })).min(8).max(60),
}).superRefine((category, ctx) => {
  const owner = new Map<string, string>();
  const ids = new Set<string>();
  for (const answer of category.answers) {
    if (ids.has(answer.id)) ctx.addIssue({ code: 'custom', message: `duplicate answer id ${answer.id}`, path: ['answers'] });
    ids.add(answer.id);
    for (const name of [...Object.values(answer.display), ...answer.aliases]) {
      const key = normalizeAnswer(name);
      if (!key) continue;
      const seen = owner.get(key);
      if (seen && seen !== answer.id) ctx.addIssue({ code: 'custom', message: `"${key}" names both ${seen} and ${answer.id}`, path: ['answers'] });
      owner.set(key, answer.id);
    }
  }
});
export type UltimoCategory = z.infer<typeof ultimoCategorySchema>;

export type Match = { kind: 'answer'; index: number } | { kind: 'ambiguous' } | { kind: 'none' };

const lists = new WeakMap<UltimoCategory, NameList>();
function listOf(category: UltimoCategory): NameList {
  let list = lists.get(category);
  // Categories list footballers, clubs or countries: the reader finds out which.
  if (!list) lists.set(category, (list = nameList(category.answers.map((answer) => ({ names: Object.values(answer.display), aliases: answer.aliases })))));
  return list;
}

/**
 * Which answer a typed text names, judged against the whole category by the shared reader (name-reader.ts). Whether it
 * was already said is the caller's check, so an ambiguous surname never becomes free once the others are said. A text
 * that fits several answers is ambiguous: the player is asked for the full name and loses nothing.
 */
export function matchAnswer(category: UltimoCategory, raw: string, names: FootballerNames | null = currentFootballerNames()): Match {
  const read = readName(listOf(category), raw, names, { whole: true });
  return read.kind === 'one' ? { kind: 'answer', index: read.index } : read.kind === 'several' ? { kind: 'ambiguous' } : { kind: 'none' };
}

/**
 * The same while the list is played: a word of a club's or a country's name is enough when only one answer still to be
 * said has it ("Rovers"), as a surname is.
 */
export function matchOpenAnswer(category: UltimoCategory, raw: string, said: readonly number[]): Match {
  const match = matchAnswer(category, raw);
  // (Until the footballers' names are loaded a list of people cannot be told from one of clubs.)
  if ((match.kind === 'answer' && !said.includes(match.index)) || namesPending(currentFootballerNames(), raw)) return match;
  const index = readPartOfOne(listOf(category), raw, (i) => !said.includes(i), currentTeamNames());
  return index === null ? match : { kind: 'answer', index };
}

/**
 * Answers no typeable form can name on its own (a display or alias with a letter or digit that resolves to exactly
 * that answer): a list holding one could never be completed. Seeds refuse them.
 */
export function unreachableAnswers(category: UltimoCategory): string[] {
  return category.answers.flatMap((answer, index) => {
    const forms = [...Object.values(answer.display), ...answer.aliases].filter((form) => /[\p{L}\p{N}]/u.test(form));
    const reachable = forms.some((form) => {
      const match = matchAnswer(category, form);
      return match.kind === 'answer' && match.index === index;
    });
    return reachable ? [] : [answer.id];
  });
}

/** Per-answer clock: 20 s, two seconds less after every two answers said, never under 6 s. */
export const UL_TURN_START_MS = 20_000;
export const UL_TURN_STEP_MS = 2_000;
export const UL_TURN_MIN_MS = 6_000;
export const UL_MAX_MISSES = 3;
export const UL_ANSWER_MAX_LENGTH = 60;
export const turnMsFor = (said: number): number => Math.max(UL_TURN_MIN_MS, UL_TURN_START_MS - UL_TURN_STEP_MS * Math.floor(said / 2));

export const copyText = (t: LocalizedText): LocalizedText => ({ es: t.es, en: t.en, ka: t.ka, tr: t.tr, ...(t.ru ? { ru: t.ru } : {}), ...(t.pt ? { pt: t.pt } : {}), ...(t.de ? { de: t.de } : {}), ...(t.id ? { id: t.id } : {}), ...(t.ar ? { ar: t.ar } : {}), ...(t.it ? { it: t.it } : {}), ...(t.fr ? { fr: t.fr } : {}), ...(t.el ? { el: t.el } : {}) });
