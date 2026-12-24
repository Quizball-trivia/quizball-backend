import { describe, expect, it } from 'vitest';
import '../setup.js';

const { DRAWN_GAMES, draftDay, insertOf, isDrawnGame, missingDays, nameChainDay } = await import('../../src/modules/harness/harness.days.drawn.js');
const { CONTENT_FACTS } = await import('../../src/modules/harness/harness.content-map.js');
const { DAILY_GAMES } = await import('../../src/modules/harness/harness.runway.js');

describe('drawn days', () => {
  it('adds only the days that have no row, from today to as far ahead as asked', () => {
    const stored = new Set(['2026-12-04', '2026-12-05', '2026-12-07']);
    expect(missingDays('2026-12-04', 5, stored, '9999-12-31')).toEqual(['2026-12-06', '2026-12-08', '2026-12-09']);
    // Today itself, when it has no board.
    expect(missingDays('2026-12-04', 1, new Set(), '9999-12-31')).toEqual(['2026-12-04', '2026-12-05']);
    expect(missingDays('2026-12-04', 30, new Set(Array.from({ length: 31 }, (_, i) => new Date(Date.UTC(2026, 11, 4 + i)).toISOString().slice(0, 10))), '9999-12-31')).toEqual([]);
  });

  it('never goes past the end of a calendar fixed in code', () => {
    expect(missingDays('2027-12-02', 60, new Set(['2027-12-02']), '2027-12-04')).toEqual(['2027-12-03', '2027-12-04']);
    expect(missingDays('2027-12-10', 60, new Set(), '2027-12-04')).toEqual([]);
  });

  it('makes a Name Chain day the game accepts: its release, a seed, and its number in the calendar', () => {
    const d = nameChainDay('2026-10-08', '2026-10-09-47d4f783', 3222443244);
    expect(d).toMatchObject({ day: '2026-10-08', number: 3, content: { release: '2026-10-09-47d4f783', seed: 3222443244 } });
    expect(d.contentVersion).toBeGreaterThan(0);
    // The version follows the content: another seed is another day.
    expect(nameChainDay('2026-10-08', '2026-10-09-47d4f783', 1).contentVersion).not.toBe(d.contentVersion);
    expect(() => nameChainDay('2026-10-08', '2026-10-09-47d4f783', 2 ** 32)).toThrow();
    expect(() => nameChainDay('2026-10-08', 'x', 1)).toThrow();
  });

  it('stores a day with its content as an object, never as text', () => {
    // The driver turns a jsonb parameter into JSON itself: a string would be stored as a JSON string and refused by the table.
    const d = nameChainDay('2026-12-20', '2026-10-09-47d4f783', 7);
    const q = insertOf('name_chain_days', 'chain', d);
    expect(q.text).toContain('INSERT INTO public.name_chain_days (day, number, content_version, chain)');
    expect(q.text).toContain('ON CONFLICT (day) DO NOTHING');
    expect(q.params).toEqual(['2026-12-20', d.number, d.contentVersion, { release: '2026-10-09-47d4f783', seed: 7 }]);
    expect(typeof q.params[3]).toBe('object');
  });

  it('makes a Football Draft day as the days already stored: leagues in turn by the day number', () => {
    const leagues = ['pl', 'laliga', 'bundesliga'];
    const first = draftDay('2026-10-31', '2026-11-09', leagues, 'aa');
    expect(first).toMatchObject({ number: 1, content: { release: '2026-11-09', leagueId: 'pl', era: 'all', formation: '4-3-3', seed: 'aa' } });
    expect(draftDay('2026-11-01', '2026-11-09', leagues, 'bb').content.leagueId).toBe('laliga');
    expect(draftDay('2026-11-03', '2026-11-09', leagues, 'cc').content.leagueId).toBe('pl');
    // The version is the day's place in the release, not its random seed.
    expect(draftDay('2026-10-31', '2026-11-09', leagues, 'zz').contentVersion).toBe(first.contentVersion);
    expect(() => draftDay('2026-10-31', '2026-11-09', [], 'aa')).toThrow();
  });

  it('covers games that have a days table, and the content map says they are made in HQ', () => {
    for (const [key, def] of Object.entries(DRAWN_GAMES)) {
      expect(DAILY_GAMES.find((g) => g.key === key)?.table).toBe(def.table);
      expect(CONTENT_FACTS[key]!.madeIn).toBe('hq');
    }
    expect(isDrawnGame('name-chain')).toBe(true);
    expect(isDrawnGame('darts501')).toBe(false);
  });
});
