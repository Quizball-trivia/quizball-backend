import { buscaminasDecided, BM_ROUNDS, BM_TIERS, BM_TURN_MS, buscaminasDuelEngine, type BuscaminasCommand, type BuscaminasDuelContent, type BuscaminasDuelState } from '../../../duel/engines/buscaminas.engine.js';
import type { BotPolicy } from '../../kit/with-bots.js';
import { withBots } from '../../kit/with-bots.js';
import { duelAsRoom, type DuelRoomState } from '../../kit/duel-as-room.js';

/**
 * Football Minesweeper as a ranked 1v1 table: the friend duel's rules (src/modules/duel/engines/buscaminas.engine.ts)
 * on the room runtime through `duelAsRoom`, with a computer seat. Ten categories of sixteen cards, twelve of which
 * fit; seats take turns; a card that does not fit gives the round to the other seat. A turn that runs out is picked at
 * random by the game; two in a row forfeit.
 */
type State = DuelRoomState<BuscaminasDuelState>;
const WANTED = BM_TIERS.reduce<Record<string, number>>((n, tier) => ({ ...n, [tier]: (n[tier] ?? 0) + 1 }), {});
/** counts[0] = turns each seat had (the clock's picks too); counts[1] = cards each seat picked itself. */
const HAD = 0;
const MADE = 1;

const buscaminasRanked = duelAsRoom<BuscaminasDuelContent, BuscaminasDuelState, BuscaminasCommand>(buscaminasDuelEngine, {
  async deal(pick) {
    const items = await pick(WANTED);
    const byTier = new Map<string, typeof items>();
    for (const item of items) byTier.set(item.difficulty, [...(byTier.get(item.difficulty) ?? []), item]);
    const dealt = BM_TIERS.map((tier) => byTier.get(tier)?.shift());
    if (dealt.some((item) => !item)) return null;
    return { itemIds: dealt.map((item) => item!.item_id), content: { rounds: dealt.map((item) => item!.payload) } };
  },
  unitsPlayed: (s) => s.results.length,
  decided: (s) => s.phase === 'over' || (s.phase === 'reveal' && (s.r >= BM_ROUNDS - 1 || buscaminasDecided(s))),
  counts: () => [[0, 0], [0, 0]],
  count(before, after, counts) {
    // One more card on the same round's table: that seat's turn, by hand or by the clock.
    if (after.r === before.r && after.picks.length === before.picks.length) {
      // The run-out turn that forfeits adds no card: still a turn that seat had.
      const out = [0, 1].find((seat) => after.timeouts[seat] > before.timeouts[seat]);
      return out === undefined ? counts : [counts[HAD].map((n, seat) => n + (seat === out ? 1 : 0)), counts[MADE]];
    }
    if (after.r !== before.r || after.picks.length !== before.picks.length + 1) return counts;
    const pick = after.picks[after.picks.length - 1];
    return [counts[HAD].map((n, seat) => n + (seat === pick.seat ? 1 : 0)), counts[MADE].map((n, seat) => n + (seat === pick.seat && !pick.auto ? 1 : 0))];
  },
  participation: (s, counts) => [0, 1].map((seat) => ({
    attempted: counts?.[MADE][seat] ?? 0, total: counts ? counts[HAD][seat] : null, scored: s.scores[seat] > 0,
  })),
});

/**
 * The computer seat: on its turn it picks a card, a fitting one more often the stronger it is and the easier the
 * category. Set against people's friend duels (production aggregates, 120 days to 2026-11-30, about 27,000 rounds: a
 * round is cleared without a mine in about 40% of easy, 15% of medium and 10% of hard categories, i.e. a pick fits
 * about 93% / 85% / 83% of the time): a seat of strength 0.5 picks like that.
 */
export const BUSCAMINAS_BOT_MODEL = 'buscaminas-bot-v1';
export const BUSCAMINAS_BOT_DEFAULT_SKILL = 0.5;
const THINK_MIN_MS = 3_000;
const THINK_MAX_MS = 14_000;
const PEOPLE_MINE_RATE = { easy: 0.074, medium: 0.146, hard: 0.175 } as const;
/** The chance that the seat's pick is a card that does not fit. */
export const mineChance = (skill: number, tier: keyof typeof PEOPLE_MINE_RATE): number =>
  Math.min(0.6, PEOPLE_MINE_RATE[tier] * 2 ** ((0.5 - Math.min(1, Math.max(0, skill))) * 2));

const buscaminasBotPolicy: BotPolicy<State, BuscaminasDuelContent, BuscaminasCommand> = {
  decisionKey: (state, seat) => (state.ended === null && state.inner.phase === 'turn' && state.inner.turn === seat ? `pick:${state.inner.r}:${state.inner.picks.length}` : null),
  decide(state, content, _seat, rand, skill) {
    // (The think time is drawn first and never depends on what is picked.)
    const [speed, roll, at] = [rand(), rand(), rand()];
    const round = content.rounds[state.inner.r];
    if (!round) return null;
    const open = round.cards.filter((c) => !state.inner.picks.some((p) => p.card === c.id));
    if (open.length === 0) return null;
    const fits = open.filter((c) => round.ok.includes(c.id));
    const mines = open.filter((c) => !round.ok.includes(c.id));
    const wrong = roll < mineChance(skill ?? BUSCAMINAS_BOT_DEFAULT_SKILL, round.difficulty) && mines.length > 0;
    const from = wrong || fits.length === 0 ? mines : fits;
    const card = from[Math.min(from.length - 1, Math.floor(at * from.length))];
    const thinkMs = Math.min(BM_TURN_MS - 2_000, THINK_MIN_MS + Math.floor(speed * (THINK_MAX_MS - THINK_MIN_MS)));
    return { thinkMs, command: { type: 'pick', round: state.inner.r, at: state.inner.picks.length, cardId: card.id } };
  },
};

/** The only engine of the room game `buscaminas` (friend matches are duels on their own runtime). */
export const BUSCAMINAS_ONLINE_VERSION = 1;
export const buscaminasOnlineEngine = { ...withBots(buscaminasRanked, buscaminasBotPolicy), version: BUSCAMINAS_ONLINE_VERSION };
