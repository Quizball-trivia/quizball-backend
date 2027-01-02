import { sql, withStatementTimeout } from '../../db/index.js';
import { gameRows } from '../games/game-table.js';
import { usableSeat, type SeatRow } from './harness.output.seats.js';

const local = (now: Date) => new Date(now.getTime() + 4 * 3600_000).toISOString();
// One game is booked under several ids (Kick Off: zone-match, zone_match); they are one line, under the name people see.
const names: Record<string, string> = Object.fromEntries([
  ...gameRows().flatMap(({ key, name, ids }) => [key, ids.hq, ids.kind, ids.daily, ids.room, ids.duel]
    .filter((id): id is string => !!id).map(id => [id, name])),
  ['conexiones_rooms', 'Connections'], ['shared-bank', 'shared-bank'],
]);
// Work that belongs to no one game has a line of its own: by its kind of job, or by its agent where it is no job of the queue.
const work: Record<string, string> = {
  refusal_read: 'Refused answers', answer_hunt: 'Answer Tester', transfer_news: 'Transfer Scout', transfer_played: 'Transfer Scout', quality_read: 'Quality Reader',
  day_judge: 'Day Judge', doubt_check: 'Checks of live questions', repeat_sample: 'Weekly reading for repeats', show_check: 'Monday show', feedback_read: 'Feedback',
  report: 'Reports and ideas', idea_scout: 'Reports and ideas', job_cause: 'Jobs of the data server', 'words-reader-claude': 'Player reports', 'words-reader-codex': 'Player reports', 'local-helper': 'Local questions', 'local-checker': 'Local questions',
};
const makers = ['claude', 'codex'];

export const makerCosts = {
  // A clock hour with at least one observation of no usable seat. No samples means unknown.
  async sample(now = new Date()) {
    const seats = await sql<SeatRow[]>`SELECT provider, status, reserved_for_people, soft_pct, state, blocked_until, windows FROM harness.accounts`;
    const hour = Number(local(now).slice(11, 13));
    const missing = makers.filter(m => !seats.some(s => s.provider === m && s.state !== 'auth' && usableSeat(s, now)));
    await sql`
      INSERT INTO harness.maker_cost_days AS d (day,game,observed,unavailable)
      SELECT ${local(now).slice(0, 10)}, 'accounts-' || m, set_bit(0::bit(24),${hour},1),
        set_bit(0::bit(24),${hour},(m = ANY(${missing}::text[]))::int) FROM unnest(${makers}::text[]) m
      ON CONFLICT(day,game) DO UPDATE SET observed=coalesce(d.observed,0::bit(24)) | excluded.observed,
        unavailable=coalesce(d.unavailable,0::bit(24)) | excluded.unavailable`;
  },

  // Daily throughput: all attempts started that day divided by units released that day.
  // Revisit the fortnight for later refusals. A batch shares its runs and tokens equally.
  async runDue(now = new Date()) {
    const hour = Number(local(now).slice(11, 13));
    const today = local(now).slice(0, 10);
    await withStatementTimeout(async transaction => {
      const tx = transaction as unknown as typeof sql;
      // `old`: a day shown was counted before checks were told apart. That is counted again at once, by day too.
      const [due] = await tx`SELECT pg_try_advisory_xact_lock(hashtext('harness.maker-costs')) AS mine,
        EXISTS (SELECT FROM harness.maker_cost_days WHERE day >= ${today}::date-14 AND day < ${today} AND game NOT LIKE 'accounts-%' AND check_cents IS NULL) AS old,
        EXISTS (SELECT FROM harness.maker_cost_days WHERE day=${today}::date-1 AND game='accounts-claude' AND counted) AS done`;
      if (!due?.mine || (!due.old && (due.done || hour < 1 || hour >= 8))) return;
      await tx`INSERT INTO harness.maker_cost_days(day,game,counted)
        SELECT ${today}::date-i, 'accounts-' || m, true FROM generate_series(1,14) i CROSS JOIN unnest(${makers}::text[]) m
        ON CONFLICT(day,game) DO UPDATE SET counted=true`;
      await tx`DELETE FROM harness.maker_cost_days WHERE day >= ${today}::date-14 AND day < ${today} AND game NOT LIKE 'accounts-%'`;
      await tx`
        WITH bounds AS (SELECT (${today}::date-14)::timestamp AT TIME ZONE 'Asia/Tbilisi' lo,
                                ${today}::date::timestamp AT TIME ZONE 'Asia/Tbilisi' hi),
        spent AS (
          SELECT (started_at AT TIME ZONE 'Asia/Tbilisi')::date AS day, job_id, agent_slug, count(*) n,
                 sum(tokens_in::bigint + tokens_out) tokens, sum(cost_cents) cents
          FROM harness.runs, bounds WHERE started_at >= lo AND started_at < hi GROUP BY 1,2,3
        ), links AS (
          SELECT s.*, j.kind, coalesce(CASE WHEN c.game='bank' THEN 'shared-bank' ELSE c.game END,t.kind,d.game,planned.game,w.game,CASE WHEN j.kind LIKE 'goal_%' THEN 'guess-the-goal'
            WHEN i.id IS NOT NULL OR b.id IS NOT NULL THEN coalesce(b.local_game,b.for_game,'shared-bank')
            ELSE j.input->>'game' END) game,
            CASE WHEN c.game='conexiones_rooms' THEN (c.result->>'turnedDown')::numeric
                 WHEN c.id IS NOT NULL THEN (c.result->>'turnedDown')::numeric / nullif(jsonb_array_length(c.asked),0)
                 WHEN (i.stage='rejected' OR made.stage='rejected' OR d.status='dropped' OR planned.status='dropped' OR t.state IN ('refused','dropped')
              OR g.state IN ('refused','dropped') OR w.status='turned_down') THEN 1 ELSE 0 END refused,
            CASE WHEN c.game<>'conexiones_rooms' THEN cents ELSE 0 END checked,
            count(*) OVER (PARTITION BY s.day,s.job_id,s.agent_slug)::numeric parts
          FROM spent s LEFT JOIN harness.jobs j ON j.id=s.job_id
          LEFT JOIN harness.content_rounds c ON c.id=j.content_round_id
          LEFT JOIN harness.items i ON i.id=j.item_id
          LEFT JOIN harness.items made ON j.item_id IS NULL AND made.brief_id=j.brief_id
          LEFT JOIN harness.briefs b ON b.id=coalesce(i.brief_id,j.brief_id)
          LEFT JOIN harness.day_rounds d ON d.id=j.day_round_id
          LEFT JOIN harness.day_rounds planned ON j.kind='round_plan' AND planned.plan_job_id=j.id
          LEFT JOIN harness.content_write_items w ON w.request_id=j.write_request_id
          LEFT JOIN harness.goal_boards g ON j.kind LIKE 'goal_%' AND g.id::text=j.input->>'board'
          LEFT JOIN LATERAL jsonb_array_elements(CASE WHEN j.kind LIKE 'types_%' AND jsonb_typeof(j.input->'items')='array'
            THEN j.input->'items' ELSE '[]' END) x ON true
          LEFT JOIN harness.type_drafts t ON t.id::text=x->>'id'
        ), released AS (
          SELECT i.released_at at_time, coalesce(b.local_game,b.for_game,'shared-bank') game FROM harness.items i LEFT JOIN harness.briefs b ON b.id=i.brief_id
          UNION ALL SELECT finished_at,game FROM harness.content_rounds WHERE game='conexiones_rooms' AND result->>'added'='1' AND status='done'
          UNION ALL SELECT updated_at,game FROM harness.day_rounds WHERE status='used'
          UNION ALL SELECT published_at,kind FROM harness.type_drafts
          UNION ALL SELECT decided_at,'guess-the-goal' FROM harness.goal_boards WHERE state='live'
          UNION ALL SELECT decided_at,game FROM harness.content_write_items WHERE status='added'
        ), totals AS (
          SELECT day,coalesce(${tx.json(names)}::jsonb ->> game,${tx.json(work)}::jsonb ->> kind,${tx.json(work)}::jsonb ->> agent_slug,'unassigned') AS line,0 live,n/parts runs,tokens/parts tokens,coalesce(refused,0)*tokens/parts refused,cents/parts cents,checked/parts checked FROM links
          UNION ALL SELECT (at_time AT TIME ZONE 'Asia/Tbilisi')::date,coalesce(${tx.json(names)}::jsonb ->> game,'unassigned'),1,0,0,0,0,0 FROM released,bounds WHERE at_time >= lo AND at_time < hi
        )
        INSERT INTO harness.maker_cost_days(day,game,live,runs,tokens,refused_tokens,list_cents,check_cents)
        SELECT day,line,sum(live),sum(runs),sum(tokens),sum(refused),sum(cents),sum(checked) FROM totals GROUP BY 1,2`;
    }, 5000);
  },

  page(board: { price: string; rows: Record<string, unknown>[]; tables?: Record<string, Record<string, unknown>[]> }) {
    const text = (x: unknown) => String(x ?? '—').replaceAll('&', '&amp;').replaceAll('<', '&lt;');
    const table = (items: Record<string, unknown>[]) => {
      if (!items.length) return '<p>No observations.</p>';
      const columns = Object.keys(items[0]!);
      const rows = items.map(row => '<tr>' + columns.map(k => '<td>' + text(row[k]) + '</td>').join('') + '</tr>');
      return `<table><thead><tr>${columns.map(k => '<th>'+text(k.replaceAll('_',' '))+'</th>').join('')}</tr></thead><tbody>${rows.join('')}</tbody></table>`;
    };
    return `<!doctype html><meta charset="utf-8"><title>HQ · Question costs</title>
      <style>body{font:15px system-ui;margin:2rem}table{border-collapse:collapse}th,td{padding:.5rem;text-align:right;border-bottom:1px solid #ddd}th{position:sticky;top:0;background:#eee}</style>
      <h1>Question costs</h1><p>Georgia days · ${text(board.price)}. A dash means unknown or no denominator.</p>
      <p>Daily runs and tokens divided by releases that day. Batches split equally. Refused share is a fraction of tokens.
      Account rows count observed clock hours with no usable account.</p>
      <p>Check cents are the part of a line’s cost that went on checking what is already in the game. Those checks publish nothing.</p>
      ${table(board.rows)}
      <p>False includes alarms cleared with no recorded intervention. Waiting is the last sampled inbox.
      Checks count only for the stored version before opening. No recorded check does not prove none occurred.</p>
      ${Object.entries(board.tables ?? {}).map(([title, rows]) => '<h2>'+text(title)+'</h2>'+table(rows)).join('')}`;
  },

  async board() {
    const rows = await sql`SELECT day::text,game,live,runs::float,tokens::float,refused_tokens::float,
      tokens_per_live::float,runs_per_live::float,refused_share::float,list_cents::float,check_cents::float,hours_seen,hours_without_account
      FROM harness.maker_cost_days WHERE day >= (now() AT TIME ZONE 'Asia/Tbilisi')::date-14 ORDER BY day DESC,game`;
    return { price: 'USD cents at list price, nothing is paid', rows };
  },
};
