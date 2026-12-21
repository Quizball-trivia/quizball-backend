import type { BotPolicy } from '../../kit/with-bots.js';
import { withBots } from '../../kit/with-bots.js';
import type { RoomEngine } from '../../room.engine.js';
import { CX_MATCH_BOARDS, NAME_MS, totals, TURN_MS, type ConexionesCommand, type ConexionesContent, type ConexionesState } from './conexiones.engine.js';
import { conexionesRoomEngine } from './conexiones.room.js';
import { CX_DECOYS, CX_GROUPS, remaining, tryKey, type CxDifficulty } from './conexiones.rules.js';

/**
 * A computer seat for Football Connections (1v1). On its turn it tries four tiles: a whole group with a chance that
 * follows the board's difficulty and its own strength, otherwise three of a group and an outsider ("one away") or a
 * plain wrong four, never a four already tried. It names the last link right about as often as people do. Set against
 * people's matches in real rooms (production aggregates, 120 days to 2026-11-30, about 4,300 tries on last boards:
 * 14% right, 26% one away, 57% wrong, 3% run out; the last link named right in half): a seat of strength 0.5 plays
 * like that.
 */
export const CONEXIONES_BOT_MODEL = 'conexiones-bot-v1';
export const CONEXIONES_BOT_DEFAULT_SKILL = 0.5;
const THINK_MIN_MS = 6_000;
const THINK_MAX_MS = 28_000;
const PEOPLE_RIGHT: Record<CxDifficulty, number> = { easy: 0.2, medium: 0.16, hard: 0.14 };
const clamp01 = (x: number) => Math.min(1, Math.max(0, x));
/** The chance a try is a whole group: people's rate for the difficulty, doubling or halving across the strength scale. */
export const groupFoundChance = (skill: number, difficulty: CxDifficulty): number => Math.min(0.8, PEOPLE_RIGHT[difficulty] * 2 ** ((clamp01(skill) - 0.5) * 2));
export const linkNamedChance = (skill: number): number => Math.min(0.95, Math.max(0.25, 0.5 + (clamp01(skill) - 0.5) * 0.6));

const conexionesBotPolicy: BotPolicy<ConexionesState, ConexionesContent, ConexionesCommand> = {
  decisionKey: (state, seat) => ((state.phase === 'turn' || state.phase === 'name') && state.turn === seat ? `${state.phase}:${state.board}:${state.n}` : null),

  decide(state, content, _seat, rand, skill) {
    // (The think time is drawn first and never depends on the move.)
    const [speed, roll, kind] = [rand(), rand(), rand()];
    const strength = skill ?? CONEXIONES_BOT_DEFAULT_SKILL;
    const dealt = content.boards[state.board];
    if (!dealt) return null;
    if (state.phase === 'name') {
      const right = dealt.options.indexOf(0);
      const others = Array.from({ length: CX_DECOYS + 1 }, (_, i) => i).filter((i) => i !== right);
      const pick = roll < linkNamedChance(strength) ? right : others[Math.min(others.length - 1, Math.floor(kind * others.length))];
      return { thinkMs: Math.min(NAME_MS - 2_000, 3_000 + Math.floor(speed * 12_000)), command: { type: 'name', board: state.board, n: state.n, pick } };
    }
    const inPlay = new Set(remaining(dealt.order, dealt.board, state.out.map((o) => o.group)));
    const groups = dealt.board.groups.filter((g) => !state.out.some((o) => o.group === g.id));
    const tried = new Set(state.tries.flatMap((t) => (t.ids ? [tryKey(t.ids)] : [])));
    const fresh = (ids: string[]) => ids.every((id) => inPlay.has(id)) && !tried.has(tryKey(ids));
    const pickFrom = <T,>(list: readonly T[]): T => list[Math.min(list.length - 1, Math.floor(rand() * list.length))];
    const thinkMs = Math.min(TURN_MS - 3_000, THINK_MIN_MS + Math.floor(speed * (THINK_MAX_MS - THINK_MIN_MS)));
    const send = (ids: string[]) => ({ thinkMs, command: { type: 'try' as const, board: state.board, n: state.n, ids } });
    if (roll < groupFoundChance(strength, dealt.board.difficulty)) return send([...pickFrom(groups).members]);
    // A miss: three of one group and one of another (a third of people's misses are "one away"), else two and two.
    for (let attempt = 0; attempt < 24 && groups.length >= 2; attempt += 1) {
      const a = pickFrom(groups);
      const b = pickFrom(groups.filter((g) => g.id !== a.id));
      const keep = kind < 0.32 ? 3 : 2;
      const shuffled = (list: readonly string[]) => list.map((id) => ({ id, r: rand() })).sort((x, y) => x.r - y.r).map((x) => x.id);
      const ids = [...shuffled(a.members).slice(0, keep), ...shuffled(b.members).slice(0, 4 - keep)];
      if (fresh(ids)) return send(ids);
    }
    // Nothing new to get wrong (a board nearly played out): a group.
    return groups.length ? send([...pickFrom(groups).members]) : null;
  },
};

const bump = (list: number[] | undefined, seat: number): number[] | undefined => list?.map((n, i) => (i === seat ? n + 1 : n));

/** The friend room's engine with a ranked table's differences (the rules are untouched). */
const rankedConexionesEngine: RoomEngine<ConexionesContent, ConexionesState, ConexionesCommand, null> = {
  ...conexionesRoomEngine,
  start(seats, content, nowMs, context) {
    const state = conexionesRoomEngine.start(seats, content, nowMs, context);
    return { ...state, had: [0, 0], made: [0, 0] };
  },
  tick(state, content, nowMs) {
    const next = conexionesRoomEngine.tick(state, content, nowMs);
    // The clock ran out on the seat's move (a miss, or the forfeit): one it had and did not make.
    const ranOut = next !== state && (state.phase === 'turn' || state.phase === 'name') && (next.n > state.n || next.timeouts[state.turn] > state.timeouts[state.turn]);
    return ranOut ? { ...next, had: bump(state.had, state.turn) } : next;
  },
  apply(state, content, seat, command, nowMs) {
    const applied = conexionesRoomEngine.apply(state, content, seat, command, nowMs);
    if (applied.error || applied.state === state) return applied;
    return { state: { ...applied.state, had: bump(state.had, seat), made: bump(state.made, seat) } };
  },
  // A walk-out ends a ranked table at once, the seat that stayed winning even while it is only away (the friend room
  // waits for an away seat and would cancel if its absence ran out, which would erase the leaver's loss).
  seatsChanged(state, changes, nowMs) {
    // The last board is on screen: the score stands, whoever closes the page now.
    const decided = state.phase === 'reveal' && state.board >= CX_MATCH_BOARDS - 1;
    if (decided && changes.some((c) => c.change === 'leave')) return { ...state, phase: 'over', end: { reason: 'score', loser: null } };
    const next = conexionesRoomEngine.seatsChanged(state, changes, nowMs);
    if (next.phase === 'over' || next.phase === 'cancelled') return next;
    const gone = next.status.flatMap((st, seat) => (st === 'withdrawn' ? [seat] : []));
    return gone.length === 1 ? { ...next, phase: 'over', end: { reason: 'left', loser: gone[0] } } : next;
  },
  forfeited: (state) => state.status.map((_, seat) => state.end !== null && state.end.loser === seat),
  // Most honest tries are plain misses (people's too), so every own move is a move made; but any four can be clicked,
  // so a seat without a point is never "all turns played": a loss pays only with a point.
  participation: (state) => state.status.map((_, seat) => {
    const made = state.made?.[seat] ?? 0;
    const scored = totals(state)[seat] > 0;
    return { attempted: made, total: state.had ? (scored ? state.had[seat] : Math.max(state.had[seat], made + 1)) : null, scored };
  }),
  /** Boards played to their end (every group out), whatever happened next. */
  unitsPlayed: (state) => state.board + (state.out.length >= CX_GROUPS ? 1 : 0),
};

/** Version 2 because its stored state wraps the game's (`game`, `bots`); friend rooms keep version 1. */
export const CONEXIONES_ONLINE_VERSION = 2;
export const conexionesOnlineEngine = { ...withBots(rankedConexionesEngine, conexionesBotPolicy), version: CONEXIONES_ONLINE_VERSION };
