#!/usr/bin/env node
/**
 * Runs all HQ / harness / content-pipeline real-Postgres integration suites one after another against a single
 * freshly-migrated disposable Postgres template database (migrated ONCE, then cloned per suite for clean isolation).
 *
 * Usage:
 *   CI=true HQ_DB_SUITES_ADMIN_URL=postgresql://postgres:postgres@127.0.0.1:5432/postgres node scripts/run-hq-db-suites.mjs
 *   node scripts/run-hq-db-suites.mjs --local [--only=substr1,substr2]
 *
 * Safety: refuses any non-loopback host, and refuses to run outside CI unless --local is passed; passes only an
 * explicit allowlist of non-secret env vars to child Vitest processes; only creates and drops disposable
 * `quizball_*_test_ci*` databases; never touches production or staging.
 */
import { readdir, readFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import postgres from 'postgres';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const MIGRATIONS_DIR = join(ROOT, 'supabase', 'migrations');
const ADMIN_URL_RAW = process.env.HQ_DB_SUITES_ADMIN_URL ?? 'postgresql://postgres@127.0.0.1:5432/postgres';

const isLocal = process.argv.includes('--local');
const isCi = Boolean(process.env.CI && !['0', 'false'].includes(process.env.CI.toLowerCase()));
const adminParsed = new URL(ADMIN_URL_RAW);
if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(adminParsed.hostname)) {
  console.error(`Refusing non-loopback database host: ${adminParsed.hostname}`);
  process.exit(2);
}
if (!isCi && !isLocal) {
  console.error('Refusing to run outside CI without --local (pass --local for a throwaway local Postgres)');
  process.exit(2);
}
const dbUrlFor = (name) => {
  const u = new URL(ADMIN_URL_RAW);
  u.pathname = `/${name}`;
  return u.toString();
};

const TEMPLATE_DB = 'quizball_room_test_ci_tpl';
const ROOM_DB = 'quizball_room_test_ci_run';
const FIXER_DB = 'quizball_content_fixer_test_ci';
const GAPS_DB = 'quizball_content_gaps_test_ci';
const OUTREACH_DB = 'quizball_room_test_ci_outreach';

// Legacy migrations that backfill production-only rows or Supabase storage tables absent on an empty Postgres 16 container.
const NEEDS_LIVE_DATA = new Set([
  '20260725160000_club_badge_question_images.sql',
  '20260726110000_club_badge_quiz_images.sql',
  '20260810131500_manual_club_category_artwork.sql',
  '20260812052000_ensure_quiz_artwork_bucket.sql',
  '20260829191541_add_spanish_market_campaign_quizzes.sql',
  '20260829192549_repair_spanish_campaign_question_quality.sql',
  '20260904140000_agents_sessions_started_at_index.sql',
  '20260904200000_agents_sessions_status_and_archive_fk_indexes.sql',
]);

const BASE_PREAMBLE = `
  DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon; END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated; END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role; END IF;
  END $$;
  ALTER ROLE service_role BYPASSRLS;
  CREATE SCHEMA IF NOT EXISTS auth;
  CREATE SCHEMA IF NOT EXISTS extensions;
  CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
  CREATE EXTENSION IF NOT EXISTS pgcrypto;
  CREATE TABLE IF NOT EXISTS auth.users (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), email text, raw_user_meta_data jsonb DEFAULT '{}'::jsonb, created_at timestamptz DEFAULT now());
  CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT NULL::uuid $$;
  CREATE OR REPLACE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $$ SELECT 'service_role'::text $$;
  CREATE SCHEMA IF NOT EXISTS cron;
  CREATE TABLE IF NOT EXISTS cron.job (jobid bigint, jobname text, schedule text, command text);
  CREATE OR REPLACE FUNCTION cron.schedule(text, text, text) RETURNS bigint LANGUAGE sql AS 'SELECT 1::bigint';
  CREATE OR REPLACE FUNCTION cron.schedule(text, text) RETURNS bigint LANGUAGE sql AS 'SELECT 1::bigint';
  CREATE OR REPLACE FUNCTION cron.unschedule(text) RETURNS boolean LANGUAGE sql AS 'SELECT true';
  CREATE OR REPLACE FUNCTION cron.unschedule(bigint) RETURNS boolean LANGUAGE sql AS 'SELECT true';
`;

const SUITE_DIRS = ['tests/harness', 'tests/hq', 'tests/content-gaps', 'tests/game-reports', 'tests/local-desk'];
// Already run by `db-suites` (`npm run test:hq-sql`).
const SKIP_FILES = new Set(['tests/hq/hq.sql.integration.test.ts']);

async function discoverSuites() {
  const suites = [];
  for (const dir of SUITE_DIRS) {
    const entries = await readdir(join(ROOT, dir)).then((e) => e.sort(), () => []);
    for (const file of entries) {
      if (!/\.(test|spec)\.(ts|mts|js|mjs)$/.test(file)) continue;
      const rel = relative(ROOT, join(ROOT, dir, file));
      if (SKIP_FILES.has(rel)) continue;
      const body = await readFile(join(ROOT, rel), 'utf8');
      const vars = [...new Set([...body.matchAll(/process\.env\.([A-Z0-9_]*TEST_(?:DATABASE|DB)_URL)/g)].map((m) => m[1]))];
      if (!vars.length) continue;
      suites.push({ rel, vars });
    }
  }
  return suites;
}

async function dropDb(admin, name) {
  await admin.unsafe(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${name}' AND pid <> pg_backend_pid()`).catch(() => undefined);
  await admin.unsafe(`DROP DATABASE IF EXISTS ${name}`).catch(() => undefined);
}

async function buildTemplate(admin) {
  const t0 = Date.now();
  await dropDb(admin, TEMPLATE_DB);
  await admin.unsafe(`CREATE DATABASE ${TEMPLATE_DB}`);
  const db = postgres(dbUrlFor(TEMPLATE_DB), { max: 1, onnotice: () => undefined });
  try {
    await db.unsafe(BASE_PREAMBLE);
    const files = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith('.sql')).sort();
    const failed = [];
    for (const file of files) {
      const text = (await readFile(join(MIGRATIONS_DIR, file), 'utf8')).replace(/CREATE EXTENSION[^;]*pg_cron[^;]*;/gi, '');
      const error = await db.unsafe(text).then(() => null, (e) => e);
      if (error) {
        await db.unsafe('ROLLBACK').catch(() => undefined);
        if (!NEEDS_LIVE_DATA.has(file)) failed.push(`${file}: ${error.message}`);
      }
    }
    if (failed.length) throw new Error(`Migration failures on empty DB:\n${failed.join('\n')}`);
    // Clear legacy migration-seeded sample questions so suites see a clean schema-only DB.
    await db.begin(async (tx) => {
      await tx.unsafe('SET LOCAL session_replication_role = replica');
      await tx.unsafe('DELETE FROM question_payloads');
      await tx.unsafe('DELETE FROM questions');
    });
    const secs = ((Date.now() - t0) / 1000).toFixed(1);
    console.log(`[hq-db] Migrated template ${TEMPLATE_DB} (${files.length} files) in ${secs}s`);
  } finally {
    await db.end();
  }
}

function dbForSuite(suite) {
  if (suite.vars.includes('OUTREACH_SQL_TEST_DB_URL')) return { mode: 'empty', dbName: OUTREACH_DB };
  if (suite.vars.includes('CONTENT_GAPS_TEST_DATABASE_URL')) return { mode: 'clone', dbName: GAPS_DB };
  if (suite.vars.some((v) => v.startsWith('CONTENT_FIXER_') || v === 'CONTENT_GAPS_RANKED_TEST_DATABASE_URL')) return { mode: 'clone', dbName: FIXER_DB };
  return { mode: 'clone', dbName: ROOM_DB };
}

// Explicit allowlist for child Vitest processes: never inherit secrets (DATABASE_URL, SUPABASE_*, API keys, etc.).
const CHILD_ENV_ALLOWLIST = [
  'PATH', 'HOME', 'TMPDIR', 'TEMP', 'TMP', 'TZ', 'LANG', 'LC_ALL', 'CI',
  'NODE_OPTIONS', 'NO_COLOR', 'FORCE_COLOR',
  'VITEST_MIN_THREADS', 'VITEST_MAX_THREADS', 'VITEST_MIN_FORKS', 'VITEST_MAX_FORKS', 'VITEST_MAX_WORKERS',
];

function buildChildEnv(envExtra) {
  const env = { NODE_ENV: 'test' };
  for (const key of CHILD_ENV_ALLOWLIST) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return { ...env, ...envExtra };
}

function runVitest(rel, envExtra) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const child = spawn(process.execPath, [join(ROOT, 'node_modules/vitest/vitest.mjs'), 'run', '--no-file-parallelism', '--testTimeout=20000', rel], {
      cwd: ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: buildChildEnv(envExtra),
    });
    let out = '';
    child.stdout.on('data', (c) => { out += c.toString(); });
    child.stderr.on('data', (c) => { out += c.toString(); });
    child.on('exit', (code) => {
      resolve({ code: code ?? 1, ms: Date.now() - t0, out });
    });
  });
}

const totalStart = Date.now();
const onlyArg = process.argv.find((a) => a.startsWith('--only='))?.slice('--only='.length);
const suites = (await discoverSuites()).filter((s) => !onlyArg || onlyArg.split(',').some((k) => s.rel.includes(k)));
if (!suites.length) {
  console.error(onlyArg ? `[hq-db] No database suites matched --only=${onlyArg}` : '[hq-db] No database suites found');
  process.exit(1);
}
const admin = postgres(ADMIN_URL_RAW, { max: 1, onnotice: () => undefined });
console.log(`[hq-db] Running ${suites.length} database suites`);

const results = [];
try {
  await buildTemplate(admin);
  for (let i = 0; i < suites.length; i += 1) {
    const suite = suites[i];
    const target = dbForSuite(suite);
    const envExtra = {};
    if (target.mode === 'admin') {
      for (const v of suite.vars) envExtra[v] = ADMIN_URL_RAW;
    } else if (target.mode === 'empty') {
      await dropDb(admin, target.dbName);
      await admin.unsafe(`CREATE DATABASE ${target.dbName}`);
      for (const v of suite.vars) envExtra[v] = dbUrlFor(target.dbName);
    } else {
      await dropDb(admin, target.dbName);
      await admin.unsafe(`CREATE DATABASE ${target.dbName} TEMPLATE ${TEMPLATE_DB}`);
      for (const v of suite.vars) envExtra[v] = dbUrlFor(target.dbName);
    }
    const r = await runVitest(suite.rel, envExtra);
    if (target.dbName) await dropDb(admin, target.dbName);
    const status = r.code === 0 ? 'PASS' : 'FAIL';
    const summaryLine = r.out.split('\n').find((l) => /Tests\s+\d+/.test(l))?.trim() ?? '';
    console.log(`[${String(i + 1).padStart(2, ' ')}/${suites.length}] ${status} (${(r.ms / 1000).toFixed(1)}s) ${suite.rel}${summaryLine ? ` — ${summaryLine}` : ''}`);
    if (r.code !== 0) {
      const failLines = r.out.split('\n').filter((l) => /FAIL |Error:|AssertionError|PostgresError|TypeError/.test(l)).slice(0, 6);
      for (const l of failLines) console.log(`    ${l.trim()}`);
    }
    results.push({ ...suite, status, ms: r.ms, summaryLine, out: r.out });
  }
} finally {
  for (const name of [ROOM_DB, FIXER_DB, GAPS_DB, OUTREACH_DB, TEMPLATE_DB]) await dropDb(admin, name);
  await admin.end();
}

const totalSec = ((Date.now() - totalStart) / 1000).toFixed(1);
const passed = results.filter((r) => r.status === 'PASS');
const failed = results.filter((r) => r.status === 'FAIL');
console.log(`\n[hq-db] Done in ${totalSec}s: ${passed.length} passed, ${failed.length} failed (of ${results.length})`);
if (failed.length) {
  console.log('[hq-db] Red suites:');
  for (const f of failed) console.log(`  - ${f.rel} (${(f.ms / 1000).toFixed(1)}s)`);
  process.exit(1);
}
