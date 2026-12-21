// Run inside the target backend environment. No public control endpoint.
import { createClient } from 'redis';
import { config } from '../core/config.js';
import { rolloutKey, STEPS } from '../modules/auth/jwks-rollout.js';

async function main() {
  const [target, command, minutes, ...extra] = process.argv.slice(2);
  if (target !== config.NODE_ENV || !config.REDIS_URL || !config.SUPABASE_URL)
    throw Error('Specify the matching backend environment, with Redis and Supabase configured');
  if (config.SUPABASE_JWKS_URL) throw Error('Explicit JWKS override bypasses gradual rollout. Remove it first.');
  const key = rolloutKey(target, config.SUPABASE_URL);
  const client = createClient({ url: config.REDIS_URL, socket: { reconnectStrategy: false } });
  client.on('error', () => console.error('Redis unavailable'));
  await client.connect();
  try {
    if (command === 'off') {
      await client.del(key);
      console.log('Cleared rollout. Check both replica logs.');
      return;
    }
    const raw = await client.get(key);
    const current = raw ? JSON.parse(raw) : null;
    if (command === 'status') {
      console.log(JSON.stringify({ target, plan: current, ttlSeconds: await client.ttl(key) }));
      return;
    }
    const percent = Number(command);
    const ttl = Number(minutes);
    if (extra.length || !STEPS.includes(percent) || !percent || !Number.isInteger(ttl) || ttl < 1 || ttl > 1440)
      throw Error('Use status, off, or <5|25|50|100> <1..1440 minutes>');
    const shadow = process.env.SUPABASE_JWKS_SHADOW_START;
    if (shadow && !(Date.now() >= Date.parse(shadow) + 86_400_000)) throw Error('Shadow window not finished');
    const previous = current?.percent ?? 0;
    if (!STEPS.includes(previous) || STEPS.indexOf(percent) > STEPS.indexOf(previous) + 1)
      throw Error('Advance only one step at a time');
    const response = await fetch(new URL('/auth/v1/.well-known/jwks.json', config.SUPABASE_URL),
      { signal: AbortSignal.timeout(5000), redirect: 'error' });
    if (!response.ok || !(await response.json() as { keys: {alg: string}[] }).keys.some(k => k.alg === 'ES256'))
      throw Error('Issuer does not publish ES256 keys');
    const issuedAt = Date.now();
    const plan = { percent, issuedAt, expiresAt: issuedAt + ttl * 60000 };
    const ok = await client.eval(`
      if (redis.call('get', KEYS[1]) or '') ~= ARGV[1] then return 0 end
      redis.call('set', KEYS[1], ARGV[2], 'EX', ARGV[3])
      return 1`, { keys: [key], arguments: [raw ?? '', JSON.stringify(plan), String(ttl * 60)] });
    if (!ok) throw Error('Rollout changed. Read status again.');
    console.log(JSON.stringify({ target, plan }));
  } finally {
    if (client.isOpen) await client.quit();
  }
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : 'Rollout operation failed');
  process.exitCode = 1;
});
