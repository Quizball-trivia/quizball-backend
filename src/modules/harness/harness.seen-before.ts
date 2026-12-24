import { logger } from '../../core/logger.js';
import { sql } from '../../db/index.js';

// How often players get something they already had. A game with few questions looks fine in every list, but its regular
// players meet the same ones again and again, and in one language more than in another: what is made for one country is
// dealt only there. Once a night a sample of every room game's matches is looked at; HQ shows the result on the game's
// page and in its status, so the content that is missed most is made first.

type Db = typeof sql;

/** Looked at per game and night, and how far back a player's own matches count (as when a match is dealt). */
const MATCHES = 120;
const HISTORY = 40;
/** What is dealt anew from the same names, words or teams every time: meeting them again is the game. */
const COMES_BACK = ['draft', 'name_chain', 'codenames', 'football_race'];
/** The quietest hours in Georgia. */
const FROM_HOUR = 5;
const TO_HOUR = 10;
const WEEK = 7;

export interface Repeats {
  /** Of 100 things dealt to a player, how many he had had before. */
  share: number;
  shown: number;
  /** The languages with enough players to tell, the worst first. */
  langs: Array<{ lang: string; share: number; shown: number }>;
}

interface Row { game: string; lang: string; shown: number; again: number }

/** Too few to say anything about a language, or a game. */
const FEW = { lang: 60, game: 100 };
const percent = (again: number, shown: number) => Math.round((100 * again) / shown);

/** Pure: the counted lines of some days, put together per game (by its name in HQ). */
export function repeatsOf(rows: readonly Row[]): Map<string, Repeats> {
  const by = new Map<string, Map<string, { shown: number; again: number }>>();
  for (const r of rows) {
    const game = r.game.replaceAll('_', '-');
    const langs = by.get(game) ?? by.set(game, new Map()).get(game)!;
    const l = langs.get(r.lang) ?? { shown: 0, again: 0 };
    langs.set(r.lang, { shown: l.shown + r.shown, again: l.again + r.again });
  }
  const out = new Map<string, Repeats>();
  for (const [game, langs] of by) {
    const all = [...langs.values()].reduce((t, l) => ({ shown: t.shown + l.shown, again: t.again + l.again }), { shown: 0, again: 0 });
    if (all.shown < FEW.game) continue;
    out.set(game, {
      share: percent(all.again, all.shown), shown: all.shown,
      langs: [...langs].filter(([lang, l]) => lang && l.shown >= FEW.lang).map(([lang, l]) => ({ lang, share: percent(l.again, l.shown), shown: l.shown })).sort((a, b) => b.share - a.share || b.shown - a.shown),
    });
  }
  return out;
}

const languageName = (code: string) => new Intl.DisplayNames(['en'], { type: 'language' }).of(code) ?? code;

/** Pure: it in one sentence. A language is named when it is clearly worse than the game as a whole. */
export function repeatsSay(r: Repeats): string {
  const worse = r.langs.filter((l) => l.share >= r.share + 10).slice(0, 3);
  return `Of 100 things players were dealt this week, ${r.share} they had had before${worse.length ? ` (in ${worse.map((l) => `${languageName(l.lang)} ${l.share}`).join(', in ')})` : ''}`;
}

/** Pure: so many repeats that new content is needed, for everybody or in one language. */
export const tooMany = (r: Repeats): boolean => r.share >= 25 || (r.langs[0]?.share ?? 0) >= 50;

/** One game's last 24 hours, by language. */
async function measure(tx: Db, game: string): Promise<Array<{ lang: string; players: number; shown: number; again: number }>> {
  return tx`
    WITH dealt AS MATERIALIZED (
      SELECT m.id, m.created_at, c.item_ids FROM room_matches m JOIN room_match_content c ON c.match_id = m.id
       WHERE m.game = ${game} AND m.started_at > now() - interval '24 hours' ORDER BY md5(m.id::text) LIMIT ${MATCHES}
    ), players AS MATERIALIZED (
      SELECT d.id, d.created_at, d.item_ids, s.user_id, coalesce(left(s.locale, 8), '') AS lang FROM dealt d JOIN room_seats s ON s.match_id = d.id LEFT JOIN users u ON u.id = s.user_id
       WHERE s.admitted AND NOT coalesce(u.is_ai, false)
    )
    SELECT p.lang, count(*)::int AS players, sum(cardinality(p.item_ids))::int AS shown, sum((SELECT count(*) FROM unnest(p.item_ids) AS i WHERE i = ANY(had.items)))::int AS again
      FROM players p CROSS JOIN LATERAL (
        SELECT coalesce(array_agg(DISTINCT x.item), '{}') AS items FROM (
          SELECT m.id FROM room_seats r JOIN room_matches m ON m.id = r.match_id
           WHERE r.user_id = p.user_id AND m.game = ${game} AND m.created_at < p.created_at ORDER BY m.created_at DESC LIMIT ${HISTORY}
        ) h JOIN room_match_content c ON c.match_id = h.id CROSS JOIN LATERAL unnest(c.item_ids) AS x(item)
      ) had GROUP BY 1`;
}

const georgia = (now: Date) => {
  const at = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tbilisi', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' }).formatToParts(now);
  const part = (type: string) => at.find((p) => p.type === type)!.value;
  return { day: `${part('year')}-${part('month')}-${part('day')}`, hour: Number(part('hour')) };
};

export const seenBefore = {
  /** What the last week says, per game by its name in HQ. */
  async byGame(): Promise<Map<string, Repeats>> {
    return repeatsOf(await sql<Row[]>`
      SELECT game, lang, sum(shown)::int AS shown, sum(again)::int AS again FROM harness.seen_before WHERE day > current_date - ${WEEK}::int GROUP BY 1, 2`);
  },

  /** Once a night, one game after another. Each is written down by the server that is first. Returns the games it counted. */
  async runDue(now: Date = new Date()): Promise<string[]> {
    const { day, hour } = georgia(now);
    if (hour < FROM_HOUR || hour >= TO_HOUR) return [];
    const games = await sql<Array<{ game: string }>>`
      SELECT game FROM (SELECT DISTINCT game FROM room_matches WHERE started_at > now() - interval '24 hours') g
       WHERE NOT (game = ANY(${COMES_BACK}::text[])) AND NOT EXISTS (SELECT 1 FROM harness.seen_before s WHERE s.day = ${day}::date AND s.game = g.game) ORDER BY 1`;
    const done: string[] = [];
    for (const { game } of games) {
      const wrote = await sql.begin(async (t) => {
        const tx = t as unknown as Db;
        await tx`SET LOCAL statement_timeout = '20s'`;
        const [mine] = await tx<Array<{ ok: boolean }>>`SELECT pg_try_advisory_xact_lock(hashtext('harness.seen_before')) AND NOT EXISTS (SELECT 1 FROM harness.seen_before WHERE day = ${day}::date AND game = ${game}) AS ok`;
        if (!mine!.ok) return false;
        const rows = await measure(tx, game);
        // A game with nothing to count is written down too, so nobody looks at it again tonight.
        for (const r of rows.length ? rows : [{ lang: '', players: 0, shown: 0, again: 0 }]) {
          await tx`INSERT INTO harness.seen_before (day, game, lang, players, shown, again) VALUES (${day}::date, ${game}, ${r.lang}, ${r.players}, ${r.shown}, ${r.again})`;
        }
        return true;
      }).catch((err: unknown) => { logger.warn({ err, game }, 'How often players see repeats was not counted'); return false; });
      if (wrote) done.push(game);
    }
    return done;
  },
};
