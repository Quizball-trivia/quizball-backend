import {
  attackPower,
  defencePower,
  expectedGoals,
  naturalGoals,
  rng,
  shootout,
} from '../../draft/draft.rules.js';
import { POSITION_GROUPS } from '../auction.constants.js';
import type { AuctionFootballer, AuctionPlayer, AuctionTactic, PositionGroup } from '../auction.types.js';
import {
  AUCTION2_ACADEMY_RATING,
  AUCTION2_DEFAULT_RATING,
  AUCTION2_MATCH_GOALS,
  AUCTION2_DRAMA,
  AUCTION2_POINTS,
  AUCTION2_RED,
  AUCTION2_SWING,
  AUCTION2_TACTIC_EFFECT,
  auction2FormatOf,
  type Auction2Format,
} from './auction2.constants.js';
import { afterReds, engineOdds, engineShootout, engineSide, playEngineMatch, quickMatches, type Auction2Side, type Auction2SimMatch } from './auction2.match-engine.js';
import { atBreakOf, awardsOf, byMinute, CHANCE_HOW, joinHalves, shootoutKicks, tellMatch } from './auction2.matchstory.js';
import { AUCTION2_MANAGER_STYLES, isAuction2ManagerStyle } from './auction2.managers.js';
import { lineRatings } from './auction2.positions.js';
import type {
  Auction2Fixture,
  Auction2Goal,
  Auction2Odds,
  Auction2RedCard,
  Auction2Ranking,
  Auction2TableRow,
  Auction2TeamStrength,
  Auction2Tournament,
} from './auction2.types.js';

/**
 * The simulated league and final. Pure and seeded: the same squads and seed
 * always give the same tournament, so it is computed once when the auction ends
 * and every client replays the stored result.
 *
 * The match model is Football Draft's (attack v defence per line, an edge in
 * rating points turned into expected goals, a per-fixture luck swing), so the
 * two modes agree on what a rating point is worth. A match made with the chance
 * engine on (`chanceEngine`) is played by auction2.match-engine.ts instead; the
 * calendar, the table, the knockouts and the prizes are the same.
 */

const round1 = (value: number) => Math.round(value * 10) / 10;

export function ratingOf(footballer: AuctionFootballer): number {
  return footballer.rating ?? AUCTION2_DEFAULT_RATING;
}

/** Line averages; a slot left empty (only possible for a seat that quit) plays as an academy player. */
export function teamStrengthOf(seat: AuctionPlayer): Auction2TeamStrength {
  const line = (position: PositionGroup) => {
    const required = seat.team.formation.required[position];
    if (required <= 0) return AUCTION2_ACADEMY_RATING;
    // A player standing in a slot he does not play counts a point lower there.
    const ratings = lineRatings(seat.team.slots[position], seat.team.formation.name, position, required, ratingOf);
    while (ratings.length < required) ratings.push(AUCTION2_ACADEMY_RATING);
    return ratings.reduce((sum, rating) => sum + rating, 0) / ratings.length;
  };
  const gk = line('GK');
  const def = line('DEF');
  const mid = line('MID');
  const att = line('FWD');
  return {
    seatId: seat.seatId,
    gk: round1(gk),
    def: round1(def),
    mid: round1(mid),
    att: round1(att),
    overall: round1(gk * 0.12 + def * 0.3 + mid * 0.28 + att * 0.3),
  };
}

const BEATS: Partial<Record<AuctionTactic, AuctionTactic>> = { aggressive: 'balanced', balanced: 'counter', counter: 'aggressive' };

/** A side's lines for one fixture: its own tactic, and whether that tactic has the better of the opponent's. */
export function withTactic<T extends { att: number; def: number; mid?: number; gk?: number }>(lines: T, own: AuctionTactic = 'balanced', opponent: AuctionTactic = 'balanced', style?: string | null): T {
  // The manager's own style: it moves the lines and stands outside the three-way match-up.
  if (own === 'manager') {
    if (!isAuction2ManagerStyle(style)) return lines;
    const move = AUCTION2_MANAGER_STYLES[style];
    return {
      ...lines,
      att: lines.att + move.att,
      def: lines.def + move.def,
      ...(lines.mid === undefined ? {} : { mid: lines.mid + move.mid }),
      ...(lines.gk === undefined ? {} : { gk: lines.gk + move.gk }),
    };
  }
  const { shift, shiftDefence, matchupAttack, matchupDefence } = AUCTION2_TACTIC_EFFECT;
  const lean = own === 'aggressive' ? 1 : own === 'counter' ? -1 : 0;
  // Reading the other side right is the gain; being read is the same loss. A manager's style is outside the match-up.
  const matchup = BEATS[own] === opponent ? 1 : BEATS[opponent] === own ? -1 : 0;
  return {
    ...lines,
    att: lines.att + lean * shift + matchup * matchupAttack,
    def: lines.def - lean * shiftDefence + matchup * matchupDefence,
  };
}

const SCORER_WEIGHT: Record<PositionGroup, number> = { GK: 0, DEF: 0.12, MID: 0.45, FWD: 1 };

/** Who scored and when. Drawn on its own stream AFTER the score, so it can never change a result. */
function goalsFor(
  seat: AuctionPlayer,
  count: number,
  seed: string,
  takenMinutes: Set<number>,
  context: { added: readonly [number, number]; sentOff: Auction2RedCard | null; hot: ReadonlySet<string> }
): Auction2Goal[] {
  if (count <= 0) return [];
  const draw = rng(`${seed}|scorers|${seat.seatId}`);
  const squad = POSITION_GROUPS.flatMap((position) => (
    seat.team.slots[position].map((footballer) => ({ footballer, position }))
  ));
  // Better players score more: every rating point above 60 adds 4% to the position's weight.
  // A man who scored last time out is in form; a man who has been sent off scores no more.
  const scorer = (minute: number): AuctionFootballer | null => {
    const weights = squad.map(({ footballer, position }) => (
      context.sentOff && footballer.id === context.sentOff.footballerId && minute >= context.sentOff.minute
        ? 0
        : SCORER_WEIGHT[position] * (1 + Math.max(0, ratingOf(footballer) - 60) * 0.04) * (context.hot.has(footballer.id) ? AUCTION2_DRAMA.hotScorer : 1)
    ));
    const total = weights.reduce((sum, weight) => sum + weight, 0);
    if (total <= 0) return null;
    let at = draw() * total;
    for (let index = 0; index < weights.length; index++) {
      at -= weights[index];
      if (weights[index] > 0 && at <= 0) return squad[index].footballer;
    }
    for (let index = weights.length - 1; index >= 0; index--) {
      if (weights[index] > 0) return squad[index].footballer;
    }
    return null;
  };
  // A few goals fall in added time: 45+2, 90+4.
  const when = (): { minute: number; extra?: number } => {
    const late = draw(), half = draw(), into = draw();
    if (late < AUCTION2_DRAMA.stoppageGoal) {
      const second = half < 0.7;
      return { minute: second ? 90 : 45, extra: 1 + Math.floor(into * context.added[second ? 1 : 0]) };
    }
    let value = 1 + Math.floor(into * 90);
    while (takenMinutes.has(value)) value = (value % 90) + 1;
    takenMinutes.add(value);
    return { minute: value };
  };
  return Array.from({ length: count }, () => {
    const at = when();
    const by = scorer(at.minute);
    return {
      ...at,
      seatId: seat.seatId,
      footballerId: by?.id ?? null,
      scorerName: by?.name ?? '',
    };
  });
}

const FOULER_WEIGHT: Record<PositionGroup, number> = { GK: 0, DEF: 1, MID: 0.8, FWD: 0.3 };

/** Who is sent off, if anyone. Its own stream, drawn before the score: the one event that changes a result. */
function redCardsFor(sides: readonly AuctionPlayer[], seed: string): Auction2RedCard[] {
  const draw = rng(`${seed}|reds`);
  return sides.flatMap((seat) => {
    const roll = draw(), who = draw(), when = draw();
    if (roll >= AUCTION2_RED.chance) return [];
    const squad = POSITION_GROUPS.flatMap((position) => seat.team.slots[position].map((footballer) => ({ footballer, weight: FOULER_WEIGHT[position] })));
    const total = squad.reduce((sum, entry) => sum + entry.weight, 0);
    if (total <= 0) return [];
    let at = who * total;
    const sent = squad.find((entry) => (at -= entry.weight) <= 0) ?? squad[squad.length - 1];
    return [{
      seatId: seat.seatId,
      footballerId: sent.footballer.id,
      name: sent.footballer.name,
      minute: AUCTION2_RED.fromMinute + Math.floor(when * (AUCTION2_RED.toMinute - AUCTION2_RED.fromMinute + 1)),
      second: roll < AUCTION2_RED.chance * AUCTION2_RED.secondYellowShare,
    }];
  });
}

/** Ten men for the rest of the match: weaker going forward and at the back, by the share of the match still to play. */
function shortHanded<T extends { att: number; def: number }>(lines: T, card: Auction2RedCard | undefined): T {
  if (!card) return lines;
  const cost = AUCTION2_RED.points * Math.min(1, (90 - card.minute) / (90 - AUCTION2_RED.fromMinute));
  return { ...lines, att: lines.att - cost, def: lines.def - cost };
}

const ODDS_RUNS = 1500;
/** The bookmaker's cut: prices are a little shorter than the true chances. */
const ODDS_MARGIN = 1.06;

/**
 * Prices for a fixture before it is played: the same score model run many
 * times on a separate random stream, so they say what is likely and nothing
 * about what will actually happen.
 */
function oddsFor(
  homeLines: Parameters<typeof attackPower>[0] & Parameters<typeof defencePower>[0],
  awayLines: Parameters<typeof attackPower>[0] & Parameters<typeof defencePower>[0],
  seed: string
): Auction2Odds {
  const draw = rng(`${seed}|odds`);
  const { base, cap } = AUCTION2_MATCH_GOALS;
  const homeEdge = attackPower(homeLines) - defencePower(awayLines);
  const awayEdge = attackPower(awayLines) - defencePower(homeLines);
  let home = 0, level = 0, both = 0;
  for (let run = 0; run < ODDS_RUNS; run++) {
    const u = 2 * draw() - 1;
    const swing = u * u * u * AUCTION2_SWING;
    const homeGoals = naturalGoals(expectedGoals(base, homeEdge + swing, cap), draw());
    const awayGoals = naturalGoals(expectedGoals(base, awayEdge - swing, cap), draw());
    if (homeGoals > awayGoals) home++;
    else if (homeGoals === awayGoals) level++;
    if (homeGoals > 0 && awayGoals > 0) both++;
  }
  return pricesFrom({ home, level, both }, ODDS_RUNS);
}

function pricesFrom({ home, level, both }: { home: number; level: number; both: number }, of: number): Auction2Odds {
  // Never a certainty and never a giveaway: chances are kept between 2% and 96%.
  const price = (hits: number) => {
    const chance = Math.min(0.96, Math.max(0.02, hits / of));
    return Math.max(1.01, Math.round((1 / (chance * ODDS_MARGIN)) * 100) / 100);
  };
  return { home: price(home), draw: price(level), away: price(of - home - level), bothScore: price(both), bothScoreNo: price(of - both) };
}

type FixtureInput = Parameters<typeof playFixture>[0];

function playFixture(input: {
  seed: string;
  fixtureId: string;
  stage: 'league' | 'semi' | 'final';
  matchday: number;
  home: AuctionPlayer;
  away: AuctionPlayer;
  strengths: ReadonlyMap<string, Auction2TeamStrength>;
  /** Footballers who scored in their side's previous match. */
  hot?: ReadonlySet<string>;
  /** The return meeting of a match somebody lost: more fouls, more cards. */
  grudge?: boolean;
  /** Skip Monte Carlo pre-match odds (independent RNG stream; never affects match outcome). */
  computeOdds?: boolean;
  /** Skip play-by-play commentary/ratings (independent RNG stream; never affects match outcome). */
  computeStory?: boolean;
  /** Only who wins, by how much: no scorers and no kicks of a shoot-out (each on a stream of its own, drawn after the result). */
  scoreOnly?: boolean;
  /** The squads as the chance engine reads them: it plays the match instead of the score model below. */
  engine?: EngineSquads;
  /** Chance engine: the match has a half-time break. */
  halfTime?: boolean;
  /** The break is over: this match, its first half already shown, goes on with the tactics the managers have now. */
  goesOn?: Auction2Fixture;
  /** Points of help to one side in that second half, for the manager who stayed when he has to come back against one who quit. */
  help?: { seatId: string; by: number };
}): Auction2Fixture {
  if (input.engine) return playChanceFixture({ ...input, engine: input.engine });
  const { seed, fixtureId, stage, matchday, home, away } = input;
  const fullHome = withTactic(input.strengths.get(home.seatId)!, home.tactic, away.tactic, home.manager?.style);
  const fullAway = withTactic(input.strengths.get(away.seatId)!, away.tactic, home.tactic, away.manager?.style);
  // The prices are set before kick-off: the bookmaker does not know who will be sent off.
  const odds = input.computeOdds === false ? undefined : oddsFor(fullHome, fullAway, `${seed}|${fixtureId}`);
  const reds = redCardsFor([home, away], `${seed}|${fixtureId}`);
  const homeLines = shortHanded(fullHome, reds.find((card) => card.seatId === home.seatId));
  const awayLines = shortHanded(fullAway, reds.find((card) => card.seatId === away.seatId));
  const stoppage = rng(`${seed}|${fixtureId}|stoppage`);
  const added: [number, number] = [1 + Math.floor(stoppage() * 3), 2 + Math.floor(stoppage() * 5)];
  const hot = input.hot ?? new Set<string>();
  const draw = rng(`${seed}|${fixtureId}`);
  // Neutral venue: "home" is only the side listed first. One luck swing per
  // fixture, cubed so most games stay close to form and a few are upsets.
  const u = 2 * draw() - 1;
  const swing = u * u * u * AUCTION2_SWING;
  const { base, cap } = AUCTION2_MATCH_GOALS;
  const homeGoals = naturalGoals(
    expectedGoals(base, attackPower(homeLines) - defencePower(awayLines) + swing, cap),
    draw()
  );
  const awayGoals = naturalGoals(
    expectedGoals(base, attackPower(awayLines) - defencePower(homeLines) - swing, cap),
    draw()
  );

  const minutes = new Set<number>();
  const goals = input.scoreOnly ? [] : [
    ...goalsFor(home, homeGoals, `${seed}|${fixtureId}`, minutes, { added, hot, sentOff: reds.find((card) => card.seatId === home.seatId) ?? null }),
    ...goalsFor(away, awayGoals, `${seed}|${fixtureId}`, minutes, { added, hot, sentOff: reds.find((card) => card.seatId === away.seatId) ?? null }),
  ].sort(byMinute);

  let shootoutList: Auction2Fixture['shootout'];
  let penalties: Auction2Fixture['penalties'] = null;
  let winnerSeatId: string | null = homeGoals === awayGoals
    ? null
    : homeGoals > awayGoals ? home.seatId : away.seatId;
  if (stage !== 'league' && winnerSeatId === null) {
    const [homePens, awayPens] = shootout(homeLines.gk, awayLines.gk, `${seed}|${fixtureId}`);
    penalties = { home: homePens, away: awayPens };
    winnerSeatId = homePens > awayPens ? home.seatId : away.seatId;
    if (!input.scoreOnly) shootoutList = shootoutKicks({
      seed: `${seed}|${fixtureId}`, home, away, homeGk: homeLines.gk, awayGk: awayLines.gk, score: penalties,
    });
    // The score is that of the kicks taken: it stops with them once the shootout is decided.
    if (shootoutList && shootoutList.length > 0) {
      const scoredBy = (seatId: string) => shootoutList!.filter((kick) => kick.seatId === seatId && kick.scored).length;
      penalties = { home: scoredBy(home.seatId), away: scoredBy(away.seatId) };
    }
  }

  const result = {
    fixtureId, stage, matchday, homeSeatId: home.seatId, awaySeatId: away.seatId, homeGoals, awayGoals, goals, winnerSeatId,
  };
  // Told after the result, on its own random stream: it cannot change a score.
  if (input.computeStory === false) {
    return {
      ...result,
      penalties,
      ...(odds === undefined ? {} : { odds }),
      ...(shootoutList && shootoutList.length > 0 ? { shootout: shootoutList } : {}),
    };
  }
  const story = tellMatch({ seed, fixture: result, home, away, homeLines, awayLines, reds, heat: input.grudge ? AUCTION2_DRAMA.grudgeHeat : 1 });
  const squadIds = new Set([home, away].flatMap((seat) => POSITION_GROUPS.flatMap((position) => seat.team.slots[position].map((footballer) => footballer.id))));

  return {
    ...result,
    tactics: { home: home.tactic ?? 'balanced', away: away.tactic ?? 'balanced' },
    goals: story.goals,
    penalties,
    events: story.events,
    stats: story.stats,
    ...(odds === undefined ? {} : { odds }),
    // Every review and every sending-off adds a minute at the end.
    addedTime: [added[0], Math.min(9, added[1] + story.reviews + reds.length)],
    inForm: [...hot].filter((id) => squadIds.has(id)),
    players: story.players,
    manOfTheMatchId: story.manOfTheMatchId,
    ...(shootoutList && shootoutList.length > 0 ? { shootout: shootoutList } : {}),
  };
}


/** Every squad as the chance engine reads it, and the meetings already prepared for the title chances. */
interface EngineSquads {
  sides: ReadonlyMap<string, Auction2Side>;
  quick: Map<string, ReturnType<typeof quickMatches>>;
  /** The same squads with one of them, by seat, playing as an academy eleven: for the ties of a manager who quit. */
  academy: Map<string, EngineSquads>;
}

const engineSquads = (seats: readonly AuctionPlayer[]): EngineSquads => (
  { sides: new Map(seats.map((seat) => [seat.seatId, engineSide(seat)])), quick: new Map(), academy: new Map() }
);

function withAcademy(engine: EngineSquads, seat: AuctionPlayer): EngineSquads {
  let squads = engine.academy.get(seat.seatId);
  if (!squads) {
    squads = { sides: new Map(engine.sides).set(seat.seatId, engineSide(seat, { academy: true })), quick: new Map(), academy: new Map() };
    engine.academy.set(seat.seatId, squads);
  }
  return squads;
}

/**
 * A fixture played chance by chance: the score, the scorers and the numbers all come from the same chances. Who is in form
 * is shown and nothing more: here a likelier scorer would mean another score, and form must not change a side's strength
 * (owner 2026-12-07).
 */
function playChanceFixture(input: FixtureInput & { engine: EngineSquads }): Auction2Fixture {
  const { fixtureId, stage, matchday, home, away, engine } = input;
  const seed = `${input.seed}|${fixtureId}`;
  const { goesOn, help } = input;
  const helped = (side: Auction2Side): Auction2Side => (help?.seatId === side.seatId ? { ...side, shape: side.shape + help.by } : side);
  const homeSide = helped(engine.sides.get(home.seatId)!), awaySide = helped(engine.sides.get(away.seatId)!);
  let homeGoals: number, awayGoals: number;
  let played: Auction2SimMatch | null = null;
  let reds: readonly Auction2RedCard[];
  if (input.scoreOnly) {
    const key = `${home.seatId}|${away.seatId}`;
    let meet = engine.quick.get(key);
    if (!meet) engine.quick.set(key, meet = quickMatches(homeSide, awaySide));
    [homeGoals, awayGoals, reds] = meet(rng(seed));
  } else {
    // The first half is worked out again exactly as it was shown: the same squads, tactics and seed.
    played = goesOn?.seed && goesOn.tactics
      ? playEngineMatch({
        home: { ...engine.sides.get(home.seatId)!, tactic: goesOn.tactics.home }, away: { ...engine.sides.get(away.seatId)!, tactic: goesOn.tactics.away },
        seed: `${goesOn.seed}|${fixtureId}`, halfTime: { home: homeSide, away: awaySide, seed },
      })
      : playEngineMatch({ home: homeSide, away: awaySide, seed });
    ({ homeGoals, awayGoals, reds } = played);
  }

  let penalties: Auction2Fixture['penalties'] = null;
  let kicks: Auction2Fixture['shootout'];
  let winnerSeatId = homeGoals === awayGoals ? null : homeGoals > awayGoals ? home.seatId : away.seatId;
  if (stage !== 'league' && winnerSeatId === null) {
    // Whoever was sent off takes no penalty.
    const result = engineShootout(afterReds(homeSide, reds), afterReds(awaySide, reds), seed);
    penalties = { home: result.home, away: result.away };
    winnerSeatId = result.home > result.away ? home.seatId : away.seatId;
    if (!input.scoreOnly) kicks = result.kicks;
  }

  const goals = (played?.chances ?? []).filter((chance) => chance.outcome === 'goal').map((chance): Auction2Goal => ({
    minute: chance.minute, ...(chance.extra ? { extra: chance.extra } : {}), seatId: chance.seatId,
    footballerId: chance.shooterId, scorerName: chance.shooterName, how: CHANCE_HOW[chance.kind],
  }));
  let odds: Auction2Odds | undefined;
  if (input.computeOdds !== false) {
    const chance = engineOdds(homeSide, awaySide);
    odds = pricesFrom({ home: chance.home, level: chance.draw, both: chance.both }, 1);
  }
  const result = { fixtureId, stage, matchday, homeSeatId: home.seatId, awaySeatId: away.seatId, homeGoals, awayGoals, goals, winnerSeatId };
  const extras = { ...(odds === undefined ? {} : { odds }), ...(kicks ? { shootout: kicks } : {}) };
  if (!played || input.computeStory === false) return { ...result, penalties, ...extras };

  const lines = (seat: AuctionPlayer, other: AuctionPlayer) => withTactic(input.strengths.get(seat.seatId)!, seat.tactic, other.tactic, seat.manager?.style);
  const story = tellMatch({
    // (After a break the seed the first half was dressed with, so that nothing in it is told differently.)
    seed: goesOn?.seed ?? input.seed, fixture: result, home, away, homeLines: lines(home, away), awayLines: lines(away, home), reds: played.reds,
    heat: input.grudge ? AUCTION2_DRAMA.grudgeHeat : 1, played,
  });
  const hot = input.hot ?? new Set<string>();
  const squadIds = new Set([home, away].flatMap((seat) => POSITION_GROUPS.flatMap((position) => seat.team.slots[position].map((footballer) => footballer.id))));
  const told: Auction2Fixture = {
    ...result, tactics: { home: home.tactic ?? 'balanced', away: away.tactic ?? 'balanced' }, goals: story.goals, penalties, events: story.events, stats: story.stats, ...extras,
    addedTime: [played.addedTime[0], Math.min(9, played.addedTime[1] + story.reviews + played.reds.length)],
    inForm: [...hot].filter((id) => squadIds.has(id)), players: story.players, manOfTheMatchId: story.manOfTheMatchId,
  };
  if (goesOn) return joinHalves(goesOn, told);
  return input.halfTime ? { ...told, atBreak: atBreakOf(told, played), seed: input.seed } : told;
}

/** Every pair once: for four teams, three matchdays of two games. Works for any even or odd count. The league plays it twice. */
function roundRobin(seatIds: readonly string[]): [string, string][][] {
  const ring: (string | null)[] = seatIds.length % 2 === 0 ? [...seatIds] : [...seatIds, null];
  const count = ring.length;
  const matchdays: [string, string][][] = [];
  for (let round = 0; round < count - 1; round++) {
    const at = (index: number) => (index === 0 ? ring[0] : ring[((index - 1 + round) % (count - 1)) + 1]);
    const games: [string, string][] = [];
    for (let index = 0; index < count / 2; index++) {
      const a = at(index);
      const b = at(count - 1 - index);
      if (a === null || b === null) continue;
      games.push(round % 2 === 0 ? [a, b] : [b, a]);
    }
    matchdays.push(games);
  }
  return matchdays;
}

function buildTable(
  seats: readonly AuctionPlayer[],
  league: readonly Auction2Fixture[],
  seed: string
): Auction2TableRow[] {
  const rows = new Map<string, Auction2TableRow>(seats.map((seat) => [seat.seatId, {
    seatId: seat.seatId, played: 0, won: 0, drawn: 0, lost: 0, goalsFor: 0, goalsAgainst: 0, points: 0, position: 0,
  }]));
  const record = (seatId: string, scored: number, conceded: number) => {
    const row = rows.get(seatId)!;
    row.played++;
    row.goalsFor += scored;
    row.goalsAgainst += conceded;
    if (scored > conceded) { row.won++; row.points += AUCTION2_POINTS.win; }
    else if (scored === conceded) { row.drawn++; row.points += AUCTION2_POINTS.draw; }
    else row.lost++;
  };
  for (const fixture of league) {
    record(fixture.homeSeatId, fixture.homeGoals, fixture.awayGoals);
    record(fixture.awaySeatId, fixture.awayGoals, fixture.homeGoals);
  }

  const forfeited = new Set(seats.filter((seat) => seat.forfeited).map((seat) => seat.seatId));
  const headToHead = (a: string, b: string): number => {
    // Over both of their meetings: wins first, then the goals scored between them.
    let wins = 0;
    let goals = 0;
    for (const fixture of league) {
      const aHome = fixture.homeSeatId === a && fixture.awaySeatId === b;
      const bHome = fixture.homeSeatId === b && fixture.awaySeatId === a;
      if (!aHome && !bHome) continue;
      if (fixture.winnerSeatId === a) wins++;
      else if (fixture.winnerSeatId === b) wins--;
      goals += (aHome ? 1 : -1) * (fixture.homeGoals - fixture.awayGoals);
    }
    return wins !== 0 ? (wins > 0 ? -1 : 1) : goals !== 0 ? (goals > 0 ? -1 : 1) : 0;
  };
  // Last resort only: a seeded lot, so two seats level on everything are still ordered the same for every client.
  const lot = new Map(seats.map((seat) => [seat.seatId, rng(`${seed}|lots|${seat.seatId}`)()]));

  const sorted = [...rows.values()].sort((a, b) => {
    // A manager who quit can never take a final place from one who stayed.
    const quitA = forfeited.has(a.seatId);
    const quitB = forfeited.has(b.seatId);
    if (quitA !== quitB) return quitA ? 1 : -1;
    return b.points - a.points
      || (b.goalsFor - b.goalsAgainst) - (a.goalsFor - a.goalsAgainst)
      || b.goalsFor - a.goalsFor
      || headToHead(a.seatId, b.seatId)
      || lot.get(b.seatId)! - lot.get(a.seatId)!;
  });
  return sorted.map((row, index) => ({ ...row, position: index + 1 }));
}

/**
 * `kept`: league fixtures already shown on screen (the matchdays before the change window). They stand as they
 * were played; only the matchdays after them, and the final, are played with the squads as they are now.
 */
export function playTournament(
  seats: readonly AuctionPlayer[],
  seed: string,
  kept: readonly Auction2Fixture[] = [],
  /** What the fixture list was drawn from. A replay on a new seed keeps the calendar it started with. */
  calendarSeed: string = seed,
  options?: {
    computeOdds?: boolean; computeStory?: boolean; scoreOnly?: boolean; teams?: Auction2TeamStrength[]; format?: Partial<Auction2Format> | null; chanceEngine?: boolean; engine?: EngineSquads;
    /** The semi-finals and the final have a half-time break (chance engine only). */
    halfTime?: boolean;
    /** One of those breaks is over: the semi-finals or the final go on from their first half; semi-finals already over stand. */
    afterBreak?: { stage: 'semi' | 'final'; semis?: readonly Auction2Fixture[]; final: Auction2Fixture };
  }
): Auction2Tournament {
  if (seats.length < 2) throw new Error('A tournament needs at least two squads');
  const format = auction2FormatOf(seats.length, options?.format);
  const teams = options?.teams ?? seats.map(teamStrengthOf);
  const strengths = new Map(teams.map((team) => [team.seatId, team]));
  const engine = options?.chanceEngine ? options.engine ?? engineSquads(seats) : undefined;
  const bySeat = new Map(seats.map((seat) => [seat.seatId, seat]));

  // The fixture order is drawn from the seed, so seat 1 does not always open against seat 2.
  const order = seats.map((seat) => seat.seatId);
  const shuffle = rng(`${calendarSeed}|calendar`);
  for (let index = order.length - 1; index > 0; index--) {
    const swap = Math.floor(shuffle() * (index + 1));
    [order[index], order[swap]] = [order[swap], order[index]];
  }

  // Home and away: every pair meets twice, the second half of the calendar mirroring the first (tables of up to four).
  const firstHalf = roundRobin(order);
  // A bigger (friendly) table meets once: nine matchdays for ten squads is a league already.
  const calendar = format.rounds === 1
    ? firstHalf
    : [...firstHalf, ...firstHalf.map((games) => games.map(([homeId, awayId]): [string, string] => [awayId, homeId]))];
  // Played in order: who scored last time out, and who lost the first meeting, carry into the next match.
  const hot = new Set<string>();
  const league: Auction2Fixture[] = [];
  calendar.forEach((games, round) => {
    const stood = kept.filter((fixture) => fixture.stage === 'league' && fixture.matchday === round + 1);
    const played = stood.length === games.length ? stood : games.map(([homeId, awayId], index) => {
      const first = league.find((fixture) => fixture.homeSeatId === awayId && fixture.awaySeatId === homeId);
      return playFixture({
        seed,
        fixtureId: `league-${round + 1}-${index + 1}`,
        stage: 'league',
        matchday: round + 1,
        home: bySeat.get(homeId)!,
        away: bySeat.get(awayId)!,
        strengths,
        hot,
        grudge: Boolean(first && first.winnerSeatId !== null),
        computeOdds: options?.computeOdds,
        computeStory: options?.computeStory,
        scoreOnly: options?.scoreOnly,
        engine,
      });
    });
    // Every side plays once a round, so the round's scorers are exactly "scored last time out".
    hot.clear();
    for (const fixture of played) for (const goal of fixture.goals) if (goal.footballerId && !goal.ownGoal) hot.add(goal.footballerId);
    league.push(...played);
  });

  // The lot that separates two sides level on everything is drawn from the calendar's seed: a replay must not reorder a table already shown.
  const table = buildTable(seats, league, calendarSeed);

  /**
   * A knockout tie. When only one of the two managers is still at the table, the squad of the one who quit plays it
   * as an academy eleven and it is replayed until the manager who stayed has won: a quitter never goes through.
   */
  const knockout = (fixtureId: string, stage: 'semi' | 'final', homeId: string, awayId: string, goesOn?: Auction2Fixture) => {
    const stayed = [homeId, awayId].filter((seatId) => !bySeat.get(seatId)?.forfeited);
    const walkover = stayed.length === 1 ? stayed[0] : null;
    const tieStrengths = new Map(strengths);
    let tieEngine = engine;
    if (walkover) {
      for (const seatId of [homeId, awayId]) {
        if (seatId === walkover) continue;
        const lines = AUCTION2_ACADEMY_RATING;
        tieStrengths.set(seatId, { ...strengths.get(seatId)!, gk: lines, def: lines, mid: lines, att: lines, overall: lines });
        if (engine) tieEngine = withAcademy(engine, bySeat.get(seatId)!);
      }
    }
    const play = (tieSeed: string, help?: number, told = true) => playFixture({
      seed: tieSeed,
      fixtureId,
      stage,
      matchday: 0,
      home: bySeat.get(homeId)!,
      away: bySeat.get(awayId)!,
      strengths: tieStrengths,
      hot,
      computeOdds: told ? options?.computeOdds : false,
      computeStory: told ? options?.computeStory : false,
      scoreOnly: options?.scoreOnly,
      engine: tieEngine,
      halfTime: options?.halfTime,
      goesOn,
      ...(walkover && help ? { help: { seatId: walkover, by: help } } : {}),
    });
    const tie = play(seed);
    if (!walkover || tie.winnerSeatId === walkover) return tie;
    // (Far behind at the break against someone who quit, he is helped back into it a little more every time.)
    const again = (replay: number, told?: boolean) => play(`${seed}|replay-${replay}`, goesOn ? replay * 0.01 : undefined, told);
    // Only who wins is asked of a replay; the one that stands is then told in full, from the same seed.
    let replay = 1;
    while (replay < 500 && again(replay, false).winnerSeatId !== walkover) replay++;
    return again(replay);
  };
  const { afterBreak } = options ?? {};

  // Five or six managers: 1st v 4th and 2nd v 3rd, the higher-placed side listed first; the winners meet in the final.
  const semis = !format.semis ? null
    : afterBreak?.semis ? (afterBreak.stage === 'semi' ? afterBreak.semis.map((tie) => knockout(tie.fixtureId, 'semi', tie.homeSeatId, tie.awaySeatId, tie)) : [...afterBreak.semis])
    : [knockout('semi-1', 'semi', table[0].seatId, table[3].seatId), knockout('semi-2', 'semi', table[1].seatId, table[2].seatId)];
  const finalists = semis
    ? semis.map((tie) => tie.winnerSeatId!).sort((a, b) => table.findIndex((row) => row.seatId === a) - table.findIndex((row) => row.seatId === b))
    : [table[0].seatId, table[1].seatId];
  // Scorers in the semi-finals carry their form into the final.
  if (semis) {
    hot.clear();
    for (const tie of semis) for (const goal of tie.goals) if (goal.footballerId && !goal.ownGoal) hot.add(goal.footballerId);
  }
  const final = knockout('final', 'final', finalists[0], finalists[1], afterBreak?.stage === 'final' ? afterBreak.final : undefined);

  return {
    seed,
    teams,
    league,
    table,
    ...(semis ? { semis } : {}),
    final,
    championSeatId: final.winnerSeatId!,
    ...(options?.computeStory === false ? {} : { awards: awardsOf([...league, ...(semis ?? []), final]) }),
  };
}

/** How many whole tournaments the title chances are drawn from, at a table of four. */
export const AUCTION2_TITLE_CHANCE_RUNS = 400;
/** The most matches all those tournaments may play together: they run inside the match lock, so a big friendly table gets fewer runs. */
export const AUCTION2_TITLE_CHANCE_MATCH_BUDGET = 5_200;

/** The longest the title chances may take where a match is being played. */
export const AUCTION2_TITLE_CHANCE_BUDGET_MS = 80;
const TITLE_CHANCE_LEAST_RUNS = 60;

/** Runs for a table of this many squads: as many as the match budget allows, never more than for four, never under 40. */
export function titleChanceRuns(seatCount: number, chosen?: Partial<Auction2Format> | null): number {
  const format = auction2FormatOf(seatCount, chosen);
  const league = (seatCount * (seatCount - 1)) / 2 * format.rounds;
  const knockouts = (format.semis ? 2 : 0) + 1;
  return Math.max(40, Math.min(AUCTION2_TITLE_CHANCE_RUNS, Math.floor(AUCTION2_TITLE_CHANCE_MATCH_BUDGET / (league + knockouts))));
}

/**
 * Each seat's chance to win the title, in whole percent (they add up to 100): the same league and final played
 * up to `most` times (fewer when `budgetMs` runs out) on seeds of their own, never the real one, so they say what is likely and nothing about what happens.
 */
export function titleChances(seats: readonly AuctionPlayer[], seed: string, most = titleChanceRuns(seats.length), format?: Partial<Auction2Format> | null, budgetMs = Infinity, chanceEngine = false): Record<string, number> {
  const wins = new Map(seats.map((seat) => [seat.seatId, 0]));
  // The squads are the same in every run. Rating them again each time, and drawing scorers nobody is shown, held a
  // live server up for 1.5 s: this runs inside the match lock.
  const teams = seats.map(teamStrengthOf);
  const engine = chanceEngine ? engineSquads(seats) : undefined;
  const startedAt = performance.now();
  let runs = 0;
  // On a slow or busy server a rougher estimate, never a server that stands still.
  for (; runs < most && (runs < TITLE_CHANCE_LEAST_RUNS || performance.now() - startedAt < budgetMs); runs++) {
    const played = playTournament(seats, `${seed}|chances|${runs}`, [], `${seed}|chances|${runs}`, { computeOdds: false, computeStory: false, scoreOnly: true, teams, format, chanceEngine, engine });
    wins.set(played.championSeatId, (wins.get(played.championSeatId) ?? 0) + 1);
  }
  // Largest remainder, so the shown percentages add up to exactly 100.
  const exact = seats.map((seat) => ({ seatId: seat.seatId, value: (wins.get(seat.seatId)! * 100) / runs }));
  const shares = exact.map((entry) => ({ ...entry, whole: Math.floor(entry.value) }));
  let left = 100 - shares.reduce((sum, entry) => sum + entry.whole, 0);
  for (const entry of [...shares].sort((a, b) => (b.value - b.whole) - (a.value - a.whole))) {
    if (left <= 0) break;
    entry.whole++;
    left--;
  }
  return Object.fromEntries(shares.map((entry) => [entry.seatId, entry.whole]));
}

/** Champion, beaten finalist, the beaten semi-finalists, then the rest in league order. Managers who quit always rank below those who stayed. */
export function rankTournament(
  seats: readonly AuctionPlayer[],
  tournament: Auction2Tournament
): Auction2Ranking[] {
  const finalists = [tournament.final.homeSeatId, tournament.final.awaySeatId];
  const runnerUp = finalists.find((seatId) => seatId !== tournament.championSeatId)!;
  const semiLosers = tournament.table.map((row) => row.seatId)
    .filter((seatId) => !finalists.includes(seatId) && (tournament.semis ?? []).some((tie) => tie.homeSeatId === seatId || tie.awaySeatId === seatId));
  const rest = tournament.table.map((row) => row.seatId).filter((seatId) => !finalists.includes(seatId) && !semiLosers.includes(seatId));
  const order = [tournament.championSeatId, runnerUp, ...semiLosers, ...rest];
  const bySeat = new Map(seats.map((seat) => [seat.seatId, seat]));
  const stayed = order.filter((seatId) => !bySeat.get(seatId)?.forfeited);
  const quit = order.filter((seatId) => bySeat.get(seatId)?.forfeited);

  return [...stayed, ...quit].map((seatId, index) => {
    const seat = bySeat.get(seatId)!;
    const row = tournament.table.find((entry) => entry.seatId === seatId)!;
    const team = tournament.teams.find((entry) => entry.seatId === seatId)!;
    return {
      seatId,
      userId: seat.userId,
      isBot: seat.isBot,
      displayName: seat.displayName,
      // Who walked out shares the place below everyone who stayed; everybody walked out: all share the last.
      rank: !seat.forfeited ? index + 1 : stayed.length === 0 ? order.length : stayed.length + 1,
      leaguePosition: row.position,
      points: row.points,
      teamOverall: team.overall,
      budgetRemaining: seat.budget,
      forfeited: Boolean(seat.forfeited),
    };
  });
}
