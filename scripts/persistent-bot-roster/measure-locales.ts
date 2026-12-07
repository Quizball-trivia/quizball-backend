/**
 * Measure what real players of each locale country look like (read-only, aggregates only) into locale-patterns.json,
 * and freeze every taken nickname as salted hashes into out-locales/exclusion.json, which is never committed: anyone
 * holding the public salt could test guesses against it. generate-locales.ts then commits only the names it hit.
 *
 *   ROSTER_MEASURE_DATABASE_URL=<prod, read-only>            shapes, clubs, hours, languages, exclusion
 *   ROSTER_MEASURE_EXCLUSION_DATABASE_URLS=<staging,...>     extra environments whose nicknames are also excluded
 *   npx tsx scripts/persistent-bot-roster/measure-locales.ts --out scripts/persistent-bot-roster/locale-patterns.json \
 *     --exclusion-out scripts/persistent-bot-roster/out-locales/exclusion.json
 */

import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import path from 'node:path';

import { buildExclusion, exclusionDigest } from './exclusion.js';
import type { LocaleCountryPatterns, LocaleNameShape, LocalePatterns } from './locale-patterns.js';
import { LOCALE_COUNTRIES, MAIN_TZ } from './locales/index.js';
import { measureNames, registeredNicknames } from './measure-name-templates.js';
import type { WeightedString } from './patterns.js';
import { openReadOnlyDb, type ReadOnlyDb } from './readonly-db.js';

const HOUR_WINDOW_DAYS = 14;

function argVal(flag: string, fallback: string): string {
  const i = process.argv.indexOf(flag);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1]! : fallback;
}

const countryList = LOCALE_COUNTRIES.map((c) => `'${c}'`).join(',');

/** A real person who chose a nickname and played: the population bots stand in for. */
const REAL_NAMED = `NOT u.is_ai AND NOT u.is_seed AND NOT u.is_guest AND u.nickname IS NOT NULL
  AND upper(u.country) IN (${countryList})`;

async function nameShapes(db: ReadOnlyDb): Promise<Record<string, LocaleNameShape>> {
  const rows = await db.query<{
    c: string; n: number; two: number; digit: number; lower: number; upper: number; us: number; dot: number;
    accent: number; year: number;
  }[]>(`
    WITH u AS (
      SELECT upper(u.country) AS c, u.nickname AS n FROM users u
       WHERE ${REAL_NAMED} AND EXISTS (SELECT 1 FROM match_players mp WHERE mp.user_id = u.id)
    )
    SELECT c, count(*)::int AS n,
      avg((n ~ ' ')::int)::float8 AS two,
      avg((n ~ '[0-9]')::int)::float8 AS digit,
      avg((n = lower(n) AND n ~ '[^0-9]')::int)::float8 AS lower,
      avg((n = upper(n) AND n ~ '[A-Za-z]')::int)::float8 AS upper,
      avg((n ~ '_')::int)::float8 AS us,
      avg((n ~ '\\.')::int)::float8 AS dot,
      avg((octet_length(n) > char_length(n))::int)::float8 AS accent,
      avg((n ~ '(19|20)[0-9]{2}$')::int)::float8 AS year
    FROM u GROUP BY c`);
  const out: Record<string, LocaleNameShape> = {};
  for (const r of rows) {
    out[r.c] = {
      sample: r.n, twoWord: r.two, digit: r.digit, allLower: r.lower, allUpper: r.upper, underscore: r.us,
      dot: r.dot, accent: r.accent, yearSuffix: r.year,
    };
  }
  return out;
}

async function clubs(db: ReadOnlyDb): Promise<Record<string, WeightedString[]>> {
  const rows = await db.query<{ c: string; f: string; k: number }[]>(`
    WITH t AS (
      SELECT upper(u.country) AS c, u.favorite_club AS f, count(*)::int AS k,
             row_number() OVER (PARTITION BY upper(u.country) ORDER BY count(*) DESC, u.favorite_club) AS rn
        FROM users u WHERE ${REAL_NAMED} AND u.favorite_club IS NOT NULL
       GROUP BY 1, 2
    )
    SELECT c, f, k FROM t WHERE rn <= 25 ORDER BY c, k DESC, f`);
  const out: Record<string, WeightedString[]> = {};
  for (const r of rows) (out[r.c] ??= []).push({ value: r.f, weight: r.k });
  return out;
}

async function localHours(db: ReadOnlyDb): Promise<Record<string, number[]>> {
  const zones = LOCALE_COUNTRIES.map((c) => `('${c}','${MAIN_TZ[c]}')`).join(',');
  const rows = await db.query<{ c: string; h: number; k: number }[]>(`
    WITH tz(c, z) AS (VALUES ${zones})
    SELECT tz.c, extract(hour FROM m.started_at AT TIME ZONE tz.z)::int AS h, count(*)::int AS k
      FROM matches m
      JOIN match_players mp ON mp.match_id = m.id
      JOIN users u ON u.id = mp.user_id
      JOIN tz ON tz.c = upper(u.country)
     WHERE m.started_at >= now() - interval '${HOUR_WINDOW_DAYS} days' AND NOT u.is_ai AND NOT u.is_seed
     GROUP BY 1, 2`);
  const out: Record<string, number[]> = {};
  for (const r of rows) (out[r.c] ??= new Array(24).fill(0))[r.h] = r.k;
  for (const [c, hours] of Object.entries(out)) {
    const total = hours.reduce((a, b) => a + b, 0);
    out[c] = hours.map((k) => +(k / total).toFixed(4));
  }
  return out;
}

async function languages(db: ReadOnlyDb): Promise<Record<string, WeightedString[]>> {
  const rows = await db.query<{ c: string; l: string; k: number }[]>(`
    SELECT upper(u.country) AS c, coalesce(u.preferred_language, 'en') AS l, count(*)::int AS k
      FROM users u WHERE ${REAL_NAMED} GROUP BY 1, 2 ORDER BY 1, 3 DESC`);
  const out: Record<string, WeightedString[]> = {};
  for (const r of rows) (out[r.c] ??= []).push({ value: r.l, weight: r.k });
  return out;
}

async function trailingDigits(db: ReadOnlyDb): Promise<WeightedString[]> {
  const rows = await db.query<{ d: string; k: number }[]>(`
    SELECT substring(u.nickname from '([0-9]+)$') AS d, count(*)::int AS k
      FROM users u WHERE ${REAL_NAMED} AND u.nickname ~ '[^0-9 ][0-9]+$'
     GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT 60`);
  return rows.map((r) => ({ value: r.d, weight: r.k }));
}

async function takenNames(db: ReadOnlyDb): Promise<string[]> {
  const rows = await db.query<{ x: string }[]>(`
    SELECT x FROM (
      SELECT nickname AS x FROM users WHERE nickname IS NOT NULL
      UNION ALL SELECT old_nickname FROM nickname_history WHERE old_nickname IS NOT NULL
      UNION ALL SELECT new_nickname FROM nickname_history WHERE new_nickname IS NOT NULL
    ) s`);
  return rows.map((r) => r.x);
}

async function main() {
  const out = path.resolve(process.cwd(), argVal('--out', 'scripts/persistent-bot-roster/locale-patterns.json'));
  const exclusionOut = path.resolve(process.cwd(), argVal('--exclusion-out', 'scripts/persistent-bot-roster/out-locales/exclusion.json'));
  const label = argVal('--label', process.env.ROSTER_ENV_TAG ?? 'prod');
  const db = openReadOnlyDb({ statementTimeoutMs: 30_000 });
  const extra = (process.env.ROSTER_MEASURE_EXCLUSION_DATABASE_URLS ?? '').split(',').map((s) => s.trim()).filter(Boolean);

  const shapes = await nameShapes(db);
  const clubRows = await clubs(db);
  const hours = await localHours(db);
  const langs = await languages(db);
  const digits = await trailingDigits(db);
  const nameTemplates = { generatedAt: new Date().toISOString(), ...measureNames(await registeredNicknames(db)) };
  const names = await takenNames(db);
  for (const dsn of extra) names.push(...(await takenNames(openReadOnlyDb({ statementTimeoutMs: 30_000, dsn }))));
  const full = buildExclusion(names, randomBytes(16).toString('hex'), 16);

  const countries: Record<string, LocaleCountryPatterns> = {};
  for (const c of LOCALE_COUNTRIES) {
    const name = shapes[c];
    if (!name || !clubRows[c] || !hours[c] || !langs[c]) throw new Error(`No real players measured for ${c}`);
    countries[c] = { name, clubs: clubRows[c]!, localHourShare: hours[c]!, languages: langs[c]! };
  }
  const patterns: LocalePatterns = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    measuredAgainst: `${label}${extra.length ? ` (+${extra.length} env for exclusion)` : ''}`,
    countries,
    trailingDigitTokens: digits,
    // Filled with the names the roster runs into by generate-locales.ts.
    exclusion: { ...full, count: 0, sha256: exclusionDigest([]), hashes: [], measuredCount: full.count, measuredSha256: full.sha256 },
    nameTemplates,
  };
  writeFileSync(exclusionOut, `${JSON.stringify(full)}\n`);
  writeFileSync(out, `${JSON.stringify(patterns, null, 2)}\n`);
  process.stdout.write(`Wrote ${out}: ${LOCALE_COUNTRIES.length} countries; ${full.count} taken names to ${exclusionOut}\n`);
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
  process.exit(1);
});
