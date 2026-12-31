import type { QuizballSocket } from './socket-server.js';

/**
 * How long a message from this player needs to get here, from the server's own heartbeat (sent and timed by the server,
 * so nothing the page says about itself counts). The quickest of the last few: a busy page answers some of them late.
 */
const SAMPLES = 5;
/** Never more than this: a page that holds its heartbeats back on purpose gains next to nothing. */
export const MAX_TRAVEL_MS = 150;

const roundTrips = new WeakMap<object, number[]>();

interface HeartbeatConnection {
  on(event: 'packetCreate' | 'packet', listener: (packet: { type: string }) => void): unknown;
}

export function measureTravel(socket: Pick<QuizballSocket, 'conn'>): void {
  const conn = socket.conn as unknown as HeartbeatConnection | undefined;
  if (typeof conn?.on !== 'function') return;
  let sentAt: number | null = null;
  conn.on('packetCreate', (packet) => { if (packet.type === 'ping') sentAt = performance.now(); });
  conn.on('packet', (packet) => {
    if (packet.type !== 'pong' || sentAt === null) return;
    const samples = roundTrips.get(socket) ?? [];
    roundTrips.set(socket, [...samples, performance.now() - sentAt].slice(-SAMPLES));
    sentAt = null;
  });
}

/** One way, in ms: 0 until it has been measured. */
export function travelMs(socket: object): number {
  const samples = roundTrips.get(socket);
  return samples?.length ? Math.min(MAX_TRAVEL_MS, Math.round(Math.min(...samples) / 2)) : 0;
}
