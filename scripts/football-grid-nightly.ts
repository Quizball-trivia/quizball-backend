/**
 * The nightly update of the Tic Tac Toe answers. Two steps around the private career records, which decide what is right:
 *
 *   npx tsx scripts/football-grid-nightly.ts --target staging --export <dir>
 *       the active answers, conditions and squares, for the private script that looks for what is missing
 *   npx tsx scripts/football-grid-nightly.ts --target staging --apply <dir> --manifest <export dir>/manifest.json --night YYYY-MM-DD --origins <a,b> [--dry-run]
 *       <dir>/facts.jsonl, players.jsonl, aliases.jsonl (what is missing), identity.jsonl (second records of a footballer),
 *       typed.jsonl (names players typed), summary.json;
 *       the manifest names the version the export read, which must still be the one in use
 *       with --approved-links <file> every second record a person approved must be in identity.jsonl or in the answers already,
 *       and no other; --without-links "<why>" leaves the second records out and says why in the night's result
 *   npx tsx scripts/football-grid-nightly.ts --target staging --failed "<what went wrong>" --night YYYY-MM-DD
 *
 * The new answers go live only when every guard holds: additions of an ordinary size, every language written, no pack
 * emptied, and every typed name accepted before is still accepted (one the square check doubts is read again on every
 * real board with its square). Otherwise the old answers stay and the night says
 * why in HQ. Prints counts only. Back to an older version: football-grid-judge-build.ts --activate <label>.
 */
import 'dotenv/config';
import { createWriteStream, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import postgres from 'postgres';
import { resolvePistasSeedTarget, SEED_TARGETS, type PistasSeedTarget } from '../src/modules/pistas/pistas.seed.js';
import { footballGridKeptOnBoards, footballGridSquareJudge, footballGridSquareReader, footballGridVersionAnswers, type TypedName, type VersionChanges } from '../src/modules/football-grid/football-grid-square-judge.js';
import { personProblem, teammateFactProblem, type FactRecord } from '../src/modules/football-grid/football-grid-judge-builder.js';
import { activate, ActivationRefused, checkLinks, discard, extend, languageProblems, revoke } from './football-grid-judge-build.js';

/** More than this in one night is not a night's worth: a person looks first. */
export const NIGHT_MAX = { facts: 4_000, players: 400, links: 100 };

/** `skipped`: typed names in a square one of the versions does not know, so not measured. */
export interface NightNumbers { typed: number; inGame: number; before: number; after: number; lost: number; skipped: number }

/** How many right names each version accepts; `lost` are the ones the new one would start refusing. */
export function measureNight(typed: TypedName[], before: (name: TypedName) => boolean | null, after: (name: TypedName) => boolean | null): NightNumbers {
  const numbers: NightNumbers = { typed: 0, inGame: 0, before: 0, after: 0, lost: 0, skipped: 0 };
  for (const name of typed) {
    const [was, is] = [before(name), after(name)];
    if (was === null || is === null) {
      numbers.skipped += name.n;
      continue;
    }
    numbers.typed += name.n;
    if (name.kind === 'accepted') numbers.inGame += name.n;
    if (was) numbers.before += name.n;
    if (is) numbers.after += name.n;
    if (was && !is) numbers.lost += name.n;
  }
  return numbers;
}

/** The square check is stricter than the game: names the real boards still accept are not lost. */
export function keepNames(numbers: NightNumbers, kept: Iterable<TypedName>): NightNumbers {
  const n = [...kept].reduce((sum, name) => sum + name.n, 0);
  return { ...numbers, after: numbers.after + n, lost: numbers.lost - n };
}

/** Why a night's additions must not go out on their own; null when they may. */
export function stopReason(counts: { facts: number; players: number; links?: number }, numbers: NightNumbers | null, languages: string[]): string | null {
  if (counts.facts > NIGHT_MAX.facts || counts.players > NIGHT_MAX.players) return `Unusually many additions (${counts.facts} facts, ${counts.players} footballers). A person checks them first.`;
  if ((counts.links ?? 0) > NIGHT_MAX.links) return `Unusually many second records (${counts.links}). A person checks them first.`;
  if (numbers && numbers.typed === 0) return 'No typed name could be measured, so no right answer can be shown to stay accepted.';
  if (numbers && numbers.skipped > numbers.typed) return `Most typed names (${numbers.skipped} of ${numbers.skipped + numbers.typed}) are in squares the answers do not know, so the check would prove little.`;
  if (numbers && numbers.lost > 0) return `Right names that would no longer be accepted: ${numbers.lost}.`;
  if (languages.length > 0) return `Not written in every language: ${languages.join(', ')}.`;
  return null;
}

const readJsonl = <T>(path: string): T[] => (existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as T) : []);

interface Args { target?: PistasSeedTarget; export?: string; apply?: string; failed?: string; night?: string; manifest?: string; origins: string[]; candidates: boolean; dryRun: boolean; allowProduction: boolean; approvedLinks?: string; withoutLinks?: string }
function parseArgs(argv: string[]): Args {
  const args: Args = { origins: [], candidates: false, dryRun: false, allowProduction: false };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = (): string => {
      const operand = argv[++i];
      if (!operand || operand.startsWith('--')) throw new Error(`${flag} needs a value`);
      return operand;
    };
    if (flag === '--target') args.target = value() as PistasSeedTarget;
    else if (flag === '--export') args.export = value();
    else if (flag === '--apply') args.apply = value();
    else if (flag === '--failed') args.failed = value();
    else if (flag === '--night') args.night = value();
    else if (flag === '--manifest') args.manifest = value();
    else if (flag === '--origins') args.origins = value().split(',').filter(Boolean);
    else if (flag === '--approved-links') args.approvedLinks = value();
    else if (flag === '--without-links') args.withoutLinks = value();
    else if (flag === '--candidates') args.candidates = true;
    else if (flag === '--dry-run') args.dryRun = true;
    else if (flag === '--allow-production') args.allowProduction = true;
    else throw new Error(`Unknown argument ${flag}`);
  }
  if (!args.target || !SEED_TARGETS.includes(args.target)) throw new Error(`--target must be one of ${SEED_TARGETS.join(', ')}`);
  if ([args.export, args.apply, args.failed].filter(Boolean).length !== 1) throw new Error('Pass one of --export, --apply, --failed');
  if (!args.export && !/^\d{4}-\d{2}-\d{2}$/.test(args.night ?? '')) throw new Error('--night must be a date');
  if (args.approvedLinks && args.withoutLinks) throw new Error('Pass one of --approved-links, --without-links');
  if (args.apply && !args.manifest) throw new Error('--apply needs --manifest <export dir>/manifest.json');
  return args;
}

const EMPTY_NIGHT = { right_typed: 0, right_in_game: 0, right_before: 0, right_after: 0, players_added: 0, facts_added: 0, waiting: 0, sources: null };

/** What a night says besides its own reason. */
export const withNote = (row: Record<string, NightValue>, note: string | null): Record<string, NightValue> =>
  (note === null ? row : { ...row, note: [row.note, note].filter(Boolean).join(' ').slice(0, 500) });

/** What the fill says it read: the football database's build date and how many nights of typed names. Anything else is dropped. */
export type NightSources = Record<string, string | number>;
const calendarDay = (day: string): boolean => {
  const time = Date.parse(`${day}T00:00:00Z`);
  return !Number.isNaN(time) && new Date(time).toISOString().slice(0, 10) === day;
};
export function nightSources(value: unknown): NightSources | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  const out: Record<string, string | number> = {};
  const day = raw.footballDb;
  if (typeof day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(day) && calendarDay(day)) out.footballDb = day;
  for (const key of ['typedNights', 'freshPlayers'] as const) {
    if (Number.isSafeInteger(raw[key]) && (raw[key] as number) >= 0) out[key] = raw[key] as number;
  }
  return Object.keys(out).length > 0 ? out : null;
}

/** A night run again replaces the whole row: no count is left over from the earlier run. */
type NightValue = string | number | null | NightSources;
export function nightRow(night: string, row: Record<string, NightValue>): Record<string, NightValue | Date> {
  return { night, ran_at: new Date(), version_label: null, note: null, ...EMPTY_NIGHT, ...row };
}

/**
 * One run as HQ shows it. `compared`: the new set and the one in use were both measured on the same typed names; only
 * then are its after/lost/skipped numbers kept. Without a new set, what the one in use accepts is kept, never a "0 lost".
 */
export interface Run { kind: 'nightly' | 'sweep'; base: string | null; candidate: string | null; numbers: NightNumbers | null; compared: boolean }
export function runRow(night: string, row: Record<string, NightValue>, run: Run): Record<string, unknown> {
  const sources = (row.sources ?? null) as NightSources | null;
  const n = run.numbers;
  return {
    night, kind: run.kind, status: row.status, base_label: run.base, candidate_label: run.candidate, compared: run.compared && n !== null,
    right_typed: n?.typed ?? null, right_in_game: n?.inGame ?? null, right_before: n?.before ?? null,
    right_after: run.compared && n ? n.after : null, lost: run.compared && n ? n.lost : null, skipped: run.compared && n ? n.skipped : null,
    players_added: row.players_added ?? 0, facts_added: row.facts_added ?? 0, waiting: row.waiting ?? null,
    typed_nights: typeof sources?.typedNights === 'number' ? sources.typedNights : null,
    football_db: typeof sources?.footballDb === 'string' ? sources.footballDb : null,
    note: typeof row.note === 'string' ? row.note.slice(0, 500) : null,
  };
}

/**
 * A morning whose new answers went into use keeps its row: a later failure or an empty rerun the same day does not erase it.
 * With `run`, call it inside a transaction (`sql.begin`, or the switch's own): the night and its run go in together.
 */
export async function record(sql: postgres.Sql, night: string, row: Record<string, NightValue>, run?: Run): Promise<void> {
  const values: Record<string, unknown> = nightRow(night, row);
  if (values.sources) values.sources = sql.json(values.sources as postgres.JSONValue);
  await sql`INSERT INTO football_grid_answer_nights ${sql(values as never)} ON CONFLICT (night) DO UPDATE SET ${sql(values as never)}
    WHERE football_grid_answer_nights.status <> 'updated' OR ${values.status as string} = 'updated'`;
  if (run) await sql`INSERT INTO football_grid_answer_runs ${sql(runRow(night, row, run) as never)}`;
}

const CATALOG_PAGE = 10_000;
const plain = (value: unknown): string => (value instanceof Date ? value.toISOString().slice(0, 10) : value === null || value === undefined ? '' : value === true ? 't' : value === false ? 'f' : String(value));
const csvLine = (row: Record<string, unknown>): string => Object.values(row).map(plain).map((text) => (/[",\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text)).join(',');

async function exportContent(sql: postgres.Sql, dir: string, candidates: boolean): Promise<void> {
  mkdirSync(dir, { recursive: true });
  const write = async (file: string, query: string, header = false): Promise<void> => {
    const rows = await sql.begin(async (transaction) => {
      const tx = transaction as unknown as postgres.Sql;
      await tx`SET LOCAL statement_timeout = '300s'`;
      return tx.unsafe<Array<Record<string, unknown>>>(query);
    }) as unknown as Array<Record<string, unknown>>;
    const out = createWriteStream(join(dir, file));
    if (header && rows.length > 0) out.write(`${Object.keys(rows[0]).join(',')}\n`);
    for (const row of rows) out.write(`${header ? csvLine(row) : Object.values(row).map(plain).join('\t')}\n`);
    await new Promise<void>((resolve, reject) => { out.on('error', reject); out.end(() => resolve()); });
    console.log(`${file}: ${rows.length}`);
  };
  // Every file from one version, read once: a switch half way through the export would mix two.
  const [active] = await sql<Array<{ id: string; label: string }>>`SELECT id::text AS id, label FROM football_grid_judge_versions WHERE status = 'active'`;
  if (!active || !/^[0-9a-f-]{36}$/.test(active.id)) throw new Error('No answers are active');
  const ACTIVE = `'${active.id}'::uuid`;
  const bound = `football_grid_criterion_bindings b JOIN football_grid_criteria c ON c.id = b.criterion_id WHERE b.status = 'bound' AND b.judge_version_id = ${ACTIVE}`;
  await write('members.tsv', `SELECT DISTINCT k.key, p.football_player_id FROM (SELECT DISTINCT c.criterion_key AS key, b.definition_id FROM ${bound}) k
    JOIN football_grid_criterion_players p ON p.judge_version_id = ${ACTIVE} AND p.definition_id = k.definition_id`);
  await write('keys.tsv', `SELECT c.criterion_key, min(c.label_en) FROM ${bound} GROUP BY 1`);
  await write('squares.tsv', `SELECT DISTINCT rc.criterion_key AS r, cc.criterion_key AS c FROM football_grid_boards b
    JOIN football_grid_board_certifications bc ON bc.board_id = b.id AND bc.judge_version_id = ${ACTIVE} AND bc.status = 'certified'
    CROSS JOIN unnest(b.row_criteria) x(id) CROSS JOIN unnest(b.column_criteria) y(id)
    JOIN football_grid_criteria rc ON rc.id = x.id JOIN football_grid_criteria cc ON cc.id = y.id`);
  // A footballer listed under another id (the same person, two records): the fill must not offer him as new.
  await write('identities.tsv', `SELECT stub_player_id, canonical_player_id FROM football_grid_judge_player_identities WHERE judge_version_id = ${ACTIVE}`);
  await write('players.csv', `SELECT p.football_player_id AS id, p.name_en, f.transfermarkt_id, f.wikidata_id, f.date_of_birth FROM football_grid_judge_players p
    JOIN football_players f ON f.id = p.football_player_id WHERE p.judge_version_id = ${ACTIVE}`, true);
  // Every footballer's record, on the list or not: a second record of a man we have is looked for among them.
  let last = '00000000-0000-0000-0000-000000000000'; let records = 0;
  const catalog = createWriteStream(join(dir, 'catalog.csv'));
  const closed = new Promise<void>((resolve, reject) => { catalog.on('error', reject); catalog.on('close', resolve); });
  catalog.write('id,name,transfermarkt_id,wikidata_id,date_of_birth\n');
  // A page at a time, and the next only once this one is on the disk: it is every record there is.
  for (;;) {
    const page = await sql<Array<Record<string, unknown> & { id: string }>>`
      SELECT id::text AS id, name, transfermarkt_id, wikidata_id, date_of_birth FROM football_players WHERE id > ${last}::uuid ORDER BY id LIMIT ${CATALOG_PAGE}`;
    if (page.length === 0) break;
    last = page[page.length - 1].id; records += page.length;
    await new Promise<void>((resolve, reject) => { catalog.write(page.map((row) => `${csvLine(row)}\n`).join(''), (error) => (error ? reject(error) : resolve())); });
  }
  catalog.end();
  await closed;
  console.log(`catalog.csv: ${records}`);
  // The footballers of the word games change only with their release: exported when asked.
  if (candidates) await write('cand.csv', `SELECT w.pid, w.name, w.game_name, w.fame, array_to_string(w.aliases, '~') AS aliases, ru.name_ru, el.name_el, array_to_string(el.aliases_el, '~') AS aliases_el,
      ar.name_ar, array_to_string(ar.aliases_ar, '~') AS aliases_ar, f.id IS NOT NULL AS has_row, f.transfermarkt_id, f.wikidata_id, f.date_of_birth, fa.name_ar AS grid_ar
    FROM wordgame_players w LEFT JOIN football_players f ON f.id::text = w.pid
    LEFT JOIN wordgame_ru_names ru ON ru.pid = w.pid AND ru.version = (SELECT version FROM wordgame_ru_versions WHERE active)
    LEFT JOIN wordgame_el_names el ON el.pid = w.pid AND el.version = (SELECT version FROM wordgame_el_versions WHERE active)
    LEFT JOIN wordgame_ar_names ar ON ar.pid = w.pid AND ar.version = (SELECT version FROM wordgame_ar_versions WHERE active)
    LEFT JOIN football_grid_ar_names fa ON fa.football_player_id = f.id
    WHERE w.release_id = (SELECT id FROM wordgame_releases ORDER BY created_at DESC LIMIT 1)`, true);
  const manifest: NightManifest = { versionId: active.id, label: active.label };
  writeFileSync(join(dir, 'manifest.json'), `${JSON.stringify(manifest)}\n`);
  console.log(`manifest.json: ${active.label}`);
}

/** What the export read: the one version every exported file comes from. */
export interface NightManifest { versionId: string; label: string }

/** The fill's files, checked before anything is measured or built: a missing or broken file stops the night, never reads as zero. */
export function readNightInputs(dir: string): { summary: { waiting: number; sources: unknown }; counts: { facts: number; players: number; links: number }; typed: TypedName[] } {
  for (const file of ['summary.json', 'facts.jsonl', 'players.jsonl', 'typed.jsonl']) {
    if (!existsSync(join(dir, file))) throw new Error(`${file} is missing: the night cannot be measured`);
  }
  const summary = JSON.parse(readFileSync(join(dir, 'summary.json'), 'utf8')) as { waiting?: unknown; sources?: unknown };
  if (!Number.isSafeInteger(summary.waiting) || (summary.waiting as number) < 0) throw new Error('summary.json has no count of names waiting for proof');
  const typed = readJsonl<TypedName>(join(dir, 'typed.jsonl'));
  typed.forEach((name, i) => {
    const fine = typeof name?.row === 'string' && typeof name.column === 'string' && typeof name.text === 'string' && name.text.trim() !== ''
      && (name.kind === 'accepted' || name.kind === 'refused') && Number.isSafeInteger(name.n) && name.n > 0;
    if (!fine) throw new Error(`typed.jsonl line ${i + 1} is not a typed name with a count`);
  });
  if (typed.length === 0) throw new Error('typed.jsonl is empty: the update cannot be measured');
  const square = (name: TypedName) => `${name.row}|${name.column}`;
  return {
    summary: { waiting: summary.waiting as number, sources: summary.sources },
    counts: { facts: readJsonl(join(dir, 'facts.jsonl')).length, players: readJsonl(join(dir, 'players.jsonl')).length, links: readJsonl(join(dir, 'identity.jsonl')).length },
    typed: typed.sort((a, b) => square(a).localeCompare(square(b))),
  };
}

/** Said on a dry run too, before anything is built. */
export function badTeammates(dir: string): string | null {
  const bad = readJsonl<FactRecord>(join(dir, 'facts.jsonl')).flatMap((fact) => personProblem(fact) ?? teammateFactProblem(fact) ?? []);
  return bad.length === 0 ? null : `${bad.length} facts cannot go in: ${bad[0]}.`;
}

/** What the new version changed against its base, read from the two versions themselves (ids as the version holds them). */
export async function versionChanges(sql: postgres.Sql, baseId: string, nextId: string): Promise<VersionChanges> {
  return sql.begin(async (transaction) => {
    const tx = transaction as unknown as postgres.Sql;
    await tx`SET LOCAL statement_timeout = '300s'`;
    const changed = await tx<Array<{ id: string }>>`
      SELECT n.football_player_id::text AS id FROM football_grid_criterion_players n WHERE n.judge_version_id = ${nextId}
         AND NOT EXISTS (SELECT 1 FROM football_grid_criterion_players b WHERE b.judge_version_id = ${baseId} AND b.definition_id = n.definition_id AND b.football_player_id = n.football_player_id)
      UNION
      SELECT n.football_player_id::text FROM football_grid_judge_aliases n WHERE n.judge_version_id = ${nextId}
         AND NOT EXISTS (SELECT 1 FROM football_grid_judge_aliases b WHERE b.judge_version_id = ${baseId} AND b.football_player_id = n.football_player_id
                           AND b.normalized_alias = n.normalized_alias AND b.locale = n.locale AND b.acceptance_policy = n.acceptance_policy)
      UNION
      SELECT n.football_player_id::text FROM football_grid_judge_players n WHERE n.judge_version_id = ${nextId}
         AND NOT EXISTS (SELECT 1 FROM football_grid_judge_players b WHERE b.judge_version_id = ${baseId} AND b.football_player_id = n.football_player_id)
      UNION
      -- The name of a second record is his now.
      SELECT n.canonical_player_id::text FROM football_grid_judge_player_identities n WHERE n.judge_version_id = ${nextId}
         AND NOT EXISTS (SELECT 1 FROM football_grid_judge_player_identities b WHERE b.judge_version_id = ${baseId} AND b.stub_player_id = n.stub_player_id
                           AND b.canonical_player_id = n.canonical_player_id)
      UNION
      -- A name in a language he lacked: new spellings, which can take a name like an added alias.
      SELECT n.football_player_id::text FROM football_grid_judge_players n
        JOIN football_grid_judge_players b ON b.judge_version_id = ${baseId} AND b.football_player_id = n.football_player_id
       WHERE n.judge_version_id = ${nextId}
         AND ((b.name_en IS NULL AND n.name_en IS NOT NULL) OR (b.name_ka IS NULL AND n.name_ka IS NOT NULL)
           OR (b.name_ru IS NULL AND n.name_ru IS NOT NULL) OR (b.name_el IS NULL AND n.name_el IS NOT NULL))`;
    // A name replaced (not one filled in): the spellings of the old one may be gone.
    const renamed = await tx<Array<{ id: string }>>`
      SELECT n.football_player_id::text AS id FROM football_grid_judge_players n
        JOIN football_grid_judge_players b ON b.judge_version_id = ${baseId} AND b.football_player_id = n.football_player_id
       WHERE n.judge_version_id = ${nextId}
         AND ((b.name_en IS NOT NULL AND n.name_en IS DISTINCT FROM b.name_en) OR (b.name_ka IS NOT NULL AND n.name_ka IS DISTINCT FROM b.name_ka)
           OR (b.name_ru IS NOT NULL AND n.name_ru IS DISTINCT FROM b.name_ru) OR (b.name_el IS NOT NULL AND n.name_el IS DISTINCT FROM b.name_el))`;
    return { changed: changed.map((row) => row.id), renamed: renamed.map((row) => row.id) };
  }) as unknown as Promise<VersionChanges>;
}

/**
 * A night run before this one that stopped half way (killed, timed out) leaves its version behind: a build is discarded,
 * a sealed one that was never switched on is revoked. One that was in use once stays, as games may still be pinned to it.
 */
export async function clearLeftovers(sql: postgres.Sql, olderThanHours = 6): Promise<void> {
  // Old enough that no run still works on it (the timer allows one run at a time, at most 3 hours).
  const left = await sql<Array<{ label: string; status: string }>>`
    SELECT label, status FROM football_grid_judge_versions
     WHERE label LIKE 'nightly-%' AND activated_at IS NULL AND status IN ('building', 'ready') AND created_at < now() - make_interval(hours => ${olderThanHours})`;
  for (const version of left) {
    if (version.status === 'building') await discard(sql, version.label);
    else await revoke(sql, version.label);
    console.log(`Left over from an earlier night: ${version.label} (${version.status}), cleared`);
  }
}

/** Whether identity.jsonl names a second record the answers in use still hold as a footballer of his own. */
export async function foldsAway(sql: postgres.Sql, versionId: string, dir: string): Promise<boolean> {
  const seconds = readJsonl<{ stub_player_id: string }>(join(dir, 'identity.jsonl')).map((link) => link.stub_player_id);
  if (seconds.length === 0) return false;
  const [held] = await sql`SELECT 1 FROM football_grid_judge_players WHERE judge_version_id = ${versionId} AND football_player_id = ANY(${seconds}::uuid[]) LIMIT 1`;
  return held !== undefined;
}

async function apply(sql: postgres.Sql, dir: string, args: Args): Promise<void> {
  const night = args.night!;
  // First, whatever this night's files hold: a bad file must not keep an earlier leftover alive.
  if (!args.dryRun) await clearLeftovers(sql);
  const { summary, counts, typed } = readNightInputs(dir);
  const manifest = JSON.parse(readFileSync(args.manifest!, 'utf8')) as NightManifest;
  const [active] = await sql<Array<{ id: string; label: string }>>`SELECT id, label FROM football_grid_judge_versions WHERE status = 'active'`;
  if (!active) throw new Error('No answers are active');
  const common = { waiting: summary.waiting, sources: nightSources(summary.sources) };
  if (args.withoutLinks && counts.links > 0) throw new Error('--without-links, but identity.jsonl still names second records');
  const without = args.withoutLinks ? `Second records of footballers were left out: ${args.withoutLinks}`.slice(0, 300) : null;
  const measured = (numbers: NightNumbers) => ({ right_typed: numbers.typed, right_in_game: numbers.inGame, right_before: numbers.before, right_after: numbers.after });
  const activeAnswers = await footballGridVersionAnswers(active.id);
  const readBefore = await footballGridSquareReader(active.id, undefined, activeAnswers);
  const before = (typed: TypedName) => { const reading = readBefore(typed); return reading === null ? null : reading !== false; };
  const now = measureNight(typed, before, before);
  const base = { kind: 'nightly' as const, base: active.label };
  const save = async (outcome: Record<string, NightValue>, run: Run = { ...base, candidate: null, numbers: now, compared: false }): Promise<void> => {
    const row = withNote(outcome, without);
    console.log(JSON.stringify({ night, ...common, ...row }));
    if (!args.dryRun) await sql.begin((tx) => record(tx as unknown as postgres.Sql, night, { ...common, ...row }, run));
  };
  // The fill worked from the export: answers switched since then would be judged against the wrong base.
  if (manifest.versionId !== active.id) {
    await save({ status: 'stopped', note: `The answers in use changed to ${active.label} after the export of ${manifest.label}. The next morning starts again from them.`, ...measured(now), version_label: active.label });
    return;
  }
  const tooMany = stopReason(counts, now, []) ?? badTeammates(dir);
  if (args.dryRun && args.approvedLinks) console.log(`Second records that would go in: ${await checkLinks(sql, { extend: active.label, facts: dir, approvedLinks: args.approvedLinks })}`);
  if (tooMany || args.dryRun) {
    await save({ status: tooMany ? 'stopped' : 'nothing_new', note: tooMany, ...measured(now), version_label: active.label });
    return;
  }
  // Nothing is ever deleted from a version, so a gap the active one has would stop the new one too: said before building
  // it, unless the night brings names or folds a second record away, which may be what fills the gap (then the new
  // version is checked instead).
  if (!existsSync(join(dir, 'names.jsonl')) && !(await foldsAway(sql, active.id, dir))) {
    const gaps = stopReason(counts, null, await languageProblems(sql, active.label));
    if (gaps) {
      await save({ status: 'stopped', note: gaps, ...measured(now), version_label: active.label });
      return;
    }
  }
  const label = `nightly-${night}-${Date.now().toString(36)}`;
  const versionId = await extend(sql, { label, extend: active.label, facts: dir, appearanceOrigins: args.origins, approvedLinks: args.approvedLinks, compatOnly: false, wordgameKa: false, allowProduction: args.allowProduction });
  if (!versionId) {
    await save({ status: 'nothing_new', ...measured(now), version_label: active.label });
    return;
  }
  let numbers: NightNumbers | null = null;
  const refuse = async (note: string): Promise<void> => {
    await revoke(sql, label);
    await save({ status: 'stopped', note: note.slice(0, 500), ...(numbers ? measured({ ...numbers, after: numbers.before }) : measured(now)), version_label: active.label },
      { ...base, candidate: label, numbers: numbers ?? now, compared: numbers !== null });
  };
  // From here a version is sealed: whatever goes wrong before it is switched on, it is revoked, never left ready.
  try {
    const newAnswers = await footballGridVersionAnswers(versionId);
    const guarded = await footballGridSquareJudge(versionId, { ...(await versionChanges(sql, active.id, versionId)), before: readBefore }, newAnswers);
    const doubted: TypedName[] = [];
    numbers = measureNight(typed, before, (name) => {
      const is = guarded(name);
      if (is === false && before(name)) doubted.push(name);
      return is;
    });
    if (doubted.length > 0) {
      const { kept, boards, unread } = await footballGridKeptOnBoards(activeAnswers, newAnswers, doubted);
      console.log(`Read on ${boards} real boards: ${doubted.length} names in doubt, ${kept.size} still accepted on every one${unread > 0 ? `, ${unread} not read (too many boards)` : ''}`);
      numbers = keepNames(numbers, kept);
    }
    const stopped = stopReason(counts, numbers, await languageProblems(sql, label));
    if (stopped) return await refuse(stopped);
    const sizes = new Map((await sql<Array<{ id: string; counts: { players: number; memberships: number } }>>`
      SELECT id, counts FROM football_grid_judge_versions WHERE id IN (${active.id}, ${versionId})`).map((row) => [row.id, row.counts]));
    const grown = (key: 'players' | 'memberships') => Math.max(0, (sizes.get(versionId)?.[key] ?? 0) - (sizes.get(active.id)?.[key] ?? 0));
    const row = withNote({ ...common, status: 'updated', ...measured(numbers), version_label: label, players_added: grown('players'), facts_added: grown('memberships') }, without);
    // Saved in the switch's own transaction: the morning says "updated" exactly when the new answers are in use.
    await activate(sql, label, active.label, (tx) => record(tx, night, row, { ...base, candidate: label, numbers, compared: true }));
    console.log(JSON.stringify({ night, ...row }));
  } catch (error) {
    if (error instanceof ActivationRefused) return await refuse(error.message);
    // Not a check that said no but something that broke: the version goes, and the night fails (the shell records it).
    await revoke(sql, label).catch((revokeError: unknown) => console.error(`Could not revoke ${label}: ${revokeError instanceof Error ? revokeError.message : String(revokeError)}`));
    throw error;
  }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const target = resolvePistasSeedTarget(process.env.DATABASE_URL, args.target);
  if (target.kind === 'production' && !args.allowProduction) throw new Error('Production needs --allow-production (and the owner\'s go-ahead)');
  const sql = postgres(process.env.DATABASE_URL!, { prepare: false, max: 2, idle_timeout: 20, connect_timeout: 30, onnotice: () => {} });
  console.log(`Target: ${target.label}`);
  try {
    if (args.export) await exportContent(sql, args.export, args.candidates);
    else if (args.failed) {
      const failed = { status: 'failed', note: args.failed.slice(0, 500) };
      await sql.begin((tx) => record(tx as unknown as postgres.Sql, args.night!, failed, { kind: 'nightly', base: null, candidate: null, numbers: null, compared: false }));
      await clearLeftovers(sql);
    }
    else await apply(sql, args.apply!, args);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(() => process.exit(0), (error) => {
    console.error(error instanceof Error ? `Error: ${error.message}` : error);
    process.exit(1);
  });
}
