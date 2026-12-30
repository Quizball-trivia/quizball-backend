import type { sql } from '../../db/index.js';
import { questionPayloadSchema } from '../questions/questions.schemas.js';
import { ROOM_LOCALES } from '../room/room.types.js';
import { pacer } from './harness.days.facts.js';

// 12-language checks and low-stock alarms for Missing XI and Pass Chain (daily-challenges pools that do not use the
// daily-types draft line). Pure checks inspect ONLY the exact player-facing i18n fields rendered by gameplay
// (daily-challenges.service.ts); DB reads fetch lightweight IDs first, then read payloads in small pages and yield
// with `pacer()` so a game server never runs this work for more than 10 ms at a stretch.

type Db = typeof sql;
type Runner = <T>(fn: (tx: Db) => Promise<T>) => Promise<T>;
type J = Record<string, unknown>;
const obj = (v: unknown): J => (v && typeof v === 'object' && !Array.isArray(v) ? (v as J) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const hasText = (v: unknown): boolean => typeof v === 'string' && v.trim() !== '';

/** Payloads read per page; keeps each query and JSONB parse batch tiny on game servers. */
export const DAILY_POOL_PAGE_SIZE = 25;
/** Cooperative yield threshold (ms); strictly below 10 ms so the event loop is never held up. */
export const DAILY_POOL_SLICE_MS = 6;

/** Pure: languages missing from a single localized text object. Empty object -> all 12 missing unless `optional` is true. */
export function missingLocales(text: unknown, optional = false): string[] {
  const map = obj(text);
  const any = Object.values(map).some(hasText);
  if (!any) return optional ? [] : [...ROOM_LOCALES];
  return ROOM_LOCALES.filter((l) => !hasText(map[l]));
}

/**
 * Pure: languages missing from the player-facing text fields rendered by Missing XI gameplay (`team`, `opponent`,
 * `match_label` — daily-challenges.service.ts:1632-1645). Does NOT inspect undisplayed internal `questions.prompt`.
 */
export function missingXiLacks(payload: unknown): string[] {
  const p = obj(payload);
  const lacking = new Set<string>([
    ...missingLocales(p.team, false),
    ...missingLocales(p.opponent, false),
    ...missingLocales(p.match_label, false),
  ]);
  return ROOM_LOCALES.filter((l) => lacking.has(l));
}

/**
 * Pure: languages missing from the player-facing text fields rendered by Pass Chain gameplay (`solution[].via` bridge
 * labels — daily-challenges.service.ts:1964-1971). Does NOT inspect undisplayed internal `questions.prompt`.
 */
export function passChainLacks(payload: unknown): string[] {
  const p = obj(payload);
  const lacking = new Set<string>();
  const steps = arr(p.solution).map(obj);
  for (const step of steps) {
    for (const l of missingLocales(step.via, false)) lacking.add(l);
  }
  return ROOM_LOCALES.filter((l) => lacking.has(l));
}

export interface DailyPoolLack { item: string; languages: string[] }
export interface DailyPoolHealth {
  key: 'missing-xi' | 'pass-chain';
  name: string;
  unit: [one: string, many: string];
  live: number;
  want: number;
  lastAt: string | null;
  lacks: DailyPoolLack[];
}

export const DAILY_POOL_TARGETS = {
  'missing-xi': { type: 'missing_xi', challengeType: 'missingXi', name: 'Missing XI', unit: ['squad', 'squads'] as [string, string], want: 30 },
  'pass-chain': { type: 'pass_chain', challengeType: 'passChain', name: 'Pass Chain', unit: ['puzzle', 'puzzles'] as [string, string], want: 30 },
} as const;

interface PoolIdRow { id: string; type: string; category_id: string; created_at: Date }
interface PoolPayloadRow { id: string; payload: unknown }
interface ConfigRow { challenge_type: string; settings: unknown }

function configuredCategoryIds(settings: unknown): Set<string> | null {
  const raw = obj(settings).categoryIds;
  if (!Array.isArray(raw)) return null;
  const ids = raw.filter((v): v is string => typeof v === 'string' && v.trim() !== '');
  return ids.length > 0 ? new Set(ids) : null;
}

/** Pure: returns every Transfermarkt player id a Pass Chain puzzle needs in `pass_chain_players` to be served. */
export function passChainRequiredTmIds(payload: { start_tm_id: number; target_tm_id: number; solution: ReadonlyArray<{ tm_id: number }> }): number[] {
  return [...new Set([payload.start_tm_id, payload.target_tm_id, ...payload.solution.map((s) => s.tm_id)])];
}

/**
 * Pure/paced evaluator over one page of raw payloads: validates schemas, verifies Missing XI `verified` and Pass Chain
 * player existence, checks displayed 12-language completeness, and yields via `pace` so no synchronous slice exceeds 10 ms.
 */
export async function evaluatePoolPage(
  key: keyof typeof DAILY_POOL_TARGETS,
  rows: ReadonlyArray<{ id: string; payload: unknown; created_at: Date }>,
  existingPassChainTmIds: ReadonlySet<number>,
  pace: () => Promise<void> = pacer(DAILY_POOL_SLICE_MS),
): Promise<{ live: number; last: Date | null; lacks: DailyPoolLack[] }> {
  const def = DAILY_POOL_TARGETS[key];
  const check = key === 'missing-xi' ? missingXiLacks : passChainLacks;
  let live = 0;
  let last: Date | null = null;
  const lacks: DailyPoolLack[] = [];

  for (const r of rows) {
    await pace();
    const parsed = questionPayloadSchema.safeParse(r.payload);
    if (!parsed.success || parsed.data.type !== def.type) continue;
    if (parsed.data.type === 'missing_xi' && !parsed.data.verified) continue;
    if (parsed.data.type === 'pass_chain') {
      const needed = passChainRequiredTmIds(parsed.data);
      if (needed.some((tmId) => !existingPassChainTmIds.has(tmId))) continue;
    }
    live += 1;
    if (!last || r.created_at > last) last = r.created_at;
    const missing = check(parsed.data);
    if (missing.length) lacks.push({ item: r.id, languages: missing });
  }
  return { live, last, lacks };
}

/**
 * Reads live playable Missing XI and Pass Chain puzzles using the exact gameplay filters:
 * 1) Fetches lightweight eligible IDs first (published + public + ranked_eligible + active/non-market/non-featured + configured categoryIds).
 * 2) Pages through payloads in small batches (`DAILY_POOL_PAGE_SIZE`), verifies Pass Chain players exist in `pass_chain_players`,
 *    and yields via `pacer(DAILY_POOL_SLICE_MS)` so no single synchronous slice exceeds 10 ms on game servers.
 * Accepts either a per-query runner `(fn) => bounded(fn)` (releases DB connection between pages) or a direct `Db` handle.
 */
export async function readDailyPoolHealth(
  source: Db | Runner,
  pageSize = DAILY_POOL_PAGE_SIZE,
): Promise<DailyPoolHealth[]> {
  const run: Runner = typeof source === 'function' && !('unsafe' in source)
    ? (source as Runner)
    : <T>(fn: (tx: Db) => Promise<T>) => fn(source as Db);

  const [configs, idRows] = await run(async (tx) => {
    const cfg = await tx<ConfigRow[]>`
      SELECT challenge_type, settings
        FROM public.daily_challenge_configs
       WHERE challenge_type IN ('missingXi', 'passChain')`;
    const ids = await tx<PoolIdRow[]>`
      SELECT q.id::text AS id, q.type, q.category_id::text AS category_id, q.created_at
        FROM public.questions q
        JOIN public.categories c ON c.id = q.category_id
       WHERE q.status = 'published'
         AND q.visibility = 'public'
         AND q.ranked_eligible = true
         AND c.is_active = true
         AND c.market_only = false
         AND NOT EXISTS (SELECT 1 FROM public.featured_categories fc WHERE fc.category_id = c.id)
         AND q.type IN ('missing_xi', 'pass_chain')
       ORDER BY q.created_at DESC, q.id`;
    return [cfg, ids] as const;
  });

  const configCats = new Map(configs.map((c) => [c.challenge_type, configuredCategoryIds(c.settings)]));
  const pace = pacer(DAILY_POOL_SLICE_MS);

  const scan = async (key: keyof typeof DAILY_POOL_TARGETS): Promise<DailyPoolHealth> => {
    const def = DAILY_POOL_TARGETS[key];
    const allowedCats = configCats.get(def.challengeType) ?? null;
    const mine = idRows.filter((r) => r.type === def.type && (!allowedCats || allowedCats.has(r.category_id)));
    const metaById = new Map(mine.map((r) => [r.id, r]));

    let live = 0;
    let last: Date | null = null;
    const lacks: DailyPoolLack[] = [];

    for (let offset = 0; offset < mine.length; offset += pageSize) {
      await pace();
      const slice = mine.slice(offset, offset + pageSize);
      const pageIds = slice.map((r) => r.id);
      const payloadRows = await run((tx) => tx<PoolPayloadRow[]>`
        SELECT question_id::text AS id, payload
          FROM public.question_payloads
         WHERE question_id = ANY(${pageIds}::uuid[])`);

      // For Pass Chain, check existence of every referenced player (start, target, and all solution steps) in pass_chain_players.
      const existingTmIds = new Set<number>();
      if (key === 'pass-chain' && payloadRows.length > 0) {
        const tmIds = new Set<number>();
        for (const r of payloadRows) {
          await pace();
          const p = obj(r.payload);
          if (typeof p.start_tm_id === 'number' && Number.isInteger(p.start_tm_id)) tmIds.add(p.start_tm_id);
          if (typeof p.target_tm_id === 'number' && Number.isInteger(p.target_tm_id)) tmIds.add(p.target_tm_id);
          for (const step of arr(p.solution).map(obj)) {
            if (typeof step.tm_id === 'number' && Number.isInteger(step.tm_id)) tmIds.add(step.tm_id);
          }
        }
        if (tmIds.size > 0) {
          const found = await run((tx) => tx<Array<{ tm_id: number }>>`
            SELECT tm_id FROM public.pass_chain_players WHERE tm_id = ANY(${[...tmIds]}::int[])`);
          for (const row of found) existingTmIds.add(row.tm_id);
        }
      }

      const pageItems = payloadRows
        .map((r) => ({ id: r.id, payload: r.payload, created_at: metaById.get(r.id)!.created_at }));
      const res = await evaluatePoolPage(key, pageItems, existingTmIds, pace);
      live += res.live;
      if (res.last && (!last || res.last > last)) last = res.last;
      lacks.push(...res.lacks);
    }

    lacks.sort((a, b) => a.item.localeCompare(b.item));
    return { key, name: def.name, unit: [...def.unit], live, want: def.want, lastAt: last ? last.toISOString() : null, lacks };
  };

  return [await scan('missing-xi'), await scan('pass-chain')];
}

const LANGUAGE = new Intl.DisplayNames(['en'], { type: 'language' });
const many = (n: number, [one, more]: readonly [string, string]): string => `${n.toLocaleString('en-US')} ${n === 1 ? one : more}`;

/** Pure: low-stock and 12-language alarms for Missing XI and Pass Chain. Never prints puzzle answers or text. */
export function dailyPoolAlarms(pools: readonly DailyPoolHealth[]): Array<{ key: string; name: string; level: 'red' | 'orange'; text: string; plain: string }> {
  const out: Array<{ key: string; name: string; level: 'red' | 'orange'; text: string; plain: string }> = [];
  for (const p of pools) {
    if (p.live < p.want) {
      const level = p.live === 0 || p.live * 2 < p.want ? 'red' : 'orange';
      const msg = `${p.name}: only ${many(p.live, p.unit)} ready in pool (want at least ${p.want})`;
      out.push({ key: `pool:${p.key}`, name: p.name, level, text: msg, plain: msg });
    }
    if (p.lacks.length > 0) {
      const langs = [...new Set(p.lacks.flatMap((l) => l.languages))].map((l) => LANGUAGE.of(l) ?? l).sort();
      const langSummary = langs.length > 3 ? `${langs.length} of the 12 languages` : langs.join(', ');
      const msg = `${p.name}: ${many(p.lacks.length, p.unit)} without ${langSummary}, the first ${p.lacks[0]!.item}. Players see English there`;
      out.push({ key: `language:${p.key}`, name: p.name, level: 'orange', text: msg, plain: msg });
    }
  }
  return out;
}
