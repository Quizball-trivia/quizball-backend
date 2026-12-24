import { describe, expect, it, vi } from 'vitest';
import '../setup.js';

vi.mock('../../src/db/index.js', () => ({ sql: vi.fn() }));
const { checksOf } = await import('../../src/modules/harness/harness.answer-checks.js');

const at = (day: number) => new Date(Date.UTC(2030, 0, day));
const game = { name: 'Pebble Toss', kind: 'typed', health: 'weak', how: ['The text is cleaned.'] };

describe('answer checks for HQ', () => {
  it('fills what a check left out, and says when the newest check was', () => {
    const r = checksOf([
      { id: 'pebble-toss', kind: 'game', data: { ...game, numbers: { refused: { judged: 10, wrong: 2 }, accepted: null } }, checked_at: at(2) },
      { id: 'moss-run', kind: 'game', data: { ...game, name: 'Moss Run' }, checked_at: at(5) },
      { id: 'names', kind: 'cause', data: { title: 'Names', where: 'Pebble Toss', fix: 'Add them', state: 'open' }, checked_at: at(2) },
    ]);
    expect(r.checkedAt).toBe('2030-01-05T00:00:00.000Z');
    expect(r.games[0]).toMatchObject({ id: 'pebble-toss', numbers: { refused: { judged: 10, wrong: 2 }, accepted: null, unclear: 0 }, keys: null, causes: [], examples: [] });
    expect(r.causes).toEqual([{ title: 'Names', where: 'Pebble Toss', fix: 'Add them', state: 'open' }]);
  });

  it('leaves out a row it cannot read and keeps the rest', () => {
    const r = checksOf([{ id: 'broken', kind: 'game', data: { name: 'Broken' }, checked_at: at(1) }, { id: 'pebble-toss', kind: 'game', data: game, checked_at: at(1) }]);
    expect(r.games.map((g) => g.id)).toEqual(['pebble-toss']);
    expect(checksOf([])).toEqual({ checkedAt: null, games: [], causes: [] });
  });
});
