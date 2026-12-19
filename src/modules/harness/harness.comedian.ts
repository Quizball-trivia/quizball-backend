import { config } from '../../core/config.js';
import { ConflictError, NotFoundError } from '../../core/errors.js';
import { logger } from '../../core/logger.js';
import { sql } from '../../db/index.js';
import { withoutContacts } from './harness.feedback.js';

// The Comedian: a grumpy stand-up who opens the HQ home page. He is a desk
// agent (see harness.reports.ts): once a day the backend hands him yesterday's
// real numbers and he writes about a minute of stand-up, in Georgian, roasting
// the company. His set is a report in the department 'home' with two sections:
// "set" (the lines, in order) and "facts" (what is true behind them).
// The team marks a set "laughed" or "crickets"; he sees both lists next time.
//
// Archived on 2026-12-19 (migration harness_archive_comedian): the owner no longer wants the daily set, so the
// schedule skips him and the home page does not show him. The code stays so he can be switched back on.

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
  /** His recording, once the worker has made it: where it is kept, and when in it each sentence begins. */
  audio?: unknown;
}

/** When a sentence of the roast begins in its recording (seconds), and when he starts laughing after a punchline. */
export interface VoiceMark {
  at: number;
  laughAt?: number;
}

/** Pure: a roast's recording as the worker saved it, or null when there is none or it is not well formed. */
export function recordingOf(body: unknown): { path: string; beats: VoiceMark[] } | null {
  const a = ((body ?? {}) as Body).audio as { path?: unknown; beats?: unknown } | null | undefined;
  if (!a || typeof a.path !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.mp3$/i.test(a.path) || !Array.isArray(a.beats) || !a.beats.length) return null;
  const beats: VoiceMark[] = [];
  for (const b of a.beats as Array<{ at?: unknown; laughAt?: unknown }>) {
    if (typeof b?.at !== 'number' || !Number.isFinite(b.at) || b.at < 0) return null;
    // A laugh can only come after its sentence has begun; anything else is left out and the sentence stays.
    beats.push(typeof b.laughAt === 'number' && Number.isFinite(b.laughAt) && b.laughAt >= b.at ? { at: b.at, laughAt: b.laughAt } : { at: b.at });
  }
  return { path: a.path, beats };
}

// The recordings are private (Supabase Storage, bucket made by the worker). The page gets a link that works for a few
// hours; links are kept here while they still have an hour left, so reading the home page does not sign one each time.
const VOICE_BUCKET = 'hq-comedian';
const LINK_SECONDS = 6 * 3600;
const links = new Map<string, { url: string; until: number }>();

async function linkTo(path: string): Promise<string | null> {
  const kept = links.get(path);
  if (kept && kept.until - Date.now() > 3600_000) return kept.url;
  if (!config.SUPABASE_URL || !config.SUPABASE_SERVICE_ROLE_KEY) return null;
  try {
    const base = config.SUPABASE_URL.replace(/\/$/, '');
    const res = await fetch(`${base}/storage/v1/object/sign/${VOICE_BUCKET}/${path}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${config.SUPABASE_SERVICE_ROLE_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ expiresIn: LINK_SECONDS }),
      signal: AbortSignal.timeout(8000),
    });
    const json = (await res.json().catch(() => null)) as { signedURL?: string } | null;
    if (!res.ok || !json?.signedURL) throw new Error(`storage answered ${res.status}`);
    const url = `${base}/storage/v1${json.signedURL}`;
    links.set(path, { url, until: Date.now() + LINK_SECONDS * 1000 });
    return url;
  } catch (err) {
    // A roast without its voice is still a roast: the page shows it silent.
    logger.warn({ err, path }, 'comedian: no link to the recording');
    return null;
  }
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
  return { id: r.id, day: r.day, ...parts, laughed: Number(r.laughed), crickets: Number(r.crickets), laughedBy: r.laughed_by ?? [], cricketsBy: r.crickets_by ?? [], mine: r.mine, recording: recordingOf(r.body) };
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
/** `today`: the Tbilisi day (YYYY-MM-DD) the round is for. "Yesterday" is the whole day before it, whenever this runs. */
export async function comedianSources(today: string) {
  // Yesterday in Tbilisi, from its first moment to the first moment of today.
  const from = sql`((${today}::date - 1)::timestamp AT TIME ZONE 'Asia/Tbilisi')`;
  const to = sql`(${today}::date::timestamp AT TIME ZONE 'Asia/Tbilisi')`;
  const [{ name, notes, voice }, earlier, [runs], byAgent, [live], updates, said, saidCounts] = [
    await policies(),
    await sets(null),
    // What the agents did yesterday.
    await sql<Array<{ runs: string; failed: string }>>`
      SELECT count(*) AS runs, count(*) FILTER (WHERE status IN ('failed', 'timeout')) AS failed
        FROM harness.runs
       WHERE started_at >= ${from}
         AND started_at < ${to}`,
    await sql<Array<{ name: string; runs: string; failed: string }>>`
      SELECT coalesce(a.name, r.agent_slug) AS name, count(*) AS runs, count(*) FILTER (WHERE r.status IN ('failed', 'timeout')) AS failed
        FROM harness.runs r LEFT JOIN harness.agents a ON a.slug = r.agent_slug
       WHERE r.started_at >= ${from}
         AND r.started_at < ${to}
       GROUP BY 1 ORDER BY count(*) DESC LIMIT 12`,
    await sql<Array<{ n: string }>>`
      SELECT count(*) AS n FROM harness.items
       WHERE stage = 'live'
         AND released_at >= ${from}
         AND released_at < ${to}`,
    // Changes to games that a person approved yesterday. Approval merges them into staging (harness.game-builds.ts):
    // they are not with players yet. The approval is read from its recorded event, not from the row's own
    // updated_at, which every later touch moves.
    await sql<Array<{ game_key: string; title: string }>>`
      SELECT c.game_key, c.title
        FROM harness.events e
        JOIN harness.game_changes c ON c.number = substring(e.message from '^Change ([0-9]+) approved by ')::int
       WHERE e.type = 'game_change' AND e.message LIKE 'Change % approved by % and merged into staging'
         AND e.created_at >= ${from}
         AND e.created_at < ${to}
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
    // Each roast that was recorded gets a link the page can play; the place it is kept stays here.
    const voiced = await Promise.all(
      items.map(async ({ recording, ...set }) => {
        const url = recording ? await linkTo(recording.path) : null;
        return { ...set, audio: recording && url ? { url, beats: recording.beats } : null };
      }),
    );
    return {
      name,
      // null: the agent is not set up on this server. 'archived': he is put away and writes nothing; his sets are kept.
      status: agent ? (agent.status === 'active' ? ('on' as const) : agent.status === 'archived' ? ('archived' as const) : ('paused' as const)) : null,
      writing: !!open,
      failed: last?.status === 'failed' ? (last.error ?? 'It did not work.') : null,
      sets: voiced,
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
