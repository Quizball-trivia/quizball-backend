#!/usr/bin/env npx tsx
/**
 * Burn-in for ONE staged roster batch (the localized bots): a backdated ranked history from each bot's join date,
 * starting at 450/unplaced and steered toward real players' ladder (batch-scheduler.ts). Dry run by default.
 *
 * Runs only while the whole batch is still STAGED (ai_kind='staged', invisible to every player surface), so no live
 * selection can race it; activation (persistent-bot-roster/locale-batch.ts activate) refuses until this batch's
 * marker says complete. Same writer, chunking, resume and claim protocol as the global engine, with a per-batch marker.
 *
 *   DATABASE_URL=<target> npx tsx scripts/bot-burnin/batch.ts --batch <id> --seed <seed> --season-end <ISO>
 *   ... --execute [--allow-remote]   (remote also needs BURNIN_CONFIRM_ENV=<project ref>)
 */
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { sql } from '../../src/db/index.js';
import { botModelParamsRepo } from '../../src/modules/bots/bot-model-params.repo.js';
import { parseBotModelParams, type BotModelParams } from '../../src/modules/bots/calibration/params-schema.js';
import { tierFromRp } from '../../src/modules/ranked/season-rp-formula.js';
import { buildBatchSchedule, COHORT_DEPTH, type BatchBot, type BatchBotOutcome, type Cohort } from './batch-scheduler.js';
import {
  assertRunClaim, batchMarkerNote, claimRunning, completeRun, findNonPristineBots, loadActiveCategoryIds,
  loadHumanTop10Rp, lockBurnIn, lockRosterGateRows, validatedExistingMatchIds,
} from './data.js';
import type { HumanLadder } from './measure-ladder.js';
import { memberDigest } from '../persistent-bot-roster/locale-batch.js';
import { assertDbTarget, poolDsn } from './target-guard.js';
import type { Tx } from '../persistent-bot-roster/db-types.js';
import { assertHistoryInPlan, writeHistoryAchievementsInTx } from './history-achievements.js';
import { writeFixtureChunkInTx } from './writer.js';

const CHUNK = 250;
const DAY_MS = 24 * 60 * 60 * 1000;
const MIN_HISTORY_DAYS = 28;
/**
 * Regular and veteran bots under half their cohort's minimum depth (partners are not always online, so some land a
 * little short; a "veteran" with a handful of games is what this catches). More than this share refuses the plan.
 */
const MAX_SHALLOW_SHARE = 0.05;
/** Bots that played but not in the final week; more than this share and the plan is refused. */
const MAX_STALE_SHARE = 0.02;
const DEFAULT_SEASON_START = '2026-07-21T00:00:00Z';
const DEFAULT_MARGIN = 50;

const VALUE_FLAGS = ['batch', 'season-end', 'season-start', 'seed', 'margin-rp', 'ladder', 'params', 'human-top10-rp'] as const;
type ValueFlag = (typeof VALUE_FLAGS)[number];
const OPTIONS = {
  batch: { type: 'string' }, 'season-end': { type: 'string' }, 'season-start': { type: 'string' }, seed: { type: 'string' },
  'margin-rp': { type: 'string' }, ladder: { type: 'string' }, params: { type: 'string' }, 'human-top10-rp': { type: 'string' },
  execute: { type: 'boolean' }, 'allow-remote': { type: 'boolean' },
} as const;

/**
 * The whole command line, checked before any planning or DB work: an unknown, repeated or valueless flag is refused,
 * and the numbers must make sense (a negative margin would lift bots above the human frontier).
 */
export function parseBatchArgs(argv: string[]): { values: Partial<Record<ValueFlag, string>>; execute: boolean; allowRemote: boolean } {
  const { values, tokens } = parseArgs({ args: argv, strict: true, allowPositionals: false, tokens: true, options: OPTIONS });
  const seen = new Set<string>();
  for (const t of tokens) {
    if (t.kind !== 'option') continue;
    if (seen.has(t.name)) throw new Error(`--${t.name} given twice`);
    seen.add(t.name);
  }
  const picked: Partial<Record<ValueFlag, string>> = {};
  for (const f of VALUE_FLAGS) {
    const v = values[f];
    if (v === undefined) continue;
    if (v.trim() === '' || v.startsWith('--')) throw new Error(`--${f} needs a value`);
    picked[f] = v;
  }
  const integer = (f: ValueFlag, min: number) => {
    const v = picked[f];
    if (v !== undefined && !(/^\d+$/.test(v) && Number.isSafeInteger(Number(v)) && Number(v) >= min)) {
      throw new Error(`--${f} must be an integer >= ${min}`);
    }
  };
  integer('seed', 1);
  integer('margin-rp', 0);
  integer('human-top10-rp', 1);
  return { values: picked, execute: values.execute === true, allowRemote: values['allow-remote'] === true };
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(',')}}`;
}

/** The inputs a still-running (crashed) batch run planned with, or null when there is no unfinished run. */
async function readRunningInputs(note: string): Promise<
  { params: unknown; humanTop10: number | null; categoryIds: string[]; startedAt: string } | null
> {
  const [row] = await sql<{ params: { status?: string; startedAt?: string; inputs?: { params: unknown; humanTop10: number | null; categoryIds: string[] } } }[]>`
    SELECT params FROM bot_model_params WHERE note = ${note} LIMIT 1`;
  if (!row || row.params.status !== 'running' || !row.params.inputs) return null;
  return { ...row.params.inputs, startedAt: row.params.startedAt ?? '?' };
}

/** Every source file the burn-in reads its rules from: this folder, ranked settlement and progression. */
function codeDigest(): string {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  const dirs = ['scripts/bot-burnin', 'src/modules/ranked', 'src/modules/progression'];
  const files = dirs.flatMap((d) => readdirSync(path.join(root, d), { recursive: true, encoding: 'utf8' })
    .filter((f) => f.endsWith('.ts')).map((f) => path.join(d, f))).sort();
  const hash = createHash('sha256');
  for (const f of files) hash.update(`${f}\0${readFileSync(path.join(root, f), 'utf8')}\0`);
  return hash.digest('hex');
}

export async function loadBatchRoster(batch: string): Promise<{ bots: BatchBot[]; notStaged: number }> {
  const rows = await sql<{
    user_id: string; nickname: string; ai_kind: string | null; base_skill: number; daily_cap: number;
    schedule: Record<string, unknown>; created_at: Date;
  }[]>`
    SELECT u.id AS user_id, u.nickname, u.ai_kind, spp.base_skill, spp.daily_cap, spp.schedule, u.created_at
    FROM synthetic_player_profiles spp JOIN users u ON u.id = spp.user_id
    WHERE spp.schedule->>'batch' = ${batch} AND u.is_ai AND u.is_deleted = false
    ORDER BY u.id`;
  const cohorts = new Set<Cohort>(['new', 'regular', 'veteran']);
  const bots = rows.map((r): BatchBot => {
    const s = r.schedule;
    const cohort = s.cohort as Cohort;
    if (!cohorts.has(cohort) || typeof s.tz !== 'string' || typeof s.startHour !== 'number' || typeof s.endHour !== 'number'
      || !Array.isArray(s.sessionLength)) {
      throw new Error(`Bot ${r.user_id} has no localized schedule (cohort/tz/hours); not a locale batch.`);
    }
    return {
      userId: r.user_id, nickname: r.nickname, baseSkill: Number(r.base_skill), dailyCap: Number(r.daily_cap),
      cohort, joinedAt: new Date(r.created_at), tz: s.tz, startHour: s.startHour, endHour: s.endHour,
      sessionLength: [Number(s.sessionLength[0]), Number(s.sessionLength[1])],
    };
  });
  return { bots, notStaged: rows.filter((r) => r.ai_kind !== 'staged').length };
}

function report(outcomes: BatchBotOutcome[], fixtures: number, ladder: HumanLadder, ceilingRp: number): string {
  const lines: string[] = [];
  const order = ['unplaced', 'Academy', 'Youth Prospect', 'Reserve', 'Bench', 'Rotation', 'Starting11', 'Key Player',
    'Captain', 'World-Class', 'Legend', 'GOAT'];
  const tierOf = (o: BatchBotOutcome) => (o.placementStatus === 'placed' ? tierFromRp(o.rp) : 'unplaced');
  const pct = (n: number, d: number) => `${((100 * n) / Math.max(1, d)).toFixed(1)}%`;
  const humanTier = new Map<string, number>();
  for (let q = 0; q < 100; q++) {
    const t = tierFromRp(ladder.quantiles[q]!);
    humanTier.set(t, (humanTier.get(t) ?? 0) + 1);
  }
  const placed = outcomes.filter((o) => o.placementStatus === 'placed');
  lines.push(`Bots ${outcomes.length} · fixtures ${fixtures} · ceiling ${ceilingRp} RP`);
  lines.push('', 'Tier            bots (all)  bots (placed)  humans queueing (placed seats)');
  for (const t of order) {
    const all = outcomes.filter((o) => tierOf(o) === t).length;
    const pl = placed.filter((o) => tierOf(o) === t).length;
    lines.push(`${t.padEnd(16)}${pct(all, outcomes.length).padStart(10)}${(t === 'unplaced' ? '' : pct(pl, placed.length)).padStart(15)}${(t === 'unplaced' ? '' : `${humanTier.get(t) ?? 0}%`).padStart(14)}`);
  }
  lines.push('', 'Cohort    bots  matches p10/p50/p90   RP p10/p50/p90');
  for (const c of ['new', 'regular', 'veteran'] as const) {
    const list = outcomes.filter((o) => o.cohort === c);
    const q = (xs: number[], p: number) => [...xs].sort((a, b) => a - b)[Math.floor(p * Math.max(0, xs.length - 1))] ?? 0;
    const played = list.map((o) => o.played);
    const rp = list.map((o) => o.rp);
    lines.push(`${c.padEnd(10)}${String(list.length).padStart(4)}  ${[q(played, 0.1), q(played, 0.5), q(played, 0.9)].join('/').padStart(19)}   ${[q(rp, 0.1), q(rp, 0.5), q(rp, 0.9)].join('/')}`);
  }
  const maxRp = Math.max(...outcomes.map((o) => o.rp));
  lines.push('', `Max bot RP ${maxRp} (ceiling ${ceilingRp}: ${maxRp <= ceilingRp ? 'respected' : 'VIOLATED'})`);
  return `${lines.join('\n')}\n`;
}

async function main(): Promise<void> {
  const args = parseBatchArgs(process.argv.slice(2));
  const argVal = (flag: `--${ValueFlag}`) => args.values[flag.slice(2) as ValueFlag];
  const batch = argVal('--batch');
  if (!batch) throw new Error('--batch <id> is required');
  const execute = args.execute;
  const seasonEndRaw = argVal('--season-end');
  if (execute && !seasonEndRaw) throw new Error('--execute requires an explicit --season-end <ISO>');
  const seasonEnd = new Date(seasonEndRaw ?? new Date().toISOString());
  const seasonStart = new Date(argVal('--season-start') ?? DEFAULT_SEASON_START);
  if (Number.isNaN(seasonEnd.getTime()) || Number.isNaN(seasonStart.getTime())) throw new Error('Malformed --season-start/--season-end');
  // A history is in the past and long enough to hold the veterans' months of play.
  if (seasonEnd.getTime() > Date.now()) throw new Error('--season-end is in the future; history cannot be dated ahead of now.');
  if (seasonEnd.getTime() - seasonStart.getTime() < MIN_HISTORY_DAYS * DAY_MS) {
    throw new Error(`--season-start .. --season-end spans under ${MIN_HISTORY_DAYS} days.`);
  }
  const seed = Number(argVal('--seed'));
  if (!Number.isSafeInteger(seed) || seed <= 0) throw new Error('--seed <positive integer> is required');
  const marginRp = Number(argVal('--margin-rp') ?? DEFAULT_MARGIN);
  assertDbTarget(poolDsn(), { allowRemote: args.allowRemote });

  const dir = path.dirname(fileURLToPath(import.meta.url));
  const ladderRaw = readFileSync(path.resolve(argVal('--ladder') ?? path.join(dir, 'ladder.json')), 'utf8');
  const ladder = JSON.parse(ladderRaw) as HumanLadder;
  const note = batchMarkerNote(batch);
  const [{ bots, notStaged }, liveTop10, liveCategoryIds, running] = await Promise.all([
    loadBatchRoster(batch), loadHumanTop10Rp(), loadActiveCategoryIds(), readRunningInputs(note),
  ]);
  // A resumed run replays the inputs its first run planned with: the live ladder, params or categories may have moved
  // since, and a different plan could neither take over the claim nor match the fixtures already written.
  let params: BotModelParams;
  if (running) {
    // Read from the marker before anything else: the active model or the --params file may be gone by now.
    params = parseBotModelParams(running.params);
    process.stdout.write(`Resuming batch ${batch} with the inputs of its first run (${running.startedAt}).\n`);
  } else {
    const paramsPath = argVal('--params');
    const active = paramsPath ? null : await botModelParamsRepo.getActive();
    if (!paramsPath && !active) throw new Error('No active bot_model_params row; pass --params <file>.');
    params = paramsPath ? parseBotModelParams(JSON.parse(readFileSync(path.resolve(paramsPath), 'utf8'))) : active!.params;
  }
  const categoryIds = running ? running.categoryIds : liveCategoryIds;
  if (bots.length < 2) throw new Error(`Batch ${batch} has ${bots.length} bots; nothing to pair.`);
  if (notStaged > 0) throw new Error(`${notStaged} bot(s) of batch ${batch} are no longer staged; burn-in runs before activation only.`);
  if (categoryIds.length === 0) throw new Error('No active categories.');
  // The frontier the ceiling was set from, an override included, is what a resume must reuse.
  const top10Override = running ? undefined : argVal('--human-top10-rp');
  const humanTop10 = running ? running.humanTop10 : top10Override ? Number(top10Override) : liveTop10;
  const ceilingRp = Math.max(0, (humanTop10 ?? 1500) - marginRp);
  if (!Number.isFinite(ceilingRp)) throw new Error('Malformed --human-top10-rp');

  const manifest = {
    kind: 'batch-burnin', version: 2, batch, seed, seasonStart: seasonStart.toISOString(), seasonEnd: seasonEnd.toISOString(),
    ceilingRp, params, ladderSha256: createHash('sha256').update(ladderRaw).digest('hex'), categoryIds: [...categoryIds].sort(),
    // The plan and what is written for it come from code too (sampler, settlement, XP): a resume after a change there
    // would otherwise mix two versions in one history.
    codeSha256: codeDigest(),
    roster: bots.map((b) => ({ ...b, joinedAt: b.joinedAt.toISOString() })),
  };
  const manifestHash = createHash('sha256').update(stableStringify(manifest)).digest('hex');
  const { fixtures, outcomes } = buildBatchSchedule({
    bots, params, seed, seasonStart, seasonEnd, ceilingRp, ladder: ladder.quantiles, categoryIds, manifestHash,
  });
  process.stdout.write(report(outcomes, fixtures.length, ladder, ceilingRp));
  process.stdout.write(`\nBatch manifest hash: ${manifestHash}\n`);
  if (outcomes.some((o) => o.rp > ceilingRp)) throw new Error('ABORT: plan exceeds the ceiling. No writes.');
  const seasoned = outcomes.filter((o) => o.cohort !== 'new');
  const shallow = seasoned.filter((o) => o.played < COHORT_DEPTH[o.cohort][0] / 2).length;
  const stale = outcomes.filter((o) => o.played > 0 && o.lastPlayedAt!.getTime() < seasonEnd.getTime() - 7 * DAY_MS).length;
  process.stdout.write(`Shallow regular/veteran bots: ${shallow}/${seasoned.length} · played but idle for the last week: ${stale}\n`);
  if (shallow > MAX_SHALLOW_SHARE * seasoned.length) throw new Error('ABORT: too many regular/veteran bots without their history. No writes.');
  if (stale > MAX_STALE_SHARE * outcomes.length) throw new Error('ABORT: too many bots idle in the final week. No writes.');
  if (!execute) {
    process.stdout.write('\nDRY-RUN — no writes. Re-run with --execute --season-end <ISO>.\n');
    return;
  }

  const userIds = bots.map((b) => b.userId);
  const alreadyWritten = await validatedExistingMatchIds(fixtures);
  const remaining = fixtures.filter((f) => !alreadyWritten.has(f.matchId));
  const passes: (typeof remaining)[] = [];
  for (let i = 0; i < remaining.length; i += CHUNK) passes.push(remaining.slice(i, i + CHUNK));
  if (passes.length === 0) passes.push([]);
  let runId = '';
  let written = 0;
  for (let ci = 0; ci < passes.length; ci++) {
    const chunk = passes[ci]!;
    await sql.begin(async (tx) => {
      const t = tx as unknown as Tx;
      await lockBurnIn(tx);
      if (ci === 0) {
        runId = await claimRunning(tx, manifestHash, seed, ceilingRp, note);
        await t`
          UPDATE bot_model_params
          SET params = params || ${sql.json({ inputs: { params, humanTop10, categoryIds } } as unknown as Parameters<typeof sql.json>[0])}
          WHERE note = ${note} AND NOT params ? 'inputs'`;
        await lockRosterGateRows(tx, userIds);
        const [{ n }] = await t<{ n: number }[]>`
          SELECT count(*)::int AS n FROM users WHERE id = ANY(${userIds}::uuid[]) AND ai_kind IS DISTINCT FROM 'staged'`;
        if (n > 0) throw new Error(`ABORT: ${n} batch bot(s) left the staged state.`);
        // Before any write: a match outside this plan (a resume of a different plan) aborts here, not in the last chunk.
        await assertHistoryInPlan(t, userIds, fixtures.map((f) => f.matchId));
        if (alreadyWritten.size === 0) {
          const violations = await findNonPristineBots(tx, userIds);
          if (violations.length > 0) {
            throw new Error(`ABORT: ${violations.length} batch bot(s) are not pristine: ${violations.slice(0, 8)
              .map((v) => `${v.nickname} (${v.reasons.join(', ')})`).join('; ')}`);
          }
        }
      } else {
        await assertRunClaim(tx, manifestHash, runId, note);
      }
      await writeFixtureChunkInTx(tx, chunk);
      if (ci === passes.length - 1) {
        const achievements = await writeHistoryAchievementsInTx(t, userIds, fixtures.map((f) => f.matchId));
        process.stdout.write(`  … ${achievements} achievement rows from the finished history\n`);
        await completeRun(tx, manifestHash, runId, fixtures.length, note);
        // Activation publishes exactly the members this history was written for.
        await t`
          UPDATE bot_model_params SET params = params || ${sql.json({ memberDigest: memberDigest(userIds), memberCount: userIds.length })}
          WHERE note = ${note}`;
      }
    });
    written += chunk.length;
    if (chunk.length > 0) process.stdout.write(`  … ${written}/${remaining.length} fixtures written\n`);
  }
  process.stdout.write(`\nEXECUTE complete: ${fixtures.length} fixtures (${written} new, ${alreadyWritten.size} already there).\n`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main()
    .catch((err) => {
      process.stderr.write(`\nbatch burn-in failed: ${err instanceof Error ? err.stack : String(err)}\n`);
      process.exitCode = 1;
    })
    .finally(() => void sql.end());
}
