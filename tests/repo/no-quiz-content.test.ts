import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * This repository is public: questions with their answers live in the database only. This looks for whole question sentences next
 * to written-out answers. It cannot know whether a question is a real one: single examples pass, and tests use invented names.
 */
const ANSWER = /\bis_?correct\\?["']?\s?[:=]>?\s?\\?["']?true|\bcorrect_?(?:answer|option|index|idx)\\?["']?\s?:\s?(?:\\?["'[{]|\d)|\b(?:answer|solution)_?(?:index|idx)\\?["']?\s?:\s?\d|\b(?:accepted_?answers|display_?answer|answers?)\\?["']?\s?:\s?\\?["'[{]/gi;
/** The short form of it. Score counters are written the same way, so it counts only beside questions. */
const RIGHT = /\bcorrect\\?["']?\s?:\s?(?:\\?["']?true|\\?["'][a-f]\\?["']|\d)/gi;
/** The end of a sentence and the quote after it. A fixed length before it, so that no file is slow. */
const QUESTION = /[^\n"`?]{14}[\p{L}\p{N}]\)?\?\\?(?:["`]|'(?!'))/gu;
/** A field that holds a question's text, whether or not it ends in a question mark ("Name a club that ..."). Not one that code puts together. */
const PROMPT = /\b(?:prompt|question|question_?text|clue)\\?["']?\s?:\s?(?:\{\s{0,40}\\?["']?[a-z]{2}\\?["']?\s?:\s?)?\\?["'`](?!\\?["'`])(?=[^"`\n]{15})(?![^"`\n]{0,200}\$\{)/gi;
const STARRED_OPTION = /^\s{0,4}[A-F][).]\s.{1,300}\*\s*$/;
const TABLE_HEAD = /^(?=(?:.*[,;\t])?"?(?:question|prompt)(?:_?(?:en|text))?"?[,;\t])(?=.*(?:correct|answer|solution))/i;
const DATA_FILE = /\.(?:jsonl?|csv|tsv|txt|sql|md|ya?ml)$/i;
const TEST_FILE = /\.test\.[cm]?[jt]sx?$/;
const IN_TESTS = /(?:^|\/)(?:tests|__tests__|__fixtures__|fixtures)\//;

export function quizContentIn(path: string, text: string): string[] {
  const lines = text.split('\n');
  const starred = lines.filter((line) => line.length < 320 && STARRED_OPTION.test(line)).length;
  const answers = text.match(ANSWER)?.length ?? 0;
  const right = text.match(RIGHT)?.length ?? 0;
  const questions = Math.max((text.match(QUESTION) ?? []).filter((end) => end.includes(' ')).length, text.match(PROMPT)?.length ?? 0);
  const found: string[] = [];
  if (starred >= 3) found.push(`${starred} options marked as right with a star`);
  if (/\.[ct]sv$/i.test(path) && TABLE_HEAD.test(lines[0] ?? '') && lines.filter((line) => line.trim()).length > 3) found.push('a table of questions and answers');
  // Invented questions are at home in tests; a file of them as large as a bank is not.
  const pairs = TEST_FILE.test(path) ? 60 : IN_TESTS.test(path) ? 20 : 3;
  if (questions >= pairs && answers + right >= pairs) found.push(`${questions} questions with ${answers + right} answers`);
  else if (!TEST_FILE.test(path) && !IN_TESTS.test(path)) {
    if (answers >= 15) found.push(`${answers} answers written out`);
    if (DATA_FILE.test(path) && questions >= 10) found.push(`${questions} questions`);
  }
  return found;
}

/**
 * Migrations that have run everywhere: a new database is built from them, so they stay as they are. Held to the letter (sha256).
 * Nothing is added here to make a red check green: take the content out and load it into the database from the private store.
 */
const KNOWN: Record<string, string> = {
  'supabase/migrations/20260810130000_manual_club_campaign_quizzes.sql': '34af5eac1b67f18448ceffc3eda454dcb9b21d1efb9ba5a44a9193237308cbb2',
  'supabase/migrations/20260812055000_make_quiz_page_seed_reproducible.sql': 'b20ee54b6cf477edc851fab5152d778e3ad3a958b0fe46d9d3f136247c9ded2c',
  'supabase/migrations/20260829191541_add_spanish_market_campaign_quizzes.sql': 'aa44f432426421afd81f141cc438491852b108fa74b4a3b4f4c7b893d6cb233c',
  // An old plan: examples of a schema.
  '.opencode/plans/payload-schema-update.md': '094e7cffe9cb0b02800ae526442a4ca5752e86796918b9a578bf28baf862c8b6',
};
/** Names of fields, no content. */
const SCHEMAS = new Set(['openapi.json', 'tests/openapi/__fixtures__/openapi.baseline.json']);

describe('no quiz content in a public repository', () => {
  it('no tracked file holds questions with their answers', () => {
    const files = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }).split('\0').filter(Boolean);
    expect(files.length).toBeGreaterThan(1000);
    const found: Record<string, string[]> = {};
    for (const path of files) {
      if (SCHEMAS.has(path) || !existsSync(path) || !statSync(path).isFile()) continue;
      const bytes = readFileSync(path);
      if (bytes.includes(0) || KNOWN[path] === createHash('sha256').update(bytes).digest('hex')) continue;
      const what = quizContentIn(path, bytes.toString('utf8'));
      if (what.length) found[path] = what;
    }
    expect(found).toEqual({});
  }, 60_000);

  const many = <T>(count: number, of: (n: number) => T) => Array.from({ length: count }, (_, n) => of(n));
  const ask = (n: number) => `Who won the Orvel Cup in year ${n}?`;

  it.each([
    ['import/orvel.txt', many(3, (n) => `${n}. ${ask(n)}\nA) Mirek\nB) Varga*\nDifficulty: Easy`).join('\n\n')],
    ['scripts/orvel.csv', ['prompt,option_a,option_b,correct_index', ...many(3, (n) => `${ask(n)},Mirek,Varga,1`)].join('\n')],
    ['src/modules/orvel/bank.ts', many(4, (n) => `{ prompt: '${ask(n)}', options: ['Mirek', 'Varga'], correctIndex: 1 },`).join('\n')],
    ['scripts/orvel.json', JSON.stringify(many(4, (n) => ({ prompt: { en: ask(n) }, options: [{ text: 'Mirek', is_correct: true }] })))],
    ['scripts/orvel-list.json', JSON.stringify(many(10, ask))],
    ['scripts/orvel-shot.json', JSON.stringify(many(4, (n) => ({ question: ask(n), answers: ['Mirek', 'Varga'] })))],
    ['scripts/orvel-day.json', JSON.stringify(many(7, (n) => ({ prompt: { en: `Name a player of Orvel in year ${n}` }, answers: ['Mirek', 'Varga'] })))],
    ['scripts/orvel-day-indented.json', JSON.stringify(many(7, (n) => ({ prompt: { en: `Name a player of Orvel in year ${n}` }, answers: ['Mirek', 'Varga'] })), null, 2)],
    ['scripts/orvel-options.json', JSON.stringify(many(4, (n) => ({ prompt: { en: `Name the captain of Orvel in year ${n}` }, options: [{ text: 'Mirek', correct: true }] })), null, 2)],
    ['scripts/orvel-show.json', JSON.stringify(many(5, (n) => ({ prompt: { ka: `დაასახელეთ ორველის კაპიტანი, ${n}`, en: 'Name him' }, options: [{ id: 'a' }], correct: 'a' })), null, 2)],
    ['scripts/orvel-options.ts', many(4, (n) => `{ prompt: 'Name the captain of Orvel in year ${n}', options: [{ text: 'Mirek', correct: true }] },`).join('\n')],
    ['scripts/orvel-seed.ts', many(4, (n) => `{ prompt: 'Name the captain of Orvel in year ${n}', options: ['Mirek', 'Varga'], correct: 1 },`).join('\n')],
    ['scripts/orvel-clubs.json', JSON.stringify(many(15, (n) => ({ clue: `Orvel ${n}`, display_answer: { en: 'Mirek' } })))],
    ['supabase/migrations/20990101000000_orvel.sql', `INSERT INTO x VALUES ('${JSON.stringify(many(3, (n) => ({ prompt: ask(n), correct_answer: 'Mirek' })))}')`],
    ['tests/fixtures/bank.ts', many(40, (n) => `{ prompt: '${ask(n)}', correctIndex: 1 },`).join('\n')],
  ])('sees content in %s', (path, text) => {
    expect(quizContentIn(path, text)).not.toEqual([]);
  });

  it.each([
    ['src/orvel.ts', 'const right = options.findIndex((o) => o.is_correct === true); return { correctIndex: right, displayAnswer: payload.display_answer };'],
    ['src/orvel.rules.ts', many(6, () => '{ acceptedAnswers: [] }').join('\n')],
    ['src/orvel.texts.ts', many(5, () => '{ question: `Name the eleven: ${title}`, answer: [] }').join('\n')],
    ['src/orvel.engine.ts', many(5, () => "{ question: '', answer: '', prompt: '', correct: 0 }").join('\n')],
    ['src/orvel.score.ts', many(20, (n) => `{ played: ${n}, correct: ${n} }`).join('\n')],
    ['docs/orvel.csv', 'day,questions_attempted,correct_count\n1,20,11\n2,20,12\n3,20,13'],
    ['docs/orvel.md', many(6, () => '{ "correctIndex": 2 }').join('\n')],
    ['supabase/migrations/20990101000000_orvel.sql', many(12, () => "SELECT COALESCE(status, '?'), count(*) FILTER (WHERE is_correct = true) FROM orvel;").join('\n')],
    ['tests/orvel/orvel.test.ts', many(12, (n) => `{ prompt: '${ask(n)}', correctIndex: 1 },`).join('\n')],
  ])('leaves %s alone', (path, text) => {
    expect(quizContentIn(path, text)).toEqual([]);
  });
});
