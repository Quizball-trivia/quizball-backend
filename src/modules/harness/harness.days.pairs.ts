import { createHash, randomInt } from 'node:crypto';
import { officialPairs } from '../room/games/shared-player/official.js';
import type { sql } from '../../db/index.js';
import { PACK_PAIRS, sharedPlayerPackSchema, type SharedPlayerItem, type SharedPlayerPack } from '../room/games/shared-player/shared-player.engine.js';
import { ofCountryDays } from '../daily/daily.countries.table.js';
import { sharedPlayerCalendar } from '../shared-player-daily/shared-player-daily.days.js';
import { clubPairKey, contentHash, WORDGAMES_CONTENT_LOCK } from '../wordgame-daily/wordgame-daily.seed.js';
import { careers, clubPages, mentions, rulesOut, withoutNamesakes, type Spell } from './harness.days.careers.js';
import { clubNames, countryOf } from './harness.days.places.js';
import { listOf, playersList } from './harness.lists.js';
import { NO_PLACE, type Leans, type Place, type Unfit } from './harness.wishes.days.js';
import { answerSet, clues, daysApart, foldText, footballers, mergeClubs, pacer, ruledOutLinks, seeded, standing, text12, together, type Clue, type DayMaker, type Held, type JudgedItem, type Kept, type Text12 } from './harness.days.facts.js';

// Played for Both days, made by HQ. A day is ten pairs of clubs, from easy to hard, and every footballer who counts
// for each. Who played where comes from the checked answer set and from the reviewed lists of the pairs already stored;
// how famous the shared footballers are decides which pairs are good, and what players really solved how hard they are.
//
//   - only clubs the game already has a reviewed list for: at a club new to the game the answer set misses many
//     footballers, and a right answer would be refused;
//   - a pair needs four footballers people know, the best known of them well known. Here a footballer counts only when
//     his own career page has games for him at both clubs too: the answer set alone can hold a wrong one, and a reviewed
//     list someone who was at a club without playing for it;
//   - a pair is left out when a footballer people know is in the answer set at a club his page does not have: he would
//     be typed, and we cannot tell what is right;
//   - a pair that is (or ever was) a room pair is never a daily: a room reveal would hand out its answers;
//   - the first pairs of a day come from the easiest there are: who solves none of them leaves;
//   - a daily pair rests PAIR_REST_DAYS before it may come back (an easy one EASY_REST_DAYS), and new pairs go first;
//   - in one day no club and none of the best answers comes twice; a club rests a day, a best answer a few.

type Db = typeof sql;

export const PAIR_REST_DAYS = 120;
/** Easy pairs are few, and every day needs EASY_START of them. */
export const EASY_REST_DAYS = 60;
export const EASY_START = 3;
/** From this chance up a pair is easy; below the other one nearly nobody solves it, so it is never asked. */
export const EASY_CHANCE = 0.22;
const LEAST_CHANCE = 0.07;

/**
 * How likely a player who opens the day solves a pair, had it come first. Fitted on 218 pairs and 25,000 answers (10 November to
 * 25 December 2026); on days it had not seen it follows the real share of right answers with a correlation of 0.59, the
 * best fit on the fame of the shared footballers alone with 0.47. What counts is the lesser known of the two clubs, the three best known footballers
 * they share, and the league.
 */
const CHANCE = { base: -4.64, club: 1.7, shared: 2.7, league: { 'gb-eng': 0.7, es: 0.8, it: 0.6, pt: 0.6, tr: 0.55, nl: 0.55, de: 0.4, fr: 0.3 } as Record<string, number> } as const;
/** How much more often a pair is solved in a later place only because the weaker players have left by then (log odds). */
const LATER = [0, 0.4, 0.4, 0.55, 0.8, 0.9, 1.1, 1, 1, 1] as const;
/** What players did with a pair counts as much as the estimate once this many have seen it. */
const SEEN_ENOUGH = 40;

/** Footballers below this fame are accepted when typed but never make a pair good. */
const KNOWN_FAME = 12;
/** From this fame up a footballer on whom our two sources disagree spoils a pair. */
const DISPUTED_FAME = 18;
/** The fame the best known, the second and the third footballer of a pair need, all three together, and how many known ones. */
const NEEDS = { first: 25, second: 18, third: 12, together: 65, known: 4 } as const;
const CLUB_REST_DAYS = 2;
const STAR_REST_DAYS = 5;
const EXAMPLES = 6;
/** How much more a pair with a club of the country asked for counts: more than its place among easy and hard. */
const HOME_PULL = 120;

/** `players`: the well-known footballers of the club, by their id in the footballer release. `disputed`: those his own page does not have there. */
export interface PairClub { key: string; label: Text12; crest: string; refs: string[]; names: string[]; players: Set<string>; disputed: Set<string> }
export interface StoredClub { key: string; label: unknown; crest: string }
/** `ease`: the chance that somebody who opens the day solves it, 0 to 1. */
export interface PairOption { a: PairClub; b: PairClub; key: string; best: string[]; ease: number }
/** How a stored pair did on its day: its place, who saw it to its end and who solved it. */
export interface PlayedPair { a: string; b: string; place: number; seen: number; solved: number }
/** `home`: it stood only in a country's day (daily_country_days). Its answers are out like any other's, but it is no neighbour of the world's days. */
export interface ShownPair { day: string; a: string; b: string; stars: string[]; home?: boolean }

const refName = (ref: string): string => ref.replace(/^club[:-](wl-)?/, '');
/** Clubs the days already name differently from the answer set. */
const OTHER_NAMES: Record<string, string> = { hoffenheim: '1899-hoffenheim', augsburg: 'fc-augsburg', bochum: 'vfl-bochum', reims: 'stade-de-reims', heidenheim: '1-fc-heidenheim' };

/**
 * Pure: the clubs of the game, each with its clues in the answer set and its known footballers there. The answer set
 * can hold a club twice under two names; those are one club here.
 */
export function pairClubs(lists: readonly Clue[], stored: readonly StoredClub[]): PairClub[] {
  const known = new Map<string, StoredClub>();
  for (const club of stored) {
    const label = text12(club.label);
    if (!label) continue;
    for (const name of [club.key, label.en, club.crest.replace(/^club:/, ''), OTHER_NAMES[club.key] ?? '']) if (foldText(name)) known.set(foldText(name), club);
  }
  const out = new Map<string, PairClub>();
  for (const same of mergeClubs(lists)) {
    const club = same.map((c) => known.get(foldText(refName(c.ref))) ?? known.get(foldText(c.label?.en ?? '-'))).find((c) => c !== undefined);
    if (!club) continue;
    const at = out.get(club.key) ?? { key: club.key, label: text12(club.label)!, crest: club.crest, refs: [], names: [], players: new Set<string>(), disputed: new Set<string>() };
    for (const c of same) { at.refs.push(c.ref); for (const p of c.players) at.players.add(p); }
    at.names = clubNames([at.label.en, ...at.refs.map((r) => refName(r).replaceAll('-', ' ')), ...same.flatMap((c) => (c.label ? [c.label.en] : [])), ...at.names]);
    out.set(club.key, at);
  }
  return [...out.values()].sort((x, y) => (x.key < y.key ? -1 : 1));
}

/** Pure: the clubs with only the footballers whose own page has games for them there. `pages`: their stays, by the same ids. */
export function onTheirPages(clubs: readonly PairClub[], pages: ReadonlyMap<string, readonly Spell[]>, fame: ReadonlyMap<string, number>): PairClub[] {
  return clubs.map((club) => {
    const players = new Set<string>();
    const disputed = new Set<string>();
    for (const p of club.players) {
      const spells = pages.get(p);
      if (!spells) continue;
      if (mentions({ spells: [...spells] }, club.names, true)) players.add(p);
      else if ((fame.get(p) ?? 0) >= DISPUTED_FAME && !mentions({ spells: [...spells] }, club.names)) disputed.add(p);
    }
    return { ...club, players, disputed };
  });
}

const chanceOf = (odds: number): number => 1 / (1 + Math.exp(-odds));
const leagueOf = (c: PairClub): number => CHANCE.league[c.refs.map(countryOf).find((x) => x !== null) ?? ''] ?? 0;

/** Pure: what players did with each pair, as if it had always come first: how many saw it, and the share that solved it. */
export function measured(played: readonly PlayedPair[]): Map<string, { seen: number; chance: number }> {
  const out = new Map<string, { seen: number; chance: number }>();
  for (const p of played) {
    if (p.seen === 0) continue;
    const share = (p.solved + 0.5) / (p.seen + 1);
    const chance = chanceOf(Math.log(share / (1 - share)) - (LATER[p.place] ?? 1));
    const key = clubPairKey(p.a, p.b);
    const at = out.get(key) ?? { seen: 0, chance: 0 };
    out.set(key, { seen: at.seen + p.seen, chance: (at.chance * at.seen + chance * p.seen) / (at.seen + p.seen) });
  }
  return out;
}

type Measured = ReturnType<typeof measured>;
/** Pure: the footballers two clubs share, best known first. */
const sharedOf = (a: PairClub, b: PairClub, fame: ReadonlyMap<string, number>): string[] =>
  [...a.players].filter((p) => b.players.has(p)).sort((x, y) => (fame.get(y) ?? 0) - (fame.get(x) ?? 0) || (x < y ? -1 : 1));
/** Pure: the chance that a pair is solved. `lesser`: how known the lesser known club is; `best`: the footballers they share. */
function easeOf(a: PairClub, b: PairClub, lesser: number, best: readonly string[], fame: ReadonlyMap<string, number>, played: Measured): number {
  const three = best.slice(0, 3).reduce((s, p) => s + (fame.get(p) ?? 0), 0);
  const guess = chanceOf(CHANCE.base + (CHANCE.club * lesser) / 100 + (CHANCE.shared * three) / 300 + leagueOf(a) + leagueOf(b));
  const real = played.get(clubPairKey(a.key, b.key));
  return real ? (real.chance * real.seen + guess * SEEN_ENOUGH) / (real.seen + SEEN_ENOUGH) : guess;
}

/** Pure: every pair good enough for a day, easiest first. `fame`: of the footballers in the clubs' lists. `played`: what players did with the pairs of past days. */
export function pairOptions(clubs: readonly PairClub[], fame: ReadonlyMap<string, number>, played: Measured = new Map()): PairOption[] {
  const known = clubs.map((c) => standing(c.players, fame));
  const out: PairOption[] = [];
  for (const [at, both] of together(clubs.map((c) => c.players))) {
    if (both < NEEDS.known) continue;
    const [i, j] = at.split('|').map(Number) as [number, number];
    const [a, b] = [clubs[i]!, clubs[j]!];
    if ([...a.disputed].some((p) => b.players.has(p) || b.disputed.has(p)) || [...b.disputed].some((p) => a.players.has(p))) continue;
    const best = sharedOf(a, b, fame);
    const [f1, f2, f3] = best.slice(0, 3).map((p) => fame.get(p) ?? 0) as [number, number, number];
    if (f1 < NEEDS.first || f2 < NEEDS.second || f3 < NEEDS.third || f1 + f2 + f3 < NEEDS.together) continue;
    out.push({ a, b, key: clubPairKey(a.key, b.key), best, ease: easeOf(a, b, Math.min(known[i]!, known[j]!), best, fame, played) });
  }
  return out.sort((x, y) => y.ease - x.ease || (x.key < y.key ? -1 : 1));
}

/** Pure: how long a pair rests before it may come back. */
export const restOf = (o: Pick<PairOption, 'ease'> | undefined): number => (o && o.ease >= EASY_CHANCE ? EASY_REST_DAYS : PAIR_REST_DAYS);
/** Which part of the pairs, from the easiest (0) to the hardest (PACK_PAIRS - 1), each place of a day is filled from. */
const PARTS = Array.from({ length: PACK_PAIRS }, (_, i) => (i < EASY_START ? 0 : 1 + ((i - EASY_START) * (PACK_PAIRS - 2)) / (PACK_PAIRS - 1 - EASY_START)));

/** Pure: whether a club is one of that country's. */
export const isFrom = (c: Pick<PairClub, 'refs'>, place: Place | undefined): boolean => c.refs.some((r) => place?.clubs.includes(countryOf(r) ?? '') ?? false);

/**
 * Pure: the ten pairs of one day, easiest first, or null when the pairs left do not make a day. `shown`: the pairs of
 * the stored days (and of the days made in this round); `rooms`: the pairs friend and online rooms use; `kept`: pairs the
 * day has already; `lean`: the country the team asked the day to be about.
 */
export function pickPairs(day: string, options: readonly PairOption[], shown: readonly ShownPair[], rooms: ReadonlySet<string>, seed: number, kept: readonly PairOption[] = [], lean?: Place): PairOption[] | null {
  const random = seeded(seed);
  const lastShown = new Map<string, number>();
  const clubSeen = new Map<string, number>();
  const clubUses = new Map<string, number>();
  const starSeen = new Map<string, number>();
  const nearest = (seen: Map<string, number>, key: string, gap: number) => seen.set(key, Math.min(seen.get(key) ?? Infinity, gap));
  for (const s of shown) {
    // Days on both sides count: a day added into a gap keeps its distance from the day after it too.
    const gap = Math.abs(daysApart(s.day, day));
    nearest(lastShown, clubPairKey(s.a, s.b), gap);
    if (s.home) continue;
    for (const club of [s.a, s.b]) {
      nearest(clubSeen, club, gap);
      if (gap <= 30) clubUses.set(club, (clubUses.get(club) ?? 0) + 1);
    }
    for (const star of s.stars.slice(0, 2)) nearest(starSeen, star, gap);
  }
  const home = (c: PairClub) => isFrom(c, lean);
  const free = options.filter((o) => o.ease >= LEAST_CHANCE && !rooms.has(o.key) && (lastShown.get(o.key) ?? Infinity) >= restOf(o));
  if (free.length < PACK_PAIRS - kept.length) return null;
  const band = new Map(free.map((o, i) => [o.key, (i * PACK_PAIRS) / free.length - 0.5]));
  const picked: PairOption[] = [];
  const clubs = new Set<string>();
  const stars = new Set<string>();
  const take = (o: PairOption) => {
    picked.push(o);
    clubs.add(o.a.key).add(o.b.key);
    for (const p of o.best.slice(0, 3)) stars.add(p);
  };
  // Each kept pair holds the place its difficulty has among the others.
  const slots = [...PARTS];
  for (const o of kept) {
    const at = (free.filter((f) => f.ease > o.ease).length * PACK_PAIRS) / Math.max(1, free.length) - 0.5;
    slots.splice(slots.reduce((best, s, i) => (Math.abs(s - at) < Math.abs(slots[best]! - at) ? i : best), 0), 1);
    take(o);
  }
  for (const slot of slots) {
    let best: PairOption | null = null;
    let bestScore = -Infinity;
    for (const o of free) {
      if (clubs.has(o.a.key) || clubs.has(o.b.key) || o.best.slice(0, 3).some((p) => stars.has(p))) continue;
      let score = -25 * Math.abs(band.get(o.key)! - slot) + 24 * random();
      // A pair seen before waits for the new ones, unless they are far from the difficulty wanted.
      if (lastShown.has(o.key)) score -= 30;
      // One club from there is what a fan looks for; two are welcome.
      if (lean) score += home(o.a) || home(o.b) ? HOME_PULL : 0;
      for (const c of [o.a.key, o.b.key]) score -= 4 * (clubUses.get(c) ?? 0) + ((clubSeen.get(c) ?? Infinity) < CLUB_REST_DAYS ? 30 : 0);
      for (const p of o.best.slice(0, 2)) if ((starSeen.get(p) ?? Infinity) < STAR_REST_DAYS) score -= 25;
      if (score > bestScore) { bestScore = score; best = o; }
    }
    if (!best) return null;
    take(best);
  }
  return picked.sort((x, y) => y.ease - x.ease);
}

/** Pure: one pair as the game stores it. `counts`: every footballer who counts for it, with his fame. */
export function pairItem(day: string, release: string, o: PairOption, counts: ReadonlyMap<string, number>): SharedPlayerItem {
  const rest = [...counts.keys()].filter((p) => !o.best.includes(p)).sort((x, y) => counts.get(y)! - counts.get(x)! || (x < y ? -1 : 1));
  const side = (c: PairClub) => ({ key: c.key, label: c.label, crest: c.crest });
  // Which club stands left hangs on the day and the pair alone: a pair that stays when its day is made again reads the same.
  const hash = createHash('sha256').update(`${day}|${o.key}`).digest();
  const [a, b] = hash[31]! % 2 === 0 ? [o.a, o.b] : [o.b, o.a];
  return { id: `sp-${hash.toString('hex').slice(0, 22)}`, release, a: side(a), b: side(b), accepted: [...o.best, ...rest].slice(0, 2_000), examples: Math.min(EXAMPLES, o.best.length) };
}

/**
 * Pure: a picked day as the game stores it. `counts`: per pair, every footballer who counts for it, by his id in the
 * release, with his fame. The well-known ones come first: they are the examples shown once the day is over.
 */
export function pairsDay(day: string, release: string, picked: readonly PairOption[], counts: ReadonlyMap<string, ReadonlyMap<string, number>>): { day: string; number: number; contentVersion: number; content: SharedPlayerPack } {
  const content = sharedPlayerPackSchema.parse({
    release,
    pairs: picked.map((o) => pairItem(day, release, o, counts.get(o.key) ?? new Map())),
  });
  return { day, number: sharedPlayerCalendar.dayNumber(day), contentVersion: contentHash(content), content };
}

/** What players did with the pairs of past days, as far back as the runs are a fair measure. */
const playedPairs = (tx: Db, today: string): Promise<PlayedPair[]> => tx<PlayedPair[]>`
  WITH runs AS (
    SELECT r.day, (v.at - 1)::int AS place, count(*)::int AS seen, (count(*) FILTER (WHERE v.res->>'pid' IS NOT NULL))::int AS solved
      FROM shared_player_runs r JOIN shared_player_days d ON d.day = r.day AND d.content_version = r.content_version
     CROSS JOIN LATERAL jsonb_array_elements(r.state->'res') WITH ORDINALITY AS v(res, at)
     WHERE r.ranked AND r.day BETWEEN ${today}::date - ${2 * PAIR_REST_DAYS}::int AND ${today}::date - 1 GROUP BY 1, 2)
  SELECT p.pair->'a'->>'key' AS a, p.pair->'b'->>'key' AS b, runs.place, runs.seen, runs.solved
    FROM runs JOIN shared_player_days d USING (day) CROSS JOIN LATERAL jsonb_array_elements(d.pairs->'pairs') WITH ORDINALITY AS p(pair, at) WHERE p.at = runs.place + 1`;

/**
 * The days among these with a pair that was given away since it was picked, asked right before they are stored: a country had it less than two months
 * away, and its answers are public once that day is over; or somebody in it does not count any more (official.ts). `rooms`: the pairs of a country, which keep away from the rooms and the world's days as well.
 */
export async function pairsGiven(tx: Db, rows: ReadonlyArray<{ day: string; content: object }>, pairsOf: (content: object) => SharedPlayerItem[] = pairsOfPack, rooms = false): Promise<Set<string>> {
  if (rows.length === 0) return new Set();
  const rule = await officialPairs(tx);
  const now = await used(tx);
  return new Set(rows.filter((r) => pairsOf(r.content).some((p) => {
    const key = clubPairKey(p.a.key, p.b.key);
    return rule?.wrong(p) || (rooms && now.rooms.has(key)) || now.shown.some((s) => (rooms || s.home) && s.day !== r.day && clubPairKey(s.a, s.b) === key && Math.abs(daysApart(s.day, r.day)) < EASY_REST_DAYS);
  })).map((r) => r.day));
}

/** Every pair the rooms and the stored days use, without their long answer lists. */
async function used(tx: Db): Promise<{ shown: ShownPair[]; rooms: Set<string>; clubs: StoredClub[]; release: string | null }> {
  const worlds = await tx<ShownPair[]>`
    SELECT d.day::text AS day, p->'a'->>'key' AS a, p->'b'->>'key' AS b, ARRAY[p->'accepted'->>0, p->'accepted'->>1] AS stars, false AS home
      FROM shared_player_days d CROSS JOIN LATERAL jsonb_array_elements(d.pairs->'pairs') AS p`;
  const countries = await ofCountryDays(tx, () => tx<ShownPair[]>`
    SELECT d.day::text AS day, p->'pair'->'a'->>'key' AS a, p->'pair'->'b'->>'key' AS b, ARRAY[p->'pair'->'accepted'->>0, p->'pair'->'accepted'->>1] AS stars, true AS home
      FROM daily_country_days d CROSS JOIN LATERAL (
        SELECT p FROM jsonb_array_elements(d.content->'pairs') AS p
        -- The world's day they stood in, once that was changed: a run begun before still asks those.
        UNION ALL SELECT jsonb_build_object('pair', q) FROM jsonb_array_elements(d.content->'beside'->'pairs') AS q) AS e(p) WHERE d.game = 'shared-player'`);
  const shown = [...worlds, ...countries];
  const rooms = await tx<Array<{ a: string; b: string }>>`SELECT payload->'a'->>'key' AS a, payload->'b'->>'key' AS b FROM room_pool WHERE game = 'shared_player'`;
  const clubs = await tx<StoredClub[]>`
    SELECT DISTINCT ON (key) key, label, crest FROM (
      SELECT c->>'key' AS key, c->'label' AS label, c->>'crest' AS crest FROM (
        SELECT unnest(ARRAY[p->'a', p->'b']) AS c FROM shared_player_days d CROSS JOIN LATERAL jsonb_array_elements(d.pairs->'pairs') AS p
        UNION ALL SELECT unnest(ARRAY[p->'a', p->'b']) FROM harness.replaced_days d CROSS JOIN LATERAL jsonb_array_elements(d.content->'pairs') AS p WHERE d.game = 'shared-player'
        UNION ALL SELECT unnest(ARRAY[payload->'a', payload->'b']) FROM room_pool WHERE game = 'shared_player') pairs
    ) all_clubs ORDER BY key, (SELECT count(*) FROM jsonb_object_keys(label)) DESC`;
  return { shown, rooms: new Set(rooms.map((r) => clubPairKey(r.a, r.b))), clubs, release: await listOf(tx, 'shared-player') };
}

/** The footballers the reviewed lists of the stored pairs accept, club by club. Whatever release a pair was made with: a man keeps his id. */
async function reviewed(tx: Db, clubs: readonly string[]): Promise<Map<string, string[]>> {
  const rows = await tx<Array<{ key: string; players: string[] }>>`
    WITH pairs AS (
      SELECT p FROM shared_player_days d CROSS JOIN LATERAL jsonb_array_elements(d.pairs->'pairs') AS p
      UNION ALL SELECT p FROM harness.replaced_days d CROSS JOIN LATERAL jsonb_array_elements(d.content->'pairs') AS p WHERE d.game = 'shared-player'
      UNION ALL SELECT payload FROM room_pool WHERE game = 'shared_player'
    ), sides AS (
      SELECT p->'a'->>'key' AS key, p->'accepted' AS accepted FROM pairs UNION ALL SELECT p->'b'->>'key', p->'accepted' FROM pairs
    )
    SELECT s.key, array_agg(DISTINCT x) AS players FROM sides s CROSS JOIN LATERAL jsonb_array_elements_text(s.accepted) AS x
     WHERE s.key = ANY(${tx.array([...clubs])}::text[]) GROUP BY s.key`;
  return new Map(rows.map((r) => [r.key, r.players]));
}

/**
 * Pure: how badly two stored days would sit if they changed places: a pair that comes back too soon above all, also after a country had
 * it. Only the world's pairs move: a country's stay on their day, and are made to go with the new one (harness.days.pairs.countries.ts).
 */
export function swapClash(shown: readonly ShownPair[]): Unfit {
  return (from, to) => {
    const after = shown.map((s) => (s.home ? s : s.day === from ? { ...s, day: to } : s.day === to ? { ...s, day: from } : s));
    let bad = 0;
    for (const s of after) {
      if (s.home || (s.day !== from && s.day !== to)) continue;
      for (const near of after) {
        const gap = Math.abs(daysApart(near.day, s.day));
        if (gap === 0) continue;
        if (gap < EASY_REST_DAYS && clubPairKey(near.a, near.b) === clubPairKey(s.a, s.b)) bad += NO_PLACE;
        if (gap < CLUB_REST_DAYS) bad += 6 * [s.a, s.b].filter((c) => c === near.a || c === near.b).length;
        if (gap < STAR_REST_DAYS) bad += 5 * s.stars.filter((p) => near.stars.includes(p)).length;
      }
    }
    return bad;
  };
}

export interface PairsRow { day: string; number: number; contentVersion: number; content: SharedPlayerPack; plain?: true }

/** The rows for the missing days, nearest first; fewer when the good pairs run out. */
/** Every pair a day could ask today, with all that was read to know it. */
export async function pairsNow(tx: Db, today: string) {
  const { shown, rooms, clubs: stored, release: before } = await used(tx);
  const release = await playersList(tx, before);
  if (!release) throw new Error('No footballer release with all its names is here for Played for Both');
  const version = await answerSet(tx);
  const people = await footballers(tx, version, release, KNOWN_FAME);
  const pidOf = new Map(people.map((p) => [p.id, p.pid]));
  const idOf = new Map(people.map((p) => [p.pid, p.id]));
  const fame = new Map(people.map((p) => [p.pid, p.fame]));
  const listed = pairClubs((await clues(tx, version, ['club'], people)).map((c) => ({ ...c, players: new Set([...c.players].map((id) => pidOf.get(id)!)) })), stored);
  const rule = await officialPairs(tx);
  if (rule) for (const c of listed) for (const pid of c.players) if (rule.refuses(c.key, pid)) c.players.delete(pid);
  const clubsOf = new Map<string, number>();
  for (const c of listed) for (const p of c.players) clubsOf.set(p, (clubsOf.get(p) ?? 0) + 1);
  const pages = await clubPages(tx, [...clubsOf].flatMap(([pid, n]) => (n >= 2 ? [idOf.get(pid)!] : [])));
  const clubs = onTheirPages(listed, new Map([...pages].map(([id, spells]) => [pidOf.get(id)!, spells])), fame);
  const played = measured(await playedPairs(tx, today));
  const byKey = new Map(clubs.map((c) => [c.key, c]));
  /** The chance of any two clubs, also of a pair the maker would not ask. */
  const chance = (x: string, y: string): number | undefined => {
    const [a, b] = [byKey.get(x), byKey.get(y)];
    return a && b && easeOf(a, b, Math.min(standing(a.players, fame), standing(b.players, fame)), sharedOf(a, b, fame), fame, played);
  };
  return { shown, rooms, release, version, pidOf, idOf, options: pairOptions(clubs, fame, played), chance, club: (key: string): PairClub | undefined => byKey.get(key) };
}

/** For each pair every footballer who counts for it, by his id in the release, with his fame. */
export async function whoCounts(tx: Db, picked: readonly PairOption[], { release, version, pidOf, idOf }: { release: string; version: string; pidOf: ReadonlyMap<string, string>; idOf: ReadonlyMap<string, string> }): Promise<Map<string, Map<string, number>>> {
  // Everyone who counts at each club: whom the answer set lists there, and whom the reviewed lists accept there unless
  // his career rules the club out.
  const inPlay = [...new Map(picked.flatMap((o) => [o.a, o.b]).map((c) => [c.key, c])).values()];
  const keyOf = new Map(inPlay.flatMap((c) => c.refs.map((ref) => [ref, c.key] as const)));
  const at = new Map(inPlay.map((c) => [c.key, new Set(c.players)]));
  // A typed name is read as a record of the release, and that is most often `wd:` and his Wikidata id.
  for (const r of await tx<Array<{ ref: string; players: string[] }>>`
    WITH there AS MATERIALIZED (
      SELECT d.entity_ref AS ref, cp.football_player_id AS id
        FROM football_grid_criterion_definitions d JOIN football_grid_criterion_players cp ON cp.definition_id = d.id AND cp.judge_version_id = ${version}
       WHERE d.family = 'club' AND d.entity_ref = ANY(${tx.array([...keyOf.keys()])}::text[]))
    SELECT there.ref, array_agg(coalesce(w.pid, there.id::text)) AS players
      FROM there LEFT JOIN football_players p ON p.id = there.id AND p.wikidata_id IS NOT NULL
      LEFT JOIN wordgame_players w ON w.release_id = ${release} AND w.pid = 'wd:' || p.wikidata_id GROUP BY 1`) {
    for (const id of r.players) at.get(keyOf.get(r.ref)!)!.add(pidOf.get(id) ?? id);
  }
  const lists = await reviewed(tx, [...at.keys()]);
  const more = inPlay.flatMap((club) => (lists.get(club.key) ?? []).filter((pid) => !at.get(club.key)!.has(pid)).map((pid) => ({ club, pid })));
  // His career hangs on his record among the footballers, and `idOf` has only the well-known: the others are looked up.
  const isRecord = (id: string) => /^[0-9a-f]{8}-[0-9a-f-]{27}$/.test(id);
  const men = [...new Set(more.map((x) => x.pid))];
  const records = new Map((await tx<Array<{ id: string; wd: string | null; same: string | null }>>`
    SELECT p.id::text AS id, p.wikidata_id AS wd, i.canonical_player_id::text AS same
      FROM football_players p LEFT JOIN football_grid_judge_player_identities i ON i.judge_version_id = ${version} AND i.stub_player_id = p.id
     WHERE p.wikidata_id = ANY(${tx.array(men.filter((pid) => pid.startsWith('wd:')).map((pid) => pid.slice(3)))}::text[]) OR p.id = ANY(${tx.array(men.filter(isRecord))}::uuid[])`)
    .flatMap((r) => { const ids = r.same ? [r.id, r.same] : [r.id]; return [[r.id, ids] as const, [`wd:${r.wd}`, ids] as const]; }));
  const also = more.map((x) => ({ ...x, ids: [...new Set([idOf.get(x.pid) ?? x.pid, ...(records.get(x.pid) ?? [])])] }));
  const never = await ruledOutLinks(tx, also.flatMap(({ club, ids }) => ids.flatMap((id) => club.refs.map((ref) => ({ id, ref })))));
  const careersOf = await clubPages(tx, [...new Set(also.flatMap((x) => x.ids))].filter(isRecord));
  for (const { club, pid, ids } of also) {
    const pages = ids.flatMap((id) => careersOf.get(id) ?? []);
    const read = ids.some((id) => careersOf.has(id));
    if (!ids.some((id) => club.refs.some((ref) => never.has(`${id}|${ref}`))) && (!read || mentions({ spells: pages }, club.names))) at.get(club.key)!.add(pid);
  }

  const rule = await officialPairs(tx);
  if (rule) for (const [club, ids] of at) for (const pid of ids) if (rule.refuses(club, pid)) ids.delete(pid);
  const both = new Map(picked.map((o) => [o.key, [...at.get(o.a.key)!].filter((p) => at.get(o.b.key)!.has(p))]));
  const typed = new Map((await tx<Array<{ pid: string; fame: number }>>`
    SELECT pid, fame FROM wordgame_players WHERE release_id = ${release} AND pid = ANY(${tx.array([...new Set([...both.values()].flat())])}::text[])`).map((r) => [r.pid, r.fame]));
  return new Map([...both].map(([key, pids]) => [key, new Map(pids.filter((p) => typed.has(p)).map((p) => [p, typed.get(p)!]))]));
}

export async function sharedPlayerRows(tx: Db, days: readonly string[], today: string, seedOf: () => number = () => randomInt(0, 0x1_0000_0000), avoid: ReadonlySet<string> = new Set(), kept: Kept = new Map(), leans: Leans = new Map()): Promise<PairsRow[]> {
  const { shown: everShown, rooms, release, version, pidOf, idOf, options: all } = await pairsNow(tx, today);
  // What a day holds now does not stand in its own way when it is made again.
  const shown = everShown.filter((s) => !days.includes(s.day));
  const options = all.filter((o) => !avoid.has(o.key));
  const turn = pacer();
  await turn();
  const chosen: Array<{ day: string; picked: PairOption[] }> = [];
  const before = [...shown];
  const show = (day: string, o: PairOption) => shown.push({ day, a: o.a.key, b: o.b.key, stars: o.best.slice(0, 2) });
  // Known before any day is made: another day must not take them.
  const asked = (o: PairOption, day: string) => rooms.has(o.key) || before.some((s) => clubPairKey(s.a, s.b) === o.key && Math.abs(daysApart(s.day, day)) < restOf(o));
  const stay = new Map(days.map((day) => [day, options.filter((o) => kept.get(day)?.keys.has(o.key) && o.ease >= LEAST_CHANCE && !asked(o, day))]));
  for (const [day, pairs] of stay) for (const o of pairs) show(day, o);
  for (const day of days) {
    const picked = pickPairs(day, options, shown, rooms, seedOf(), stay.get(day), leans.get(day));
    await turn();
    if (!picked) continue;
    chosen.push({ day, picked });
    for (const o of picked) if (!stay.get(day)!.includes(o)) show(day, o);
  }
  if (chosen.length === 0) return [];

  const counts = await whoCounts(tx, chosen.flatMap((c) => c.picked), { release, version, pidOf, idOf });
  const about = (c: { day: string; picked: PairOption[] }) => !leans.has(c.day) || c.picked.some((o) => isFrom(o.a, leans.get(c.day)) || isFrom(o.b, leans.get(c.day)));
  return chosen.map((c) => ({ ...pairsDay(c.day, release, c.picked, counts), ...(!about(c) && { plain: true as const }) }));
}

/** The names players see at the end. The rest of the list only judges what is typed, and the judge should not doubt a pair for it. */
const shownNames = (x: { accepted: string[]; examples: number }) => x.accepted.slice(0, x.examples);
const pairsOfPack = (content: object): SharedPlayerItem[] => sharedPlayerPackSchema.parse(content).pairs;
/** What the Day Judge reads of each day's pairs. */
export async function pairItems(tx: Db, rows: ReadonlyArray<{ content: object }>, pairsOf: (content: object) => SharedPlayerItem[] = pairsOfPack): Promise<JudgedItem[][]> {
  const packs = rows.map((r) => ({ pairs: pairsOf(r.content) }));
  const names = new Map((await tx<Array<{ pid: string; name: string }>>`
    SELECT DISTINCT ON (pid) pid, name FROM wordgame_players WHERE pid = ANY(${tx.array([...new Set(packs.flatMap((p) => p.pairs.flatMap((x) => shownNames(x))))])}::text[]) ORDER BY pid, release_id DESC`).map((r) => [r.pid, r.name]));
  return packs.map((p) => p.pairs.map((x) => ({
    key: clubPairKey(x.a.key, x.b.key),
    text: `${x.a.label.en} + ${x.b.label.en} | ${x.accepted.length} count; best known: ${shownNames(x).flatMap((id) => names.get(id) ?? []).join(', ')}`,
  })));
}

/** Names shown at the end of a pair, of footballers whose career rules one of its clubs out and whose page does not have it. */
async function careersWrongNow(tx: Db, rows: ReadonlyArray<{ day: string; content: object }>, pairsOf: (content: object) => SharedPlayerItem[] = pairsOfPack): Promise<Held> {
  const packs = rows.map((r) => ({ day: r.day, pairs: pairsOf(r.content) }));
  const { clubs: stored, release: before } = await used(tx);
  const release = await playersList(tx, before);
  if (!release) throw new Error('No footballer release with all its names is here for Played for Both');
  const version = await answerSet(tx);
  const people = await footballers(tx, version, release, KNOWN_FAME);
  const manOf = new Map(people.map((p) => [p.pid, p]));
  const lists = await clues(tx, version, ['club'], people);
  const clubs = new Map(pairClubs(lists, stored).map((c) => [c.key, c]));
  const unseen = new Set<object>();
  const shown = packs.flatMap(({ day, pairs }) => pairs.flatMap((x) => shownNames(x).flatMap((pid) => [x.a.key, x.b.key].flatMap((key) => {
    const [man, club] = [manOf.get(pid), clubs.get(key)];
    if (!man || !club) unseen.add(x);
    return man && club && !club.players.has(man.id) ? [{ day, pair: x, man, club }] : [];
  }))));
  const careerOf = withoutNamesakes(await careers(tx, version, [...new Set(shown.map((x) => x.man.id))]), people, lists);
  const out = new Map<string, string[]>();
  const factKeys = new Map<string, string>();
  for (const { day, pair, man, club } of shown) {
    const career = careerOf.get(man.id);
    if (career && mentions(career, club.names)) continue;
    if (!career?.whole || !rulesOut(career, club.refs)) { unseen.add(pair); continue; }
    factKeys.set(day, JSON.stringify([man.id, club.key]));
    out.set(day, [...(out.get(day) ?? []), `${man.name} is shown for ${club.label.en}, which the career page rules out`]);
  }
  return { wrong: out, factKeys, unseen: unseen.size };
}

/** What is wrong with the stored pairs today: by the careers, for the names shown; and by the official matches, for everybody a pair accepts. */
export async function pairsWrongNow(tx: Db, rows: ReadonlyArray<{ day: string; content: object }>, pairsOf: (content: object) => SharedPlayerItem[] = pairsOfPack): Promise<Held> {
  const held = await careersWrongNow(tx, rows, pairsOf);
  const rule = await officialPairs(tx);
  if (!rule) return held;
  const packs = rows.map((r) => ({ day: r.day, pairs: pairsOf(r.content) }));
  const refused = packs.flatMap(({ day, pairs }) => pairs.flatMap((p) => rule.refused(p).map((x) => ({ day, ...x }))));
  if (refused.length === 0) return held;
  const names = new Map((await tx<Array<{ pid: string; name: string }>>`
    SELECT DISTINCT ON (pid) pid, name FROM wordgame_players WHERE pid = ANY(${tx.array([...new Set(refused.map((x) => x.id))])}::text[]) ORDER BY pid, release_id DESC`).map((r) => [r.pid, r.name]));
  const wrong = new Map(held.wrong);
  for (const { day, id, club, woman } of refused) wrong.set(day, [...(wrong.get(day) ?? []), `${names.get(id) ?? id} is accepted for ${club.label.en}, ${woman ? 'but women’s sides do not count' : 'where no official first-team match is known'}`]);
  return { ...held, wrong };
}

export const SHARED_PLAYER: DayMaker = {
  label: 'Played for Both', table: 'shared_player_days', countries: 'shared-player', column: 'pairs', ahead: 30, calendar: sharedPlayerCalendar, lock: WORDGAMES_CONTENT_LOCK, rooms: { table: 'room_pool', game: 'shared_player' }, rows: sharedPlayerRows, items: (tx, rows) => pairItems(tx, rows), wrongNow: (tx, rows) => pairsWrongNow(tx, rows),
  unfit: async (tx) => swapClash((await used(tx)).shown),
  spoilt: (tx, rows) => pairsGiven(tx, rows),
};
