import { createHash } from 'node:crypto';
import { mergeLocalizedAcceptedAnswers } from '../../lib/localization.js';
import { fuzzyMatchesAnswer } from '../daily-challenges/verified/answer-matching.js';
import { readCountdown } from '../daily-challenges/verified/countdown.read.js';
import { ROOM_LOCALES } from '../room/room.types.js';

// The points every home item has to pass before a player gets it, and the two that code can judge by itself. Pure.

export const POINTS = ['a', 'b', 'c', 'd', 'e', 'f', 'g'] as const;
export type Point = (typeof POINTS)[number];
/** The dailies with home places. Money Drop's answers are chosen, not typed: it has no point g. */
export const HOME_GAMES = {
  moneyDrop: { name: 'Money Drop', questionType: 'mcq_single', points: ['a', 'b', 'c', 'd', 'e', 'f'] },
  careerPath: { name: 'Career Path', questionType: 'career_path', points: POINTS },
  missingXi: { name: 'Missing XI', questionType: 'missing_xi', points: POINTS },
  countdown: { name: 'Countdown', questionType: 'countdown_list', points: POINTS },
} as const satisfies Record<string, { name: string; questionType: string; points: readonly Point[] }>;
export type HomeGame = keyof typeof HOME_GAMES;
export const isHomeGame = (game: string): game is HomeGame => Object.hasOwn(HOME_GAMES, game);

type Text = Record<string, string>;
export interface HomeQuestion { id: string; difficulty: string; prompt: Text | null; payload: Record<string, unknown> }
interface Named { id: string; name: Text; accepted: string[] }
/** What a question says and what it counts as right. Null: a payload this game does not know. */
interface Parts { texts: Text[]; right: Named[] }

const list = (v: unknown): Array<Record<string, unknown>> => (Array.isArray(v) ? v.filter((x) => x && typeof x === 'object') : []);
const text = (v: unknown): Text => (v && typeof v === 'object' ? (v as Text) : {});
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

export function partsOf({ prompt, payload }: HomeQuestion): Parts | null {
  switch (payload.type) {
    case 'mcq_single': {
      const options = list(payload.options);
      const right = options.filter((o) => o.is_correct === true).map((o) => ({ id: 'right', name: text(o.text), accepted: [] }));
      return right.length === 1 ? { texts: [text(prompt), ...options.map((o) => text(o.text))], right } : null;
    }
    case 'career_path': {
      const name = text(payload.display_answer);
      return { texts: [name, ...list(payload.clubs).map(text)], right: [{ id: 'man', name, accepted: strings(payload.accepted_answers) }] };
    }
    case 'missing_xi': {
      const right = list(payload.slots).map((s) => ({ id: String(s.id), name: text(s.name), accepted: strings(s.accepted_answers) }));
      return { texts: [text(payload.team), text(payload.opponent), text(payload.match_label), ...right.map((r) => r.name)], right };
    }
    case 'countdown_list': {
      const right = list(payload.answer_groups).map((g) => ({ id: String(g.id), name: text(g.display), accepted: strings(g.accepted_answers) }));
      return { texts: [text(payload.prompt), ...right.map((r) => r.name)], right };
    }
    default: return null;
  }
}

const inOrder = (t: Text) => ROOM_LOCALES.map((l) => t[l] ?? '');
/**
 * A hash of what a point is about, so that a check falls away with a change of just that: another Greek spelling does not
 * undo the second reader's answer, which was given on the English text.
 */
export function seenOf(point: Point, question: HomeQuestion): string | null {
  const parts = partsOf(question);
  if (!parts) return null;
  const fact = [parts.texts.map((t) => t.en ?? ''), parts.right.map((r) => r.name.en ?? '')];
  const about = point === 'e' ? [...fact, question.difficulty]
    : point === 'f' ? parts.texts.map(inOrder)
      : point === 'g' ? parts.right.map((r) => [r.id, inOrder(r.name), r.accepted])
        : fact;
  return createHash('md5').update(JSON.stringify(about)).digest('hex');
}

const SCRIPTS: Record<string, RegExp> = { ka: /[Ⴀ-ჿ]/, ru: /[Ѐ-ӿ]/, el: /[Ͱ-Ͽἀ-῿]/, ar: /[؀-ۿ]/ };
const ANY_SCRIPT = /[Ⴀ-ჿЀ-ӿͰ-Ͽἀ-῿؀-ۿ]/;
const LEFT_OVER = /�|\{\{|\}\}|undefined|&#\d|<[a-z/]/;
/** A word that is written, not a sign, a number or initials ("FC", "1-1"). */
const WORD = /\p{Lu}?\p{Ll}{2}/u;
/** Greek keeps the names of competitions in Latin letters. */
const COMPETITION = /League|UEFA|Euro\b|Cup|Copa|Coppa|Supercoppa/;

/** Point f by code: every text in all twelve languages, in the letters of its language. Whether it reads well, code cannot say. */
export function lettersTrouble(question: HomeQuestion): string[] {
  const parts = partsOf(question);
  if (!parts) return ['a question this game does not know'];
  return parts.texts.flatMap((t) => ROOM_LOCALES.flatMap((l) => {
    const v = t[l]?.trim();
    if (!v) return [`${l}: missing (${(t.en ?? '').slice(0, 40)})`];
    if (LEFT_OVER.test(v)) return [`${l}: ${v.slice(0, 40)}`];
    const script = SCRIPTS[l];
    if (!script) return ANY_SCRIPT.test(v) ? [`${l}: ${v.slice(0, 40)}`] : [];
    return !script.test(v) && WORD.test(v) && !(l === 'el' && COMPETITION.test(v)) ? [`${l}: ${v.slice(0, 40)}`] : [];
  }));
}

const plain = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
/** The dailies whose list can lack an answer: typed answers alone do not settle point g, somebody has to search for missing ones. */
export const NEEDS_SEARCH: ReadonlySet<HomeGame> = new Set(['countdown']);

/** Point g by code: each right answer typed in every language, as written and without its marks, read the way the game reads it. */
export function typedTrouble(question: HomeQuestion): string[] {
  const parts = partsOf(question);
  if (!parts) return ['a question this game does not know'];
  const groups = parts.right.map((r) => ({ id: r.id, display: r.name.en ?? '', acceptedAnswers: mergeLocalizedAcceptedAnswers(r.accepted, r.name) }));
  const all = groups.map((g) => g.id);
  const read = (id: string, typed: string, acceptedAnswers: string[]) => (question.payload.type === 'countdown_list'
    // A name two answers share counts for whichever is still open.
    ? readCountdown(typed, groups, []) === id || readCountdown(typed, groups, all.filter((x) => x !== id)) === id
    : fuzzyMatchesAnswer(typed, acceptedAnswers));
  return parts.right.flatMap((r, i) => ROOM_LOCALES.flatMap((l) => {
    const name = r.name[l];
    if (!name) return [`${l}: no name for ${r.name.en ?? r.id}`];
    return [...new Set([name, plain(name)])].filter((typed) => !read(r.id, typed, groups[i]!.acceptedAnswers)).map((typed) => `${l}: ${typed}`);
  }));
}

/** How an item reads to a person in HQ: what is asked, and under it the options, the clubs, the eleven or the list. */
export function shownOf(question: HomeQuestion): { title: string; lines: Array<{ text: string; mark: 'right' | 'wrong' | null }> } {
  const { prompt, payload } = question;
  const en = (v: unknown) => text(v).en ?? '';
  switch (payload.type) {
    case 'mcq_single': return { title: en(prompt), lines: list(payload.options).map((o) => ({ text: en(o.text), mark: o.is_correct === true ? 'right' : 'wrong' })) };
    case 'career_path': return { title: en(payload.display_answer), lines: [{ text: list(payload.clubs).map(en).join(', '), mark: null }] };
    case 'missing_xi': return { title: `${en(payload.team)} v ${en(payload.opponent)}, ${en(payload.match_label)}`, lines: [{ text: list(payload.slots).map((s) => en(s.name)).join(', '), mark: null }] };
    case 'countdown_list': return { title: en(payload.prompt), lines: [{ text: list(payload.answer_groups).map((g) => en(g.display)).join(', '), mark: null }] };
    default: return { title: en(prompt), lines: [] };
  }
}

/** The parts of a question that no check point looks at by itself (harness.local_parts: `w`, `c`, `r`): every language of its words, its clue, and whatever else a player reads or is scored by. */
export const UNREAD_PARTS = ['words', 'clue', 'facts'] as const;
export type UnreadPart = (typeof UNREAD_PARTS)[number];
export interface UnreadLine { label: string; text: string }
/** All of one part, to be read by a person: what harness.local_parts hashes for it, and nothing left out. */
export function linesOf(part: UnreadPart, question: HomeQuestion & { explanation: Text | null }): UnreadLine[] {
  const { payload, explanation } = question;
  if (part !== 'facts') {
    const texts = part === 'clue' ? [explanation ?? {}] : wordsOf(question);
    const langs = [...new Set([...ROOM_LOCALES, ...texts.flatMap((t) => Object.keys(t))])];
    return langs.map((l) => ({ label: l, text: texts.map((t) => t[l] ?? '—').join(' · ') }));
  }
  const without = (v: Record<string, unknown>, keys: readonly string[]) => Object.entries(v).filter(([k]) => !keys.includes(k));
  const say = (entries: Array<[string, unknown]>) => entries.map(([k, v]) => `${k}: ${typeof v === 'object' && v !== null ? JSON.stringify(v) : String(v)}`).join(', ');
  const rest = without(payload, ['type', 'score_checked', 'verified', ...WORDS_IN[String(payload.type)] ?? []]);
  const source = (payload.verified as { source?: unknown } | undefined)?.source;
  return [
    ...rest.map(([k, v]) => ({ label: k, text: typeof v === 'object' && v !== null ? JSON.stringify(v) : String(v) })),
    ...(source === undefined ? [] : [{ label: 'source', text: String(source) }]),
    ...[...list(payload.slots).map((s) => ({ of: s, name: text(s.name) })), ...list(payload.answer_groups).map((g) => ({ of: g, name: text(g.display) }))]
      .map(({ of, name }) => ({ label: name.en ?? '', text: say(without(of, ['name', 'display', 'accepted_answers'])) })),
  ];
}
/** Where a payload keeps its words, and what is typed: no part of the facts. */
const WORDS_IN: Record<string, readonly string[]> = {
  mcq_single: ['options'], career_path: ['clubs', 'display_answer', 'accepted_answers'], missing_xi: ['team', 'opponent', 'match_label', 'slots'], countdown_list: ['prompt', 'answer_groups'],
};
/** Every text of it, the right option marked. */
function wordsOf(question: HomeQuestion): Text[] {
  if (question.payload.type === 'mcq_single') return [text(question.prompt), ...list(question.payload.options).map((o) => (o.is_correct === true ? Object.fromEntries(Object.entries(text(o.text)).map(([l, t]) => [l, `✓ ${t}`])) : text(o.text)))];
  const parts = partsOf(question);
  // The question of the game itself stands above the clubs, the eleven or the list, where there is one.
  return [...(question.prompt ? [question.prompt] : []), ...(parts?.texts ?? [])];
}

export type State = 'passed' | 'failed' | 'not done';
export interface CheckRow { point: Point; market: string; passed: boolean; guess: boolean; seen: string; note: string | null; checked_by: string }
/** Each point as it stands for one country. A check made on another text is as none. */
export function statesOf(game: HomeGame, market: string, question: HomeQuestion, checks: readonly CheckRow[]): Array<{ point: Point; state: State; guess: boolean; note: string | null; by: string | null }> {
  return HOME_GAMES[game].points.map((point) => {
    const c = checks.find((x) => x.point === point && x.market === (point === 'c' ? market : '') && x.seen === seenOf(point, question));
    return { point, state: c ? (c.passed ? 'passed' : 'failed') : 'not done', guess: c?.guess ?? false, note: c?.note ?? null, by: c?.checked_by ?? null };
  });
}
