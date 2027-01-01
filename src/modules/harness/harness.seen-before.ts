import { logger } from '../../core/logger.js';
import { sql } from '../../db/index.js';
import { listedGames } from './harness.content-map.js';
import { gaveWay } from './harness.rounds.js';

// How often players get something they already had. A game with few questions looks fine in every list, but its regular
// players meet the same ones again and again, and in one language more than in another: what is made for one country is
// dealt only there. Once a day a sample of the players of every game played in rooms (not Tic Tac Toe, Auction, the Party
// Quiz or duels, which keep their questions elsewhere) is looked at, each with their last match; HQ shows the result on the game's page and in its status, so the content that is missed most is made first.

type Db = typeof sql;

/** Players looked at per game and day, and how far back their own matches count (as when a match is dealt). */
const PLAYERS = 300;
const HISTORY = 40;
/** What is dealt anew from the same names, words or teams every time: meeting them again is the game. */
const COMES_BACK = ['draft', 'name_chain', 'codenames', 'football_race'];
/** The quietest hours of the site, on Georgia's clock. */
const FROM_HOUR = 9;
const TO_HOUR = 12;
const WEEK = 7;

export interface Repeats {
  /** Of 100 things dealt to a player, how many he had had before. */
  share: number;
  shown: number;
  /** The languages with enough players to tell, the worst first. */
  langs: Array<{ lang: string; share: number; shown: number }>;
}

interface Row { day: string; game: string; lang: string; players: number; shown: number; again: number }

/** Too few things in the week to say anything about a language, or a game; and a day with too few people is left out: a few regulars are not the game. */
const FEW = { lang: { shown: 60, players: 5 }, game: { shown: 100, players: 15 } };
const percent = (again: number, shown: number) => Math.round((100 * again) / shown);

/** Pure: the counted lines of some days, put together per game (by its name in HQ). */
export function repeatsOf(rows: readonly Row[]): Map<string, Repeats> {
  const group = (list: readonly Row[], key: (r: Row) => string): Map<string, Row[]> => {
    const by = new Map<string, Row[]>();
    for (const r of list) (by.get(key(r)) ?? by.set(key(r), []).get(key(r))!).push(r);
    return by;
  };
  const sum = (list: readonly Row[], of: 'players' | 'shown' | 'again') => list.reduce((n, r) => n + r[of], 0);
  const out = new Map<string, Repeats>();
  for (const [game, all] of group(rows, (r) => r.game.replaceAll('_', '-'))) {
    const told = [...group(all, (r) => r.day).values()].filter((day) => sum(day, 'players') >= FEW.game.players).flat();
    const shown = sum(told, 'shown');
    if (shown < FEW.game.shown) continue;
    const langs = [...group(all.filter((r) => r.lang && r.players >= FEW.lang.players), (r) => r.lang)]
      .map(([lang, list]) => ({ lang, share: percent(sum(list, 'again'), sum(list, 'shown')), shown: sum(list, 'shown') }))
      .filter((l) => l.shown >= FEW.lang.shown);
    out.set(game, { share: percent(sum(told, 'again'), shown), shown, langs: langs.sort((x, y) => y.share - x.share || y.shown - x.shown) });
  }
  return out;
}

const languageName = (code: string) => new Intl.DisplayNames(['en'], { type: 'language' }).of(code) ?? code;

/** Pure: it in one sentence. A language is named when it is clearly worse than the game as a whole. */
export function repeatsSay(r: Repeats): string {
  const worse = r.langs.filter((l) => l.share >= r.share + 10).slice(0, 3);
  return `In matches with others this week, of 100 things dealt to a player ${r.share} were not new to them${worse.length ? ` (in ${worse.map((l) => `${languageName(l.lang)} ${l.share}`).join(', in ')})` : ''}`;
}

/** Pure: so many repeats that new content is needed, for everybody or in one language. */
export const tooMany = (r: Repeats): boolean => r.share >= 25 || (r.langs[0]?.share ?? 0) >= 50;

/** A match that was called off put less to its players than was dealt; of Kick Off we know what it asked. */
const played = (game: string) => (game === 'zone_match' ? sql`true` : sql`m.status = 'completed'`);

/**
 * What a match really put to its players. Kick Off is dealt ten questions of every category that can be chosen, about
 * two hundred, and asks some thirty: the match keeps which.
 */
const askedIn = (game: string, match: ReturnType<typeof sql>) => (game === 'zone_match'
  ? sql`SELECT jsonb_array_elements_text(coalesce(m.state #> '{match,usedQuestionIds}', '[]') || coalesce(m.state #> '{match,usedNumericIds}', '[]')) AS item FROM room_matches m WHERE m.id = ${match}`
  : sql`SELECT unnest(c.item_ids) AS item FROM room_match_content c WHERE c.match_id = ${match}`);

/** One game's last 24 hours, by language. A person counts once, with their last match, however much they play. */
async function measure(tx: Db, game: string): Promise<Array<Omit<Row, 'game'>>> {
  return tx`
    WITH latest AS (
      SELECT DISTINCT ON (s.user_id) s.user_id, m.id, m.created_at, left(s.locale, 8) AS lang
        FROM room_matches m JOIN room_seats s ON s.match_id = m.id AND s.admitted JOIN users u ON u.id = s.user_id AND NOT coalesce(u.is_ai, false)
       WHERE m.game = ${game} AND m.started_at > now() - interval '24 hours' AND ${played(game)} ORDER BY s.user_id, m.created_at DESC
    ), people AS MATERIALIZED (SELECT * FROM latest ORDER BY md5(id::text || user_id::text) LIMIT ${PLAYERS}),
    earlier AS MATERIALIZED (
      SELECT p.user_id, h.id FROM people p CROSS JOIN LATERAL (
        SELECT m.id FROM room_seats r JOIN room_matches m ON m.id = r.match_id
         WHERE r.user_id = p.user_id AND r.admitted AND m.game = ${game} AND m.started_at IS NOT NULL AND ${played(game)} AND m.created_at < p.created_at ORDER BY m.created_at DESC LIMIT ${HISTORY}
      ) h
    ), had AS MATERIALIZED (SELECT DISTINCT e.user_id, x.item FROM earlier e CROSS JOIN LATERAL (${askedIn(game, sql`e.id`)}) x),
    now_dealt AS MATERIALIZED (SELECT DISTINCT p.user_id, p.lang, x.item FROM people p CROSS JOIN LATERAL (${askedIn(game, sql`p.id`)}) x)
    SELECT d.lang, count(DISTINCT d.user_id)::int AS players, count(*)::int AS shown, count(h.item)::int AS again
      FROM now_dealt d LEFT JOIN had h ON h.user_id = d.user_id AND h.item = d.item GROUP BY 1`;
}

export const georgia = (now: Date) => {
  const at = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tbilisi', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' }).formatToParts(now);
  const part = (type: string) => at.find((p) => p.type === type)!.value;
  return { day: `${part('year')}-${part('month')}-${part('day')}`, hour: Number(part('hour')) };
};

const failed = new Map<string, string>();

export const seenBefore = {
  /** What the last week says, per game by its name in HQ. */
  async byGame(): Promise<Map<string, Repeats>> {
    return repeatsOf(await sql<Row[]>`
      SELECT day::text AS day, game, lang, players, shown, again FROM harness.seen_before WHERE day > current_date - ${WEEK}::int`);
  },

  /** Once a day, one game after another. Each is written down by the server that is first. Returns the games it counted. */
  async runDue(now: Date = new Date()): Promise<string[]> {
    const { day, hour } = georgia(now);
    if (hour < FROM_HOUR || hour >= TO_HOUR) return [];
    // Only what has a page in HQ to show it on.
    const pages = listedGames().map((g) => g.key.replaceAll('-', '_'));
    const games = await sql<Array<{ game: string }>>`
      SELECT game FROM (SELECT DISTINCT game FROM room_matches WHERE started_at > now() - interval '24 hours') g
       WHERE game = ANY(${pages}::text[]) AND NOT (game = ANY(${COMES_BACK}::text[])) AND NOT EXISTS (SELECT 1 FROM harness.seen_before s WHERE s.day = ${day}::date AND s.game = g.game) ORDER BY 1`;
    const done: string[] = [];
    for (const { game } of games) {
      // One that failed waits for tomorrow, or for another server.
      if (failed.get(game) === day) continue;
      const wrote = await sql.begin(async (t) => {
        const tx = t as unknown as Db;
        await tx`SET LOCAL statement_timeout = '20s'`;
        const [mine] = await tx<Array<{ ok: boolean }>>`SELECT pg_try_advisory_xact_lock(hashtext('harness.seen_before')) AND NOT EXISTS (SELECT 1 FROM harness.seen_before WHERE day = ${day}::date AND game = ${game}) AS ok`;
        if (!mine!.ok) { gaveWay(); return false; }
        const rows = await measure(tx, game);
        // A game with nothing to count is written down too, so nobody looks at it again today.
        for (const r of rows.length ? rows : [{ lang: '', players: 0, shown: 0, again: 0 }]) {
          await tx`INSERT INTO harness.seen_before (day, game, lang, players, shown, again) VALUES (${day}::date, ${game}, ${r.lang}, ${r.players}, ${r.shown}, ${r.again})`;
        }
        return true;
      }).catch((err: unknown) => { failed.set(game, day); logger.warn({ err, game }, 'How often players see repeats was not counted'); return false; });
      if (wrote) done.push(game);
    }
    return done;
  },
};
