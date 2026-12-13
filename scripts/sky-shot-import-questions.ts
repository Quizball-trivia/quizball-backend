/**
 * Loads Sky Shot questions from a JSON file into the question library (sky_shot_questions). Dry run unless --write.
 *
 *   npx tsx scripts/sky-shot-import-questions.ts --target local|staging|production --file /path/questions.json [--write]
 *
 * The file is an array of { id, status?, source?, note?, content } (content: kind, question, rule, open, answers). It
 * lives outside this repository. A question already in the library is updated only while no day holds it. Prints
 * ids of refused questions and counts, never a question or an answer.
 */
import 'dotenv/config';
import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import { z } from 'zod';
import { resolvePistasSeedTarget, SEED_TARGETS, type PistasSeedTarget } from '../src/modules/pistas/pistas.seed.js';
import { problemsOf, questionContentSchema } from '../src/modules/sky-shot/sky-shot.questions.js';
import { lockContent } from '../src/modules/sky-shot/sky-shot.seed.js';

const fileSchema = z.array(z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{1,78}[a-z0-9]$/), status: z.enum(['draft', 'ready']).default('draft'),
  source: z.enum(['owner', 'agent', 'hq']).default('owner'), note: z.string().max(2_000).default(''), content: z.unknown(),
}).strict());

function parseArgs(argv: string[]) {
  const args: { target?: PistasSeedTarget; file?: string; write: boolean } = { write: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = () => (arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : argv[++i]);
    if (arg === '--write') args.write = true;
    else if (arg.startsWith('--file')) args.file = value();
    else if (arg.startsWith('--target')) {
      const target = value();
      if (!SEED_TARGETS.includes(target as PistasSeedTarget)) throw new Error('--target must be local, staging or production');
      args.target = target as PistasSeedTarget;
    } else throw new Error(`Unknown argument ${arg}`);
  }
  if (!args.file) throw new Error('--file is required');
  return args as { target?: PistasSeedTarget; file: string; write: boolean };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const target = resolvePistasSeedTarget(process.env.DATABASE_URL, args.target);
  const entries = fileSchema.parse(JSON.parse(readFileSync(args.file, 'utf8')));
  const sql = postgres(process.env.DATABASE_URL!, { max: 1, prepare: false, connect_timeout: 15, onnotice: () => undefined, ssl: target.kind === 'local' ? false : 'require' });
  let stored = 0;
  let refused = 0;
  let inUse = 0;
  try {
    await sql.begin(async (tx) => {
      // The same lock as HQ edits and day building: a day cannot take a question while it is being replaced here.
      await lockContent(tx as never);
      for (const entry of entries) {
        const content = questionContentSchema.safeParse(entry.content);
        const problems = content.success ? (entry.status === 'ready' ? problemsOf(entry.id, content.data) : []) : content.error.issues.slice(0, 4).map((issue) => issue.path.join('.') || 'shape');
        if (problems.length) {
          refused += 1;
          // Paths and counts only: a message could quote content.
          console.log(`  refused ${entry.id}: ${content.success ? `${problems.length} problem(s)` : problems.join(', ')}`);
          continue;
        }
        const [used] = await tx`SELECT 1 FROM sky_shot_days WHERE prompts->'prompts' @> ${tx.json([{ id: entry.id }] as never)} LIMIT 1`;
        if (used) { inUse += 1; continue; }
        if (args.write) {
          await tx`
            INSERT INTO sky_shot_questions (id, status, source, content, note)
            VALUES (${entry.id}, ${entry.status}, ${entry.source}, ${tx.json(content.data as never)}, ${entry.note})
            ON CONFLICT (id) DO UPDATE SET status = EXCLUDED.status, content = EXCLUDED.content, note = EXCLUDED.note, version = sky_shot_questions.version + 1`;
        }
        stored += 1;
      }
    });
    console.log(`Sky Shot questions -> ${target.label}: ${entries.length} in the file, ${refused} refused, ${inUse} left alone (a day holds them).`);
    console.log(`${args.write ? 'Written' : 'Dry run (add --write)'}: ${stored} questions.`);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

main().catch((error: unknown) => {
  console.error((error as Error).message);
  process.exitCode = 1;
});
