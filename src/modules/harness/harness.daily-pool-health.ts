import type { sql } from '../../db/index.js';
import { questionPayloadSchema } from '../questions/questions.schemas.js';
import { ROOM_LOCALES } from '../room/room.types.js';

// 12-language checks and low-stock alarms for Missing XI and Pass Chain (daily-challenges pools that do not use the
// daily-types draft line). Pure checks inspect ONLY the exact player-facing i18n fields rendered by gameplay
// (daily-challenges.service.ts); DB reads apply the exact gameplay eligibility, category, config, and payload filters.

type Db = typeof sql;
type J = Record<string, unknown>;
const obj = (v: unknown): J => (v && typeof v === 'object' && !Array.isArray(v) ? (v as J) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const hasText = (v: unknown): boolean => typeof v === 'string' && v.trim() !== '';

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

interface PoolQuestionRow { id: string; type: string; category_id: string; payload: unknown; created_at: Date }
interface ConfigRow { challenge_type: string; settings: unknown }

function configuredCategoryIds(settings: unknown): Set<string> | null {
  const raw = obj(settings).categoryIds;
  if (!Array.isArray(raw)) return null;
  const ids = raw.filter((v): v is string => typeof v === 'string' && v.trim() !== '');
  return ids.length > 0 ? new Set(ids) : null;
}

/**
 * Reads live playable Missing XI and Pass Chain puzzles using the exact gameplay filters:
 * published + public + ranked_eligible + active non-market-only non-featured categories + configured categoryIds +
 * strict `questionPayloadSchema` validation + non-null `verified` object for Missing XI.
 */
export async function readDailyPoolHealth(tx: Db): Promise<DailyPoolHealth[]> {
  const configs = await tx<ConfigRow[]>`
    SELECT challenge_type, settings
      FROM public.daily_challenge_configs
     WHERE challenge_type IN ('missingXi', 'passChain')`;
  const configCats = new Map(configs.map((c) => [c.challenge_type, configuredCategoryIds(c.settings)]));

  const rows = await tx<PoolQuestionRow[]>`
    SELECT q.id::text AS id, q.type, q.category_id::text AS category_id, qp.payload, q.created_at
      FROM public.questions q
      JOIN public.question_payloads qp ON qp.question_id = q.id
      JOIN public.categories c ON c.id = q.category_id
     WHERE q.status = 'published'
       AND q.visibility = 'public'
       AND q.ranked_eligible = true
       AND c.is_active = true
       AND c.market_only = false
       AND NOT EXISTS (SELECT 1 FROM public.featured_categories fc WHERE fc.category_id = c.id)
       AND q.type IN ('missing_xi', 'pass_chain')
     ORDER BY q.created_at DESC, q.id`;

  const build = (key: keyof typeof DAILY_POOL_TARGETS): DailyPoolHealth => {
    const def = DAILY_POOL_TARGETS[key];
    const allowedCats = configCats.get(def.challengeType) ?? null;
    const playable: Array<{ id: string; payload: unknown; created_at: Date }> = [];
    for (const r of rows) {
      if (r.type !== def.type) continue;
      if (allowedCats && !allowedCats.has(r.category_id)) continue;
      const parsed = questionPayloadSchema.safeParse(r.payload);
      if (!parsed.success || parsed.data.type !== def.type) continue;
      // Rejects BOTH missing `verified` and explicit JSON `null` (`verified: null`).
      if (parsed.data.type === 'missing_xi' && !parsed.data.verified) continue;
      playable.push({ id: r.id, payload: parsed.data, created_at: r.created_at });
    }

    const last = playable.reduce<Date | null>((max, r) => (!max || r.created_at > max ? r.created_at : max), null);
    const check = key === 'missing-xi' ? missingXiLacks : passChainLacks;
    const lacks: DailyPoolLack[] = [];
    for (const r of playable) {
      const missing = check(r.payload);
      if (missing.length) lacks.push({ item: r.id, languages: missing });
    }
    lacks.sort((a, b) => a.item.localeCompare(b.item));
    return { key, name: def.name, unit: [...def.unit], live: playable.length, want: def.want, lastAt: last ? last.toISOString() : null, lacks };
  };

  return [build('missing-xi'), build('pass-chain')];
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
