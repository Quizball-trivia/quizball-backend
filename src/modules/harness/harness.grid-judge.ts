import { sql } from '../../db/index.js';
import { boardId } from '../football-grid/football-grid-board-id.js';
import { releaseDay } from '../grid-daily/grid-daily.days.js';
import { DEALABLE, NOT_OFF, policy } from './harness.days.grid.js';
import { AGENT, answerOn, abandon, event, handToJudge, type Reading, type Said, withAnswer } from './harness.days.judge.js';
import { independent } from './harness.days.readers.js';
import { gaveWay } from './harness.rounds.js';

// The Day Judge reads whole Tic Tac Toe boards: those of the coming daily days, and four of the online game a night. A board
// he does not like is read by an AI of another maker, who is not told. What both call bad is written down for a person.
//
// It only looks (days.grid-daily.judge). With days.grid-daily.judge.acts as well, an ONLINE board both call bad the moment it is
// read is switched off like after a player's report, and a person can switch it on again in HQ. The board of a daily day is never
// changed here: nothing could put the old one back.
//
// Each board has one row in harness.day_reads, under the checksum of its clues: the same board in a newer release, or as a daily
// day after it was online, is not read again.

type Db = typeof sql;
export const ROW = 'grid-board/';
/** Each reader has his own line: one that waits for an account does not stop the other. */
const FIRST = { key: 'grid-boards', agent: AGENT, state: 'reading' };
const SECOND = { key: 'grid-boards/second', agent: 'day-judge-second', state: 'second' };
const LANES = [FIRST, SECOND];
const LOOKS = 'days.grid-daily.judge';
const ACTS = 'days.grid-daily.judge.acts';
/** The worker says what it can do; one of before these rules would fail the job. */
const SKILL = 'day_judge:grid-daily';
const BATCH = 4;
const NAMES = 3;
/** Calls for one board, both readers together. After them a person has it. */
export const CALLS_A_BOARD = 4;
/** Boards of one theme and difficulty that always stay for the online game. */
const STAYS = 31;

type Word = Said & { model: string };
interface Board { id: string; edition: string; text: string; calls: number; first?: Word; second?: Word }
interface Row { game: string; state: string; parts: [Board] }
const bad = (v: Said) => v.verdict === 'weak' || !!v.doubt;

/** What a reader gets: the nine squares, each with how many count and the best known of them. Nothing about another reader's word. */
async function describe(tx: Db, id: string, edition: string): Promise<string | null> {
  const [b] = await tx<Array<{ theme: string; difficulty: string; labels: string[]; cells: Array<{ cell?: number; rate?: number }> | null }>>`
    SELECT b.theme, b.difficulty, d.cells,
           ARRAY(SELECT c.label_en FROM unnest(b.row_criteria || b.column_criteria) WITH ORDINALITY a(id, n) JOIN football_grid_criteria c ON c.id = a.id ORDER BY n) AS labels
      FROM football_grid_boards b LEFT JOIN football_grid_board_difficulty d ON d.board_id = b.id WHERE b.id = ${id}`;
  if (b?.labels.length !== 6) return null;
  const squares = await tx<Array<{ cell: number; n: number; names: string[] }>>`
    WITH v AS (SELECT id FROM football_grid_judge_versions WHERE status = 'active'),
    cells AS (
      SELECT r.i * 3 + c.i AS cell, rb.definition_id AS a, cb.definition_id AS b
        FROM football_grid_boards g CROSS JOIN v CROSS JOIN generate_series(0, 2) AS r(i) CROSS JOIN generate_series(0, 2) AS c(i)
        JOIN football_grid_criterion_bindings rb ON rb.judge_version_id = v.id AND rb.criterion_id = g.row_criteria[r.i + 1]
        JOIN football_grid_criterion_bindings cb ON cb.judge_version_id = v.id AND cb.criterion_id = g.column_criteria[c.i + 1]
       WHERE g.id = ${id})
    -- Known as in the word games: under his Wikidata id or his own record. The answer set's own rank_score tells nobody apart.
    SELECT cells.cell, count(*)::int AS n,
           (array_agg(p.name_en ORDER BY greatest(known.fame, 0) DESC, f.peak_value_eur DESC NULLS LAST, f.auction_prime_rating DESC NULLS LAST, p.name_en, p.football_player_id))[1:${NAMES}::int] AS names
      FROM cells CROSS JOIN v
      JOIN football_grid_criterion_players x ON x.judge_version_id = v.id AND x.definition_id = cells.a
      JOIN football_grid_criterion_players y ON y.judge_version_id = v.id AND y.definition_id = cells.b AND y.football_player_id = x.football_player_id
      JOIN football_grid_judge_players p ON p.judge_version_id = v.id AND p.football_player_id = x.football_player_id
      JOIN football_players f ON f.id = x.football_player_id
      LEFT JOIN LATERAL (SELECT max(w.fame) AS fame FROM wordgame_releases l JOIN wordgame_players w ON w.release_id = l.id AND w.pid IN ('wd:' || f.wikidata_id, f.id::text)) known ON true
     GROUP BY cells.cell`;
  // Not bound to the answers in use: nobody could say anything of its squares.
  if (squares.length === 0) return null;
  const held = new Map(squares.map((s) => [s.cell, s]));
  return [edition, b.theme, b.difficulty, ...Array.from({ length: 9 }, (_, i) => {
    const [s, rate] = [held.get(i), b.cells?.find((c) => c.cell === i)?.rate];
    return `${b.labels[Math.floor(i / 3)]} × ${b.labels[3 + (i % 3)]}: ${s ? `${s.n} count, best known ${s.names.join(', ')}` : 'no names known'}${typeof rate === 'number' ? `, solved ${Math.round(rate * 100)}%` : ''}`;
  })].join(' | ');
}

const playable = (tx: Db) => tx`${NOT_OFF(tx)} AND ${DEALABLE(tx)}
  AND NOT EXISTS (SELECT 1 FROM grid_daily_boards g WHERE g.board_id = b.id::text OR g.checksum = b.canonical_checksum)`;

/** Switches an online board off, as a player's report does. Null: it is not in play, a person had decided on it before, or too few like it would stay. */
export async function disableGrid(tx: Db, id: string): Promise<string | null> {
  // Two at once would both count the other as staying.
  await tx`LOCK TABLE football_grid_content_quarantines IN SHARE ROW EXCLUSIVE MODE`;
  const [q] = await tx<Array<{ id: string }>>`
    INSERT INTO football_grid_content_quarantines (release_id, board_id, action, reason, actor)
    SELECT t.release_id, t.id, 'disable', 'Both board readers found this board unfair', 'Day Judge'
      FROM (SELECT b.* FROM football_grid_boards b JOIN football_grid_content_releases r ON r.id = b.release_id
             WHERE b.id = ${id} AND r.status = 'published' AND ${playable(tx)} AND NOT EXISTS (SELECT 1 FROM football_grid_content_quarantines q WHERE q.board_id = b.id)) t
     WHERE (SELECT count(*) FROM (
       SELECT DISTINCT b.canonical_checksum FROM football_grid_boards b
        WHERE b.release_id = t.release_id AND b.theme = t.theme AND b.difficulty = t.difficulty AND b.canonical_checksum <> t.canonical_checksum AND ${playable(tx)}
        LIMIT ${STAYS}) others) = ${STAYS} RETURNING id`;
  return q?.id ?? null;
}

/** Boards nobody has read: of daily days from the day after tomorrow on, and once a night four of the online game. */
async function discover(tx: Db, now: Date): Promise<void> {
  const local = new Date(now.getTime() + 4 * 3_600_000);
  const night = local.toISOString().slice(0, 10);
  const unread = tx`NOT EXISTS (SELECT 1 FROM harness.day_reads r WHERE r.game = ${ROW} || b.canonical_checksum)`;
  const add = async (rows: ReadonlyArray<{ id: string; checksum: string; edition: string }>) => {
    for (const { id, checksum, edition } of rows) {
      const text = await describe(tx, id, edition);
      if (!text) continue;
      const board: Board = { id, edition, text, calls: 0 };
      await tx`INSERT INTO harness.day_reads (game, day, content_version, state, parts) SELECT ${ROW + checksum}, ${night}, 1, 'reading', ${tx.json([board] as never)}
        WHERE NOT EXISTS (SELECT 1 FROM harness.day_reads WHERE game = ${ROW + checksum})`;
    }
  };
  await add(await tx<Array<{ id: string; checksum: string; edition: string }>>`
    SELECT b.id, b.canonical_checksum AS checksum, CASE WHEN d.market = '' THEN 'World daily' ELSE 'Country edition ' || d.market END AS edition FROM (
      SELECT day, '' AS market, board->>'boardId' AS id FROM grid_daily_days WHERE NOT jsonb_exists(board, 'reserved')
      UNION ALL SELECT day, market, content->>'boardId' FROM daily_country_days WHERE game = 'grid-daily' AND out_at IS NULL AND NOT jsonb_exists(content, 'reserved')) d
      JOIN football_grid_boards b ON b.id = ${boardId(tx, tx`d.id`)}
     WHERE d.day > ${releaseDay(now)}::date + 1 AND ${unread} ORDER BY d.day, d.market LIMIT ${BATCH}`);
  if (local.getUTCHours() >= 6) return;
  if ((await tx`SELECT 1 FROM harness.day_reads WHERE starts_with(game, ${ROW}) AND day = ${night} AND parts->0->>'edition' = 'Online' LIMIT 1`).length) return;
  await add(await tx<Array<{ id: string; checksum: string; edition: string }>>`
    SELECT b.id, b.canonical_checksum AS checksum, 'Online' AS edition FROM football_grid_boards b JOIN football_grid_content_releases r ON r.id = b.release_id
     WHERE r.status = 'published' AND ${playable(tx)} AND ${unread} ORDER BY random() LIMIT ${BATCH}`);
}

const put = (tx: Db, r: Row, state: string, note = '') => {
  r.state = state;
  return tx`UPDATE harness.day_reads SET state = ${state}, parts = ${tx.json(r.parts as never)}, note = ${note.slice(0, 500)}, updated_at = now() WHERE game = ${r.game}`;
};

/** Takes in the answer of one line. True: its reader is still at it. */
async function hear(tx: Db, lane: (typeof LANES)[number], rows: readonly Row[], acts: boolean): Promise<boolean> {
  const [open] = await tx<Reading[]>`SELECT *, created_at < now() - interval '24 hours' AS old FROM harness.day_readings WHERE game = ${lane.key} AND status = 'reading' FOR UPDATE`;
  if (!open) return false;
  const result = await answerOn(tx, lane.key, open.id, open.made);
  if (result === 'waits') {
    if (!open.old) return true;
    await abandon(tx, lane.key);
  }
  if (typeof result === 'string') return false;
  const [record] = await tx<Array<{ model: string | null }>>`SELECT model FROM harness.day_readings WHERE id = ${open.id}`;
  const model = record?.model ?? '';
  // Not from one of the two makers: it does not count, and the board is asked for again until its calls are used up.
  if (!/^(claude|gpt)-/.test(model)) return false;
  for (const item of withAnswer(open.made, open.answer!).flatMap((m) => m.items)) {
    const r = rows.find((x) => x.game === item.key && x.state === lane.state);
    if (!r || !item.said) continue;
    const b = r.parts[0];
    const word: Word = { ...item.said, model };
    if (lane === FIRST) {
      b.first = word;
      await put(tx, r, bad(word) ? 'second' : 'good', word.why);
      continue;
    }
    if (!independent(b.first?.model, model)) continue;
    b.second = word;
    if (!bad(word)) { await put(tx, r, 'good', word.why); continue; }
    const off = acts && b.edition === 'Online' ? await disableGrid(tx, b.id) : null;
    const done = off ? `Switched off (${off})` : acts && b.edition === 'Online' ? 'Left in play: too few like it would stay, or a person decided on it before' : 'Nothing was changed';
    await put(tx, r, 'person', `Both readers call it bad. ${done}. ${b.first!.why} / ${word.why}`);
    await event(tx, 'warn', `Tic Tac Toe, ${b.edition}, board ${b.id}: both readers call it bad. ${done}. ${b.first!.why} / ${word.why}`);
  }
  return false;
}

/** What was said of the board of a daily day, in words for people: it stands at the day's first part. */
export async function boardNotes(day: string): Promise<Map<number, string>> {
  const [row] = await sql<Array<{ state: string | null; parts: [Board] | null; note: string | null }>>`
    SELECT r.state, r.parts, r.note FROM grid_daily_days d
      LEFT JOIN football_grid_boards b ON b.id = ${boardId(sql, sql`d.board->>'boardId'`)}
      LEFT JOIN harness.day_reads r ON r.game = ${ROW} || b.canonical_checksum
     WHERE d.day = ${day}::date`;
  if (!row) return new Map();
  const { first, second } = row.parts?.[0] ?? {};
  const said = [first && `Day Judge: ${first.verdict}. ${first.why}`, second && `Second reader: ${second.verdict}. ${second.why}`];
  const standing = !row.state ? 'Not read yet.' : row.state === 'reading' ? 'Waits to be read.' : row.state === 'second' ? 'Waits for the second reader.' : row.state === 'person' ? `Waits for a person: ${row.note}.` : '';
  return new Map([[0, [standing, ...said].filter(Boolean).join(' ')]]);
}

/** One round, in the caller's transaction. */
export async function judgeGrids(tx: Db, now: Date): Promise<void> {
  await tx`SELECT set_config('lock_timeout', '3s', true), set_config('statement_timeout', '20s', true)`;
  const [lock] = await tx<Array<{ got: boolean }>>`SELECT pg_try_advisory_xact_lock(hashtext('grid-board-judge')) AS got`;
  if (!lock?.got) return gaveWay();
  // Held to the end: nothing is switched off after an owner read "off".
  if ((await policy(tx, LOOKS, true)) !== true) return;
  const acts = (await policy(tx, ACTS, true)) === true;
  await discover(tx, now);
  const rows = await tx<Row[]>`SELECT game, state, parts FROM harness.day_reads WHERE starts_with(game, ${ROW}) AND state IN ('reading', 'second') ORDER BY day, updated_at, game FOR UPDATE`;
  for (const lane of LANES) {
    if (await hear(tx, lane, rows, acts)) continue;
    for (const r of rows) if (r.state === lane.state && r.parts[0].calls >= CALLS_A_BOARD) await put(tx, r, 'person', `No word that counts after ${CALLS_A_BOARD} calls`);
    const waiting = rows.filter((r) => r.state === lane.state);
    if (waiting.length === 0) continue;
    const [limits] = await tx<Array<{ calls: number; rests: boolean; able: boolean }>>`
      SELECT (count(*) FILTER (WHERE created_at > now() - interval '24 hours'))::int AS calls,
             coalesce(bool_or(game = ${lane.key} AND status = 'failed' AND finished_at > now() - interval '3 hours'), false) AS rests,
             EXISTS (SELECT 1 FROM harness.worker_skills WHERE skill = ${SKILL} AND seen_at > now() - interval '2 hours') AS able
        FROM harness.day_readings WHERE game = ANY(${tx.array(LANES.map((l) => l.key))}::text[])`;
    if (!limits!.able || limits!.rests || !(limits!.calls < Number(await policy(tx, 'days.readers.per_day', false)))) continue;
    // One call is kept away from one maker, so its boards all had the same first reader.
    const notBy = lane === SECOND ? waiting[0]!.parts[0].first!.model : undefined;
    const batch = waiting.filter((r) => lane === FIRST || r.parts[0].first!.model === notBy).slice(0, BATCH);
    for (const r of batch) { r.parts[0].calls += 1; await put(tx, r, r.state); }
    const today = releaseDay(now);
    await handToJudge(tx, lane.key, today, [{ day: today, number: 1, contentVersion: 1, content: {} }], [batch.map((r) => ({ key: r.game, text: r.parts[0].text }))],
      { kept: new Map(), seen: '' }, { tries: 1, agent: lane.agent, input: { game: 'grid-daily', ...(notBy && { not_by: notBy }) } });
  }
}

export async function gridJudgeRound(now = new Date()): Promise<void> {
  if ((await policy(sql, LOOKS, false)) === true) await sql.begin((t) => judgeGrids(t as unknown as Db, now));
}
