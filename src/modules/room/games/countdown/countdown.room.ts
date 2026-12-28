import { z } from 'zod';
import { revisionOf } from '../../../content-gaps/content-gaps.context.js';
import type { RoomEngine } from '../../room.engine.js';
import { acceptedOf, claimSeatsChanged, textsSchema } from '../claim-duel/claim-duel.js';
import {
  afterOutage, applyCommand, CD_MAX_ANSWERS, CD_MIN_ANSWERS, countdownCommandSchema, countdownPackSchema, standings, startMatch, tick, viewOf,
  type CountdownCommand, type CountdownContent, type CountdownList, type CountdownState,
} from './countdown.engine.js';

const DIFFICULTIES = ['easy', 'medium', 'hard'] as const;
/** Lists of each difficulty drawn per match: one is played, the spares cover lists too short or too long to race on. */
const DRAWN = 8;
/** Long enough to fight over, short enough to clear. */
const GOOD = { min: 8, max: 30 };

/** A published `countdown_list` question, as the daily Countdown plays it. */
const questionSchema = z.object({
  prompt: textsSchema,
  answer_groups: z.array(z.object({ display: textsSchema, accepted_answers: z.array(z.string()) }).passthrough()).min(CD_MIN_ANSWERS).max(CD_MAX_ANSWERS),
}).passthrough();

export function listOf(item: { item_id: string; difficulty: string; payload: unknown }): CountdownList | null {
  const q = questionSchema.safeParse(item.payload);
  const difficulty = DIFFICULTIES.find((d) => d === item.difficulty);
  if (!q.success || !difficulty) return null;
  const answers = q.data.answer_groups.map((g) => ({ display: g.display, accepted: acceptedOf(g.accepted_answers, g.display) }));
  return { id: item.item_id, difficulty, prompt: q.data.prompt, answers };
}

export const countdownRoomEngine: RoomEngine<CountdownContent, CountdownState, CountdownCommand, null> = {
  game: 'countdown',
  version: 1,
  commandSchema: countdownCommandSchema as z.ZodType<CountdownCommand>,
  parseContent(raw) {
    const parsed = countdownPackSchema.safeParse(raw);
    return parsed.success ? parsed.data : null;
  },
  parseOptions: (raw) => (raw === null || raw === undefined ? null : undefined),

  /** One list of each difficulty, easy first, preferring lists neither player met lately. */
  async deal(pick) {
    const drawn = (await pick({ easy: DRAWN, medium: DRAWN, hard: DRAWN })).flatMap((item) => listOf(item) ?? []);
    const lists = DIFFICULTIES.map((d) => {
      const of = drawn.filter((l) => l.difficulty === d);
      return of.find((l) => l.answers.length >= GOOD.min && l.answers.length <= GOOD.max) ?? of[0];
    });
    if (lists.some((l) => !l)) return null;
    const content: CountdownContent = { lists };
    return { itemIds: lists.map((l) => l.id), content };
  },

  start: (seats, _content, nowMs) => startMatch(seats, nowMs),
  tick: (state, content, nowMs) => tick(state, content, nowMs),
  afterOutage: (state, _content, nowMs) => afterOutage(state, nowMs),
  seatsChanged: (state, changes) => claimSeatsChanged<'intro' | 'list' | 'reveal', CountdownState>(state, changes),
  apply: (state, content, seat, command, nowMs) => applyCommand(state, content, seat, command, nowMs),
  terminal: (state) => (state.phase === 'over' ? 'completed' : state.phase === 'cancelled' ? 'cancelled' : null),
  standings: (state) => standings(state),
  view: (state, content, seat, locale) => viewOf(state, content, seat, locale),

  /** A name that is on no list never becomes a move, so it is kept from the refusal. */
  refusedGaps(state, content, command, error) {
    if (error !== 'not_on_list') return [];
    const list = content.lists[state.list];
    return [{ game: 'countdown', boardKey: list.id, context: revisionOf(list, (l: CountdownList) => l.answers), verdict: 'miss', text: command.text }];
  },
};
