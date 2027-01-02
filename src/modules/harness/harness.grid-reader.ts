import { randomInt, randomUUID } from 'node:crypto';
import { sql } from '../../db/index.js';
import { releaseDay } from '../grid-daily/grid-daily.days.js';
import { boardsLeft, countriesOn, DEALABLE, gridMinScore, lockGrid, NOT_OFF, policy } from './harness.days.grid.js';
import { abandon, answerOn, event, handToJudge, type Reading, type Said, withAnswer } from './harness.days.judge.js';
import { independent } from './harness.days.readers.js';

type Db = typeof sql;
const LANE = 'grid-daily/boards';
const DAILY = 'grid-daily/';
const ONLINE = 'grid-online/';
const BATCH = 4;
type Word = Said & { model: string };
interface Board {
  id: string;
  theme: string;
  text: string;
  first?: Word;
  second?: Word;
  original?: string;
  tried?: string[];
}
interface Row {
  game: string;
  day: string;
  version: string;
  parts: Board[];
  state: string;
}
const bad = (v: Said) => v.verdict === 'weak' || !!v.doubt;
const key = (r: Row) => [r.game, r.day, r.version, r.parts[0]!.id].join(':');

// The job carries only this description. Neither a previous verdict nor a player's input reaches a reader.
async function describe(tx: Db, id: string, edition: string): Promise<Board | undefined> {
  const [b] = await tx`SELECT b.theme,b.difficulty,
    ARRAY(SELECT c.label_en FROM unnest(b.row_criteria || b.column_criteria) WITH ORDINALITY a(id,n)
      JOIN football_grid_criteria c ON c.id=a.id ORDER BY n) labels,
    jc.metrics->'cellSizes' sizes,d.cells
    FROM football_grid_boards b LEFT JOIN football_grid_board_difficulty d ON d.board_id=b.id
    LEFT JOIN football_grid_board_certifications jc ON jc.board_id=b.id AND jc.judge_version_id=(SELECT id FROM football_grid_judge_versions WHERE status='active')
    WHERE b.id=${id}`;
  if (!b || b.labels.length !== 6) return;
  const squares = Array.from({ length: 9 }, (_, i) => {
    const n = b.sizes?.[i];
    const rate = b.cells?.[i]?.rate;
    return `${b.labels[Math.floor(i / 3)]} × ${b.labels[3 + (i % 3)]}${n == null ? '' : ' (' + n + ' answers)'}${rate == null ? '' : ' solve rate ' + rate}`;
  });
  return { id, theme: b.theme, text: [edition, b.theme, b.difficulty, ...squares].join(' | ') };
}

const playable = (tx: Db) => tx`${NOT_OFF(tx)} AND ${DEALABLE(tx)} AND NOT EXISTS
  (SELECT FROM grid_daily_boards g WHERE g.board_id=b.id::text) AND NOT EXISTS (SELECT FROM grid_daily_boards g WHERE g.checksum=b.canonical_checksum)`;

// Use the same reversible event as a player report. Count the pool after the proposed removal under the writer lock.
export async function disableGrid(tx: Db, id: string): Promise<string | null> {
  await tx`LOCK TABLE football_grid_content_quarantines IN SHARE ROW EXCLUSIVE MODE`;
  const [q] = await tx`WITH target AS (
    SELECT b.* FROM football_grid_boards b JOIN football_grid_content_releases r ON r.id=b.release_id
    WHERE b.id=${id} AND r.status='published' AND ${playable(tx)}
      AND NOT EXISTS (SELECT FROM football_grid_content_quarantines q WHERE q.board_id=b.id)
  )
  INSERT INTO football_grid_content_quarantines (release_id,board_id,action,reason,actor)
    SELECT t.release_id,t.id,'disable','Both board readers found this board unfair','Day Judge'
    FROM target t WHERE (SELECT count(*) FROM (
      SELECT DISTINCT b.canonical_checksum FROM football_grid_boards b
       WHERE b.release_id=t.release_id AND b.theme=t.theme AND b.difficulty=t.difficulty AND b.id<>t.id AND ${playable(tx)}
       LIMIT 31) left_over)=31 RETURNING id`;
  return q?.id ?? null;
}

async function discover(tx: Db, today: string, night: string | null) {
  const days = await tx`SELECT d.day::text AS day,d.market,d.content_version,d.id FROM (
    SELECT day,'' AS market,content_version,board->>'boardId' AS id FROM grid_daily_days WHERE day>${today} AND NOT board ? 'reserved'
    UNION ALL SELECT day,market,content_version,content->>'boardId' FROM daily_country_days
      WHERE game='grid-daily' AND day>${today} AND out_at IS NULL AND NOT content ? 'reserved') d
    LEFT JOIN harness.day_reads r ON r.game=${DAILY} || d.market AND r.day=d.day AND r.content_version=d.content_version
    WHERE r.game IS NULL OR coalesce(r.parts->0->>'original',r.parts->0->>'id') IS DISTINCT FROM d.id
    ORDER BY d.day,d.market LIMIT 24`;
  for (const d of days) {
    const board = await describe(tx, d.id, d.market ? 'Country edition ' + d.market : 'World daily');
    if (!board) continue;
    await tx`INSERT INTO harness.day_reads(game,day,content_version,state,parts)
      VALUES (${DAILY + d.market},${d.day},${d.content_version},'reading',${tx.json([board] as never)})
      ON CONFLICT(game,day) DO UPDATE SET content_version=excluded.content_version,state='reading',parts=excluded.parts,note='',updated_at=now()`;
  }
  if (!night || (await tx`SELECT FROM harness.day_reads WHERE starts_with(game,${ONLINE}) AND day=${night}`).length) return;
  const sample = await tx`SELECT b.id FROM football_grid_boards b JOIN football_grid_content_releases r ON r.id=b.release_id
    WHERE r.status='published' AND ${playable(tx)} AND NOT EXISTS
      (SELECT FROM harness.day_reads d WHERE d.game=${ONLINE}||b.id::text AND d.day>=${night}::date-30)
    ORDER BY random() LIMIT ${BATCH}`;
  for (const { id } of sample) {
    const board = await describe(tx, id, 'Online');
    if (board)
      await tx`INSERT INTO harness.day_reads(game,day,content_version,state,parts)
      VALUES (${ONLINE + id},${night},1,'reading',${tx.json([board] as never)})`;
  }
}

async function put(tx: Db, r: Row, state: string, board: Board, note = '') {
  await tx`UPDATE harness.day_reads SET state=${state}, parts=${tx.json([board] as never)},note=${note},updated_at=now()
    WHERE game=${r.game} AND day=${r.day} AND content_version=${r.version}`;
}

async function hear(tx: Db, rows: Row[]) {
  const [open] = await tx<
    Reading[]
  >`SELECT *,created_at<now()-interval '24 hours' AS old FROM harness.day_readings WHERE game=${LANE} AND status='reading' FOR UPDATE`;
  if (!open) return false;
  const result = await answerOn(tx, LANE, open.id, open.made);
  if (result === 'waits') {
    if (!open.old) return true;
    await abandon(tx, LANE);
  }
  if (typeof result === 'string') return false;
  const [record] = await tx`SELECT model FROM harness.day_readings WHERE id=${open.id}`;
  const model = record?.model;
  if (!model || !/^(claude|gpt)-/.test(model)) return false;
  const items = withAnswer(open.made, open.answer!)[0]!.items;
  for (const item of items) {
    const r = rows.find((x) => key(x) === item.key);
    if (!r || !item.said) continue;
    const b = r.parts[0]!;
    const word = { ...item.said, model };
    if (r.state === 'second' && b.first && independent(b.first.model, model)) b.second = word;
    else if (r.state === 'reading' && !b.first) b.first = word;
    else continue;
    r.state = !bad(word) ? (b.original ? 'ready' : 'good') : b.second ? 'again' : 'second';
    if (r.state === 'again') await event(tx, 'warn', `Tic Tac Toe ${r.game} ${r.day} ${b.id}: ${b.first!.why} / ${word.why}`);
    await put(tx, r, r.state === 'ready' ? 'again' : r.state, b, word.why);
  }
  return false;
}

// The ordinary grid builders finish these reservations after the match-start barrier.
async function replace(tx: Db, r: Row, today: string) {
  const b = r.parts[0]!;
  const market = r.game.slice(DAILY.length);
  if (r.day <= today || (await policy(tx, 'days.grid-daily.store', true)) !== true) return;
  const theme = market ? (await countriesOn(tx)).find((c) => c.market === market)?.theme : b.theme;
  if (!theme) return put(tx, r, 'person', b, 'Country edition off');
  const [old] = await tx`SELECT * FROM (
    SELECT day,number,content_version,board AS content FROM grid_daily_days WHERE ${!market} AND day=${r.day}
    UNION ALL SELECT day,number,content_version,content FROM daily_country_days
      WHERE game='grid-daily' AND market=${market} AND day=${r.day} AND out_at IS NULL) d
    WHERE content_version=${r.version} AND content->>'boardId'=${b.original ?? b.id} AND NOT content ? 'reserved'
      AND day > greatest(current_date,${today}::date)+1 AND NOT EXISTS (SELECT FROM grid_daily_runs WHERE day=d.day)
      AND NOT EXISTS (SELECT FROM harness.day_wish_days WHERE game='grid-daily' AND day=d.day)`;
  if (!old) return put(tx, r, 'person', b, 'Day changed, held or too close');
  const minScore = gridMinScore(await policy(tx, 'days.grid-daily.min-score', true));
  const pool = await boardsLeft(tx, { theme, minScore, limit: 8, dealable: true });
  const approved = b.second ?? b.first;
  const next = approved && !bad(approved) && b.original && pool.find((x) => x.id === b.id);
  if (!next) {
    const tried = [...(b.tried ?? []), b.id];
    const choice = pool.find((x) => !tried.includes(x.id));
    const candidate =
      choice && tried.length <= Number(await policy(tx, 'days.readers.tries', false))
        ? await describe(tx, choice.id, market ? 'Country edition ' + market : 'World daily')
        : null;
    if (!candidate) return put(tx, r, 'person', b, 'No replacement passed');
    return put(tx, r, 'reading', { ...candidate, original: b.original ?? b.id, tried });
  }
  const version = randomInt(1, 2 ** 32);
  const board = tx.json({ boardId: next.id, checksum: next.checksum, reserved: randomUUID() });
  const updated = market
    ? await tx`UPDATE daily_country_days SET content=${board},content_version=${version}
        WHERE game='grid-daily' AND market=${market} AND day=${r.day} AND content_version=${r.version} AND content=${tx.json(old.content)} AND out_at IS NULL`
    : await tx`UPDATE grid_daily_days SET board=${board},content_version=${version}
        WHERE day=${r.day} AND content_version=${r.version} AND board=${tx.json(old.content)}`;
  if (updated.count) {
    await tx`INSERT INTO harness.replaced_days(game,day,number,content_version,content,new_version,plan)
      VALUES (${r.game},${r.day},${old.number},${r.version},${tx.json(old.content)},${version},${'grid-' + randomUUID()})`;
    await put(tx, r, 'good', b, 'Replacement reserved');
  }
}

export async function readGridBoards(tx: Db, now: Date) {
  if ((await policy(tx, 'days.grid-daily.judge', false)) !== true) return;
  await tx`SET LOCAL statement_timeout = '20s'`;
  await lockGrid(tx, '5s');
  if ((await policy(tx, 'days.grid-daily.judge', true)) !== true) return;
  const today = releaseDay(now);
  const local = new Date(now.getTime() + 4 * 3600000);
  const night = local.toISOString().slice(0, 10);
  await discover(tx, today, local.getUTCHours() < 6 ? night : null);
  const rows = await tx<Row[]>`SELECT game,day::text,content_version::text AS version,state,parts FROM harness.day_reads
    WHERE ((starts_with(game,${DAILY}) AND day>${today}) OR (starts_with(game,${ONLINE}) AND day>=${night}::date-1))
      AND state IN ('reading','second','again') ORDER BY day,game FOR UPDATE`;
  if (await hear(tx, rows)) return;
  const change = (await policy(tx, 'days.readers.replace', true)) === true;
  for (const r of rows.filter((x) => x.state === 'again' || x.state === 'ready').slice(0, BATCH)) {
    const b = r.parts[0]!;
    if (!r.game.startsWith(ONLINE)) {
      if (change) await replace(tx, r, today);
      continue;
    }
    if (!b.second || !b.first || !independent(b.first.model, b.second.model)) continue;
    const id = await disableGrid(tx, b.id);
    await put(tx, r, 'person', b, id ? 'Quarantine ' + id : 'Kept to protect the pool');
  }
  const pending = rows.filter((r) => r.state === 'second' || r.state === 'reading');
  const first = pending.find((r) => r.state === 'second') ?? pending[0];
  if (!first) return;
  const [limits] = await tx`SELECT count(*)::int AS calls,
    bool_or(status='failed' AND finished_at>now()-interval '3 hours') AS rest,
    EXISTS(SELECT FROM harness.worker_skills WHERE skill='day_judge:grid-daily' AND seen_at>now()-interval '2 hours') AS able
    FROM harness.day_readings WHERE game=${LANE} AND created_at>now()-interval '24 hours'`;
  if (!limits?.able || limits.rest || !(limits.calls < Number(await policy(tx, 'days.readers.per_day', false)))) return;
  const maker = first.parts[0]!.first?.model;
  const batch = pending.filter((r) => r.parts[0]!.first?.model === maker).slice(0, BATCH);
  await handToJudge(
    tx,
    LANE,
    today,
    [{ day: today, number: 1, contentVersion: 1, content: {} }],
    [batch.map((r) => ({ key: key(r), text: r.parts[0]!.text }))],
    { kept: new Map(), seen: '' },
    { tries: 1, agent: maker ? 'day-judge-second' : 'day-judge', input: { game: 'grid-daily', ...(maker && { not_by: maker }) } },
  );
}

export async function gridReaderRound() {
  if ((await policy(sql, 'days.grid-daily.judge', false)) === true) await sql.begin((t) => readGridBoards(t as unknown as Db, new Date()));
}
