/**
 * Builds one Football Grid judge version: the shared eligibility store every board is judged against.
 *
 *   npx tsx scripts/football-grid-judge-build.ts --target staging --label compat-20261118 --compat-only --report-dir <private dir>
 *   npx tsx scripts/football-grid-judge-build.ts --target staging --label facts-v1-20261118 --facts <private facts dir> --wordgame-ka --report-dir <dir>
 *   npx tsx scripts/football-grid-judge-build.ts --target staging --label facts-v1-leagues --extend facts-v1-20261118 --facts <private facts dir>
 *   npx tsx scripts/football-grid-judge-build.ts --target staging --activate facts-v1-20261118
 *
 * Sources: (a) compatibility — every reviewed membership and alias of the published releases, each release criterion
 * bound to a shared definition only when it provably means the same thing (football-grid-judge-builder.ts);
 * (b) curated facts (--facts: facts.jsonl, players.jsonl, identity.jsonl, manifest.json — private files, never in
 * this repository). The version is written while 'building', certified board by board, then sealed 'ready'.
 * --extend derives the new version from a sealed one: an exact copy plus the assertions of facts.jsonl (only that file),
 * for footballers and criteria the base already holds. Use it when the base's own private inputs are not at hand.
 * Activation is a separate step. Nothing here contains or prints quiz content beyond counts.
 */
import 'dotenv/config';
import { createHash } from 'node:crypto';
import { execSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import postgres from 'postgres';
import { resolvePistasSeedTarget, SEED_TARGETS, type PistasSeedTarget } from '../src/modules/pistas/pistas.seed.js';
import { footballGridMatchKey, nameSuffixForms, normalizeFootballGridAnswer } from '../src/modules/football-grid/football-grid.answer-resolver.js';
import { labelGaps, playerNameGaps } from '../src/modules/football-grid/football-grid.languages.js';
import { DEALS_CHECKED_BOARDS_ONLY } from '../src/modules/football-grid/football-grid-dealing.js';
import { ROOM_LOCALES } from '../src/modules/room/room.types.js';
import {
  COPY_PARTS,
  certifyBoard,
  semanticLabel,
  decideBindings,
  normalizedAliasOf,
  orderCell,
  factId,
  routeFact,
  lineProblem,
  saidByPerson,
  takenBackRecords,
  teammateFactProblem,
  trophyFactMeetsAppearanceRule,
  type BindingOverride,
  type CriterionRow,
  type DefinitionSpec,
  type FactRecord,
} from '../src/modules/football-grid/football-grid-judge-builder.js';

export interface Args {
  target?: PistasSeedTarget;
  label?: string;
  activate?: string;
  /** Lets op:"retract" facts and wrong-names.jsonl take things out of the new version. For corrections a person started, never a schedule. */
  allowRetract?: boolean;
  discard?: string;
  /** Label of the sealed version this one is copied from before its facts are added. */
  extend?: string;
  facts?: string;
  compatOnly: boolean;
  wordgameKa: boolean;
  reportDir?: string;
  bindingOverrides?: string;
  /** Fact origins whose trophy facts were checked against the appearance rule (comma-separated). */
  appearanceOrigins?: string[];
  allowProduction: boolean;
  /** The private list of second records a person approved: --extend folds these and no others. */
  approvedLinks?: string;
  /** Activates a version with names or labels missing in a language: for a rollback only. */
  despiteLanguages?: boolean;
}

export function parseArgs(argv: string[]): Args {
  const args: Args = { compatOnly: false, wordgameKa: false, allowProduction: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const [flag, inline] = arg.includes('=') ? [arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)] : [arg, undefined];
    // A flag given without its operand is an error, never read as absent (a bare --facts must not build compat-only).
    const value = (): string => {
      const operand = inline ?? argv[++i];
      if (operand === undefined || operand === '' || (inline === undefined && operand.startsWith('--'))) throw new Error(`${flag} needs a value`);
      return operand;
    };
    if (flag === '--target') {
      const target = value() as PistasSeedTarget;
      if (!SEED_TARGETS.includes(target)) throw new Error(`--target must be one of ${SEED_TARGETS.join(', ')}`);
      args.target = target;
    } else if (flag === '--label') args.label = value();
    else if (flag === '--activate') args.activate = value();
    else if (flag === '--discard') args.discard = value();
    else if (flag === '--extend') args.extend = value();
    else if (flag === '--facts') args.facts = value();
    else if (flag === '--report-dir') args.reportDir = value();
    else if (flag === '--binding-overrides') args.bindingOverrides = value();
    else if (flag === '--approved-links') args.approvedLinks = value();
    else if (flag === '--appearance-rule-origins') args.appearanceOrigins = value().split(',').map((origin) => origin.trim()).filter(Boolean);
    else if (arg === '--compat-only') args.compatOnly = true;
    else if (arg === '--allow-retract') args.allowRetract = true;
    else if (arg === '--wordgame-ka') args.wordgameKa = true;
    else if (arg === '--despite-missing-languages') args.despiteLanguages = true;
    else if (arg === '--allow-production') args.allowProduction = true;
    else throw new Error(`Unknown argument ${arg}`);
  }
  return args;
}

const parseJsonl = <T>(bytes: Buffer): T[] => bytes.toString('utf8').split('\n').filter((line) => line.trim()).map((line) => JSON.parse(line) as T);
const readJsonl = <T>(path: string): T[] => parseJsonl<T>(readFileSync(path));
const sha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');
const FACT_FILES = ['facts.jsonl', 'players.jsonl', 'identity.jsonl', 'manifest.json'] as const;

interface PlayerRecord {
  player_id: string;
  name_en?: string | null;
  name_ka?: string | null;
  name_ru?: string | null;
  name_el?: string | null;
  transfermarkt_id?: string | null;
  wikidata_id?: string | null;
  aliases?: Array<{ alias: string; locale: string; type?: string; policy?: string }>;
  excluded_aliases?: Array<string | { alias: string; locale?: string }>;
}
/** A name --extend adds to a footballer the base already holds ("Nico" for Nico Vale). */
interface AliasRecord { player_id: string; alias: string; locale: string; type?: string; origin?: string }
/** Names --extend writes for a footballer whose name in a language is empty or badly written. */
interface NameRecord { player_id: string; ka?: string; ru?: string; el?: string }
/** Spellings of somebody else to take off a footballer, with his own name where the one shown is among them. */
interface WrongNameRecord extends NameRecord { remove: string[] }
/** A footballer --extend puts on the list, named in every language of the game. */
interface NewPlayerRecord {
  player_id: string; name_en: string; name_ka: string; name_ru: string; name_el: string; name_ar: string;
  transfermarkt_id?: string | null; wikidata_id?: string | null; date_of_birth?: string | null;
  /** Accepted when typed, never suggested while typing, and credited last when several share a name. */
  little_known?: boolean;
}
interface IdentityRecord { stub_player_id: string; identified_player_id: string }
/**
 * A pair of records a person read and approved as one footballer. `despite` names what still differs between them
 * ("birthday", "wikidata"), or between the second record and an older one of his ("birthday <that record>").
 */
interface ApprovedLink extends IdentityRecord { proof: string; despite?: string[] }
const approvedLinks = (path: string | undefined): ApprovedLink[] => (path ? readJsonl<ApprovedLink>(path) : []);

const ALIAS_LOCALES = new Set(['en', 'ka', 'translit', 'es', 'tr', 'ru', 'pt', 'de', 'fr', 'el', 'it', 'id', 'ar']);
const GEORGIAN = /[Ⴀ-ჿ]/;

function report(dir: string | undefined, name: string, header: string[], rows: Array<Array<string | number | null>>): void {
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  const clean = (value: string | number | null) => String(value ?? '').replace(/[\t\n]/g, ' ');
  writeFileSync(join(dir, name), [header.join('\t'), ...rows.map((row) => row.map(clean).join('\t'))].join('\n') + '\n');
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const target = resolvePistasSeedTarget(process.env.DATABASE_URL, args.target);
  if (target.kind === 'production' && !args.allowProduction) throw new Error('Production builds need --allow-production (and the owner\'s go-ahead)');
  const sql = postgres(process.env.DATABASE_URL!, { prepare: false, max: 2, idle_timeout: 20, connect_timeout: 30, onnotice: () => {} });
  console.log(`Target: ${target.label}`);
  try {
    if (args.activate) {
      const problems = await languageProblems(sql, args.activate);
      if (problems.length > 0) {
        console.log(`Not written in every language: ${problems.join(', ')}`);
        if (!args.despiteLanguages) throw new Error('Not activated. Fill the languages first; only to go back to an older version, add --despite-missing-languages');
      }
      await activate(sql, args.activate);
      return;
    }
    if (args.discard) {
      await discard(sql, args.discard);
      return;
    }
    if (!args.label) throw new Error('--label is required');
    if (args.extend) {
      if (!args.facts || args.compatOnly) throw new Error('--extend needs --facts <dir> and no --compat-only');
      await extend(sql, args);
      return;
    }
    if (!args.compatOnly && !args.facts) throw new Error('Pass --facts <dir>, or --compat-only for the compatibility snapshot alone');
    await build(sql, args);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

/** Removes a build that never sealed (a failed run). A sealed version is never removed. */
/** Adds every item in place; `target.push(...items)` overflows the call stack on a batch of a few hundred thousand. */
export function append<T>(target: T[], items: readonly T[]): T[] {
  for (const item of items) target.push(item);
  return target;
}

export async function discard(sql: postgres.Sql, label: string): Promise<void> {
  await sql.begin(async (transaction) => {
    const tx = transaction as unknown as postgres.Sql;
    await tx`SET LOCAL statement_timeout = '600s'`;
    const [version] = await tx<Array<{ id: string; status: string }>>`SELECT id, status FROM football_grid_judge_versions WHERE label = ${label}`;
    if (!version) throw new Error(`No judge version ${label}`);
    if (version.status !== 'building') throw new Error(`Judge version ${label} is ${version.status}; only an unsealed build can be discarded`);
    for (const table of ['football_grid_judge_player_identities', 'football_grid_judge_board_hints', 'football_grid_board_certifications', 'football_grid_judge_namesakes', 'football_grid_judge_aliases',
      'football_grid_judge_players', 'football_grid_criterion_players', 'football_grid_criterion_bindings']) {
      await tx.unsafe(`DELETE FROM ${table} WHERE judge_version_id = $1`, [version.id]);
    }
    await tx`DELETE FROM football_grid_judge_versions WHERE id = ${version.id}`;
  });
  console.log(`Discarded the unsealed build ${label}.`);
}

/**
 * A sealed version that must never be played (a stopped nightly update): revoked for good, so the typeahead drops its
 * footballers. Never one that was in use once: games may still be pinned to it. Checked in the same statement.
 */
export async function revoke(sql: postgres.Sql, label: string): Promise<void> {
  const rows = await sql`UPDATE football_grid_judge_versions SET status = 'revoked', revoked_at = now() WHERE label = ${label} AND status = 'ready' AND activated_at IS NULL RETURNING id`;
  if (rows.length !== 1) throw new Error(`Judge version ${label} is not a ready version that was never in use; nothing revoked`);
}

/** A pack's boards that passed the check (certified) and may be dealt (certified, no pointless square): now and under a version. */
export interface PackCount { theme: string; now: number; next: number; nowCertified: number; nextCertified: number }

/**
 * Packs a version would empty. Where the picker deals checked boards only, of boards to deal. Elsewhere every board is
 * dealt, but only a certified one is judged by the version (the others fall back to their release's old answer list):
 * there a pack must keep a certified board, pointless or not.
 */
export function emptiedPacks(packs: PackCount[], checkedOnly: boolean): string[] {
  return packs.filter((pack) => (checkedOnly ? pack.now > 0 && pack.next === 0 : pack.nowCertified > 0 && pack.nextCertified === 0)).map((pack) => pack.theme);
}

/** A switch the checks refused (a pack left empty, the answers in use changed meanwhile), not something that broke. */
export class ActivationRefused extends Error {}

/**
 * `replacing`: the version this one was built on must still be the one in use (an update never undoes a newer one).
 * `withSwitch`: written in the same transaction as the switch, so it is saved exactly when the switch is.
 * The boards are counted before any lock: every answer typed in a pinned game takes a share lock on the version in
 * use, so the switch holds its locks only for two updates, and gives up after a few seconds rather than queue.
 */
export async function activate(
  sql: postgres.Sql, label: string, replacing?: string, withSwitch?: (tx: postgres.Sql) => Promise<void>, checkedOnly = DEALS_CHECKED_BOARDS_ONLY,
): Promise<void> {
  const [version] = await sql<Array<{ id: string; status: string }>>`SELECT id, status FROM football_grid_judge_versions WHERE label = ${label}`;
  if (!version) throw new Error(`No judge version ${label}`);
  if (version.status !== 'ready') throw new Error(`Judge version ${label} is ${version.status}; only a ready version can be activated`);
  const inUse = async (db: postgres.Sql, lock: boolean) => (await (lock
    ? db<Array<{ id: string; label: string }>>`SELECT id::text AS id, label FROM football_grid_judge_versions WHERE status = 'active' FOR UPDATE`
    : db<Array<{ id: string; label: string }>>`SELECT id::text AS id, label FROM football_grid_judge_versions WHERE status = 'active'`))[0];
  const changed = (current: { label: string } | undefined) => new ActivationRefused(`The answers in use changed to ${current?.label ?? 'none'} while ${label} was built on ${replacing}`);
  // Said before the long count, and again under the lock.
  const first = await inUse(sql, false);
  if (replacing !== undefined && first?.label !== replacing) throw changed(first);
  // Boards players can be dealt, by pack: now, and under this version. A version that empties a pack is refused.
  const packs = await sql.begin(async (transaction) => {
    const tx = transaction as unknown as postgres.Sql;
    await tx`SET LOCAL statement_timeout = '60s'`;
    return tx<Array<PackCount & { active: string | null }>>`
      WITH active AS (SELECT id FROM football_grid_judge_versions WHERE status = 'active'),
      off AS (
        SELECT DISTINCT ON (release_id, board_id) release_id, board_id, action FROM football_grid_content_quarantines
         WHERE expires_at IS NULL OR expires_at > now() ORDER BY release_id, board_id, created_at DESC, id DESC
      )
      SELECT b.theme, (SELECT id::text FROM active) AS active,
             (count(*) FILTER (WHERE NOT EXISTS (SELECT 1 FROM active) OR (a.status = 'certified' AND a.metrics->>'dealable' IS DISTINCT FROM 'false')))::int AS now,
             (count(*) FILTER (WHERE n.status = 'certified' AND n.metrics->>'dealable' IS DISTINCT FROM 'false'))::int AS next,
             (count(*) FILTER (WHERE NOT EXISTS (SELECT 1 FROM active) OR a.status = 'certified'))::int AS "nowCertified",
             (count(*) FILTER (WHERE n.status = 'certified'))::int AS "nextCertified"
        FROM football_grid_boards b
        JOIN football_grid_content_releases r ON r.id = b.release_id AND r.status = 'published'
        LEFT JOIN football_grid_board_certifications a ON a.judge_version_id = (SELECT id FROM active) AND a.board_id = b.id
        LEFT JOIN football_grid_board_certifications n ON n.judge_version_id = ${version.id} AND n.board_id = b.id
       WHERE NOT EXISTS (SELECT 1 FROM off WHERE off.action = 'disable' AND off.release_id = b.release_id AND (off.board_id IS NULL OR off.board_id = b.id))
         -- A daily day's board is never dealt in a match (the live picker leaves it out the same way).
         AND NOT EXISTS (SELECT 1 FROM grid_daily_boards g WHERE g.board_id = b.id::text OR g.checksum = b.canonical_checksum)
       GROUP BY 1 ORDER BY 1`;
  }) as unknown as Array<PackCount & { active: string | null }>;
  console.log(`Boards passing the check (certified / dealable), now -> with ${label}: ${packs.map((pack) => `${pack.theme} ${pack.nowCertified}/${pack.now} -> ${pack.nextCertified}/${pack.next}`).join(', ')}`);
  const emptied = emptiedPacks(packs, checkedOnly);
  if (emptied.length > 0) {
    throw new ActivationRefused(checkedOnly
      ? `${label} would leave no board to deal in: ${emptied.join(', ')}`
      : `${label} would leave no board it judges (new games would fall back to the old answers) in: ${emptied.join(', ')}`);
  }
  const counted = packs[0]?.active ?? null;
  await sql.begin(async (transaction) => {
    const tx = transaction as unknown as postgres.Sql;
    await tx`SET LOCAL lock_timeout = '5s'`;
    await tx`SET LOCAL statement_timeout = '10s'`;
    const [locked] = await tx<Array<{ status: string }>>`SELECT status FROM football_grid_judge_versions WHERE id = ${version.id} FOR UPDATE`;
    if (locked?.status !== 'ready') throw new Error(`Judge version ${label} is ${locked?.status ?? 'gone'}; only a ready version can be activated`);
    const current = await inUse(tx, true);
    if (replacing !== undefined && current?.label !== replacing) throw changed(current);
    // The boards were counted against the version in use then: another switch since means counting again.
    if (packs.length > 0 && (current?.id ?? null) !== counted) throw new ActivationRefused(`The answers in use changed while the boards of ${label} were counted; try again`);
    // A version made from an older one lacks the corrections since. Going back to one that was in use is a person's choice.
    const [made] = await tx<Array<{ fresh: boolean }>>`SELECT activated_at IS NULL AND source->>'extends' IS DISTINCT FROM ${current?.label ?? null} AS fresh FROM football_grid_judge_versions WHERE id = ${version.id}`;
    if (made.fresh && current) {
      const now = await identitiesOf(tx, version.id);
      for (const [list, held, what] of [['takenBack', stillHeld, 'answers'], ['takenBackNames', namesStillHeld, 'names']] as const) {
        const takenBack = await takenBackIn(tx, current.id, now, list);
        const [own] = await tx<Array<{ list: string[] | null }>>`SELECT source->${list}::text AS list FROM football_grid_judge_versions WHERE id = ${version.id}`;
        const listed = new Set(own.list ?? []);
        // Held, or merely not on its list: then the next automatic update would bring it back.
        const back = [...new Set([...await held(tx, takenBack, version.id), ...takenBack.filter((row) => !row.all.some((id) => listed.has(`${row.key}|${id}`))).map((row) => row.entry)])];
        if (back.length > 0) throw new ActivationRefused(`${label} would bring back ${back.length} ${what} taken back since (first: ${back[0]})`);
      }
    }
    await tx`UPDATE football_grid_judge_versions SET status = 'ready' WHERE status = 'active'`;
    await tx`UPDATE football_grid_judge_versions SET status = 'active', activated_at = now() WHERE id = ${version.id}`;
    if (withSwitch) await withSwitch(tx);
  });
  console.log(`Activated ${label}. New matches and runs pin it as the rollout percentages allow (football_grid_judge_rollout).`);
}

/** Rows, columns and footballers players can meet that are not written in every language of the game. */
export async function languageProblems(sql: postgres.Sql, label: string): Promise<string[]> {
  const labels = await heavyRead(sql, (tx) => tx<Array<Record<string, string | null> & { family: string }>>`
    WITH replaced AS (
      SELECT release_id FROM (
        SELECT DISTINCT ON (release_id) release_id, action FROM football_grid_content_quarantines
         WHERE board_id IS NULL AND (expires_at IS NULL OR expires_at > now()) ORDER BY release_id, created_at DESC, id DESC
      ) latest WHERE action = 'disable'
    ), used AS (
      SELECT DISTINCT unnest(b.row_criteria || b.column_criteria) AS id
        FROM football_grid_boards b
        JOIN football_grid_judge_versions v ON v.label = ${label}
        JOIN football_grid_board_certifications bc ON bc.judge_version_id = v.id AND bc.board_id = b.id AND bc.status = 'certified'
       WHERE b.release_id NOT IN (SELECT release_id FROM replaced)
          OR b.id IN (SELECT g.board_id::uuid FROM grid_daily_boards g WHERE g.day >= current_date)
    )
    SELECT DISTINCT c.criterion_key, c.family, ${tx(ROOM_LOCALES.map((locale) => `label_${locale}`))}
      FROM football_grid_criteria c JOIN used ON used.id = c.id`);
  const players = await heavyRead(sql, (tx) => tx<Array<{ ka: string | null; ru: string | null; el: string | null; ar: string | null }>>`
    SELECT p.name_ka AS ka, p.name_ru AS ru, p.name_el AS el, a.name_ar AS ar FROM football_grid_judge_players p
      JOIN football_grid_judge_versions v ON v.id = p.judge_version_id AND v.label = ${label}
      LEFT JOIN football_grid_ar_names a ON a.football_player_id = p.football_player_id`);
  const tally = (kind: string, gaps: string[]) => [...new Set(gaps)].map((locale) => `${gaps.filter((gap) => gap === locale).length} ${kind} in ${locale}`);
  return [
    ...tally('rows or columns', labels.flatMap((row) => labelGaps(row.family, Object.fromEntries(ROOM_LOCALES.map((l) => [l, row[`label_${l}`]]))))),
    ...tally('footballers', players.flatMap(playerNameGaps)),
  ];
}

export async function build(sql: postgres.Sql, args: Args): Promise<string> {
  const started = Date.now();
  /** One heavy statement in its own transaction, with a timeout of its own (the role's default is short). */
  const heavy = async <T>(statement: (tx: postgres.Sql) => Promise<T>): Promise<T> => sql.begin(async (transaction) => {
    const tx = transaction as unknown as postgres.Sql;
    await tx`SET LOCAL statement_timeout = '900s'`;
    return statement(tx);
  }) as Promise<T>;
  const log = (message: string) => console.log(`[${((Date.now() - started) / 1000).toFixed(1)}s] ${message}`);
  let gitSha = process.env.BUILDER_SHA ?? 'unknown';
  try { gitSha = execSync('git rev-parse HEAD', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { /* a copy, not a checkout: BUILDER_SHA */ }

  // One snapshot of the published releases, used by every input below: the version's recorded sources are exactly
  // what it was built from, even if a release publishes while it builds.
  const releases = await sql<Array<{ id: string; version: number; manifest_checksum: string }>>`
    SELECT id, version, manifest_checksum FROM football_grid_content_releases WHERE status = 'published' ORDER BY version
  `;
  const releaseIds = releases.map((release) => release.id);
  if (args.facts && existsSync(join(args.facts, 'wrong-names.jsonl'))) throw new Error('wrong-names.jsonl is read by --extend only; a full build takes excluded_aliases in players.jsonl');
  // Each fact input is read once: the version records the hash of exactly the bytes it imports.
  const factBytes = args.facts && !args.compatOnly
    ? new Map(FACT_FILES.map((file) => [file, readFileSync(join(args.facts!, file))]))
    : null;
  const factFiles = factBytes ? Object.fromEntries([...factBytes].map(([file, bytes]) => [file, sha256(bytes)])) : null;
  const [version] = await sql<Array<{ id: string }>>`
    INSERT INTO football_grid_judge_versions (label, source)
    VALUES (${args.label!}, ${sql.json({
      kind: args.compatOnly ? 'compatibility' : 'compatibility+facts',
      releases: releases.map((release) => ({ version: release.version, manifest: release.manifest_checksum })),
      facts: factFiles,
      wordgameKa: args.wordgameKa,
      builder: gitSha,
      resolver: 'football-grid.answer-resolver@' + gitSha.slice(0, 12),
    })})
    RETURNING id
  `;
  const versionId = version.id;
  log(`Version ${args.label} (${versionId}) building`);

  // 1. Bindings: every criterion of a published release, plus those of boards a daily day still plays.
  const criteria = await heavy((tx) => tx<Array<{ id: string; criterion_key: string; family: string; subtype: string; label_en: string; release_version: number; overlap: string }>>`
    WITH pc AS (
      SELECT c.id, c.criterion_key, c.family, c.subtype, c.label_en, r.version AS release_version,
             -- Only the captured releases count as published: one published since capture is outside this build.
             CASE WHEN r.id = ANY(${releaseIds}::uuid[]) THEN 'published' ELSE 'not-captured' END AS status
        FROM football_grid_criteria c JOIN football_grid_content_releases r ON r.id = c.release_id
       WHERE r.id = ANY(${releaseIds}::uuid[])
          OR c.id IN (
            SELECT unnest(b.row_criteria || b.column_criteria) FROM football_grid_boards b
             WHERE b.id::text IN (SELECT g.board_id FROM grid_daily_boards g)
          )
    ),
    latest AS (
      SELECT DISTINCT ON (criterion_key) criterion_key, id AS latest_id FROM pc WHERE status = 'published'
       ORDER BY criterion_key, release_version DESC
    ),
    sizes AS (SELECT criterion_id, count(*) AS n FROM football_grid_criterion_memberships WHERE criterion_id IN (SELECT id FROM pc) GROUP BY criterion_id),
    shared AS (
      SELECT pc.id, count(*) AS inter
        FROM pc JOIN latest l USING (criterion_key)
        JOIN football_grid_criterion_memberships m ON m.criterion_id = pc.id
        JOIN football_grid_criterion_memberships ml ON ml.criterion_id = l.latest_id AND ml.football_player_id = m.football_player_id
       GROUP BY pc.id
    )
    SELECT pc.id, pc.criterion_key, pc.family, pc.subtype, pc.label_en, pc.release_version,
           CASE WHEN l.latest_id IS NULL THEN 0
                WHEN pc.id = l.latest_id THEN 1
                ELSE coalesce(shared.inter, 0)::numeric / greatest(1, least(coalesce(s.n, 0), coalesce(sl.n, 0))) END AS overlap
      FROM pc
      LEFT JOIN latest l USING (criterion_key)
      LEFT JOIN sizes s ON s.criterion_id = pc.id
      LEFT JOIN sizes sl ON sl.criterion_id = l.latest_id
      LEFT JOIN shared ON shared.id = pc.id
  `);
  const overrides: BindingOverride[] = args.bindingOverrides ? readJsonl<BindingOverride>(args.bindingOverrides) : [];
  const rows: CriterionRow[] = criteria.map((row) => ({
    id: row.id, key: row.criterion_key, family: row.family, subtype: row.subtype, labelEn: row.label_en,
    releaseVersion: row.release_version, overlap: Number(row.overlap),
  }));
  const { decisions, definitions } = decideBindings(rows, overrides);
  const definitionIds = await upsertDefinitions(sql, definitions);
  for (let i = 0; i < decisions.length; i += 2000) {
    const chunk = decisions.slice(i, i + 2000).map((decision) => ({
      judge_version_id: versionId,
      criterion_id: decision.criterionId,
      definition_id: decision.definitionKey ? definitionIds.get(decision.definitionKey)! : null,
      status: decision.status,
      reason: decision.reason.slice(0, 300),
    }));
    await sql`INSERT INTO football_grid_criterion_bindings ${sql(chunk)}`;
  }
  const ambiguous = decisions.filter((decision) => decision.status === 'ambiguous');
  const rowById = new Map(rows.map((row) => [row.id, row]));
  report(args.reportDir, 'bindings-ambiguous.tsv', ['criterion_id', 'criterion_key', 'release', 'reason'],
    ambiguous.map((decision) => [decision.criterionId, rowById.get(decision.criterionId)!.key, rowById.get(decision.criterionId)!.releaseVersion, decision.reason]));
  log(`Bindings: ${decisions.length - ambiguous.length} bound, ${ambiguous.length} ambiguous, ${definitions.length} definitions`);

  // 2. Compatibility memberships: the union of reviewed memberships of the bound criteria of published releases.
  const compat = await heavy((tx) => tx`
    INSERT INTO football_grid_criterion_players (judge_version_id, definition_id, football_player_id, proof_ref)
    SELECT DISTINCT ON (b.definition_id, m.football_player_id)
           ${versionId}::uuid, b.definition_id, m.football_player_id, 'm:' || r.version
      FROM football_grid_criterion_bindings b
      JOIN football_grid_criteria c ON c.id = b.criterion_id
      JOIN football_grid_content_releases r ON r.id = c.release_id AND r.id = ANY(${releaseIds}::uuid[])
      JOIN football_grid_criterion_memberships m ON m.criterion_id = c.id
     WHERE b.judge_version_id = ${versionId} AND b.status = 'bound'
     ORDER BY b.definition_id, m.football_player_id, r.version DESC
  `);
  log(`Compatibility memberships: ${compat.count}`);
  const retracted = await heavy((tx) => tx<Array<{ criterion_key: string; football_player_id: string; last_version: number }>>`
    WITH latest AS (
      SELECT DISTINCT ON (c.criterion_key) c.criterion_key, c.id FROM football_grid_criteria c
        JOIN football_grid_content_releases r ON r.id = c.release_id AND r.id = ANY(${releaseIds}::uuid[])
       ORDER BY c.criterion_key, r.version DESC
    )
    SELECT c.criterion_key, m.football_player_id, max(r.version) AS last_version
      FROM football_grid_criteria c
      JOIN football_grid_content_releases r ON r.id = c.release_id AND r.id = ANY(${releaseIds}::uuid[])
      JOIN football_grid_criterion_memberships m ON m.criterion_id = c.id
      JOIN latest l ON l.criterion_key = c.criterion_key
     WHERE NOT EXISTS (SELECT 1 FROM football_grid_criterion_memberships x WHERE x.criterion_id = l.id AND x.football_player_id = m.football_player_id)
     GROUP BY c.criterion_key, m.football_player_id
  `);
  report(args.reportDir, 'retracted-in-latest.tsv', ['criterion_key', 'football_player_id', 'last_release_with_it'],
    retracted.map((row) => [row.criterion_key, row.football_player_id, row.last_version]));
  log(`Kept in the union but absent from the newest release of their key: ${retracted.length} (retract them with op:"retract" facts)`);

  // 3. Curated facts.
  const playerOverrides = new Map<string, PlayerRecord>();
  /** Duplicate records of one footballer (identity.jsonl): the stub folds into the identified record in this version. */
  const twinStubs: string[] = [];
  const twinReals: string[] = [];
  /** Applied after the fold, to canonical ids: a stub folded later can never bring a retracted membership back. */
  const pendingRetracts: Array<{ criterionKey: string; definitionKey: string; playerId: string }> = [];
  if (factBytes) {
    const facts = parseJsonl<FactRecord>(factBytes!.get('facts.jsonl')!);
    const players = parseJsonl<PlayerRecord>(factBytes!.get('players.jsonl')!);
    const identities = parseJsonl<IdentityRecord>(factBytes!.get('identity.jsonl')!);
    for (const player of players) playerOverrides.set(player.player_id, player);
    const known = new Set((await sql<Array<{ id: string }>>`
      SELECT id::text FROM football_players WHERE id = ANY(${[...new Set([...facts.map((f) => f.player_id), ...players.map((p) => p.player_id), ...identities.flatMap((i) => [i.stub_player_id, i.identified_player_id])])]}::uuid[])
    `).map((row) => row.id));
    const definitionKeyByCriterionKey = new Map<string, string>();
    for (const decision of decisions) {
      if (decision.definitionKey) definitionKeyByCriterionKey.set(rowById.get(decision.criterionId)!.key, decision.definitionKey);
    }
    // A stub record of the same footballer holds the same facts until the records are merged.
    // One level only: a stub maps to exactly one canonical record that is not itself a stub (no self-maps, chains,
    // cycles or conflicting targets), checked before anything is written.
    const canonicalOf = new Map<string, string>();
    for (const identity of identities) {
      const { stub_player_id: stub, identified_player_id: real } = identity;
      if (stub === real) throw new Error(`identity.jsonl maps ${stub} to itself`);
      if (canonicalOf.has(stub) && canonicalOf.get(stub) !== real) throw new Error(`identity.jsonl maps ${stub} to two records`);
      canonicalOf.set(stub, real);
    }
    for (const real of canonicalOf.values()) {
      if (canonicalOf.has(real)) throw new Error(`identity.jsonl chains or cycles through ${real}: map every stub to its final record`);
    }
    const twins = new Map<string, string[]>();
    for (const identity of identities) {
      if (known.has(identity.stub_player_id) && known.has(identity.identified_player_id) && !twinStubs.includes(identity.stub_player_id)) {
        twinStubs.push(identity.stub_player_id);
        twinReals.push(identity.identified_player_id);
      }
      twins.set(identity.identified_player_id, [...(twins.get(identity.identified_player_id) ?? []), identity.stub_player_id]);
      twins.set(identity.stub_player_id, [...(twins.get(identity.stub_player_id) ?? []), identity.identified_player_id]);
    }
    const asserts: Array<{ definitionKey: string; playerId: string; proof: string }> = [];
    const retracts: typeof pendingRetracts = [];
    const routing: Array<Array<string | number | null>> = [];
    const squadDefinitions = new Map<string, DefinitionSpec>();
    for (const fact of facts) {
      const routed = routeFact(fact, definitionKeyByCriterionKey, new Set(args.appearanceOrigins ?? []));
      const playerIds = [fact.player_id, ...(twins.get(fact.player_id) ?? [])].filter((id) => known.has(id));
      if (routed.kind === 'refused') {
        routing.push([factId(fact), fact.criterion_key, fact.player_id, `skipped: ${routed.reason}`]);
        continue;
      }
      if (routed.kind === 'unknown-criterion' || playerIds.length === 0) {
        routing.push([factId(fact), fact.criterion_key, fact.player_id, routed.kind === 'unknown-criterion' ? 'skipped: criterion not bound' : 'skipped: unknown player']);
        continue;
      }
      if (fact.op === 'retract') {
        // A retraction removes the footballer from every definition the key can mean, the compatibility one included.
        const keys = [definitionKeyByCriterionKey.get(fact.criterion_key)!, ...(routed.kind === 'squad-rule' ? [routed.definition.definitionKey] : [])];
        if (routed.kind === 'squad-rule') squadDefinitions.set(routed.definition.definitionKey, routed.definition);
        for (const key of keys) for (const playerId of playerIds) retracts.push({ criterionKey: fact.criterion_key, definitionKey: key, playerId });
        continue;
      }
      let definitionKey: string;
      if (routed.kind === 'squad-rule') {
        squadDefinitions.set(routed.definition.definitionKey, routed.definition);
        definitionKey = routed.definition.definitionKey;
        routing.push([factId(fact), fact.criterion_key, fact.player_id, 'squad-rule definition (not on current boards)']);
      } else {
        definitionKey = routed.definitionKey;
      }
      for (const playerId of playerIds) asserts.push({ definitionKey, playerId, proof: `f:${factId(fact)}` });
    }
    for (const [key, id] of await upsertDefinitions(sql, [...squadDefinitions.values()])) definitionIds.set(key, id);
    let added = 0;
    for (let i = 0; i < asserts.length; i += 2000) {
      const chunk = asserts.slice(i, i + 2000).map((row) => ({
        judge_version_id: versionId, definition_id: definitionIds.get(row.definitionKey)!, football_player_id: row.playerId, proof_ref: row.proof,
      }));
      added += (await sql`INSERT INTO football_grid_criterion_players ${sql(chunk)} ON CONFLICT DO NOTHING`).count;
    }
    append(pendingRetracts, retracts);
    report(args.reportDir, 'fact-routing.tsv', ['fact_id', 'criterion_key', 'player_id', 'routing'], routing);
    log(`Facts: ${facts.length} read, ${added} memberships added, ${retracts.length} retractions pending (applied after the identity fold), ${routing.length} not on current definitions`);
  }

  if (twinStubs.length > 0) {
    // One footballer, one record: the stub's memberships go to the identified record and the stub leaves the version,
    // so the same person can never fill two cells (as two ids) and is "already used" under either spelling.
    const folded = await heavy((tx) => tx`
      INSERT INTO football_grid_criterion_players (judge_version_id, definition_id, football_player_id, proof_ref)
      SELECT cp.judge_version_id, cp.definition_id, t.real, 'twin:' || left(t.stub::text, 8)
        FROM football_grid_criterion_players cp
        JOIN unnest(${twinStubs}::uuid[], ${twinReals}::uuid[]) AS t(stub, real) ON t.stub = cp.football_player_id
       WHERE cp.judge_version_id = ${versionId}
      ON CONFLICT DO NOTHING
    `);
    const dropped = await heavy((tx) => tx`
      DELETE FROM football_grid_criterion_players WHERE judge_version_id = ${versionId} AND football_player_id = ANY(${twinStubs}::uuid[])
    `);
    // A footballer is never his own teammate: the canonical record leaves the teammate sets anchored on him or his stub.
    const selfAnchored = await heavy((tx) => tx`
      DELETE FROM football_grid_criterion_players cp
       USING football_grid_criterion_definitions d, unnest(${twinStubs}::uuid[], ${twinReals}::uuid[]) AS t(stub, real)
       WHERE cp.judge_version_id = ${versionId} AND d.id = cp.definition_id AND d.family = 'teammate'
         AND cp.football_player_id = t.real AND d.entity_ref IN ('teammate:' || t.stub, 'teammate:' || t.real)
    `);
    // The version's identity map: ids recorded before the fold (legacy claims, picks) read as the canonical record.
    await heavy((tx) => tx`
      INSERT INTO football_grid_judge_player_identities (judge_version_id, stub_player_id, canonical_player_id)
      SELECT ${versionId}::uuid, t.stub, t.real FROM unnest(${twinStubs}::uuid[], ${twinReals}::uuid[]) AS t(stub, real)
    `);
    // (retractions follow below, on canonical ids)
    log(`Identity twins: ${twinStubs.length} stubs folded into their identified records (${folded.count} memberships moved, ${dropped.count} stub rows removed, ${selfAnchored.count} self-teammate rows removed)`);
  }

  const removed: Array<{ key: string; playerId: string }> = [];
  if (pendingRetracts.length > 0) {
    const canonical = new Map(twinStubs.map((stub, i) => [stub, twinReals[i]]));
    for (const row of pendingRetracts) {
      const playerId = canonical.get(row.playerId) ?? row.playerId;
      const { count } = await sql`
        DELETE FROM football_grid_criterion_players
         WHERE judge_version_id = ${versionId} AND definition_id = ${definitionIds.get(row.definitionKey)!} AND football_player_id = ${playerId}
      `;
      if (count > 0) removed.push({ key: row.criterionKey, playerId });
    }
    log(`Retractions: ${removed.length} memberships removed (canonical ids)`);
  }

  const takenBack = await keepTakenBack(sql, versionId, new Map(twinStubs.map((stub, i) => [stub, twinReals[i]])), removed);
  if (takenBack.length > 0) {
    report(args.reportDir, 'taken-back-would-return.tsv', ['criterion_key', 'football_player_id'], takenBack.map((entry) => entry.split('|')));
    throw new Error(`${takenBack.length} answers taken back from the answers in use would return (first: ${takenBack[0]}); add op:"retract" facts for them`);
  }

  log('Players');
  // 4. Players: everyone the version can credit. Rank frozen now; names as the releases (or the fact file) give them.
  await heavy((tx) => tx`
    INSERT INTO football_grid_judge_players (judge_version_id, football_player_id, rank_score, name_en, name_ka, name_ru, name_el)
    SELECT ${versionId}::uuid, p.football_player_id, coalesce(fp.fame_score, 0),
           coalesce(nullif(fp.name, ''), p.football_player_id::text),
           (SELECT a.alias FROM football_grid_player_aliases a JOIN football_grid_content_releases r ON r.id = a.release_id AND r.id = ANY(${releaseIds}::uuid[])
             WHERE a.football_player_id = p.football_player_id AND a.locale = 'ka' AND a.acceptance_policy = 'exact'
             ORDER BY (a.alias_type = 'georgian') DESC, r.version DESC, a.reviewed_at DESC, a.alias LIMIT 1),
           (SELECT a.alias FROM football_grid_player_aliases a JOIN football_grid_content_releases r ON r.id = a.release_id AND r.id = ANY(${releaseIds}::uuid[])
             WHERE a.football_player_id = p.football_player_id AND a.locale = 'ru' AND a.alias_type = 'transliteration' AND a.acceptance_policy = 'exact'
             ORDER BY r.version DESC, a.reviewed_at DESC, a.alias LIMIT 1),
           (SELECT a.alias FROM football_grid_player_aliases a JOIN football_grid_content_releases r ON r.id = a.release_id AND r.id = ANY(${releaseIds}::uuid[])
             WHERE a.football_player_id = p.football_player_id AND a.locale = 'el' AND a.alias_type = 'transliteration' AND a.acceptance_policy = 'exact'
             ORDER BY r.version DESC, a.reviewed_at DESC, a.alias LIMIT 1)
      FROM (SELECT DISTINCT football_player_id FROM football_grid_criterion_players WHERE judge_version_id = ${versionId}) p
      JOIN football_players fp ON fp.id = p.football_player_id
  `);
  const twinCanonical = new Map(twinStubs.map((stub, i) => [stub, twinReals[i]]));
  for (const player of playerOverrides.values()) {
    if (twinCanonical.has(player.player_id)) continue;   // a folded stub's display name never replaces its record's
    await sql`
      UPDATE football_grid_judge_players
         SET name_en = coalesce(nullif(${player.name_en ?? null}::text, ''), name_en), name_ka = coalesce(nullif(${player.name_ka ?? null}::text, ''), name_ka),
             name_ru = coalesce(nullif(${player.name_ru ?? null}::text, ''), name_ru), name_el = coalesce(nullif(${player.name_el ?? null}::text, ''), name_el)
       WHERE judge_version_id = ${versionId} AND football_player_id = ${player.player_id}
    `;
  }

  log('Aliases');
  // 5. Aliases: every published release's, one per (player, spelling, locale, policy), newest release first.
  const releaseAliases = await heavy((tx) => tx`
    INSERT INTO football_grid_judge_aliases (judge_version_id, football_player_id, alias, normalized_alias, locale, alias_type, acceptance_policy, source_ref)
    SELECT DISTINCT ON (a.football_player_id, a.normalized_alias, a.locale, a.acceptance_policy)
           ${versionId}::uuid, a.football_player_id, a.alias, a.normalized_alias, a.locale, a.alias_type, a.acceptance_policy, 'r:' || r.version
      FROM football_grid_player_aliases a
      JOIN football_grid_content_releases r ON r.id = a.release_id AND r.id = ANY(${releaseIds}::uuid[])
      JOIN football_grid_judge_players jp ON jp.judge_version_id = ${versionId} AND jp.football_player_id = a.football_player_id
     ORDER BY a.football_player_id, a.normalized_alias, a.locale, a.acceptance_policy, r.version DESC
  `);
  if (twinStubs.length > 0) {
    // The stub's spellings (e.g. its own Georgian form) now name the identified record.
    await heavy((tx) => tx`
      INSERT INTO football_grid_judge_aliases (judge_version_id, football_player_id, alias, normalized_alias, locale, alias_type, acceptance_policy, source_ref)
      SELECT DISTINCT ON (t.real, a.normalized_alias, a.locale, a.acceptance_policy)
             ${versionId}::uuid, t.real, a.alias, a.normalized_alias, a.locale, a.alias_type, a.acceptance_policy, 'twin:r:' || r.version
        FROM football_grid_player_aliases a
        JOIN football_grid_content_releases r ON r.id = a.release_id AND r.id = ANY(${releaseIds}::uuid[])
        JOIN unnest(${twinStubs}::uuid[], ${twinReals}::uuid[]) AS t(stub, real) ON t.stub = a.football_player_id
        JOIN football_grid_judge_players jp ON jp.judge_version_id = ${versionId} AND jp.football_player_id = t.real
       ORDER BY t.real, a.normalized_alias, a.locale, a.acceptance_policy, r.version DESC
      ON CONFLICT DO NOTHING
    `);
  }
  let factAliases = 0;
  let excluded = 0;
  const excludedButNameForm: Array<Array<string>> = [];
  for (const player of playerOverrides.values()) {
    // A folded stub's curated spellings and exclusions belong to its canonical record.
    const targetId = twinCanonical.get(player.player_id) ?? player.player_id;
    const rowsToAdd = (player.aliases ?? []).filter((alias) => ALIAS_LOCALES.has(alias.locale)).map((alias) => ({
      judge_version_id: versionId,
      football_player_id: targetId,
      alias: alias.alias.slice(0, 160),
      normalized_alias: normalizeFootballGridAnswer(alias.alias).slice(0, 160),
      locale: alias.locale,
      alias_type: (alias.type ?? 'full_name').slice(0, 40),
      acceptance_policy: alias.policy === 'safe_typo' || alias.policy === 'unique_only' ? alias.policy : 'exact',
      source_ref: 'facts:players',
    })).filter((row) => row.normalized_alias);
    if (rowsToAdd.length > 0) {
      factAliases += (await sql`INSERT INTO football_grid_judge_aliases ${sql(rowsToAdd)} ON CONFLICT DO NOTHING`.catch((error: Error) => {
        if (/foreign key/i.test(error.message)) return { count: 0 };
        throw error;
      })).count;
    }
  }
  // Exclusions only once every curated alias is in: a stub and its record may both be listed, in any order, and an
  // excluded spelling must not come back from the other one.
  for (const player of playerOverrides.values()) {
    const targetId = twinCanonical.get(player.player_id) ?? player.player_id;
    for (const entry of player.excluded_aliases ?? []) {
      const text = typeof entry === 'string' ? entry : entry.alias;
      // Name forms (every word suffix of a footballer's names) are read by the resolver itself: an excluded spelling
      // that is one of them is still accepted. Reported, so the fact file fixes the name instead.
      const forms = [player.name_en ?? '', player.name_ka ?? ''].flatMap((name) => nameSuffixForms(name));
      if (forms.includes(normalizeFootballGridAnswer(text))) excludedButNameForm.push([player.player_id, normalizeFootballGridAnswer(text)]);
      excluded += (await sql`
        DELETE FROM football_grid_judge_aliases
         WHERE judge_version_id = ${versionId} AND football_player_id = ${targetId}
           AND normalized_alias = ${normalizeFootballGridAnswer(text)}
      `).count;
    }
  }
  let wordgameKa = 0;
  if (args.wordgameKa) {
    // Georgian spellings for footballers no release gives one: eligibility never waits for a Georgian name.
    const missing = await heavy((tx) => tx<Array<{ football_player_id: string; aliases: string[] }>>`
      SELECT jp.football_player_id, w.aliases
        FROM football_grid_judge_players jp
        JOIN wordgame_players w ON w.pid = jp.football_player_id::text
         AND w.release_id = (SELECT id FROM wordgame_releases ORDER BY created_at DESC LIMIT 1)
       WHERE jp.judge_version_id = ${versionId}
         AND NOT EXISTS (SELECT 1 FROM football_grid_judge_aliases a WHERE a.judge_version_id = ${versionId}
                          AND a.football_player_id = jp.football_player_id AND a.locale = 'ka')
    `);
    // A spelling the fact file excluded for a footballer is never restored from the word games.
    // Keyed by the canonical record: an exclusion written on a folded stub holds for the record it folded into.
    const excludedFor = new Map<string, Set<string>>();
    for (const player of playerOverrides.values()) {
      const target = twinCanonical.get(player.player_id) ?? player.player_id;
      const set = excludedFor.get(target) ?? new Set<string>();
      for (const entry of player.excluded_aliases ?? []) set.add(normalizeFootballGridAnswer(typeof entry === 'string' ? entry : entry.alias));
      excludedFor.set(target, set);
    }
    const kaRows = missing.flatMap((row) => row.aliases.filter((alias) => GEORGIAN.test(alias)
      && !excludedFor.get(row.football_player_id)?.has(normalizeFootballGridAnswer(alias))).map((alias) => ({
      judge_version_id: versionId, football_player_id: row.football_player_id, alias: alias.slice(0, 160),
      normalized_alias: normalizeFootballGridAnswer(alias).slice(0, 160), locale: 'ka', alias_type: 'georgian',
      acceptance_policy: 'exact', source_ref: 'wordgame',
    }))).filter((row) => row.normalized_alias);
    for (let i = 0; i < kaRows.length; i += 2000) {
      wordgameKa += (await sql`INSERT INTO football_grid_judge_aliases ${sql(kaRows.slice(i, i + 2000))} ON CONFLICT DO NOTHING`).count;
    }
    await heavy((tx) => tx`
      UPDATE football_grid_judge_players jp SET name_ka = sub.alias
        FROM (SELECT DISTINCT ON (football_player_id) football_player_id, alias FROM football_grid_judge_aliases
               WHERE judge_version_id = ${versionId} AND locale = 'ka' AND source_ref = 'wordgame'
               ORDER BY football_player_id, alias) sub
       WHERE jp.judge_version_id = ${versionId} AND jp.football_player_id = sub.football_player_id AND jp.name_ka IS NULL
    `);
  }
  report(args.reportDir, 'excluded-aliases-still-name-forms.tsv', ['player_id', 'normalized'], excludedButNameForm);
  const backNames = await keepTakenBackNames(sql, versionId, twinCanonical);
  if (backNames.length > 0) {
    report(args.reportDir, 'taken-back-names-would-return.tsv', ['name', 'football_player_id'], backNames.map((entry) => entry.split('|')));
    throw new Error(`${backNames.length} names taken back from the answers in use would return (first: ${backNames[0]}); add them as excluded_aliases, and his own name, in players.jsonl`);
  }
  log(`Aliases: ${releaseAliases.count} from releases, ${factAliases} from the fact file, ${wordgameKa} Georgian from the word games, ${excluded} excluded`);

  // 6. The typo-veto universe: every footballer's name, normalised as the resolver reads it.
  let namesakes = 0;
  for (let after: string | null = null; ;) {
    const page: Array<{ id: string; name: string }> = await sql<Array<{ id: string; name: string }>>`
      SELECT id::text, name FROM football_players WHERE name <> '' AND (${after}::uuid IS NULL OR id > ${after}::uuid) ORDER BY id LIMIT 20000
    `;
    // A folded stub's own name names its canonical record (never the stub, which the version no longer judges).
    const chunk = page.map((row) => ({ judge_version_id: versionId, football_player_id: twinCanonical.get(row.id) ?? row.id, normalized_name: normalizeFootballGridAnswer(row.name).slice(0, 200) }))
      .filter((row) => row.normalized_name);
    for (let i = 0; i < chunk.length; i += 5000) {
      namesakes += (await sql`INSERT INTO football_grid_judge_namesakes ${sql(chunk.slice(i, i + 5000))} ON CONFLICT DO NOTHING`).count;
    }
    if (page.length < 20000) break;
    after = page[page.length - 1].id;
  }
  log(`Namesakes: ${namesakes}`);

  // 7. The board hints that order cells, copied into the version (live board rows still accept inserts), then the
  //    certification of every dealable board (published releases, and the boards daily days play) from that copy.
  // In batches of boards, through the board-answer primary key: production's answer table is large, and one
  // statement over all of it would scan it whole.
  const dealable = (await heavy((tx) => tx<Array<{ id: string }>>`
    SELECT b.id FROM football_grid_boards b
     WHERE b.release_id = ANY(${releaseIds}::uuid[]) OR b.id::text IN (SELECT g.board_id FROM grid_daily_boards g)
     ORDER BY b.id
  `)).map((row) => row.id);
  let hintCount = 0;
  for (let i = 0; i < dealable.length; i += 500) {
    hintCount += (await heavy((tx) => tx`
      INSERT INTO football_grid_judge_board_hints (judge_version_id, board_id, cell_index, football_player_id, is_sample, recognizable_rank)
      SELECT ${versionId}::uuid, a.board_id, a.cell_index, coalesce(t.real, a.football_player_id),
             bool_or(a.is_sample), min(a.recognizable_rank)
        FROM football_grid_board_answers a
        -- A hint on a folded stub is a hint on its identified record; both twins' hints merge (sample, best rank).
        LEFT JOIN unnest(${twinStubs}::uuid[], ${twinReals}::uuid[]) AS t(stub, real) ON t.stub = a.football_player_id
       WHERE a.board_id = ANY(${dealable.slice(i, i + 500)}::uuid[]) AND (a.is_sample OR a.recognizable_rank IS NOT NULL)
       GROUP BY a.board_id, a.cell_index, coalesce(t.real, a.football_player_id)
    `)).count;
  }
  log(`Board hints copied: ${hintCount} (${dealable.length} boards)`);
  log(`Known footballers with their fame: ${await rankByFame(sql, versionId)}`);
  if (pendingRetracts.length > 0) {
    const retracts = pendingRetracts.map((row) => ({ definition_id: definitionIds.get(row.definitionKey)!, player_id: twinCanonical.get(row.playerId) ?? row.playerId }));
    log(`Well-known answers replaced: ${await replaceHints(sql, versionId, retracts)}`);
  }
  const certification = await certifyBoards(sql, versionId, releaseIds, args.reportDir, log);

  await seal(sql, versionId, certification);
  log(`Sealed ${args.label}: ready. Activate with --activate ${args.label}`);
  return versionId;
}

/** How long the copy of a version rests after each part, so that the live game gets the disk. The tests, with no game beside them, set both to 0. */
export const COPY_REST_MS = { least: 1_000, most: 30_000 };

/** Every table a version's answers are written in. */
export const VERSION_TABLES = [
  'football_grid_criterion_bindings', 'football_grid_criterion_players', 'football_grid_judge_players', 'football_grid_judge_aliases',
  'football_grid_judge_namesakes', 'football_grid_judge_player_identities', 'football_grid_judge_board_hints', 'football_grid_board_certifications',
];

/**
 * The database plans its reads by row counts it only refreshes now and then: a version it has not counted yet looks
 * empty, and the board reads then run into the statement timeout. Counted before the seal: a version that could not be
 * counted never becomes ready, and switching back to an older one waits for nothing.
 */
async function refreshStatistics(sql: postgres.Sql): Promise<void> {
  for (const table of VERSION_TABLES) {
    await sql.begin(async (transaction) => {
      const tx = transaction as unknown as postgres.Sql;
      await tx`SET LOCAL statement_timeout = '120s'`;
      await tx`SET LOCAL lock_timeout = '30s'`;
      await tx`ANALYZE ${tx(table)}`;
    }).catch((error: Error) => { throw new Error(`Row counts of ${table} not refreshed: ${error.message}`); });
  }
}

/**
 * The rank of a version's known footballers: how famous they are (0 to 100), as the word games' newest list has them
 * under either id. It says who comes first where several are right. A little-known one (below 0) stays below 0, a known
 * one the list does not have gets 0. Returns how many got a fame; without such a list the ranks stay as they are.
 */
export async function rankByFame(sql: postgres.Sql, versionId: string): Promise<number> {
  return sql.begin(async (transaction) => {
    const tx = transaction as unknown as postgres.Sql;
    await tx`SET LOCAL statement_timeout = '120s'`;
    const ranked = await tx<Array<{ fame: number }>>`
      WITH newest AS (SELECT id FROM wordgame_releases ORDER BY created_at DESC, id DESC LIMIT 1),
      fames AS MATERIALIZED (SELECT pid, least(greatest(fame, 0), 100) AS fame FROM wordgame_players WHERE release_id = (SELECT id FROM newest))
      UPDATE football_grid_judge_players p SET rank_score = f.fame
        FROM (SELECT jp.football_player_id AS id, coalesce(greatest(own.fame, wiki.fame), 0) AS fame
                FROM football_grid_judge_players jp
                JOIN football_players fp ON fp.id = jp.football_player_id
                LEFT JOIN fames own ON own.pid = fp.id::text
                LEFT JOIN fames wiki ON wiki.pid = 'wd:' || fp.wikidata_id
               WHERE jp.judge_version_id = ${versionId} AND jp.rank_score >= 0) f
       WHERE EXISTS (SELECT 1 FROM newest) AND p.judge_version_id = ${versionId} AND p.football_player_id = f.id
      RETURNING f.fame::int AS fame`;
    return ranked.filter((row) => row.fame > 0).length;
  }) as Promise<number>;
}

/** 8. Seal: checksums what the build wrote and marks the version ready (immutable from here on). */
async function seal(sql: postgres.Sql, versionId: string, certification: Record<string, number>): Promise<void> {
  await refreshStatistics(sql);
  // Wait for every writer (share locks on the version row), then checksum what is there and mark it ready.
  await sql.begin(async (transaction) => {
    const tx = transaction as unknown as postgres.Sql;
    await tx`SET LOCAL statement_timeout = '600s'`;
    await tx`SELECT 1 FROM football_grid_judge_versions WHERE id = ${versionId} FOR UPDATE`;
    const [sums] = await tx<Array<Record<string, string>>>`
      SELECT
        (SELECT md5(coalesce(string_agg(criterion_id || ':' || coalesce(definition_id::text, '-') || ':' || status, ',' ORDER BY criterion_id), '')) FROM football_grid_criterion_bindings WHERE judge_version_id = ${versionId}) AS bindings,
        (SELECT md5(coalesce(string_agg(definition_id || ':' || football_player_id, ',' ORDER BY definition_id, football_player_id), '')) FROM football_grid_criterion_players WHERE judge_version_id = ${versionId}) AS memberships,
        (SELECT md5(coalesce(string_agg(football_player_id || ':' || rank_score || ':' || name_en || ':' || coalesce(name_ka, '') || ':' || coalesce(name_ru, '') || ':' || coalesce(name_el, ''), ',' ORDER BY football_player_id), '')) FROM football_grid_judge_players WHERE judge_version_id = ${versionId}) AS players,
        (SELECT md5(coalesce(string_agg(football_player_id || ':' || normalized_alias || ':' || locale || ':' || acceptance_policy, ',' ORDER BY football_player_id, normalized_alias, locale, acceptance_policy), '')) FROM football_grid_judge_aliases WHERE judge_version_id = ${versionId}) AS aliases,
        (SELECT md5(coalesce(string_agg(football_player_id || ':' || normalized_name, ',' ORDER BY football_player_id, normalized_name), '')) FROM football_grid_judge_namesakes WHERE judge_version_id = ${versionId}) AS namesakes,
        (SELECT md5(coalesce(string_agg(board_id || ':' || status || ':' || metrics::text, ',' ORDER BY board_id), '')) FROM football_grid_board_certifications WHERE judge_version_id = ${versionId}) AS certifications,
        (SELECT md5(coalesce(string_agg(board_id || ':' || cell_index || ':' || football_player_id || ':' || is_sample || ':' || coalesce(recognizable_rank::text, '-'), ',' ORDER BY board_id, cell_index, football_player_id), '')) FROM football_grid_judge_board_hints WHERE judge_version_id = ${versionId}) AS board_hints
    `;
    const [counts] = await tx<Array<Record<string, number>>>`
      SELECT
        (SELECT count(*)::int FROM football_grid_criterion_bindings WHERE judge_version_id = ${versionId} AND status = 'bound') AS bound,
        (SELECT count(*)::int FROM football_grid_criterion_bindings WHERE judge_version_id = ${versionId} AND status = 'ambiguous') AS ambiguous,
        (SELECT count(*)::int FROM football_grid_criterion_players WHERE judge_version_id = ${versionId}) AS memberships,
        (SELECT count(*)::int FROM football_grid_judge_players WHERE judge_version_id = ${versionId}) AS players,
        (SELECT count(*)::int FROM football_grid_judge_aliases WHERE judge_version_id = ${versionId}) AS aliases,
        (SELECT count(*)::int FROM football_grid_judge_namesakes WHERE judge_version_id = ${versionId}) AS namesakes
    `;
    await tx`
      UPDATE football_grid_judge_versions
         SET status = 'ready', ready_at = now(), checksums = ${tx.json(sums)}, counts = ${tx.json({ ...counts, ...certification })}
       WHERE id = ${versionId}
    `;
  });
}

/** Reads and checks identity.jsonl against the answers in use as a build would, and builds nothing: how many would go in. */
export async function checkLinks(sql: postgres.Sql, args: Pick<Args, 'extend' | 'facts' | 'approvedLinks'>): Promise<number> {
  const [base] = await sql<Array<{ id: string }>>`SELECT id FROM football_grid_judge_versions WHERE label = ${args.extend!}`;
  const path = join(args.facts!, 'identity.jsonl');
  const { known, identities } = await listedIn(sql, base.id);
  return (await newFolds(sql, existsSync(path) ? readJsonl<IdentityRecord>(path) : [], approvedLinks(args.approvedLinks), known, identities, args.extend!)).size;
}

/** The footballers of a version, and its second records with the one that stays. */
async function listedIn(sql: postgres.Sql, versionId: string): Promise<{ known: Set<string>; identities: Map<string, string> }> {
  const known = new Set((await sql<Array<{ id: string }>>`
    SELECT football_player_id::text AS id FROM football_grid_judge_players WHERE judge_version_id = ${versionId}
  `).map((row) => row.id));
  const identities = new Map((await sql<Array<{ stub_player_id: string; canonical_player_id: string }>>`
    SELECT stub_player_id, canonical_player_id FROM football_grid_judge_player_identities WHERE judge_version_id = ${versionId}
  `).map((row) => [row.stub_player_id, row.canonical_player_id]));
  return { known, identities };
}

/**
 * A new version copied row for row from a sealed one, plus the assertions of facts.jsonl and, when the files are there,
 * the footballers of players.jsonl, the names of aliases.jsonl and the missing languages of names.jsonl, minus the facts
 * marked op:"retract" and the spellings of wrong-names.jsonl. The second records of identity.jsonl fold into the record
 * that stays (newFolds). A fact or name on a footballer or criterion neither the base
 * nor players.jsonl holds, or a retraction of something the base does not hold, is refused before anything is written.
 */
/** The new version's id; null when the files add nothing the base lacks (then nothing is built). */
export async function extend(sql: postgres.Sql, args: Args): Promise<string | null> {
  const bytes = readFileSync(join(args.facts!, 'facts.jsonl'));
  let facts = parseJsonl<FactRecord>(bytes);
  const aliasPath = join(args.facts!, 'aliases.jsonl');
  const aliasBytes = existsSync(aliasPath) ? readFileSync(aliasPath) : null;
  let aliases = aliasBytes ? parseJsonl<AliasRecord>(aliasBytes) : [];
  const namePath = join(args.facts!, 'names.jsonl');
  const nameBytes = existsSync(namePath) ? readFileSync(namePath) : null;
  const names = nameBytes ? parseJsonl<NameRecord>(nameBytes) : [];
  const wrongPath = join(args.facts!, 'wrong-names.jsonl');
  const wrongBytes = existsSync(wrongPath) ? readFileSync(wrongPath) : null;
  const wrongNames = wrongBytes ? parseJsonl<WrongNameRecord>(wrongBytes) : [];
  const playerPath = join(args.facts!, 'players.jsonl');
  const playerBytes = existsSync(playerPath) ? readFileSync(playerPath) : null;
  const newPlayers = playerBytes ? parseJsonl<NewPlayerRecord>(playerBytes) : [];
  const identityPath = join(args.facts!, 'identity.jsonl');
  const identityBytes = existsSync(identityPath) ? readFileSync(identityPath) : null;
  const [base] = await sql<Array<{ id: string; status: string; source: { releases?: Array<{ version: number; manifest: string }>; takenBack?: string[]; takenBackNames?: string[] } }>>`
    SELECT id, status, source FROM football_grid_judge_versions WHERE label = ${args.extend!}
  `;
  if (!base) throw new Error(`No judge version ${args.extend}`);
  if (base.status !== 'ready' && base.status !== 'active') throw new Error(`Judge version ${args.extend} is ${base.status}; only a sealed version can be extended`);
  const held = await sql<Array<{ id: string; version: number; status: string }>>`
    SELECT id, version, status FROM football_grid_content_releases WHERE version = ANY(${(base.source.releases ?? []).map((release) => release.version)}::bigint[])`;
  const releaseIds = held.filter((row) => row.status === 'published').map((row) => row.id);
  // A release that was taken back is not carried on, except the boards that were a day: their answers stay to be read.
  const gone = await leftBehind(sql, held.filter((row) => row.status !== 'published').map((row) => row.id));
  const kept = (base.source.releases ?? []).filter((release) => held.some((row) => row.version === release.version && row.status === 'published'));
  if (releaseIds.length === 0) throw new Error(`Judge version ${args.extend} names no releases`);
  const newBoards = await boardsOver(sql, base.source.releases ?? []);
  releaseIds.push(...newBoards.map((release) => release.id));
  const newClues: KnownClue[] = [];
  for (const release of newBoards) newClues.push(...await knownClues(sql, base.id, release));

  const definitionOf = new Map<string, string>();
  const familyOf = new Map<string, string>();
  for (const row of await sql<Array<{ criterion_key: string; definition_id: string; family: string }>>`
    SELECT DISTINCT c.criterion_key, b.definition_id, d.family FROM football_grid_criterion_bindings b
      JOIN football_grid_criteria c ON c.id = b.criterion_id
      JOIN football_grid_criterion_definitions d ON d.id = b.definition_id
     WHERE b.judge_version_id = ${base.id} AND b.status = 'bound' AND c.criterion_key = ANY(${[...new Set(facts.map((fact) => fact.criterion_key))]})
  `) {
    if (definitionOf.has(row.criterion_key)) throw new Error(`${row.criterion_key} means more than one thing in ${args.extend}`);
    definitionOf.set(row.criterion_key, row.definition_id);
    familyOf.set(row.criterion_key, row.family);
  }
  const { known, identities } = await listedIn(sql, base.id);
  const folds = await newFolds(sql, identityBytes ? parseJsonl<IdentityRecord>(identityBytes) : [], approvedLinks(args.approvedLinks), known, identities, args.extend!);
  for (const [stub, real] of folds) {
    known.delete(stub);
    identities.set(stub, real);
    for (const [older, target] of identities) if (target === stub) identities.set(older, real);
  }
  const canonical = (id: string): string => identities.get(id) ?? id;
  for (const player of newPlayers) {
    const missing = playerNameGaps({ ka: player.name_ka, ru: player.name_ru, el: player.name_el, ar: player.name_ar });
    if (!player.name_en?.trim() || missing.length > 0) throw new Error(`${player.player_id}: a new footballer needs his name in every language (missing: ${missing.join(', ') || 'en'})`);
  }
  // The same person may already have a record under another id: his Transfermarkt or Wikidata number decides.
  const records = newPlayers.length === 0 ? [] : await sql<Array<{ id: string; tm: string | null; wd: string | null }>>`
    SELECT id::text, transfermarkt_id AS tm, wikidata_id AS wd FROM football_players
     WHERE id = ANY(${newPlayers.map((player) => player.player_id)}::uuid[])
        OR transfermarkt_id = ANY(${newPlayers.flatMap((player) => player.transfermarkt_id ?? [])}::text[])
        OR wikidata_id = ANY(${newPlayers.flatMap((player) => player.wikidata_id ?? [])}::text[])`;
  const recordOf = new Map<string, string>();
  const byNumber = new Map<string, string[]>();
  for (const row of records) {
    for (const key of [`id:${row.id}`, row.tm && `tm:${row.tm}`, row.wd && `wd:${row.wd}`]) if (key) byNumber.set(key, [...(byNumber.get(key) ?? []), canonical(row.id)]);
  }
  for (const player of newPlayers) {
    const found = new Set([`id:${player.player_id}`, `tm:${player.transfermarkt_id}`, `wd:${player.wikidata_id}`].flatMap((key) => byNumber.get(key) ?? []));
    if (found.size > 1) throw new Error(`${player.player_id}: his numbers belong to ${found.size} different records`);
    recordOf.set(player.player_id, [...found][0] ?? player.player_id);
  }
  for (const entry of [...newPlayers, ...facts, ...aliases, ...names]) entry.player_id = recordOf.get(entry.player_id) ?? canonical(entry.player_id);
  const joining: NewPlayerRecord[] = [];
  for (const player of newPlayers) if (!known.has(player.player_id)) { known.add(player.player_id); joining.push(player); }
  if (!args.allowRetract && facts.some((fact) => fact.op === 'retract')) throw new Error('facts.jsonl takes facts away: that needs allowRetract, which no automatic update sets');
  if (!args.allowRetract && wrongNames.length > 0) throw new Error('wrong-names.jsonl takes names away: that needs allowRetract, which no automatic update sets');
  for (const wrong of wrongNames) wrong.player_id = canonical(recordOf.get(wrong.player_id) ?? wrong.player_id);
  const { aliasIds: wrongAliasIds, gone: removedNames, lastWords } = await checkWrongNames(sql, base.id, wrongNames);
  // A name taken off a second record stays off the man, unless the record that stays has it.
  const rejected = base.source.takenBackNames ?? [];
  const staying = await spelledAs(sql, base.id, [...new Set(rejected.flatMap((entry) => folds.get(entry.split('|')[1]) ?? []))]);
  const takenBackNames = new Set(rejected.flatMap((entry) => {
    const [key, player] = entry.split('|'); const real = folds.get(player); const his = real && staying.get(real);
    if (!real) return [entry];
    return his && (his.aliases.some((alias) => alias.keys.includes(key)) || [his.en, his.ka, his.ru, his.el, his.ar].some((name) => name && nameKeys(name).includes(key))) ? [] : [`${key}|${real}`];
  }));
  const nameEntries = (playerId: string, name: string) => nameKeys(name).map((key) => `${key}|${canonical(playerId)}`);
  const aliasEntry = (alias: AliasRecord) => `${nameKey(alias.alias)}|${canonical(alias.player_id)}`;
  if (!args.allowRetract) {
    const kept = aliases.filter((alias) => !takenBackNames.has(aliasEntry(alias)));
    if (kept.length < aliases.length) console.log(`Names taken back before, left out: ${aliases.length - kept.length}`);
    aliases = kept;
    for (const name of names) for (const locale of ['ka', 'ru', 'el'] as const) if (name[locale] && nameEntries(name.player_id, name[locale]).some((entry) => takenBackNames.has(entry))) delete name[locale];
  }
  // Only a name that is empty or not written in its language is replaced; a good one stays.
  const shown = new Map((await sql<Array<{ id: string; ka: string | null; ru: string | null; el: string | null }>>`
    SELECT football_player_id::text AS id, name_ka AS ka, name_ru AS ru, name_el AS el FROM football_grid_judge_players
     WHERE judge_version_id = ${base.id} AND football_player_id = ANY(${names.map((name) => name.player_id)}::uuid[])`).map((row) => [row.id, row]));
  for (const player of joining) shown.set(player.player_id, { id: player.player_id, ka: player.name_ka, ru: player.name_ru, el: player.name_el });
  const corrected = new Map(wrongNames.map((wrong) => [wrong.player_id, wrong]));
  for (const name of names) {
    if (!shown.has(name.player_id)) throw new Error(`${name.player_id} is not a footballer of ${args.extend}`);
    for (const locale of ['ka', 'ru', 'el'] as const) if (name[locale] !== undefined && playerNameGaps({ [locale]: name[locale] }).includes(locale)) throw new Error(`${name.player_id}: the ${locale} name is not written in its language`);
    const gaps = playerNameGaps({ ...shown.get(name.player_id)!, ...corrected.get(name.player_id) });
    for (const locale of ['ka', 'ru', 'el'] as const) if (!gaps.includes(locale)) delete name[locale];
  }
  const given = [...aliases.map(aliasEntry), ...[...names, ...wrongNames].flatMap((name) => (['ka', 'ru', 'el'] as const).flatMap((locale) => (name[locale] ? nameEntries(name.player_id, name[locale]) : [])))];
  for (const entry of given) takenBackNames.delete(entry);
  const both = given.find((entry) => removedNames.has(entry));
  if (both) throw new Error(`${both} is both added and taken off`);
  for (const entry of removedNames) takenBackNames.add(entry);
  for (const entry of lastWords) if (!given.includes(entry)) takenBackNames.add(entry);
  // A wrong fact is taken off the copy of the base; the base and the games pinned to it stay as they were.
  const retracts = await retractions(sql, base.id, facts.filter((fact) => fact.op === 'retract').map((fact) => ({ ...fact, player_id: canonical(fact.player_id) })), folds);
  facts = facts.filter((fact) => fact.op !== 'retract');
  const entry = (row: { criterion_key: string; player_id: string }) => `${row.criterion_key}|${canonical(row.player_id)}`;
  const decades = await oneDecadeEach(sql, base.id, folds, facts, retracts);
  const wrongDecade = facts.filter((fact) => DECADE.test(fact.criterion_key) && !decades(fact.player_id, fact.criterion_key));
  if (wrongDecade.length > 0 && args.allowRetract) throw new Error(`${factId(wrongDecade[0])}: he holds another decade of birth; take that one off in the same file`);
  if (wrongDecade.length > 0) console.log(`Another decade of birth than the one he has, left out: ${wrongDecade.length} facts`);
  facts = facts.filter((fact) => !wrongDecade.includes(fact));
  const seconds = await secondRecords(sql, base.id, folds, canonical, decades, [...new Set([...(base.source.takenBack ?? []), ...retracts.map(entry)])], takenBackNames);
  const takenBack = new Set(seconds.takenBack);
  if (!args.allowRetract) {
    // Only a person puts back what a person took away.
    const kept = facts.filter((fact) => !takenBack.has(entry(fact)) || saidByPerson(fact));
    if (kept.length < facts.length) console.log(`Taken back before, left out: ${facts.length - kept.length} facts`);
    facts = kept;
  }
  const placed = new Set(facts.map((fact) => fact.player_id));
  const unplaced = joining.filter((player) => !placed.has(player.player_id));
  if (unplaced.length > 0) throw new Error(`${unplaced[0].player_id}: a new footballer without a fact`);
  for (const fact of facts) takenBack.delete(entry(fact));
  for (const row of retracts) takenBack.add(entry(row));
  for (const fact of facts) if (retracts.some((row) => row.criterion_key === fact.criterion_key && canonical(row.player_id) === canonical(fact.player_id))) throw new Error(`${factId(fact)} is both added and retracted`);
  for (const fact of facts) {
    if ((fact.family === 'trophy_award' || fact.criterion_key.startsWith('trophy:')) && !trophyFactMeetsAppearanceRule({ ...fact, family: 'trophy_award' }, new Set(args.appearanceOrigins ?? []))) throw new Error(`${factId(fact)}: a trophy fact needs evidence of an appearance in the winning campaign`);
    const teammateOf = fact.criterion_key.startsWith('teammate:') ? fact.criterion_key.slice('teammate:'.length) : null;
    if (teammateOf && canonical(teammateOf) === canonical(fact.player_id)) throw new Error(`${fact.player_id} cannot be his own teammate`);
    const problem = lineProblem(fact) ?? teammateFactProblem(fact, familyOf.get(fact.criterion_key));
    if (problem) throw new Error(`${factId(fact)}: ${problem}`);
    if (!definitionOf.has(fact.criterion_key)) throw new Error(`${fact.criterion_key} is not bound in ${args.extend}`);
    if (!known.has(fact.player_id)) throw new Error(`${fact.player_id} is not a footballer of ${args.extend}`);
  }
  for (const alias of aliases) {
    if (!known.has(alias.player_id)) throw new Error(`${alias.player_id} is not a footballer of ${args.extend}`);
    if (!normalizedAliasOf(alias.alias)) throw new Error(`An empty name for ${alias.player_id}`);
    if (!ALIAS_LOCALES.has(alias.locale)) throw new Error(`${alias.player_id}: ${alias.locale} is not a language of the names`);
  }
  if (newBoards.length === 0 && folds.size === 0 && retracts.length === 0 && wrongNames.length === 0 && !(await addsSomething(sql, base.id, { joining: joining.length, facts: facts.map((fact) => ({ definitionId: definitionOf.get(fact.criterion_key)!, playerId: fact.player_id })), aliases, names }))) {
    console.log(`Nothing new for ${args.extend}: every fact, name and footballer is in it already. No version built.`);
    return null;
  }

  const [version] = await sql<Array<{ id: string }>>`
    INSERT INTO football_grid_judge_versions (label, source)
    VALUES (${args.label!}, ${sql.json({ ...base.source, releases: [...kept, ...newBoards.map(({ version, manifest }) => ({ version, manifest }))], takenBack: [...takenBack].sort(), ...(takenBackNames.size > 0 || base.source.takenBackNames ? { takenBackNames: [...takenBackNames].sort() } : {}), kind: 'extension', extends: args.extend!, extensionFacts: sha256(bytes), ...(aliasBytes ? { extensionAliases: sha256(aliasBytes) } : {}), ...(nameBytes ? { extensionNames: sha256(nameBytes) } : {}), ...(wrongBytes ? { extensionWrongNames: sha256(wrongBytes) } : {}), ...(playerBytes ? { extensionPlayers: sha256(playerBytes) } : {}), ...(folds.size > 0 ? { extensionIdentities: sha256(identityBytes!) } : {}) } as postgres.JSONValue)})
    RETURNING id
  `;
  const log = (message: string) => console.log(message);
  log(`Version ${args.label} (${version.id}) building from ${args.extend}`);
  const tables: Array<{ table: string; columns: string; parts?: string }> = [
    { table: 'football_grid_criterion_bindings', columns: 'criterion_id, definition_id, status, reason' },
    { table: 'football_grid_criterion_players', columns: 'definition_id, football_player_id, proof_ref', parts: 'definition_id' },
    { table: 'football_grid_judge_players', columns: 'football_player_id, rank_score, name_en, name_ka, name_ru, name_el' },
    { table: 'football_grid_judge_player_identities', columns: 'stub_player_id, canonical_player_id' },
    { table: 'football_grid_judge_aliases', columns: 'football_player_id, alias, normalized_alias, locale, alias_type, acceptance_policy, source_ref', parts: 'football_player_id' },
    { table: 'football_grid_judge_namesakes', columns: 'football_player_id, normalized_name', parts: 'football_player_id' },
    { table: 'football_grid_judge_board_hints', columns: 'board_id, cell_index, football_player_id, is_sample, recognizable_rank', parts: 'board_id' },
  ];
  const stubs = [...folds.keys()];
  const withoutStubs = new Set(['football_grid_criterion_players', 'football_grid_judge_players', 'football_grid_judge_aliases', 'football_grid_judge_namesakes']);
  for (const { table, columns, parts } of tables) {
    // Left out of the copy, not deleted from it: a deletion checks every claim ever made for each name.
    const out: Record<string, [string, string[]]> = {
      football_grid_judge_aliases: ['id', wrongAliasIds], football_grid_criterion_bindings: ['criterion_id', gone.criteria], football_grid_judge_board_hints: ['board_id', gone.boards],
    };
    const [column, unwanted] = out[table] ?? ['id', []];
    const [leftOut, ids] = unwanted.length > 0 ? [` AND base.${column} <> ALL($2::uuid[])`, [unwanted]] : ['', []];
    const keep = (from: number) => leftOut.replace('$2', `$${from}`) + (withoutStubs.has(table) && stubs.length > 0 ? ` AND base.football_player_id <> ALL($${from + ids.length}::uuid[])` : '');
    const values = [...ids, ...(withoutStubs.has(table) && stubs.length > 0 ? [stubs] : [])];
    let copied = 0;
    // In parts, each its own transaction: a list of every footballer is too long for one statement on a small database.
    for (const [from, to] of parts ? COPY_PARTS : [[null, null] as const]) {
      const range = [...(from ? [`base.${parts} >= '${from}'::uuid`] : []), ...(to ? [`base.${parts} < '${to}'::uuid`] : [])].map((part) => ` AND ${part}`).join('');
      const began = Date.now();
      copied += await sql.begin(async (transaction) => {
        const tx = transaction as unknown as postgres.Sql;
        await tx`SET LOCAL statement_timeout = '900s'`;
        return (await tx.unsafe(`INSERT INTO ${table} (judge_version_id, ${columns}) SELECT $1::uuid, ${columns} FROM ${table} base WHERE judge_version_id = $2::uuid${range}${keep(3)}`, [version.id, base.id, ...values])).count;
      });
      // The live game reads from the same disk: a third of the time for the copy, the rest for the players.
      if (parts) await new Promise((done) => { setTimeout(done, Math.min(COPY_REST_MS.most, Math.max(COPY_REST_MS.least, 2 * (Date.now() - began)))); });
    }
    const [there] = await sql.unsafe<Array<{ n: number }>>(`SELECT count(*)::int AS n FROM ${table} base WHERE judge_version_id = $1::uuid${keep(2)}`, [base.id, ...values]);
    if (copied !== there!.n) throw new Error(`${table}: ${copied} rows copied, ${there!.n} expected`);
    log(`${table}: ${copied} copied`);
  }
  for (let i = 0; i < newClues.length; i += 2000) await sql`INSERT INTO football_grid_criterion_bindings ${sql(newClues.slice(i, i + 2000).map((clue) => ({ ...clue, judge_version_id: version.id, status: 'bound', reason: 'the same clue of an earlier release' })))}`;
  for (let i = 0; i < joining.length; i += 500) {
    const chunk = joining.slice(i, i + 500);
    await sql.begin(async (transaction) => {
      const tx = transaction as unknown as postgres.Sql;
      await tx`INSERT INTO football_players ${tx(chunk.map((player) => ({
        id: player.player_id, name: player.name_en, transfermarkt_id: player.transfermarkt_id || null, wikidata_id: player.wikidata_id || null,
        date_of_birth: player.date_of_birth || null, source_payload: tx.json({ source: 'football-grid-judge' }),
      })) as never)} ON CONFLICT (id) DO NOTHING`;
      await tx`INSERT INTO football_grid_ar_names ${tx(chunk.map((player) => ({ football_player_id: player.player_id, name_ar: player.name_ar })))} ON CONFLICT DO NOTHING`;
      await tx`INSERT INTO football_grid_judge_players ${tx(chunk.map((player) => ({
        judge_version_id: version.id, football_player_id: player.player_id, rank_score: player.little_known ? -1 : 0, name_en: player.name_en, name_ka: player.name_ka, name_ru: player.name_ru, name_el: player.name_el,
      })))}`;
      await tx`INSERT INTO football_grid_judge_namesakes ${tx(chunk.map((player) => ({
        judge_version_id: version.id, football_player_id: player.player_id, normalized_name: normalizeFootballGridAnswer(player.name_en).slice(0, 200),
      })))} ON CONFLICT DO NOTHING`;
    });
  }
  if (newPlayers.length > 0) log(`Footballers: ${newPlayers.length} read, ${joining.length} added`);
  append(aliases, joining.flatMap((player) => ([['en', player.name_en], ['ka', player.name_ka], ['ru', player.name_ru], ['el', player.name_el], ['ar', player.name_ar]] as const)
    .map(([locale, alias]) => ({ player_id: player.player_id, alias, locale, type: locale === 'en' ? 'full_name' : locale === 'ka' ? 'georgian' : 'transliteration', origin: 'player' }))));
  let added = 0;
  for (let i = 0; i < facts.length; i += 2000) {
    const chunk = facts.slice(i, i + 2000).map((fact) => ({
      judge_version_id: version.id, definition_id: definitionOf.get(fact.criterion_key)!, football_player_id: fact.player_id, proof_ref: `f:${factId(fact)}`,
    }));
    added += (await sql`INSERT INTO football_grid_criterion_players ${sql(chunk)} ON CONFLICT DO NOTHING`).count;
  }
  log(`Facts: ${facts.length} read, ${added} memberships added`);
  log(`Known footballers with their fame: ${await rankByFame(sql, version.id)}`);
  if (folds.size > 0) await foldInto(sql, version.id, base.id, folds, seconds, log);
  // Only now: a well-known answer may be a footballer who joined tonight, or whose second record was folded tonight.
  for (const release of newBoards) log(`Boards of release ${release.version}: ${await hintsOfRelease(sql, version.id, release.id)} well-known answers taken in`);
  // What a second record held alone was never copied (foldInto).
  const own = retracts.filter((row) => !folds.has(row.player_id));
  if (retracts.length > 0) {
    const { count } = await sql`
      DELETE FROM football_grid_criterion_players cp
       USING unnest(${own.map((row) => row.definition_id)}::uuid[], ${own.map((row) => row.player_id)}::uuid[]) AS r(definition_id, player_id)
       WHERE cp.judge_version_id = ${version.id} AND cp.definition_id = r.definition_id AND cp.football_player_id = r.player_id`;
    if (count !== own.length) throw new Error(`${own.length} memberships to retract, ${count} removed`);
    log(`Wrong facts: ${retracts.length} memberships retracted`);
    log(`Well-known answers replaced: ${await replaceHints(sql, version.id, own)}`);
  }
  if (wrongNames.length > 0) {
    await sql`
      UPDATE football_grid_judge_players p
         SET name_ka = COALESCE(w.ka, p.name_ka), name_ru = COALESCE(w.ru, p.name_ru), name_el = COALESCE(w.el, p.name_el)
        FROM jsonb_to_recordset(${sql.json(wrongNames as unknown as postgres.JSONValue)}) AS w(player_id uuid, ka text, ru text, el text)
       WHERE p.judge_version_id = ${version.id} AND p.football_player_id = w.player_id`;
    append(aliases, wrongNames.flatMap((wrong) => (['ka', 'ru', 'el'] as const).flatMap((locale) => (wrong[locale]
      ? [{ player_id: wrong.player_id, alias: wrong[locale], locale, type: 'transliteration', origin: 'own-name' }] : []))));
    log(`Wrong names: ${wrongAliasIds.length} spellings taken off ${wrongNames.length} footballers`);
  }
  if (names.length > 0) {
    const { count } = await sql`
      UPDATE football_grid_judge_players p
         SET name_ka = COALESCE(u.ka, p.name_ka), name_ru = COALESCE(u.ru, p.name_ru), name_el = COALESCE(u.el, p.name_el)
        FROM jsonb_to_recordset(${sql.json(names as unknown as postgres.JSONValue)}) AS u(player_id uuid, ka text, ru text, el text)
       WHERE p.judge_version_id = ${version.id} AND p.football_player_id = u.player_id`;
    log(`Footballers named in more languages: ${count}`);
    // A typed name is looked up among the aliases when it fits no square, so it needs to be there too.
    append(aliases, names.flatMap((name) => (['ka', 'ru', 'el'] as const).flatMap((locale) => (name[locale]
      ? [{ player_id: name.player_id, alias: name[locale]!, locale, type: 'transliteration', origin: 'name' }] : []))));
  }
  if (aliases.length > 0) {
    const rows = aliases.map((alias) => ({
      judge_version_id: version.id, football_player_id: alias.player_id, alias: alias.alias, normalized_alias: normalizedAliasOf(alias.alias),
      locale: alias.locale, alias_type: alias.type ?? 'mononym', acceptance_policy: 'exact', source_ref: `x:${alias.origin ?? 'extension'}`,
    }));
    let names = 0;
    for (let i = 0; i < rows.length; i += 2000) names += (await sql`INSERT INTO football_grid_judge_aliases ${sql(rows.slice(i, i + 2000))} ON CONFLICT DO NOTHING`).count;
    log(`Names: ${aliases.length} read, ${names} added`);
  }
  await seal(sql, version.id, await certifyBoards(sql, version.id, releaseIds, args.reportDir, log));
  log(`Sealed ${args.label}: ready. Activate with --activate ${args.label}`);
  return version.id;
}

/**
 * The links of identity.jsonl the base does not have yet: second record -> the record that stays, which is on the list.
 * Only pairs of the approved list go in, and all of it: a pair that is not on it, or one of it that is missing here, stops
 * the build. Refused too: a record linked twice or to one that is folded itself, and two records whose numbers or birthdays
 * say two men, unless the pair was approved despite exactly that. Two Transfermarkt numbers are always two men.
 */
async function newFolds(sql: postgres.Sql, links: IdentityRecord[], approved: ApprovedLink[], known: ReadonlySet<string>, identities: ReadonlyMap<string, string>, base: string): Promise<Map<string, string>> {
  const approvedOf = new Map(approved.map((link) => [link.stub_player_id, link]));
  if (approvedOf.size < approved.length) throw new Error('The approved list names a second record twice');
  const canonical = (id: string) => identities.get(id) ?? id;
  const folds = new Map<string, string>();
  for (const { stub_player_id: stub, identified_player_id: named } of links) {
    const real = canonical(named);
    if (identities.has(stub) && identities.get(stub) === real) continue;
    if (stub === real) throw new Error(`identity.jsonl maps ${stub} to itself`);
    if (identities.has(stub)) throw new Error(`${stub} is folded into another record in ${base}`);
    if (folds.has(stub) && folds.get(stub) !== real) throw new Error(`identity.jsonl maps ${stub} to two records`);
    if (!known.has(real)) throw new Error(`${real} is not a footballer of ${base}: no record can be folded into it`);
    if (approvedOf.get(stub)?.identified_player_id !== named) throw new Error(`${stub} -> ${named} is not on the approved list of second records`);
    if (!approvedOf.get(stub)!.proof?.trim()) throw new Error(`${stub} -> ${named} is approved without a written proof`);
    folds.set(stub, real);
  }
  const lacking = approved.filter((link) => !folds.has(link.stub_player_id) && canonical(link.stub_player_id) !== canonical(link.identified_player_id));
  if (lacking.length > 0) throw new Error(`identity.jsonl is short: ${lacking.length} of ${approved.length} approved second records are not in it (first: ${lacking[0].stub_player_id})`);
  for (const real of folds.values()) if (folds.has(real)) throw new Error(`identity.jsonl chains through ${real}: map every record to the one that stays`);
  if (folds.size === 0) return folds;
  const reals = new Set(folds.values());
  const older = [...identities].map(([stub, was]) => ({ stub, was, real: folds.get(was) ?? was })).filter(({ real }) => reals.has(real));
  const people = new Map((await sql<Array<{ id: string; tm: string | null; wd: string | null; born: string | null }>>`
    SELECT id::text, transfermarkt_id AS tm, wikidata_id AS wd, date_of_birth::text AS born FROM football_players WHERE id = ANY(${[...folds.keys(), ...reals, ...older.map(({ stub }) => stub)]}::uuid[])`).map((row) => [row.id, row]));
  const oneManOrStop = (a: string, b: string, stub: string): void => {
    const [one, other] = [people.get(a), people.get(b)];
    if (!one || !other) throw new Error(`identity.jsonl names a footballer who has no record: ${one ? b : a}`);
    const link = approvedOf.get(stub)!;
    // What a pair was approved despite: the kind for the pair itself, the kind and the id for another record of the man.
    const third = [a, b].find((id) => id !== stub && id !== folds.get(stub));
    const despite = (kind: string) => (link.despite ?? []).includes(third ? `${kind} ${third}` : kind);
    const differ = (x: string | null, y: string | null, number: RegExp) => Boolean(x && y && number.test(x) && number.test(y) && x !== y);
    if (differ(one.tm, other.tm, /^\d+$/)) throw new Error(`${a} and ${b} have different Transfermarkt numbers: two footballers`);
    if (differ(one.wd, other.wd, /^Q\d+$/) && !despite('wikidata')) throw new Error(`${a} and ${b} have different Wikidata numbers: two footballers`);
    // 1 January stands for a birthday of which only the year is known.
    const wholeDay = (day: string) => !day.endsWith('-01-01');
    if (one.born && other.born && one.born !== other.born && (one.born.slice(0, 4) !== other.born.slice(0, 4) || (wholeDay(one.born) && wholeDay(other.born))) && !despite('birthday')) throw new Error(`${a} and ${b} have different birthdays: two footballers`);
  };
  // Two second records that differ are two men although each fits the record that stays.
  const oneMan = new Map<string, string[]>();
  for (const [stub, real] of folds) {
    oneManOrStop(stub, real, stub);
    for (const before of oneMan.get(real) ?? []) oneManOrStop(before, stub, stub);
    for (const old of older) if (old.real === real && people.has(old.stub)) {
      if (old.was !== stub) oneManOrStop(old.stub, stub, stub);
      if (old.was !== real) oneManOrStop(old.stub, real, stub);
    }
    oneMan.set(real, [...(oneMan.get(real) ?? []), stub]);
  }
  // The older second records of two men who become one now.
  const read = older.filter(({ stub }) => people.has(stub));
  for (const [i, one] of read.entries()) for (const other of read.slice(i + 1)) {
    if (one.real === other.real && one.was !== other.was) oneManOrStop(one.stub, other.stub, folds.has(one.was) ? one.was : other.was);
  }
  return folds;
}

interface SecondRecords {
  /** Facts of the second records; `moves` is false for one that was taken off the man, or would make him his own teammate; he then may lack it. */
  facts: Array<{ definition_id: string; stub: string; moves: boolean; lacks: boolean }>;
  /** The name a second record shows in a language, for a man who has none there. */
  shown: Array<{ player_id: string; ka: string | null; ru: string | null; el: string | null }>;
  names: Array<{ player_id: string; alias: string; normalized: string; locale: string; type: string; policy: string }>;
  /** The full names an answer may also be somebody else's by. */
  namesakes: Array<{ player_id: string; name: string }>;
  takenBack: string[];
}

const DECADE = /:born-\d{4}s$/;
/** Whether a decade of birth may be his. */
type DecadeOf = (playerId: string, key: string) => boolean;

/**
 * A man is born in one decade. The one the record that stays holds counts; without it, the one of his birthday and no
 * other; without a birthday, the one his second records agree on, or the only one these facts name; else he gets none.
 */
async function oneDecadeEach(sql: postgres.Sql, baseId: string, folds: ReadonlyMap<string, string>, facts: FactRecord[], retracts: Array<{ criterion_key: string; player_id: string }>): Promise<DecadeOf> {
  const told = facts.filter((fact) => DECADE.test(fact.criterion_key));
  const men = [...new Set([...folds.keys(), ...folds.values(), ...told.map((fact) => fact.player_id)])];
  const off = new Set(retracts.map((row) => `${row.criterion_key}|${row.player_id}`));
  const rows = (await sql<Array<{ id: string; key: string }>>`
    SELECT DISTINCT cp.football_player_id::text AS id, c.criterion_key AS key
      FROM football_grid_criteria c JOIN football_grid_criterion_bindings b ON b.criterion_id = c.id AND b.judge_version_id = ${baseId} AND b.status = 'bound'
      JOIN football_grid_criterion_players cp ON cp.judge_version_id = ${baseId} AND cp.definition_id = b.definition_id AND cp.football_player_id = ANY(${men}::uuid[])
     WHERE c.criterion_key ~ ':born-[0-9]{4}s$'`).filter((row) => !off.has(`${row.key}|${row.id}`));
  const born = new Map((await sql<Array<{ id: string; year: number }>>`
    SELECT id::text, extract(year FROM date_of_birth)::int AS year FROM football_players WHERE id = ANY(${men}::uuid[]) AND date_of_birth IS NOT NULL`).map((row) => [row.id, row.year]));
  const his = new Map<string, ReadonlySet<string>>();
  for (const man of new Set(men.map((id) => folds.get(id) ?? id))) {
    const held = new Set(rows.filter((row) => row.id === man).map((row) => row.key));
    const second = new Set(rows.filter((row) => folds.get(row.id) === man).map((row) => row.key));
    const all = new Set([...second, ...told.filter((fact) => fact.player_id === man).map((fact) => fact.criterion_key)]);
    const year = born.get(man);
    if (held.size > 0) his.set(man, held);
    else if (year) his.set(man, new Set([...all].filter((key) => key.endsWith(`:born-${Math.floor(year / 10) * 10}s`))));
    else his.set(man, [second, all].find((keys) => keys.size === 1) ?? new Set());
  }
  return (playerId, key) => his.get(playerId)?.has(key) ?? false;
}

/** What the base holds under the second records, and its list of facts taken back, written for the records that stay. */
async function secondRecords(sql: postgres.Sql, baseId: string, folds: ReadonlyMap<string, string>, canonical: (id: string) => string, decades: DecadeOf, takenBack: string[], takenBackNames: ReadonlySet<string>): Promise<SecondRecords> {
  if (folds.size === 0) return { facts: [], names: [], namesakes: [], shown: [], takenBack };
  const [stubs, both] = [[...folds.keys()], [...new Set([...folds.keys(), ...folds.values()])]];
  const rows = await sql<Array<{ definition_id: string; id: string; entity: string | null; keys: string[] }>>`
    SELECT cp.definition_id::text, cp.football_player_id::text AS id, CASE WHEN d.family = 'teammate' THEN d.entity_ref END AS entity,
           coalesce((SELECT array_agg(DISTINCT c.criterion_key) FROM football_grid_criterion_bindings b JOIN football_grid_criteria c ON c.id = b.criterion_id
                      WHERE b.judge_version_id = ${baseId} AND b.status = 'bound' AND b.definition_id = cp.definition_id), '{}') AS keys
      FROM football_grid_criterion_players cp JOIN football_grid_criterion_definitions d ON d.id = cp.definition_id
     WHERE cp.judge_version_id = ${baseId} AND cp.football_player_id = ANY(${both}::uuid[])`;
  const held = new Set(rows.flatMap((row) => row.keys.map((key) => `${key}|${folds.get(row.id) ?? row.id}`)));
  const holds = new Set(rows.map((row) => `${row.definition_id}|${row.id}`));
  const removed = new Set(takenBack);
  const facts = rows.filter((row) => folds.has(row.id)).map((row) => {
    const real = folds.get(row.id)!;
    const himself = row.entity !== null && canonical(row.entity.slice('teammate:'.length)) === real;
    const moves = !himself && !row.keys.some((key) => DECADE.test(key) && !decades(real, key)) && !row.keys.some((key) => removed.has(`${key}|${real}`));
    return { definition_id: row.definition_id, stub: row.id, moves, lacks: !moves && (himself || !holds.has(`${row.definition_id}|${real}`)) };
  });
  // A fact taken off a second record because the first one has it was never wrong for the man.
  const list = takenBack.flatMap((entry) => {
    const [key, player] = entry.split('|');
    const real = folds.get(player);
    return !real ? [entry] : held.has(`${key}|${real}`) ? [] : [`${key}|${real}`];
  });
  const aliases = await sql<Array<{ id: string; alias: string; locale: string; type: string; policy: string; shown: boolean }>>`
    SELECT football_player_id::text AS id, alias, locale, alias_type AS type, acceptance_policy AS policy, false AS shown FROM football_grid_judge_aliases
     WHERE judge_version_id = ${baseId} AND football_player_id = ANY(${stubs}::uuid[])
    UNION ALL
    SELECT p.football_player_id::text, n.name, n.locale, CASE n.locale WHEN 'en' THEN 'full_name' WHEN 'ka' THEN 'georgian' ELSE 'transliteration' END, 'exact', true
      FROM football_grid_judge_players p LEFT JOIN football_grid_ar_names ar ON ar.football_player_id = p.football_player_id
      CROSS JOIN LATERAL (VALUES ('en', p.name_en), ('ka', p.name_ka), ('ru', p.name_ru), ('el', p.name_el), ('ar', ar.name_ar)) AS n(locale, name)
     WHERE p.judge_version_id = ${baseId} AND p.football_player_id = ANY(${stubs}::uuid[]) AND n.name <> ''`;
  // A shown name was also accepted by its last words; as an alias it is only itself.
  const names = aliases.flatMap((row) => [row, ...(row.shown ? nameSuffixForms(row.alias).slice(1).map((alias) => ({ ...row, alias, type: 'family_name', policy: 'unique_only' })) : [])])
    .map((row) => ({ player_id: folds.get(row.id)!, alias: row.alias, normalized: normalizedAliasOf(row.alias), locale: row.locale, type: row.type, policy: row.policy }))
    .filter((name) => name.normalized && !takenBackNames.has(`${nameKey(name.alias)}|${name.player_id}`));
  const others = await sql<Array<{ id: string; name: string }>>`
    SELECT football_player_id::text AS id, normalized_name AS name FROM football_grid_judge_namesakes WHERE judge_version_id = ${baseId} AND football_player_id = ANY(${stubs}::uuid[])`;
  const namesakes = others.map((row) => ({ player_id: folds.get(row.id)!, name: row.name })).filter((row) => !takenBackNames.has(`${nameKey(row.name)}|${row.player_id}`));
  // A shown name is accepted by itself and by its last words: one of them taken off the man keeps the whole name out.
  const shown = [...new Set(folds.values())].map((player_id) => {
    const his = aliases.filter((row) => row.shown && folds.get(row.id) === player_id && !nameKeys(row.alias).some((key) => takenBackNames.has(`${key}|${player_id}`)));
    const named = (locale: string) => his.filter((row) => row.locale === locale).map((row) => row.alias).sort().at(-1) ?? null;
    return { player_id, ka: named('ka'), ru: named('ru'), el: named('el') };
  });
  return { facts, names, namesakes, shown, takenBack: list };
}

/** One footballer, one record: what the base holds under his second record goes to the one that stays, as in a full build. */
async function foldInto(sql: postgres.Sql, versionId: string, baseId: string, folds: ReadonlyMap<string, string>, seconds: SecondRecords, log: (message: string) => void): Promise<void> {
  const [stubs, reals] = [[...folds.keys()], [...folds.values()]];
  const moving = seconds.facts.filter((fact) => fact.moves);
  await sql`ANALYZE football_grid_criterion_players`;
  await sql.begin(async (transaction) => {
    const tx = transaction as unknown as postgres.Sql;
    await tx`SET LOCAL statement_timeout = '900s'`;
    await tx`
      INSERT INTO football_grid_criterion_players (judge_version_id, definition_id, football_player_id, proof_ref)
      SELECT ${versionId}::uuid, m.definition_id, m.real, 'twin:' || left(m.stub::text, 8)
        FROM unnest(${moving.map((fact) => fact.definition_id)}::uuid[], ${moving.map((fact) => fact.stub)}::uuid[], ${moving.map((fact) => folds.get(fact.stub)!)}::uuid[]) AS m(definition_id, stub, real)
      ON CONFLICT DO NOTHING`;
    await tx`
      UPDATE football_grid_judge_player_identities i SET canonical_player_id = t.real FROM unnest(${stubs}::uuid[], ${reals}::uuid[]) AS t(stub, real)
       WHERE i.judge_version_id = ${versionId} AND i.canonical_player_id = t.stub`;
    await tx`
      INSERT INTO football_grid_judge_player_identities (judge_version_id, stub_player_id, canonical_player_id)
      SELECT ${versionId}::uuid, t.stub, t.real FROM unnest(${stubs}::uuid[], ${reals}::uuid[]) AS t(stub, real)`;
    // A footballer is never his own teammate, under either record.
    await tx`
      DELETE FROM football_grid_criterion_players cp USING football_grid_criterion_definitions d, unnest(${stubs}::uuid[], ${reals}::uuid[]) AS t(stub, real)
       WHERE cp.judge_version_id = ${versionId} AND d.id = cp.definition_id AND d.family = 'teammate' AND cp.football_player_id = t.real
         AND (d.entity_ref IN ('teammate:' || t.stub, 'teammate:' || t.real)
              OR d.entity_ref IN (SELECT 'teammate:' || i.stub_player_id FROM football_grid_judge_player_identities i WHERE i.judge_version_id = ${versionId} AND i.canonical_player_id = t.real))`;
    await tx`
      UPDATE football_grid_judge_players p
         SET rank_score = CASE WHEN p.rank_score < 0 THEN p.rank_score ELSE greatest(p.rank_score, s.rank_score) END,
             name_ka = coalesce(p.name_ka, s.name_ka), name_ru = coalesce(p.name_ru, s.name_ru), name_el = coalesce(p.name_el, s.name_el)
        FROM (SELECT t.real, max(b.rank_score) AS rank_score, max(n.ka) AS name_ka, max(n.ru) AS name_ru, max(n.el) AS name_el
                FROM unnest(${stubs}::uuid[], ${reals}::uuid[]) AS t(stub, real)
                JOIN football_grid_judge_players b ON b.judge_version_id = ${baseId} AND b.football_player_id = t.stub
                JOIN jsonb_to_recordset(${tx.json(seconds.shown as unknown as postgres.JSONValue)}) AS n(player_id uuid, ka text, ru text, el text) ON n.player_id = t.real GROUP BY t.real) s
       WHERE p.judge_version_id = ${versionId} AND p.football_player_id = s.real`;
    for (let i = 0; i < seconds.names.length; i += 2000) {
      await tx`INSERT INTO football_grid_judge_aliases ${tx(seconds.names.slice(i, i + 2000).map((name) => ({
        judge_version_id: versionId, football_player_id: name.player_id, alias: name.alias, normalized_alias: name.normalized,
        locale: name.locale, alias_type: name.type, acceptance_policy: name.policy, source_ref: 'twin',
      })))} ON CONFLICT DO NOTHING`;
    }
    await tx`
      INSERT INTO football_grid_judge_namesakes (judge_version_id, football_player_id, normalized_name)
      SELECT DISTINCT ${versionId}::uuid, n.real, n.name FROM unnest(${seconds.namesakes.map((row) => row.player_id)}::uuid[], ${seconds.namesakes.map((row) => row.name)}::text[]) AS n(real, name)
      ON CONFLICT DO NOTHING`;
    // Read first and written by key: as one statement on a version copied moments ago this ran for minutes.
    const shown = await tx<Array<{ board: string; cell: number; id: string }>>`
      SELECT board_id::text AS board, cell_index AS cell, football_player_id::text AS id FROM football_grid_judge_board_hints
       WHERE judge_version_id = ${versionId} AND football_player_id = ANY(${[...new Set([...stubs, ...reals])]}::uuid[]) ORDER BY football_player_id`;
    const named = new Set(shown.map((row) => `${row.board}|${row.cell}|${row.id}`));
    const renamed: Array<{ board: string; cell: number; id: string; real: string }> = [];
    for (const row of shown) {
      const real = folds.get(row.id); const key = `${row.board}|${row.cell}|${real}`;
      if (!real || named.has(key)) continue;
      named.add(key); renamed.push({ ...row, real });
    }
    await tx`
      UPDATE football_grid_judge_board_hints h SET football_player_id = t.real
        FROM unnest(${renamed.map((row) => row.board)}::uuid[], ${renamed.map((row) => row.cell)}::int[], ${renamed.map((row) => row.id)}::uuid[], ${renamed.map((row) => row.real)}::uuid[]) AS t(board, cell, stub, real)
       WHERE h.judge_version_id = ${versionId} AND h.board_id = t.board AND h.cell_index = t.cell AND h.football_player_id = t.stub`;
  });
  // A square that named him twice names another well-known answer in the second place, where there is one.
  const replaced = seconds.facts.length > 0 ? await replaceHints(sql, versionId, seconds.facts.flatMap((fact) => [
    { definition_id: fact.definition_id, player_id: fact.stub }, ...(fact.lacks ? [{ definition_id: fact.definition_id, player_id: folds.get(fact.stub)! }] : []),
  ])) : 0;
  await sql`DELETE FROM football_grid_judge_board_hints WHERE judge_version_id = ${versionId} AND football_player_id = ANY(${stubs}::uuid[])`;
  log(`Second records: ${folds.size} folded into the records that stay (${moving.length} facts and ${seconds.names.length} names read, ${replaced} well-known answers replaced)`);
}

const inAnyOrder = (key: string): string => key.split(' ').sort().join(' ');
/** A spelling as a typed answer is compared with it: letter case, accents (ё/е, й/и), hyphens, apostrophes and the order of the words do not count. */
const nameKey = (text: string): string => inAnyOrder(footballGridMatchKey(normalizedAliasOf(text)));
/** Everything a name shown for a footballer is accepted by: itself and its last words. */
const nameKeys = (name: string): string[] => nameSuffixForms(name).map((form) => inAnyOrder(footballGridMatchKey(form)));

type SpelledAs = Map<string, { en: string; ka: string | null; ru: string | null; el: string | null; ar: string | null; aliases: Array<{ id: string; keys: string[] }> }>;

async function spelledAs(sql: postgres.Sql, versionId: string, ids: string[]): Promise<SpelledAs> {
  const spelled: SpelledAs = new Map((await sql<Array<{ id: string; en: string; ka: string | null; ru: string | null; el: string | null; ar: string | null }>>`
    SELECT p.football_player_id::text AS id, p.name_en AS en, p.name_ka AS ka, p.name_ru AS ru, p.name_el AS el, ar.name_ar AS ar
      FROM football_grid_judge_players p LEFT JOIN football_grid_ar_names ar ON ar.football_player_id = p.football_player_id
     WHERE p.judge_version_id = ${versionId} AND p.football_player_id = ANY(${ids}::uuid[])`).map(({ id, ...names }) => [id, { ...names, aliases: [] }]));
  for (const row of await sql<Array<{ id: string; player: string; alias: string; normalized: string }>>`
    SELECT id::text, football_player_id::text AS player, alias, normalized_alias AS normalized FROM football_grid_judge_aliases
     WHERE judge_version_id = ${versionId} AND football_player_id = ANY(${ids}::uuid[])`) {
    spelled.get(row.player)?.aliases.push({ id: row.id, keys: [nameKey(row.alias), inAnyOrder(footballGridMatchKey(row.normalized))] });
  }
  return spelled;
}

/**
 * The version's spellings to leave out, and every "spelling|footballer" that stops being accepted with them. Refuses one
 * the footballer does not have, and one a name shown for him would still be accepted by.
 */
async function checkWrongNames(sql: postgres.Sql, versionId: string, wrongNames: WrongNameRecord[]): Promise<{ aliasIds: string[]; gone: Set<string>; lastWords: Set<string> }> {
  const gone = new Set<string>(); const lastWords = new Set<string>(); const left: string[] = [];
  if (wrongNames.length === 0) return { aliasIds: [], gone, lastWords };
  const ids = wrongNames.map((wrong) => wrong.player_id);
  if (new Set(ids).size < ids.length) throw new Error('wrong-names.jsonl names a footballer twice');
  const spelled = await spelledAs(sql, versionId, ids);
  const leftOut: string[] = [];
  for (const wrong of wrongNames) {
    const his = spelled.get(wrong.player_id);
    if (!his) throw new Error(`${wrong.player_id} is not a footballer of this version`);
    if (!Array.isArray(wrong.remove) || wrong.remove.length === 0) throw new Error(`${wrong.player_id}: no spelling to take off`);
    const off = new Set(wrong.remove.map(nameKey));
    const readsAs = (name: string | null) => name !== null && nameKeys(name).some((key) => off.has(key));
    if (readsAs(his.en)) throw new Error(`${wrong.player_id}: his English name cannot be taken off`);
    if (readsAs(his.ar)) throw new Error(`${wrong.player_id}: his Arabic name is kept outside the versions; correct it there first`);
    for (const locale of ['ka', 'ru', 'el'] as const) {
      const own = wrong[locale];
      if (own === undefined) {
        if (readsAs(his[locale])) throw new Error(`${wrong.player_id}: his ${locale} name is taken off without his own in its place`);
      } else if (readsAs(own) || own.length > 160 || playerNameGaps({ [locale]: own }).includes(locale)) {
        throw new Error(`${wrong.player_id}: the new ${locale} name is wrong too, too long, or not written in its language`);
      }
    }
    const has = new Set([...his.aliases.flatMap((alias) => alias.keys), ...[his.ka, his.ru, his.el].flatMap((name) => (name ? nameKeys(name) : []))]);
    const lacking = wrong.remove.find((spelling) => !nameKey(spelling) || !has.has(nameKey(spelling)));
    if (lacking !== undefined) throw new Error(`${wrong.player_id} has no spelling "${lacking}" to take off`);
    const wrongAlias = (alias: { keys: string[] }) => alias.keys.some((key) => off.has(key));
    leftOut.push(...his.aliases.filter(wrongAlias).map((alias) => alias.id));
    // The last words of a wrong name shown for him were accepted without being listed: they are his no more either.
    const kept = new Set([...his.aliases.filter((alias) => !wrongAlias(alias)).flatMap((alias) => alias.keys),
      ...[his.en, his.ar, wrong.ka ?? his.ka, wrong.ru ?? his.ru, wrong.el ?? his.el].flatMap((name) => (name ? nameKeys(name) : []))]);
    for (const key of off) gone.add(`${key}|${wrong.player_id}`);
    for (const key of [his.ka, his.ru, his.el].flatMap((name) => (readsAs(name) ? nameKeys(name!) : []))) {
      if (kept.has(key)) left.push(`${key}|${wrong.player_id}`);
      else if (!off.has(key)) lastWords.add(`${key}|${wrong.player_id}`);
    }
  }
  if (left.length > 0) console.log(`Last words of wrong names that stay, being his by another spelling: ${left.join(', ')}`);
  return { aliasIds: leftOut, gone, lastWords };
}

type TakenBack = Array<{ entry: string; key: string; all: string[]; keep: string[] }>;

async function identitiesOf(sql: postgres.Sql, versionId: string): Promise<Map<string, string>> {
  const rows = await sql<Array<{ stub: string; real: string }>>`SELECT stub_player_id::text AS stub, canonical_player_id::text AS real FROM football_grid_judge_player_identities WHERE judge_version_id = ${versionId}`;
  return new Map(rows.map((row) => [row.stub, row.real]));
}

/** What a version lists as taken back (source.takenBack "clue|footballer", source.takenBackNames "spelling|footballer"), under every record another version may know the footballer by. */
async function takenBackIn(sql: postgres.Sql, versionId: string, now: ReadonlyMap<string, string>, list: 'takenBack' | 'takenBackNames' = 'takenBack'): Promise<TakenBack> {
  const [version] = await sql<Array<{ list: string[] | null }>>`SELECT source->${list}::text AS list FROM football_grid_judge_versions WHERE id = ${versionId}`;
  const before = await identitiesOf(sql, versionId);
  // A record since folded into another one takes that one's names, so what was wrong for it may be right for the other.
  const folded = list === 'takenBackNames' ? (version?.list ?? []).filter((entry) => now.has(entry.split('|')[1])) : [];
  if (folded.length > 0) console.log(`Names taken back from records since folded into another, no longer watched: ${folded.join(', ')}`);
  const entries = (version?.list ?? []).filter((entry) => !folded.includes(entry));
  return entries.map((entry) => { const [key, player] = entry.split('|'); return { entry, key, ...takenBackRecords(player, before, now) }; });
}

/** Those of them that a version holds all the same. */
async function stillHeld(sql: postgres.Sql, takenBack: TakenBack, versionId: string): Promise<string[]> {
  const records = takenBack.flatMap((row) => row.all.map((id) => ({ entry: row.entry, key: row.key, id })));
  if (records.length === 0) return [];
  return (await sql<Array<{ entry: string }>>`
    SELECT DISTINCT r.entry FROM unnest(${records.map((row) => row.entry)}::text[], ${records.map((row) => row.key)}::text[], ${records.map((row) => row.id)}::uuid[]) AS r(entry, criterion_key, player_id)
      JOIN football_grid_criteria c ON c.criterion_key = r.criterion_key
      JOIN football_grid_criterion_bindings b ON b.criterion_id = c.id AND b.judge_version_id = ${versionId} AND b.status = 'bound'
      JOIN football_grid_criterion_players cp ON cp.judge_version_id = ${versionId} AND cp.definition_id = b.definition_id AND cp.football_player_id = r.player_id
     ORDER BY 1`).map((row) => row.entry);
}

async function namesStillHeld(sql: postgres.Sql, takenBack: TakenBack, versionId: string): Promise<string[]> {
  if (takenBack.length === 0) return [];
  const spelled = await spelledAs(sql, versionId, [...new Set(takenBack.flatMap((row) => row.all))]);
  const accepted = new Map([...spelled].map(([id, his]) => [id, new Set([...his.aliases.flatMap((alias) => alias.keys), ...[his.en, his.ka, his.ru, his.el, his.ar].flatMap((name) => (name ? nameKeys(name) : []))])]));
  return takenBack.filter((row) => row.all.some((id) => accepted.get(id)?.has(row.key))).map((row) => row.entry);
}

/** The same for names taken off footballers, once a full build has all its spellings. */
async function keepTakenBackNames(sql: postgres.Sql, versionId: string, canonicalOf: ReadonlyMap<string, string>): Promise<string[]> {
  const [inUse] = await sql<Array<{ id: string }>>`SELECT id::text FROM football_grid_judge_versions WHERE status = 'active'`;
  const known = inUse ? await takenBackIn(sql, inUse.id, canonicalOf, 'takenBackNames') : [];
  if (known.length === 0) return [];
  const list = [...new Set(known.flatMap((row) => row.keep.map((id) => `${row.key}|${id}`)))].sort();
  await sql`UPDATE football_grid_judge_versions SET source = source || ${sql.json({ takenBackNames: list })} WHERE id = ${versionId}`;
  return namesStillHeld(sql, known, versionId);
}

/**
 * The releases a full build starts from still hold the answers taken back since. Writes the list of the answers in use,
 * plus what this build itself took back, into the new version; returns the entries it would hold all the same.
 */
async function keepTakenBack(sql: postgres.Sql, versionId: string, canonicalOf: ReadonlyMap<string, string>, retracted: Array<{ key: string; playerId: string }>): Promise<string[]> {
  const [inUse] = await sql<Array<{ id: string }>>`SELECT id::text FROM football_grid_judge_versions WHERE status = 'active'`;
  const known = inUse ? await takenBackIn(sql, inUse.id, canonicalOf) : [];
  const own = retracted.map(({ key, playerId }) => ({ entry: `${key}|${playerId}`, key, ...takenBackRecords(playerId, new Map(), canonicalOf) }));
  const list = [...new Set([...known, ...own].flatMap((row) => row.keep.map((id) => `${row.key}|${id}`)))].sort();
  if (list.length === 0) return [];
  await sql`UPDATE football_grid_judge_versions SET source = source || ${sql.json({ takenBack: list })} WHERE id = ${versionId}`;
  return stillHeld(sql, [...known, ...own], versionId);
}

/** The base's memberships that wrong facts stand for, under every definition their key is bound to. Each must be there,
 *  under him or under a second record that goes into him in the same build. */
export async function retractions(sql: postgres.Sql, baseId: string, named: FactRecord[], folds: ReadonlyMap<string, string> = new Map()): Promise<Array<{ criterion_key: string; definition_id: string; player_id: string }>> {
  if (named.length === 0) return [];
  const facts = named.flatMap((fact) => [fact, ...[...folds].flatMap(([stub, real]) => (real === fact.player_id ? [{ ...fact, player_id: stub }] : []))]);
  const rows = await sql<Array<{ criterion_key: string; definition_id: string; player_id: string }>>`
    SELECT DISTINCT c.criterion_key, cp.definition_id::text, cp.football_player_id::text AS player_id
      FROM unnest(${facts.map((fact) => fact.criterion_key)}::text[], ${facts.map((fact) => fact.player_id)}::uuid[]) AS r(criterion_key, player_id)
      JOIN football_grid_criteria c ON c.criterion_key = r.criterion_key
      JOIN football_grid_criterion_bindings b ON b.criterion_id = c.id AND b.judge_version_id = ${baseId} AND b.status = 'bound'
      JOIN football_grid_criterion_players cp ON cp.judge_version_id = ${baseId} AND cp.definition_id = b.definition_id AND cp.football_player_id = r.player_id`;
  const missing = named.find((fact) => !rows.some((row) => row.criterion_key === fact.criterion_key && (folds.get(row.player_id) ?? row.player_id) === fact.player_id));
  if (missing) throw new Error(`${factId(missing)}: nothing to retract, the footballer does not hold it`);
  return rows;
}

/**
 * A square names two well-known answers. One that is no longer an answer hands its place to the highest ranked answer
 * left that some board already counts as well known; with none left the square stays short and the board fails its check.
 */
export async function replaceHints(sql: postgres.Sql, versionId: string, retracts: Array<{ definition_id: string; player_id: string }>): Promise<number> {
  // The version was copied moments ago: planned on the tables' old statistics, these reads and the update run for minutes.
  await sql`ANALYZE football_grid_judge_board_hints`;
  await sql`ANALYZE football_grid_criterion_players`;
  type Hint = { board_id: string; cell_index: number; id: string };
  const gonePlayers = [...new Set(retracts.map((row) => row.player_id))];
  const goneHints = await heavyRead(sql, (tx) => tx<Hint[]>`
    SELECT board_id::text, cell_index, football_player_id::text AS id FROM football_grid_judge_board_hints
     WHERE judge_version_id = ${versionId} AND football_player_id = ANY(${gonePlayers}::uuid[])
     ORDER BY recognizable_rank NULLS LAST, football_player_id`);
  const boardIds = [...new Set(goneHints.map((hint) => hint.board_id))];
  const boards = new Map((await heavyRead(sql, (tx) => tx<Array<{ id: string; rows: string[]; cols: string[] }>>`
    SELECT id::text, row_criteria::text[] AS rows, column_criteria::text[] AS cols FROM football_grid_boards WHERE id = ANY(${boardIds}::uuid[])`)).map((board) => [board.id, board]));
  const bound = new Map((await heavyRead(sql, (tx) => tx<Array<{ id: string; definition_id: string | null }>>`
    SELECT criterion_id::text AS id, definition_id::text FROM football_grid_criterion_bindings WHERE judge_version_id = ${versionId}`)).map((row) => [row.id, row.definition_id]));
  const retracted = new Set(retracts.map((row) => `${row.definition_id}:${row.player_id}`));
  const bySquare = new Map<string, { board_id: string; cell_index: number; row_def: string; col_def: string; gone: string[]; hinted: string[] }>();
  for (const hint of goneHints) {
    const board = boards.get(hint.board_id);
    const [rowDef, colDef] = [bound.get(board?.rows[Math.floor(hint.cell_index / 3)] ?? ''), bound.get(board?.cols[hint.cell_index % 3] ?? '')];
    if (!rowDef || !colDef || !(retracted.has(`${rowDef}:${hint.id}`) || retracted.has(`${colDef}:${hint.id}`))) continue;
    const key = `${hint.board_id}:${hint.cell_index}`;
    const square = bySquare.get(key) ?? { board_id: hint.board_id, cell_index: hint.cell_index, row_def: rowDef, col_def: colDef, gone: [], hinted: [] };
    square.gone.push(hint.id);
    bySquare.set(key, square);
  }
  const squares = [...bySquare.values()];
  const squareBoards = [...new Set(squares.map((square) => square.board_id))];
  for (const hint of await heavyRead(sql, (tx) => tx<Hint[]>`
    SELECT board_id::text, cell_index, football_player_id::text AS id FROM football_grid_judge_board_hints
     WHERE judge_version_id = ${versionId} AND board_id = ANY(${squareBoards}::uuid[])`)) bySquare.get(`${hint.board_id}:${hint.cell_index}`)?.hinted.push(hint.id);
  if (squares.length === 0) return 0;
  const pairs = [...new Map(squares.map((square) => [`${square.row_def}:${square.col_def}`, square])).values()];
  const best = new Map((await heavyRead(sql, (tx) => tx<Array<{ pair: string; players: string[] }>>`
    WITH known AS MATERIALIZED (SELECT DISTINCT football_player_id FROM football_grid_judge_board_hints WHERE judge_version_id = ${versionId} AND recognizable_rank IS NOT NULL)
    SELECT p.row_def || ':' || p.col_def AS pair, array_agg(c.id ORDER BY c.rank_score DESC, c.id) AS players
      FROM unnest(${pairs.map((pair) => pair.row_def)}::uuid[], ${pairs.map((pair) => pair.col_def)}::uuid[]) AS p(row_def, col_def)
      CROSS JOIN LATERAL (
        SELECT jp.football_player_id::text AS id, jp.rank_score
          FROM football_grid_criterion_players r
          JOIN football_grid_criterion_players c ON c.judge_version_id = r.judge_version_id AND c.definition_id = p.col_def AND c.football_player_id = r.football_player_id
          JOIN known ON known.football_player_id = r.football_player_id
          JOIN football_grid_judge_players jp ON jp.judge_version_id = r.judge_version_id AND jp.football_player_id = r.football_player_id
         WHERE r.judge_version_id = ${versionId} AND r.definition_id = p.row_def
         ORDER BY jp.rank_score DESC, jp.football_player_id LIMIT 6
      ) c
     GROUP BY 1`)).map((row) => [row.pair, row.players]));
  const moves = squares.flatMap((square) => {
    const free = (best.get(`${square.row_def}:${square.col_def}`) ?? []).filter((id) => !square.hinted.includes(id));
    return square.gone.flatMap((from, i) => (free[i] ? [{ board_id: square.board_id, cell_index: square.cell_index, from, to: free[i] }] : []));
  });
  for (let i = 0; i < moves.length; i += 2000) {
    const chunk = moves.slice(i, i + 2000);
    const { count } = await sql`
      UPDATE football_grid_judge_board_hints h SET football_player_id = m.new_id
        FROM unnest(${chunk.map((move) => move.board_id)}::uuid[], ${chunk.map((move) => move.cell_index)}::int[], ${chunk.map((move) => move.from)}::uuid[], ${chunk.map((move) => move.to)}::uuid[]) AS m(board_id, cell_index, old_id, new_id)
       WHERE h.judge_version_id = ${versionId} AND h.board_id = m.board_id AND h.cell_index = m.cell_index AND h.football_player_id = m.old_id`;
    if (count !== chunk.length) throw new Error(`${chunk.length} well-known answers to replace, ${count} replaced`);
  }
  return moves.length;
}

/**
 * Releases that bring boards only, out of clues the answers in use already know: an extension takes in the published ones
 * its base does not have. Any other new release needs a full build.
 */
async function boardsOver(sql: postgres.Sql, held: ReadonlyArray<{ version: number }>): Promise<Array<{ id: string; version: number; manifest: string }>> {
  return sql<Array<{ id: string; version: number; manifest: string }>>`
    SELECT id, version, manifest_checksum AS manifest FROM football_grid_content_releases
     WHERE status = 'published' AND relationship_snapshot->>'kind' = 'boards-over' AND version <> ALL(${held.map((release) => release.version)}::bigint[])
     ORDER BY version`;
}

/** What only the releases that were taken back have: their boards, but for those that were a day, and the clues no day uses. */
async function leftBehind(sql: postgres.Sql, releaseIds: string[]): Promise<{ boards: string[]; criteria: string[] }> {
  if (releaseIds.length === 0) return { boards: [], criteria: [] };
  const boards = await sql<Array<{ id: string; day: boolean; criteria: string[] }>>`
    SELECT b.id, b.id::text IN (SELECT g.board_id FROM grid_daily_boards g) AS day, b.row_criteria || b.column_criteria AS criteria FROM football_grid_boards b WHERE b.release_id = ANY(${releaseIds}::uuid[])`;
  const used = new Set(boards.flatMap((board) => (board.day ? board.criteria : [])));
  const criteria = await sql<Array<{ id: string }>>`SELECT id FROM football_grid_criteria WHERE release_id = ANY(${releaseIds}::uuid[])`;
  return { boards: boards.filter((board) => !board.day).map((board) => board.id), criteria: criteria.map((row) => row.id).filter((id) => !used.has(id)) };
}

type KnownClue = { criterion_id: string; definition_id: string };
/**
 * A clue of such a release means what the same clue of an earlier one means in this version: the same key, kind and English
 * label, and the same metadata but for the count in it. An empty or half-filled release, and a clue that means nothing or two
 * things here, stop the build before anything is written: once taken in, a release is never read again.
 */
async function knownClues(sql: postgres.Sql, versionId: string, release: { id: string; version: number }): Promise<KnownClue[]> {
  const [filled] = await sql<Array<{ boards: number; short: number }>>`
    SELECT count(*)::int AS boards, count(*) FILTER (WHERE (
             SELECT count(*) FROM (SELECT 1 FROM football_grid_board_answers a WHERE a.board_id = b.id AND a.recognizable_rank IS NOT NULL GROUP BY a.cell_index HAVING count(*) >= 2) cell
           ) < 9)::int AS short
      FROM football_grid_boards b WHERE b.release_id = ${release.id}`;
  if (!filled || filled.boards === 0 || filled.short > 0) throw new Error(`Release ${release.version} is not complete: ${filled?.boards ?? 0} boards, ${filled?.short ?? 0} of them without two well-known answers in every square`);
  const rows = await sql<Array<{ id: string; key: string; family: string; label: string; as_label: string | null; definition_id: string | null }>>`
    SELECT DISTINCT c.id, c.criterion_key AS key, c.family, c.label_en AS label, o.label_en AS as_label, b.definition_id
      FROM football_grid_criteria c
      LEFT JOIN (football_grid_criteria o JOIN football_grid_criterion_bindings b ON b.criterion_id = o.id AND b.judge_version_id = ${versionId} AND b.status = 'bound')
        ON o.criterion_key = c.criterion_key AND o.id <> c.id AND (o.family, o.subtype, o.metadata - 'memberCount') = (c.family, c.subtype, c.metadata - 'memberCount')
     WHERE c.release_id = ${release.id}`;
  const clues = new Map(rows.map((row) => [row.id, { key: row.key, definitions: new Set<string>() }]));
  for (const row of rows) if (row.definition_id && row.as_label !== null && semanticLabel(row.family, row.as_label) === semanticLabel(row.family, row.label)) clues.get(row.id)!.definitions.add(row.definition_id);
  const unclear = [...clues.values()].filter((clue) => clue.definitions.size !== 1);
  if (unclear.length > 0) throw new Error(`Release ${release.version} brings boards only, but ${unclear.length} of its clues are not one known clue: ${unclear.slice(0, 5).map((clue) => clue.key).join(', ')}`);
  return [...clues].map(([id, clue]) => ({ criterion_id: id, definition_id: [...clue.definitions][0]! }));
}

/**
 * The well-known answers of a release's boards, as the version knows these footballers: one it does not list is left out.
 * In steps, each by its key: the version's rows are minutes old and the database has no numbers on them to plan one join by.
 */
async function hintsOfRelease(sql: postgres.Sql, versionId: string, releaseId: string): Promise<number> {
  const boards = (await sql<Array<{ id: string }>>`SELECT id FROM football_grid_boards WHERE release_id = ${releaseId} ORDER BY id`).map((row) => row.id);
  let taken = 0;
  for (let i = 0; i < boards.length; i += 200) {
    const rows = await sql<Array<{ board_id: string; cell_index: number; player: string; sample: boolean; rank: number | null }>>`
      SELECT board_id, cell_index, football_player_id AS player, is_sample AS sample, recognizable_rank AS rank FROM football_grid_board_answers
       WHERE board_id = ANY(${boards.slice(i, i + 200)}::uuid[]) AND (is_sample OR recognizable_rank IS NOT NULL)`;
    const named = [...new Set(rows.map((row) => row.player))];
    const real = new Map((await sql<Array<{ stub: string; real: string }>>`
      SELECT stub_player_id AS stub, canonical_player_id AS real FROM football_grid_judge_player_identities WHERE judge_version_id = ${versionId} AND stub_player_id = ANY(${named}::uuid[])`).map((row) => [row.stub, row.real]));
    const listed = new Set((await sql<Array<{ id: string }>>`
      SELECT football_player_id AS id FROM football_grid_judge_players WHERE judge_version_id = ${versionId} AND football_player_id = ANY(${named.map((id) => real.get(id) ?? id)}::uuid[])`).map((row) => row.id));
    const hints = new Map<string, { judge_version_id: string; board_id: string; cell_index: number; football_player_id: string; is_sample: boolean; recognizable_rank: number | null }>();
    for (const row of rows) {
      const id = real.get(row.player) ?? row.player;
      if (!listed.has(id)) continue;
      const key = `${row.board_id}:${row.cell_index}:${id}`, twin = hints.get(key);
      const ranks = [row.rank, twin?.recognizable_rank ?? null].filter((rank): rank is number => rank !== null);
      hints.set(key, { judge_version_id: versionId, board_id: row.board_id, cell_index: row.cell_index, football_player_id: id, is_sample: row.sample || (twin?.is_sample ?? false), recognizable_rank: ranks.length > 0 ? Math.min(...ranks) : null });
    }
    const all = [...hints.values()];
    for (let j = 0; j < all.length; j += 2000) taken += (await sql`INSERT INTO football_grid_judge_board_hints ${sql(all.slice(j, j + 2000))} ON CONFLICT DO NOTHING`).count;
  }
  return taken;
}

/** Whether an extension adds anything: a footballer, a fact, a spelling, or a name a footballer lacks in a language. */
async function addsSomething(
  sql: postgres.Sql, baseId: string,
  extension: { joining: number; facts: Array<{ definitionId: string; playerId: string }>; aliases: AliasRecord[]; names: NameRecord[] },
): Promise<boolean> {
  if (extension.joining > 0) return true;
  const touched = [...new Set([...extension.facts.map((fact) => fact.playerId), ...extension.aliases.map((alias) => alias.player_id), ...extension.names.map((name) => name.player_id)])];
  if (touched.length === 0) return false;
  const held = new Set((await sql<Array<{ key: string }>>`
    SELECT definition_id::text || ':' || football_player_id::text AS key FROM football_grid_criterion_players
     WHERE judge_version_id = ${baseId} AND football_player_id = ANY(${touched}::uuid[])`).map((row) => row.key));
  if (extension.facts.some((fact) => !held.has(`${fact.definitionId}:${fact.playerId}`))) return true;
  const spelled = new Set((await sql<Array<{ key: string }>>`
    SELECT football_player_id::text || '|' || normalized_alias || '|' || locale AS key FROM football_grid_judge_aliases
     WHERE judge_version_id = ${baseId} AND acceptance_policy = 'exact' AND football_player_id = ANY(${touched}::uuid[])`).map((row) => row.key));
  if (extension.aliases.some((alias) => !spelled.has(`${alias.player_id}|${normalizedAliasOf(alias.alias)}|${alias.locale}`))) return true;
  if (extension.names.length === 0) return false;
  const current = new Map((await sql<Array<{ id: string; ka: string | null; ru: string | null; el: string | null }>>`
    SELECT football_player_id::text AS id, name_ka AS ka, name_ru AS ru, name_el AS el FROM football_grid_judge_players
     WHERE judge_version_id = ${baseId} AND football_player_id = ANY(${extension.names.map((name) => name.player_id)}::uuid[])`).map((row) => [row.id, row]));
  return extension.names.some((name) => {
    const gaps = playerNameGaps(current.get(name.player_id) ?? {});
    return (['ka', 'ru', 'el'] as const).some((locale) => name[locale] !== undefined && gaps.includes(locale));
  });
}

async function upsertDefinitions(sql: postgres.Sql, definitions: DefinitionSpec[]): Promise<Map<string, string>> {
  const ids = new Map<string, string>();
  for (let i = 0; i < definitions.length; i += 1000) {
    const chunk = definitions.slice(i, i + 1000).map((d) => ({
      definition_key: d.definitionKey, family: d.family, subtype: d.subtype, entity_ref: d.entityRef,
      semantic_version: d.semanticVersion, predicate: d.predicate,
    }));
    await sql`INSERT INTO football_grid_criterion_definitions ${sql(chunk)} ON CONFLICT (definition_key) DO NOTHING`;
    const rows = await sql<Array<{ id: string; definition_key: string }>>`
      SELECT id, definition_key FROM football_grid_criterion_definitions WHERE definition_key = ANY(${chunk.map((d) => d.definition_key)})
    `;
    for (const row of rows) ids.set(row.definition_key, row.id);
  }
  return ids;
}

/** A read of a whole version, with a timeout of its own (the role's default is short). */
async function heavyRead<T>(sql: postgres.Sql, read: (tx: postgres.Sql) => Promise<T>): Promise<T> {
  return sql.begin(async (transaction) => {
    const tx = transaction as unknown as postgres.Sql;
    await tx`SET LOCAL statement_timeout = '600s'`;
    return read(tx);
  }) as Promise<T>;
}

async function certifyBoards(sql: postgres.Sql, versionId: string, releaseIds: string[], reportDir: string | undefined, log: (message: string) => void): Promise<Record<string, number>> {
  const members = new Map<string, string[]>();
  for (const row of await heavyRead(sql, (tx) => tx<Array<{ definition_id: string; football_player_id: string }>>`
    SELECT definition_id, football_player_id FROM football_grid_criterion_players WHERE judge_version_id = ${versionId}
  `)) {
    const list = members.get(row.definition_id);
    if (list) list.push(row.football_player_id);
    else members.set(row.definition_id, [row.football_player_id]);
  }
  const players = new Map<string, { nameEn: string; nameKa: string | null; nameRu: string | null; nameEl: string | null; rank: number }>();
  for (const row of await heavyRead(sql, (tx) => tx<Array<{ football_player_id: string; name_en: string; name_ka: string | null; name_ru: string | null; name_el: string | null; rank_score: string }>>`
    SELECT football_player_id, name_en, name_ka, name_ru, name_el, rank_score FROM football_grid_judge_players WHERE judge_version_id = ${versionId}
  `)) players.set(row.football_player_id, { nameEn: row.name_en, nameKa: row.name_ka, nameRu: row.name_ru, nameEl: row.name_el, rank: Number(row.rank_score) });
  const bindings = new Map((await heavyRead(sql, (tx) => tx<Array<{ criterion_id: string; definition_id: string | null }>>`
    SELECT criterion_id, definition_id FROM football_grid_criterion_bindings WHERE judge_version_id = ${versionId}
  `)).map((row) => [row.criterion_id, row.definition_id]));
  const boards = await heavyRead(sql, (tx) => tx<Array<{ id: string; theme: string; canonical_checksum: string; row_criteria: string[]; column_criteria: string[] }>>`
    SELECT b.id, b.theme, b.canonical_checksum, b.row_criteria, b.column_criteria
      FROM football_grid_boards b JOIN football_grid_content_releases r ON r.id = b.release_id
     WHERE r.id = ANY(${releaseIds}::uuid[]) OR b.id::text IN (SELECT g.board_id FROM grid_daily_boards g)
  `);
  const criteria = new Map((await heavyRead(sql, (tx) => tx<Array<{ id: string; criterion_key: string; family: string; difficulty: 'easy' | 'normal' | 'hard' }>>`
    SELECT id, criterion_key, family, difficulty FROM football_grid_criteria WHERE id = ANY(${[...bindings.keys()]}::uuid[])
  `)).map((row) => [row.id, row]));
  log(`Certifying ${boards.length} boards`);
  const counts = { certified: 0, rejected: 0, unbound: 0, choiceOk: 0, notDealt: 0 };
  const failures: Array<Array<string | number | null>> = [];
  const cellCache = new Map<string, string[]>();
  const cellOf = (rowDef: string, colDef: string): string[] => {
    const key = `${rowDef}:${colDef}`;
    let cell = cellCache.get(key);
    if (!cell) {
      const column = new Set(members.get(colDef) ?? []);
      cell = (members.get(rowDef) ?? []).filter((playerId) => column.has(playerId));
      cellCache.set(key, cell);
    }
    return cell;
  };
  for (let i = 0; i < boards.length; i += 500) {
    const batch = boards.slice(i, i + 500);
    const hints = await heavyRead(sql, (tx) => tx<Array<{ board_id: string; cell_index: number; football_player_id: string; is_sample: boolean; recognizable_rank: number | null }>>`
      SELECT board_id, cell_index, football_player_id, is_sample, recognizable_rank FROM football_grid_judge_board_hints
       WHERE judge_version_id = ${versionId} AND board_id = ANY(${batch.map((board) => board.id)}::uuid[])
    `);
    const hintsByBoard = new Map<string, Array<(typeof hints)[number]>>();
    for (const hint of hints) {
      const list = hintsByBoard.get(hint.board_id);
      if (list) list.push(hint);
      else hintsByBoard.set(hint.board_id, [hint]);
    }
    const rowsToInsert: Array<{ judge_version_id: string; board_id: string; status: string; metrics: postgres.JSONValue }> = [];
    for (const board of batch) {
      const rowDefs = board.row_criteria.map((id) => bindings.get(id) ?? null);
      const colDefs = board.column_criteria.map((id) => bindings.get(id) ?? null);
      if ([...rowDefs, ...colDefs].some((definition) => !definition)) {
        counts.unbound += 1;
        rowsToInsert.push({ judge_version_id: versionId, board_id: board.id, status: 'unbound', metrics: {} });
        continue;
      }
      const boardHints = hintsByBoard.get(board.id) ?? [];
      const cells: string[][] = [];
      const recognizable: string[][] = [];
      for (let cellIndex = 0; cellIndex < 9; cellIndex += 1) {
        const cell = cellOf(rowDefs[Math.floor(cellIndex / 3)]!, colDefs[cellIndex % 3]!);
        const cellHints = boardHints.filter((hint) => hint.cell_index === cellIndex);
        const hinted = new Map(cellHints.map((hint) => [hint.football_player_id, { sample: hint.is_sample, rank: hint.recognizable_rank }]));
        cells.push(orderCell(cell, hinted, (playerId) => players.get(playerId)?.rank ?? 0));
        recognizable.push(cellHints.filter((hint) => hint.recognizable_rank !== null).map((hint) => hint.football_player_id));
      }
      const view = (id: string) => {
        const criterion = criteria.get(id)!;
        return { id, key: criterion.criterion_key, family: criterion.family, difficulty: criterion.difficulty, members: members.get(bindings.get(id)!)?.length ?? 0 };
      };
      const result = certifyBoard({
        boardId: board.id, theme: board.theme, checksum: board.canonical_checksum,
        rows: board.row_criteria.map(view), columns: board.column_criteria.map(view), cells, recognizable, names: players,
      });
      counts[result.status] += 1;
      if (result.status === 'certified' && result.metrics.choiceOk) counts.choiceOk += 1;
      if (result.status === 'certified' && !result.metrics.dealable) counts.notDealt += 1;
      if (result.status !== 'certified') failures.push([board.id, board.theme, (result.metrics.errors as string[]).join('; ')]);
      rowsToInsert.push({ judge_version_id: versionId, board_id: board.id, status: result.status, metrics: result.metrics as postgres.JSONValue });
    }
    await sql`INSERT INTO football_grid_board_certifications ${sql(rowsToInsert.map((row) => ({ ...row, metrics: sql.json(row.metrics) })) as never)}`;
  }
  report(reportDir, 'certification-failures.tsv', ['board_id', 'theme', 'errors'], failures);
  log(`Certification: ${counts.certified} certified (${counts.choiceOk} choice-ready, ${counts.notDealt} not dealt for a pointless square), ${counts.rejected} rejected, ${counts.unbound} unbound`);
  return { boardsCertified: counts.certified, boardsRejected: counts.rejected, boardsUnbound: counts.unbound, boardsChoiceOk: counts.choiceOk, boardsNotDealt: counts.notDealt };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
