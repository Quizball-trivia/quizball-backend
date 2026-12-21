/**
 * Loads who checked each question of a room game (content_checks) from the private store. Dry run unless --write.
 *
 *   npx tsx scripts/content-checks-load.ts --file ~/dev/quizball-private/kickoff/checks.json --target local|staging|production [--write]
 *
 * <checks.json> is {game, checks: [{item_id, checker, model, content_hash, verdict, how, note, source_url, checked_at}]}.
 * A check newer than the one in the database replaces it; an older one is left out;
 * the same check of a question whose spelling was corrected since follows the question. Prints counts only, never a question.
 * An optional `supersede: {run, items, before}` is a blind re-check run: see the schema below. All of it in one transaction, under the lock every
 * Kick Off publisher takes, so a pool load never sees half of it. An approval needs evidence (known, or looked up) and a model.
 */
import 'dotenv/config';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import { z } from 'zod';
import { BLIND_RECHECKERS, CHECK_VERDICTS, CHECKER_FAMILY, contentHash, DAILY_CHECKERS, evidenceUrl, modelFamily, ZONE_PUBLISH_LOCK } from '../src/modules/room/content-checks.js';
import { resolvePistasSeedTarget, SEED_TARGETS, type PistasSeedTarget } from '../src/modules/pistas/pistas.seed.js';

const arg = (name: string) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : undefined; };
// Only the known AI reviewers of a review made outside: `person` is HQ's own, and the daily check's two are written by
// the daily check alone, so neither is ever imported.
const reviewer = z.string().refine((c) => Object.hasOwn(CHECKER_FAMILY, c) && !DAILY_CHECKERS.has(c), 'not a reviewer that is loaded from a file');
const schema = z.object({
  game: z.enum(['zone_match']),
  checks: z.array(z.object({
    item_id: z.string().min(1).max(64), checker: reviewer, model: z.string().max(80).nullable(), content_hash: z.string().regex(/^[0-9a-f]{32}$/),
    verdict: z.enum(CHECK_VERDICTS), how: z.enum(['known', 'web', 'unsure']), note: z.string().max(600).nullable(), source_url: z.unknown().transform(evidenceUrl), checked_at: z.string().datetime({ offset: true }),
  })
    // An approval: evidence (known, or a real page it was looked up on) and a model of the family the checker stands for.
    .refine((c) => c.verdict !== 'ok' || (c.how === 'known' || (c.how === 'web' && c.source_url !== null)), 'an approval needs evidence: known, or a page')
    .refine((c) => c.verdict !== 'ok' || modelFamily(c.model) === CHECKER_FAMILY[c.checker], 'an approval needs a model of the checker\'s family')).min(1),
  // The blind re-check, one run (`run`, sortable by when it began): it replaces every earlier AI check of these questions
  // made before `before` (when it began), so an approval it did not repeat cannot survive it, and both blind records of
  // each question, whenever they were made, so a question never counts one run's answer with another run's. A check
  // made after it began by the daily check is newer evidence and stays. A run older than one already loaded is refused.
  supersede: z.object({
    run: z.string().regex(/^[0-9]{8}T[0-9]{6}Z-[a-z0-9]+$/), items: z.array(z.string().min(1).max(64)).min(1), before: z.string().datetime({ offset: true }),
  }).strict().optional(),
}).superRefine((file, ctx) => {
  const seen = new Set<string>();
  for (const c of file.checks) {
    const key = `${c.item_id}|${c.checker}`;
    if (seen.has(key)) ctx.addIssue({ code: 'custom', message: `${c.checker} checked ${c.item_id} twice in the file` });
    seen.add(key);
  }
  const blind = (c: { checker: string }) => (BLIND_RECHECKERS as readonly string[]).includes(c.checker);
  if (!file.supersede) {
    if (file.checks.some(blind)) ctx.addIssue({ code: 'custom', message: 'blind re-check records load only as a run (supersede)' });
    return;
  }
  const listed = new Set(file.supersede.items);
  if (file.checks.some((c) => blind(c) && !listed.has(c.item_id))) ctx.addIssue({ code: 'custom', message: 'a blind record of a question the run does not list' });
  const short = file.supersede.items.filter((id) => BLIND_RECHECKERS.some((who) => !seen.has(`${id}|${who}`)));
  if (short.length) ctx.addIssue({ code: 'custom', message: `${short.length} questions of the run lack a record of each blind checker` });
  // Both blind records of a question are of the one version the run asked about.
  const hashOf = new Map<string, Set<string>>();
  for (const c of file.checks) if (blind(c)) hashOf.set(c.item_id, (hashOf.get(c.item_id) ?? new Set()).add(c.content_hash));
  const split = [...hashOf.values()].filter((h) => h.size > 1).length;
  if (split) ctx.addIssue({ code: 'custom', message: `${split} questions have blind records of two different versions` });
});

const { game, checks, supersede } = schema.parse(JSON.parse(readFileSync(arg('file')!, 'utf8')));
// The whole run as loaded (cut-off, questions, every record, in a fixed order): a run's id stands for this export only.
const digest = supersede && createHash('sha256').update(JSON.stringify([
  game, supersede.run, new Date(supersede.before).toISOString(), [...supersede.items].sort(),
  checks.map((c) => [c.item_id, c.checker, c.model, c.content_hash, c.verdict, c.how, c.note, c.source_url, new Date(c.checked_at).toISOString()])
    .sort((x, y) => (x.join('\u0000') < y.join('\u0000') ? -1 : 1)),
])).digest('hex');
const wanted = arg('target') as PistasSeedTarget;
if (!SEED_TARGETS.includes(wanted)) throw new Error('--target must be local, staging or production');
const target = resolvePistasSeedTarget(process.env.DATABASE_URL, wanted);
const sql = postgres(process.env.DATABASE_URL!, { max: 1, prepare: false, connect_timeout: 15, onnotice: () => undefined, ssl: target.kind === 'local' ? false : 'require' });
try {
  const rows = await sql<Array<{ item_id: string; payload: Record<string, unknown> }>>`SELECT item_id, payload FROM room_pool WHERE game = ${game} AND enabled`;
  const hashes = new Map(rows.map((r) => [r.item_id, contentHash(r.payload)]));
  const here = checks.filter((c) => hashes.has(c.item_id));
  const same = here.filter((c) => hashes.get(c.item_id) === c.content_hash);
  const ok = new Map<string, Set<string>>();
  for (const c of same) if (c.verdict === 'ok') ok.set(c.item_id, (ok.get(c.item_id) ?? new Set()).add(CHECKER_FAMILY[c.checker]!));
  console.log({ checks: checks.length, liveQuestions: rows.length, approvedByTwoFamilies: [...ok.values()].filter((f) => f.size >= 2).length, ofOlderWording: here.length - same.length, ofQuestionsNotLive: checks.length - here.length });
  if (supersede) {
    const [{ n }] = await sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM content_checks WHERE game = ${game} AND checker <> 'person' AND item_id = ANY(${supersede.items}::text[]) AND checked_at < ${supersede.before}`;
    console.log({ supersede: `run ${supersede.run}: ${n} earlier AI checks of ${supersede.items.length} questions are replaced, and their earlier blind records` });
  }
  if (process.argv.includes('--write')) {
    let written = 0;
    let removed = 0;
    let again = false;
    await sql.begin(async (t) => {
      const tx = t as unknown as typeof sql;
      await tx`SET LOCAL statement_timeout = '120s'`;
      await tx`SELECT pg_advisory_xact_lock(hashtext(${ZONE_PUBLISH_LOCK}))`;
      if (supersede) {
        // A run loads once: the very same export again changes nothing; another export under its id is refused.
        const [had] = await tx<Array<{ digest: string }>>`SELECT digest FROM content_check_runs WHERE game = ${game} AND run = ${supersede.run}`;
        if (had) {
          if (had.digest !== digest) throw new Error(`Run ${supersede.run} is already loaded from another export; nothing written`);
          again = true;
          return;
        }
        const [{ newer }] = await tx<Array<{ newer: number }>>`
          SELECT count(*)::int AS newer FROM content_check_runs WHERE game = ${game} AND run > ${supersede.run}`;
        if (newer > 0) throw new Error(`A newer blind run is already loaded; nothing written`);
        await tx`INSERT INTO content_check_runs (game, run, before, digest) VALUES (${game}, ${supersede.run}, ${supersede.before}, ${digest!})`;
        removed = (await tx`
          DELETE FROM content_checks WHERE game = ${game} AND checker <> 'person' AND item_id = ANY(${supersede.items}::text[])
             AND (checked_at < ${supersede.before} OR checker = ANY(${[...BLIND_RECHECKERS]}::text[]))`).count;
      }
      const run = (c: (typeof checks)[number]) => (supersede && (BLIND_RECHECKERS as readonly string[]).includes(c.checker) ? supersede.run : null);
      for (let i = 0; i < checks.length; i += 500) {
        const part = checks.slice(i, i + 500).map((c) => ({ ...c, review_run: run(c) }));
        const done = await tx`
        INSERT INTO content_checks (game, item_id, checker, model, content_hash, verdict, how, note, source_url, checked_at, review_run)
        SELECT ${game}, x.item_id, x.checker, x.model, x.content_hash, x.verdict, x.how, x.note, x.source_url, x.checked_at, x.review_run
          FROM jsonb_to_recordset(${sql.json(part)}::jsonb) AS x(item_id text, checker text, model text, content_hash text, verdict text, how text, note text, source_url text, checked_at timestamptz, review_run text)
         -- Replaced by a blind run already loaded (made before it began): loading an older file again never brings it back.
         WHERE x.review_run IS NOT NULL OR NOT EXISTS (
           SELECT 1 FROM content_checks b JOIN content_check_runs r ON r.game = b.game AND r.run = b.review_run
            WHERE b.game = ${game} AND b.item_id = x.item_id AND x.checked_at < r.before)
        ON CONFLICT (game, item_id, checker) DO UPDATE SET model = EXCLUDED.model, content_hash = EXCLUDED.content_hash, verdict = EXCLUDED.verdict, how = EXCLUDED.how,
          note = EXCLUDED.note, source_url = EXCLUDED.source_url, checked_at = EXCLUDED.checked_at, review_run = EXCLUDED.review_run
        WHERE content_checks.checked_at < EXCLUDED.checked_at OR (content_checks.checked_at = EXCLUDED.checked_at AND content_checks.content_hash <> EXCLUDED.content_hash)`;
        written += done.count;
      }
    });
    console.log(again ? { written: 0, removed: 0, note: `run ${supersede!.run} was already loaded from this very export` } : { written, removed });
  } else console.log('Dry run: add --write to load them.');
} finally {
  await sql.end();
}
