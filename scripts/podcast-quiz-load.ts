/**
 * Loads one podcast quiz into podcast_quizzes. The questions live in the private content store, never in this public
 * repo; neither they nor their answers are printed.
 *
 *   npx tsx scripts/podcast-quiz-load.ts --file <quiz.json> [--open | --close] [--dry-run] [--target staging|production]
 *
 * A non-local DATABASE_URL is refused unless --target names its Supabase project.
 */
import 'dotenv/config';
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import postgres from 'postgres';
import { resolveSeedTarget, PROJECT_REFS, type SeedTargetName } from '../src/modules/buscaminas/buscaminas.seed.js';
import { podcastQuizSchema } from '../src/modules/podcast-quiz/podcast-quiz.content.js';
import { storePodcastQuiz } from '../src/modules/podcast-quiz/podcast-quiz.load.js';

async function main(): Promise<void> {
  const { values } = parseArgs({ options: {
    file: { type: 'string' }, target: { type: 'string' }, open: { type: 'boolean' }, close: { type: 'boolean' }, 'dry-run': { type: 'boolean' },
  } });
  if (!values.file) throw new Error('--file <quiz.json> is required');
  if (values.open && values.close) throw new Error('--open or --close, not both');
  if (values.target && !(values.target in PROJECT_REFS)) throw new Error('--target must be staging or production');
  let raw: unknown;
  // The parser's own message quotes the text around the error, which may be an answer.
  try { raw = JSON.parse(readFileSync(values.file, 'utf8')); } catch { throw new Error('The file is missing or not valid JSON'); }
  const parsed = podcastQuizSchema.safeParse(raw);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) console.error(`  ${issue.path.join('.')}: ${issue.code}`);
    throw new Error('The quiz is invalid; nothing loaded');
  }
  const quiz = parsed.data;
  const target = resolveSeedTarget(process.env.DATABASE_URL, values.target as SeedTargetName | undefined);
  console.log(`[podcast-quiz] ${quiz.slug}: ${quiz.questions.length} questions → ${target.label}`);
  if (values['dry-run']) { console.log('[podcast-quiz] dry run: nothing written'); return; }
  const sslMode = new URL(process.env.DATABASE_URL!).searchParams.get('sslmode');
  const sql = postgres(process.env.DATABASE_URL!, {
    max: 1, prepare: false, connect_timeout: 15, onnotice: () => undefined,
    ...(sslMode ? {} : { ssl: target.kind === 'local' ? false : 'require' as const }),
  });
  try {
    const stored = await storePodcastQuiz(sql, quiz, values.open ? true : values.close ? false : undefined);
    console.log(`[podcast-quiz] stored, ${stored.open ? 'open' : 'closed'}; ${stored.runs} players have started`);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

main().catch((error: unknown) => {
  console.error(`[podcast-quiz] ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
