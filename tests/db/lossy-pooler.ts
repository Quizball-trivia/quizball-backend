import net from 'node:net';

/**
 * A Postgres proxy that loses replies the way Supabase's transaction pooler (Supavisor 2.9) does: a server is handed
 * back at its idle ReadyForQuery, and whatever it answers after that never reaches the client. A client that sends a
 * statement on a connection whose previous one has not answered loses that reply and waits for it forever.
 */
export interface LossyPooler {
  url: string;
  /** Statements sent outside a transaction, or behind its COMMIT or ROLLBACK, while an earlier one on the same connection had not answered. */
  overlapped(): number;
  /** Most statements that were under way at once on one connection (inside a transaction this is allowed). */
  deepest(): number;
  /** The reply to the next statement whose text contains `text` never arrives; its connection stays open. */
  loseReplyTo(text: string): void;
  connections(): number;
  close(): Promise<void>;
}

const READY_FOR_QUERY = 'Z';
const IDLE = 'I';
// A Parse message starts with the statement's name (empty here) and a zero byte.
const ENDS_TRANSACTION = /^\0?(?:commit|rollback(?! to)|prepare transaction)/i;

function framer(onMessage: (type: string, body: Buffer, whole: Buffer) => void, startup: boolean) {
  let buffer = Buffer.alloc(0);
  let first = startup;
  return (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      if (first) {
        if (buffer.length < 4 || buffer.length < buffer.readUInt32BE(0)) return;
        buffer = buffer.subarray(buffer.readUInt32BE(0));
        first = false;
        continue;
      }
      if (buffer.length < 5 || buffer.length < buffer.readUInt32BE(1) + 1) return;
      const end = buffer.readUInt32BE(1) + 1;
      onMessage(String.fromCharCode(buffer[0]), buffer.subarray(5, end), buffer.subarray(0, end));
      buffer = buffer.subarray(end);
    }
  };
}

export async function lossyPooler(databaseUrl: string): Promise<LossyPooler> {
  const target = new URL(databaseUrl);
  const sockets = new Set<net.Socket>();
  let overlapped = 0;
  let deepest = 0;
  let connections = 0;
  let lose: string | null = null;

  const server = net.createServer((client) => {
    connections += 1;
    const upstream = net.connect(Number(target.port || 5432), target.hostname);
    sockets.add(client).add(upstream);
    client.setNoDelay(true);
    upstream.setNoDelay(true);
    let started = false;
    let inTransaction = false;
    let ending = false;
    let waiting = 0;
    let handedBack = false;
    let silent = false;

    // Each simple Query and each Sync is answered by one ReadyForQuery.
    const fromClient = framer((type, body) => {
      if (!started) return;
      if (lose && (type === 'Q' || type === 'P') && body.includes(lose)) {
        lose = null;
        silent = true;
      }
      if (type === 'Q' || type === 'P') {
        if (waiting > 0 && (!inTransaction || ending)) overlapped += 1;
        if (ENDS_TRANSACTION.test(body.toString('latin1'))) ending = true;
      }
      if (type !== 'Q' && type !== 'S') return;
      waiting += 1;
      deepest = Math.max(deepest, waiting);
      if (waiting === 1) handedBack = false;
    }, true);
    const fromServer = framer((type, body, whole) => {
      if (!silent && !handedBack) client.write(whole);
      if (type !== READY_FOR_QUERY) return;
      if (!started) {
        started = true;
        return;
      }
      waiting -= 1;
      inTransaction = String.fromCharCode(body[0]) !== IDLE;
      if (inTransaction) return;
      ending = false;
      if (waiting > 0) handedBack = true;
    }, false);

    client.on('data', (chunk) => {
      fromClient(chunk);
      if (upstream.writable) upstream.write(chunk);
    });
    upstream.on('data', fromServer);
    client.on('error', () => upstream.destroy());
    client.on('close', () => { sockets.delete(client); upstream.destroy(); });
    upstream.on('error', () => {});
    // The database gives up on its side, but a client whose reply was lost is not told.
    upstream.on('close', () => { sockets.delete(upstream); if (!silent && !handedBack) client.destroy(); });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = new URL(databaseUrl);
  url.hostname = '127.0.0.1';
  url.port = String((server.address() as net.AddressInfo).port);

  return {
    url: url.toString(),
    overlapped: () => overlapped,
    deepest: () => deepest,
    loseReplyTo: (text) => { lose = text; },
    connections: () => connections,
    close: () => new Promise((resolve) => {
      for (const socket of sockets) socket.destroy();
      server.close(() => resolve());
    }),
  };
}
