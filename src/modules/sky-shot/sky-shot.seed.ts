import { createHash } from 'node:crypto';
import type { Sql } from 'postgres';
import { addDays } from '../daily/daily.calendar.js';
import { MATCHER_VERSION } from '../footballers/footballers.universe.js';
import { canonical } from '../pistas/pistas.seed.js';
import { CONTENT_START } from './sky-shot.days.js';
import { KICKS_PER_DAY, skyShotPackSchema, type PromptFamily, type SkyShotPack, type SkyShotPrompt } from './sky-shot.rules.js';

/**
 * Builds and stores Sky Shot days (scripts/sky-shot-seed-days.ts). A prompt is one fact set of the active football-grid
 * judge ("played for this club", "won this trophy"); its accepted footballers are the set's members that the newest
 * footballer release knows, each given a rarity tier from how well known they are. Nothing here may print a footballer
 * or a prompt: messages name days and counts only.
 */
export const SKY_SHOT_CONTENT_LOCK = 'sky-shot-content';
/** A fact set too small leaves nothing rare to find; one too large is a question with no wrong answer. */
export const MIN_ACCEPTED = 30;
export const MAX_ACCEPTED = 1_000;

/** The families a day draws from, one per kick, easiest to picture first. A slot with two takes them on alternate days. */
export const DAY_SLOTS: ReadonlyArray<readonly PromptFamily[]> = [
  ['club'],
  ['country'],
  ['club', 'league'],
  ['manager', 'teammate'],
  ['trophy_award', 'league'],
  ['teammate', 'manager'],
  ['wildcard', 'club'],
];

export interface Member { pid: string; fame: number }

/**
 * Rarity tiers of a fact set, best known footballer first. The tier follows the footballer's place in the set (the few
 * everybody names are tier 0, the long tail tier 4) and is capped by how famous they are overall: a star is never a
 * rare answer, however small the set's share of stars. Equally famous footballers share a tier (that of the first of
 * them), so the order within a tie decides nothing.
 */
export function tierMembers(members: readonly Member[]): { accepted: string[]; tiers: string } {
  const sorted = [...members].sort((a, b) => b.fame - a.fame || (a.pid < b.pid ? -1 : a.pid > b.pid ? 1 : 0));
  const n = sorted.length;
  const obvious = Math.max(3, Math.ceil(n * 0.05));
  const tiers: number[] = [];
  sorted.forEach((member, i) => {
    if (i > 0 && sorted[i - 1].fame === member.fame) return void tiers.push(tiers[i - 1]);
    const place = i < obvious ? 0 : i < n * 0.15 ? 1 : i < n * 0.35 ? 2 : i < n * 0.65 ? 3 : 4;
    const cap = member.fame >= 90 ? 1 : member.fame >= 65 ? 2 : member.fame >= 30 ? 3 : 4;
    tiers.push(Math.min(place, cap));
  });
  return { accepted: sorted.map((member) => member.pid), tiers: tiers.join('') };
}

export interface PoolPrompt { id: string; family: PromptFamily }

const hashOf = (text: string): string => createHash('sha256').update(text).digest('hex');

/**
 * The day's seven prompts from the pool: per slot, the family's prompt used longest ago (never used first), ties broken
 * by a hash of the day, so the same pool and history always give the same day. `lastUsed` is updated with the picks.
 */
export function pickPrompts(day: string, number: number, pool: readonly PoolPrompt[], lastUsed: Map<string, string>): PoolPrompt[] {
  const picked: PoolPrompt[] = [];
  for (const [slot, families] of DAY_SLOTS.entries()) {
    // The slot's families in turn; a family with nothing left to give hands the slot to the next.
    const order = families.map((_, i) => families[(number + i) % families.length]);
    let choice: PoolPrompt | undefined;
    for (const family of order) {
      const candidates = pool.filter((p) => p.family === family && !picked.some((other) => other.id === p.id));
      candidates.sort((a, b) => {
        const usedA = lastUsed.get(a.id) ?? '';
        const usedB = lastUsed.get(b.id) ?? '';
        if (usedA !== usedB) return usedA < usedB ? -1 : 1;
        const hashA = hashOf(`${day}|${a.id}`);
        const hashB = hashOf(`${day}|${b.id}`);
        return hashA < hashB ? -1 : hashA > hashB ? 1 : 0;
      });
      if (candidates[0]) { choice = candidates[0]; break; }
    }
    if (!choice) throw new Error(`${day}: no prompt left for kick ${slot + 1}`);
    picked.push(choice);
    lastUsed.set(choice.id, day);
  }
  return picked;
}

/** A day's content version: sha256 over the canonical JSON of the stored content, first 8 hex digits. */
export const contentHash = (content: unknown): number => parseInt(hashOf(canonical(content)).slice(0, 8), 16) || 1;

const LOCALES = ['en', 'ka', 'es', 'tr', 'ru', 'pt', 'de', 'fr', 'el'] as const;
type LabelRow = Record<`label_${(typeof LOCALES)[number]}`, string | null>;

function labelOf(row: LabelRow): SkyShotPrompt['label'] | null {
  const en = row.label_en?.trim();
  if (!en) return null;
  const label: Record<string, string> = { en: en.slice(0, 120) };
  for (const locale of LOCALES) {
    const text = row[`label_${locale}`]?.trim();
    if (locale !== 'en' && text) label[locale] = text.slice(0, 120);
  }
  return label as SkyShotPrompt['label'];
}

export interface BuildOutcome { release: string; pool: number; from: string | null; through: string | null; built: number; stored: number }

/**
 * Appends `count` days after the last stored one (from the first content day on an empty table), in ONE transaction
 * under the Sky Shot content lock. Stored days are never touched: a played day keeps its prompts and its board.
 */
export async function buildDays(sql: Sql, opts: { count: number; dryRun: boolean }): Promise<BuildOutcome> {
  return sql.begin(async (transaction) => {
    const tx = transaction as unknown as Sql;
    await tx`SET LOCAL lock_timeout = '5s'`;
    await tx`SET LOCAL statement_timeout = '120s'`;
    await tx`SET LOCAL idle_in_transaction_session_timeout = '120s'`;
    await tx`SELECT pg_advisory_xact_lock(hashtext(${SKY_SHOT_CONTENT_LOCK}))`;

    const [release] = await tx<Array<{ id: string }>>`
      SELECT id FROM wordgame_releases WHERE matcher_version = ${MATCHER_VERSION} ORDER BY created_at DESC, id DESC LIMIT 1`;
    if (!release) throw new Error('No footballer release is seeded here; run wordgames-seed-release first');
    const [judge] = await tx<Array<{ id: string }>>`
      SELECT id FROM football_grid_judge_versions WHERE status = 'active' ORDER BY activated_at DESC NULLS LAST LIMIT 1`;
    if (!judge) throw new Error('No active football-grid judge version here');

    // Every fact set with its size among the release's footballers and the newest label it is shown under.
    const defs = await tx<Array<LabelRow & { id: string; key: string; family: PromptFamily; members: number }>>`
      SELECT d.id, d.definition_key AS key, d.family, m.members, l.*
      FROM football_grid_criterion_definitions d
      JOIN LATERAL (
        SELECT count(*)::int AS members FROM football_grid_criterion_players cp
        JOIN wordgame_players w ON w.release_id = ${release.id} AND w.pid = cp.football_player_id::text
        WHERE cp.judge_version_id = ${judge.id} AND cp.definition_id = d.id
      ) m ON true
      JOIN LATERAL (
        SELECT c.label_en, c.label_ka, c.label_es, c.label_tr, c.label_ru, c.label_pt, c.label_de, c.label_fr, c.label_el
        FROM football_grid_criterion_bindings b JOIN football_grid_criteria c ON c.id = b.criterion_id
        WHERE b.judge_version_id = ${judge.id} AND b.definition_id = d.id AND b.status = 'bound'
        ORDER BY c.created_at DESC, c.id DESC LIMIT 1
      ) l ON true
      WHERE m.members BETWEEN ${MIN_ACCEPTED} AND ${MAX_ACCEPTED}
      ORDER BY d.definition_key`;
    const labels = new Map<string, SkyShotPrompt['label']>();
    const ids = new Map<string, string>();
    const pool: PoolPrompt[] = [];
    for (const def of defs) {
      const label = labelOf(def);
      if (!label) continue;
      labels.set(def.key, label);
      ids.set(def.key, def.id);
      pool.push({ id: def.key, family: def.family });
    }

    const stored = await tx<Array<{ day: string; ids: string[] }>>`
      SELECT day::text AS day, ARRAY(SELECT p->>'id' FROM jsonb_array_elements(prompts->'prompts') AS p) AS ids FROM sky_shot_days ORDER BY day`;
    stored.forEach((row, i) => {
      if (row.day !== addDays(CONTENT_START, i)) throw new Error(`Stored days are not contiguous from ${CONTENT_START} (position ${i + 1} is ${row.day}); nothing written`);
    });
    const lastUsed = new Map<string, string>();
    for (const row of stored) for (const id of row.ids) lastUsed.set(id, row.day);

    const outcome: BuildOutcome = { release: release.id, pool: pool.length, from: null, through: null, built: 0, stored: stored.length };
    for (let i = 0; i < opts.count; i += 1) {
      const number = stored.length + i + 1;
      const day = addDays(CONTENT_START, number - 1);
      const picks = pickPrompts(day, number, pool, lastUsed);
      const prompts: SkyShotPrompt[] = [];
      for (const pick of picks) {
        const members = await tx<Member[]>`
          SELECT w.pid, w.fame FROM football_grid_criterion_players cp
          JOIN wordgame_players w ON w.release_id = ${release.id} AND w.pid = cp.football_player_id::text
          WHERE cp.judge_version_id = ${judge.id} AND cp.definition_id = ${ids.get(pick.id)!}`;
        prompts.push({ id: pick.id, family: pick.family, label: labels.get(pick.id)!, ...tierMembers(members) });
      }
      const content: SkyShotPack = { release: release.id, prompts };
      const parsed = skyShotPackSchema.safeParse(content);
      // The issue path names the field; its message could quote content, so only the path is printed.
      if (!parsed.success) throw new Error(`${day}: invalid content (${parsed.error.issues.slice(0, 4).map((issue) => issue.path.join('.') || 'shape').join(', ')})`);
      if (prompts.length !== KICKS_PER_DAY) throw new Error(`${day}: ${prompts.length} prompts`);
      if (!opts.dryRun) {
        await tx`
          INSERT INTO sky_shot_days (day, number, content_version, prompts)
          VALUES (${day}, ${number}, ${contentHash(parsed.data)}, ${tx.json(parsed.data as never)})`;
      }
      outcome.from ??= day;
      outcome.through = day;
      outcome.built += 1;
    }
    return outcome;
  }) as Promise<BuildOutcome>;
}
