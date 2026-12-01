import { ConflictError, NotFoundError } from '../../core/errors.js';
import { sql } from '../../db/index.js';
import { withoutContacts } from './harness.feedback.js';

// The Comedian: a grumpy stand-up who opens the HQ home page. He is a desk
// agent (see harness.reports.ts): once a day the backend hands him yesterday's
// real numbers and he writes about a minute of stand-up, in Georgian, roasting
// the company. His set is a report in the department 'home' with two sections:
// "set" (the lines, in order) and "facts" (what is true behind them).
// The team marks a set "laughed" or "crickets"; he sees both lists next time.

export const COMEDIAN = 'comedian';
export const REACTIONS = ['laughed', 'crickets'] as const;
export type Reaction = (typeof REACTIONS)[number];

/** How many of his earlier sets he is shown, and HQ lists. */
const EARLIER = 14;
/** How many of the players' newest messages he is handed, and how much of each. */
const FEEDBACK = 40;
const FEEDBACK_CHARS = 400;

interface Body {
  summary?: unknown;
  sections?: Array<{ heading?: unknown; points?: unknown }>;
}

/** Pure: the lines and the facts of a saved set, or null when the report is not a set (no lines). */
export function setParts(body: unknown): { teaser: string; lines: string[]; facts: string[] } | null {
  const b = (body ?? {}) as Body;
  const points = (heading: string): string[] => {
    const s = Array.isArray(b.sections) ? b.sections.find((x) => typeof x?.heading === 'string' && x.heading.trim().toLowerCase() === heading) : undefined;
    return Array.isArray(s?.points) ? s.points.filter((p): p is string => typeof p === 'string' && p.trim().length > 0) : [];
  };
  const lines = points('set');
  if (!lines.length) return null;
  return { teaser: typeof b.summary === 'string' ? b.summary : '', lines, facts: points('facts') };
}

interface SetRow {
  id: string;
  body: unknown;
  day: string;
  laughed: string | number;
  crickets: string | number;
  /** Who marked it, in the order they did. */
  laughed_by: string[] | null;
  crickets_by: string[] | null;
  mine: Reaction | null;
}

/** Pure: a set as HQ shows it, or null when the report holds no lines. */
export function setView(r: SetRow) {
  const parts = setParts(r.body);
  if (!parts) return null;
  return { id: r.id, day: r.day, ...parts, laughed: Number(r.laughed), crickets: Number(r.crickets), laughedBy: r.laughed_by ?? [], cricketsBy: r.crickets_by ?? [], mine: r.mine };
}

const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '');

async function policies(): Promise<{ name: string; notes: string; voice: string }> {
  const rows = await sql<Array<{ key: string; value: unknown }>>`SELECT key, value FROM harness.policies WHERE key IN ('comedian.name', 'comedian.notes', 'comedian.voice')`;
  const of = (key: string) => text(rows.find((r) => r.key === key)?.value);
  return { name: of('comedian.name'), notes: of('comedian.notes'), voice: of('comedian.voice') };
}

/** His newest sets with how the team took them, newest first. `userId`: whose own mark to include. */
async function sets(userId: string | null) {
  const rows = await sql<SetRow[]>`
    SELECT r.id, r.body, to_char(r.created_at AT TIME ZONE 'Asia/Tbilisi', 'YYYY-MM-DD') AS day,
           count(x.user_id) FILTER (WHERE x.reaction = 'laughed') AS laughed,
           count(x.user_id) FILTER (WHERE x.reaction = 'crickets') AS crickets,
           array_agg(x.user_name ORDER BY x.created_at) FILTER (WHERE x.reaction = 'laughed') AS laughed_by,
           array_agg(x.user_name ORDER BY x.created_at) FILTER (WHERE x.reaction = 'crickets') AS crickets_by,
           max(x.reaction) FILTER (WHERE x.user_id = ${userId}::uuid) AS mine
      FROM harness.reports r
      LEFT JOIN harness.report_reactions x ON x.report_id = r.id
     WHERE r.agent_slug = ${COMEDIAN} AND r.status = 'ready'
     GROUP BY r.id
     ORDER BY r.created_at DESC
     LIMIT ${EARLIER}`;
  return rows.map(setView).filter((s) => s !== null);
}

/** What only the comedian is handed, on top of the numbers every desk agent gets. */
export async function comedianSources() {
  const [{ name, notes, voice }, earlier, [runs], byAgent, [live], updates, said, saidCounts] = [
    await policies(),
    await sets(null),
    // Yesterday in Tbilisi, whole: what the agents did.
    await sql<Array<{ runs: string; failed: string }>>`
      SELECT count(*) AS runs, count(*) FILTER (WHERE status IN ('failed', 'timeout')) AS failed
        FROM harness.runs
       WHERE started_at >= (date_trunc('day', now() AT TIME ZONE 'Asia/Tbilisi') - interval '1 day') AT TIME ZONE 'Asia/Tbilisi'
         AND started_at < date_trunc('day', now() AT TIME ZONE 'Asia/Tbilisi') AT TIME ZONE 'Asia/Tbilisi'`,
    await sql<Array<{ name: string; runs: string; failed: string }>>`
      SELECT coalesce(a.name, r.agent_slug) AS name, count(*) AS runs, count(*) FILTER (WHERE r.status IN ('failed', 'timeout')) AS failed
        FROM harness.runs r LEFT JOIN harness.agents a ON a.slug = r.agent_slug
       WHERE r.started_at >= (date_trunc('day', now() AT TIME ZONE 'Asia/Tbilisi') - interval '1 day') AT TIME ZONE 'Asia/Tbilisi'
         AND r.started_at < date_trunc('day', now() AT TIME ZONE 'Asia/Tbilisi') AT TIME ZONE 'Asia/Tbilisi'
       GROUP BY 1 ORDER BY count(*) DESC LIMIT 12`,
    await sql<Array<{ n: string }>>`
      SELECT count(*) AS n FROM harness.items
       WHERE stage = 'live'
         AND released_at >= (date_trunc('day', now() AT TIME ZONE 'Asia/Tbilisi') - interval '1 day') AT TIME ZONE 'Asia/Tbilisi'
         AND released_at < date_trunc('day', now() AT TIME ZONE 'Asia/Tbilisi') AT TIME ZONE 'Asia/Tbilisi'`,
    // Changes to games that a person approved yesterday. Approval merges them into staging (harness.game-builds.ts):
    // they are not with players yet. The approval is read from its recorded event, not from the row's own
    // updated_at, which every later touch moves.
    await sql<Array<{ game_key: string; title: string }>>`
      SELECT c.game_key, c.title
        FROM harness.events e
        JOIN harness.game_changes c ON c.number = substring(e.message from '^Change ([0-9]+) approved by ')::int
       WHERE e.type = 'game_change' AND e.message LIKE 'Change % approved by % and merged into staging'
         AND e.created_at >= (date_trunc('day', now() AT TIME ZONE 'Asia/Tbilisi') - interval '1 day') AT TIME ZONE 'Asia/Tbilisi'
         AND e.created_at < date_trunc('day', now() AT TIME ZONE 'Asia/Tbilisi') AT TIME ZONE 'Asia/Tbilisi'
       ORDER BY e.created_at DESC LIMIT 20`,
    // What players wrote in the last 30 days, newest first: the words only, never who wrote them (as for the
    // Feedback Reader, harness.feedback.ts), and with any address or number typed into the message blanked before
    // it is cut. English where the reader translated it.
    await sql<Array<{ category: string; game: string | null; rating: number | null; words: string; day: string }>>`
      SELECT category, game, rating, coalesce(english, message) AS words,
             to_char(received_at AT TIME ZONE 'Asia/Tbilisi', 'YYYY-MM-DD') AS day
        FROM harness.feedback
       WHERE received_at >= now() - interval '30 days'
       ORDER BY received_at DESC LIMIT ${FEEDBACK}`,
    await sql<Array<{ category: string; week: string; month: string }>>`
      SELECT category, count(*) FILTER (WHERE received_at >= now() - interval '7 days') AS week, count(*) AS month
        FROM harness.feedback
       WHERE received_at >= now() - interval '30 days'
       GROUP BY 1 ORDER BY count(*) DESC`,
  ] as const;
  return {
    stageName: name,
    ownersNotes: notes,
    // How he talks, in the owners' words; empty = the character the worker knows.
    voice,
    // Newest first. He must not repeat these, and is told which ones the team laughed at.
    // Counts only: who laughed is the team's business, not his.
    earlierSets: earlier.map((s) => ({ day: s.day, lines: s.lines, laughed: s.laughed, crickets: s.crickets })),
    // Game changes approved yesterday and merged into staging; the game is still its key here (harness.reports.ts gives it its name).
    updatesYesterday: updates.map((u) => ({ gameKey: u.game_key, title: u.title, state: 'approved, merged into staging, not yet with players' as const })),
    // Bugs, complaints, ideas and ratings from players. `said` is the newest of them, not all: the counts are the whole.
    playerFeedback: {
      countsByKind: saidCounts.map((c) => ({ kind: c.category, last7Days: Number(c.week), last30Days: Number(c.month) })),
      newest: said.map((f) => ({ day: f.day, kind: f.category, ...(f.game ? { game: f.game } : {}), ...(f.rating ? { stars: f.rating } : {}), words: withoutContacts(f.words).slice(0, FEEDBACK_CHARS) })),
    },
    agentsYesterday: {
      runs: Number(runs?.runs ?? 0),
      failed: Number(runs?.failed ?? 0),
      newQuestionsLive: Number(live?.n ?? 0),
      byAgent: byAgent.map((a) => ({ agent: a.name, runs: Number(a.runs), failed: Number(a.failed) })),
    },
  };
}
export type ComedianSources = Awaited<ReturnType<typeof comedianSources>>;

export const comedian = {
  /** The home page's opener: his name, whether he is on, and his newest sets with the reader's own mark. */
  async get(userId: string | null) {
    const [{ name }, [agent], [open], [last], items] = [
      await policies(),
      await sql<Array<{ status: string }>>`SELECT status FROM harness.agents WHERE slug = ${COMEDIAN}`,
      await sql<Array<{ id: string }>>`SELECT id FROM harness.reports WHERE agent_slug = ${COMEDIAN} AND status = 'writing' LIMIT 1`,
      // Only the newest counts: an old failure under a newer set is history.
      await sql<Array<{ status: string; error: string | null }>>`SELECT status, error FROM harness.reports WHERE agent_slug = ${COMEDIAN} ORDER BY created_at DESC LIMIT 1`,
      await sets(userId),
    ] as const;
    return {
      name,
      // null: the agent is not set up on this server.
      status: agent ? (agent.status === 'active' ? ('on' as const) : ('paused' as const)) : null,
      writing: !!open,
      failed: last?.status === 'failed' ? (last.error ?? 'It did not work.') : null,
      sets: items,
    };
  },

  /** A person marks a set, changes the mark, or takes it back (null). `by` is their name as the team sees it. */
  async react(id: string, userId: string, by: string, reaction: Reaction | null) {
    const [row] = await sql<Array<{ status: string }>>`SELECT status FROM harness.reports WHERE id = ${id} AND agent_slug = ${COMEDIAN}`;
    if (!row) throw new NotFoundError('That set no longer exists.');
    if (row.status !== 'ready') throw new ConflictError('That set is not there to be judged.');
    if (reaction === null) await sql`DELETE FROM harness.report_reactions WHERE report_id = ${id} AND user_id = ${userId}::uuid`;
    else
      await sql`
        INSERT INTO harness.report_reactions (report_id, user_id, user_name, reaction) VALUES (${id}, ${userId}::uuid, ${by.slice(0, 120)}, ${reaction})
        ON CONFLICT (report_id, user_id) DO UPDATE SET reaction = EXCLUDED.reaction, user_name = EXCLUDED.user_name, created_at = now()`;
    const [n] = await sql<Array<{ laughed: string; crickets: string; laughed_by: string[] | null; crickets_by: string[] | null }>>`
      SELECT count(*) FILTER (WHERE reaction = 'laughed') AS laughed, count(*) FILTER (WHERE reaction = 'crickets') AS crickets,
             array_agg(user_name ORDER BY created_at) FILTER (WHERE reaction = 'laughed') AS laughed_by,
             array_agg(user_name ORDER BY created_at) FILTER (WHERE reaction = 'crickets') AS crickets_by
        FROM harness.report_reactions WHERE report_id = ${id}`;
    return { id, laughed: Number(n?.laughed ?? 0), crickets: Number(n?.crickets ?? 0), laughedBy: n?.laughed_by ?? [], cricketsBy: n?.crickets_by ?? [], mine: reaction };
  },
};
