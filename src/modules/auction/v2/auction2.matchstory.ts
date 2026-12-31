import { rng } from '../../draft/draft.rules.js';
import { POSITION_GROUPS } from '../auction.constants.js';
import type { AuctionFootballer, AuctionPlayer, PositionGroup } from '../auction.types.js';
import { AUCTION2_DEFAULT_RATING, AUCTION2_DRAMA } from './auction2.constants.js';
import { headed as isHeaded, type Auction2Chance, type Auction2ChanceKind, type Auction2SimMatch } from './auction2.match-engine.js';
import type {
  Auction2Awards,
  Auction2Fixture,
  Auction2Goal,
  Auction2MatchEvent,
  Auction2MatchStats,
  Auction2PlayerMatch,
  Auction2RedCard,
  Auction2ShootoutKick,
  Auction2TeamStrength,
} from './auction2.types.js';

/**
 * The story of a match whose score is already decided: who assisted, the
 * chances that did not go in, corners, cards, the numbers on the stats sheet,
 * a mark out of ten for every player. Drawn on its own random stream AFTER the
 * result, so nothing here can change a score, a table or a champion. The
 * client turns the events into movement on the pitch.
 *
 * A match of the chance engine brings its chances with it: who shot, who made it and what became of it are then taken from
 * them, and only the dressing (reviews, own goals, fouls, cards, a bicycle kick) is drawn here.
 */

const ratingOf = (footballer: AuctionFootballer) => footballer.rating ?? AUCTION2_DEFAULT_RATING;
const clamp = (value: number, low: number, high: number) => Math.max(low, Math.min(high, value));
const round1 = (value: number) => Math.round(value * 10) / 10;

interface SquadPlayer { footballer: AuctionFootballer; position: PositionGroup }

function squadOf(seat: AuctionPlayer): SquadPlayer[] {
  return POSITION_GROUPS.flatMap((position) => seat.team.slots[position].map((footballer) => ({ footballer, position })));
}

function pick<T>(items: readonly T[], weights: readonly number[], draw: () => number): T | null {
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  if (items.length === 0 || total <= 0) return null;
  let at = draw() * total;
  for (let index = 0; index < items.length; index++) {
    at -= weights[index];
    if (weights[index] > 0 && at <= 0) return items[index];
  }
  return items[items.length - 1];
}

const attacks = (player: SquadPlayer | null | undefined): player is SquadPlayer => player?.position === 'MID' || player?.position === 'FWD';
/** The star of a squad: its best midfielder or forward. */
const starOf = (squad: readonly SquadPlayer[]): SquadPlayer | null => squad.filter(attacks)
  .reduce<SquadPlayer | null>((best, player) => (!best || ratingOf(player.footballer) > ratingOf(best.footballer) ? player : best), null);
/** The special goals a chance of the engine can end in: from distance, on the run, first time out of the air. */
const SPECIAL_FROM: Record<Auction2ChanceKind, readonly NonNullable<Auction2Goal['style']>[]> = {
  long_shot: ['screamer', 'screamer', 'curler'], through_ball: ['chip', 'solo'], box: ['solo', 'volley', 'bicycle', 'chip'], cutback: ['volley'],
  cross: ['bicycle', 'volley'], corner: ['volley', 'bicycle'], free_kick: [], penalty: [],
};
const FROM_DISTANCE: readonly Auction2Goal['style'][] = ['screamer', 'curler'];
const SPECTACULAR: readonly Auction2Goal['style'][] = ['bicycle', 'solo', 'chip', 'screamer', 'volley', 'curler', 'panenka', 'top_corner'];
/** Defenders score and miss with their heads, from corners: no penalties, free kicks or shots from distance for them. */
const NOT_FOR_DEFENDERS: readonly Auction2Goal['how'][] = ['penalty', 'free_kick', 'long_shot'];

const quality = (player: SquadPlayer) => 1 + Math.max(0, ratingOf(player.footballer) - 60) * 0.04;
const SHOOTER: Record<PositionGroup, number> = { GK: 0, DEF: 0.15, MID: 0.5, FWD: 1 };
const CREATOR: Record<PositionGroup, number> = { GK: 0.02, DEF: 0.3, MID: 1, FWD: 0.7 };
const FOULER: Record<PositionGroup, number> = { GK: 0.03, DEF: 1, MID: 0.8, FWD: 0.3 };

export interface MatchStory {
  goals: Auction2Goal[];
  events: Auction2MatchEvent[];
  stats: { home: Auction2MatchStats; away: Auction2MatchStats };
  players: Auction2PlayerMatch[];
  manOfTheMatchId: string | null;
  /** Video reviews in the match: each adds a minute of stoppage time. */
  reviews: number;
}

/** Earlier first; inside added time, by the added minute. */
export const byMinute = (a: { minute: number; extra?: number }, b: { minute: number; extra?: number }) => a.minute - b.minute || (a.extra ?? 0) - (b.extra ?? 0);
/** How a chance of the engine is told. */
export const CHANCE_HOW: Record<Auction2ChanceKind, NonNullable<Auction2Goal['how']>> = {
  through_ball: 'open_play', box: 'open_play', cutback: 'open_play', cross: 'open_play',
  long_shot: 'long_shot', corner: 'corner', free_kick: 'free_kick', penalty: 'penalty',
};
/** The chances that stayed out, a side, that are told one by one: the best ones. All of them count on the stats sheet. */
const CHANCES_TOLD = 6;
const OWN_GOAL: Record<PositionGroup, number> = { GK: 0.35, DEF: 0.6, MID: 0.17, FWD: 0 };

export function tellMatch(input: {
  seed: string;
  fixture: Pick<Auction2Fixture, 'fixtureId' | 'homeSeatId' | 'awaySeatId' | 'homeGoals' | 'awayGoals' | 'goals' | 'winnerSeatId'>;
  home: AuctionPlayer;
  away: AuctionPlayer;
  homeLines: Auction2TeamStrength;
  awayLines: Auction2TeamStrength;
  /** Sendings-off, already decided and already paid for in the score. */
  reds?: readonly Auction2RedCard[];
  /** 1 for an ordinary match; more for a grudge match: that many times the fouls. */
  heat?: number;
  /** The match as the chance engine played it. */
  played?: Auction2SimMatch;
}): MatchStory {
  const { fixture, home, away, homeLines, awayLines, played } = input;
  const chanceAt = (goal: Auction2Goal): Auction2Chance | null => played?.chances.find((chance) => (
    chance.outcome === 'goal' && chance.seatId === goal.seatId && chance.minute === goal.minute && (chance.extra ?? 0) === (goal.extra ?? 0)
  )) ?? null;
  const reds = input.reds ?? [];
  const heat = input.heat ?? 1;
  const draw = rng(`${input.seed}|${fixture.fixtureId}|story`);
  const sides = [
    { seat: home, lines: homeLines, other: awayLines, squad: squadOf(home), goals: fixture.homeGoals },
    { seat: away, lines: awayLines, other: homeLines, squad: squadOf(away), goals: fixture.awayGoals },
  ] as const;
  const taken = new Set(fixture.goals.map((goal) => goal.minute));
  const freeMinute = (from = 1, to = 90): number => {
    let value = from + Math.floor(draw() * (to - from + 1));
    for (let tries = 0; tries < 95 && taken.has(value); tries++) value = value >= to ? from : value + 1;
    taken.add(value);
    return value;
  };

  const tally = new Map<string, { goals: number; assists: number; saves: number; shots: number; yellow: boolean; ownGoals?: number; special?: number; red?: boolean }>();
  const mark = (id: string | null | undefined) => {
    if (!id) return null;
    if (!tally.has(id)) tally.set(id, { goals: 0, assists: 0, saves: 0, shots: 0, yellow: false });
    return tally.get(id)!;
  };

  const events: Auction2MatchEvent[] = [];
  const goals: Auction2Goal[] = [];
  const cameFrom = new Map<Auction2Goal, Auction2Chance>();
  /** What the pitch needs to show an open-play chance the way the engine played it. */
  const route = (chance: Auction2Chance | null | undefined): Pick<Auction2MatchEvent, 'kind' | 'channel'> => (chance ? {
    ...(chance.kind === 'through_ball' || chance.kind === 'box' || chance.kind === 'cutback' || chance.kind === 'cross' ? { kind: chance.kind } : {}),
    ...(chance.channel === 'middle' ? {} : { channel: chance.channel }),
  } : {});
  let ruledOut = 0;
  const stats: Auction2MatchStats[] = [];

  // Possession follows the midfield, with a little of the day's luck.
  const homePossession = played
    ? Math.round(clamp(played.stats.home.possession + (draw() - 0.5) * 8, 25, 75))
    : Math.round(clamp(50 + (homeLines.mid - awayLines.mid) * 1.3 + (draw() - 0.5) * 12, 30, 70));

  sides.forEach((side, index) => {
    const opponent = sides[1 - index];
    const keeper = opponent.squad.find((player) => player.position === 'GK') ?? null;
    const named = (player: SquadPlayer | null) => ({ playerId: player?.footballer.id ?? null, playerName: player?.footballer.name ?? '' });
    // A player who has been sent off takes no further part.
    const sentOff = reds.find((card) => card.seatId === side.seat.seatId) ?? null;
    const theirOff = reds.find((card) => card.seatId === opponent.seat.seatId) ?? null;
    const onPitch = (minute: number, card = sentOff) => (player: SquadPlayer) => !(card && player.footballer.id === card.footballerId && minute >= card.minute);
    const shooter = (minute: number) => {
      const squad = side.squad.filter(onPitch(minute));
      return pick(squad, squad.map((player) => SHOOTER[player.position] * quality(player)), draw);
    };
    const creator = (not: string | null, minute: number) => {
      const squad = side.squad.filter((player) => player.footballer.id !== not).filter(onPitch(minute));
      return pick(squad, squad.map((player) => CREATOR[player.position] * quality(player)), draw);
    };

    // The rare things, on their own stream: they dress the match up and never touch the score.
    const drama = rng(`${input.seed}|${fixture.fixtureId}|drama|${index}`);
    const ownKeeper = side.squad.find((player) => player.position === 'GK') ?? null;
    const star = starOf(side.squad);
    const byDefender = (id: string | null | undefined) => side.squad.find((player) => player.footballer.id === id)?.position === 'DEF';
    let reviewedOnce = false;

    // Goals: how each one came about, and who made it.
    for (const scored of fixture.goals.filter((entry) => entry.seatId === side.seat.seatId)) {
      const roll = draw();
      let how: Auction2Goal['how'] = roll < 0.1 ? 'penalty' : roll < 0.16 ? 'free_kick' : roll < 0.3 ? 'corner' : roll < 0.4 ? 'long_shot' : 'open_play';
      const chance = chanceAt(scored);
      if (chance) how = CHANCE_HOW[chance.kind];
      else if (NOT_FOR_DEFENDERS.includes(how) && byDefender(scored.footballerId)) how = 'corner';
      let goal = scored;
      // One goal down in the last minutes, everyone goes up for the corner, the goalkeeper included. Now and then he scores.
      const before = fixture.goals.filter((entry) => byMinute(entry, scored) < 0);
      const own = before.filter((entry) => entry.seatId === side.seat.seatId).length;
      const keeperUp = scored.minute >= AUCTION2_DRAMA.keeperFromMinute && own - (before.length - own) === -1
        && ownKeeper !== null && !(chance && (how === 'penalty' || how === 'free_kick')) && drama() < AUCTION2_DRAMA.keeperGoal;
      if (keeperUp && ownKeeper) {
        how = 'corner';
        goal = { ...scored, footballerId: ownKeeper.footballer.id, scorerName: ownKeeper.footballer.name };
      }
      const reviewRoll = drama();

      // An own goal: the side still gets the goal, a player of the other side gets the blame. Weaker players err more.
      const open = !keeperUp && how !== 'penalty' && how !== 'free_kick';
      const culprits = opponent.squad.filter(onPitch(scored.minute, theirOff));
      const culprit = open && drama() < AUCTION2_DRAMA.ownGoal
        ? pick(culprits, culprits.map((player) => OWN_GOAL[player.position] * (1 + Math.max(0, 85 - ratingOf(player.footballer)) * 0.03)), drama)
        : null;
      if (culprit) {
        const fromCorner = drama() < 0.3;
        if (!chance) how = fromCorner ? 'corner' : 'open_play';
        goal = { ...scored, footballerId: culprit.footballer.id, scorerName: culprit.footballer.name };
      }

      // What kind of goal it was. The spectacular ones take a good player; a keeper's mistake takes a poor keeper.
      const by = culprit ? null : side.squad.find((player) => player.footballer.id === goal.footballerId) ?? null;
      let style: Auction2Goal['style'];
      const isStar = by !== null && by === star;
      if (by && open) {
        const { special, keeperError, scramble, header } = AUCTION2_DRAMA;
        const rating = ratingOf(by.footballer);
        const headedIn = chance !== null && isHeaded(chance.kind);
        const kinds: NonNullable<Auction2Goal['style']>[] = [];
        if (attacks(by)) {
          kinds.push('screamer', 'bicycle', 'volley');
          if (rating >= special.chipFrom) kinds.push('chip');
          if (rating >= special.soloFrom) kinds.push('solo');
          if (rating >= special.curlerFrom) kinds.push('curler');
        }
        // The engine knows where the shot came from: each kind of chance has its own special goals.
        const fitting = chance ? SPECIAL_FROM[chance.kind].filter((kind) => kinds.includes(kind)) : kinds;
        const roll = drama(), which = drama(), scrappy = drama(), headed = drama();
        const slip = keeper
          ? clamp(keeperError.worst - (ratingOf(keeper.footballer) - 70) * ((keeperError.worst - keeperError.best) / 15), keeperError.best, keeperError.worst)
          : keeperError.worst;
        const { fromDistance } = AUCTION2_DRAMA;
        const chanceOfSpecial = chance?.kind === 'long_shot'
          ? (isStar ? fromDistance.star : fromDistance.others)
          // A cross or a corner is met with the head more often than out of the air.
          : clamp(special.base + (rating - 75) * special.perPoint, special.base, special.cap) * (isStar ? special.star : special.others) * (headedIn ? 0.4 : 1);
        if (fitting.length > 0 && roll < chanceOfSpecial) {
          style = fitting[Math.floor(which * fitting.length)];
          if (!chance) how = FROM_DISTANCE.includes(style) ? 'long_shot' : (style === 'bicycle' || style === 'volley') && how === 'corner' ? 'corner' : 'open_play';
        } else if (headedIn) style = 'header';
        else if (how !== 'corner' && scrappy < slip) style = 'keeper_error';
        else if (how !== 'long_shot' && scrappy < slip + scramble) style = 'scramble';
        else if (!chance && how !== 'long_shot' && headed < (how === 'corner' ? header.corner : by.position === 'DEF' ? header.defender : header.other)) style = 'header';
      }
      if (attacks(by) && (how === 'penalty' || how === 'free_kick')) {
        const odds = how === 'penalty' ? AUCTION2_DRAMA.panenka : AUCTION2_DRAMA.topCorner;
        if (drama() < (isStar ? odds.star : odds.others)) style = how === 'penalty' ? 'panenka' : 'top_corner';
      }
      const deflected = Boolean(by) && open && !style && drama() < AUCTION2_DRAMA.deflected;
      // A review only where there is something to look at: a goal from open play. Never after a penalty, a free kick or a
      // corner, and at most one a side: a match is not a string of stoppages.
      const reviewed = !keeperUp && (how === 'open_play' || how === 'long_shot') && reviewRoll < AUCTION2_DRAMA.goalReviewed && !reviewedOnce;
      if (reviewed) reviewedOnce = true;
      // What the referee went to look at. A shot from distance or a solo run is not checked for offside.
      const checked = drama();
      const reviewReason: NonNullable<Auction2MatchEvent['reason']> = how === 'long_shot' || style === 'solo'
        ? (checked < 0.5 ? 'handball' : 'foul')
        : (checked < 0.6 ? 'offside' : checked < 0.8 ? 'handball' : 'foul');
      const spectacular = SPECTACULAR.includes(style);

      const alone = culprit || style === 'solo' || style === 'keeper_error' || how === 'penalty' || how === 'free_kick';
      const made = chance && chance.assistId !== goal.footballerId ? side.squad.find((player) => player.footballer.id === chance.assistId) ?? null : null;
      const assist = alone ? null : chance ? made : !keeperUp && draw() < 0.18 ? null : creator(goal.footballerId, scored.minute);
      goals.push({
        ...goal, how, assistId: assist?.footballer.id ?? null, assistName: assist?.footballer.name ?? null,
        ...(reviewed ? { var: true, reason: reviewReason } : {}), ...(keeperUp ? { keeperUp: true } : {}),
        ...(culprit ? { ownGoal: true } : {}), ...(deflected ? { deflected: true } : {}), ...(style ? { style } : {}),
        // Nobody's plan: an own goal, a goalkeeper's mistake, a keeper up for a corner.
        ...(chance?.tactic && !culprit && !keeperUp && style !== 'keeper_error' ? { tactic: chance.tactic } : {}),
      });
      if (chance && !keeperUp) cameFrom.set(goals[goals.length - 1], chance);
      if (culprit) {
        const blamed = mark(culprit.footballer.id);
        if (blamed) blamed.ownGoals = (blamed.ownGoals ?? 0) + 1;
        continue;
      }
      const scorer = mark(goal.footballerId);
      if (scorer && spectacular) scorer.special = (scorer.special ?? 0) + 1;
      if (scorer) { scorer.goals++; scorer.shots++; }
      const maker = mark(assist?.footballer.id);
      if (maker) maker.assists++;
    }

    // Chances that stayed out: more of them for the side on top.
    const edge = (side.lines.att + side.lines.mid) / 2 - (side.other.def + side.other.mid) / 2;
    const stayedOut = played?.chances.filter((chance) => chance.seatId === side.seat.seatId && chance.outcome !== 'goal') ?? null;
    const missed = stayedOut ? stayedOut.length : Math.round(clamp(5.5 + edge * 0.35 + (draw() - 0.5) * 5, 2, 13));
    let saves = 0, off = 0, blocked = 0, woodwork = 0;
    if (stayedOut) {
      const told = new Set([...stayedOut].sort((a, b) => b.expected - a.expected || byMinute(a, b)).slice(0, CHANCES_TOLD));
      for (const chance of stayedOut) {
        const type = chance.outcome as Exclude<Auction2Chance['outcome'], 'goal'>;
        if (type === 'save') { saves++; const stopper = mark(keeper?.footballer.id); if (stopper) stopper.saves++; }
        else if (type === 'block') blocked++;
        const shot = mark(chance.shooterId);
        if (shot) shot.shots++;
        if (!told.has(chance)) continue;
        taken.add(chance.minute);
        events.push({
          minute: chance.minute, ...(chance.extra ? { extra: chance.extra } : {}), seatId: side.seat.seatId, type,
          playerId: chance.shooterId, playerName: chance.shooterName, how: CHANCE_HOW[chance.kind], ...route(chance),
          ...(type === 'save' ? { otherId: keeper?.footballer.id ?? null, otherName: keeper?.footballer.name ?? '' } : {}),
        });
      }
    }
    for (let n = 0; !stayedOut && n < missed; n++) {
      const minute = freeMinute();
      const by = shooter(minute);
      const roll = draw();
      const type: Auction2MatchEvent['type'] = roll < 0.36 ? 'save' : roll < 0.74 ? 'miss' : roll < 0.94 ? 'block' : 'woodwork';
      if (type === 'save') { saves++; const stopper = mark(keeper?.footballer.id); if (stopper) stopper.saves++; }
      else if (type === 'miss') off++;
      else if (type === 'block') blocked++;
      else woodwork++;
      const shot = mark(by?.footballer.id);
      if (shot) shot.shots++;
      const from = draw();
      // A penalty that is saved or put wide: rare, and only ever one of the chances that stayed out anyway.
      const spotKick = (type === 'save' || type === 'miss') && drama() < AUCTION2_DRAMA.penaltyNotScored;
      const how: Auction2MatchEvent['how'] = spotKick ? 'penalty' : from < 0.12 ? 'free_kick' : from < 0.26 ? 'corner' : from < 0.45 ? 'long_shot' : 'open_play';
      events.push({
        minute, seatId: side.seat.seatId, type, ...named(by),
        how: by?.position === 'DEF' && NOT_FOR_DEFENDERS.includes(how) ? 'corner' : how,
        ...(type === 'save' ? { otherId: keeper?.footballer.id ?? null, otherName: keeper?.footballer.name ?? '' } : {}),
      });
    }

    // The ball in the net, the celebration, then the video review takes it away. It was never a goal, so the score is untouched.
    if (drama() < AUCTION2_DRAMA.goalRuledOut) {
      const minute = freeMinute();
      const squad = side.squad.filter(onPitch(minute));
      const by = pick(squad, squad.map((player) => SHOOTER[player.position] * quality(player)), drama);
      const why = drama();
      const fromCorner = drama() < 0.25;
      ruledOut++;
      events.push({
        minute, seatId: side.seat.seatId, type: 'disallowed', ...named(by),
        how: fromCorner ? 'corner' : 'open_play',
        // Nobody is offside from a corner: there it is a push or a hand.
        reason: fromCorner ? (why < 0.5 ? 'foul' : 'handball') : why < 0.6 ? 'offside' : why < 0.8 ? 'handball' : 'foul',
      });
    }

    const corners = stayedOut ? Math.round(clamp(1 + blocked * 0.7 + saves * 0.5 + (draw() - 0.3) * 4, played!.chances.filter((chance) => chance.seatId === side.seat.seatId && chance.kind === 'corner').length, 12)) : Math.round(clamp(2 + blocked + saves * 0.5 + (draw() - 0.3) * 4, 0, 12));
    for (let n = 0; n < Math.min(corners, 3); n++) {
      const minute = freeMinute();
      events.push({ minute, seatId: side.seat.seatId, type: 'corner', ...named(creator(null, minute)) });
    }
    const offsides = Math.round(clamp(1 + draw() * 3.2, 0, 5));
    for (let n = 0; n < Math.min(offsides, 2); n++) {
      const minute = freeMinute();
      events.push({ minute, seatId: side.seat.seatId, type: 'offside', ...named(shooter(minute)) });
    }
    const fouls = Math.round(clamp((9 - edge * 0.2 + (draw() - 0.5) * 6) * heat, 4, 24));
    const yellows = Math.round(clamp(fouls / 6 + (draw() - 0.5) * 1.6, 0, 5));
    const booked = new Set<string>();
    // The sending-off, and for a second yellow the first one before it.
    if (sentOff) {
      const sent = side.squad.find((player) => player.footballer.id === sentOff.footballerId) ?? null;
      booked.add(sentOff.footballerId);
      const card = mark(sentOff.footballerId);
      if (card) { card.red = true; card.yellow = sentOff.second; }
      if (sentOff.second) events.push({ minute: freeMinute(5, Math.max(6, sentOff.minute - 3)), seatId: side.seat.seatId, type: 'yellow', ...named(sent) });
      taken.add(sentOff.minute);
      events.push({ minute: sentOff.minute, seatId: side.seat.seatId, type: 'red', ...named(sent), ...(sentOff.second ? { second: true } : {}) });
    }
    for (let n = 0; n < yellows; n++) {
      const candidates = side.squad.filter((player) => !booked.has(player.footballer.id));
      const by = pick(candidates, candidates.map((player) => FOULER[player.position]), draw);
      if (!by) break;
      booked.add(by.footballer.id);
      const card = mark(by.footballer.id);
      if (card) card.yellow = true;
      // Nobody who has gone off is booked afterwards; he was excluded above.
      events.push({ minute: freeMinute(12, 90), seatId: side.seat.seatId, type: 'yellow', ...named(by) });
    }

    stats.push({
      possession: index === 0 ? homePossession : 100 - homePossession,
      shots: side.goals + missed,
      shotsOnTarget: side.goals + saves,
      corners,
      fouls,
      yellowCards: yellows + (sentOff?.second ? 1 : 0),
      offsides,
      saves: 0,
      expectedGoals: 0,
      bigChances: 0,
      passes: 0,
      passAccuracy: 0,
      tackles: 0,
      redCards: sentOff ? 1 : 0,
    });
  });
  // A keeper's saves are the other side's shots on target that did not go in.
  stats[0].saves = stats[1].shotsOnTarget - fixture.awayGoals;
  stats[1].saves = stats[0].shotsOnTarget - fixture.homeGoals;
  // The deeper numbers, drawn last so they cannot disturb anything told above.
  stats.forEach((row, index) => {
    const lines = index === 0 ? homeLines : awayLines;
    const scored = index === 0 ? fixture.homeGoals : fixture.awayGoals;
    const engine = played && (index === 0 ? played.stats.home : played.stats.away);
    row.expectedGoals = engine ? Math.round(engine.expectedGoals * 10) / 10 : Math.round(clamp(row.shotsOnTarget * 0.27 + (row.shots - row.shotsOnTarget) * 0.06 + (draw() - 0.5) * 0.5, 0.1, 6) * 10) / 10;
    row.bigChances = engine ? engine.bigChances : Math.min(row.shotsOnTarget, scored + Math.floor(draw() * 3));
    row.passes = Math.round(row.possession * (7 + draw() * 2.5));
    row.passAccuracy = Math.round(clamp(72 + (lines.mid - 75) * 0.6 + (draw() - 0.5) * 8, 60, 95));
    row.tackles = Math.round(clamp(11 + (100 - row.possession) * 0.14 + (draw() - 0.5) * 6, 5, 30));
  });

  for (const goal of goals) {
    events.push({
      minute: goal.minute, seatId: goal.seatId, type: 'goal', how: goal.how,
      playerId: goal.footballerId, playerName: goal.scorerName,
      otherId: goal.assistId ?? null, otherName: goal.assistName ?? '',
      ...(goal.var ? { var: true, ...(goal.reason ? { reason: goal.reason } : {}) } : {}), ...(goal.keeperUp ? { keeperUp: true } : {}),
      ...(goal.extra ? { extra: goal.extra } : {}), ...(goal.ownGoal ? { ownGoal: true } : {}),
      ...(goal.deflected ? { deflected: true } : {}), ...(goal.style ? { style: goal.style } : {}), ...route(cameFrom.get(goal)),
      ...(goal.tactic ? { tactic: goal.tactic } : {}),
    });
  }
  events.sort(byMinute);
  goals.sort(byMinute);

  // A mark out of ten for everyone who played.
  const players: Auction2PlayerMatch[] = sides.flatMap((side, index) => {
    const conceded = sides[1 - index].goals;
    const result = fixture.winnerSeatId === null ? 0 : fixture.winnerSeatId === side.seat.seatId ? 0.3 : -0.2;
    return side.squad.map((player) => {
      const line: NonNullable<ReturnType<typeof tally.get>> = tally.get(player.footballer.id) ?? { goals: 0, assists: 0, saves: 0, shots: 0, yellow: false };
      const back = player.position === 'GK' ? 1 : player.position === 'DEF' ? 0.6 : player.position === 'MID' ? 0.2 : 0;
      const score = 6.2 + (ratingOf(player.footballer) - 80) * 0.035 + result
        + line.goals * 1.05 + line.assists * 0.6 + line.saves * (played ? 0.2 : 0.28) + Math.min(line.shots, 4) * 0.05
        + (conceded === 0 ? 0.9 : -0.28 * conceded) * back - (line.yellow ? 0.25 : 0) + (draw() - 0.5) * 0.8
        // A hat-trick, a goal to remember; an own goal, a red card.
        + (line.goals >= 3 ? 0.5 : 0) + (line.special ?? 0) * 0.3 - (line.ownGoals ?? 0) * 1 - (line.red ? 1.5 : 0);
      return {
        seatId: side.seat.seatId,
        footballerId: player.footballer.id,
        name: player.footballer.name,
        positionGroup: player.position,
        rating: round1(clamp(score, 4.5, 10)),
        goals: line.goals,
        assists: line.assists,
        saves: line.saves,
        cleanSheet: conceded === 0 && (player.position === 'GK' || player.position === 'DEF'),
      };
    });
  });
  const best = [...players].sort((a, b) => b.rating - a.rating || b.goals - a.goals || a.footballerId.localeCompare(b.footballerId))[0];

  return {
    goals, events, stats: { home: stats[0], away: stats[1] }, players, manOfTheMatchId: best?.footballerId ?? null,
    reviews: ruledOut + goals.filter((goal) => goal.var).length,
  };
}

const inFirstHalf = (moment: { minute: number }) => moment.minute <= 45;
const bySide = (fixture: Pick<Auction2Fixture, 'homeSeatId' | 'awaySeatId'>) => [['home', fixture.homeSeatId], ['away', fixture.awaySeatId]] as const;

/** The match as it stands at the break: the score, and the numbers so far. */
export function atBreakOf(fixture: Auction2Fixture, played: Auction2SimMatch): NonNullable<Auction2Fixture['atBreak']> {
  const events = (fixture.events ?? []).filter(inFirstHalf);
  const chances = played.chances.filter(inFirstHalf);
  // The day's luck told with the whole match, on top of the first half's own share.
  const luck = fixture.stats!.home.possession - played.stats.home.possession;
  const homePossession = Math.round(clamp(played.halfTimePossession + clamp(luck, -4, 4), 25, 75));
  const stats = Object.fromEntries(bySide(fixture).map(([name, seatId]) => {
    const whole = fixture.stats![name];
    const told = (type: Auction2MatchEvent['type']) => events.filter((event) => event.seatId === seatId && event.type === type).length;
    const mine = chances.filter((chance) => chance.seatId === seatId), theirs = chances.filter((chance) => chance.seatId !== seatId);
    const half = (total: number, least = 0) => Math.min(total, Math.max(least, Math.floor(total / 2)));
    return [name, {
      ...whole,
      possession: name === 'home' ? homePossession : 100 - homePossession,
      shots: mine.length,
      shotsOnTarget: mine.filter((chance) => chance.outcome === 'goal' || chance.outcome === 'save').length,
      saves: theirs.filter((chance) => chance.outcome === 'save').length,
      bigChances: mine.filter((chance) => chance.expected >= 0.2).length,
      expectedGoals: round1(mine.reduce((sum, chance) => sum + chance.expected, 0)),
      corners: half(whole.corners, told('corner')), fouls: half(whole.fouls, told('yellow')), offsides: half(whole.offsides, told('offside')),
      yellowCards: told('yellow'), redCards: told('red'), passes: half(whole.passes), tackles: half(whole.tackles),
    } satisfies Auction2MatchStats];
  })) as { home: Auction2MatchStats; away: Auction2MatchStats };
  return { home: played.halfTime[0], away: played.halfTime[1], stats };
}

/**
 * A match whose second half was played again after the break. What has been shown stands word for word; from `again` (the
 * whole match told anew, its first half the same chances) come the second half, the result and the marks.
 */
export function joinHalves(shown: Auction2Fixture, again: Auction2Fixture): Auction2Fixture {
  const first = (shown.events ?? []).filter(inFirstHalf);
  const told = (seatId: string, type: Auction2MatchEvent['type'], playerId?: string | null) => first.some((event) => (
    event.seatId === seatId && event.type === type && (playerId === undefined || event.playerId === playerId)
  ));
  const events = [...first, ...(again.events ?? []).filter((event) => (
    !inFirstHalf(event)
    // Nobody is booked twice without going off, and no side has two goals ruled out.
    && !(event.type === 'yellow' && told(event.seatId, 'yellow', event.playerId))
    && !(event.type === 'disallowed' && told(event.seatId, 'disallowed'))
  ))];
  // A second yellow after the break needs a first one: told anew it may have fallen in the half that is already over.
  for (const red of events.filter((event) => event.type === 'red' && event.second && !inFirstHalf(event))) {
    if (events.some((event) => event.type === 'yellow' && event.seatId === red.seatId && event.playerId === red.playerId)) continue;
    events.push({ minute: Math.max(46, red.minute - 4), seatId: red.seatId, type: 'yellow', playerId: red.playerId, playerName: red.playerName });
  }
  events.sort(byMinute);
  const goals = [...shown.goals.filter(inFirstHalf), ...again.goals.filter((goal) => !inFirstHalf(goal))];
  const later = events.filter((event) => !inFirstHalf(event));
  const { atBreak } = shown;
  const stats = atBreak && again.stats ? Object.fromEntries(bySide(shown).map(([name, seatId]) => {
    const before = atBreak.stats[name], whole = again.stats![name];
    const count = (type: Auction2MatchEvent['type']) => later.filter((event) => event.seatId === seatId && event.type === type).length;
    const rest = (total: number, least = 0) => Math.max(least, Math.ceil(total / 2));
    return [name, {
      ...whole,
      corners: before.corners + rest(whole.corners, count('corner')), fouls: before.fouls + rest(whole.fouls, count('yellow')), offsides: before.offsides + rest(whole.offsides, count('offside')),
      yellowCards: before.yellowCards + count('yellow'), redCards: before.redCards + count('red'),
      passes: before.passes + rest(whole.passes), tackles: before.tackles + rest(whole.tackles),
    } satisfies Auction2MatchStats];
  })) as { home: Auction2MatchStats; away: Auction2MatchStats } : again.stats;
  const { seed: _seed, ...rest } = again;
  return {
    ...rest, events, goals, stats,
    ...(shown.odds ? { odds: shown.odds } : {}), ...(shown.inForm ? { inForm: shown.inForm } : {}),
    ...(shown.tactics ? { tactics: shown.tactics } : {}), ...(again.tactics ? { secondHalfTactics: again.tactics } : {}), ...(atBreak ? { atBreak } : {}),
  };
}

/**
 * The shootout kick by kick. Replays the exact draws `shootout()` in the draft
 * rules makes for the same seed, so the winner is always theirs, and stops where a
 * real one does: at the kick after which the other side can no longer catch up.
 */
export function shootoutKicks(input: {
  seed: string; home: AuctionPlayer; away: AuctionPlayer; homeGk: number; awayGk: number;
  score: { home: number; away: number };
}): Auction2ShootoutKick[] {
  const r = rng(`${input.seed}|pens`);
  const names = rng(`${input.seed}|pens|takers`);
  const edge = clamp((input.homeGk - input.awayGk) * 0.012, -0.2, 0.2);
  const chance = [0.75 + edge, 0.75 - edge];
  const takers = [input.home, input.away].map((seat) => {
    const order = squadOf(seat).sort((a, b) => (
      SHOOTER[b.position] * quality(b) - SHOOTER[a.position] * quality(a) || a.footballer.id.localeCompare(b.footballer.id)
    ));
    // The best strikers go first, with the odd surprise in the order.
    for (let index = order.length - 1; index > 0; index--) {
      if (names() < 0.2) [order[index], order[index - 1]] = [order[index - 1], order[index]];
    }
    return order;
  });
  const kicks: Auction2ShootoutKick[] = [];
  const tally = [0, 0];
  const round = (number: number) => {
    [input.home, input.away].forEach((seat, side) => {
      const scored = r() < chance[side];
      if (scored) tally[side]++;
      const taker = takers[side][(number - 1) % Math.max(1, takers[side].length)];
      kicks.push({
        round: number, seatId: seat.seatId, playerId: taker?.footballer.id ?? null, playerName: taker?.footballer.name ?? '', scored,
      });
    });
  };
  for (let number = 1; number <= 5; number++) round(number);
  for (let number = 6; number <= 35 && tally[0] === tally[1]; number++) round(number);
  // The draft rules settle a shootout still level after 35 rounds by the better keeper; so rare it is left as it stands.
  return tally[0] === input.score.home && tally[1] === input.score.away ? untilDecided(kicks) : [];
}

/** The kicks that are really taken: within the first five each, none once a side is ahead by more than the other has left. */
function untilDecided(kicks: Auction2ShootoutKick[]): Auction2ShootoutKick[] {
  const [first] = kicks;
  // Home minus away.
  let lead = 0;
  for (let index = 0; index < Math.min(10, kicks.length); index++) {
    const home = kicks[index].seatId === first.seatId;
    if (kicks[index].scored) lead += home ? 1 : -1;
    // Home shoots first in every round.
    const homeLeft = 5 - kicks[index].round;
    const awayLeft = homeLeft + (home ? 1 : 0);
    if (lead > awayLeft || -lead > homeLeft) return kicks.slice(0, index + 1);
  }
  return kicks;
}

/** The tournament's prizes, from every match played (league and final). */
export function awardsOf(fixtures: readonly Auction2Fixture[]): Auction2Awards {
  const totals = new Map<string, {
    seatId: string; footballerId: string; name: string; positionGroup: PositionGroup;
    games: number; goals: number; assists: number; saves: number; cleanSheets: number; ratingSum: number;
  }>();
  for (const fixture of fixtures) {
    for (const line of fixture.players ?? []) {
      const key = `${line.seatId}|${line.footballerId}`;
      const row = totals.get(key) ?? {
        seatId: line.seatId, footballerId: line.footballerId, name: line.name, positionGroup: line.positionGroup,
        games: 0, goals: 0, assists: 0, saves: 0, cleanSheets: 0, ratingSum: 0,
      };
      row.games++; row.goals += line.goals; row.assists += line.assists; row.saves += line.saves;
      row.cleanSheets += line.cleanSheet ? 1 : 0; row.ratingSum += line.rating;
      totals.set(key, row);
    }
  }
  const rows = [...totals.values()].map((row) => ({
    seatId: row.seatId, footballerId: row.footballerId, name: row.name, positionGroup: row.positionGroup,
    games: row.games, goals: row.goals, assists: row.assists, saves: row.saves, cleanSheets: row.cleanSheets,
    averageRating: round1(row.ratingSum / row.games),
  }));
  const tie = (a: { footballerId: string }, b: { footballerId: string }) => a.footballerId.localeCompare(b.footballerId);
  const most = Math.max(0, ...rows.map((row) => row.games));
  // An award is for a tournament, not one good night: only players who were there for most of it.
  const regulars = rows.filter((row) => row.games >= Math.max(1, most - 1));
  const mvp = [...regulars].sort((a, b) => (
    (b.averageRating + b.goals * 0.12 + b.assists * 0.08) - (a.averageRating + a.goals * 0.12 + a.assists * 0.08) || tie(a, b)
  ))[0] ?? null;
  const topScorer = [...rows].filter((row) => row.goals > 0)
    .sort((a, b) => b.goals - a.goals || b.assists - a.assists || a.games - b.games || tie(a, b))[0] ?? null;
  const topAssister = [...rows].filter((row) => row.assists > 0)
    .sort((a, b) => b.assists - a.assists || b.goals - a.goals || a.games - b.games || tie(a, b))[0] ?? null;
  const goldenGlove = [...regulars].filter((row) => row.positionGroup === 'GK')
    .sort((a, b) => b.cleanSheets - a.cleanSheets || b.saves - a.saves || b.averageRating - a.averageRating || tie(a, b))[0] ?? null;
  return { mvp, topScorer, topAssister, goldenGlove, players: rows.sort((a, b) => b.averageRating - a.averageRating || tie(a, b)) };
}
