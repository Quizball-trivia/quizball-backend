import http from 'node:http';
import type { Express } from 'express';

/**
 * `request(app)` listens on the wildcard address and then dials 127.0.0.1. On macOS another test process can hold the
 * same port on 127.0.0.1, and the request lands in that process's app (a stray 401/404 in a full parallel run).
 * Listening on the loopback address itself leaves no more specific listener to lose to. Pass the server to `request`.
 */
export async function listenOnLoopback(app: Express): Promise<http.Server> {
  const server = http.createServer(app);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  return server;
}

export function closeServer(server: http.Server | undefined): Promise<void> {
  return new Promise((resolve) => (server ? server.close(() => resolve()) : resolve()));
}
