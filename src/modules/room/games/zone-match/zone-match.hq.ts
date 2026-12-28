import type { Request, Response } from 'express';
import { z } from 'zod';
import { BadRequestError, ConflictError, NotFoundError } from '../../../../core/errors.js';
import { sql } from '../../../../db/index.js';
import { ZONE_DRAFT_MIN, ZONE_DRAFT_POOL } from './zone-match.engine.js';
import { bothObject, calledGood, contentChecks, contentHash, heldElsewhere, loadable, ZONE_PUBLISH_LOCK, type ContentCheck } from '../../content-checks.js';
import { languageGaps } from '../../room.languages.js';
import { ROOM_LOCALES } from '../../room.types.js';
import { zoneCategoryCatalog, ZONE_PICKABLE_MIN, ZONE_PICKABLE_STATS_MIN } from './zone-match.categories.js';

/**
 * Kick Off in HQ: the private pool its matches are dealt from, category by category, with every question, its answer
 * and where the answer comes from. A wrong one is switched off here; matches already dealt keep it.
 */
const DIFFICULTIES = ['easy', 'medium', 'hard'] as const;
/** Words that mean the question needs a picture: Kick Off shows none, so nobody could answer it. */
const NEEDS_PICTURE = /\b(pictured?|image|photo(graph)?|shown (here|above|below)|look at)\b/i;

export const kickOffCategoryParamSchema = z.object({ id: z.string().min(1).max(64) });
export const kickOffItemParamSchema = z.object({ id: z.string().min(1).max(64) });
// Switching names the version the editor looked at (its hash): one changed since is not switched unseen.
export const kickOffItemBodySchema = z.object({ enabled: z.boolean(), hash: z.string().regex(/^[0-9a-f]{32}$/), revision: z.string().regex(/^[0-9]{1,20}$/) }).strict();

type Text = Partial<Record<string, string>>;
type Difficulty = (typeof DIFFICULTIES)[number];
interface Row { item_id: string; difficulty: Difficulty; enabled: boolean; tags: string[]; payload: Record<string, unknown>; updated_at: Date; rev: string; was_live?: boolean; twin_live?: boolean }
export interface KickOffItem {
  id: string; type: 'question' | 'stat'; difficulty: Difficulty; enabled: boolean; prompt: Text;
  options: Text[]; correctIndex: number | null; value: number | null; unit: Text; kind: string | null; source: string | null;
  /** Not readable in every language: it can be switched off, never on. */
  incomplete: boolean; problems: string[]; updatedAt: string;
  /** Its last change, to the microsecond: a switch sent from a page older than that is refused (another person acted since). */
  revision: string;
  /** The version as it reads now (content-checks.ts contentHash): what a person approves when switching it on. */
  hash: string;
  /** Who checked it as it reads now. Approved: a person kept it, or two AI models of different families agree and nobody objects. */
  checks: ContentCheck[]; approved: boolean;
  /** Off, and a person may switch it on here: in every language, no live question asks the same, and two AI models agree with it or this very version was live. */
  canSwitchOn: boolean;
}

const text = (v: unknown): Text => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Text) : {});
const plain = (s: string | undefined) => (s ?? '').toLowerCase().normalize('NFD').replace(/[^a-z0-9]+/g, ' ').trim();
const perDifficulty = (items: KickOffItem[]) => Object.fromEntries(DIFFICULTIES.map((d) => [d, items.filter((i) => i.difficulty === d).length])) as Record<Difficulty, number>;

function itemOf(row: Row): KickOffItem & { categoryId: string | null; categoryName: Text } {
  const p = row.payload;
  const category = text(p.category) as { id?: unknown; name?: unknown };
  const type = row.tags.includes('mcq') ? 'question' : 'stat';
  const prompt = text(p.prompt);
  const options = Array.isArray(p.options) ? p.options.map(text) : [];
  const correctIndex = typeof p.correctIndex === 'number' ? p.correctIndex : null;
  const unit = text(p.unit);
  // A number question may have no unit at all (a shirt number, a year).
  const gaps = languageGaps({ sentences: [prompt], options, optional: [unit] });
  const problems: string[] = [];
  if (type === 'question' && (options.length !== 4 || correctIndex === null || !options[correctIndex])) problems.push('Has no valid right answer');
  if (type === 'question' && new Set(options.map((o) => plain(o.en))).size < options.length) problems.push('Two options read the same');
  if (type === 'stat' && typeof p.value !== 'number') problems.push('Has no number');
  if (NEEDS_PICTURE.test(prompt.en ?? '')) problems.push('Talks about a picture, and Kick Off shows none');
  problems.push(...gaps);
  return {
    id: row.item_id, type, difficulty: row.difficulty, enabled: row.enabled, prompt, options, correctIndex,
    value: typeof p.value === 'number' ? p.value : null, unit, kind: typeof p.kind === 'string' ? p.kind : null, source: typeof p.source === 'string' ? p.source : null,
    incomplete: gaps.length > 0, problems, hash: contentHash(p), checks: [], approved: false, canSwitchOn: false, updatedAt: row.updated_at.toISOString(), revision: row.rev,
    categoryId: typeof category.id === 'string' ? category.id : null, categoryName: text(category.name),
  };
}

/** What to do about it: switching on by hand is what keeps a question against the checkers (setEnabled). */
const FOR_A_PERSON = 'Both checkers object, and somebody called it Good: a person decides. Switch it off, or off and on again to keep it';

type Loaded = ReturnType<typeof itemOf>;
async function load(categoryId?: string): Promise<Loaded[]> {
  // was_live: this very version was live and a person or the daily check switched it off (setEnabled's own test).
  const rows = await sql<Row[]>`
    SELECT r.item_id, r.difficulty, r.enabled, r.tags, r.payload, r.updated_at, (extract(epoch FROM r.updated_at) * 1000000)::bigint::text AS rev,
           NOT r.enabled AND EXISTS (SELECT 1 FROM room_pool o WHERE o.game = 'zone_match' AND o.enabled AND o.item_id <> r.item_id
                                      AND zone_prompt_key(o.payload->'prompt'->>'en') = zone_prompt_key(r.payload->'prompt'->>'en')) AS twin_live,
           NOT r.enabled AND EXISTS (SELECT 1 FROM content_changes c WHERE c.game = 'zone_match' AND c.item_id = r.item_id AND c.action = 'switched_off'
                                      AND c.actor IS NOT NULL AND c.actor <> 'content load' AND c.payload_md5 = md5(r.payload::text)) AS was_live
      FROM room_pool r
     WHERE r.game = 'zone_match' AND (${categoryId ?? null}::text IS NULL OR r.payload->'category'->>'id' = ${categoryId ?? null}) ORDER BY r.item_id`;
  const wasLive = new Set(rows.filter((r) => r.was_live).map((r) => r.item_id));
  const twinLive = new Set(rows.filter((r) => r.twin_live).map((r) => r.item_id));
  const items = rows.map(itemOf);
  // A question a show or the Weekend League holds cannot be switched on (setEnabled refuses it again when clicked).
  const held = await heldElsewhere(sql, rows.filter((r) => !r.enabled).map((r) => ({ item_id: r.item_id, prompt: r.payload.prompt })));
  const checks = await contentChecks.current('zone_match', new Map(rows.map((r) => [r.item_id, contentHash(r.payload)])), categoryId ? rows.map((r) => r.item_id) : undefined);
  const persons = await calledGood(sql, items.filter((i) => i.enabled && bothObject(checks.get(i.id) ?? [])).map((i) => i.id));
  for (const item of items) {
    item.checks = checks.get(item.id) ?? [];
    if (persons.has(item.id) && !item.checks.some((c) => c.checker === 'person')) item.problems.push(FOR_A_PERSON);
    item.approved = loadable(item.checks.map((c) => ({ ...c, content_hash: item.hash, review_run: c.run, checked_at: c.at })), item.hash, item.type === 'stat' ? 'stat' : 'mcq');
    const byAi = loadable(item.checks.filter((c) => c.checker !== 'person').map((c) => ({ ...c, content_hash: item.hash, review_run: c.run, checked_at: c.at })), item.hash, item.type === 'stat' ? 'stat' : 'mcq');
    if (held.has(item.id)) item.problems.push('A show or a Weekend League uses it');
    item.canSwitchOn = !item.enabled && !item.incomplete && !twinLive.has(item.id) && !held.has(item.id) && (byAi || wasLive.has(item.id));
  }
  // The same question twice in the live pool can come up twice in one match.
  const asked = new Map<string, Loaded[]>();
  for (const item of items) if (item.enabled && item.categoryId && item.prompt.en) asked.set(plain(item.prompt.en), [...(asked.get(plain(item.prompt.en)) ?? []), item]);
  for (const same of asked.values()) if (same.length > 1) for (const item of same) item.problems.push('Asked twice');
  return items;
}

/**
 * The whole pool is megabytes of text in twelve languages: it is read again only when a question or a check has changed
 * (a check is told by what it says, not its date: the daily check dates a replaced verdict to its round's start), and
 * at least every few minutes.
 */
const WHOLE_FOR_MS = 5 * 60_000;
let whole: { stamp: string; at: number; items: Promise<Loaded[]> } | null = null;
async function loadAll(): Promise<Loaded[]> {
  const [row] = await sql<Array<{ stamp: string }>>`
    SELECT concat_ws('|', (SELECT concat_ws(',', count(*), count(*) FILTER (WHERE enabled), max(updated_at)) FROM room_pool WHERE game = 'zone_match'),
                          (SELECT concat_ws(',', count(*), max(checked_at), sum(hashtext(concat_ws('|', item_id, checker, content_hash, verdict, review_run)))::text)
                             FROM content_checks WHERE game = 'zone_match'),
                          (SELECT concat_ws(',', count(*), max(marked_at)) FROM harness.content_marks WHERE mark = 'good')) AS stamp`;
  const stamp = row?.stamp ?? '';
  if (!whole || whole.stamp !== stamp || !stamp || Date.now() - whole.at > WHOLE_FOR_MS) {
    const items = load();
    whole = { stamp, at: Date.now(), items };
    items.catch(() => { whole = null; });
  }
  return whole.items;
}

/** The dealer's own test (zone-match.categories.ts): a row it would throw away does not fill a category. */
const playable = (i: KickOffItem) => Boolean(i.prompt.en) && (i.type === 'stat' ? i.value !== null : i.options.length === 4 && i.correctIndex !== null && Boolean(i.options[i.correctIndex]));
/**
 * How far the checking of these questions is, each question counted once: kept by a person, agreed by two checkers,
 * doubted (a checker says the answer is wrong; it waits for a second look) or waiting for its checks (a checker that
 * was unsure counts here: it neither agreed nor objected). `approved` = the first two.
 */
function checked(items: KickOffItem[]) {
  const byPerson = items.filter((i) => i.checks.some((c) => c.checker === 'person')).length;
  const rest = items.filter((i) => !i.checks.some((c) => c.checker === 'person'));
  const byTwo = rest.filter((i) => i.approved).length;
  const doubted = rest.filter((i) => !i.approved && i.checks.some((c) => c.verdict !== 'ok' && c.verdict !== 'unsure')).length;
  return {
    total: items.length, approved: byPerson + byTwo, byTwo, byPerson, doubted, waiting: items.length - byPerson - byTwo - doubted,
    last: items.flatMap((i) => i.checks.map((c) => c.at)).sort().at(-1) ?? null,
  };
}
const needed = (n: number, what: string) => `${n} more ${what}${n === 1 ? '' : 's'} needed`;

/** Why a category can't be drafted, in words; empty when it can. */
function blockers(questions: number, stats: number): string[] {
  return [
    ...(questions < ZONE_PICKABLE_MIN ? [needed(ZONE_PICKABLE_MIN - questions, 'question')] : []),
    ...(stats < ZONE_PICKABLE_STATS_MIN ? [needed(ZONE_PICKABLE_STATS_MIN - stats, 'number question')] : []),
  ];
}

export const kickOffHq = {
  async overview() {
    const items = await loadAll();
    const ids = [...new Set(items.flatMap((i) => (i.categoryId ? [i.categoryId] : [])))];
    const categories = ids.map((id) => {
      const all = items.filter((i) => i.categoryId === id);
      const live = all.filter((i) => i.enabled);
      const questions = live.filter((i) => i.type === 'question' && playable(i));
      const stats = live.filter((i) => i.type === 'stat' && playable(i));
      const blocked = blockers(questions.length, stats.length);
      return {
        id, name: all.find((i) => i.type === 'question')?.categoryName ?? {}, questions: perDifficulty(questions), stats: perDifficulty(stats),
        kinds: [...new Set(stats.map((s) => s.kind ?? 'unknown'))].map((kind) => ({ kind, count: stats.filter((s) => (s.kind ?? 'unknown') === kind).length })).sort((a, b) => b.count - a.count),
        // The category's "To check" list: a fault, or not approved yet.
        offered: blocked.length === 0, blocked, problems: live.filter((i) => i.problems.length > 0 || !i.approved).length, off: all.length - live.length, checked: checked(live),
      };
    }).sort((a, b) => Number(a.offered) - Number(b.offered) || (a.name.en ?? a.id).localeCompare(b.name.en ?? b.id));
    return {
      // draftShown: how many a match really shows now (fewer than draftPool while fewer can be drafted).
      rules: { draftPool: ZONE_DRAFT_POOL, draftShown: Math.min(ZONE_DRAFT_POOL, categories.filter((c) => c.offered).length), draftMin: ZONE_DRAFT_MIN, questionsNeeded: ZONE_PICKABLE_MIN, statsNeeded: ZONE_PICKABLE_STATS_MIN, languages: ROOM_LOCALES.length },
      categories,
      checked: checked(items.filter((i) => i.enabled && i.categoryId !== null)),
      /** Where the live number questions come from: the question bank (a number answer), or counted from match data. */
      statSources: (() => {
        const live = items.filter((i) => i.enabled && i.type === 'stat' && i.categoryId !== null);
        const bank = live.filter((i) => i.source === 'Question bank').length;
        return { bank, matchData: live.length - bank };
      })(),
      /** Live number questions that belong to no category: left from before they had one, and never asked. */
      uncategorised: items.filter((i) => i.enabled && i.type === 'stat' && i.categoryId === null).length,
      problems: items.filter((i) => i.enabled && i.categoryId !== null && i.problems.length > 0).map((i) => ({ id: i.id, categoryId: i.categoryId, type: i.type, prompt: i.prompt.en ?? '', problems: i.problems })),
    };
  },

  async category(id: string) {
    // From the whole pool, so a question also asked in another category shows as asked twice here too.
    const items = (await loadAll()).filter((i) => i.categoryId === id);
    if (items.length === 0) throw new NotFoundError('No such Kick Off category');
    return { id, name: items.find((i) => i.type === 'question')?.categoryName ?? {}, items: items.map(({ categoryId: _id, categoryName: _name, ...item }) => item) };
  },

  async setEnabled(id: string, enabled: boolean, by = 'HQ', hash = '', revision = '') {
    const [row, changed] = await sql.begin(async (t): Promise<[Row?, boolean?]> => {
      const tx = t as unknown as typeof sql;
      // Before any pool row, as every Kick Off publisher (shows, Weekend League, then publishing).
      if (enabled) {
        await tx`SELECT pg_advisory_xact_lock(hashtext('harness_show_pack_build'))`;
        await tx`SELECT pg_advisory_xact_lock(hashtext('wl_content_allocation'))`;
      }
      await tx`SELECT pg_advisory_xact_lock(hashtext(${ZONE_PUBLISH_LOCK}))`;
      // Read, judged and switched as one locked row: a load replacing the question meanwhile waits, or is what is judged.
      const [current] = await tx<Row[]>`SELECT item_id, difficulty, enabled, tags, payload, updated_at, (extract(epoch FROM updated_at) * 1000000)::bigint::text AS rev FROM room_pool WHERE game = 'zone_match' AND item_id = ${id} FOR UPDATE`;
      if (!current) return [];
      // Either way only the version the editor looked at: a question changed since is neither approved nor switched off unseen.
      if (hash !== contentHash(current.payload)) throw new ConflictError('This question changed since you opened it. Reload it and look again.');
      // Already so (a second click, another tab): nothing changes, and no approval is made.
      if (current.enabled === enabled) return [current, false];
      // Someone switched it since this page was loaded (off and on again looks the same by state alone): theirs stands.
      if (revision !== current.rev) throw new ConflictError('Someone changed this question since you opened it. Reload it and look again.');
      const item = enabled ? itemOf(current) : null;
      if (item?.incomplete) throw new BadRequestError(`This question cannot be switched on until it is written in every language. ${item.problems.join('. ')}`);
      if (enabled) {
        if ((await heldElsewhere(tx, [{ item_id: id, prompt: current.payload.prompt }])).size > 0) {
          throw new ConflictError('A show or a Weekend League uses this question: it cannot be live in Kick Off too.');
        }
        // A person may put back a question that was live and was switched off (they outrank the checkers then), but not
        // publish one for the first time that two AI models never agreed with.
        const before = await tx<Array<{ checker: string; content_hash: string; verdict: string; review_run: string | null; checked_at: Date }>>`SELECT checker, content_hash, verdict, review_run, checked_at FROM content_checks WHERE game = 'zone_match' AND item_id = ${id} AND checker <> 'person'`;
        const aiApproved = loadable(before, hash, current.tags.includes('stat') ? 'stat' : 'mcq');
        // Put back only the very version that was live (its payload's md5 when it went off), never a rewrite of it.
        const [wasLive] = aiApproved ? [] : await tx`
          SELECT 1 FROM content_changes WHERE game = 'zone_match' AND item_id = ${id} AND action = 'switched_off' AND actor IS NOT NULL AND actor <> 'content load'
             AND payload_md5 = (SELECT md5(p.payload::text) FROM room_pool p WHERE p.game = 'zone_match' AND p.item_id = ${id}) LIMIT 1`;
        if (!aiApproved && !wasLive) throw new ConflictError('Two AI models have not agreed with this question, and it was never live: it cannot be switched on by hand.');
        // Checked here as well as by the one-live-copy trigger (which may have been rolled back).
        const [twin] = await tx`
          SELECT 1 FROM room_pool o WHERE o.game = 'zone_match' AND o.enabled AND o.item_id <> ${id}
             AND zone_prompt_key(o.payload->'prompt'->>'en') = (SELECT zone_prompt_key(p.payload->'prompt'->>'en') FROM room_pool p WHERE p.game = 'zone_match' AND p.item_id = ${id}) LIMIT 1`;
        if (twin) throw new ConflictError('Another live question already asks the same. Switch that one off first.');
        await tx`SELECT set_config('quizball.content_actor', ${by}, true), set_config('quizball.content_reason', 'By hand in HQ', true)`;
        const [after] = await tx<Array<{ enabled: boolean }>>`UPDATE room_pool SET enabled = true, updated_at = now() WHERE game = 'zone_match' AND item_id = ${id} RETURNING enabled`;
        // The one-live-copy trigger keeps it off when a live question already asks the same.
        if (!after?.enabled) throw new ConflictError('Another live question already asks the same. Switch that one off first.');
        // Switched on by a person: that outranks the checkers, whose daily check then leaves it alone (harness.content-care.ts).
        await tx`DELETE FROM content_checks WHERE game = 'zone_match' AND item_id = ${id} AND checker = 'person'`;
        await tx`INSERT INTO content_checks (game, item_id, checker, model, content_hash, verdict, how, note) VALUES ('zone_match', ${id}, 'person', NULL, ${hash}, 'ok', 'known', ${aiApproved ? `Kept by ${by}` : `Put back by ${by} against the checkers`})`;
      } else {
        await tx`SELECT set_config('quizball.content_actor', ${by}, true), set_config('quizball.content_reason', 'By hand in HQ', true)`;
        await tx`UPDATE room_pool SET enabled = false, updated_at = now() WHERE game = 'zone_match' AND item_id = ${id}`;
        await tx`DELETE FROM content_checks WHERE game = 'zone_match' AND item_id = ${id} AND checker = 'person'`;
      }
      // A person decided: it is not waiting for the daily check any more, either way.
      await tx`DELETE FROM content_pending WHERE game = 'zone_match' AND item_id = ${id}`;
      return [current, true];
    });
    if (!row) throw new NotFoundError('No such Kick Off question');
    if (changed) zoneCategoryCatalog.forget();
    return { id, enabled };
  },
};

export const kickOffHqController = {
  async overview(_req: Request, res: Response): Promise<void> { res.json(await kickOffHq.overview()); },
  async category(req: Request, res: Response): Promise<void> { res.json(await kickOffHq.category((req.validated.params as { id: string }).id)); },
  async setEnabled(req: Request, res: Response): Promise<void> {
    const body = req.validated.body as z.infer<typeof kickOffItemBodySchema>;
    res.json(await kickOffHq.setEnabled((req.validated.params as { id: string }).id, body.enabled, req.user?.nickname ?? 'HQ', body.hash, body.revision));
  },
};
