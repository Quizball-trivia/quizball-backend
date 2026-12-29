import { z } from 'zod';
import { localizedTextSchema, type LocalizedText } from '../../src/modules/games/languages.js';
import type { NewGame } from '../../src/modules/games/new-games.js';
import type { NewGameCode } from '../../src/modules/new-games/new-games.code.js';
import { rejected } from '../../src/modules/daily/daily.errors.js';
import { ROOM_LOCALES } from '../../src/modules/room/room.types.js';

// An invented game, as somebody would write one: its entry, its records, and its code. No footballer, club or question here is real.

const text = (en: string): LocalizedText => Object.fromEntries(ROOM_LOCALES.map((l) => [l, l === 'en' ? en : `${en} (${l})`])) as LocalizedText;

export interface MoonRecord { club: string; players: readonly string[] }

export const MOON_BALL: NewGame = {
  name: 'Moon Ball', what: 'Which moon club did all three players play for', starts: '2027-01-04', ranked: '2027-01-11', puzzles: 3, best: 30, ahead: 30, rest: 20,
  typed: false, clocked: true,
  content: 'Three questions, each with three clubs', how: 'Drawn from the moon records', from: 'answers', shares: [],
  reading: { about: 'Three moon players are shown. The player picks the club all of them played for.', good: 'at least one of the three is well known.', weak: { unknown: 'nobody knows any of the three' } },
  rules: ['A player played for a club when he played at least one match for it.'],
  facts: { test: 'tests/games/moon-ball.facts.test.ts#checks moon records: every puzzle names a club all three players played for and no wrong club does', source: 'the moon records' },
};

const part = z.object({ key: z.string(), players: z.array(z.string()).length(3), clubs: z.array(localizedTextSchema).length(3), answer: z.number().int().min(0).max(2) });
export type MoonPart = z.infer<typeof part>;
interface MoonState { began: number | null; picks: Array<number | null>; open: boolean; dl: number | null; ended: number | null }
const QUESTION_MS = 20_000;
const settle = (s: MoonState, pick: number | null, at: number): MoonState => ({ ...s, picks: [...s.picks, pick], open: false, dl: null, ended: s.picks.length === 2 ? at : null });

/** Invented club roster records for tests. A test may limit clubs, omit a language, or inject bad records. */
export const moon: { clubs: number; lacks: string; records: MoonRecord[] | null } = { clubs: 200, lacks: '', records: null };

export function defaultMoonRecords(count: number): MoonRecord[] {
  return Array.from({ length: count }, (_, i) => ({
    club: `Crater ${i}`,
    players: [1, 2, 3].map((n) => `Player ${i}-${n}`),
  }));
}

/** Pure fact check over moon records: true only when all 3 players played for the answer club and NOT all 3 played for any distractor. */
export function moonPuzzleFitsRecords(candidate: { players: readonly string[]; clubNames: readonly string[]; answer: number }, records: readonly MoonRecord[]): boolean {
  const byClub = new Map(records.map((r) => [r.club, new Set(r.players)]));
  const allPlayed = (club: string) => {
    const squad = byClub.get(club);
    return !!squad && candidate.players.every((p) => squad.has(p));
  };
  const rightClub = candidate.clubNames[candidate.answer];
  if (!rightClub || !allPlayed(rightClub)) return false;
  return candidate.clubNames.every((club, idx) => idx === candidate.answer || !allPlayed(club));
}

export function buildMoonPuzzles(records: readonly MoonRecord[], ask: { count: number; random: () => number; taken: ReadonlySet<string> }): MoonPart[] {
  const order = records.map((rec, i) => ({ rec, i, by: ask.random() })).sort((a, b) => a.by - b.by);
  const out: MoonPart[] = [];
  for (const { rec, i } of order) {
    if (out.length >= ask.count) break;
    const key = `club-${i}`;
    if (ask.taken.has(key) || rec.players.length < 3) continue;
    const players = rec.players.slice(0, 3);
    const distractors = records.filter((other) => other.club !== rec.club && !players.every((p) => other.players.includes(p))).slice(0, 2);
    if (distractors.length < 2) continue;
    const clubNames = [rec.club, distractors[0]!.club, distractors[1]!.club];
    if (!moonPuzzleFitsRecords({ players, clubNames, answer: 0 }, records)) continue;
    const clubs = clubNames.map((name) => ({ ...text(name), ...(moon.lacks ? { [moon.lacks]: '' } : {}) }) as LocalizedText);
    out.push({ key, players, clubs, answer: 0 });
  }
  return out;
}

export const MOON_CODE: NewGameCode<MoonState, MoonPart> = {
  part,
  texts: (p) => ({ clubs: p.clubs }),
  make: async (_db, ask) => buildMoonPuzzles(moon.records ?? defaultMoonRecords(moon.clubs), ask),
  show: (p) => ({ title: p.players.join(', '), lines: [`Right: ${p.clubs[p.answer]!.en}`, `Not: ${p.clubs.filter((_, i) => i !== p.answer).map((c) => c.en).join(', ')}`] }),
  start: () => ({ began: null, picks: [], open: false, dl: null, ended: null }),
  moves: {
    next: { body: {}, play: (s, _parts, _body, now) => { if (s.open || s.ended !== null) throw rejected('open'); return { ...s, began: s.began ?? now, open: true, dl: now + QUESTION_MS }; } },
    answer: { body: { answer: z.enum(['0', '1', '2']) }, play: (s, _parts, body, now) => { if (!s.open) throw rejected('not_open'); return settle(s, Number(body.answer), now); } },
  },
  timeout: (s) => settle(s, null, s.dl!),
  // The right club is first in this invented game, so a run needs no look at the day to know its points.
  over: (s) => (s.ended === null ? null : { score: s.picks.filter((p) => p === 0).length * 10, secs: Math.round((s.ended - s.began!) / 1000) }),
  seen: (s) => s.picks.length + (s.open ? 1 : 0),
  answered: (s) => s.picks.filter((p) => p !== null).length,
  view: (s, parts) => {
    const now = parts?.[s.picks.length];
    return { picks: s.picks, right: parts && s.picks.map((_, i) => parts[i]!.answer), question: s.open && now ? { players: now.players, clubs: now.clubs } : null };
  },
  review: (parts) => ({ parts }),
};
