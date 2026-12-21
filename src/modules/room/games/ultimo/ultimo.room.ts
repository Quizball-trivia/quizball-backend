import { UL_TARGET, UL_TIERS, ultimoDuelEngine, type UltimoCommand, type UltimoDuelContent, type UltimoDuelState } from '../../../duel/engines/ultimo.engine.js';
import { matchAnswer, turnMsFor } from '../../../ultimo/ultimo.match.js';
import type { BotPolicy } from '../../kit/with-bots.js';
import { withBots } from '../../kit/with-bots.js';
import { duelAsRoom, type DuelRoomState } from '../../kit/duel-as-room.js';

/**
 * Último as a ranked 1v1 table: the friend duel's rules (src/modules/duel/engines/ultimo.engine.ts) on the room runtime
 * through `duelAsRoom`, with a computer seat. Five categories, first to three; seats take turns naming members of the
 * category against a clock that shortens; a turn that runs out, or three misses in a row, gives the category away.
 */
type State = DuelRoomState<UltimoDuelState>;
const WANTED = UL_TIERS.reduce<Record<string, number>>((n, tier) => ({ ...n, [tier]: (n[tier] ?? 0) + 1 }), {});
/** counts[0] = turns each seat had that ended; counts[1] = turns it ended by naming a member. */
const HAD = 0;
const NAMED = 1;
/** Category points (a list named in full gives one to both seats). */
const won = (s: UltimoDuelState, seat: number): number => s.scores[seat];

const ultimoRanked = duelAsRoom<UltimoDuelContent, UltimoDuelState, UltimoCommand>(ultimoDuelEngine, {
  async deal(pick) {
    const items = await pick(WANTED);
    const byTier = new Map<string, typeof items>();
    for (const item of items) byTier.set(item.difficulty, [...(byTier.get(item.difficulty) ?? []), item]);
    const dealt = UL_TIERS.map((tier) => byTier.get(tier)?.shift());
    if (dealt.some((item) => !item)) return null;
    return { itemIds: dealt.map((item) => item!.item_id), content: { rounds: dealt.map((item) => item!.payload) } };
  },
  // First to three: three categories finished is the shortest decided match; a seat that stayed with two categories won
  // outright has played one whatever the count (a quitter never denies a 2–0 leader; the same rule as Name Chain).
  unitsPlayed: (s, left) => ([0, 1].some((seat) => !left[seat] && won(s, seat) >= UL_TARGET - 1) ? Math.max(UL_TARGET, s.results.length) : s.results.length),
  decided: (s) => s.phase === 'over',
  // A category point can come from the other seat's clock: the rated outcome gets places, not points.
  placesOnly: true,
  counts: () => [[0, 0], [0, 0]],
  count(before, after, counts) {
    if (before.phase !== 'turn') return counts;
    const seat = before.turn;
    // A member named: the turn ended well. Otherwise a turn that ended the category against the seat (clock or misses).
    if (after.said.length > before.said.length) return [counts[HAD].map((n, i) => n + (i === seat ? 1 : 0)), counts[NAMED].map((n, i) => n + (i === seat ? 1 : 0))];
    if (after.results.length > before.results.length) return [counts[HAD].map((n, i) => n + (i === seat ? 1 : 0)), counts[NAMED]];
    return counts;
  },
  participation: (_s, counts) => [0, 1].map((seat) => ({
    attempted: counts?.[NAMED][seat] ?? 0, total: counts ? counts[HAD][seat] : null, scored: (counts?.[NAMED][seat] ?? 0) > 0,
  })),
});

/**
 * The computer seat: on its turn it names a member of the category nobody has said yet, or has none and lets the clock
 * run, as people mostly do (it never types a wrong name). Set against people's friend duels (production aggregates,
 * 180 days to 2026-11-30, about 19,600 categories: four names said per category on average, so a turn is answered
 * about 80% of the time; three in four categories end on the clock): a seat of strength 0.5 answers like that.
 */
export const ULTIMO_BOT_MODEL = 'ultimo-bot-v1';
export const ULTIMO_BOT_DEFAULT_SKILL = 0.5;
const PEOPLE_BLANK = 0.2;
export const blankChance = (skill: number): number => Math.min(0.6, PEOPLE_BLANK * 2 ** ((0.5 - Math.min(1, Math.max(0, skill))) * 2.5));

const ultimoBotPolicy: BotPolicy<State, UltimoDuelContent, UltimoCommand> = {
  decisionKey: (state, seat) => (state.ended === null && state.inner.phase === 'turn' && state.inner.turn === seat ? `turn:${state.inner.c}:${state.inner.said.length}` : null),
  decide(state, content, _seat, rand, skill) {
    // (The think time is drawn first and never depends on the name.)
    const [speed, roll, at] = [rand(), rand(), rand()];
    const s = state.inner;
    const category = content.rounds[s.c];
    if (!category || s.k > 200 || roll < blankChance(skill ?? ULTIMO_BOT_DEFAULT_SKILL)) return null;
    const open = category.answers.map((_, i) => i).filter((i) => !s.said.some((x) => x.a === i));
    // Scaled to the turn's own clock (it shortens to six seconds): between a quarter and three quarters of it.
    const turnMs = turnMsFor(s.said.length);
    const thinkMs = Math.floor(turnMs * (0.25 + 0.5 * speed));
    for (let i = 0; i < open.length; i += 1) {
      const index = open[(Math.floor(at * open.length) + i) % open.length];
      const display = category.answers[index].display;
      const text = (display.en ?? display.es).slice(0, 60);
      // Said as the judge reads it: this member, and nobody else.
      const read = matchAnswer(category, text);
      if (read.kind === 'answer' && read.index === index) return { thinkMs, command: { type: 'answer', cat: s.c, k: s.k, text } };
    }
    return null;
  },
};

/** The only engine of the room game `ultimo` (friend matches are duels on their own runtime). */
export const ULTIMO_ONLINE_VERSION = 1;
export const ultimoOnlineEngine = { ...withBots(ultimoRanked, ultimoBotPolicy), version: ULTIMO_ONLINE_VERSION };
