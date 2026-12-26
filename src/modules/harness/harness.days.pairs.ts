import { createHash, randomInt } from 'node:crypto';
import type { sql } from '../../db/index.js';
import { PACK_PAIRS, sharedPlayerPackSchema, type SharedPlayerPack } from '../room/games/shared-player/shared-player.engine.js';
import { sharedPlayerCalendar } from '../shared-player-daily/shared-player-daily.days.js';
import { clubPairKey, contentHash, WORDGAMES_CONTENT_LOCK } from '../wordgame-daily/wordgame-daily.seed.js';
import { clubPages, mentions, type Spell } from './harness.days.careers.js';
import { clubNames, countryOf } from './harness.days.places.js';
import { NO_PLACE, type Leans, type Place, type Unfit } from './harness.wishes.days.js';
import { answerSet, clues, daysApart, foldText, footballers, mergeClubs, pacer, ruledOutLinks, seeded, standing, text12, together, type Clue, type DayMaker, type JudgedItem, type Kept, type Text12 } from './harness.days.facts.js';

// Played for Both days, made by HQ. A day is ten pairs of clubs, from easy to hard, and every footballer who counts
// for each. Who played where comes from the checked answer set and from the reviewed lists of the pairs already stored;
// how famous the shared footballers are decides which pairs are good and how hard they are.
//
//   - only clubs the game already has a reviewed list for: at a club new to the game the answer set misses many
//     footballers, and a right answer would be refused;
//   - a pair needs four footballers people know, the best known of them well known. Here a footballer counts only when
//     his own career page has games for him at both clubs too: the answer set alone can hold a wrong one, and a reviewed
//     list someone who was at a club without playing for it;
//   - a pair is left out when a footballer people know is in the answer set at a club his page does not have: he would
//     be typed, and we cannot tell what is right;
//   - a pair that is (or ever was) a room pair is never a daily: a room reveal would hand out its answers;
//   - a daily pair rests PAIR_REST_DAYS before it may come back, and new pairs go first;
//   - in one day no club and none of the best answers comes twice; a club rests a day, a best answer a few.

type Db = typeof sql;

export const PAIR_REST_DAYS = 180;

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
export interface PairOption { a: PairClub; b: PairClub; key: string; best: string[]; ease: number }
export interface ShownPair { day: string; a: string; b: string; stars: string[] }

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

/** Pure: every pair good enough for a day, easiest first. `fame`: of the footballers in the clubs' lists. */
export function pairOptions(clubs: readonly PairClub[], fame: ReadonlyMap<string, number>): PairOption[] {
  const known = clubs.map((c) => standing(c.players, fame));
  const out: PairOption[] = [];
  for (const [at, both] of together(clubs.map((c) => c.players))) {
    if (both < NEEDS.known) continue;
    const [i, j] = at.split('|').map(Number) as [number, number];
    const [a, b] = [clubs[i]!, clubs[j]!];
    if ([...a.disputed].some((p) => b.players.has(p) || b.disputed.has(p)) || [...b.disputed].some((p) => a.players.has(p))) continue;
    const best = [...a.players].filter((p) => b.players.has(p)).sort((x, y) => (fame.get(y) ?? 0) - (fame.get(x) ?? 0) || (x < y ? -1 : 1));
    const [f1, f2, f3] = best.slice(0, 3).map((p) => fame.get(p) ?? 0) as [number, number, number];
    if (f1 < NEEDS.first || f2 < NEEDS.second || f3 < NEEDS.third || f1 + f2 + f3 < NEEDS.together) continue;
    const ease = f1 + 0.8 * f2 + 0.6 * f3 + 15 * Math.log(both) + 0.8 * Math.min(known[i]!, known[j]!);
    out.push({ a, b, key: clubPairKey(a.key, b.key), best, ease });
  }
  return out.sort((x, y) => y.ease - x.ease || (x.key < y.key ? -1 : 1));
}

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
    for (const club of [s.a, s.b]) {
      nearest(clubSeen, club, gap);
      if (gap <= 30) clubUses.set(club, (clubUses.get(club) ?? 0) + 1);
    }
    for (const star of s.stars.slice(0, 2)) nearest(starSeen, star, gap);
  }
  const home = (c: PairClub) => isFrom(c, lean);
  const free = options.filter((o) => !rooms.has(o.key) && (lastShown.get(o.key) ?? Infinity) >= PAIR_REST_DAYS);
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
  const slots = Array.from({ length: PACK_PAIRS }, (_, i) => i);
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

/**
 * Pure: a picked day as the game stores it. `counts`: per pair, every footballer who counts for it, by his id in the
 * release, with his fame. The well-known ones come first: they are the examples shown once the day is over.
 */
export function pairsDay(day: string, release: string, picked: readonly PairOption[], counts: ReadonlyMap<string, ReadonlyMap<string, number>>): { day: string; number: number; contentVersion: number; content: SharedPlayerPack } {
  const content = sharedPlayerPackSchema.parse({
    release,
    pairs: picked.map((o) => {
      const all = counts.get(o.key) ?? new Map<string, number>();
      const rest = [...all.keys()].filter((p) => !o.best.includes(p)).sort((x, y) => all.get(y)! - all.get(x)! || (x < y ? -1 : 1));
      const side = (c: PairClub) => ({ key: c.key, label: c.label, crest: c.crest });
      // Which club stands left hangs on the day and the pair alone: a pair that stays when its day is made again reads the same.
      const hash = createHash('sha256').update(`${day}|${o.key}`).digest();
      const [a, b] = hash[31]! % 2 === 0 ? [o.a, o.b] : [o.b, o.a];
      return {
        id: `sp-${hash.toString('hex').slice(0, 22)}`,
        release, a: side(a), b: side(b), accepted: [...o.best, ...rest].slice(0, 2_000), examples: Math.min(EXAMPLES, o.best.length),
      };
    }),
  });
  return { day, number: sharedPlayerCalendar.dayNumber(day), contentVersion: contentHash(content), content };
}

/** Every pair the rooms and the stored days use, without their long answer lists. */
async function used(tx: Db): Promise<{ shown: ShownPair[]; rooms: Set<string>; clubs: StoredClub[]; release: string | null }> {
  const shown = await tx<ShownPair[]>`
    SELECT d.day::text AS day, p->'a'->>'key' AS a, p->'b'->>'key' AS b, ARRAY[p->'accepted'->>0, p->'accepted'->>1] AS stars
      FROM shared_player_days d CROSS JOIN LATERAL jsonb_array_elements(d.pairs->'pairs') AS p`;
  const rooms = await tx<Array<{ a: string; b: string }>>`SELECT payload->'a'->>'key' AS a, payload->'b'->>'key' AS b FROM room_pool WHERE game = 'shared_player'`;
  const clubs = await tx<StoredClub[]>`
    SELECT DISTINCT ON (key) key, label, crest FROM (
      SELECT c->>'key' AS key, c->'label' AS label, c->>'crest' AS crest FROM (
        SELECT unnest(ARRAY[p->'a', p->'b']) AS c FROM shared_player_days d CROSS JOIN LATERAL jsonb_array_elements(d.pairs->'pairs') AS p
        UNION ALL SELECT unnest(ARRAY[payload->'a', payload->'b']) FROM room_pool WHERE game = 'shared_player') pairs
    ) all_clubs ORDER BY key, (SELECT count(*) FROM jsonb_object_keys(label)) DESC`;
  // Not that of the last day: a day somebody asked for may have changed places with an older one.
  const [last] = await tx<Array<{ release: string | null }>>`SELECT max(pairs->>'release') AS release FROM shared_player_days`;
  return { shown, rooms: new Set(rooms.map((r) => clubPairKey(r.a, r.b))), clubs, release: last?.release ?? null };
}

/** The footballers the reviewed lists of the stored pairs accept, club by club. */
async function reviewed(tx: Db, release: string, clubs: readonly string[]): Promise<Map<string, string[]>> {
  const rows = await tx<Array<{ key: string; players: string[] }>>`
    WITH pairs AS (
      SELECT p FROM shared_player_days d CROSS JOIN LATERAL jsonb_array_elements(d.pairs->'pairs') AS p WHERE d.pairs->>'release' = ${release}
      UNION ALL SELECT payload FROM room_pool WHERE game = 'shared_player' AND payload->>'release' = ${release}
    ), sides AS (
      SELECT p->'a'->>'key' AS key, p->'accepted' AS accepted FROM pairs UNION ALL SELECT p->'b'->>'key', p->'accepted' FROM pairs
    )
    SELECT s.key, array_agg(DISTINCT x) AS players FROM sides s CROSS JOIN LATERAL jsonb_array_elements_text(s.accepted) AS x
     WHERE s.key = ANY(${tx.array([...clubs])}::text[]) GROUP BY s.key`;
  return new Map(rows.map((r) => [r.key, r.players]));
}

/** Pure: how badly two stored days would sit if they changed places: a pair that comes back too soon above all. */
export function swapClash(shown: readonly ShownPair[]): Unfit {
  return (from, to) => {
    const after = shown.map((s) => (s.day === from ? { ...s, day: to } : s.day === to ? { ...s, day: from } : s));
    let bad = 0;
    for (const s of after) {
      if (s.day !== from && s.day !== to) continue;
      for (const near of after) {
        const gap = Math.abs(daysApart(near.day, s.day));
        if (gap === 0) continue;
        if (gap < PAIR_REST_DAYS && clubPairKey(near.a, near.b) === clubPairKey(s.a, s.b)) bad += NO_PLACE;
        if (gap < CLUB_REST_DAYS) bad += 6 * [s.a, s.b].filter((c) => c === near.a || c === near.b).length;
        if (gap < STAR_REST_DAYS) bad += 5 * s.stars.filter((p) => near.stars.includes(p)).length;
      }
    }
    return bad;
  };
}

export interface PairsRow { day: string; number: number; contentVersion: number; content: SharedPlayerPack; plain?: true }

/** The rows for the missing days, nearest first; fewer when the good pairs run out. */
export async function sharedPlayerRows(tx: Db, days: readonly string[], _today: string, seedOf: () => number = () => randomInt(0, 0x1_0000_0000), avoid: ReadonlySet<string> = new Set(), kept: Kept = new Map(), leans: Leans = new Map()): Promise<PairsRow[]> {
  const { shown, rooms, clubs: stored, release } = await used(tx);
  // The footballers of the newest stored day judge the new ones too: a server holds two releases at a time.
  const [known] = await tx<Array<{ id: string }>>`SELECT id FROM wordgame_releases WHERE id = ${release}`;
  if (!release || !known) throw new Error('The footballer release Played for Both plays on is not here');
  const version = await answerSet(tx);
  const people = await footballers(tx, version, release, KNOWN_FAME);
  const pidOf = new Map(people.map((p) => [p.id, p.pid]));
  const idOf = new Map(people.map((p) => [p.pid, p.id]));
  const fame = new Map(people.map((p) => [p.pid, p.fame]));
  const listed = pairClubs((await clues(tx, version, ['club'], people)).map((c) => ({ ...c, players: new Set([...c.players].map((id) => pidOf.get(id)!)) })), stored);
  const clubsOf = new Map<string, number>();
  for (const c of listed) for (const p of c.players) clubsOf.set(p, (clubsOf.get(p) ?? 0) + 1);
  const pages = await clubPages(tx, [...clubsOf].flatMap(([pid, n]) => (n >= 2 ? [idOf.get(pid)!] : [])));
  const clubs = onTheirPages(listed, new Map([...pages].map(([id, spells]) => [pidOf.get(id)!, spells])), fame);
  const turn = pacer();
  await turn();
  const options = pairOptions(clubs, fame).filter((o) => !avoid.has(o.key));
  const chosen: Array<{ day: string; picked: PairOption[] }> = [];
  const before = [...shown];
  const show = (day: string, o: PairOption) => shown.push({ day, a: o.a.key, b: o.b.key, stars: o.best.slice(0, 2) });
  // Known before any day is made: another day must not take them.
  const asked = (o: PairOption, day: string) => rooms.has(o.key) || before.some((s) => clubPairKey(s.a, s.b) === o.key && Math.abs(daysApart(s.day, day)) < PAIR_REST_DAYS);
  const stay = new Map(days.map((day) => [day, options.filter((o) => kept.get(day)?.keys.has(o.key) && !asked(o, day))]));
  for (const [day, pairs] of stay) for (const o of pairs) show(day, o);
  for (const day of days) {
    const picked = pickPairs(day, options, shown, rooms, seedOf(), stay.get(day), leans.get(day));
    await turn();
    if (!picked) continue;
    chosen.push({ day, picked });
    for (const o of picked) if (!stay.get(day)!.includes(o)) show(day, o);
  }
  if (chosen.length === 0) return [];

  // Everyone who counts at each club: whom the answer set lists there, and whom the reviewed lists accept there unless
  // his career rules the club out.
  const inPlay = [...new Map(chosen.flatMap((c) => c.picked).flatMap((o) => [o.a, o.b]).map((c) => [c.key, c])).values()];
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
  const lists = await reviewed(tx, release, [...at.keys()]);
  const also = inPlay.flatMap((club) => (lists.get(club.key) ?? []).filter((pid) => !at.get(club.key)!.has(pid)).map((pid) => ({ club, pid, id: idOf.get(pid) ?? pid })));
  const never = await ruledOutLinks(tx, also.flatMap(({ club, id }) => club.refs.map((ref) => ({ id, ref }))));
  const careersOf = await clubPages(tx, [...new Set(also.map((x) => x.id))].filter((id) => /^[0-9a-f]{8}-[0-9a-f-]{27}$/.test(id)));
  for (const { club, pid, id } of also) {
    const spells = careersOf.get(id);
    if (!club.refs.some((ref) => never.has(`${id}|${ref}`)) && (!spells || mentions({ spells }, club.names))) at.get(club.key)!.add(pid);
  }

  const both = new Map(chosen.flatMap((c) => c.picked).map((o) => [o.key, [...at.get(o.a.key)!].filter((p) => at.get(o.b.key)!.has(p))]));
  const typed = new Map((await tx<Array<{ pid: string; fame: number }>>`
    SELECT pid, fame FROM wordgame_players WHERE release_id = ${release} AND pid = ANY(${tx.array([...new Set([...both.values()].flat())])}::text[])`).map((r) => [r.pid, r.fame]));
  const counts = new Map([...both].map(([key, pids]) => [key, new Map(pids.filter((p) => typed.has(p)).map((p) => [p, typed.get(p)!]))]));
  const about = (c: { day: string; picked: PairOption[] }) => !leans.has(c.day) || c.picked.some((o) => isFrom(o.a, leans.get(c.day)) || isFrom(o.b, leans.get(c.day)));
  return chosen.map((c) => ({ ...pairsDay(c.day, release, c.picked, counts), ...(!about(c) && { plain: true as const }) }));
}

/** The names players see at the end. The rest of the list only judges what is typed, and the judge should not doubt a pair for it. */
const shownNames = (x: { accepted: string[]; examples: number }) => x.accepted.slice(0, x.examples);
async function pairItems(tx: Db, rows: ReadonlyArray<{ content: object }>): Promise<JudgedItem[][]> {
  const packs = rows.map((r) => sharedPlayerPackSchema.parse(r.content));
  const names = new Map((await tx<Array<{ pid: string; name: string }>>`
    SELECT DISTINCT ON (pid) pid, name FROM wordgame_players WHERE pid = ANY(${tx.array([...new Set(packs.flatMap((p) => p.pairs.flatMap((x) => shownNames(x))))])}::text[]) ORDER BY pid, release_id DESC`).map((r) => [r.pid, r.name]));
  return packs.map((p) => p.pairs.map((x) => ({
    key: clubPairKey(x.a.key, x.b.key),
    text: `${x.a.label.en} + ${x.b.label.en} | ${x.accepted.length} count; best known: ${shownNames(x).flatMap((id) => names.get(id) ?? []).join(', ')}`,
  })));
}

export const SHARED_PLAYER: DayMaker = {
  label: 'Played for Both', table: 'shared_player_days', column: 'pairs', ahead: 30, calendar: sharedPlayerCalendar, lock: WORDGAMES_CONTENT_LOCK, rooms: { table: 'room_pool', game: 'shared_player' }, rows: sharedPlayerRows, items: pairItems,
  unfit: async (tx) => swapClash((await used(tx)).shown),
};
