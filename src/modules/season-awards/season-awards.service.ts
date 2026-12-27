/**
 * Season awards job (docs/season3/SEASON2-AWARDS-BUILD-PLAN.md v2), run by hand (scripts/season-awards.ts). Nothing on
 * the server calls it. Steps, each refused out of order:
 *   preview  — reads the closed season (one REPEATABLE READ snapshot) and prints who would get what + the digest. Writes nothing.
 *   freeze   — the same read, stored once (season_award_runs + recaps + awards + team) in that one transaction.
 *   approve  — the owner's sign-off: `--approve <digest>` must equal the frozen digest (recomputed from the stored rows).
 *   grant    — per member, in one transaction under their row lock: the season badge, each award's title, the frames,
 *              the final tier's stamp; a receipt per reward. Resumable; a rerun writes nothing.
 *   publish  — the API starts showing the recap: opens now, closes after RECAP_DAYS.
 * The season's window comes from the legacy ladder's reset batches: [reset of season n−1, reset of season n). The
 * reset of season n must be complete (it archives the final standings this reads).
 */
import { dbPoolStats, sql, type TransactionSql } from '../../db/index.js';
import type { Json } from '../../db/types.js';
import { badgesMode } from '../badges/badges.definitions.js';
import { badgesRepo } from '../badges/badges.repo.js';
import { SEASON_TIER_BADGE, grantEarnedItemInTx } from '../items/items.grants.js';
import { TIER_NAMES } from '../rank/rank.formula.js';
import { AWARD_BY_KEY, SEASON_AWARDS_RULES_VERSION, computeSeason, digestOf, itemSlug, titleScope, type AwardRow, type Recap, type SeasonResult } from './season-awards.rules.js';
import { MEMBER_SQL as GRANT_ELIGIBLE_SQL, readSeason } from './season-awards.sources.js';

type Q = TransactionSql | typeof sql;
const db = (q: Q) => q as unknown as typeof sql;

export const RECAP_DAYS = 14;
export const SEASON_BADGE = 'season_member';
export const SEASON_TITLE_BADGE = 'season_title';

export class SeasonAwardsRefused extends Error {
  constructor(readonly code: 'not_closed' | 'not_migrated' | 'frozen' | 'not_frozen' | 'digest' | 'not_approved' | 'not_granted' | 'flags_off' | 'catalogue' | 'rules', message: string) {
    super(message);
  }
}

export interface SeasonWindowRow { season: number; from: Date; to: Date; resetBatchId: string }

/** [reset of season n−1, reset of season n); the second must be complete. */
export async function seasonWindow(season: number): Promise<SeasonWindowRow> {
  const rows = await sql<Array<{ season_number: number; id: string; started_at: Date; completed_at: Date | null }>>`
    SELECT season_number, id, started_at, completed_at FROM ranked_reset_batches WHERE season_number IN (${season - 1}, ${season})`;
  const start = rows.find((r) => r.season_number === season - 1);
  const end = rows.find((r) => r.season_number === season);
  if (!start || !end) throw new SeasonAwardsRefused('not_closed', `Season ${season} has no reset batch pair (need season_number ${season - 1} and ${season}): close the season first`);
  if (!end.completed_at) throw new SeasonAwardsRefused('not_closed', `Season ${season}'s reset batch has not completed: the final standings are not archived yet`);
  return { season, from: new Date(start.started_at), to: new Date(end.started_at), resetBatchId: end.id };
}

async function migrated(): Promise<void> {
  const [row] = await sql<Array<{ ok: boolean }>>`SELECT to_regclass('public.season_award_receipts') IS NOT NULL AS ok`;
  if (!row?.ok) throw new SeasonAwardsRefused('not_migrated', 'The season awards migration is not applied');
}

/** Reads and decides, in one snapshot. `excluded`: member ids left out of every individual award (owner's list). */
async function compute(tx: TransactionSql, w: SeasonWindowRow, excluded: string[]): Promise<SeasonResult> {
  const q = db(tx);
  await q`SET LOCAL statement_timeout = '4min'`;
  await q`SET LOCAL idle_in_transaction_session_timeout = '15min'`;
  const input = await readSeason(tx, { season: w.season, from: w.from, to: w.to }, w.resetBatchId);
  return computeSeason({ ...input, excluded });
}

/** Thrown to roll the preview's transaction back (its temp tables go with it) while carrying the result out. */
class PreviewDone {
  constructor(readonly result: SeasonResult) {}
}

export async function previewSeason(season: number, excluded: string[] = []): Promise<{ result: SeasonResult; digest: string }> {
  const w = await seasonWindow(season);
  try {
    await sql.begin('isolation level repeatable read', async (tx) => {
      throw new PreviewDone(await compute(tx, w, excluded));
    });
  } catch (e) {
    if (e instanceof PreviewDone) return { result: e.result, digest: digestOf(e.result) };
    throw e;
  }
  throw new Error('preview ended without a result');
}

const chunks = <T>(rows: T[], size = 2000): T[][] => Array.from({ length: Math.ceil(rows.length / size) }, (_, i) => rows.slice(i * size, (i + 1) * size));

/** Stores the result once. A second freeze is refused (the frozen digest is what the owner approves). */
export async function freezeSeason(season: number, excluded: string[] = []): Promise<{ digest: string; result: SeasonResult }> {
  await migrated();
  const w = await seasonWindow(season);
  return sql.begin('isolation level repeatable read', async (tx) => {
    const q = db(tx);
    const [existing] = await q<Array<{ digest: string }>>`SELECT digest FROM season_award_runs WHERE season = ${season}`;
    if (existing) throw new SeasonAwardsRefused('frozen', `Season ${season} is already frozen (digest ${existing.digest})`);
    const result = await compute(tx, w, excluded);
    const digest = digestOf(result);
    // The rows below hold a key-share lock on every member until commit: store fast or not at all.
    await q`SET LOCAL lock_timeout = '2s'`;
    const storeUntil = Date.now() + 15_000;
    /** No statement may run past the end of the 15 seconds. */
    const inTime = async () => {
      const left = storeUntil - Date.now();
      if (left <= 0) throw new Error('Storing the season took over 15 s: rolled back, nothing saved');
      await q`SELECT set_config('statement_timeout', ${String(left)}, true)`;
    };
    await inTime();
    await q`
      INSERT INTO season_award_runs (season, rules_version, season_from, season_to, reset_batch_id, totals, result, digest)
      VALUES (${season}, ${SEASON_AWARDS_RULES_VERSION}, ${w.from}, ${w.to}, ${w.resetBatchId},
              ${q.json({ ...result.totals, seasonDays: result.seasonDays, excluded: excluded.length } as unknown as Json)},
              ${q.json(result as unknown as Json)}, ${digest})`;
    for (const part of chunks(result.recaps)) {
      await inTime();
      await q`
        INSERT INTO season_recaps (season, user_id, days, plays, tier, rp, story)
        SELECT ${season}, x.user_id, x.days, x.plays, x.tier, x.rp, x.story
          FROM jsonb_to_recordset(${q.json(part.map((r) => ({ user_id: r.userId, days: r.days, plays: r.plays, tier: r.tier, rp: r.rp, story: r.story })) as unknown as Json)})
            AS x(user_id uuid, days int, plays int, tier text, rp int, story jsonb)`;
    }
    for (const part of chunks(result.awards)) {
      await inTime();
      await q`
        INSERT INTO season_awards (season, user_id, award_key, scope, exclusive, params)
        SELECT ${season}, x.user_id, x.award_key, x.scope, x.exclusive, x.params
          FROM jsonb_to_recordset(${q.json(part.map((a) => ({ user_id: a.userId, award_key: a.award, scope: a.scope, exclusive: a.exclusive, params: a.params })) as unknown as Json)})
            AS x(user_id uuid, award_key text, scope text, exclusive boolean, params jsonb)`;
    }
    if (result.tots.length) {
      await inTime();
      await q`
        INSERT INTO season_tots (season, slot, user_id, game_key, game_rank, params)
        SELECT ${season}, x.slot, x.user_id, x.game_key, x.game_rank, x.params
          FROM jsonb_to_recordset(${q.json(result.tots.map((t) => ({ slot: t.slot, user_id: t.userId, game_key: t.game, game_rank: t.gameRank, params: t.params })) as unknown as Json)})
            AS x(slot text, user_id uuid, game_key text, game_rank int, params jsonb)`;
    }
    return { digest, result };
  });
}

/** The frozen result, read back from its rows (the digest is recomputed from these, never trusted). */
/**
 * The frozen result: the manifest stored at freeze (never the per-member rows, which a deleted account cascades
 * away). Its digest is recomputed here, never trusted.
 */
export async function storedResult(season: number, q: Q = sql): Promise<{ result: SeasonResult; digest: string; run: RunRow }> {
  const [run] = await db(q)<RunRow[]>`SELECT * FROM season_award_runs WHERE season = ${season}`;
  if (!run) throw new SeasonAwardsRefused('not_frozen', `Season ${season} is not frozen yet`);
  const result = run.result as unknown as SeasonResult;
  return { result, digest: digestOf(result), run };
}

export interface RunRow {
  season: number; rules_version: number; season_from: Date; season_to: Date; totals: Json; result: Json; digest: string; frozen_at: Date;
  approved_digest: string | null; approved_at: Date | null; granted_at: Date | null; published_at: Date | null; opens_at: Date | null; closes_at: Date | null;
}

/** What a digest pays out depends on the rules that read it: approved under one version, it is never paid under another. */
function assertCurrentRules(run: RunRow): void {
  if (run.rules_version === SEASON_AWARDS_RULES_VERSION) return;
  throw new SeasonAwardsRefused('rules', `Season ${run.season} was frozen under awards rules v${run.rules_version}; this code pays v${SEASON_AWARDS_RULES_VERSION}. Nothing approved or granted: it needs a new freeze and approval`);
}

export async function approveSeason(season: number, digest: string): Promise<void> {
  await migrated();
  const { run, digest: recomputed } = await storedResult(season);
  assertCurrentRules(run);
  if (recomputed !== run.digest) throw new SeasonAwardsRefused('digest', `The frozen result of season ${season} no longer matches its digest; nothing approved`);
  if (run.digest !== digest) throw new SeasonAwardsRefused('digest', `Digest does not match the frozen result of season ${season} (frozen: ${run.digest})`);
  await sql`UPDATE season_award_runs SET approved_digest = ${digest}, approved_at = now() WHERE season = ${season} AND digest = ${digest}`;
}

/** The rewards one member is owed from the frozen result, keyed as their receipts are. */
export function rewardsOf(season: number, recap: Pick<Recap, 'tier'>, awards: AwardRow[]): Array<{ key: string; kind: 'badge' | 'title' | 'item' | 'tier'; award?: AwardRow; slug?: string; grade?: number }> {
  const out: Array<{ key: string; kind: 'badge' | 'title' | 'item' | 'tier'; award?: AwardRow; slug?: string; grade?: number }> = [{ key: 'badge', kind: 'badge' }];
  for (const a of awards) {
    const def = AWARD_BY_KEY.get(a.award);
    if (!def) throw new Error(`unknown award ${a.award}`);
    if (def.title) out.push({ key: `title:${a.award}${a.scope ? `:${a.scope}` : ''}`, kind: 'title', award: a, grade: def.title });
    if (def.item) {
      const slug = itemSlug(def.item, season);
      if (!out.some((o) => o.key === `item:${slug}`)) out.push({ key: `item:${slug}`, kind: 'item', slug });
    }
  }
  const grade = recap.tier ? TIER_NAMES.indexOf(recap.tier as (typeof TIER_NAMES)[number]) + 1 : 0;
  // The final tier is stamped; it earns no frame (frames are not tied to rank, owner 2026-12-20).
  if (grade >= 1) out.push({ key: 'tier', kind: 'tier', grade });
  return out;
}

export interface GrantReport { granted: number; skipped: number; ineligible: number; remaining: number; completed: boolean }

/** One member, in the caller's transaction, under their row lock: only the rewards whose receipt is missing. */
export async function grantMemberInTx(tx: TransactionSql, season: number, userId: string, recap: Pick<Recap, 'tier'>, awards: AwardRow[], products: Map<string, string>): Promise<'granted' | 'skipped'> {
  const q = db(tx);
  const [user] = await q<Array<{ ok: boolean }>>`SELECT ${q.unsafe(GRANT_ELIGIBLE_SQL)} AS ok FROM users u WHERE id = ${userId} FOR NO KEY UPDATE`;
  if (!user?.ok) return 'skipped';
  const done = new Set((await q<Array<{ reward_key: string }>>`SELECT reward_key FROM season_award_receipts WHERE season = ${season} AND user_id = ${userId}`).map((r) => r.reward_key));
  const receipt = (key: string, kind: string, ref: string | null, detail: Record<string, unknown>) => q`
    INSERT INTO season_award_receipts (season, user_id, reward_key, kind, ref, detail) VALUES (${season}, ${userId}, ${key}, ${kind}, ${ref}, ${q.json(detail as Json)})`;
  const source = `season_awards:S${season}`;
  const grantIds: string[] = [];
  const itemRefs: string[] = [];
  for (const r of rewardsOf(season, recap, awards)) {
    if (done.has(r.key)) continue;
    if (r.kind === 'badge' || r.kind === 'title' || r.kind === 'tier') {
      const badgeKey = r.kind === 'badge' ? SEASON_BADGE : r.kind === 'title' ? SEASON_TITLE_BADGE : SEASON_TIER_BADGE;
      const scopeKey = r.kind === 'badge' ? `S${season}` : r.kind === 'title' ? titleScope(season, r.award!.award, r.award!.scope) : `S${season}:zone_match`;
      const grade = r.kind === 'badge' ? 1 : r.grade!;
      await badgesRepo.upsertGrant(q, { userId, badgeKey, scopeKey, grade, ruleVersion: SEASON_AWARDS_RULES_VERSION, sourceRef: source, evidence: r.award ? { award: r.award.award, scope: r.award.scope, ...r.award.params } : {} });
      const [grant] = await q<Array<{ id: string; revoked: boolean }>>`
        SELECT id, revoked_at IS NOT NULL AS revoked FROM badge_grants WHERE user_id = ${userId} AND badge_key = ${badgeKey} AND scope_key = ${scopeKey}`;
      if (!grant) throw new Error(`${badgeKey} grant not written for ${userId} ${scopeKey}`);
      if (!grant.revoked) grantIds.push(grant.id);
      await receipt(r.key, r.kind, grant.revoked ? null : grant.id, { badge: badgeKey, scope: scopeKey, grade, ...(grant.revoked ? { withheld: 'revoked' } : {}) });
    } else {
      const productId = products.get(r.slug!);
      if (!productId) throw new SeasonAwardsRefused('catalogue', `Item ${r.slug} is missing from store_products`);
      const ref = `${source}:${r.slug}`;
      await grantEarnedItemInTx(tx, userId, productId, ref);
      // The receipt is checked, not assumed: the item must be in the inventory now.
      const [held] = await q<Array<{ n: number }>>`SELECT count(*)::int AS n FROM user_inventory WHERE user_id = ${userId} AND product_id = ${productId}`;
      if (!held || held.n < 1) throw new Error(`item ${r.slug} not in ${userId}'s inventory after its grant`);
      itemRefs.push(ref);
      await receipt(r.key, 'item', productId, { slug: r.slug });
    }
  }
  // The recap reveals these rewards: the ordinary unlock notices they created are marked seen, so nothing plays twice.
  // An item a badge grant hands over by itself carries the source `grant:<grant id>`.
  itemRefs.push(...grantIds.map((id) => `grant:${id}`));
  if (grantIds.length || itemRefs.length) {
    await q`
      UPDATE unlock_events SET seen_at = now()
       WHERE user_id = ${userId} AND seen_at IS NULL
         AND ((payload->>'grantId') = ANY(${grantIds}::text[]) OR (kind = 'item' AND (payload->>'source') = ANY(${itemRefs}::text[])))`.catch(() => undefined);
  }
  return 'granted';
}

export async function grantSeason(season: number, opts: { limit?: number; concurrency?: number; rate?: number; log?: (line: string) => void } = {}): Promise<GrantReport> {
  await migrated();
  if (badgesMode() === 'off') throw new SeasonAwardsRefused('flags_off', 'SEASON3_BADGES_ENABLED is off: the badges and titles would not be written');
  const { result, digest, run } = await storedResult(season);
  assertCurrentRules(run);
  if (run.approved_digest !== run.digest) throw new SeasonAwardsRefused('not_approved', `Season ${season} is not approved (run with --approve ${run.digest} after checking the list)`);
  if (digest !== run.approved_digest) throw new SeasonAwardsRefused('digest', `The frozen result of season ${season} no longer matches the approved digest; nothing granted`);

  const slugs = new Set<string>();
  const byUser = new Map<string, AwardRow[]>();
  for (const a of result.awards) (byUser.get(a.userId) ?? byUser.set(a.userId, []).get(a.userId)!).push(a);
  for (const r of result.recaps) for (const x of rewardsOf(season, r, byUser.get(r.userId) ?? [])) if (x.slug) slugs.add(x.slug);
  const products = new Map((await sql<Array<{ slug: string; id: string }>>`SELECT slug, id FROM store_products WHERE slug = ANY(${[...slugs]}::text[])`).map((p) => [p.slug, p.id]));
  const missing = [...slugs].filter((s) => !products.has(s));
  if (missing.length) throw new SeasonAwardsRefused('catalogue', `Missing store_products: ${missing.join(', ')}`);

  // Owed = members still eligible now (an account deleted, banned or made staff since the freeze is left out, never
  // retried forever) who miss a receipt. Done when no eligible member owes anything.
  const owedNow = async () => {
    const receipts = new Map((await sql<Array<{ user_id: string; n: number }>>`
      SELECT user_id, count(*)::int AS n FROM season_award_receipts WHERE season = ${season} GROUP BY user_id`).map((r) => [r.user_id, r.n]));
    const candidates = result.recaps.filter((r) => (receipts.get(r.userId) ?? 0) < rewardsOf(season, r, byUser.get(r.userId) ?? []).length);
    if (candidates.length === 0) return { owed: [], ineligible: 0 };
    const eligible = new Set((await sql<Array<{ id: string }>>`
      SELECT u.id FROM users u WHERE u.id = ANY(${candidates.map((r) => r.userId)}::uuid[]) AND ${sql.unsafe(GRANT_ELIGIBLE_SQL)}`).map((r) => r.id));
    const owed = candidates.filter((r) => eligible.has(r.userId));
    return { owed, ineligible: candidates.length - owed.length };
  };
  const { owed, ineligible } = await owedNow();
  // Winners first: members with named awards (not the everyone tier), then by how many rewards they are owed (frames,
  // Regular), then everyone else's participation badge. Stable, so a resumed run continues in the same order.
  const named = (r: (typeof owed)[number]) => (byUser.get(r.userId) ?? []).filter((x) => AWARD_BY_KEY.get(x.award)?.group !== 'everyone').length;
  const weight = (r: (typeof owed)[number]) => named(r) * 1000 + rewardsOf(season, r, byUser.get(r.userId) ?? []).length;
  const ordered = [...owed].sort((a, b) => weight(b) - weight(a));
  const batch = ordered.slice(0, opts.limit ?? ordered.length);
  let granted = 0;
  let skipped = 0;
  let deferredLeft = 0;

  // One grant runner per season, across machines: a session advisory lock held for the whole run. It takes one pooled
  // connection for the run, so the workers need at least one more.
  if (dbPoolStats().max < 2) throw new SeasonAwardsRefused('not_frozen', 'Refused: the grant needs DB_POOL_MAX of at least 2 (one connection holds the run lock)');
  const lockConn = await sql.reserve();
  try {
    const [{ locked } = { locked: false }] = await lockConn<Array<{ locked: boolean }>>`SELECT pg_try_advisory_lock(hashtext(${`season_awards_grant:${season}`})) AS locked`;
    if (!locked) throw new SeasonAwardsRefused('not_frozen', `Refused: another grant for Season ${season} is running`);

    // Members are independent (own rows, a receipt per reward): several workers, each member in its own short
    // transaction. A member whose rows are busy (live match settling) is not waited on: lock_timeout 2 s, then the
    // member goes to the back of the queue (up to 3 passes; still busy = left for the next run). A failure stops every
    // worker before its next transaction and is rethrown; the run is resumable. Deadlocks/serialization retry.
    const workers = Math.max(1, Math.min(opts.concurrency ?? 1, 8, dbPoolStats().max - 1, Math.max(1, dbPoolStats().limit - 2)));
    // Speed cap: a shared pacer with no catch-up (a stall never turns into a burst); retries take a slot too.
    const slotMs = opts.rate && opts.rate > 0 ? 1000 / opts.rate : 0;
    // The start time is taken when a worker is actually free to start (re-checked after every sleep), so a delayed event
    // loop never releases several overdue starts at once.
    let lastStart = 0;
    const pace = async () => {
      if (slotMs <= 0) return;
      for (;;) {
        const now = Date.now();
        const due = lastStart + slotMs;
        if (now >= due) {
          lastStart = now;
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, due - now));
      }
    };
    let failure: unknown = null;
    const code = (e: unknown) => (e as { code?: string })?.code ?? '';
    let queue = batch;
    for (let pass = 1; pass <= 3 && queue.length > 0 && failure === null; pass += 1) {
      const busy: typeof batch = [];
      let next = 0;
      const worker = async () => {
        while (failure === null && next < queue.length) {
          const r = queue[next++]!;
          for (let attempt = 1; ; attempt += 1) {
            await pace();
            if (failure !== null) return;
            try {
              const outcome = await sql.begin(async (tx) => {
                await db(tx)`SET LOCAL lock_timeout = '2s'`;
                return grantMemberInTx(tx, season, r.userId, r, byUser.get(r.userId) ?? [], products);
              });
              if (outcome === 'granted') granted += 1;
              else skipped += 1;
              break;
            } catch (error) {
              if (code(error) === '55P03') {
                busy.push(r);
                break;
              }
              if (attempt < 4 && (code(error) === '40P01' || code(error) === '40001')) {
                await new Promise((resolve) => setTimeout(resolve, 250 * attempt + Math.floor(Math.random() * 250)));
                continue;
              }
              failure ??= error;
              return;
            }
          }
          if ((granted + skipped) % 500 === 0) opts.log?.(`… ${granted + skipped} of ${batch.length}`);
        }
      };
      await Promise.allSettled(Array.from({ length: workers }, worker));
      if (busy.length) opts.log?.(`pass ${pass}: ${busy.length} members busy (live play), retried after the rest`);
      queue = busy;
    }
    deferredLeft = failure === null ? queue.length : 0;
    if (failure !== null) throw failure;
  } finally {
    await lockConn`SELECT pg_advisory_unlock(hashtext(${`season_awards_grant:${season}`}))`.catch(() => undefined);
    lockConn.release();
  }
  if (deferredLeft) opts.log?.(`${deferredLeft} members still busy: run again to finish them`);
  const remaining = (await owedNow()).owed.length;
  const completed = remaining === 0;
  if (completed) await sql`UPDATE season_award_runs SET granted_at = coalesce(granted_at, now()) WHERE season = ${season}`;
  return { granted, skipped, ineligible, remaining, completed };
}

export async function publishSeason(season: number, opensAt = new Date()): Promise<{ opensAt: Date; closesAt: Date }> {
  await migrated();
  const { run } = await storedResult(season);
  if (!run.granted_at) throw new SeasonAwardsRefused('not_granted', `Season ${season} is not fully granted yet`);
  const closesAt = new Date(opensAt.getTime() + RECAP_DAYS * 86_400_000);
  await sql`
    UPDATE season_award_runs SET published_at = coalesce(published_at, now()), opens_at = coalesce(opens_at, ${opensAt}), closes_at = coalesce(closes_at, ${closesAt})
     WHERE season = ${season}`;
  const [row] = await sql<Array<{ opens_at: Date; closes_at: Date }>>`SELECT opens_at, closes_at FROM season_award_runs WHERE season = ${season}`;
  return { opensAt: row!.opens_at, closesAt: row!.closes_at };
}

/** The human-readable list the owner signs off: every individual award and the team, by member id and nickname. */
export async function formatResult(result: SeasonResult, digest: string): Promise<string> {
  const ids = [...new Set([...result.awards.filter((a) => AWARD_BY_KEY.get(a.award)!.group !== 'everyone').map((a) => a.userId), ...result.tots.map((t) => t.userId)])];
  const names = new Map((await sql<Array<{ id: string; nickname: string | null; country: string | null }>>`SELECT id, nickname, country FROM users WHERE id = ANY(${ids}::uuid[])`).map((u) => [u.id, `${u.nickname ?? '?'} (${u.country ?? '–'})`]));
  const lines = [
    `Season ${result.season} · ${result.from} → ${result.to} · ${result.seasonDays} days · rules v${result.rulesVersion}`,
    `Members ${result.totals.members} · 5+ days ${result.totals.frame} · 20+ days ${result.totals.regular} · placed ${result.totals.placed}`,
    '', 'Awards:',
    ...result.awards.filter((a) => AWARD_BY_KEY.get(a.award)!.group !== 'everyone').map((a) => `  ${a.award}${a.scope ? `:${a.scope}` : ''}  ${names.get(a.userId)}  ${a.userId}  ${JSON.stringify(a.params)}`),
    '', 'Team of the Season:',
    ...result.tots.map((t) => `  ${t.slot.padEnd(4)} ${t.game.padEnd(16)} #${t.gameRank}  ${names.get(t.userId)}  ${t.userId}  ${JSON.stringify(t.params)}`),
    '', `Digest: ${digest}`,
  ];
  return lines.join('\n');
}
