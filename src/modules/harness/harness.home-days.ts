import { sql, withStatementTimeout } from '../../db/index.js';
import { deskCountry } from '../daily-challenges/local-questions.js';
import { daysOf } from './harness.home-stock.js';
import { COUNTRY_META, GAME_META, type LocalDeskGame } from './harness.local-desk.pure.js';

// Days left: how long the country's own questions last for somebody who plays the game every day. A question comes to a player once
// (harness.local_draw), so what counts is not how many there are but how many the keenest player has not had. The one number of it: HQ
// shows it, the alarm rings by it and the refill orders by it.

type Db = typeof sql;
const READ_MS = 15_000;
const ROUND_MS = 30_000;
/** Who played the game in so many days is asked. */
const PLAYED_DAYS = 7;
const DEFAULTS = { floor: 30, alarm: 10 };

export interface Stock { game: LocalDeskGame; market: string; places: number; soft: readonly string[]; hard: readonly string[] }
export interface DaysLeft { game: LocalDeskGame; market: string; days: number; players: number }
/** Pure. The fewest days any of these players has left. `had`: what each of them had, of this game and country. Nobody: somebody new. */
export function fewestDays(stock: Stock, had: ReadonlyArray<ReadonlySet<string>>, floor: number, from: string): number {
  const left = (ids: readonly string[], of: ReadonlySet<string>) => ids.filter((id) => !of.has(id)).length;
  // Most players had the same few: each pair of numbers is worked out once.
  const pairs = new Set((had.length ? had : [new Set<string>()]).map((of) => `${left(stock.soft, of)}|${left(stock.hard, of)}`));
  return Math.min(...[...pairs].map((p) => { const [soft, hard] = p.split('|').map(Number); return daysOf(soft!, hard!, stock.places, from, floor); }));
}

/** Pure. What a line of the page does with the alarm now: say it, take the mark away again, or nothing. */
export const alarmNow = (days: number, lowSince: Date | null, alarm: number): 'ring' | 'clear' | null => (days < alarm ? (lowSince ? null : 'ring') : lowSince ? 'clear' : null);

const limitsOf = async (db: Db): Promise<{ floor: number; alarm: number; countries: string[] }> => {
  const rows = await db<Array<{ key: string; value: unknown }>>`SELECT key, value FROM harness.policies WHERE key LIKE 'local-content.%'`;
  const value = new Map(rows.map((r) => [r.key, r.value]));
  const number = (key: 'floor' | 'alarm') => { const v = value.get(`local-content.${key}`); return typeof v === 'number' && v > 0 && v <= 120 ? Math.floor(v) : DEFAULTS[key]; };
  // No more days than the floor are counted, so an alarm above it would ring for a full one too.
  const floor = number('floor');
  return { floor, alarm: Math.min(number('alarm'), floor), countries: value.get('local-content.on') === true ? rows.flatMap((r) => (r.value === true ? /^local-content\.market\.([a-z]{2,8})\.on$/.exec(r.key)?.[1] ?? [] : [])) : [] };
};

/** One game and country after another, so that no question of it is a long one. Writes nothing. */
async function count(now: Date, floor: number, countries: readonly string[]): Promise<DaysLeft[]> {
  const today = now.toISOString().slice(0, 10);
  const since = new Date(now.getTime() - PLAYED_DAYS * 86_400_000).toISOString().slice(0, 10);
  const out: DaysLeft[] = [];
  const players = new Map<string, string[]>();
  for (const market of countries) {
    const stocks = await withStatementTimeout((tx) => (tx as unknown as Db)<Array<Omit<Stock, 'market'>>>`SELECT game, places, soft, hard FROM harness.local_open_now(${market})`, READ_MS);
    for (const stock of stocks) {
      if (!players.has(stock.game)) {
        const rows = await sql<Array<{ id: string; country: string | null }>>`
          SELECT DISTINCT a.user_id AS id, u.country FROM daily_challenge_attempts a JOIN users u ON u.id = a.user_id
           WHERE a.challenge_type = ${stock.game} AND a.user_id IS NOT NULL AND a.created_at >= ${since}::date - 1 AND a.challenge_day >= ${since}::date`;
        for (const r of rows) { const key = `${stock.game}|${deskCountry(r.country) ?? ''}`; players.set(key, [...(players.get(key) ?? []), r.id]); }
        players.set(stock.game, []);
      }
      const who = players.get(`${stock.game}|${market}`) ?? [];
      const ids = [...stock.soft, ...stock.hard];
      const rows = who.length && ids.length ? await sql<Array<{ id: string; had: string[] }>>`
        SELECT w.id, ARRAY(SELECT s.question_id::text FROM daily_challenge_served_questions s WHERE s.user_id = w.id AND s.question_id = ANY(${sql.array(ids)}::uuid[])
                     UNION SELECT s.question_id::text FROM harness.local_desk_served s WHERE s.user_id = w.id AND s.question_id = ANY(${sql.array(ids)}::uuid[])) AS had
          FROM unnest(${sql.array(who)}::uuid[]) AS w(id)` : [];
      out.push({ game: stock.game, market, players: who.length, days: fewestDays({ ...stock, market }, rows.map((r) => new Set(r.had)), floor, today) });
    }
  }
  return out;
}

const placeOf = (l: Pick<DaysLeft, 'game' | 'market'>) => `${GAME_META[l.game].name} in ${COUNTRY_META[l.market]?.name ?? l.market.toUpperCase()}`;

export const homeDays = {
  /** Every half hour, on one server. Null: another one is at it. */
  async runDue(now = new Date()): Promise<DaysLeft[] | null> {
    const { floor, alarm, countries } = await limitsOf(sql);
    const lines = countries.length ? await count(now, floor, countries) : [];
    return withStatementTimeout(async (t) => {
      const tx = t as unknown as Db;
      const [lock] = await tx<Array<{ got: boolean }>>`SELECT pg_try_advisory_xact_lock(hashtext('home-days.round')) AS got`;
      if (!lock!.got) return null;
      const json = tx.json(lines as never);
      await tx`
        INSERT INTO harness.local_desk_summaries (market, game) SELECT l.market, l.game FROM jsonb_to_recordset(${json}::jsonb) AS l (market text, game text) ON CONFLICT DO NOTHING`;
      // The counters beside it: what the page has added and taken away one by one since somebody loaded them by hand. (withDeskMade adds the desk's own.)
      await tx`
        UPDATE harness.local_desk_summaries s SET items_total = x.total, items_ready = x.ready, items_open = x.open, items_failed = x.failed, items_soft = x.soft, items_hard = x.hard, updated_at = now()
          FROM (SELECT s.market, s.game, count(c.question_id)::int AS total, (count(c.question_id) FILTER (WHERE c.all_passed))::int AS ready, (count(c.question_id) FILTER (WHERE NOT c.all_passed AND NOT c.has_failed))::int AS open,
                       (count(c.question_id) FILTER (WHERE NOT c.all_passed AND c.has_failed))::int AS failed, (count(c.question_id) FILTER (WHERE NOT c.has_failed AND c.difficulty <> 'hard'))::int AS soft, (count(c.question_id) FILTER (WHERE NOT c.has_failed AND c.difficulty = 'hard'))::int AS hard
                  FROM harness.local_desk_summaries s LEFT JOIN harness.local_desk_cards c ON c.market = s.market AND c.challenge_type = s.game AND c.out_at IS NULL AND c.order_id IS NULL AND NOT c.by_hand
                 WHERE s.game <> 'ticTacToe' GROUP BY 1, 2) x
         WHERE s.market = x.market AND s.game = x.game AND (s.items_total, s.items_ready, s.items_open, s.items_failed, s.items_soft, s.items_hard) IS DISTINCT FROM (x.total, x.ready, x.open, x.failed, x.soft, x.hard)`;
      // A country or a game that is off has no number: nobody is given its questions.
      await tx`
        UPDATE harness.local_desk_summaries s SET days_left = NULL, days_players = NULL, days_counted_at = NULL, low_since = NULL
         WHERE s.days_counted_at IS NOT NULL AND NOT EXISTS (SELECT 1 FROM jsonb_to_recordset(${json}::jsonb) AS l (market text, game text) WHERE l.market = s.market AND l.game = s.game)`;
      const before = await tx<Array<{ market: string; game: LocalDeskGame; low: Date | null }>>`SELECT market, game, low_since AS low FROM harness.local_desk_summaries WHERE game <> 'ticTacToe' FOR UPDATE`;
      const rung = lines.filter((l) => alarmNow(l.days, before.find((b) => b.market === l.market && b.game === l.game)?.low ?? null, alarm) === 'ring');
      await tx`
        UPDATE harness.local_desk_summaries s SET days_left = l.days, days_players = l.players, days_counted_at = now(), low_since = CASE WHEN l.days < ${alarm} THEN coalesce(s.low_since, now()) END
          FROM jsonb_to_recordset(${json}::jsonb) AS l (market text, game text, days int, players int) WHERE l.market = s.market AND l.game = s.game`;
      // One line in HQ for all that fell under it together, and nowhere else.
      if (rung.length) await tx`INSERT INTO harness.events (type, level, message) VALUES ('local_days', 'info', ${`Under ${alarm} days of the country’s own questions for somebody who plays every day: ${rung.map((l) => `${placeOf(l)} (${l.days})`).join(', ')}`.slice(0, 1000)})`;
      return lines;
    }, ROUND_MS);
  },
};
