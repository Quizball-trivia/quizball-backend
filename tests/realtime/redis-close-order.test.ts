import { beforeEach, describe, expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => {
  const closed: string[] = [];
  let made = 0;
  /** What the server still delivers while the subscriber says goodbye. */
  const state = { onSubscriberQuit: null as null | (() => void), subscriberHangs: false, reconnecting: [] as string[] };
  function client(name: string): Record<string, unknown> {
    const self = {
      isOpen: false,
      get isReady() { return self.isOpen && !state.reconnecting.includes(name); },
      disconnect: async () => { self.isOpen = false; closed.push(`${name} dropped`); },
      connect: async () => { self.isOpen = true; },
      on: () => self,
      removeListener: () => self,
      duplicate: () => client('subscriber'),
      unsubscribe: async () => { throw new Error('The client is closed'); },
      publish: async () => {
        if (!self.isOpen) throw new Error('The client is closed');
        return 1;
      },
      quit: async () => {
        if (name === 'subscriber' && state.subscriberHangs) await new Promise(() => undefined);
        self.isOpen = false;
        await new Promise((resolve) => { setImmediate(resolve); });
        if (name === 'subscriber') state.onSubscriberQuit?.();
        closed.push(name);
      },
    };
    return self;
  }
  return { closed, state, createClient: () => client(['command', 'publisher'][made++ % 2]!) };
});
vi.mock('redis', () => ({ createClient: fake.createClient }));
vi.mock('../../src/core/config.js', () => ({ config: { REDIS_URL: 'redis://localhost:6379' } }));
vi.mock('../../src/core/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn(), debug: vi.fn() } }));

const { initRedisClients, closeRedisClients } = await import('../../src/realtime/redis.js');
const { logger } = await import('../../src/core/logger.js');

beforeEach(() => {
  fake.closed.length = 0;
  fake.state.onSubscriberQuit = null;
  fake.state.subscriberHangs = false;
  fake.state.reconnecting = [];
  vi.mocked(logger.warn).mockClear();
});

describe('closing Redis', () => {
  it('still answers another server whose request arrives while the subscriber closes', async () => {
    const { pubClient } = await initRedisClients();
    let answer: Promise<number> | undefined;
    // The adapter publishes only after a few awaits of its own.
    fake.state.onSubscriberQuit = () => {
      answer = (async () => { for (let i = 0; i < 20; i += 1) await null; return pubClient.publish('response', 'mine'); })();
    };
    await closeRedisClients();
    expect(await answer).toBe(1);
    expect(fake.closed[0]).toBe('subscriber');
    expect([...fake.closed].sort()).toEqual(['command', 'publisher', 'subscriber']);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('a subscriber that never says goodbye does not keep the others open', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await initRedisClients();
      fake.state.subscriberHangs = true;
      const closing = closeRedisClients();
      await vi.advanceTimersByTimeAsync(2_000);
      await closing;
      expect([...fake.closed].sort()).toEqual(['command', 'publisher']);
    } finally { vi.useRealTimers(); }
  });

  it('drops the connections that are reconnecting: a QUIT would wait for ever', async () => {
    await initRedisClients();
    fake.state.reconnecting = ['subscriber', 'publisher'];
    await closeRedisClients();
    expect([...fake.closed].sort()).toEqual(['command', 'publisher dropped', 'subscriber dropped']);
  });

  it('does not close twice what the watchdog closed meanwhile', async () => {
    const { pubClient } = await initRedisClients();
    vi.mocked(logger.error).mockClear();
    let dropped: Promise<unknown> | undefined;
    fake.state.onSubscriberQuit = () => { dropped = pubClient.disconnect(); };
    await closeRedisClients();
    await dropped;
    expect([...fake.closed].sort()).toEqual(['command', 'publisher dropped', 'subscriber']);
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('a publish the adapter does not look at never becomes an unhandled rejection', async () => {
    const { pubClient } = await initRedisClients();
    await closeRedisClients();
    await expect(pubClient.publish('channel', 'late')).resolves.toBe(0);
    await expect(pubClient.publish('channel', 'later')).resolves.toBe(0);
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it('failed unsubscribes neither reject nor fill the log', async () => {
    vi.useFakeTimers({ now: Date.now() + 60_000, toFake: ['Date'] });
    try {
      const { subClient } = await initRedisClients();
      for (let i = 0; i < 20; i += 1) await expect(subClient.unsubscribe(`room-${i}`)).resolves.toBeUndefined();
      expect(logger.warn).toHaveBeenCalledTimes(1);
      await closeRedisClients();
    } finally { vi.useRealTimers(); }
  });
});
