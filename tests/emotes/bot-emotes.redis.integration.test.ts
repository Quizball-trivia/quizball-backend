import { randomUUID } from 'node:crypto';
import { createClient } from 'redis';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

/** The claim's script against a real Redis: set BOT_EMOTES_REDIS_URL to one that may be written to. */
const url = process.env.BOT_EMOTES_REDIS_URL;
const held = vi.hoisted(() => ({ client: null as unknown }));
vi.mock('../../src/realtime/redis.js', async (original) => ({ ...(await original<object>()), getRedisClient: () => held.client }));
const { claimBotMoment, claimBotWord } = await import('../../src/modules/emotes/bot-emotes.js');

describe.skipIf(!url)('what a computer player may say, in Redis', () => {
  const contest = `test-${randomUUID()}`;
  const client = createClient({ url });
  const cool = (bot: string) => client.del(`bot-emotes:${contest}:${bot}:apart`);
  beforeAll(async () => { await client.connect(); held.client = client; });
  afterAll(async () => {
    const keys = await client.keys(`bot-emotes:${contest}*`);
    if (keys.length) await client.del(keys);
    await client.quit();
  });

  it('lets one of many claims through, and leaves time between two', async () => {
    const all = await Promise.all(Array.from({ length: 20 }, () => claimBotWord(contest, 'one', ['clown', 'yawn', 'violin'])));
    expect(all.filter(Boolean)).toEqual(['clown']);
    expect(await claimBotWord(contest, 'one', ['yawn'])).toBeNull();
    expect(await client.pTTL(`bot-emotes:${contest}:one:apart`)).toBeGreaterThan(5_000);
    expect(await claimBotWord(contest, 'one', ['free_points'], { once: 'result' })).toBeNull();
    await cool('one');
    expect(await claimBotWord(contest, 'one', ['clown', 'yawn'])).toBe('yawn');
    // The result was turned away above, not used up.
    await cool('one');
    expect(await claimBotWord(contest, 'one', ['free_points'], { once: 'result' })).toBe('free_points');
    await cool('one');
    expect(await claimBotWord(contest, 'one', ['one_handed'], { once: 'result' })).toBeNull();
  });

  it('keeps the result for one of them', async () => {
    const all = await Promise.all(Array.from({ length: 10 }, (_, i) => claimBotWord(contest, 'two', [i % 2 ? 'free_points' : 'one_handed'], { once: 'result' })));
    expect(all.filter(Boolean)).toHaveLength(1);
  });

  it('says a line once at a table, and uses up nothing when it is turned away', async () => {
    const all = await Promise.all(['a', 'b', 'c'].map((bot) => claimBotWord(contest, bot, ['basketball', 'yawn', 'violin'], { table: true, most: 1 })));
    expect([...all].sort()).toEqual(['basketball', 'violin', 'yawn']);
    expect(await client.ttl(`bot-emotes:${contest}:line:basketball`)).toBeGreaterThan(3_600);
    expect(await client.ttl(`bot-emotes:${contest}:line:yawn`)).toBeLessThanOrEqual(360);
    await cool('a');
    expect(await claimBotWord(contest, 'a', ['no_defence'], { table: true, most: 1 })).toBeNull();
    expect(await claimBotWord(contest, 'd', ['no_defence'], { table: true, most: 1 })).toBe('no_defence');
  });

  it('counts free words apart, and gives a shared moment to one', async () => {
    const free = await Promise.all(['e', 'f'].map((bot) => claimBotWord(contest, bot, ['overpaid'], { free: 'lot-1', table: true })));
    expect(free.filter(Boolean)).toHaveLength(1);
    expect(await client.exists(`bot-emotes:${contest}:e:said`)).toBe(0);
    expect((await Promise.all(Array.from({ length: 5 }, () => claimBotMoment(contest, 'final')))).filter(Boolean)).toHaveLength(1);
  });
});
