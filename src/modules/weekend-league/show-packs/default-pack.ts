/**
 * The Monday show's default game: one Sky Shot round of ten typed questions. When nobody has stored a pack for a
 * show night (by hand or from HQ), one is built here from the Sky Shot question library and stored like any other
 * pack, so the host's Start always plays Sky Shot. A pack stored later replaces it, until the host presses Start.
 *
 * Only questions a daily has already played on a day that is over go into a default pack: the show reveals answers,
 * and a question still waiting for its daily must stay unseen. A question is used by one show only.
 */

import { logger } from '../../../core/logger.js';
import { sql } from '../../../db/index.js';
import { releaseDay } from '../../daily/daily.calendar.js';
import { isPeople } from '../../sky-shot/sky-shot.rules.js';
import { isPlayable, reviewedEnough } from '../../sky-shot/sky-shot.seed.js';
import { lockShowNight } from './index.js';
import { showPackSchema, type ShowPack } from './show-pack.js';

type Db = typeof sql;

export const DEFAULT_SHOW_QUESTIONS = 10;
const TITLE = { ka: 'Sky Shot', en: 'Sky Shot' };

export interface DefaultPackSource { id: string; content: unknown }
type ShowQuestion = ShowPack['rounds'][number]['questions'][number];

/** How a prompt is compared with the ones earlier shows asked. */
export const promptKey = (text: unknown): string => (typeof text === 'string' ? text.normalize('NFC').toLowerCase().replace(/\s+/g, ' ').trim() : '');

/** Pure: a library question as the show plays it; null when it has no Georgian or English wording. */
export function skyShowQuestion(content: unknown): ShowQuestion | null {
  const c = (content ?? {}) as { kind?: string; question?: Record<string, unknown>; answers?: Array<{ name?: Record<string, string>; alt?: string[]; tier?: number }> };
  const ka = typeof c.question?.['ka'] === 'string' ? c.question['ka'].trim() : '';
  const en = typeof c.question?.['en'] === 'string' ? c.question['en'].trim() : '';
  if (!ka || !en || !Array.isArray(c.answers)) return null;
  return {
    prompt: { ka, en },
    sky: {
      people: isPeople(c.kind as Parameters<typeof isPeople>[0]),
      answers: c.answers.map((a) => ({ n: a.name ?? {}, a: a.alt ?? [], t: a.tier ?? 0 })),
    },
  };
}

/**
 * Pure: the default pack for one show night from library questions in the order given, skipping every question an
 * earlier show asked (`asked` holds promptKey values); null when fewer than ten are left.
 */
export function defaultShowPack(slug: string, eventDate: string, sources: readonly DefaultPackSource[], asked: ReadonlySet<string>): ShowPack | null {
  const questions: ShowQuestion[] = [];
  const taken = new Set<string>();
  for (const source of sources) {
    if (questions.length >= DEFAULT_SHOW_QUESTIONS) break;
    const question = skyShowQuestion(source.content);
    if (!question) continue;
    const keys = [promptKey(question.prompt.ka), promptKey(question.prompt.en)];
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
    const outcome = await sql.begin(async (transaction) => {
      const tx = transaction as unknown as Db;
      // The lock every pack load and the host's Start take: a pack loaded by hand at this moment wins.
      await lockShowNight(tx, slug, eventDate);
      const [stored] = await tx`SELECT 1 FROM wl_show_packs WHERE slug = ${slug} AND event_date = ${eventDate}::date`;
      if (stored) return 'stored' as const;
      const asked = new Set<string>();
      const earlier = await tx<Array<{ prompts: unknown }>>`
        SELECT jsonb_path_query_array(pack, '$.rounds[*].questions[*].prompt.*') AS prompts FROM wl_show_packs WHERE slug = ${slug}`;
      for (const row of earlier) for (const text of Array.isArray(row.prompts) ? row.prompts : []) asked.add(promptKey(text));
      // Ready questions whose daily is over, the earliest day first.
      const rows = await tx<Array<DefaultPackSource & { source: string; origin: unknown }>>`
        SELECT q.id, q.content, q.source, CASE WHEN q.source = 'agent' THEN q.origin END AS origin
        FROM sky_shot_questions q
        JOIN LATERAL (
          SELECT min(d.day) AS day FROM sky_shot_days d, jsonb_array_elements(d.prompts->'prompts') AS p WHERE p->>'id' = q.id
        ) played ON played.day < ${releaseDay(now)}::date
        WHERE q.status = 'ready'
        ORDER BY played.day, q.seq`;
      const pack = defaultShowPack(slug, eventDate, rows.filter((row) => isPlayable(row) && reviewedEnough(row)), asked);
      if (!pack) return 'short' as const;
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
