import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * This repository is public: questions with their answers live in the database only. This looks at the shape of a file, it cannot
 * know whether a question is a real one, so single examples pass and tests use invented names.
 */
const RIGHT_ANSWER = /\bis_?correct\\?["']?\s?[:=]>?\s?\\?["']?true|\bcorrect_?(?:answer|option|index|idx)\\?["']?\s?:\s?(?:\\?["'[{]|\d)|\b(?:answer|solution)_?(?:index|idx)\\?["']?\s?:\s?\d|\b(?:accepted_?answers|display_?answer)\\?["']?\s?:\s?\\?["'[{]/gi;
const STARRED_OPTION = /^\s{0,4}[A-F][).]\s.{1,300}\*\s*$/;
const QUESTION_TEXT = /\?\\?["']/g;
const DATA_FILE = /\.(?:jsonl?|csv|tsv|txt|sql|md|ya?ml)$/i;
const TEST_CODE = /(?:^|\/)(?:tests|__tests__)\/.*\.(?:[cm]?[jt]sx?)$|\.test\.[cm]?[jt]sx?$/;

export function quizContentIn(path: string, text: string): string[] {
  const found: string[] = [];
  const starred = text.split('\n').filter((line) => line.length < 320 && STARRED_OPTION.test(line)).length;
  if (starred >= 3) found.push(`${starred} options marked as right with a star`);
  if (TEST_CODE.test(path)) return found;
  const right = text.match(RIGHT_ANSWER)?.length ?? 0;
  if (right >= 5) found.push(`${right} right answers written out`);
  if (DATA_FILE.test(path)) {
    const questions = text.match(QUESTION_TEXT)?.length ?? 0;
    if (questions >= 10) found.push(`${questions} texts ending in a question mark`);
  }
  return found;
}

/** Nothing is added here to make a red check green: take the content out, load it into the database from the private store. */
const KNOWN: Record<string, string> = {
  'supabase/migrations/20260810130000_manual_club_campaign_quizzes.sql': 'has run everywhere, a new database is built from it',
  'supabase/migrations/20260812055000_make_quiz_page_seed_reproducible.sql': 'has run everywhere, a new database is built from it',
  'supabase/migrations/20260829191541_add_spanish_market_campaign_quizzes.sql': 'has run everywhere, a new database is built from it',
  'openapi.json': 'names of fields, no content',
  'tests/openapi/__fixtures__/openapi.baseline.json': 'names of fields, no content',
  '.opencode/plans/payload-schema-update.md': 'examples of a schema',
};

describe('no quiz content in a public repository', () => {
  it('no tracked file holds questions with their answers', () => {
    const files = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }).split('\0').filter(Boolean);
    expect(files.length).toBeGreaterThan(1000);
    const found: Record<string, string[]> = {};
    for (const path of files) {
      if (path in KNOWN || !existsSync(path) || !statSync(path).isFile()) continue;
      const text = readFileSync(path, 'utf8');
      if (text.includes('\0')) continue;
      const what = quizContentIn(path, text);
      if (what.length) found[path] = what;
    }
    expect(found).toEqual({});
  }, 60_000);

  it('every exception is still needed', () => {
    for (const path of Object.keys(KNOWN)) expect(quizContentIn(path, readFileSync(path, 'utf8')), path).not.toEqual([]);
  });

  it('sees the shapes content came in before', () => {
    const list = [1, 2, 3].map((n) => `${n}. Who won the Orvel Cup in year ${n}?\nA) Mirek\nB) Varga*\nDifficulty: Easy`).join('\n\n');
    expect(quizContentIn('import/orvel.txt', list)).not.toEqual([]);
    const options = JSON.stringify(Array.from({ length: 5 }, (_, n) => ({ text: `Mirek ${n}`, is_correct: true })));
    expect(quizContentIn('src/modules/orvel/questions.ts', options)).not.toEqual([]);
    expect(quizContentIn('supabase/migrations/20990101000000_orvel.sql', `INSERT INTO x VALUES ('${options}')`)).not.toEqual([]);
    expect(quizContentIn('src/orvel.ts', Array.from({ length: 5 }, (_, n) => `{ prompt: 'Orvel ${n}', correctIndex: ${n} }`).join(',\n'))).not.toEqual([]);
    expect(quizContentIn('scripts/orvel.json', JSON.stringify(Array.from({ length: 10 }, (_, n) => `Who is Mirek ${n}?`)))).not.toEqual([]);
  });

  it('leaves code that only handles questions alone', () => {
    expect(quizContentIn('src/orvel.ts', 'const right = options.findIndex((o) => o.is_correct === true); return { correctIndex: right, displayAnswer: payload.display_answer };')).toEqual([]);
    expect(quizContentIn('supabase/migrations/20990101000000_orvel.sql', 'INSERT INTO public.questions (id, type) SELECT id, type FROM orvel')).toEqual([]);
  });
});
