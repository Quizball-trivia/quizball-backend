import http from 'node:http';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { onTestFinished } from 'vitest';

/**
 * `request(app)` listens on the wildcard address and then dials 127.0.0.1. On macOS another test process can hold the
 * same port on 127.0.0.1, and the request lands in that process's app (a stray 401/404/200 in a parallel run).
 * Listening on 127.0.0.1 itself leaves no more specific listener to lose to. Pass the server to `request`, or call
 * `loopbackRequest(app)` inside a test.
 */
export async function listenOnLoopback(app: http.RequestListener): Promise<http.Server> {
  const server = http.createServer(app);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address() as AddressInfo | null;
  if (!addr || addr.address !== '127.0.0.1' || addr.family !== 'IPv4') {
    await closeServer(server);
    throw new Error(`Expected IPv4 127.0.0.1 bind, got ${JSON.stringify(addr)}`);
  }
  return server;
}

export function closeServer(server: http.Server | undefined): Promise<void> {
  return new Promise((resolve) => (server ? server.close(() => resolve()) : resolve()));
}

/** Binds `app` once to 127.0.0.1:0 for the current Vitest test and closes it when the test finishes. */
export async function loopbackRequest(app: http.RequestListener): Promise<ReturnType<typeof request>> {
  const server = await listenOnLoopback(app);
  onTestFinished(() => closeServer(server));
  return request(server);
}
