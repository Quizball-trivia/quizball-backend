/**
 * Create the localized batch, STAGED: users with ai_kind='staged' and profiles with status='resting', so no picker,
 * leaderboard, search or profile surface can show them until activate-locales.ts flips both. Manifest-gated like
 * create.ts: the report must be the approved one, the inputs must hash to what the manifest recorded, and the roster
 * regenerated from them must match the manifest's digest. All rows are written in ONE transaction; any name already
 * taken (users or nickname history) aborts everything.
 *
 *   DATABASE_URL=<staging> npx tsx scripts/persistent-bot-roster/create-locales.ts \
 *     --manifest scripts/persistent-bot-roster/out-locales/roster.manifest.json \
 *     --report scripts/persistent-bot-roster/out-locales/REPORT.md --approved-report <sha256> --batch <id> [--dry]
 */

import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import postgres from 'postgres';

import { isNicknameAllowed } from '../../src/modules/moderation/text-moderation.js';
import { AVATAR_SLOTS, FREE_AVATAR_PART_IDS } from '../../src/modules/users/avatar-customization.js';
import type { SqlLike, Tx } from './db-types.js';
import type { LocalePatterns } from './locale-patterns.js';
import { generateLocaleRoster, localeRosterDigest, type LocaleBot } from './locale-roster.js';
import { resolveTarget } from '../bot-burnin/target-guard.js';
import { sha256 } from './manifest.js';
import type { RosterPatterns } from './patterns.js';

const CHUNK_SIZE = 250;

export interface LocaleManifest {
  kind: 'locale-roster';
  seed: number;
  anchorDay: string;
  count: number;
  quotas: Record<string, number>;
  patternsSha256: string;
  localePatternsSha256: string;
  exclusionSha256: string;
  rosterSha256: string;
  reportSha256: string;
}

function argVal(flag: string): string | undefined {
  const i = process.argv.indexOf(flag);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : undefined;
}

function jsonbArrayLiteral(values: readonly (string | null)[]): string {
  return `{${values.map((v) => (v === null ? 'NULL' : `"${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`)).join(',')}}`;
}

export function verifyLocalePlan(cfg: {
  manifestPath: string; reportPath: string; approvedReport: string; patternsPath: string; localePatternsPath: string;
}): { manifest: LocaleManifest; bots: LocaleBot[]; manifestDigest: string } {
  const manifestRaw = readFileSync(cfg.manifestPath, 'utf8');
  const manifest = JSON.parse(manifestRaw) as LocaleManifest;
  if (manifest.kind !== 'locale-roster') throw new Error(`Not a locale-roster manifest: ${cfg.manifestPath}`);
  const reportText = readFileSync(cfg.reportPath, 'utf8');
  const reportSha = sha256(reportText);
  if (reportSha !== cfg.approvedReport) throw new Error(`--approved-report does not match the report (${reportSha}). Refusing.`);
  if (reportSha !== manifest.reportSha256) throw new Error('The report is not the one this manifest was generated with. Refusing.');
  // The approval is of the report; the roster it shows is named in it, so a swapped manifest cannot ride on it.
  const shown = reportText.match(/^Seed (\d+) · (\d+) bots · roster sha256 `([0-9a-f]{64})`/m);
  if (!shown || Number(shown[1]) !== manifest.seed || Number(shown[2]) !== manifest.count || shown[3] !== manifest.rosterSha256) {
    throw new Error('The approved report shows a different seed, size or roster than the manifest. Refusing.');
  }
  const baseRaw = readFileSync(cfg.patternsPath);
  const localeRaw = readFileSync(cfg.localePatternsPath);
  if (sha256(baseRaw) !== manifest.patternsSha256) throw new Error('patterns.json changed since the manifest. Refusing.');
  if (sha256(localeRaw) !== manifest.localePatternsSha256) throw new Error('locale-patterns.json changed since the manifest. Refusing.');
  const locale = JSON.parse(localeRaw.toString()) as LocalePatterns;
  const bots = generateLocaleRoster({
    seed: manifest.seed,
    base: JSON.parse(baseRaw.toString()) as RosterPatterns,
    locale,
    quotas: manifest.quotas,
    anchorDay: manifest.anchorDay,
  });
  if (bots.length !== manifest.count) throw new Error(`Regenerated ${bots.length} bots, manifest says ${manifest.count}. Refusing.`);
  if (localeRosterDigest(bots) !== manifest.rosterSha256) throw new Error('Regenerated roster does not match the manifest digest. Refusing.');
  const flagged = bots.filter((b) => !isNicknameAllowed(b.nickname)).map((b) => b.nickname);
  if (flagged.length > 0) throw new Error(`Nickname moderator flags ${flagged.length}: ${flagged.slice(0, 20).join(', ')}. Refusing.`);
  return { manifest, bots, manifestDigest: sha256(manifestRaw) };
}

export class LocaleCollisionError extends Error {
  constructor(public readonly collisions: string[]) {
    super(`Aborted: ${collisions.length} name(s) already taken: ${collisions.slice(0, 20).join(', ')}`);
  }
}

/** Every zone the batch uses must exist in the target server's tzdata, or the daily-cap SQL would fall back to Tbilisi. */
async function assertZonesKnown(sql: SqlLike, bots: LocaleBot[]): Promise<void> {
  const zones = [...new Set(bots.map((b) => b.tz))];
  const known = new Set((await sql<{ name: string }[]>`
    SELECT name FROM pg_timezone_names WHERE name = ANY(${zones})`).map((r) => r.name));
  const missing = zones.filter((z) => !known.has(z));
  if (missing.length > 0) throw new Error(`Target database does not know zones: ${missing.join(', ')}. Refusing.`);
}

/** Paid parts in a customization, by the profile check's own rule (users.service: anything not in the free list). */
export function paidParts(customization: Record<string, unknown> | null | undefined): { slot: string; part: string }[] {
  if (!customization) return [];
  return AVATAR_SLOTS.flatMap((slot) => {
    const part = customization[slot];
    return typeof part === 'string' && part && !FREE_AVATAR_PART_IDS[slot].has(part) ? [{ slot, part }] : [];
  });
}

const ELIGIBLE_PRODUCT = `type = 'avatar' AND is_active AND NOT COALESCE((metadata->>'rewardOnly')::boolean, false)
  AND COALESCE(metadata->>'assetUrl', '') <> ''`;

/** Every paid part the roster wears must have a product this catalog can sell, or the bot would wear what it cannot own. */
async function assertPaidPartsSold(tx: Tx, bots: LocaleBot[]): Promise<void> {
  const sold = new Set((await tx.unsafe<{ k: string }[]>(
    `SELECT DISTINCT (metadata->>'slot') || ':' || (metadata->>'avatarPartId') AS k FROM store_products WHERE ${ELIGIBLE_PRODUCT}`,
  )).map((r) => r.k));
  const missing = [...new Set(bots.flatMap((b) => paidParts(b.avatarCustomization as Record<string, unknown> | null)
    .map((p) => `${p.slot}:${p.part}`)))].filter((k) => !sold.has(k));
  if (missing.length > 0) throw new Error(`No store product for worn paid part(s): ${missing.sort().join(', ')}. Refusing.`);
}

/**
 * The store product behind each paid part a bot wears: one per worn slot, and only a product the store sells now
 * (active, with an asset to draw); a retired copy of the part is never granted. A part with no product is free in
 * this catalog, as the profile check treats it.
 */
function wornStoreParts(sql: Tx, ids: string[] | null, batch?: string) {
  return sql`
    SELECT DISTINCT ON (u.id, e.key) u.id AS user_id, u.created_at, p.id AS product_id, p.slug
    FROM users u
    CROSS JOIN LATERAL jsonb_each_text(u.avatar_customization) e
    JOIN store_products p ON p.type = 'avatar' AND p.is_active AND p.metadata->>'slot' = e.key AND p.metadata->>'avatarPartId' = e.value
                         AND NOT COALESCE((p.metadata->>'rewardOnly')::boolean, false)
                         AND COALESCE(p.metadata->>'assetUrl', '') <> ''
    WHERE jsonb_typeof(u.avatar_customization) = 'object'
      AND ${ids ? sql`u.id = ANY(${ids}::uuid[])` : sql`u.id IN (SELECT user_id FROM synthetic_player_profiles WHERE schedule->>'batch' = ${batch!})`}
    ORDER BY u.id, e.key, p.sort_order, p.id`;
}

export async function createLocaleBatch(
  sql: SqlLike, bots: LocaleBot[], batch: string, manifestDigest: string,
): Promise<string[]> {
  await assertZonesKnown(sql, bots);
  return (await sql.begin(async (rawTx) => {
    const tx = rawTx as unknown as Tx;
    // One roster per label: activation and rollback address a batch by it.
    await tx`SELECT pg_advisory_xact_lock(hashtext(${`locale-batch:${batch}`}))`;
    const [{ used }] = await tx<{ used: number }[]>`
      SELECT count(*)::int AS used FROM synthetic_player_profiles WHERE schedule->>'batch' = ${batch}`;
    if (used > 0) throw new Error(`Batch label ${batch} already has ${used} bots; pick a new label.`);
    // Both sides canonicalized by the database (NFC, then its own lower()), so "José" typed decomposed, or a dotted
    // İ that JS and Postgres lower differently, cannot slip past as a different name.
    const taken = (await tx<{ x: string }[]>`
      WITH k AS (SELECT DISTINCT lower(normalize(n, NFC)) AS key FROM unnest(${bots.map((b) => b.nickname)}::text[]) AS n)
      SELECT DISTINCT u.key AS x FROM (
        SELECT lower(normalize(nickname, NFC)) AS key FROM users WHERE nickname IS NOT NULL
        UNION ALL SELECT lower(normalize(old_nickname, NFC)) FROM nickname_history WHERE old_nickname IS NOT NULL
        UNION ALL SELECT lower(normalize(new_nickname, NFC)) FROM nickname_history WHERE new_nickname IS NOT NULL
      ) u
      WHERE u.key IN (SELECT key FROM k)`).map((r) => r.x);
    if (taken.length > 0) throw new LocaleCollisionError(taken.sort());
    await assertPaidPartsSold(tx, bots);

    const created: string[] = [];
    for (let start = 0; start < bots.length; start += CHUNK_SIZE) {
      const chunk = bots.slice(start, start + CHUNK_SIZE);
      const ids = chunk.map(() => randomUUID());
      await tx`
        INSERT INTO users (
          id, email, nickname, country, preferred_language, avatar_url, avatar_customization, onboarding_complete,
          is_ai, ai_kind, coins, tickets, tickets_refill_started_at, favorite_club, created_at, updated_at
        )
        SELECT id, NULL, nickname, country, language, NULL, avatar_customization, true,
               true, 'staged', 0, 0, NULL, favorite_club, joined_at, joined_at
        FROM unnest(
          ${ids}::uuid[],
          ${chunk.map((b) => b.nickname)}::text[],
          ${chunk.map((b) => b.country)}::text[],
          ${chunk.map((b) => b.language)}::text[],
          ${jsonbArrayLiteral(chunk.map((b) => (b.avatarCustomization ? JSON.stringify(b.avatarCustomization) : null)))}::jsonb[],
          ${chunk.map((b) => b.favoriteClub)}::text[],
          ${chunk.map((b) => b.joinedAt)}::timestamptz[]
        ) AS t(id, nickname, country, language, avatar_customization, favorite_club, joined_at)`;
      await tx`
        INSERT INTO ranked_profiles (
          user_id, rp, tier, placement_status, placement_required, placement_played, placement_wins,
          placement_seed_rp, placement_perf_sum, placement_points_for_sum, placement_points_against_sum,
          current_win_streak, last_ranked_match_at
        )
        SELECT user_id, 450, 'Youth Prospect', 'unplaced', 3, 0, 0, NULL, 0, 0, 0, 0, NULL
        FROM unnest(${ids}::uuid[]) AS t(user_id)`;
      await tx`
        INSERT INTO synthetic_player_profiles (
          user_id, status, base_skill, consistency, speed_offset, category_affinities, schedule, daily_cap,
          home_city, home_lat, home_lng, favorite_club, rename_propensity, personality_seed, created_at
        )
        SELECT user_id, 'resting', base_skill, consistency, speed_offset, category_affinities, schedule, daily_cap,
               home_city, home_lat, home_lng, favorite_club, rename_propensity, personality_seed, joined_at
        FROM unnest(
          ${ids}::uuid[],
          ${chunk.map((b) => String(b.baseSkill))}::text[]::real[],
          ${chunk.map((b) => String(b.consistency))}::text[]::real[],
          ${chunk.map((b) => String(b.speedOffset))}::text[]::real[],
          ${jsonbArrayLiteral(chunk.map((b) => JSON.stringify(b.categoryAffinities)))}::jsonb[],
          ${jsonbArrayLiteral(chunk.map((b) => JSON.stringify({
            ...b.schedule, batch, manifestDigest, band: b.skillBand, willRename: b.willRename, cohort: b.cohort,
          })))}::jsonb[],
          ${chunk.map((b) => String(b.dailyCap))}::text[]::smallint[],
          ${chunk.map((b) => b.homeCity)}::text[],
          ${chunk.map((b) => String(b.homeLat))}::text[]::float8[],
          ${chunk.map((b) => String(b.homeLng))}::text[]::float8[],
          ${chunk.map((b) => b.favoriteClub)}::text[],
          ${chunk.map((b) => String(b.renamePropensity))}::text[]::real[],
          ${chunk.map((b) => String(b.personalitySeed))}::text[]::bigint[],
          ${chunk.map((b) => b.joinedAt)}::timestamptz[]
        ) AS t(user_id, base_skill, consistency, speed_offset, category_affinities, schedule, daily_cap,
               home_city, home_lat, home_lng, favorite_club, rename_propensity, personality_seed, joined_at)`;
      created.push(...ids);
    }
    // A worn store part is an owned one: players buy a part before they can equip it (users.service checks the
    // inventory). Ownership only, dated after joining: no purchase row and no coins, which bots never hold.
    await tx`
      INSERT INTO user_inventory (user_id, product_id, quantity, acquired_at)
      SELECT w.user_id, w.product_id, 1,
             LEAST(now(), w.created_at + make_interval(hours => 24 + mod(hashtext(w.user_id::text || w.slug)::bigint + 2147483648, 13 * 24)::int))
      FROM (${wornStoreParts(tx, created)}) w
      ON CONFLICT (user_id, product_id) DO NOTHING`;
    return created;
  })) as string[];
}

/** After commit: the batch exists exactly, hidden, unplaced, with no balances and no sign-in identity. */
export async function checkStagedBatch(sql: SqlLike, batch: string, count: number): Promise<string[]> {
  const [c] = await sql<{
    n: number; staged: number; resting: number; unplaced: number; money: number; ident: number;
    unowned: number; stray: number; purchases: number;
  }[]>`
    WITH b AS (SELECT user_id FROM synthetic_player_profiles WHERE schedule->>'batch' = ${batch})
    SELECT
      (SELECT count(*)::int FROM b) AS n,
      (SELECT count(*)::int FROM users u JOIN b ON b.user_id = u.id WHERE u.is_ai AND u.ai_kind = 'staged') AS staged,
      (SELECT count(*)::int FROM synthetic_player_profiles p JOIN b USING (user_id) WHERE p.status = 'resting') AS resting,
      (SELECT count(*)::int FROM ranked_profiles r JOIN b USING (user_id) WHERE r.rp = 450 AND r.placement_status = 'unplaced') AS unplaced,
      (SELECT count(*)::int FROM users u JOIN b ON b.user_id = u.id WHERE u.coins <> 0 OR u.tickets <> 0) AS money,
      (SELECT count(*)::int FROM user_identities i JOIN b USING (user_id)) AS ident,
      (SELECT count(*)::int FROM (${wornStoreParts(sql as unknown as Tx, null, batch)}) w
         WHERE NOT EXISTS (SELECT 1 FROM user_inventory i WHERE i.user_id = w.user_id AND i.product_id = w.product_id)) AS unowned,
      (SELECT count(*)::int FROM user_inventory i JOIN b USING (user_id)
         WHERE NOT EXISTS (SELECT 1 FROM (${wornStoreParts(sql as unknown as Tx, null, batch)}) w
                           WHERE w.user_id = i.user_id AND w.product_id = i.product_id)) AS stray,
      (SELECT count(*)::int FROM store_purchases s JOIN b USING (user_id)) AS purchases`;
  const problems: string[] = [];
  if (c!.n !== count) problems.push(`profiles ${c!.n} != ${count}`);
  if (c!.staged !== count) problems.push(`staged users ${c!.staged} != ${count}`);
  if (c!.resting !== count) problems.push(`resting profiles ${c!.resting} != ${count}`);
  if (c!.unplaced !== count) problems.push(`unplaced 450 RP ${c!.unplaced} != ${count}`);
  if (c!.money !== 0) problems.push(`${c!.money} with coins or tickets`);
  if (c!.ident !== 0) problems.push(`${c!.ident} with a sign-in identity`);
  if (c!.unowned !== 0) problems.push(`${c!.unowned} worn store parts not in inventory`);
  if (c!.stray !== 0) problems.push(`${c!.stray} inventory rows for parts the bot does not wear`);
  const worn = await sql<{ id: string; avatar: Record<string, unknown> | null; owned: string[] }[]>`
    SELECT u.id, CASE WHEN jsonb_typeof(u.avatar_customization) = 'object' THEN u.avatar_customization END AS avatar,
           COALESCE(array_agg((p.metadata->>'slot') || ':' || (p.metadata->>'avatarPartId')) FILTER (WHERE p.id IS NOT NULL), '{}') AS owned
    FROM users u
    JOIN synthetic_player_profiles s ON s.user_id = u.id AND s.schedule->>'batch' = ${batch}
    LEFT JOIN user_inventory i ON i.user_id = u.id
    LEFT JOIN store_products p ON p.id = i.product_id
    GROUP BY u.id`;
  const unownedPaid = worn.reduce((n, b) => n + paidParts(b.avatar).filter((p) => !b.owned.includes(`${p.slot}:${p.part}`)).length, 0);
  if (unownedPaid !== 0) problems.push(`${unownedPaid} worn paid parts the bot does not own`);
  if (c!.purchases !== 0) problems.push(`${c!.purchases} store purchases`);
  return problems;
}

/**
 * The receipt rebuilt from the database: a batch's members carry its label and manifest digest, so a create whose
 * receipt file was lost (crash after commit, disk error) can still be rolled back exactly.
 */
export async function exportReceipt(sql: SqlLike, batch: string) {
  const rows = await sql<{ id: string; digest: string | null }[]>`
    SELECT p.user_id AS id, p.schedule->>'manifestDigest' AS digest FROM synthetic_player_profiles p
    WHERE p.schedule->>'batch' = ${batch} AND p.schedule ? 'manifestDigest' ORDER BY p.user_id`;
  const digests = [...new Set(rows.map((r) => r.digest))];
  if (rows.length === 0) throw new Error(`No bots in batch ${batch}`);
  if (digests.length !== 1) throw new Error(`Batch ${batch} mixes ${digests.length} manifests; refusing to write one receipt.`);
  return { kind: 'locale-roster' as const, batch, manifestDigest: digests[0]!, count: rows.length, userIds: rows.map((r) => r.id) };
}

/** Receipts are per environment, so a staging and a prod run of the same label never overwrite each other. */
function receiptPath(dir: string, batch: string, databaseUrl: string): string {
  // The port too: two local databases share the host token.
  const port = new URL(databaseUrl).port || '5432';
  const env = `${resolveTarget(databaseUrl).confirmToken}-${port}`.replace(/[^a-z0-9.-]/gi, '_');
  return path.join(dir, `receipt-${env}-${batch}.json`);
}

async function main() {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  if (process.argv[2] === 'export-receipt') {
    const batch = argVal('--batch');
    const databaseUrl = process.env.DATABASE_URL;
    if (!batch || !databaseUrl) throw new Error('usage: DATABASE_URL=… create-locales.ts export-receipt --batch <id>');
    const sql = postgres(databaseUrl, { max: 1, prepare: false, onnotice: () => {} });
    try {
      const receipt = await exportReceipt(sql as unknown as SqlLike, batch);
      const file = receiptPath(path.join(dir, 'out-locales'), batch, databaseUrl);
      writeFileSync(file, `${JSON.stringify({ ...receipt, exportedAt: new Date().toISOString() }, null, 2)}\n`);
      process.stdout.write(`Wrote ${file} (${receipt.count} bots)\n`);
    } finally {
      await sql.end({ timeout: 5 });
    }
    return;
  }
  const manifestPath = path.resolve(argVal('--manifest') ?? path.join(dir, 'out-locales/roster.manifest.json'));
  const batch = argVal('--batch');
  const approvedReport = argVal('--approved-report');
  if (!batch || !approvedReport) throw new Error('--batch <id> and --approved-report <sha256> are required');
  const plan = verifyLocalePlan({
    manifestPath,
    reportPath: path.resolve(argVal('--report') ?? path.join(path.dirname(manifestPath), 'REPORT.md')),
    approvedReport,
    patternsPath: path.resolve(argVal('--patterns') ?? path.join(dir, 'patterns.json')),
    localePatternsPath: path.resolve(argVal('--locale-patterns') ?? path.join(dir, 'locale-patterns.json')),
  });
  process.stdout.write(`Verified: ${plan.bots.length} bots match the approved manifest.\n`);
  if (process.argv.includes('--dry')) return;

  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error('DATABASE_URL is required');
  const sql = postgres(databaseUrl, {
    max: 2, prepare: false, onnotice: () => {},
    connection: { application_name: 'roster-create-locales', statement_timeout: 120_000 },
  });
  try {
    const ids = await createLocaleBatch(sql as unknown as SqlLike, plan.bots, batch, plan.manifestDigest);
    const file = receiptPath(path.dirname(manifestPath), batch, databaseUrl);
    writeFileSync(file, `${JSON.stringify({
      kind: 'locale-roster', batch, manifestDigest: plan.manifestDigest, rosterSha256: plan.manifest.rosterSha256,
      count: ids.length, createdAt: new Date().toISOString(), userIds: [...ids].sort(),
    }, null, 2)}\n`);
    process.stdout.write(`Created ${ids.length} staged bots; receipt ${file} (lost it? run export-receipt --batch ${batch})\n`);
    const problems = await checkStagedBatch(sql as unknown as SqlLike, batch, ids.length);
    if (problems.length > 0) {
      process.stderr.write(`INVARIANT FAILURES (rows are committed; roll back with the receipt):\n - ${problems.join('\n - ')}\n`);
      process.exit(2);
    }
    process.stdout.write('All staged-batch invariants passed.\n');
  } finally {
    await sql.end({ timeout: 5 });
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main().catch((error) => {
    process.stderr.write(`create-locales failed: ${error instanceof Error ? error.stack : String(error)}\n`);
    process.exit(1);
  });
}
