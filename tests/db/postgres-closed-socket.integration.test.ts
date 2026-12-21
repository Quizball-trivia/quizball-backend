import net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import postgres from 'postgres';

// Regression for the 2026-12-11 replica crash: when the pooler dropped a connection, postgres.js 3.4.x
// wrote to the closed socket from a setImmediate and the TypeError escaped as an uncaughtException.
// patches/postgres+3.4.8.patch adapts porsager/postgres#1209 and #1259 and guards late transaction callbacks.

const url = process.env.MIGRATION_TEST_DATABASE_URL ?? process.env.PG_DRIVER_TEST_DATABASE_URL;
if (url && !['127.0.0.1', 'localhost'].includes(new URL(url).hostname)) {
  throw new Error('postgres.js driver tests require a local database');
}

const target = url ? new URL(url) : undefined;
const uncaught: unknown[] = [];
const onUncaught = (error: unknown) => uncaught.push(error);

function connect(socket: () => Promise<net.Socket>) {
  return postgres({
    database: target!.pathname.slice(1),
    username: decodeURIComponent(target!.username),
    password: decodeURIComponent(target!.password),
    max: 1,
    prepare: false,
    connect_timeout: 2,
    onnotice: () => {},
    socket,
  });
}

function openSocket(sockets: net.Socket[]) {
  return () => new Promise<net.Socket>((resolve, reject) => {
    const socket = net.connect(Number(target!.port || 5432), target!.hostname);
    sockets.push(socket);
    socket.once('error', reject);
    socket.once('connect', () => resolve(socket));
  });
}

function closeAsTheServerWould(socket: net.Socket) {
  socket.emit('close', false);
  socket.destroy();
}

describe.skipIf(!url)('postgres.js on a connection the server closed', () => {
  let sql: ReturnType<typeof connect> | undefined;

  afterEach(async () => {
    process.off('uncaughtException', onUncaught);
    await sql?.end({ timeout: 1 }).catch(() => {});
    sql = undefined;
    uncaught.length = 0;
  });

  it('rejects a transaction statement sent after the connection closed instead of crashing', async () => {
    process.on('uncaughtException', onUncaught);
    const sockets: net.Socket[] = [];
    sql = connect(openSocket(sockets));

    const late = sql.begin(async (tx) => {
      await tx`select 1`;
      closeAsTheServerWould(sockets[0]);
      await tx`select 2`;
    }).then(() => 'committed', (error: { code?: string }) => error.code);

    expect(await late).toBe('CONNECTION_CLOSED');
    await new Promise((resolve) => setImmediate(resolve));
    expect(uncaught).toEqual([]);

    const [{ x }] = await sql`select 3 as x`;
    expect(x).toBe(3);
  });

  it('does not run a delayed transaction write on a new connection', async () => {
    const sockets: net.Socket[] = [];
    sql = connect(openSocket(sockets));
    let resume!: () => void;
    const gate = new Promise<void>((resolve) => { resume = resolve; });
    let outcome!: Promise<string | undefined>;
    const transaction = sql.begin(async (tx) => {
      await tx`select 1`;
      outcome = gate.then(async () => {
        try {
          await tx`insert into stale_write_probe values (1)`;
          return 'inserted';
        } catch (error) {
          return (error as { code?: string }).code;
        }
      });
      sockets[0].destroy();
      await outcome;
    });

    await expect(transaction).rejects.toMatchObject({ code: 'CONNECTION_CLOSED' });
    await sql`create temporary table stale_write_probe (x int)`;
    resume();
    const result = await outcome;
    expect(await sql`select * from stale_write_probe`).toHaveLength(0);
    expect(result).toBe('CONNECTION_CLOSED');
  });

  it('reconnects after a close while a write was still buffered', async () => {
    process.on('uncaughtException', onUncaught);
    const sockets: net.Socket[] = [];
    sql = connect(openSocket(sockets));
    await sql`select 1`;

    const pending = sql`select 1`.execute().then(() => 'resolved', (error: { code?: string }) => error.code);
    for (let i = 0; i < 10; i++) await Promise.resolve();
    closeAsTheServerWould(sockets[0]);

    expect(await pending).toBe('CONNECTION_CLOSED');
    const [{ x }] = await sql`select 2 as x`;
    expect(x).toBe(2);
    expect(sockets.length).toBe(2);
    expect(uncaught).toEqual([]);
  });
});
