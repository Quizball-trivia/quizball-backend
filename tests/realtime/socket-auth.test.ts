import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Server } from 'socket.io';
import { io as connect } from 'socket.io-client';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { DbOverloadedError } from '../../src/db/index.js';
import { AppError, AuthenticationError, ErrorCode } from '../../src/core/errors.js';

const verifyTokenMock = vi.fn();

vi.mock('../../src/modules/auth/index.js', () => ({
  getAuthProvider: () => ({ verifyToken: verifyTokenMock }),
}));
vi.mock('../../src/modules/users/index.js', () => ({
  usersService: { getOrCreateFromIdentity: vi.fn() },
}));
vi.mock('../../src/modules/users/user-cache.js', () => ({
  getCachedUser: vi.fn(),
}));
vi.mock('../../src/realtime/session-country.js', () => ({
  rememberCurrentCountry: vi.fn(),
}));
vi.mock('../../src/core/geo.js', () => ({
  detectCountryFromHeaders: vi.fn(),
}));
vi.mock('../../src/core/tracing.js', () => ({
  withSpan: async (_name: string, _attributes: unknown, work: (span: { setAttribute: () => void }) => unknown) => (
    work({ setAttribute: vi.fn() })
  ),
}));

describe('socketAuthMiddleware', () => {
  beforeEach(() => {
    verifyTokenMock.mockReset();
  });

  it.each([
    new AppError('Auth unavailable', 503, ErrorCode.EXTERNAL_SERVICE_ERROR),
    Object.assign(new Error('(EAUTHPROTOCOL) protocol violation during authentication'), { code: '08P01' }),
    Object.assign(new DbOverloadedError(), { reason: 'queue_full' }),
  ])('closes the connection when the server cannot check now: the client retries that by itself, a refusal never', async failure => {
    vi.useFakeTimers();
    try {
      verifyTokenMock.mockRejectedValue(failure);
      const { socketAuthMiddleware } = await import('../../src/realtime/socket-auth.js');
      const next = vi.fn();
      const close = vi.fn();
      await socketAuthMiddleware({ id: 'qa-socket', conn: { close }, handshake: { auth: { token: 'qa-token' }, headers: {}, address: '127.0.0.1' }, data: {} } as never, next);
      expect(close).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(close).toHaveBeenCalledTimes(1);
      // Only after the connection is closed: before that it would go out as a refusal.
      expect(next).toHaveBeenCalledTimes(1);
      expect(next.mock.invocationCallOrder[0]).toBeGreaterThan(close.mock.invocationCallOrder[0]!);
    } finally { vi.useRealTimers(); }
  });

  it('a real client sent away comes back by itself, and the server forgets the socket', async () => {
    const random = vi.spyOn(Math, 'random').mockReturnValue(0);
    verifyTokenMock.mockRejectedValueOnce(new AppError('Auth unavailable', 503, ErrorCode.EXTERNAL_SERVICE_ERROR));
    const { socketAuthMiddleware } = await import('../../src/realtime/socket-auth.js');
    const server = createServer();
    const io = new Server(server);
    // The second attempt gets in.
    io.use((socket, next) => (verifyTokenMock.mock.calls.length === 0 ? void socketAuthMiddleware(socket as never, next) : next()));
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
    const refused = vi.fn();
    const client = connect(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, { transports: ['websocket'], auth: { token: 'qa-token' } });
    client.on('connect_error', refused);
    try {
      await vi.waitFor(() => expect(client.connected).toBe(true), { timeout: 8_000, interval: 50 });
      expect(refused).not.toHaveBeenCalled();
      expect((io.sockets as unknown as { _preConnectSockets: Map<string, unknown> })._preConnectSockets.size).toBe(0);
    } finally {
      random.mockRestore();
      client.disconnect();
      await io.close();
    }
  }, 15_000);
  it('still rejects genuinely invalid tokens', async () => {
    verifyTokenMock.mockRejectedValue(new AuthenticationError('Invalid token'));
    const { socketAuthMiddleware } = await import('../../src/realtime/socket-auth.js');
    const next = vi.fn();
    await socketAuthMiddleware({ id: 'qa-socket', handshake: { auth: { token: 'bad' }, headers: {}, address: '127.0.0.1' }, data: {} } as never, next);
    expect(next.mock.calls[0][0].message).toBe('Invalid token');
  });
});
