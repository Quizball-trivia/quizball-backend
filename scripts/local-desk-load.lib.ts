import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import {
  HOME_GAMES,
  NEEDS_SEARCH,
  POINTS,
  isHomeGame,
  lettersTrouble,
  seenOf,
  statesOf,
  typedTrouble,
  type CheckRow,
  type HomeGame,
  type HomeQuestion,
  type Point,
} from '../src/modules/harness/harness.home-checks.rules.js';
import type { NewCheck, NewItem } from '../src/modules/harness/harness.home-checks.js';
import {
  buildPlayerPreview,
  checkDetail,
  toDeskCheckState,
  type LocalDeskGameOrDay,
  type PlayerPreviewText,
} from '../src/modules/harness/harness.local-desk.pure.js';
import {
  PROJECT_REFS,
} from '../src/modules/buscaminas/buscaminas.seed.js';
import {
  resolvePistasSeedTarget,
  type PistasSeedTarget,
} from '../src/modules/pistas/pistas.seed.js';

export const ALLOWED_LOAD_TARGETS = ['local', 'staging', 'production'] as const;
export type LocalDeskLoadTarget = (typeof ALLOWED_LOAD_TARGETS)[number];

export const LOCAL_DESK_LOAD_LOCK = 'local-desk-load';
export const LOAD_TOTAL_TIMEOUT_MS = 90_000;
export const UNDO_TOTAL_TIMEOUT_MS = 15_000;
export const PG_TRANSACTION_TIMEOUT_MIN_VERSION = 170000;
/** Single owner-approved allowlist of dedicated production read-only roles. */
export const APPROVED_PROD_READ_ROLES = ['qb_ai_readonly', 'qb_readonly'] as const;
const BY_CODE = 'code';
const BY_PERSON = /^person:/;
const IMPORTED_POINTS: readonly Point[] = ['a', 'b', 'c', 'd', 'e'];
const COUNTRY_ORDER = ['uk', 'es', 'it', 'fr', 'de', 'br', 'tr', 'ge', 'ar', 'pt', 'nl'] as const;
const CORE_COUNTRIES = ['uk', 'es', 'it', 'fr', 'de', 'br', 'tr', 'ge'] as const;
const GAME_ORDER: readonly HomeGame[] = ['moneyDrop', 'careerPath', 'missingXi', 'countdown'];
const DEFAULT_FLOOR = 30;

export interface LoadBundle {
  items: NewItem[];
  checks: NewCheck[];
}

export interface DbQuestionRow extends HomeQuestion {
  type: string;
  eligible: boolean;
}

export interface ExistingItemRow {
  challenge_type: string;
  market: string;
  question_id: string;
  why?: string;
  ready_at: string | null;
  out_at: string | null;
}

export interface ExistingCheckRow {
  challenge_type: string;
  question_id: string;
  point: Point;
  market: string;
  passed: boolean;
  checked_by: string;
  guess: boolean;
  note: string | null;
  url: string | null;
  seen: string;
  checked_at: string;
}

export interface PreparedCardRow {
  challenge_type: HomeGame;
  market: string;
  question_id: string;
  difficulty: 'easy' | 'medium' | 'hard';
  sort_order: number;
  all_passed: boolean;
  has_failed: boolean;
  blocked_reason: string | null;
  blocked_reason_ka: string | null;
  preview_en: PlayerPreviewText;
  preview_ka: PlayerPreviewText;
  proof: { quote: string; sourceTitle: string; sourceUrl: string };
  checks: Array<{ key: Point; state: 'passed' | 'open' | 'failed'; detail: string }>;
  live_for_all: boolean;
}

export interface PreparedSummaryRow {
  market: string;
  game: LocalDeskGameOrDay;
  places: number;
  items_total: number;
  items_ready: number;
  items_open: number;
  items_failed: number;
  items_soft: number;
  items_hard: number;
  days_consecutive: number;
  days_stored: number;
  owner_live: boolean;
}

export interface CountryDayFutureRow {
  game: string;
  market: string;
  day: string;
}

export interface TableLine {
  game: HomeGame;
  market: string;
  items: number;
  allPassed: number;
  open: number;
  failed: number;
}

export interface UndoAddedItem {
  game: HomeGame;
  market: string;
  questionId: string;
  why: string;
  readyAt: string | null;
}

export interface UndoAddedCheck {
  game: HomeGame;
  questionId: string;
  point: Point;
  market: string;
  passed: boolean;
  by: string;
  guess: boolean;
  note: string | null;
  url: string | null;
  seen: string;
}

export interface UndoRecord {
  version: 2;
  createdAt: string;
  loadedAt: string;
  target: LocalDeskLoadTarget;
  counts: {
    items: number;
    checks: number;
    cards: number;
    summaries: number;
  };
  addedItems: UndoAddedItem[];
  addedChecks: UndoAddedCheck[];
  addedCards: PreparedCardRow[];
  addedSummaries: PreparedSummaryRow[];
}

export interface LoadPlan {
  inFile: { items: number; checks: number };
  matchedItems: number;
  missingItems: number;
  itemsToInsert: NewItem[];
  checksToUpsert: NewCheck[];
  checksSkippedOld: number;
  checksSkippedUnknown: number;
  checksSkippedPerson: number;
  codeChecksToUpsert: NewCheck[];
  codeChecksToDelete: Array<{ game: HomeGame; questionId: string }>;
  readyUpdates: Array<{ game: HomeGame; market: string; questionId: string; ready: boolean }>;
  preparedCards: PreparedCardRow[];
  preparedSummaries: PreparedSummaryRow[];
  readyAfter: number;
  table: TableLine[];
  undo: UndoRecord;
}

const preparedCardSchema = z.object({
  challenge_type: z.enum(['moneyDrop', 'careerPath', 'missingXi', 'countdown']),
  market: z.string().regex(/^[a-z]{2,8}$/),
  question_id: z.string().uuid(),
  difficulty: z.enum(['easy', 'medium', 'hard']),
  sort_order: z.number().int(),
  all_passed: z.boolean(),
  has_failed: z.boolean(),
  blocked_reason: z.string().nullable(),
  blocked_reason_ka: z.string().nullable(),
  preview_en: z.record(z.string(), z.unknown()),
  preview_ka: z.record(z.string(), z.unknown()),
  proof: z.object({
    quote: z.string(),
    sourceTitle: z.string(),
    sourceUrl: z.string(),
  }),
  checks: z.array(z.object({
    key: z.enum(POINTS),
    state: z.enum(['passed', 'open', 'failed']),
    detail: z.string(),
  })),
  live_for_all: z.boolean(),
});

const preparedSummarySchema = z.object({
  market: z.string().regex(/^[a-z]{2,8}$/),
  game: z.enum(['moneyDrop', 'careerPath', 'missingXi', 'countdown', 'ticTacToe']),
  places: z.number().int().min(1),
  items_total: z.number().int().min(0),
  items_ready: z.number().int().min(0),
  items_open: z.number().int().min(0),
  items_failed: z.number().int().min(0),
  items_soft: z.number().int().min(0),
  items_hard: z.number().int().min(0),
  days_consecutive: z.number().int().min(0),
  days_stored: z.number().int().min(0),
  owner_live: z.boolean(),
});

export const undoRecordSchema = z.object({
  version: z.literal(2),
  createdAt: z.string().min(1),
  loadedAt: z.string().min(1),
  target: z.enum(ALLOWED_LOAD_TARGETS),
  counts: z.object({
    items: z.number().int().nonnegative(),
    checks: z.number().int().nonnegative(),
    cards: z.number().int().nonnegative(),
    summaries: z.number().int().nonnegative(),
  }).strict(),
  addedItems: z.array(z.object({
    game: z.enum(['moneyDrop', 'careerPath', 'missingXi', 'countdown']),
    market: z.string().regex(/^[a-z]{2,8}$/),
    questionId: z.string().uuid(),
    why: z.string().max(500),
    readyAt: z.string().nullable(),
  }).strict()),
  addedChecks: z.array(z.object({
    game: z.enum(['moneyDrop', 'careerPath', 'missingXi', 'countdown']),
    questionId: z.string().uuid(),
    point: z.enum(POINTS),
    market: z.string().max(8),
    passed: z.boolean(),
    by: z.string().min(1).max(80),
    guess: z.boolean(),
    note: z.string().nullable(),
    url: z.string().nullable(),
    seen: z.string().regex(/^[0-9a-f]{32}$/),
  }).strict()),
  addedCards: z.array(preparedCardSchema),
  addedSummaries: z.array(preparedSummarySchema),
}).strict();

function assertUniqueKeys<T>(label: string, rows: readonly T[], keyOf: (row: T) => string): void {
  const seen = new Set<string>();
  for (const row of rows) {
    const key = keyOf(row);
    if (seen.has(key)) {
      throw new Error(`Invalid undo file: duplicate ${label} key (${key})`);
    }
    seen.add(key);
  }
}

/** Validates undo file schema, manifest totals, and unique primary keys across all 4 tables before use. */
export function validateUndoRecord(raw: unknown): UndoRecord {
  const undo = undoRecordSchema.parse(raw) as UndoRecord;
  const mismatches: string[] = [];
  if (undo.counts.items !== undo.addedItems.length) {
    mismatches.push(`items=${undo.addedItems.length} != counts.items=${undo.counts.items}`);
  }
  if (undo.counts.checks !== undo.addedChecks.length) {
    mismatches.push(`checks=${undo.addedChecks.length} != counts.checks=${undo.counts.checks}`);
  }
  if (undo.counts.cards !== undo.addedCards.length) {
    mismatches.push(`cards=${undo.addedCards.length} != counts.cards=${undo.counts.cards}`);
  }
  if (undo.counts.summaries !== undo.addedSummaries.length) {
    mismatches.push(`summaries=${undo.addedSummaries.length} != counts.summaries=${undo.counts.summaries}`);
  }
  if (mismatches.length > 0) {
    throw new Error(`Invalid undo file: manifest count mismatch (${mismatches.join(', ')})`);
  }
  assertUniqueKeys('item', undo.addedItems, (r) => `${r.game}|${r.market}|${r.questionId}`);
  assertUniqueKeys('check', undo.addedChecks, (r) => `${r.game}|${r.questionId}|${r.point}|${r.market}`);
  assertUniqueKeys('card', undo.addedCards, (r) => `${r.market}|${r.challenge_type}|${r.question_id}`);
  assertUniqueKeys('summary', undo.addedSummaries, (r) => `${r.market}|${r.game}`);
  return undo;
}

const SUPABASE_POOLER_HOST = /^[a-z0-9-]+\.pooler\.supabase\.com$/;
const SUPABASE_DIRECT_HOST = /^db\.([a-z0-9]+)\.supabase\.co$/;

export function isApprovedProdReadRole(roleName: string): boolean {
  return (APPROVED_PROD_READ_ROLES as readonly string[]).includes(roleName);
}

export function parseServerVersionNum(raw: string | number | undefined): number {
  const parsed = typeof raw === 'number' ? raw : Number.parseInt(String(raw ?? ''), 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`Unable to parse PostgreSQL server_version_num: ${String(raw)}`);
  }
  return parsed;
}

export function supportsTransactionTimeout(serverVersionNum: number): boolean {
  return serverVersionNum >= PG_TRANSACTION_TIMEOUT_MIN_VERSION;
}

/**
 * Validates the dedicated production read-only connection string (`PROD_READ_URL`) for dry runs.
 * - Never falls back to `DATABASE_URL`.
 * - Allows ONLY roles listed in `APPROVED_PROD_READ_ROLES` (refuses `postgres.<ref>` and any other role).
 * - Requires the exact production Supabase project ref (`lfbwhxvwubzeqkztghok`).
 * - Refuses `PGOPTIONS` and any URL query parameters other than `sslmode`.
 */
export function assertProductionReadTarget(
  readDatabaseUrl: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): { kind: 'production'; label: string; expectedRole: string } {
  if (env.PGOPTIONS?.trim()) {
    throw new Error('PGOPTIONS must not be set: never alter database session settings');
  }
  if (!readDatabaseUrl?.trim()) {
    throw new Error(
      'Production dry runs require PROD_READ_URL (the dedicated read-only login); refusing to fall back to DATABASE_URL',
    );
  }
  let url: URL;
  try {
    url = new URL(readDatabaseUrl);
  } catch {
    throw new Error('PROD_READ_URL is not a valid URL');
  }
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
    throw new Error('PROD_READ_URL must be a postgres:// URL');
  }
  const extra = [...url.searchParams.keys()].filter((key) => key !== 'sslmode');
  if (extra.length > 0) {
    throw new Error(`PROD_READ_URL may not carry connection parameters (${extra.join(', ')}); only sslmode is allowed`);
  }

  const username = decodeURIComponent(url.username);
  if (!username) {
    throw new Error('PROD_READ_URL must include an approved read-only database username');
  }

  const expectedRef = PROJECT_REFS.production;
  let ref: string | null = null;
  let roleBase: string | null = null;
  if (SUPABASE_POOLER_HOST.test(url.hostname)) {
    const m = username.match(/^([a-z0-9_]+)\.([a-z0-9]+)$/i);
    roleBase = m?.[1] ?? null;
    ref = m?.[2] ?? null;
  } else {
    const hostRef = url.hostname.match(SUPABASE_DIRECT_HOST)?.[1] ?? null;
    const dotMatch = username.match(/^([a-z0-9_]+)\.([a-z0-9]+)$/i);
    if (hostRef) {
      if (dotMatch) {
        if (dotMatch[2] === hostRef) {
          roleBase = dotMatch[1] ?? null;
          ref = hostRef;
        }
      } else {
        roleBase = username;
        ref = hostRef;
      }
    }
  }
  if (ref !== expectedRef) {
    const where = ref ? `Supabase project ${ref}` : `host ${url.hostname}`;
    throw new Error(
      `--target production dry run expects Supabase project ${expectedRef} in PROD_READ_URL, got ${where}`,
    );
  }
  if (!roleBase || !isApprovedProdReadRole(roleBase)) {
    throw new Error(
      `Refusing unapproved role "${roleBase ?? username}" in PROD_READ_URL; allowed production read-only roles: ${APPROVED_PROD_READ_ROLES.join(', ')}`,
    );
  }

  const rawPort = url.port || env.PGPORT || '5432';
  const port = Number.parseInt(rawPort, 10);
  if (port !== 5432 && port !== 6543) {
    throw new Error(`PROD_READ_URL must use port 5432 or 6543, got port ${rawPort}`);
  }

  return {
    kind: 'production',
    label: `production read-only (${roleBase}, Supabase project ${expectedRef})`,
    expectedRole: roleBase,
  };
}

/**
 * Selects the connection URL and validates target rules:
 * - `--target production` WITHOUT `--write`: uses ONLY `PROD_READ_URL` (dedicated read-only login, no fallback).
 * - `--target production --write`, `staging`, or `local`: uses `DATABASE_URL` on port 5432 (`assertLoadTarget`).
 */
export function resolveScriptConnection(params: {
  wantedTarget: string | undefined;
  write: boolean;
  env?: NodeJS.ProcessEnv;
}): { url: string; target: { kind: LocalDeskLoadTarget; label: string }; envVar: 'PROD_READ_URL' | 'DATABASE_URL' } {
  const env = params.env ?? process.env;
  if (!params.wantedTarget || !ALLOWED_LOAD_TARGETS.includes(params.wantedTarget as LocalDeskLoadTarget)) {
    throw new Error('--target must be local, staging, or production');
  }
  if (params.wantedTarget === 'production' && !params.write) {
    const target = assertProductionReadTarget(env.PROD_READ_URL, env);
    return { url: env.PROD_READ_URL!, target, envVar: 'PROD_READ_URL' };
  }
  const target = assertLoadTarget(env.DATABASE_URL, params.wantedTarget, env);
  return { url: env.DATABASE_URL!, target, envVar: 'DATABASE_URL' };
}

/** Converts a Postgres 42501 permission or row-security error into a clear fail-closed message. */
export function wrapReadOnlyPermissionError(err: unknown, targetKind: LocalDeskLoadTarget, write: boolean): Error {
  const e = err as { code?: string; message?: string } | null;
  if (e?.code === '42501') {
    const msg = e.message ?? 'permission denied';
    if (/row-level security/i.test(msg)) {
      return new Error(
        write
          ? `${targetKind} write login cannot see all rows because row-level security applies (${msg}); refusing to proceed with partial visibility.`
          : `${targetKind} read-only login cannot see all rows because row-level security applies (${msg}). Empty answers must not count as free; do not grant BYPASSRLS or switch to the main login — ask the owner to review table visibility.`,
      );
    }
    if (!write) {
      return new Error(
        `${targetKind} read-only login lacks read permission (${msg}). Ask the owner to grant reading on the required schema/tables; do not switch to the main login.`,
      );
    }
  }
  return err instanceof Error ? err : new Error(String(err));
}

/**
 * Validates target (`local`, `staging`, or `production`) via `resolvePistasSeedTarget`
 * (checks exact Supabase project ref on pooler/direct host, refuses extra URL params)
 * and enforces the 5432 session pooler. Refuses port 6543 (transaction pooler) and PGOPTIONS.
 */
export function assertLoadTarget(
  databaseUrl: string | undefined,
  wantedTarget: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): { kind: LocalDeskLoadTarget; label: string } {
  if (env.PGOPTIONS?.trim()) {
    throw new Error('PGOPTIONS must not be set: never alter database session settings');
  }
  if (!wantedTarget || !ALLOWED_LOAD_TARGETS.includes(wantedTarget as LocalDeskLoadTarget)) {
    throw new Error('--target must be local, staging, or production');
  }
  const target = resolvePistasSeedTarget(databaseUrl, wantedTarget as PistasSeedTarget);
  const parsed = new URL(databaseUrl!);
  const rawPort = parsed.port || env.PGPORT || '5432';
  const port = Number.parseInt(rawPort, 10);
  if (port === 6543) {
    throw new Error('Refusing port 6543 transaction pooler; use the 5432 session pooler');
  }
  if (target.kind !== 'local' && port !== 5432) {
    throw new Error(`--target ${target.kind} requires port 5432 (session pooler or direct), got port ${rawPort}`);
  }
  return { kind: target.kind as LocalDeskLoadTarget, label: target.label };
}

/**
 * Guard for `--write`: on `production`, `--expect-items <N>`, `--expect-checks <N>`, and
 * `--expect-cards <N>` are all mandatory and must match the exact dry-run totals before any
 * row or undo file is written. On `local` / `staging`, each is optional but strictly checked when given.
 */
export function assertExpectedTotals(params: {
  target: LocalDeskLoadTarget;
  write: boolean;
  plannedItems: number;
  plannedChecks: number;
  plannedCards: number;
  expectItemsRaw: string | undefined;
  expectChecksRaw: string | undefined;
  expectCardsRaw: string | undefined;
}): void {
  const { target, write } = params;
  if (!write) return;
  const checks: Array<{ flag: string; label: string; planned: number; raw: string | undefined }> = [
    { flag: '--expect-items', label: 'items', planned: params.plannedItems, raw: params.expectItemsRaw },
    { flag: '--expect-checks', label: 'checks', planned: params.plannedChecks, raw: params.expectChecksRaw },
    { flag: '--expect-cards', label: 'cards', planned: params.plannedCards, raw: params.expectCardsRaw },
  ];
  for (const c of checks) {
    if (c.raw === undefined) {
      if (target === 'production') {
        throw new Error(
          `--target production --write requires ${c.flag} <N> matching the dry-run count (planned ${c.planned} ${c.label})`,
        );
      }
      continue;
    }
    if (!/^\d+$/.test(c.raw)) {
      throw new Error(`${c.flag} must be a non-negative integer, got "${c.raw}"`);
    }
    const expected = Number.parseInt(c.raw, 10);
    if (expected !== c.planned) {
      throw new Error(
        `Refusing write: planned ${c.planned} ${c.label}, but ${c.flag} was ${expected}; re-run dry run first`,
      );
    }
  }
}

/** RFC-4180 CSV parser supporting quoted fields, escaped quotes, and embedded newlines. */
export function parseCsv(text: string): Array<Record<string, string>> {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"' && text[i + 1] === '"') {
        field += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\n') {
      row.push(field.replace(/\r$/, ''));
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field.replace(/\r$/, ''));
    rows.push(row);
  }
  const header = rows.shift();
  if (!header || header.length === 0) return [];
  return rows
    .filter((r) => r.length >= header.length && r.some((cell) => cell.length > 0))
    .map((r) => Object.fromEntries(header.map((col, idx) => [col, r[idx] ?? ''])));
}

interface HomeEntryRaw {
  type: string;
  market: string;
  id: string;
  why: string;
}

interface CheckEntryRaw {
  game: string;
  country: string;
  id: string;
  why?: Record<string, string>;
}

interface StampEntryRaw {
  blind?: Array<[string, ...unknown[]]>;
}

interface SnapshotEntryRaw {
  q?: { id?: string; difficulty?: string; prompt?: Record<string, string> | null };
  payload?: Record<string, unknown>;
}

function readJsonFile<T>(filePath: string): T {
  return JSON.parse(readFileSync(filePath, 'utf8')) as T;
}

function attributionFor(
  game: HomeGame,
  point: Point,
  id: string,
  stamps: Record<string, StampEntryRaw>,
  gpt: Record<string, unknown>,
): [string, string] {
  switch (point) {
    case 'a':
      return game === 'moneyDrop'
        ? ['question line', 'a sentence of a page, found there by code']
        : ['script: football database', game === 'careerPath' ? 'his career table, every club' : 'the starting eleven of that very match'];
    case 'b': {
      if (game === 'moneyDrop') {
        const blind = [...new Set((stamps[id]?.blind ?? []).map((b) => String(b[0])))];
        const maker = blind.join(', ') || (Object.hasOwn(gpt, id) ? 'gpt' : 'objection');
        return [`blind readers: ${maker}`, 'solved this text without our answer'];
      }
      if (game === 'countdown') return ['claude and gemini', 'each worked out the list'];
      return ['script: football database', 'compared club by club, man by man'];
    }
    case 'c':
      return ['claude: read one by one', ''];
    case 'd':
      return ['script: repeats', ''];
    case 'e':
      return ['players', '20 or more real answers'];
    default:
      throw new Error(`Unexpected imported point ${point}`);
  }
}

/**
 * Builds the validated load bundle directly from `<dir>/check-table.csv` and `<dir>/home/`.
 * Never logs question text.
 */
export function loadBundleFromDir(dir: string): LoadBundle {
  const csvPath = path.join(dir, 'check-table.csv');
  const homeDir = path.join(dir, 'home');
  const csvRows = parseCsv(readFileSync(csvPath, 'utf8'));
  if (csvRows.length === 0) throw new Error('check-table.csv has no rows');

  const homeRaw = readJsonFile<HomeEntryRaw[]>(path.join(homeDir, 'home.json'));
  const homeByKey = new Map<string, HomeEntryRaw>();
  for (const h of homeRaw) homeByKey.set(`${h.type}|${h.market}|${h.id}`, h);

  const checkRaw = readJsonFile<CheckEntryRaw[]>(path.join(homeDir, 'check.json'));
  const whyByKey = new Map<string, Record<string, string>>();
  for (const c of checkRaw) {
    if (c.why) whyByKey.set(`${c.game}|${c.country}|${c.id}`, c.why);
  }

  const stamps = readJsonFile<Record<string, StampEntryRaw>>(path.join(homeDir, 'stamps.json'));
  const gpt = readJsonFile<Record<string, unknown>>(path.join(homeDir, 'gpt', 'second.json'));

  const snapshots = new Map<string, HomeQuestion>();
  const snapshotFiles = readdirSync(homeDir).filter((f) => /^(rows|part).*\.json$/.test(f)).sort();
  for (const file of snapshotFiles) {
    const rawText = readFileSync(path.join(homeDir, file), 'utf8').trim();
    if (!rawText) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      continue;
    }
    if (!Array.isArray(parsed)) continue;
    for (const entry of parsed as SnapshotEntryRaw[]) {
      if (entry?.q?.id && entry.payload) {
        snapshots.set(entry.q.id, {
          id: entry.q.id,
          difficulty: String(entry.q.difficulty ?? ''),
          prompt: entry.q.prompt ?? null,
          payload: entry.payload,
        });
      }
    }
  }

  const items: NewItem[] = [];
  const itemKeys = new Set<string>();
  const checks: NewCheck[] = [];
  const checkKeys = new Set<string>();
  const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  for (const row of csvRows) {
    const game = row.game?.trim() ?? '';
    const market = row.country?.trim() ?? '';
    const questionId = row.id?.trim() ?? '';
    if (!isHomeGame(game)) throw new Error(`Unknown game in check-table.csv: ${game}`);
    if (!/^[a-z]{2,8}$/.test(market)) throw new Error(`Invalid market in check-table.csv: ${market}`);
    if (!uuidRe.test(questionId)) throw new Error(`Invalid question id in check-table.csv: ${questionId}`);

    const itemKey = `${game}|${market}|${questionId}`;
    if (itemKeys.has(itemKey)) throw new Error(`Duplicate item in check-table.csv: ${itemKey}`);
    itemKeys.add(itemKey);

    const homeEntry = homeByKey.get(itemKey);
    if (!homeEntry || !homeEntry.why?.trim()) {
      throw new Error(`Item in check-table.csv missing from home/home.json: ${itemKey}`);
    }
    items.push({ game, market, questionId, why: homeEntry.why.trim().slice(0, 500) });

    const snap = snapshots.get(questionId);
    if (!snap) throw new Error(`Question snapshot missing in home/rows*.json for ${questionId}`);

    const pointReasons = whyByKey.get(itemKey) ?? {};
    for (const point of IMPORTED_POINTS) {
      if (!(HOME_GAMES[game].points as readonly Point[]).includes(point)) continue;
      const verdict = row[point]?.trim() ?? 'not done';
      if (verdict === 'not done') continue;
      if (verdict !== 'passed' && verdict !== 'failed') {
        throw new Error(`Invalid verdict for ${itemKey} point ${point}: ${verdict}`);
      }
      const checkMarket = point === 'c' ? market : '';
      const checkKey = `${game}|${questionId}|${point}|${checkMarket}`;
      if (checkKeys.has(checkKey)) continue;
      checkKeys.add(checkKey);

      const seen = seenOf(point, snap);
      if (!seen) throw new Error(`Could not compute seen hash for ${questionId} point ${point}`);

      const passed = verdict === 'passed';
      const [who, how] = attributionFor(game, point, questionId, stamps, gpt);
      const rawNote = passed ? how : (pointReasons[point] ?? row.note ?? '');
      const note = rawNote.trim().slice(0, 500) || null;
      if (passed && point === 'a' && !note) {
        throw new Error(`Point a passed without proof note for ${questionId}`);
      }
      checks.push({
        game,
        questionId,
        point,
        ...(point === 'c' ? { market } : {}),
        passed,
        by: who.slice(0, 80),
        note,
        seen,
      });
    }
  }

  return { items, checks };
}

const itemKeyOf = (game: string, market: string, questionId: string) => `${game}|${market}|${questionId}`;
const checkKeyOf = (game: string, questionId: string, point: Point, market: string) =>
  `${game}|${questionId}|${point}|${market}`;

function rankGame(g: HomeGame): number {
  const idx = GAME_ORDER.indexOf(g);
  return idx >= 0 ? idx : 99;
}

function rankMarket(m: string): number {
  const idx = COUNTRY_ORDER.indexOf(m as (typeof COUNTRY_ORDER)[number]);
  return idx >= 0 ? idx : 99;
}

/** Pure: consecutive days starting from tomorrow (tomorrow missing -> 0 consecutive days). */
export function consecutiveDaysFromTomorrow(days: readonly string[], todayIso: string): number {
  const tomorrowMs = Date.parse(`${todayIso}T00:00:00Z`) + 86_400_000;
  const set = new Set(days);
  let count = 0;
  while (true) {
    const expected = new Date(tomorrowMs + count * 86_400_000).toISOString().slice(0, 10);
    if (!set.has(expected)) break;
    count += 1;
  }
  return count;
}

/**
 * Pure planner shared by dry-run (READ ONLY) and --write so printed numbers always match
 * what --write commits and what --back rolls back. Also builds prepared `local_desk_cards`
 * and `local_desk_summaries` so GET /local-desk runs in <= 10 ms without heavy computation.
 */
export function planLocalDeskLoad(params: {
  target: LocalDeskLoadTarget;
  bundle: LoadBundle;
  dbQuestions: ReadonlyMap<string, DbQuestionRow>;
  existingItems: readonly ExistingItemRow[];
  existingChecks: readonly ExistingCheckRow[];
  futureCountryDays?: readonly CountryDayFutureRow[];
  existingCardKeys?: ReadonlySet<string>;
  existingSummaryKeys?: ReadonlySet<string>;
  floor?: number;
  nowIso?: string;
}): LoadPlan {
  const { target, bundle, dbQuestions, existingItems, existingChecks } = params;
  const nowIso = params.nowIso ?? new Date().toISOString();
  const todayIso = nowIso.slice(0, 10);
  const floor = params.floor ?? DEFAULT_FLOOR;
  const existingCardKeys = params.existingCardKeys ?? new Set<string>();
  const existingSummaryKeys = params.existingSummaryKeys ?? new Set<string>();

  const existingItemMap = new Map<string, ExistingItemRow>();
  for (const row of existingItems) {
    existingItemMap.set(itemKeyOf(row.challenge_type, row.market, row.question_id), row);
  }

  const existingCheckMap = new Map<string, ExistingCheckRow>();
  for (const row of existingChecks) {
    existingCheckMap.set(checkKeyOf(row.challenge_type, row.question_id, row.point, row.market), row);
  }

  const itemsToInsert: NewItem[] = [];
  let matchedItems = 0;
  let missingItems = 0;
  const seenIncomingItem = new Set<string>();

  for (const item of bundle.items) {
    if (!isHomeGame(item.game)) throw new Error(`Invalid home game: ${item.game}`);
    const q = dbQuestions.get(item.questionId);
    if (!q || q.type !== HOME_GAMES[item.game].questionType) {
      missingItems += 1;
      continue;
    }
    matchedItems += 1;
    const key = itemKeyOf(item.game, item.market, item.questionId);
    if (seenIncomingItem.has(key) || existingItemMap.has(key)) continue;
    seenIncomingItem.add(key);
    itemsToInsert.push(item);
  }

  const importedDedup = new Map<string, NewCheck>();
  let checksSkippedOld = 0;
  let checksSkippedUnknown = 0;
  let checksSkippedPerson = 0;

  for (const c of bundle.checks) {
    if (!isHomeGame(c.game)) continue;
    const q = dbQuestions.get(c.questionId);
    if (!q || !q.eligible) {
      checksSkippedUnknown += 1;
      continue;
    }
    if (seenOf(c.point, q) !== c.seen) {
      checksSkippedOld += 1;
      continue;
    }
    const market = c.point === 'c' ? (c.market ?? '') : '';
    const key = checkKeyOf(c.game, c.questionId, c.point, market);
    const prev = existingCheckMap.get(key);
    if (prev && BY_PERSON.test(prev.checked_by) && prev.seen === c.seen) {
      checksSkippedPerson += 1;
      continue;
    }
    importedDedup.set(key, c);
  }
  const checksToUpsert = [...importedDedup.values()];

  const activeItems: Array<{
    game: HomeGame;
    market: string;
    questionId: string;
    why: string;
    readyBefore: boolean;
    existed: boolean;
    readyAtBefore: string | null;
  }> = [];
  for (const row of existingItems) {
    if (row.out_at !== null || !isHomeGame(row.challenge_type)) continue;
    const q = dbQuestions.get(row.question_id);
    if (!q || !q.eligible) continue;
    activeItems.push({
      game: row.challenge_type,
      market: row.market,
      questionId: row.question_id,
      why: row.why ?? '',
      readyBefore: row.ready_at !== null,
      existed: true,
      readyAtBefore: row.ready_at,
    });
  }
  for (const item of itemsToInsert) {
    const game = item.game as HomeGame;
    const q = dbQuestions.get(item.questionId);
    if (!q || !q.eligible) continue;
    activeItems.push({
      game,
      market: item.market,
      questionId: item.questionId,
      why: item.why,
      readyBefore: false,
      existed: false,
      readyAtBefore: null,
    });
  }

  const mergedChecks = new Map<string, CheckRow & { url: string | null }>();
  for (const [k, row] of existingCheckMap) {
    mergedChecks.set(k, {
      point: row.point,
      market: row.market,
      passed: row.passed,
      guess: row.guess,
      seen: row.seen,
      note: row.note,
      checked_by: row.checked_by,
      url: row.url,
    });
  }
  for (const [k, c] of importedDedup) {
    mergedChecks.set(k, {
      point: c.point,
      market: c.point === 'c' ? (c.market ?? '') : '',
      passed: c.passed,
      guess: c.guess ?? false,
      seen: c.seen,
      note: c.note?.trim().slice(0, 600) || null,
      checked_by: c.by,
      url: c.url ?? null,
    });
  }

  const codeChecksToUpsert: NewCheck[] = [];
  const codeChecksToDelete: Array<{ game: HomeGame; questionId: string }> = [];
  const oncePairs = new Map<string, { game: HomeGame; question: HomeQuestion }>();
  for (const item of activeItems) {
    const pairKey = `${item.game}|${item.questionId}`;
    if (!oncePairs.has(pairKey)) {
      oncePairs.set(pairKey, { game: item.game, question: dbQuestions.get(item.questionId)! });
    }
  }

  for (const { game, question } of oncePairs.values()) {
    for (const [point, trouble] of [['f', lettersTrouble], ['g', typedTrouble]] as const) {
      if (!(HOME_GAMES[game].points as readonly Point[]).includes(point)) continue;
      const seen = seenOf(point, question);
      if (!seen) continue;
      const key = checkKeyOf(game, question.id, point, '');
      const kept = mergedChecks.get(key);
      if (kept && kept.seen === seen && (BY_PERSON.test(kept.checked_by) || kept.checked_by === BY_CODE)) {
        continue;
      }
      const found = trouble(question);
      if (found.length > 0) {
        const nc: NewCheck = {
          game,
          questionId: question.id,
          point,
          passed: false,
          by: BY_CODE,
          note: found.slice(0, 8).join('; ').slice(0, 600),
          seen,
        };
        codeChecksToUpsert.push(nc);
        mergedChecks.set(key, {
          point,
          market: '',
          passed: false,
          guess: false,
          seen,
          note: nc.note ?? null,
          checked_by: BY_CODE,
          url: null,
        });
      } else if (point === 'g' && NEEDS_SEARCH.has(game)) {
        if (!kept || kept.seen !== seen) {
          if (kept && !kept.passed && kept.checked_by === BY_CODE) {
            codeChecksToDelete.push({ game, questionId: question.id });
            mergedChecks.delete(key);
          }
        }
      } else {
        const nc: NewCheck = { game, questionId: question.id, point, passed: true, by: BY_CODE, seen };
        codeChecksToUpsert.push(nc);
        mergedChecks.set(key, {
          point,
          market: '',
          passed: true,
          guess: false,
          seen,
          note: null,
          checked_by: BY_CODE,
          url: null,
        });
      }
    }
  }

  const checksByPair = new Map<string, Array<CheckRow & { url: string | null }>>();
  for (const [key, row] of mergedChecks) {
    const [game, questionId] = key.split('|');
    const pairKey = `${game}|${questionId}`;
    const list = checksByPair.get(pairKey);
    if (list) list.push(row);
    else checksByPair.set(pairKey, [row]);
  }

  const readyUpdates: Array<{ game: HomeGame; market: string; questionId: string; ready: boolean }> = [];
  const tableMap = new Map<string, TableLine>();
  const summaryAcc = new Map<string, { game: HomeGame; market: string; total: number; ready: number; open: number; failed: number; soft: number; hard: number }>();
  const preparedCards: PreparedCardRow[] = [];
  let readyAfter = 0;

  // Deterministic order: open first (no failed checks), then failed, then ready; by game & questionId
  const cardSortRank = (allPassed: boolean, hasFailed: boolean) => (allPassed ? 2 : hasFailed ? 1 : 0);

  const rawCards: Array<PreparedCardRow & { _rank: number }> = [];
  for (const item of activeItems) {
    const q = dbQuestions.get(item.questionId)!;
    const itemChecks = checksByPair.get(`${item.game}|${item.questionId}`) ?? [];
    const states = statesOf(item.game, item.market, q, itemChecks);
    const isReady = states.every((s) => s.state === 'passed');
    const failedPoints = states.filter((s) => s.state === 'failed');
    const hasFailed = failedPoints.length > 0;
    if (isReady) readyAfter += 1;

    if (item.readyBefore !== isReady) {
      readyUpdates.push({ game: item.game, market: item.market, questionId: item.questionId, ready: isReady });
    }

    const lineKey = `${item.game}|${item.market}`;
    const line = tableMap.get(lineKey) ?? {
      game: item.game,
      market: item.market,
      items: 0,
      allPassed: 0,
      open: 0,
      failed: 0,
    };
    line.items += 1;
    if (isReady) line.allPassed += 1;
    else if (hasFailed) line.failed += 1;
    else line.open += 1;
    tableMap.set(lineKey, line);

    const acc = summaryAcc.get(lineKey) ?? {
      game: item.game,
      market: item.market,
      total: 0,
      ready: 0,
      open: 0,
      failed: 0,
      soft: 0,
      hard: 0,
    };
    acc.total += 1;
    if (isReady) acc.ready += 1;
    else if (hasFailed) acc.failed += 1;
    else acc.open += 1;
    if (!hasFailed) {
      if (q.difficulty === 'hard') acc.hard += 1;
      else acc.soft += 1;
    }
    summaryAcc.set(lineKey, acc);

    // L5: only attach proof matching current seenOf('a', q)
    const currentSourceSeen = seenOf('a', q);
    const sourceRow = currentSourceSeen
      ? itemChecks.find((c) => c.point === 'a' && c.passed && c.seen === currentSourceSeen)
      : undefined;
    let sourceHost = 'Local check record';
    if (sourceRow?.url) {
      try {
        sourceHost = new URL(sourceRow.url).hostname;
      } catch {
        sourceHost = 'Source page';
      }
    }

    const level: 'easy' | 'medium' | 'hard' =
      q.difficulty === 'easy' || q.difficulty === 'hard' ? q.difficulty : 'medium';

    rawCards.push({
      challenge_type: item.game,
      market: item.market,
      question_id: item.questionId,
      difficulty: level,
      sort_order: 0,
      all_passed: isReady,
      has_failed: hasFailed,
      blocked_reason: hasFailed
        ? `Failed automatic check (${failedPoints.map((p) => p.point).join(', ')}): ${failedPoints.map((p) => p.note || 'failed').join('; ')}`
        : null,
      blocked_reason_ka: hasFailed
        ? `ავტომატური შემოწმება ჩავარდა (${failedPoints.map((p) => p.point).join(', ')})`
        : null,
      preview_en: buildPlayerPreview(q, 'en'),
      preview_ka: buildPlayerPreview(q, 'ka'),
      proof: sourceRow
        ? { quote: sourceRow.note?.trim() || item.why, sourceTitle: sourceHost, sourceUrl: sourceRow.url ?? '' }
        : { quote: item.why, sourceTitle: 'Local tag (source check not done yet)', sourceUrl: '' },
      checks: states.map((s) => ({
        key: s.point,
        state: toDeskCheckState(s.state),
        detail: checkDetail(s.point, s.state, s.guess, s.note, s.by),
      })),
      live_for_all: q.eligible,
      _rank: cardSortRank(isReady, hasFailed),
    });
  }

  rawCards.sort(
    (a, b) =>
      a.market.localeCompare(b.market) ||
      a._rank - b._rank ||
      rankGame(a.challenge_type) - rankGame(b.challenge_type) ||
      a.question_id.localeCompare(b.question_id),
  );
  const perMarketIdx = new Map<string, number>();
  for (const { _rank: _, ...card } of rawCards) {
    const idx = (perMarketIdx.get(card.market) ?? 0) + 1;
    perMarketIdx.set(card.market, idx);
    preparedCards.push({ ...card, sort_order: idx });
  }

  // Build prepared per-(market, game) inventory summaries (shortages are NEVER stored; computed on read)
  const allMarkets = new Set<string>([...CORE_COUNTRIES, ...[...summaryAcc.values()].map((a) => a.market)]);
  const preparedSummaries: PreparedSummaryRow[] = [];
  for (const market of allMarkets) {
    for (const game of GAME_ORDER) {
      const acc = summaryAcc.get(`${game}|${market}`);
      preparedSummaries.push({
        market,
        game,
        places: 1,
        items_total: acc?.total ?? 0,
        items_ready: acc?.ready ?? 0,
        items_open: acc?.open ?? 0,
        items_failed: acc?.failed ?? 0,
        items_soft: acc?.soft ?? 0,
        items_hard: acc?.hard ?? 0,
        days_consecutive: 0,
        days_stored: 0,
        owner_live: false,
      });
    }
    // Tic Tac Toe whole-day coverage: tomorrow missing = missing!
    const tttDays = (params.futureCountryDays ?? [])
      .filter((d) => d.game === 'grid-daily' && d.market === market)
      .map((d) => d.day);
    const consec = consecutiveDaysFromTomorrow(tttDays, todayIso);
    preparedSummaries.push({
      market,
      game: 'ticTacToe',
      places: 1,
      items_total: tttDays.length,
      items_ready: tttDays.length,
      items_open: 0,
      items_failed: 0,
      items_soft: tttDays.length,
      items_hard: 0,
      days_consecutive: Math.min(floor, consec),
      days_stored: tttDays.length,
      owner_live: false,
    });
  }

  const readySet = new Set(
    readyUpdates.filter((r) => r.ready).map((r) => `${r.game}|${r.market}|${r.questionId}`),
  );
  // Final deduplicated check rows: codeChecksToUpsert override checksToUpsert on the same key.
  const finalCheckMap = new Map<string, UndoRecord['addedChecks'][number]>();
  for (const c of [...checksToUpsert, ...codeChecksToUpsert]) {
    const market = c.point === 'c' ? (c.market ?? '') : '';
    const key = checkKeyOf(c.game, c.questionId, c.point, market);
    finalCheckMap.set(key, {
      game: c.game as HomeGame,
      questionId: c.questionId,
      point: c.point,
      market,
      passed: c.passed,
      by: c.by,
      guess: c.guess ?? false,
      note: c.note?.trim().slice(0, 600) || null,
      url: c.url ?? null,
      seen: c.seen,
    });
  }
  for (const del of codeChecksToDelete) {
    finalCheckMap.delete(checkKeyOf(del.game, del.questionId, 'g', ''));
  }
  const addedChecks: UndoRecord['addedChecks'] = [];
  for (const [key, row] of finalCheckMap) {
    if (!existingCheckMap.has(key)) addedChecks.push(row);
  }

  const addedCards = preparedCards.filter(
    (c) => !existingCardKeys.has(`${c.market}|${c.challenge_type}|${c.question_id}`),
  );
  const addedSummaries = preparedSummaries.filter(
    (s) => !existingSummaryKeys.has(`${s.market}|${s.game}`),
  );

  const table = [...tableMap.values()].sort(
    (a, b) => rankGame(a.game) - rankGame(b.game) || rankMarket(a.market) - rankMarket(b.market) || a.market.localeCompare(b.market),
  );

  return {
    inFile: { items: bundle.items.length, checks: bundle.checks.length },
    matchedItems,
    missingItems,
    itemsToInsert,
    checksToUpsert,
    checksSkippedOld,
    checksSkippedUnknown,
    checksSkippedPerson,
    codeChecksToUpsert,
    codeChecksToDelete,
    readyUpdates,
    preparedCards,
    preparedSummaries,
    readyAfter,
    table,
    undo: {
      version: 2,
      createdAt: nowIso,
      loadedAt: nowIso,
      target,
      counts: {
        items: itemsToInsert.length,
        checks: addedChecks.length,
        cards: addedCards.length,
        summaries: addedSummaries.length,
      },
      addedItems: itemsToInsert.map((i) => ({
        game: i.game as HomeGame,
        market: i.market,
        questionId: i.questionId,
        why: i.why.slice(0, 500),
        readyAt: readySet.has(`${i.game}|${i.market}|${i.questionId}`) ? nowIso : null,
      })),
      addedChecks,
      addedCards,
      addedSummaries,
    },
  };
}

/** Formats the per-(game, country) counts table. Prints counts only, never question text. */
export function formatTable(lines: readonly TableLine[]): string {
  const out: string[] = [
    '| Game | Country | Items | All passed | Open | Failed |',
    '|---|---|---|---|---|---|',
  ];
  const byGame = new Map<HomeGame, TableLine[]>();
  for (const line of lines) {
    const arr = byGame.get(line.game);
    if (arr) arr.push(line);
    else byGame.set(line.game, [line]);
  }
  let grandItems = 0;
  let grandPassed = 0;
  let grandOpen = 0;
  let grandFailed = 0;

  for (const game of GAME_ORDER) {
    const rows = byGame.get(game);
    if (!rows || rows.length === 0) continue;
    let gItems = 0;
    let gPassed = 0;
    let gOpen = 0;
    let gFailed = 0;
    for (const r of rows) {
      out.push(`| ${HOME_GAMES[r.game].name} | ${r.market} | ${r.items} | ${r.allPassed} | ${r.open} | ${r.failed} |`);
      gItems += r.items;
      gPassed += r.allPassed;
      gOpen += r.open;
      gFailed += r.failed;
    }
    out.push(`| **${HOME_GAMES[game].name}** | **all** | ${gItems} | ${gPassed} | ${gOpen} | ${gFailed} |`);
    grandItems += gItems;
    grandPassed += gPassed;
    grandOpen += gOpen;
    grandFailed += gFailed;
  }
  out.push(`| **Total** | **all** | ${grandItems} | ${grandPassed} | ${grandOpen} | ${grandFailed} |`);
  return out.join('\n');
}
