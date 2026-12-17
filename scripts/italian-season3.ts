#!/usr/bin/env npx tsx
/** Italian (default) or Indonesian (--locale=id) copy outside the legacy game-content tables. Private fixture, only counts in logs.
 * Defaults to a read-only staging check. Use --production for its own plan and --write only after approval. Existing games retain their historical content version.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import postgres from 'postgres';
import { releaseDay } from '../src/modules/daily/daily.calendar.js';
import { d501CardSchema } from '../src/modules/darts501/darts501.cards.js';
import { questionContentSchema, problemsOf, type QuestionContent } from '../src/modules/sky-shot/sky-shot.library.js';
import { contentHash, lockContent, packOf } from '../src/modules/sky-shot/sky-shot.seed.js';
import { skyShotPackSchema } from '../src/modules/sky-shot/sky-shot.rules.js';
import { italianProductionUrl } from './italian-release-target.js';
import { POOLER_SAFE, requireStagingTarget } from './staging-target.js';

type Dictionary = Record<string, string>;
type Fixture = { questions: Dictionary; terms: Dictionary; names: Dictionary; auction: Dictionary; aliases: Record<string, string[]> };
const requested = process.argv.find(arg => arg.startsWith('--locale='))?.slice(9) ?? 'it';
if (requested !== 'it' && requested !== 'id') throw new Error('Expected --locale=it or --locale=id');
const locale: 'it' | 'id' = requested;
const fixture: Fixture = JSON.parse(readFileSync(`scripts/.snapshots/${locale === 'it' ? 'italian' : 'indonesian'}-season3.json`, 'utf8'));
const write = process.argv.includes('--write');
const env = process.argv.find((arg) => arg.startsWith('--env-file='))?.slice(11) ?? '.env';
const dbUrl = readFileSync(env, 'utf8').match(/^DATABASE_URL\s*=\s*"?([^"\n]+)"?/m)?.[1] ?? '';
const production = process.argv.includes('--production');
const dryRun = process.argv.includes('--dry-run');
const readOnly = process.argv.includes('--production-read-only');
if (write && (dryRun || readOnly)) throw new Error('Conflicting write and read-only flags');
if (readOnly && !production) throw new Error('Specify --production for a production preflight');
if (production && locale === 'id') throw new Error('Indonesian import is staging only');
if (!production) requireStagingTarget(dbUrl);
const target = production ? italianProductionUrl(dbUrl, { write, dryRun, readOnly, overwrite: process.argv.includes('--overwrite') }).href : dbUrl;
const sql = postgres(target, { ...POOLER_SAFE, ssl: 'require', max: 1, connect_timeout: 20 });
const required = (value?: string) => {
  if (!value?.trim()) throw new Error('Missing localized copy in fixture');
  return value;
};
function translate(id: string, raw: unknown): QuestionContent {
  const row = questionContentSchema.parse(raw);
  row.question[locale] ||= required(fixture.questions[row.question.en]);
  for (const a of row.answers) {
    const en = a.name.en;
    a.name[locale] ||= row.kind === 'term' ? required(fixture.terms[en])
      : row.kind === 'national_team' ? required(fixture.names[en])
      : row.kind === 'club' ? fixture.names[en] ?? en : en;
    if (row.kind === 'national_team' || row.kind === 'term') a.alt = [...new Set([...a.alt, ...(fixture.aliases[en] ?? [])])];
  }
  const issues = problemsOf(id, row);
  if (issues.length) throw new Error(`${id}: ${issues.length} invalid answers or collisions`);
  return row;
}

try {
  await sql.begin(write ? 'read write' : 'read only', async (transaction) => {
    const tx = transaction as unknown as postgres.Sql;
    if (write) await lockContent(tx);
    // Sky Shot ships separately. A half-installed schema must never be silently skipped.
    const [tables] = await tx`SELECT to_regclass('sky_shot_questions') IS NOT NULL AS library, to_regclass('sky_shot_days') IS NOT NULL AS days`;
    if (tables.library !== tables.days || (!production && !tables.library)) throw new Error('Incomplete Sky Shot schema');
    const questions = !tables.library ? [] : await tx<{ id: string; version: number; content: QuestionContent }[]>`SELECT id, version, content FROM sky_shot_questions WHERE status = 'ready'`;
    const translations = new Map(questions.map((r) => [r.id, translate(r.id, r.content)]));
    const today = releaseDay(new Date());
    const days = !tables.days ? [] : await tx<{ day: string; prompts: unknown }[]>`SELECT day::text AS day, prompts FROM sky_shot_days WHERE day > ${today}`;
    const updates = days.map((r) => {
      const original = skyShotPackSchema.parse(r.prompts);
      // A scheduled pack can differ from the latest library revision under the same ID.
      const pack = packOf(original.prompts.map(({ id, ...prompt }) => ({ ...translate(id, prompt), id })));
      return { day: r.day, pack, previous: r.prompts };
    });
    function requiredContent(id: string) {
      const row = translations.get(id);
      if (!row) throw new Error(`Unknown Sky Shot question ${id}`);
      return row;
    }
    const darts = await tx<{ category_id: string; card: unknown }[]>`SELECT category_id, card FROM darts501_cards WHERE nullif(card->'subject'->>${locale}::text, '') IS NULL`;
    const cards = darts.map((r) => {
      const card = d501CardSchema.parse(r.card);
      card.subject[locale] = fixture.names[card.subject.en] ?? card.subject.en;
      return { id: r.category_id, text: d501CardSchema.parse(card).subject[locale]! };
    });
    const packs = await tx<{ id: string; title: Dictionary; source: string }[]>`
      SELECT id, title, 'auction_categories' AS source FROM auction_categories WHERE nullif(title->>${locale}::text,'') IS NULL
      UNION ALL SELECT id, title, 'auction_packs' AS source FROM auction_packs WHERE nullif(title->>${locale}::text,'') IS NULL`;
    for (const p of packs) if (required(fixture.auction[p.title.en]).length > 80) throw new Error('Auction title too long');
    console.log({ production, skyShotInstalled: tables.library, questions: questions.length, answers: questions.reduce((n,r) => n + r.content.answers.length, 0), futureDays: days.length, darts: cards.length, auction: packs.length, write });
    if (!write) return;
    writeFileSync(`scripts/.snapshots/season3-${locale}-before-${Date.now()}.json`, JSON.stringify({ questions, days, darts, packs }), { flag: 'wx', mode: 0o600 });
    for (const q of questions) {
      const result = await tx`UPDATE sky_shot_questions SET content = ${tx.json(requiredContent(q.id))}, version = version + 1
        WHERE id = ${q.id} AND version = ${q.version} AND content IS DISTINCT FROM ${tx.json(requiredContent(q.id))}::jsonb`;
      if (!result.count && !(await tx`SELECT 1 FROM sky_shot_questions WHERE id = ${q.id} AND version = ${q.version}`).length) throw new Error('Concurrent Sky Shot edit');
    }
    for (const u of updates) {
      const result = await tx`UPDATE sky_shot_days SET prompts = ${tx.json(u.pack)}, content_version = ${contentHash(u.pack)}
        WHERE day = ${u.day} AND prompts = ${tx.json(u.previous as never)}::jsonb`;
      if (result.count !== 1) throw new Error('Concurrent Sky Shot day edit');
    }
    for (const [i,c] of cards.entries()) {
      const result = await tx`UPDATE darts501_cards SET card = jsonb_set(card, ARRAY['subject', ${locale}::text], to_jsonb(${c.text}::text))
        WHERE category_id = ${c.id} AND card = ${tx.json(darts[i].card as never)}::jsonb`;
      if (result.count !== 1) throw new Error('Concurrent Darts edit');
    }
    for (const p of packs) {
      const result = await tx`UPDATE ${tx(p.source)} SET title = title || jsonb_build_object(${locale}::text, ${fixture.auction[p.title.en]}::text)
        WHERE id = ${p.id} AND title = ${tx.json(p.title)}::jsonb`;
      if (result.count !== 1) throw new Error('Concurrent Auction edit');
    }
  });
} finally { await sql.end(); }
