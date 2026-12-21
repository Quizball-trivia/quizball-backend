import type { BotPolicy } from '../../kit/with-bots.js';
import { withBots } from '../../kit/with-bots.js';
import { DRAFT_PICK_MS, PICK_MS, type FootballRaceCommand, type FootballRaceContent, type FootballRaceState } from './football-race.engine.js';
import { footballRaceRoomEngine } from './football-race.room.js';
import { compare } from './football-race.rules.js';

/**
 * A computer seat for Football Horserace (1v1). In the draft it takes a nation, the stronger seat more often the one
 * that leads more of the dealt stats. Each round it picks one unused stat, decided when the round opens from what
 * every screen shows (never from the other seat's secret pick): with a chance that follows its strength, one its own
 * nation leads; otherwise any. Set against people's 1v1 races in real rooms (production aggregates, 120 days to
 * 2026-11-30, about 10,800 picks: the picker's own nation leads its pick in 58%; 5% are left to the clock): a seat of
 * strength 0.5 picks like that. A stronger seat is also a little quicker, and the quicker pick is shown first.
 */
export const FOOTBALL_RACE_BOT_MODEL = 'football-race-bot-v1';
export const FOOTBALL_RACE_BOT_DEFAULT_SKILL = 0.5;
const clamp01 = (x: number) => Math.min(1, Math.max(0, x));
/** The chance the seat's pick is a stat its own nation leads. */
export const goodPickChance = (skill: number): number => Math.min(0.95, Math.max(0.2, 0.58 + (clamp01(skill) - 0.5) * 0.6));

const racersOf = (s: FootballRaceState): string[] => s.nationOf.map((i) => (i === null ? '' : s.racers[i]));

const footballRaceBotPolicy: BotPolicy<FootballRaceState, FootballRaceContent, FootballRaceCommand> = {
  decisionKey: (state, seat) => (state.phase === 'draft' && state.draftOrder[state.draftTurn] === seat ? `draft:${state.draftTurn}`
    : state.phase === 'pick' && state.picks[seat] === null ? `pick:${state.round}` : null),

  decide(state, content, seat, rand, skill) {
    // (The think time is drawn first and never depends on the pick.)
    const [speed, roll, at] = [rand(), rand(), rand()];
    const data = content.data;
    if (!data) return null;
    const strength = clamp01(skill ?? FOOTBALL_RACE_BOT_DEFAULT_SKILL);
    const metricOf = new Map(data.metrics.map((m) => [m.id, m]));
    const statOf = new Map(data.stats.map((x) => [x.id, x]));
    const leadersOf = (stat: string, racers: readonly string[]): number[] | null => {
      const st = statOf.get(stat);
      const metric = st ? metricOf.get(st.metric) : undefined;
      return st && metric ? compare(st, metric, racers)?.leaders ?? null : null;
    };
    if (state.phase === 'draft') {
      const free = state.racers.map((_, n) => n).filter((n) => !state.nationOf.includes(n));
      if (free.length === 0) return null;
      // How many of the dealt stats each nation leads among all the dealt nations.
      const leads = new Map(free.map((n) => [n, 0]));
      for (const stat of state.statIds) for (const n of leadersOf(stat, state.racers) ?? []) if (leads.has(n)) leads.set(n, leads.get(n)! + 1);
      const ranked = free.slice().sort((a, b) => leads.get(b)! - leads.get(a)! || a - b);
      const nation = roll < 0.25 + 0.6 * strength ? ranked[0] : ranked[Math.min(ranked.length - 1, Math.floor(at * ranked.length))];
      return { thinkMs: Math.min(DRAFT_PICK_MS - 1_500, 2_000 + Math.floor(speed * 5_500)), command: { type: 'draft', turn: state.draftTurn, nation: state.racers[nation] } };
    }
    const racers = racersOf(state);
    const playable = state.statIds.filter((id) => !state.used.includes(id)).map((id) => ({ id, leaders: leadersOf(id, racers) })).filter((x) => x.leaders !== null);
    if (playable.length === 0) return null;
    const good = playable.filter((x) => x.leaders!.includes(seat) && x.leaders!.length === 1);
    const rest = playable.filter((x) => !good.includes(x));
    const from = roll < goodPickChance(strength) && good.length > 0 ? good : rest.length > 0 ? rest : playable;
    const stat = from[Math.min(from.length - 1, Math.floor(at * from.length))].id;
    const thinkMs = Math.min(PICK_MS - 2_000, 4_000 + Math.floor(speed * 14_000 * (1.2 - 0.6 * strength)));
    return { thinkMs, command: { type: 'pick', round: state.round, stat } };
  },
};

/** The seat's revealed picks: all of them, those it made itself, and those of its own that its nation led. */
const picksOf = (state: FootballRaceState, seat: number) => {
  const mine = [...state.rounds.flat(), ...state.revealed].filter((r) => r.seat === seat);
  return { total: mine.length, made: mine.filter((r) => !r.auto).length, good: mine.filter((r) => !r.auto && r.leaders.includes(seat)).length };
};

/** The friend room's engine with what a ranked table reports (the rules are untouched; a 1v1 already ends when a seat leaves). */
/** A ranked seat whose picks were all left to the clock this many rounds running has left the race. */
export const RACE_IDLE_FORFEIT = 3;
const idleSeats = (state: FootballRaceState): number[] => state.status.flatMap((status, seat) => {
  if (status === 'withdrawn') return [];
  // The open round's picks as queued for the reveal: both seats are judged when the pick window closes, before
  // either pick is shown (judged one reveal at a time, the second of two idle seats would be handed the race).
  const last = [...state.rounds.flat(), ...(state.reveal ?? state.revealed)].filter((r) => r.seat === seat).slice(-RACE_IDLE_FORFEIT);
  return last.length === RACE_IDLE_FORFEIT && last.every((r) => r.auto) ? [seat] : [];
});

/** Seats that walked out, were taken out as idle, or reached the end of a race without one pick of their own. */
const outOf = (state: FootballRaceState): boolean[] => state.status.map((_, seat) => {
  if (state.quit[seat]) return true;
  const p = picksOf(state, seat);
  return state.phase === 'over' && p.total > 0 && p.made === 0;
});

const rankedFootballRaceEngine: typeof footballRaceRoomEngine = {
  ...footballRaceRoomEngine,
  // The friend room has no idle rule (the clock picks and the party goes on); a ranked race must not be won, or its
  // rank moved, by a seat that is not playing: it is taken out as if it had walked out.
  tick(state, content, nowMs) {
    const next = footballRaceRoomEngine.tick(state, content, nowMs);
    if (next === state || next.phase === 'over' || next.phase === 'cancelled') return next;
    const idle = idleSeats(next);
    return idle.length === 0 ? next : footballRaceRoomEngine.seatsChanged(next, idle.map((seat) => ({ seat, change: 'leave' as const })), nowMs);
  },
  // Places only: a nation also moves on the other seat's picks, so its position is no sign of having played.
  standings: (state) => {
    const rows = footballRaceRoomEngine.standings(state).map((row) => ({ ...row, points: 0 }));
    const out = outOf(state);
    // A race too short for the idle rule: a seat that never picked by hand still cannot finish above one that did.
    return out.filter(Boolean).length === 1 ? rows.map((row) => ({ ...row, place: out[row.seat] ? 2 : 1 })).sort((a, b) => a.place - b.place) : rows;
  },
  forfeited: (state) => outOf(state),
  // Any stat can be tapped at once, so a seat without a good call of its own is never "every turn played": a loss pays
  // only with one.
  participation: (state) => state.status.map((_, seat) => {
    const p = picksOf(state, seat);
    return { attempted: p.made, total: p.good > 0 ? p.total : Math.max(p.total, p.made + 1), scored: p.good > 0 };
  }),
  /** Rounds played to their end (the round a nation crossed the line in counts). */
  // (A walk-out closes the open round as it stands: one with no pick revealed was not played.)
  unitsPlayed: (state) => state.rounds.filter((round) => round.length > 0).length,
};

/** Version 2 because its stored state wraps the game's (`game`, `bots`); friend rooms keep version 1. */
export const FOOTBALL_RACE_ONLINE_VERSION = 2;
export const footballRaceOnlineEngine = { ...withBots(rankedFootballRaceEngine, footballRaceBotPolicy), version: FOOTBALL_RACE_ONLINE_VERSION };
