import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

// 2026-09-25: /hall-of-fame sat behind the blanket authMiddleware while its
// handler never read the caller, so every logged-out Weekend League visitor
// got a 401 and an empty board (275 errors / 115 users in 6h). Keep it public.
const routes = readFileSync(
  resolve(__dirname, '../../src/http/routes/weekend-league.routes.ts'), 'utf8');

describe('weekend-league route auth', () => {
  it('registers /hall-of-fame with optional auth BEFORE the blanket authMiddleware', () => {
    const hofIdx = routes.indexOf("router.get('/hall-of-fame'");
    const blanketIdx = routes.indexOf('router.use(authMiddleware)');
    expect(hofIdx).toBeGreaterThan(-1);
    expect(blanketIdx).toBeGreaterThan(-1);
    expect(hofIdx).toBeLessThan(blanketIdx);
    expect(routes).toContain("router.get('/hall-of-fame', optionalAuthMiddleware");
  });

  it('registers /orshabatoba/history with optional auth BEFORE the blanket authMiddleware', () => {
    expect(routes.indexOf("router.get('/orshabatoba/history', optionalAuthMiddleware")).toBeGreaterThan(-1);
    expect(routes.indexOf("router.get('/orshabatoba/history'")).toBeLessThan(routes.indexOf('router.use(authMiddleware)'));
    expect(routes.indexOf("router.get('/orshabatoba/history/:episode', optionalAuthMiddleware")).toBeGreaterThan(-1);
    expect(routes.indexOf("router.get('/orshabatoba/history/:episode'")).toBeLessThan(routes.indexOf('router.use(authMiddleware)'));
  });
});
