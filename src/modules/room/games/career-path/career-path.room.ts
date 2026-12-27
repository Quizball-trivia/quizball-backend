import { z } from 'zod';
import { revisionOf } from '../../../content-gaps/content-gaps.context.js';
import type { RoomEngine } from '../../room.engine.js';
import { CAREER_CLUBS } from '../../room.types.js';
import { acceptedOf, claimSeatsChanged, textIn, textsSchema } from '../claim-duel/claim-duel.js';
import {
  afterOutage, applyCommand, careerPathCommandSchema, careerPathPackSchema, standings, startMatch, tick, viewOf,
  type Career, type CareerPathCommand, type CareerPathContent, type CareerPathState,
} from './career-path.engine.js';

/** The match's difficulty curve. */
export const CP_ORDER = ['easy', 'easy', 'medium', 'easy', 'medium', 'hard', 'medium', 'easy', 'medium', 'hard'] as const;
/** Drawn per career played: spares for careers the screen cannot show and footballers asked twice. */
const SPARE = 3;

/** A published `career_path` question, as the daily Career Path plays it. */
const questionSchema = z.object({ clubs: z.array(textsSchema).min(1), display_answer: textsSchema, accepted_answers: z.array(z.string()) }).passthrough();

export function careerOf(item: { item_id: string; difficulty: string; payload: unknown }): Career | null {
  const q = questionSchema.safeParse(item.payload);
  const difficulty = CP_ORDER.find((d) => d === item.difficulty);
  if (!q.success || !difficulty || q.data.clubs.length < CAREER_CLUBS.min || q.data.clubs.length > CAREER_CLUBS.max) return null;
  return { id: item.item_id, difficulty, clubs: q.data.clubs, answer: q.data.display_answer, accepted: acceptedOf(q.data.accepted_answers, q.data.display_answer) };
}

export const careerPathRoomEngine: RoomEngine<CareerPathContent, CareerPathState, CareerPathCommand, null> = {
  game: 'career_path',
  version: 1,
  commandSchema: careerPathCommandSchema as z.ZodType<CareerPathCommand>,
  parseContent(raw) {
    const parsed = careerPathPackSchema.safeParse(raw);
    return parsed.success ? parsed.data : null;
  },
  parseOptions: (raw) => (raw === null || raw === undefined ? null : undefined),

  /** Ten careers on the difficulty curve, each footballer once, preferring careers neither player met lately. */
  async deal(pick) {
    const wanted: Record<string, number> = {};
    for (const d of CP_ORDER) wanted[d] = (wanted[d] ?? 0) + SPARE;
    const left = (await pick(wanted)).flatMap((item) => careerOf(item) ?? []);
    const met = new Set<string>();
    const careers: Career[] = [];
    for (const d of CP_ORDER) {
      const fresh = (c: Career) => !met.has(textIn(c.answer, 'en').toLowerCase());
      const rated = left.findIndex((c) => c.difficulty === d && fresh(c));
      // A difficulty that ran out must not keep a match from starting.
      const at = rated >= 0 ? rated : left.findIndex(fresh);
      if (at < 0) return null;
      const [next] = left.splice(at, 1);
      met.add(textIn(next.answer, 'en').toLowerCase());
      careers.push(next);
    }
    const content: CareerPathContent = { careers };
    return { itemIds: careers.map((c) => c.id), content };
  },

  start: (seats, _content, nowMs) => startMatch(seats, nowMs),
  tick: (state, content, nowMs) => tick(state, content, nowMs),
  afterOutage: (state, _content, nowMs) => afterOutage(state, nowMs),
  seatsChanged: (state, changes) => claimSeatsChanged<'intro' | 'career' | 'reveal', CareerPathState>(state, changes),
  apply: (state, content, seat, command, nowMs) => applyCommand(state, content, seat, command, nowMs),
  terminal: (state) => (state.phase === 'over' ? 'completed' : state.phase === 'cancelled' ? 'cancelled' : null),
  standings: (state) => standings(state),
  view: (state, content, seat, locale) => viewOf(state, content, seat, locale),

  gaps(before, after, content, seat, command) {
    if (command.type !== 'guess' || after.tries[seat] === before.tries[seat]) return [];
    const career = content.careers[before.career];
    const right = after.phase === 'reveal' && after.results[after.results.length - 1]?.winner === seat;
    return [{ game: 'career_path', boardKey: career.id, context: revisionOf(career, (c: Career) => c.accepted), verdict: right ? 'accepted' : 'miss', text: command.text }];
  },
};
