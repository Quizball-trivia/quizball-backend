/**
 * Loads Sky Shot questions from a JSON file into the question library (sky_shot_questions). Dry run unless --write.
 *
 *   npx tsx scripts/sky-shot-import-questions.ts --target local|staging|production --file /path/questions.json [--replace] [--write]
 *
 * The file is an array of { id, status?, source?, note?, origin?, content } (content: kind, question, rule, open, answers). It
 * lives outside this repository. A question already in the library is updated only while no day holds it and
 * nobody in HQ (nor the learner) changed it since it was last loaded, unless --replace. A question built by agents
 * (source agent) may be loaded as ready only when two reviewers approved the version it is (reviews[].read); one a
 * person wrote (owner, hq) is theirs to approve. Prints
 * ids of refused questions and counts, never a question or an answer.
 */
import 'dotenv/config';
import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import { z } from 'zod';
import { resolvePistasSeedTarget, SEED_TARGETS, type PistasSeedTarget } from '../src/modules/pistas/pistas.seed.js';
import { problemsOf, questionContentSchema } from '../src/modules/sky-shot/sky-shot.library.js';
import { approvedAsItStands, logChange, originSchema } from '../src/modules/sky-shot/sky-shot.origin.js';
import { contentHash, isPlayable, lockContent } from '../src/modules/sky-shot/sky-shot.seed.js';
import { brokenNote, brokenTexts } from '../src/modules/questions/broken-words.js';
import { allowedIn, allowWordsOfRun } from '../src/modules/questions/check-words.js';

const fileSchema = z.array(z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{1,78}[a-z0-9]$/), status: z.enum(['draft', 'ready']).default('draft'),
  source: z.enum(['owner', 'agent', 'hq']).default('owner'), note: z.string().max(2_000).default(''), origin: originSchema.optional(), content: z.unknown(),
}).strict());

function parseArgs(argv: string[]) {
  const args: { target?: PistasSeedTarget; file?: string; write: boolean; replace: boolean; request?: number } = { write: false, replace: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = () => (arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : argv[++i]);
    if (arg === '--write') args.write = true;
    else if (arg === '--replace') args.replace = true;
    else if (arg.startsWith('--file')) args.file = value();
    else if (arg.startsWith('--request')) args.request = Number(value());
    else if (arg.startsWith('--target')) {
      const target = value();
      if (!SEED_TARGETS.includes(target as PistasSeedTarget)) throw new Error('--target must be local, staging or production');
      args.target = target as PistasSeedTarget;
    } else throw new Error(`Unknown argument ${arg}`);
  }
  if (!args.file) throw new Error('--file is required');
  if (args.request !== undefined && !(Number.isInteger(args.request) && args.request > 0)) throw new Error('--request must be a request id');
  return args as { target?: PistasSeedTarget; file: string; write: boolean; replace: boolean; request?: number };
}

type Outcome = 'added' | 'updated' | 'draft' | 'scheduled' | 'edited' | 'refused';

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const target = resolvePistasSeedTarget(process.env.DATABASE_URL, args.target);
  const entries = fileSchema.parse(JSON.parse(readFileSync(args.file, 'utf8')));
  if (new Set(entries.map((entry) => entry.id)).size !== entries.length) throw new Error('The file holds a question twice');
  const sql = postgres(process.env.DATABASE_URL!, { max: 1, prepare: false, connect_timeout: 15, onnotice: () => undefined, ssl: target.kind === 'local' ? false : 'require' });
  let stored = 0;
  const outcomes: Record<string, Outcome> = {};
  let refused = 0;
  let inUse = 0;
  let edited = 0;
  try {
    allowWordsOfRun(await allowedIn(sql));
    await sql.begin(async (transaction) => {
      const tx = transaction as unknown as postgres.Sql;
      // The same lock as HQ edits and day building: a day cannot take a question while it is being replaced here.
      await lockContent(tx as never);
      for (const entry of entries) {
        const outcome = (what: Outcome) => { outcomes[entry.id] = what; };
        const content = questionContentSchema.safeParse(entry.content);
        const broken = content.success ? brokenTexts(content.data) : [];
        if (broken.length) {
          refused += 1;
          outcome('refused');
          console.log(`  refused ${entry.id}: ${broken.map((t) => `${t.path} ${brokenNote(t.words)}`).join('; ')}`);
          continue;
        }
        const problems = content.success ? (entry.status === 'ready' ? problemsOf(entry.id, content.data) : []) : content.error.issues.slice(0, 4).map((issue) => issue.path.join('.') || 'shape');
        if (problems.length) {
          refused += 1;
          outcome('refused');
          // Paths and counts only: a message could quote content.
          console.log(`  refused ${entry.id}: ${content.success ? `${problems.length} problem(s)` : problems.join(', ')}`);
          continue;
        }
        if (!content.success) continue;
        const data = content.data;
        const [used] = await tx`SELECT 1 FROM sky_shot_days WHERE prompts->'prompts' @> ${tx.json([{ id: entry.id }] as never)} LIMIT 1`;
        if (used) { inUse += 1; outcome('scheduled'); continue; }
        const [touched] = await tx<Array<{ id: string; content: unknown; source: string; status: string; by: string | null }>>`
          SELECT q.id, q.content, q.source, q.status, (SELECT c.actor FROM sky_shot_changes c WHERE c.question_id = q.id ORDER BY c.at DESC, c.id DESC LIMIT 1) AS by FROM sky_shot_questions q WHERE q.id = ${entry.id}`;
        // Who made a question never changes on a reload: an agent's question stays under the reviewers' rule.
        if (touched && touched.source !== entry.source) {
          refused += 1;
          outcome('refused');
          console.log(`  refused ${entry.id}: stored as made by ${touched.source}, the file says ${entry.source}`);
          continue;
        }
        if (entry.status === 'ready' && entry.source === 'agent' && !approvedAsItStands(originSchema.parse(entry.origin ?? {}), data)) {
          refused += 1;
          outcome('refused');
          console.log(`  refused ${entry.id}: not approved by two reviewers as it stands`);
          continue;
        }
        // A stored question whose history does not say the pipeline loaded it last is someone's work: kept unless --replace.
        if (touched && touched.by !== 'pipeline' && !args.replace) {
          edited += 1;
          outcome('edited');
          console.log(`  left alone ${entry.id}: ${touched.by ? 'changed in the game since it was loaded' : 'no history says the pipeline loaded it'}`);
          continue;
        }
        if (args.write) {
          // The reviewers read exactly this content: a later change shows beside their names in HQ.
          const hash = contentHash(data);
          const origin = entry.origin ? { ...entry.origin, reviews: entry.origin.reviews.map((review) => ({ ...review, hash: review.hash ?? hash })) } : {};
          const [saved] = await tx<Array<{ version: number }>>`
            INSERT INTO sky_shot_questions (id, status, source, content, note, origin)
            VALUES (${entry.id}, ${entry.status}, ${entry.source}, ${tx.json(data as never)}, ${entry.note}, ${tx.json(origin as never)})
            ON CONFLICT (id) DO UPDATE SET status = EXCLUDED.status, content = EXCLUDED.content, note = EXCLUDED.note, origin = EXCLUDED.origin, version = sky_shot_questions.version + 1
            RETURNING version`;
          await logChange(tx as never, { questionId: entry.id, actor: 'pipeline', kind: saved.version === 1 ? 'question' : 'edit', detail: `${saved.version === 1 ? 'new question' : 'built again'} with ${data.answers.length} answers`, before: (touched?.content ?? null) as never });
        }
        stored += 1;
        // added: playable now and was not before (new, a draft, or Ready but not playable); updated: the library does not grow.
        const wasPlayable = touched?.status === 'ready' && isPlayable({ id: touched.id, content: touched.content });
        outcome(entry.status !== 'ready' ? 'draft' : wasPlayable ? 'updated' : 'added');
      }
      // The builder's request is credited in the same transaction: a restart after this commit cannot count them again.
      if (args.write && args.request !== undefined) {
        const added = Object.values(outcomes).filter((what) => what === 'added').length;
        await tx`UPDATE sky_shot_build_requests SET made = made + ${added} WHERE id = ${args.request}`;
      }
    });
    console.log(`Sky Shot questions -> ${target.label}: ${entries.length} in the file, ${refused} refused, ${inUse} left alone (a day holds them), ${edited} left alone (changed since).`);
    console.log(`${args.write ? 'Written' : 'Dry run (add --write)'}: ${stored} questions.`);
    // For the builder: what happened to each question, by id (ids only).
    console.log(`OUTCOMES ${JSON.stringify(outcomes)}`);
    // The night job runs on `set -e`: one refused question must not hold back the others.
    if (refused && refused === entries.length) process.exitCode = 1;
  } finally {
    await sql.end({ timeout: 5 });
  }
}

main().catch((error: unknown) => {
  console.error((error as Error).message);
  process.exitCode = 1;
});
