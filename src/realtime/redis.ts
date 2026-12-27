import { createClient, type RedisClientType } from 'redis';
import { config } from '../core/config.js';
import { logger } from '../core/logger.js';

let commandClient: RedisClientType | null = null;
let pubClient: RedisClientType | null = null;
let subClient: RedisClientType | null = null;
let adapterSubClient: RedisClientType | null = null;

type LostSubscription = {
  method: 'subscribe' | 'pSubscribe';
  channel: string;
  listener: Parameters<RedisClientType['subscribe']>[1];
  bufferMode: boolean | undefined;
};

/**
 * Channels the adapter asked for and did not get, although the subscriber may answer PING. What it did get, the library
 * subscribes again by itself before a new connection counts as ready.
 */
const lostSubscriptions: LostSubscription[] = [];
// Asked for, no answer yet: one that is given up meanwhile must not count as lost when it fails.
const pendingSubscriptions = new Set<LostSubscription>();

// Named error handlers for Redis clients
const handleCommandError = (err: Error) => {
  logger.error({ err, client: 'command' }, 'Redis command client error');
};

const handlePubError = (err: Error) => {
  logger.error({ err, client: 'pub' }, 'Redis pub client error');
};

const handleSubError = (err: Error) => {
  logger.error({ err, client: 'sub' }, 'Redis sub client error');
};

const CONNECT_TIMEOUT_MS = 5_000;
const KEEP_ALIVE_MS = 5_000;
const PING_INTERVAL_MS = 30_000;
const RECONNECT_BACKOFF_STEP_MS = 200;
const RECONNECT_BACKOFF_CAP_MS = 5_000;

// node-redis v4's built-in reconnect only fires on a socket 'error'/'close'
// event. A silently-dead TCP connection (e.g. a network middlebox dropping the
// flow after a Railway incident, 2026-07-02) emits neither: writes just buffer
// against the dead socket until the OS retransmission timer gives up ~16 min
// later. The watchdog below actively probes with PING and force-recycles the
// socket ourselves — the piece v4 does not do for us.
const WATCHDOG_INTERVAL_MS = 10_000;
const WATCHDOG_PING_TIMEOUT_MS = 8_000;
const WATCHDOG_MAX_STALLED_ROUNDS = 2;

const socketOptions = {
  connectTimeout: CONNECT_TIMEOUT_MS,
  keepAlive: KEEP_ALIVE_MS,
  reconnectStrategy: (retries: number) =>
    Math.min(retries * RECONNECT_BACKOFF_STEP_MS, RECONNECT_BACKOFF_CAP_MS),
};

let watchdogTimer: ReturnType<typeof setInterval> | null = null;
let watchdogTickInFlight = false;
let stalledRounds = 0;
let watchdogGeneration = 0;

export async function initRedisClients(): Promise<{
  pubClient: RedisClientType;
  subClient: RedisClientType;
}> {
  if (!config.REDIS_URL) {
    throw new Error('REDIS_URL is required for realtime features');
  }

  if (!commandClient) {
    commandClient = createClient({
      url: config.REDIS_URL,
      socket: socketOptions,
      pingInterval: PING_INTERVAL_MS,
    });
  }
  if (!pubClient) {
    pubClient = createClient({
      url: config.REDIS_URL,
      socket: socketOptions,
      pingInterval: PING_INTERVAL_MS,
    });
  }
  if (!subClient) {
    subClient = pubClient.duplicate();
    adapterSubClient = keepLostSubscriptions(subClient);
  }

  // Attach error handlers (remove specific handler first to avoid duplicates on re-init)
  commandClient.removeListener('error', handleCommandError);
  commandClient.on('error', handleCommandError);

  pubClient.removeListener('error', handlePubError);
  pubClient.on('error', handlePubError);

  subClient.removeListener('error', handleSubError);
  subClient.on('error', handleSubError);

  const toConnect = [commandClient, pubClient, subClient].filter(
    (client) => !client.isOpen
  );

  await Promise.all(toConnect.map((client) => client.connect()));

  logger.info('Redis clients connected');

  startWatchdog();

  return { pubClient: neverRejectingPublish(pubClient), subClient: adapterSubClient ?? subClient };
}

let ignoredFailures = 0;
let ignoredFailuresLoggedAt = 0;
const IGNORED_FAILURE_LOG_MS = 5_000;

function logIgnoredFailure(err: unknown, command: 'publish' | 'subscribe' | 'unsubscribe'): void {
  ignoredFailures += 1;
  if (Date.now() - ignoredFailuresLoggedAt < IGNORED_FAILURE_LOG_MS) return;
  ignoredFailuresLoggedAt = Date.now();
  logger.warn({ err, command, failures: ignoredFailures }, 'Realtime messages between servers failed');
  ignoredFailures = 0;
}

/**
 * The Socket.IO adapter publishes without looking at the result, so each publish that fails is an unhandled rejection,
 * and three of those in a minute end the process (bootstrap.ts): a short Redis drop would throw every player of this
 * server out of their game. Such a publish is lost either way; the watchdog decides about the connection.
 */
function neverRejectingPublish(client: RedisClientType): RedisClientType {
  return new Proxy(client, {
    get(target, property) {
      if (property === 'publish') {
        return async (channel: string, message: string) => {
          try {
            return await target.publish(channel, message);
          } catch (error) {
            logIgnoredFailure(error, 'publish');
            return 0;
          }
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as RedisClientType;
}

export function getRedisClient(): RedisClientType | null {
  return commandClient;
}

/** Less than the time the shutdown gives this whole step (main.ts), so the other two clients still get to close. */
export const SUBSCRIBER_QUIT_MS = 2_000;

async function within(what: string, work: Promise<unknown>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error(`redis ${what} timed out`)), ms); });
  work.catch(() => undefined);
  await Promise.race([work, late]).finally(() => clearTimeout(timer));
}

/** A client that is reconnecting would keep its QUIT for a connection that never comes, so its connection is dropped. */
const sayGoodbye = (client: RedisClientType, quit: () => Promise<unknown>): Promise<unknown> =>
  (client.isReady === false ? client.disconnect() : quit());

export async function closeRedisClients(subscriberMs = SUBSCRIBER_QUIT_MS): Promise<void> {
  stopWatchdog();

  const clients = [subClient, commandClient, pubClient].filter(
    (client): client is RedisClientType => !!client && client.isOpen
  );

  if (clients.length === 0) {
    commandClient = null;
    pubClient = null;
    subClient = null;
    adapterSubClient = null;
    lostSubscriptions.length = 0;
    pendingSubscriptions.clear();
    return;
  }

  // The subscriber first: a request from another server that still comes in is answered through the publisher.
  const results: PromiseSettledResult<unknown>[] = [];
  if (subClient?.isOpen) {
    results.push(...await Promise.allSettled([sayGoodbye(subClient, () => within('quit', subClient!.quit(), subscriberMs))]));
    await new Promise((resolve) => { setImmediate(resolve); });
  }
  results.push(...await Promise.allSettled(clients.filter((client) => client !== subClient && client.isOpen).map((client) => sayGoodbye(client, () => client.quit()))));

  // Log any quit failures but continue with cleanup
  results.forEach((result, index) => {
    if (result.status === 'rejected') {
      logger.error(
        { err: result.reason, clientIndex: index },
        'Redis client quit failed'
      );
    }
  });

  commandClient = null;
  pubClient = null;
  subClient = null;
  adapterSubClient = null;
  lostSubscriptions.length = 0;
  pendingSubscriptions.clear();

  logger.info('Redis clients disconnected');
}

type NamedClient = { name: string; client: RedisClientType };

function watchdogClients(): NamedClient[] {
  const named: NamedClient[] = [];
  if (commandClient) named.push({ name: 'command', client: commandClient });
  if (pubClient) named.push({ name: 'pub', client: pubClient });
  if (subClient) named.push({ name: 'sub', client: subClient });
  return named;
}

function startWatchdog(): void {
  if (watchdogTimer) return;
  const generation = watchdogGeneration;
  stalledRounds = 0;
  watchdogTickInFlight = false;
  watchdogTimer = setInterval(() => {
    void runWatchdogTick(watchdogClients(), { generation });
  }, WATCHDOG_INTERVAL_MS);
  // Don't let the watchdog keep the event loop alive on its own.
  watchdogTimer.unref?.();
}

function stopWatchdog(): void {
  watchdogGeneration += 1;
  if (watchdogTimer) {
    clearInterval(watchdogTimer);
    watchdogTimer = null;
  }
  watchdogTickInFlight = false;
  stalledRounds = 0;
}

// A client whose replies are shifted against its commands still answers PING,
// just with another command's reply. The reply itself is never logged: it can be
// another user's data. Subscribed clients answer 'pong', possibly as a Buffer.
function assertPong(reply: unknown): void {
  const text = typeof reply === 'string' || Buffer.isBuffer(reply) ? reply.toString().toUpperCase() : null;
  if (text !== 'PONG') {
    throw new Error('redis ping got a reply that is not PONG');
  }
}

function pingWithTimeout(client: RedisClientType, timeoutMs: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error('redis ping timed out'));
    }, timeoutMs);

    Promise.resolve()
      .then(() => client.ping())
      .then(assertPong)
      .then(
        () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve();
        },
        (err) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      );
  });
}

function keepLostSubscriptions(client: RedisClientType): RedisClientType {
  return new Proxy(client, {
    get(target, property) {
      if (property === 'subscribe' || property === 'pSubscribe') {
        const subscribe = property === 'subscribe'
          ? target.subscribe.bind(target)
          : target.pSubscribe.bind(target);
        return async (
          channels: string | string[],
          listener: LostSubscription['listener'],
          bufferMode?: boolean
        ) => {
          const asked = [channels].flat().map((channel): LostSubscription => ({ method: property, channel, listener, bufferMode }));
          for (const one of asked) pendingSubscriptions.add(one);
          // The adapter does not look at the result (see neverRejectingPublish): the watchdog asks again.
          try { await subscribe(channels, listener as never, bufferMode as never); } catch (error) {
            lostSubscriptions.push(...asked.filter((one) => pendingSubscriptions.has(one)));
            logIgnoredFailure(error, 'subscribe');
          } finally {
            for (const one of asked) pendingSubscriptions.delete(one);
          }
        };
      }

      if (property === 'unsubscribe' || property === 'pUnsubscribe') {
        const unsubscribe = property === 'unsubscribe'
          ? target.unsubscribe.bind(target)
          : target.pUnsubscribe.bind(target);
        const method = property === 'unsubscribe' ? 'subscribe' : 'pSubscribe';
        return async (
          channels?: string | string[],
          listener?: LostSubscription['listener'],
          bufferMode?: boolean
        ) => {
          forgetLostSubscriptions(method, channels, listener, bufferMode);
          // The adapter does not look at the result when it closes (see neverRejectingPublish).
          try { await unsubscribe(channels, listener as never, bufferMode as never); } catch (error) { logIgnoredFailure(error, 'unsubscribe'); }
        };
      }

      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as RedisClientType;
}

function forgetLostSubscriptions(method: LostSubscription['method'], channels?: string | string[], listener?: LostSubscription['listener'], bufferMode?: boolean): void {
  const removed = channels ? new Set([channels].flat()) : null;
  // As the library does: with a listener, only that listener in that mode.
  const givenUp = (one: LostSubscription) => one.method === method && (!removed || removed.has(one.channel))
    && (!listener || (one.listener === listener && Boolean(one.bufferMode) === Boolean(bufferMode)));
  lostSubscriptions.splice(0, Infinity, ...lostSubscriptions.filter((one) => !givenUp(one)));
  for (const one of pendingSubscriptions) if (givenUp(one)) pendingSubscriptions.delete(one);
}

/** Each channel on its own: one that is refused again stays lost and does not keep the others from coming back. */
async function restoreLostSubscriptions(client: RedisClientType, ms: number): Promise<void> {
  const results = await Promise.allSettled([...lostSubscriptions].map(async (lost) => {
    const { method, channel, listener, bufferMode } = lost;
    // Bounded, so a connection that goes silent meanwhile does not stop the watchdog that would find it.
    await within('subscribe', client[method](channel, listener as never, bufferMode as never), ms);
    const at = lostSubscriptions.indexOf(lost);
    if (at >= 0) lostSubscriptions.splice(at, 1);
    // The adapter gave it up meanwhile.
    else await within('unsubscribe', client[method === 'subscribe' ? 'unsubscribe' : 'pUnsubscribe'](channel, listener as never, bufferMode as never), ms);
  }));
  const failed = results.find((result) => result.status === 'rejected');
  if (failed) throw failed.reason;
}

// Force a full reconnect cycle on a client whose socket is (probably) silently
// dead. v4's disconnect() tears the socket down immediately with socket.destroy()
// and flushes the command queue WITHOUT sending a QUIT (which would itself hang
// on a dead socket); connect() then re-establishes. This is the recycle v4's
// own reconnectStrategy never triggers for a stalled-but-not-closed connection.
// Safe while v4's own reconnect is still running only because of
// patches/@redis+client: unpatched, both loops connect and two sockets answer
// one command queue, handing replies to the wrong callers.
async function forceReconnect(named: NamedClient, shouldContinue: () => boolean = () => true): Promise<void> {
  const { name, client } = named;
  try {
    if (client.isOpen) {
      await client.disconnect();
    }
  } catch (err) {
    logger.error({ err, client: name }, 'Redis watchdog disconnect failed');
  }
  // The server may have begun to close meanwhile: a connection opened now would never be closed.
  if (!shouldContinue()) return;
  await client.connect();
  if (!shouldContinue() && client.isOpen) await client.disconnect();
}

export async function runWatchdogTick(
  clients: NamedClient[],
  options: {
    pingTimeoutMs?: number;
    maxStalledRounds?: number;
    onFatal?: () => void;
    generation?: number;
  } = {}
): Promise<void> {
  const generation = options.generation ?? watchdogGeneration;
  const shouldContinue = () => generation === watchdogGeneration;
  if (!shouldContinue()) return;
  if (watchdogTickInFlight) return;
  watchdogTickInFlight = true;

  const pingTimeoutMs = options.pingTimeoutMs ?? WATCHDOG_PING_TIMEOUT_MS;
  const maxStalledRounds = options.maxStalledRounds ?? WATCHDOG_MAX_STALLED_ROUNDS;
  const onFatal = options.onFatal ?? (() => process.exit(1));

  try {
    const results = await Promise.allSettled(
      clients.map((named) => pingWithTimeout(named.client, pingTimeoutMs))
    );

    const stalled = results.flatMap((result, index) => result.status === 'rejected'
      ? [{ named: clients[index]!, reason: (result.reason as Error).message }]
      : []);

    if (!shouldContinue()) return;

    // The connection is fine, so this is no stall and never a reason to exit: it is tried again on the next tick.
    const sub = clients.find(({ name }, index) => name === 'sub' && results[index]!.status === 'fulfilled');
    if (sub && lostSubscriptions.length > 0) {
      await restoreLostSubscriptions(sub.client, pingTimeoutMs).then(
        () => logger.info('Redis subscriptions restored'),
        (err: unknown) => logger.error({ err }, 'Redis subscriptions could not be restored; retrying')
      );
      if (!shouldContinue()) return;
    }

    if (stalled.length === 0) {
      stalledRounds = 0;
      return;
    }

    stalledRounds += 1;

    logger.error(
      {
        stalledClients: stalled.map(({ named }) => named.name),
        reasons: stalled.map(({ reason }) => reason),
        stalledRounds,
        maxStalledRounds,
      },
      'Redis watchdog: PING stalled, attempting forced reconnect'
    );

    if (stalledRounds >= maxStalledRounds) {
      if (!shouldContinue()) return;
      logger.fatal(
        { stalledRounds },
        'Redis watchdog: clients unrecoverable after repeated stalls, exiting for a clean restart'
      );
      onFatal();
      return;
    }

    if (!shouldContinue()) return;
    const reconnected = await Promise.allSettled(
      stalled.map(({ named }) => forceReconnect(named, shouldContinue))
    );
    reconnected.forEach((result, index) => {
      if (result.status === 'rejected' && shouldContinue()) {
        logger.error({ err: result.reason, client: stalled[index]!.named.name }, 'Redis watchdog reconnect failed');
      }
    });
  } finally {
    if (shouldContinue()) {
      watchdogTickInFlight = false;
    }
  }
}

export const __watchdogTestHooks = {
  resetState() {
    stalledRounds = 0;
    watchdogTickInFlight = false;
    watchdogGeneration = 0;
    lostSubscriptions.length = 0;
    pendingSubscriptions.clear();
  },
  getStalledRounds: () => stalledRounds,
  forceReconnect,
  keepLostSubscriptions,
};
