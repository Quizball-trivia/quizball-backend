import { z } from 'zod';
import type { NewGame } from '../../src/modules/games/new-games.js';
import type { NewGameCode } from '../../src/modules/new-games/new-games.code.js';
import { rejected } from '../../src/modules/daily/daily.errors.js';
import { ROOM_LOCALES } from '../../src/modules/room/room.types.js';

// An invented game, as somebody would write one: its entry, and its code. No footballer, club or question here is real.

const text = (en: string) => Object.fromEntries(ROOM_LOCALES.map((l) => [l, l === 'en' ? en : `${en} (${l})`]));
const text12 = z.record(z.string(), z.string());

export const MOON_BALL: NewGame = {
  name: 'Moon Ball', what: 'Which moon club did all three players play for', starts: '2027-01-04', ranked: '2027-01-11', puzzles: 3, best: 30, ahead: 30, rest: 20,
  content: 'Three questions, each with three clubs', how: 'Drawn from the moon records', from: 'answers', shares: [],
  reading: { about: 'Three moon players are shown. The player picks the club all of them played for.', good: 'at least one of the three is well known.', weak: { unknown: 'nobody knows any of the three' } },
  rules: ['A player played for a club when he played at least one match for it.'],
  facts: { test: 'tests/games/new-games.test.ts#are full, ask nothing twice while it rests', source: 'the moon records' },
};

const part = z.object({ key: z.string(), players: z.array(z.string()).length(3), clubs: z.array(text12).length(3), answer: z.number().int().min(0).max(2) });
type MoonPart = z.infer<typeof part>;
interface MoonState { began: number | null; picks: Array<number | null>; open: boolean; dl: number | null; ended: number | null }
const QUESTION_MS = 20_000;
const settle = (s: MoonState, pick: number | null, at: number): MoonState => ({ ...s, picks: [...s.picks, pick], open: false, dl: null, ended: s.picks.length === 2 ? at : null });

/** Clubs of the invented records. A test may leave out a language, or have fewer of them. */
export const moon = { clubs: 200, lacks: '' };
export const MOON_CODE: NewGameCode<MoonState, MoonPart> = {
  part,
  make: async (_db, ask) => Array.from({ length: moon.clubs }, (_, i) => i).map((i) => ({ i, by: ask.random() })).sort((a, b) => a.by - b.by)
    .map(({ i }) => ({ key: `club-${i}`, players: [1, 2, 3].map((n) => `Player ${i}-${n}`), clubs: [i, i + 1000, i + 2000].map((c) => ({ ...text(`Crater ${c}`), ...(moon.lacks && { [moon.lacks]: '' }) })), answer: 0 }))
    .filter((p) => !ask.taken.has(p.key)).slice(0, ask.count),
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
