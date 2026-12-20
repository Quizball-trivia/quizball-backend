/**
 * One-off (owner 2026-12-20): ranked tickets were removed for good, so players get coins back for
 * ticket packs bought in the 7 days before the cutoff, as far as their balance shows them unspent.
 * Everyone else's tickets simply stop mattering. Same policy as the 2026-12-12 refund.
 *
 *   unspent tickets = min(balance at snapshot time, tickets bought in the window)
 *   refund          = floor(unspent × the player's average coin price per ticket in the window)
 *
 * The balance cannot tell bought tickets from refilled ones, so this is an estimate in the
 * player's favour. The snapshot refuses to run while the refill job is still scheduled, so it
 * only sees frozen balances; take it after the ticket-free backend is live (nothing spends then).
 * A purchase already covered by the 2026-12-12 refund (made before that player's 12-12 credit)
 * is never counted again. The cutoff is when the refill stopped (the deploy of the migration).
 *
 * Step 1 (read only) writes a new manifest outside the repo and prints the sha256 of its bytes
 * (`shasum -a 256 <file>` gives the same) for the owner to approve:
 *   npx tsx scripts/refund-removed-ticket-packs-2026-12-20.ts --until <cutoff, e.g. 2026-12-21T12:00:00+04:00> --out ~/refund.json
 * Step 2 pays exactly that file, on the database it was taken from. Each credit is a manual
 * adjustment keyed per player; a rerun skips players already paid the same amount and stops on
 * any ledger entry that disagrees:
 *   npx tsx scripts/refund-removed-ticket-packs-2026-12-20.ts --apply --manifest ~/refund.json --sha256 <hash> --actor <admin id> [--notify]
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { config } from '../src/core/config.js';
import { sql, withStatementTimeout } from '../src/db/index.js';
import { storeService } from '../src/modules/store/store.service.js';
import type { StoreTransactionLogRow } from '../src/modules/store/store.types.js';

const WINDOW_DAYS = 7;
// Must differ from the 2026-12-12 refund: its key was per player only and would collide.
const REASON = 'ticket_removal_refund_2026_12_20';
// The 2026-12-12 refund's key; its purchases are excluded here.
const PREVIOUS_REFUND_KEY_PREFIX = 'ticket_removal_refund:';
const REFILL_JOB = 'refill-tickets-every-4h';

interface RefundRow {
  user_id: string;
  tickets_bought: number;
  coins_paid: number;
  balance: number;
  unused: number;
  refund: number;
}

interface Manifest {
  campaign: string;
  database: string;
  until: string;
  windowDays: number;
  rows: RefundRow[];
}

function arg(name: string): string | null {
  const index = process.argv.indexOf(name);
  return index > -1 ? process.argv[index + 1] ?? null : null;
}

function fail(message: string): never {
  throw new Error(message);
}

const sha256 = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
const idempotencyKey = (userId: string) => `${REASON}:${userId}`;

/** Supabase project ref (pooler user `postgres.<ref>` or host `db.<ref>.supabase.co`), else host:port/database. */
function databaseIdentity(): string {
  const url = new URL(config.DATABASE_URL ?? fail('DATABASE_URL is not set'));
  const user = decodeURIComponent(url.username);
  if (user.startsWith('postgres.') && url.hostname.endsWith('.pooler.supabase.com')) return user.slice('postgres.'.length);
  const direct = /^db\.([a-z0-9]+)\.supabase\.co$/.exec(url.hostname);
  if (direct) return direct[1]!;
  return `${url.hostname}:${url.port || '5432'}${url.pathname}`;
}

function ledgerMatches(entry: StoreTransactionLogRow, row: RefundRow): boolean {
  const paidMinor = entry.coins_delta_minor == null ? entry.coins_delta * 100 : Number(entry.coins_delta_minor);
  return entry.user_id === row.user_id && paidMinor === row.refund * 100;
}

async function assertRefillStopped(): Promise<void> {
  const scheduled = await withStatementTimeout(async (tx) => {
    const [cron] = await tx.unsafe<{ present: boolean }[]>("SELECT to_regclass('cron.job') IS NOT NULL AS present");
    if (!cron?.present) return false;
    const [job] = await tx.unsafe<{ scheduled: boolean }[]>(
      'SELECT EXISTS (SELECT 1 FROM cron.job WHERE jobname = $1) AS scheduled',
      [REFILL_JOB]
    );
    return Boolean(job?.scheduled);
  });
  if (scheduled) fail(`${REFILL_JOB} is still scheduled, so balances are not frozen yet`);
}

async function snapshot(untilIso: string): Promise<RefundRow[]> {
  return withStatementTimeout((tx) => tx.unsafe<RefundRow[]>(`
    WITH previous_refund AS (
      SELECT p.user_id, MAX(p.created_at) AS paid_at
      FROM store_transaction_logs p
      WHERE p.event_type = 'manual_adjustment_succeeded'
        AND p.idempotency_key = $3 || p.user_id::text
      GROUP BY p.user_id
    ),
    bought AS (
      SELECT l.user_id, SUM(l.tickets_delta)::int AS tickets_bought, SUM(-l.coins_delta)::bigint AS coins_paid
      FROM store_transaction_logs l
      LEFT JOIN previous_refund pr ON pr.user_id = l.user_id
      WHERE l.event_type = 'fulfillment_succeeded'
        AND l.outcome = 'success'
        AND l.tickets_delta > 0
        AND l.coins_delta < 0
        AND l.user_id IS NOT NULL
        AND l.created_at > $1::timestamptz - make_interval(days => $2)
        AND l.created_at <= $1::timestamptz
        AND (pr.paid_at IS NULL OR l.created_at > pr.paid_at)
      GROUP BY l.user_id
    )
    SELECT b.user_id, b.tickets_bought, b.coins_paid::int AS coins_paid, u.tickets AS balance,
           LEAST(u.tickets, b.tickets_bought) AS unused,
           FLOOR(LEAST(u.tickets, b.tickets_bought) * b.coins_paid::numeric / b.tickets_bought)::int AS refund
    FROM bought b
    JOIN users u ON u.id = b.user_id
    WHERE u.is_ai = false AND u.is_deleted = false AND u.deleted_at IS NULL
    ORDER BY refund DESC, b.user_id
  `, [untilIso, WINDOW_DAYS, PREVIOUS_REFUND_KEY_PREFIX]));
}

async function findLedgerEntry(userId: string): Promise<StoreTransactionLogRow | null> {
  return withStatementTimeout(async (tx) => {
    const [row] = await tx.unsafe<StoreTransactionLogRow[]>(
      `SELECT *
       FROM store_transaction_logs
       WHERE event_type = 'manual_adjustment_succeeded'
         AND idempotency_key = $1
       ORDER BY created_at DESC
       LIMIT 1`,
      [idempotencyKey(userId)]
    );
    return row ?? null;
  });
}

async function writeManifest(): Promise<void> {
  const until = arg('--until');
  const out = arg('--out');
  // An offset-less timestamp would be read in the local timezone of whoever runs this.
  if (!until || !/(Z|[+-]\d{2}:?\d{2})$/.test(until) || Number.isNaN(Date.parse(until))) {
    fail('--until <ISO timestamp with Z or an explicit offset> is required');
  }
  if (!out) fail('--out <new manifest path, outside the repo> is required');

  await assertRefillStopped();
  const untilIso = new Date(until).toISOString();
  const rows = (await snapshot(untilIso)).filter((row) => row.refund > 0);
  const manifest: Manifest = { campaign: REASON, database: databaseIdentity(), until: untilIso, windowDays: WINDOW_DAYS, rows };
  const bytes = `${JSON.stringify(manifest, null, 2)}\n`;
  writeFileSync(out, bytes, { flag: 'wx', mode: 0o600 });

  console.log(`Database: ${manifest.database}  window: ${WINDOW_DAYS} days up to ${untilIso}`);
  console.log(
    `Refunded players: ${rows.length}  unspent tickets: ${rows.reduce((s, r) => s + r.unused, 0)}  coins: ${rows.reduce((s, r) => s + r.refund, 0)}`
  );
  if (rows[0]) console.log(`Largest refund: ${rows[0].refund}`);
  console.log(`Manifest: ${out}\nsha256:   ${sha256(bytes)}`);
  console.log('Nothing credited. Pay it with --apply --manifest <path> --sha256 <hash> --actor <admin id>.');
}

async function applyManifest(): Promise<void> {
  const path = arg('--manifest');
  const expected = arg('--sha256');
  const actor = arg('--actor');
  if (!path || !expected || !actor) fail('--apply needs --manifest, --sha256 and --actor <admin user id>');

  const bytes = readFileSync(path);
  const actual = sha256(bytes);
  if (actual !== expected) fail(`Manifest sha256 is ${actual}, not the approved ${expected}`);
  const manifest = JSON.parse(bytes.toString('utf8')) as Manifest;
  // The 2026-12-12 manifest has the same shape; without this check it would be paid a second time.
  if (manifest.campaign !== REASON) fail(`Manifest is not from the ${REASON} refund (campaign: ${manifest.campaign ?? 'none'})`);
  if (manifest.database !== databaseIdentity()) {
    fail(`Manifest was taken from ${manifest.database}, but DATABASE_URL points at ${databaseIdentity()}`);
  }

  let applied = 0;
  let alreadyPaid = 0;
  const stopIfDifferent = (entry: StoreTransactionLogRow, row: RefundRow) => {
    if (!ledgerMatches(entry, row)) {
      fail(
        `Ledger already holds ${idempotencyKey(row.user_id)} for ${entry.user_id} / ${entry.coins_delta} coins, ` +
          `but the manifest says ${row.refund}. Stopped after ${applied} credits.`
      );
    }
  };
  for (const row of manifest.rows) {
    const existing = await findLedgerEntry(row.user_id);
    if (existing) {
      stopIfDifferent(existing, row);
      alreadyPaid += 1;
      continue;
    }
    const result = await storeService.applyManualAdjustment(actor, {
      userId: row.user_id,
      coinsDelta: row.refund,
      reason: REASON,
      idempotencyKey: idempotencyKey(row.user_id),
      notify: process.argv.includes('--notify'),
    });
    if (result.applied) {
      applied += 1;
      continue;
    }
    // Another writer committed this key between the check and the credit.
    const committed = await findLedgerEntry(row.user_id);
    if (!committed) fail(`${idempotencyKey(row.user_id)} reported as replayed but no ledger entry exists`);
    stopIfDifferent(committed, row);
    alreadyPaid += 1;
  }
  console.log(`Credited ${applied} players; ${alreadyPaid} were already paid this amount.`);
}

(process.argv.includes('--apply') ? applyManifest() : writeManifest())
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(() => sql.end());
