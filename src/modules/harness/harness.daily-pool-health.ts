import type { sql } from '../../db/index.js';
import { ROOM_LOCALES } from '../room/room.types.js';

// 12-language checks and low-stock alarms for Missing XI and Pass Chain (daily-challenges pools that do not use the
// daily-types draft line). Pure checks run over the exact player-facing i18n fields of each schema; DB reads count only
// the playable public pool (verified squads for Missing XI; published public puzzles for Pass Chain).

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

/** Pure: languages missing from player-facing text fields of a Missing XI puzzle (`team`, `opponent`, `match_label`, and optional `prompt`). */
export function missingXiLacks(prompt: unknown, payload: unknown): string[] {
  const p = obj(payload);
  const lacking = new Set<string>([
    ...missingLocales(prompt, true),
    ...missingLocales(p.team, false),
    ...missingLocales(p.opponent, false),
    ...missingLocales(p.match_label, false),
  ]);
  return ROOM_LOCALES.filter((l) => lacking.has(l));
}

/** Pure: languages missing from player-facing text fields of a Pass Chain puzzle (`prompt` if present, and every `solution[].via` bridge label). */
export function passChainLacks(prompt: unknown, payload: unknown): string[] {
  const p = obj(payload);
  const lacking = new Set<string>(missingLocales(prompt, true));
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
  'missing-xi': { type: 'missing_xi', name: 'Missing XI', unit: ['squad', 'squads'] as [string, string], want: 30 },
  'pass-chain': { type: 'pass_chain', name: 'Pass Chain', unit: ['puzzle', 'puzzles'] as [string, string], want: 30 },
} as const;

interface PoolQuestionRow { id: string; type: string; prompt: unknown; payload: unknown; created_at: Date }

/** Reads live playable Missing XI (verified) and Pass Chain puzzles and computes stock + 12-language gaps. */
export async function readDailyPoolHealth(tx: Db): Promise<DailyPoolHealth[]> {
  const rows = await tx<PoolQuestionRow[]>`
    SELECT q.id::text AS id, q.type, q.prompt, qp.payload, q.created_at
      FROM public.questions q
      JOIN public.question_payloads qp ON qp.question_id = q.id
     WHERE q.status = 'published'
       AND q.visibility = 'public'
       AND (
         (q.type = 'missing_xi' AND qp.payload -> 'verified' IS NOT NULL)
         OR q.type = 'pass_chain'
       )
     ORDER BY q.created_at DESC, q.id`;

  const build = (key: keyof typeof DAILY_POOL_TARGETS): DailyPoolHealth => {
    const def = DAILY_POOL_TARGETS[key];
    const mine = rows.filter((r) => r.type === def.type);
    const last = mine.reduce<Date | null>((max, r) => (!max || r.created_at > max ? r.created_at : max), null);
    const check = key === 'missing-xi' ? missingXiLacks : passChainLacks;
    const lacks: DailyPoolLack[] = [];
    for (const r of mine) {
      const missing = check(r.prompt, r.payload);
      if (missing.length) lacks.push({ item: r.id, languages: missing });
    }
    lacks.sort((a, b) => a.item.localeCompare(b.item));
    return { key, name: def.name, unit: [...def.unit], live: mine.length, want: def.want, lastAt: last ? last.toISOString() : null, lacks };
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
