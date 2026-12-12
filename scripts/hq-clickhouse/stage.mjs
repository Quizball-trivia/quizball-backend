import { execFileSync } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';
import postgres from 'postgres';
import { compute } from './compute.mjs';
import { project, reference } from './source.mjs';
import { snapshotIds } from '../../src/modules/analytics-board/analytics-board.snapshot-ids.ts';
import { georgiaToday } from '../../src/modules/analytics-board/analytics-board.days.ts';

const verify = process.argv.includes('--verify');
const publish = process.argv.includes('--publish');
const bucket = 'hq-analytics-snapshots';
const host = process.env.HQ_SSH_HOST;
const ref = process.env.HQ_STAGING_REF;
const railwayProject = process.env.HQ_RAILWAY_PROJECT;
const route = '/object/' + bucket + '/board-v1.json';

async function main() {
  if (!ref || !railwayProject || !host || !/^[a-z]{20}$/.test(ref)) throw Error('Missing staging coordinates');
  const env = JSON.parse(
    execFileSync(
      'railway',
      ['variable', 'list', '-p', railwayProject, '-e', 'staging', '-s', 'quizball-backend', '--json'],
      { encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'] },
    ),
  );
  const url = new URL(env.DATABASE_URL);
  const key = env.SUPABASE_SERVICE_ROLE_KEY;
  if (
    env.NODE_ENV !== 'staging' ||
    env.SUPABASE_URL !== 'https://' + ref + '.supabase.co' ||
    url.username !== 'postgres.' + ref ||
    !url.hostname.endsWith('.pooler.supabase.com') ||
    !key ||
    !env.ANALYTICS_INTERNAL_EMAILS
  )
    throw Error('Staging guard failed');
  const ctx = {
    hasAnonCol: true,
    internal: env.ANALYTICS_INTERNAL_EMAILS.split(',')
      .map((e) => e.trim().toLowerCase())
      .filter(Boolean),
  };
  const db = postgres({
    host: url.hostname,
    port: 6543,
    username: url.username,
    password: decodeURIComponent(url.password),
    database: 'postgres',
    ssl: 'verify-full',
    max: 1,
    prepare: false,
    connect_timeout: 6,
    onnotice: () => {},
  });
  let data, expected;
  try {
    await db.begin('isolation level repeatable read read only', async (tx) => {
      await tx`SET LOCAL statement_timeout='3s'`;
      await tx`SET LOCAL lock_timeout='200ms'`;
      data = await project(tx, ctx);
      if (verify) {
        // Only the one-off comparison runs the old board SQL.
        await tx`SET LOCAL jit=off`;
        expected = await reference(tx, ctx, snapshotIds);
      }
    });
  } finally {
    await db.end({ timeout: 1 });
  }
  const tiles = compute(data, host);
  if (data.today !== georgiaToday()) throw Error('Georgia day rolled over');
  if (verify) {
    const mismatches = Object.keys({ ...tiles, ...expected }).filter(
      (id) =>
        !isDeepStrictEqual(tiles[id], expected[id]) ||
        !isDeepStrictEqual(Object.keys(tiles[id]?.[0] ?? {}), Object.keys(expected[id]?.[0] ?? {})),
    );
    if (mismatches.length) throw Error('Parity mismatch ' + mismatches.join(','));
  }
  const payload = JSON.stringify({ version: 1, computedAt: data.computedAt, tiles });
  if (
    Buffer.byteLength(payload) > 1048576 ||
    Object.keys(tiles).length !== snapshotIds.length ||
    snapshotIds.some((id) => !Array.isArray(tiles[id]))
  )
    throw Error('Invalid snapshot');
  const storage = async (path, method = 'GET', body) => {
    const response = await fetch(env.SUPABASE_URL + '/storage/v1' + path, {
      method,
      headers: {
        apikey: key,
        Authorization: 'Bearer ' + key,
        'Content-Type': 'application/json',
        'Cache-Control': 'no-cache',
        ...(path === route ? { 'x-upsert': 'true' } : {}),
      },
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(6000),
    });
    if (!response.ok) throw Error('Storage ' + method + ' ' + response.status);
    return response.json();
  };
  if (publish) {
    if (verify && process.argv.includes('--init')) {
      const buckets = await storage('/bucket');
      if (!buckets.some((b) => b.id === bucket))
        await storage(
          '/bucket',
          'POST',
          JSON.stringify({
            id: bucket,
            name: bucket,
            public: false,
            file_size_limit: 1048576,
            allowed_mime_types: ['application/json'],
          }),
        );
    }
    const meta = await storage('/bucket/' + bucket);
    if (meta.public !== false || meta.id !== bucket) throw Error('Private bucket required');
    await storage(route, 'POST', payload);
    const readback = await storage('/object/authenticated/' + bucket + '/board-v1.json?v=' + Date.now());
    if (!isDeepStrictEqual(readback, JSON.parse(payload))) throw Error('Readback mismatch');
  }
  console.log(
    JSON.stringify({
      at: data.computedAt,
      verify,
      publish,
      events: data.events.length,
      partnerDays: data.derby.length,
      charts: Object.keys(tiles).length,
      rows: Object.values(tiles).reduce((n, r) => n + r.length, 0),
      bytes: Buffer.byteLength(payload),
    }),
  );
}
main().catch((e) => {
  // Never log raw driver messages, subprocess output, credentials or data.
  console.error(
    new Date().toISOString(),
    'Staging job failed',
    e.code ?? '',
    /^(Parity mismatch|Storage |ClickHouse |Private bucket|Readback mismatch|Staging |Ambiguous |Invalid snapshot|Georgia day)/.test(
      e.message,
    )
      ? e.message.slice(0, 120)
      : 'Check staging input and connectivity',
  );
  process.exitCode = 1;
});
