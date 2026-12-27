import net from 'node:net';
import { createClient, type RedisClientType } from 'redis';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/core/config.js', () => ({
  config: { REDIS_URL: 'redis://localhost:6379' },
}));
vi.mock('../../src/core/logger.js', () => ({
  logger: { info: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}));

import { __watchdogTestHooks } from '../../src/realtime/redis.js';

const bulk = (value: string) => `$${Buffer.byteLength(value)}\r\n${value}\r\n`;
const list = (values: string[]) => `*${values.length}\r\n${values.map(bulk).join('')}`;

class FakeRedis {
  readonly sockets = new Set<net.Socket>();
  readonly store = new Map<string, string>();
  readonly channels = new Map<net.Socket, Set<string>>();
  readonly commands: string[] = [];
  holdReplies = false;
  /** Send only this many bytes of the next GET/LRANGE reply, then drop the connection. */
  cutNextReadAt: number | null = null;
  private held: Array<() => void> = [];
  private readonly server = net.createServer((socket) => this.accept(socket));

  async listen(): Promise<string> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    return `redis://127.0.0.1:${(this.server.address() as net.AddressInfo).port}`;
  }

  close(): void {
    this.dropConnections();
    this.server.close();
  }

  dropConnections(): void {
    for (const socket of this.sockets) socket.resetAndDestroy();
  }

  releaseReplies(): void {
    this.holdReplies = false;
    for (const send of this.held.splice(0)) send();
  }

  private accept(socket: net.Socket): void {
    this.sockets.add(socket);
    this.channels.set(socket, new Set());
    let multi: string[] | null = null;
    let input = '';
    socket.on('error', () => {});
    socket.on('close', () => {
      this.sockets.delete(socket);
      this.channels.delete(socket);
    });
    socket.on('data', (chunk) => {
      // One character per byte, as the lengths count bytes.
      input += chunk.toString('latin1');
      for (let args = take(); args; args = take()) {
        const command = args[0]!.toUpperCase();
        this.commands.push(command);
        let reply = this.execute(socket, command, args.slice(1));
        if (command === 'MULTI') {
          multi = [];
        } else if (command === 'EXEC') {
          reply = `*${multi!.length}\r\n${multi!.join('')}`;
          multi = null;
        } else if (multi) {
          multi.push(reply);
          reply = '+QUEUED\r\n';
        }
        this.send(socket, command, reply);
      }
    });

    function take(): string[] | null {
      const header = /^\*(\d+)\r\n/.exec(input);
      if (!header) return null;
      let at = header[0].length;
      const args: string[] = [];
      for (let index = 0; index < Number(header[1]); index += 1) {
        const size = /^\$(\d+)\r\n/.exec(input.slice(at));
        if (!size) return null;
        const start = at + size[0].length;
        at = start + Number(size[1]) + 2;
        if (input.length < at) return null;
        args.push(Buffer.from(input.slice(start, at - 2), 'latin1').toString());
      }
      input = input.slice(at);
      return args;
    }
  }

  private send(socket: net.Socket, command: string, text: string): void {
    const reply = Buffer.from(text);
    if (this.cutNextReadAt !== null && (command === 'GET' || command === 'LRANGE')) {
      socket.end(reply.subarray(0, this.cutNextReadAt));
      this.cutNextReadAt = null;
    } else if (this.holdReplies) {
      this.held.push(() => socket.writable && socket.write(reply));
    } else {
      socket.write(reply);
    }
  }

  private execute(socket: net.Socket, command: string, args: string[]): string {
    const subscribed = this.channels.get(socket)!;
    switch (command) {
      case 'PING':
        return subscribed.size > 0 ? list(['pong', '']) : '+PONG\r\n';
      case 'SET':
        this.store.set(args[0]!, args[1]!);
        return '+OK\r\n';
      case 'GET':
        return this.store.has(args[0]!) ? bulk(this.store.get(args[0]!)!) : '$-1\r\n';
      case 'LRANGE':
        return list(this.store.get(args[0]!)!.split(','));
      case 'BLPOP':
        return '';
      case 'SUBSCRIBE':
      case 'UNSUBSCRIBE':
        return args.map((channel) => {
          if (command === 'SUBSCRIBE') subscribed.add(channel);
          else subscribed.delete(channel);
          return `*3\r\n${bulk(command.toLowerCase())}${bulk(channel)}:${subscribed.size}\r\n`;
        }).join('');
      case 'PUBLISH': {
        const receivers = [...this.channels].filter(([, names]) => names.has(args[0]!));
        for (const [receiver] of receivers) receiver.write(list(['message', args[0]!, args[1]!]));
        return `:${receivers.length}\r\n`;
      }
      default:
        return '+OK\r\n';
    }
  }
}

let redis: FakeRedis;
let url: string;
let clients: RedisClientType[];

async function connectClient(options: { disableClientInfo?: boolean } = {}): Promise<RedisClientType> {
  const client: RedisClientType = createClient({ ...options, url, socket: { reconnectStrategy: () => 20 } });
  client.on('error', () => {});
  clients.push(client);
  await client.connect();
  return client;
}

const forceReconnect = (client: RedisClientType, name = 'command') =>
  __watchdogTestHooks.forceReconnect({ name, client });

const settledWithin = (promise: Promise<unknown>, ms: number) =>
  Promise.race([
    promise.then(() => 'settled', () => 'settled'),
    new Promise((resolve) => setTimeout(resolve, ms, 'pending')),
  ]);

/** Drops the connection and returns once node-redis is opening the next one by itself. */
async function dropAndWaitForLibraryReconnect(client: RedisClientType): Promise<void> {
  const reconnecting = new Promise<void>((resolve) => {
    client.once('reconnecting', () => queueMicrotask(resolve));
  });
  redis.dropConnections();
  await reconnecting;
}

/** Freezes the event loop right after connect(), so sockets opened by then connect in one loop turn. */
function freezeDuringConnect(client: RedisClientType): void {
  const connect = client.connect.bind(client);
  client.connect = () => {
    const connecting = connect();
    const until = Date.now() + 100;
    while (Date.now() < until);
    return connecting;
  };
}

async function readEveryUser(client: RedisClientType): Promise<Record<string, unknown>> {
  const users = Array.from({ length: 10 }, (_, index) => `user:${index}`);
  const reads = users.map(async (user) => {
    const read = client.set(user, `data of ${user}`).then(() => client.get(user));
    const timeout = new Promise((resolve) => setTimeout(resolve, 500, 'no reply'));
    return [user, await Promise.race([read, timeout])];
  });
  return Object.fromEntries(await Promise.all(reads));
}

const everyUsersOwnData = Object.fromEntries(
  Array.from({ length: 10 }, (_, index) => [`user:${index}`, `data of user:${index}`])
);

beforeEach(async () => {
  __watchdogTestHooks.resetState();
  redis = new FakeRedis();
  url = await redis.listen();
  clients = [];
});

afterEach(async () => {
  await Promise.all(clients.map((client) => client.disconnect().catch(() => {})));
  redis.close();
});

describe('redis replies after a reconnect', () => {
  it('stay with their commands when the watchdog interrupts the library reconnect', async () => {
    const client = await connectClient();
    await dropAndWaitForLibraryReconnect(client);
    client.set('queued', 'offline').catch(() => {});
    freezeDuringConnect(client);

    expect(await settledWithin(forceReconnect(client), 1000)).toBe('settled');

    expect(await readEveryUser(client)).toEqual(everyUsersOwnData);
    expect(await client.ping()).toBe('PONG');
    expect(redis.sockets.size).toBe(1);
  });

  it('stay with their commands when the watchdog interrupts a stuck handshake', async () => {
    const client = await connectClient();
    redis.holdReplies = true;
    await dropAndWaitForLibraryReconnect(client);
    await vi.waitFor(() => expect(redis.sockets.size).toBe(1));
    await new Promise((resolve) => setTimeout(resolve, 50));
    redis.holdReplies = false;

    expect(await settledWithin(forceReconnect(client), 1000)).toBe('settled');
    redis.releaseReplies();

    expect(await readEveryUser(client)).toEqual(everyUsersOwnData);
    await vi.waitFor(() => expect(redis.sockets.size).toBe(1));
  });

  it('are dropped with the old socket when they arrive late', async () => {
    const client = await connectClient();
    await client.set('late', 'late reply');
    redis.holdReplies = true;
    const inFlight = [
      client.get('late'),
      client.multi().set('a', '1').get('a').exec(),
      client.blPop('nothing', 0),
    ].map((command) => command.then(() => 'answered', () => 'rejected'));
    await new Promise((resolve) => setTimeout(resolve, 50));
    redis.releaseReplies();
    const until = Date.now() + 100;
    while (Date.now() < until);

    await forceReconnect(client);

    expect(await Promise.all(inFlight)).toEqual(['rejected', 'rejected', 'rejected']);
    expect(await readEveryUser(client)).toEqual(everyUsersOwnData);
    expect(await client.multi().set('b', '2').get('b').exec()).toEqual(['OK', '2']);
  });

  it('stay with their commands when the connection drops inside a string reply', async () => {
    const client = await connectClient();
    await client.set('long', 'x'.repeat(100));
    redis.cutNextReadAt = 90;
    await expect(client.get('long')).rejects.toThrow();

    expect(await readEveryUser(client)).toEqual(everyUsersOwnData);
  });

  it('are read whole after a connection dropped inside a letter of several bytes', async () => {
    // Without the library's own first message, whose reply would take the broken letter.
    const client = await connectClient({ disableClientInfo: true });
    await client.set('georgian', 'ა'.repeat(30));
    // The header is 5 bytes and each letter 3: one byte into the sixth letter.
    redis.cutNextReadAt = 21;
    await expect(client.get('georgian')).rejects.toThrow();

    expect(await client.get('georgian')).toBe('ა'.repeat(30));
    expect(await readEveryUser(client)).toEqual(everyUsersOwnData);
  });

  it('are not touched by a late error or drain of the replaced socket', async () => {
    const opened: net.Socket[] = [];
    const connect = net.connect;
    const spy = vi.spyOn(net, 'connect').mockImplementation(((...args: Parameters<typeof net.connect>) => {
      const socket = connect(...args);
      opened.push(socket);
      return socket;
    }) as typeof net.connect);
    try {
      const client = await connectClient();
      await client.set('kept', 'value');
      await forceReconnect(client);
      const errors = vi.fn();
      client.on('error', errors);

      // The new socket says it is full: nothing more is written until it drains itself.
      const current = opened[1]!;
      const write = current.write.bind(current) as (...args: unknown[]) => boolean;
      const written = vi.spyOn(current, 'write').mockImplementation(((...args: unknown[]) => { write(...args); return false; }) as never);
      const read = client.get('kept');
      await vi.waitFor(() => expect(written).toHaveBeenCalled());
      const waiting = client.get('kept');
      const before = written.mock.calls.length;
      opened[0]!.emit('drain');
      opened[0]!.emit('error', new Error('late'));
      expect(await read).toBe('value');
      expect(written).toHaveBeenCalledTimes(before);
      written.mockRestore();
      current.emit('drain');

      expect(await waiting).toBe('value');
      expect(client.isReady).toBe(true);
      expect(errors).not.toHaveBeenCalled();
      expect(opened).toHaveLength(2);
      expect(redis.sockets.size).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });

  it('come after a connection that was lost the moment it opened', async () => {
    const client = await connectClient();
    const connect = net.connect;
    const spy = vi.spyOn(net, 'connect').mockImplementationOnce(((...args: Parameters<typeof net.connect>) => {
      const socket = connect(...args);
      socket.prependOnceListener('connect', () => socket.destroy(new Error('lost at once')));
      return socket;
    }) as typeof net.connect);
    try {
      await dropAndWaitForLibraryReconnect(client);
      expect(await readEveryUser(client)).toEqual(everyUsersOwnData);
      expect(spy).toHaveBeenCalledTimes(2);
    } finally {
      spy.mockRestore();
    }
  });

  it('stay with their commands when the connection drops inside a list reply', async () => {
    const client = await connectClient();
    await client.set('names', 'a,b,c');
    redis.cutNextReadAt = 12;
    await expect(client.lRange('names', 0, -1)).rejects.toThrow();

    expect(await settledWithin(client.lRange('names', 0, -1), 500)).toBe('settled');
    expect(await client.lRange('names', 0, -1)).toEqual(['a', 'b', 'c']);
    expect(await readEveryUser(client)).toEqual(everyUsersOwnData);
  });

  it('of a subscriber: every channel is back when the connection is, and none is left for a moment', async () => {
    const pub = await connectClient();
    const sub = await connectClient();
    const received: string[] = [];
    await __watchdogTestHooks.keepLostSubscriptions(sub).subscribe(['room', 'lobby'], (message) => received.push(message));
    redis.commands.length = 0;
    sub.once('ready', () => { void pub.publish('room', 'at once'); });

    await forceReconnect(sub, 'sub');

    await vi.waitFor(() => expect(received).toEqual(['at once']));
    expect(redis.commands.filter((command) => command.endsWith('SUBSCRIBE'))).toEqual(['SUBSCRIBE']);
  });

  it('keep the pub and sub clients working, with each message delivered once', async () => {
    const pub = await connectClient();
    const sub = await connectClient();
    const received: string[] = [];
    const adapterSub = __watchdogTestHooks.keepLostSubscriptions(sub);
    await adapterSub.subscribe(['room', 'lobby'], (message) => received.push(message));

    const reconnecting = Promise.all([sub, pub].map((client) => new Promise<void>((resolve) => {
      client.once('reconnecting', () => queueMicrotask(resolve));
    })));
    redis.dropConnections();
    await reconnecting;
    [pub, sub].forEach(freezeDuringConnect);
    const both = Promise.all([forceReconnect(pub, 'pub'), forceReconnect(sub, 'sub')]);
    expect(await settledWithin(both, 2000)).toBe('settled');

    expect(await pub.publish('room', 'first')).toBe(1);
    expect(await pub.publish('lobby', 'second')).toBe(1);
    await vi.waitFor(() => expect(received).toEqual(['first', 'second']));
    expect(String(await sub.ping()).toUpperCase()).toBe('PONG');
    expect(redis.sockets.size).toBe(2);
  });
});
