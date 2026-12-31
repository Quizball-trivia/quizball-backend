/**
 * The Monday show's default game: one Sky Shot round of ten typed questions. When nobody has stored a pack for a
 * show night (by hand or from HQ), one is built here from the Sky Shot question library and stored like any other
 * pack, so the host's Start always plays Sky Shot. A pack stored later replaces it, until the host presses Start.
 *
 * A show never asks what a daily or an earlier show asked, also not in other words (sky-shot.repeats.ts). Only when
 * fewer than ten such questions are left does it fill up, so that there is a show at all: with questions whose daily is
 * over (the oldest first), then with the ones waiting in the furthest daily. HQ warns days before (harness.output.ts).
 * A question is used by one show only.
 */

import { logger } from '../../../core/logger.js';
import { sql } from '../../../db/index.js';
import { releaseDay } from '../../daily/daily.calendar.js';
import { inKickOffPool } from '../../room/content-checks.js';
import { isPeople, type AnswerKind } from '../../sky-shot/sky-shot.rules.js';
import { loadIndex } from '../../../core/index-build.js';
import { askedBefore, printFor, repeatsAmong } from '../../sky-shot/sky-shot.repeats.js';
import { lockContent, playableSteps, reviewedEnough } from '../../sky-shot/sky-shot.seed.js';
import { lockShowNight } from './index.js';
import { showPackSchema, type ShowPack } from './show-pack.js';

type Db = typeof sql;

export const DEFAULT_SHOW_QUESTIONS = 10;
const TITLE = { ka: 'Longshot', en: 'Longshot' };

export interface DefaultPackSource { id: string; content: unknown }
type ShowQuestion = ShowPack['rounds'][number]['questions'][number];

/** How a prompt is compared with the ones earlier shows asked. */
export const promptKey = (text: unknown): string => (typeof text === 'string' ? text.normalize('NFC').toLowerCase().replace(/\s+/g, ' ').trim() : '');

/** Pure: a library question as the show plays it; null when it has no Georgian or English wording. */
export function skyShowQuestion(content: unknown, libraryId?: string): ShowQuestion | null {
  const c = (content ?? {}) as { kind?: AnswerKind; rule?: string; open?: boolean; question?: Record<string, unknown>; answers?: Array<{ name?: Record<string, string>; alt?: string[]; tier?: number }> };
  const ka = typeof c.question?.['ka'] === 'string' ? c.question['ka'].trim() : '';
  const en = typeof c.question?.['en'] === 'string' ? c.question['en'].trim() : '';
  if (!ka || !en || !Array.isArray(c.answers)) return null;
  return {
    prompt: { ka, en },
    sky: {
      people: isPeople(c.kind as AnswerKind),
      ...(libraryId ? { library_id: libraryId } : {}),
      answers: c.answers.map((a) => ({ n: a.name ?? {}, a: a.alt ?? [], t: a.tier ?? 0 })),
      ...(c.kind ? { kind: c.kind } : {}), ...(c.rule ? { rule: c.rule } : {}), ...(typeof c.open === 'boolean' ? { open: c.open } : {}),
    },
  };
}

/** How a library id is kept among the questions earlier shows asked (never the same as a wording). */
export const libraryKey = (id: string): string => `id:${id}`;

/**
 * Pure: the default pack for one show night from library questions in the order given, skipping every question an
 * earlier show asked: by its library id (a wording corrected since does not bring it back) or by its wording in
 * either language (a pack loaded by hand carries no id). `asked` holds libraryKey and promptKey values. Null when
 * fewer than ten are left.
 */
export function defaultShowPack(slug: string, eventDate: string, sources: readonly DefaultPackSource[], asked: ReadonlySet<string>): ShowPack | null {
  const questions: ShowQuestion[] = [];
  const taken = new Set<string>();
  for (const source of sources) {
    if (questions.length >= DEFAULT_SHOW_QUESTIONS) break;
    const question = skyShowQuestion(source.content, source.id);
    if (!question) continue;
    const keys = [libraryKey(source.id), promptKey(question.prompt.ka), promptKey(question.prompt.en)];
    if (keys.some((key) => asked.has(key) || taken.has(key))) continue;
    keys.forEach((key) => taken.add(key));
    questions.push(question);
  }
  if (questions.length < DEFAULT_SHOW_QUESTIONS) return null;
  const parsed = showPackSchema.safeParse({ slug, eventDate, rounds: [{ kind: 'sky_shot', title: TITLE, questions }] });
  return parsed.success ? parsed.data : null;
}

export type DefaultPackOutcome = 'stored' | 'built' | 'short' | 'unavailable';

/** A night that could not get a default pack is not asked again for a while: the orchestrator calls this every tick. */
const RETRY_MS = 5 * 60_000;
const settled = new Map<string, { outcome: DefaultPackOutcome; at: number }>();

/** Stores the default pack for a show night that has none. Never replaces a stored pack. */
export async function ensureDefaultShowPack(slug: string, eventDate: string, now: Date = new Date()): Promise<DefaultPackOutcome> {
  const nightKey = `${slug}:${eventDate}`;
  const known = settled.get(nightKey);
  if (known && (known.outcome === 'stored' || known.outcome === 'built' || now.getTime() - known.at < RETRY_MS)) return known.outcome;
  const remember = (outcome: DefaultPackOutcome): DefaultPackOutcome => {
    if (settled.size >= 20) settled.clear();
    settled.set(nightKey, { outcome, at: now.getTime() });
    return outcome;
  };
  const [has] = await sql`SELECT 1 FROM wl_show_packs WHERE slug = ${slug} AND event_date = ${eventDate}::date`;
  if (has) return remember('stored');
  try {
    // Read before the locks are taken, so that no day waits for it.
    await askedBefore(sql as never);
    const outcome = await sql.begin(async (transaction) => {
      const tx = transaction as unknown as Db;
      // Every show pack's draw lock first, as the pack loader and the HQ builder take it: Kick Off publishes only under
      // it, so a question free of Kick Off below stays free until this pack is stored. Then the lock every pack load
      // and the host's Start take: a pack loaded by hand at this moment wins.
      await tx`SELECT pg_advisory_xact_lock(hashtext('harness_show_pack_build'))`;
      await lockShowNight(tx, slug, eventDate);
      const [stored] = await tx`SELECT 1 FROM wl_show_packs WHERE slug = ${slug} AND event_date = ${eventDate}::date`;
      if (stored) return 'stored' as const;
      // The days are built and changed under this one: a day and this show never take the same question at once.
      await lockContent(tx as never);
      const asked = new Set<string>();
      const earlier = await tx<Array<{ prompts: unknown; ids: unknown }>>`
        SELECT jsonb_path_query_array(pack, '$.rounds[*].questions[*].prompt.*') AS prompts,
               jsonb_path_query_array(pack, '$.rounds[*].questions[*].sky.library_id') AS ids
        FROM wl_show_packs WHERE slug = ${slug}`;
      for (const row of earlier) {
        for (const text of Array.isArray(row.prompts) ? row.prompts : []) asked.add(promptKey(text));
        for (const id of Array.isArray(row.ids) ? row.ids : []) if (typeof id === 'string') asked.add(libraryKey(id));
      }
      // Ready questions, never one Kick Off holds (a show reveals answers): in no daily, then daily over (earliest day
      // first), then waiting in a daily (furthest day first).
      const today = releaseDay(now);
      const rows = await tx<Array<DefaultPackSource & { source: string; origin: unknown; hash: string; day: string | null }>>`
        SELECT q.id, q.content, md5(q.content::text) AS hash, daily.day::text AS day, q.source, CASE WHEN q.source = 'agent' THEN q.origin END AS origin
        FROM sky_shot_questions q
        LEFT JOIN LATERAL (
          SELECT min(d.day) AS day FROM sky_shot_days d, jsonb_array_elements(d.prompts->'prompts') AS p WHERE p->>'id' = q.id
        ) daily ON true
        WHERE q.status = 'ready'
          AND NOT ${inKickOffPool(sql`q.id`, sql`q.content->'question'`)}
        ORDER BY CASE WHEN daily.day IS NULL THEN 0 WHEN daily.day < ${today}::date THEN 1 ELSE 2 END,
                 CASE WHEN daily.day < ${today}::date THEN daily.day END,
                 daily.day DESC NULLS LAST, q.seq`;
      const sources = [];
      // One an earlier show asked is out first: it must not stand for another one below.
      const askedAlready = (row: DefaultPackSource) => { const q = skyShowQuestion(row.content, row.id); return !q || [libraryKey(row.id), promptKey(q.prompt.ka), promptKey(q.prompt.en)].some((key) => asked.has(key)); };
      for (const row of rows) if (!askedAlready(row) && reviewedEnough(row) && (await loadIndex(playableSteps(row)))) sources.push({ ...row, print: await printFor(`${row.id}:${row.hash}`, row.id, () => row.content) });
      const before = await askedBefore(tx as never);
      const free = sources.filter((s) => s.day === null);
      const old = await repeatsAmong(free.map((s) => s.print), before);
      const fresh = free.filter((s) => !old.has(s.id));
      const rest = sources.filter((s) => s.day !== null);
      const twice = await repeatsAmong([...fresh, ...rest].map((s) => s.print), before.filter((a) => a.show !== null));
      const pack = defaultShowPack(slug, eventDate, [...fresh, ...rest].filter((s) => !twice.has(s.id)), asked);
      if (!pack) return 'short' as const;
      const again = new Set(rest.map((s) => s.id));
      const repeated = pack.rounds.flatMap((r) => r.questions).filter((q) => again.has(q.sky?.library_id ?? '')).length;
      if (repeated) logger.warn({ slug, eventDate, repeated }, 'WL show: too few new questions, the default pack repeats questions of the daily');
      await tx`
        INSERT INTO wl_show_packs (slug, event_date, pack) VALUES (${slug}, ${eventDate}::date, ${sql.json(pack as never)})
        ON CONFLICT (slug, event_date) DO NOTHING`;
      return 'built' as const;
    });
    if (outcome === 'built') logger.warn({ slug, eventDate }, 'WL show: default Sky Shot pack stored');
    if (outcome === 'short') logger.warn({ slug, eventDate }, 'WL show: fewer than ten Sky Shot questions are free for a default pack');
    return remember(outcome);
  } catch (error) {
    // No Sky Shot library on this database (42P01): the show then needs a pack loaded by hand.
    if ((error as { code?: string } | null)?.code !== '42P01') throw error;
    logger.warn({ slug, eventDate }, 'WL show: no Sky Shot library here, so no default pack');
    return remember('unavailable');
  }
}

/** Tests only. */
export function resetDefaultShowPackMemory(): void {
  settled.clear();
}
