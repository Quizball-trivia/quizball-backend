import type { RoomEngine, RoomEngineState, RoomSeatChange, RoomSeatStatus, RoomStartContext } from '../room.engine.js';

/**
 * Computer seats for any room game, decided inside the engine so they survive restarts, replicas and retries.
 *
 * Each bot seat gets one plan per decision ("turn 41: roll", "card 17: guess 2"): which command, and when. The plan is
 * made once, from a random stream stored in the state, and kept until the game moves to another decision, so a retried
 * transaction, a presence change or a timer re-arm never changes a bot's move. The wrapped engine's deadline is the
 * earliest of the game's own deadline and every plan, and its tick plays due plans and the game's own boundaries in
 * time order (a plan due at the same moment as the deadline goes first). The plans and the stream never reach a view.
 */
export interface BotPolicy<S, Content, C> {
  /** What this seat must decide now, as a stable id; null when it has nothing to do. A new id means a new plan. */
  decisionKey(state: S, seat: number): string | null;
  /** The command for that decision and how long the bot "thinks"; null = let the game's clock decide. Pure; randomness only from `rand`. */
  decide(state: S, content: Content, seat: number, rand: () => number, skill: number | null, seed?: number | null): { thinkMs: number; command: C } | null;
  /** The earliest moment the bot may act on this decision (an answer window that opens after an animation). */
  earliest?(state: S, seat: number): number;
}

export interface BotPlan<C> { key: string; at: number; command: C }

export interface BotKit<C> {
  /** Which admitted seats are computer players (fixed at the start). */
  isBot: boolean[];
  /** Each computer seat's strength as pinned when the table formed (the game's own scale); null = the game's default. */
  skill?: Array<number | null>;
  /** Each computer seat's personality seed as pinned when the table formed; null (or absent, older tables) = none. */
  seed?: Array<number | null>;
  /** One plan per seat; null when the seat has nothing to do or is not a bot. */
  plans: Array<BotPlan<C> | null>;
  /** The bots' own random stream (mulberry32 state), apart from the game's. */
  rng: number;
  /** Keys already played or refused, so a refused plan is not retried in a loop. */
  done: Array<string | null>;
}

export interface WithBotsState<S, C> extends RoomEngineState {
  game: S;
  bots: BotKit<C>;
}

const SEED_MIX = 0x9e3779b9;

/** mulberry32: small, fast, and its whole state is one number we can store. */
function stream(seed: number): { next: () => number; state: () => number } {
  let a = seed >>> 0;
  return {
    next: () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    },
    state: () => a,
  };
}

const earliestPlan = <C>(plans: Array<BotPlan<C> | null>): number => {
  let min = Infinity;
  for (const p of plans) if (p && p.at < min) min = p.at;
  return min;
};

/**
 * Wraps a game's engine with computer seats. A decision key must change once the bot has acted (a played key is not
 * planned again). The game's own state, deadline and status are untouched; the wrapper keeps
 * them under `game` and mirrors `status` and the combined `deadline` for the runtime.
 */
export function withBots<Content, S extends RoomEngineState, C, O>(
  engine: RoomEngine<Content, S, C, O>,
  policy: BotPolicy<S, Content, C>,
): RoomEngine<Content, WithBotsState<S, C>, C, O> {
  /** New or dropped plans after the game moved to `nowMs`; returns the same kit when nothing changed. */
  const replan = (game: S, content: Content, kit: BotKit<C>, nowMs: number): BotKit<C> => {
    let changed = false;
    let rng: ReturnType<typeof stream> | null = null;
    const plans = kit.plans.slice();
    const done = kit.done.slice();
    for (let seat = 0; seat < kit.isBot.length; seat += 1) {
      const current = plans[seat];
      const key = kit.isBot[seat] && game.status[seat] !== 'withdrawn' ? policy.decisionKey(game, seat) : null;
      if (key === null || key === done[seat]) {
        if (current !== null) { plans[seat] = null; changed = true; }
        continue;
      }
      if (current?.key === key) {
        // The game's deadline moved in front of a plan already made (a window cut short): the plan moves with it.
        const latest = Number.isFinite(game.deadline) ? Math.max(nowMs, game.deadline - 1) : Infinity;
        if (latest < current.at && (policy.earliest?.(game, seat) ?? nowMs) <= latest) { plans[seat] = { ...current, at: latest }; changed = true; }
        continue;
      }
      rng ??= stream(kit.rng);
      const decided = policy.decide(game, content, seat, rng.next, kit.skill?.[seat] ?? null, kit.seed?.[seat] ?? null);
      if (!decided) {
        done[seat] = key;
        if (current !== null) plans[seat] = null;
        changed = true;
        continue;
      }
      const from = Math.max(nowMs, policy.earliest?.(game, seat) ?? nowMs);
      // Strictly before the game's own deadline when there is room: a bot never loses its turn to a late timer.
      const latest = Number.isFinite(game.deadline) ? Math.max(nowMs, game.deadline - 1) : Infinity;
      plans[seat] = { key, at: Math.min(from + Math.max(0, decided.thinkMs), latest), command: decided.command };
      changed = true;
    }
    if (!changed) return kit;
    return { ...kit, plans, done, rng: rng ? rng.state() : kit.rng };
  };

  /** The wrapper's state after the game moved; the same object when neither the game nor the plans changed. */
  const settle = (prev: WithBotsState<S, C>, game: S, content: Content, kit: BotKit<C>, nowMs: number): WithBotsState<S, C> => {
    const nextKit = replan(game, content, kit, nowMs);
    if (game === prev.game && nextKit === prev.bots) return prev;
    return { game, bots: nextKit, status: game.status, deadline: Math.min(game.deadline, earliestPlan(nextKit.plans)) };
  };

  return {
    ...engine,
    hydrate: engine.hydrate ? (content, state, tx) => engine.hydrate!(content, state?.game ?? null, tx) : undefined,
    // The plans of the computer seats run on the clock `apply` gets: these games are judged as they are handled.
    judgedByArrival: undefined,
    openToAnswers: undefined,
    told: engine.told ? (state, seat, command) => engine.told!(state.game, seat, command) : undefined,

    start(seats: number, content: Content, nowMs: number, context?: RoomStartContext): WithBotsState<S, C> {
      const game = engine.start(seats, content, nowMs, context);
      const isBot = Array.from({ length: seats }, (_, seat) => context?.bots?.[seat] === true);
      // Seeded from the game's first deadline and the seat mix: fixed for this match, stored from here on.
      const seed = (Math.floor(nowMs) ^ Math.imul(seats, SEED_MIX) ^ isBot.reduce((m, b, i) => (b ? m | (1 << i) : m), 0)) >>> 0;
      const skill = isBot.map((bot, seat) => (bot ? context?.botSkill?.[seat] ?? null : null));
      const botSeed = isBot.map((bot, seat) => (bot ? context?.botSeed?.[seat] ?? null : null));
      const kit: BotKit<C> = { isBot, skill, ...(botSeed.some((x) => x !== null) ? { seed: botSeed } : {}), plans: isBot.map(() => null), done: isBot.map(() => null), rng: seed };
      const nextKit = replan(game, content, kit, nowMs);
      return { game, bots: nextKit, status: game.status, deadline: Math.min(game.deadline, earliestPlan(nextKit.plans)) };
    },

    tick(state, content, nowMs) {
      const { game, bots } = state;
      // The earliest due plan, unless the game's own boundary comes strictly first.
      let seat = -1;
      let at = Infinity;
      bots.plans.forEach((p, i) => { if (p && p.at <= nowMs && p.at < at) { at = p.at; seat = i; } });
      if (seat >= 0 && at <= game.deadline) {
        const plan = bots.plans[seat]!;
        const applied = engine.apply(game, content, seat, plan.command, at);
        const done = bots.done.slice();
        done[seat] = plan.key;
        const plans = bots.plans.slice();
        plans[seat] = null;
        // A refused plan (the game moved on in a way the key did not show) is dropped, never retried in a loop.
        const next = applied.error ? game : engine.tick(applied.state, content, at);
        return settle(state, next, content, { ...bots, plans, done }, at);
      }
      return settle(state, engine.tick(game, content, nowMs), content, bots, nowMs);
    },

    afterOutage(state, content, nowMs) {
      const game = engine.afterOutage(state.game, content, nowMs);
      // The game's window moved: every plan keeps its decision, its command and its place in the window (shifted by the
      // same amount), so an outage never changes what a bot does. Plans the move made stale are dropped and made anew.
      const shift = Number.isFinite(game.deadline) && Number.isFinite(state.game.deadline) ? game.deadline - state.game.deadline : 0;
      const shifted: BotKit<C> = { ...state.bots, plans: state.bots.plans.map((p) => (p ? { ...p, at: Math.min(p.at + shift, Math.max(nowMs, game.deadline - 1)) } : null)) };
      const nextKit = replan(game, content, shifted, nowMs);
      return { game, bots: nextKit, status: game.status, deadline: Math.min(game.deadline, earliestPlan(nextKit.plans)) };
    },

    seatsChanged(state, changes: readonly RoomSeatChange[], nowMs) {
      const game = engine.seatsChanged(state.game, changes, nowMs);
      if (game === state.game) return state;
      // No content here, so no new decisions: plans whose decision is gone are dropped, and the runtime's next tick
      // (it always runs the clock after a seat change) makes the new ones.
      let plans = state.bots.plans;
      state.bots.plans.forEach((p, seat) => {
        if (!p) return;
        const key = game.status[seat] !== 'withdrawn' ? policy.decisionKey(game, seat) : null;
        if (key !== p.key) { if (plans === state.bots.plans) plans = plans.slice(); plans[seat] = null; }
      });
      const bots = plans === state.bots.plans ? state.bots : { ...state.bots, plans };
      return { game, bots, status: game.status, deadline: Math.min(game.deadline, earliestPlan(bots.plans)) };
    },

    apply(state, content, seat, command, nowMs) {
      if (state.bots.isBot[seat]) return { state, error: 'bot_seat' };
      const applied = engine.apply(state.game, content, seat, command, nowMs);
      if (applied.error) return { state, error: applied.error };
      return { state: settle(state, applied.state, content, state.bots, nowMs) };
    },

    publicDeadline: (state) => (engine.publicDeadline ? engine.publicDeadline(state.game) : state.game.deadline),
    forfeited: engine.forfeited ? (state) => engine.forfeited!(state.game) : undefined,
    rewarded: engine.rewarded ? (state) => engine.rewarded!(state.game) : undefined,
    takenOut: engine.takenOut ? (state) => engine.takenOut!(state.game) : undefined,
    participation: engine.participation ? (state) => engine.participation!(state.game) : undefined,
    unitsPlayed: engine.unitsPlayed ? (state) => engine.unitsPlayed!(state.game) : undefined,
    terminal: (state) => engine.terminal(state.game),
    standings: (state) => engine.standings(state.game),
    view: (state, content, seat, locale) => engine.view(state.game, content, seat, locale),
    refusal: engine.refusal ? (state, content, round, text) => engine.refusal!(state.game, content, round, text) : undefined,
    gaps: engine.gaps ? (before, after, content, seat, command) => engine.gaps!(before.game, after.game, content, seat, command) : undefined,
    refusedGaps: engine.refusedGaps ? (state, content, command, error) => engine.refusedGaps!(state.game, content, command, error) : undefined,
    categoryStats: engine.categoryStats ? (state) => engine.categoryStats!(state.game) : undefined,
    itemAnswers: engine.itemAnswers ? (state, content) => engine.itemAnswers!(state.game, content) : undefined,
    badgeFacts: engine.badgeFacts ? (state) => engine.badgeFacts!(state.game) : undefined,
  };
}

/** Every human seat has left a match that has computer seats: nobody is playing for real any more. */
export const onlyBotsLeft = (status: readonly RoomSeatStatus[], isBot: readonly boolean[]): boolean =>
  isBot.some(Boolean) && status.every((s, seat) => isBot[seat] || s === 'withdrawn');
