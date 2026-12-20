import { describe, expect, it } from 'vitest';
import '../setup.js';
import { measureNight, NIGHT_MAX, nightRow, nightSources, stopReason } from '../../scripts/football-grid-nightly.js';
import type { TypedName } from '../../src/modules/football-grid/football-grid-square-judge.js';

const typed = (text: string, kind: TypedName['kind'], n = 1): TypedName => ({ row: 'club:lumen', column: 'country:vesper', text, kind, n });
const accepts = (...names: string[]) => (name: TypedName) => names.includes(name.text);

describe('the nightly update of the answers', () => {
  it('counts the right names accepted before and after, every time one was typed', () => {
    const names = [typed('Quill', 'accepted', 8), typed('Novo', 'refused', 2)];
    expect(measureNight(names, accepts('Quill'), accepts('Quill', 'Novo'))).toEqual({ typed: 10, inGame: 8, before: 8, after: 10, lost: 0 });
  });

  it('counts a name the new answers would start refusing, even when they accept more in all', () => {
    const names = [typed('Quill', 'accepted'), typed('Novo', 'refused', 5)];
    expect(measureNight(names, accepts('Quill'), accepts('Novo'))).toMatchObject({ before: 1, after: 5, lost: 1 });
  });

  it('leaves out a square one of the versions does not know', () => {
    expect(measureNight([typed('Quill', 'accepted')], () => null, accepts('Quill')).typed).toBe(0);
  });

  it('stops on a lost name, a missing language or too much at once, and on nothing else', () => {
    const fine = { typed: 10, inGame: 8, before: 8, after: 9, lost: 0 };
    expect(stopReason({ facts: 40, players: 2 }, fine, [])).toBeNull();
    expect(stopReason({ facts: 40, players: 2 }, { ...fine, lost: 1 }, [])).toMatch(/no longer be accepted: 1/);
    expect(stopReason({ facts: 40, players: 2 }, fine, ['3 footballers in el'])).toMatch(/3 footballers in el/);
    expect(stopReason({ facts: NIGHT_MAX.facts + 1, players: 0 }, null, [])).toMatch(/person/);
    expect(stopReason({ facts: 1, players: NIGHT_MAX.players + 1 }, null, [])).toMatch(/person/);
  });

  it('a night run again leaves no count from the earlier run', () => {
    expect(nightRow('2001-01-01', { status: 'failed', note: 'boom' })).toMatchObject({
      status: 'failed', note: 'boom', version_label: null, right_typed: 0, right_after: 0, players_added: 0, facts_added: 0, waiting: 0,
    });
  });

  it('keeps only the dates and counts of what a night read', () => {
    expect(nightSources({ footballDb: '2026-11-18', typedNights: 14, freshPlayers: -1, player: 'x' })).toEqual({ footballDb: '2026-11-18', typedNights: 14 });
    expect(nightSources({ footballDb: 'yesterday' })).toBeNull();
    expect(nightSources({ footballDb: '2026-02-30', typedNights: 1e25 })).toBeNull();
    expect(nightSources({ footballDb: '2026-99-99', freshPlayers: 2.5 })).toBeNull();
    expect(nightSources(null)).toBeNull();
  });
});
