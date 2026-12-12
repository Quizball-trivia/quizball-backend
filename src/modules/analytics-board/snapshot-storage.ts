import { config } from '../../core/config.js';

const maxBytes = 1024 * 1024;
export async function downloadSnapshot(file: 'board-v1.json' | 'overview-v2.json'): Promise<unknown> {
  const key = config.SUPABASE_SERVICE_ROLE_KEY;
  if (!key || !config.SUPABASE_URL) throw new Error('Missing snapshot storage configuration');
  const url = new URL('/storage/v1/object/authenticated/hq-analytics-snapshots/' + file, config.SUPABASE_URL);
  // The storage CDN can briefly serve the old object even with no-cache.
  url.searchParams.set('v', String(Math.floor(Date.now() / 5_000)));
  const response = await fetch(url, {
    headers: { apikey: key, Authorization: `Bearer ${key}`, 'Cache-Control': 'no-cache' },
    signal: AbortSignal.timeout(2000),
    redirect: 'error',
  });
  if (!response.ok || !response.body || Number(response.headers.get('content-length')) > maxBytes) {
    await response.body?.cancel();
    throw new Error('Snapshot unavailable');
  }
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    if (bytes > maxBytes) throw new Error('Snapshot too large');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
