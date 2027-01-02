import { describe, expect, it } from 'vitest';
import '../setup.js';

const { blindLooks, unlookedGames } = await import('../../src/modules/harness/harness.days.hurt.js');
const { alarmsOf } = await import('../../src/modules/harness/harness.output.js');

const GAMES = ['shared-player', 'conexiones', 'buscaminas', 'dato-falso', 'football-race', 'pistas', 'darts501', 'tenable', 'minuto'];
/** Midday in Georgia, and the same day at half past eight in the morning, before the quiet hours end. */
const midday = new Date('2099-03-10T08:00:00Z');
const morning = new Date('2099-03-10T04:30:00Z');
const tonight = '2099-03-10T01:30:00Z';
const lastNight = '2099-03-09T01:30:00Z';
const allLooked = (at: string, extra: Record<string, object> = {}) => ({ ...Object.fromEntries(GAMES.map((g) => [g, { at, days: 20, unread: 0 }])), ...extra });

describe('stored days nothing could be held against', () => {
  it('names a game while its last look had no word from the football database for most of its days', () => {
    expect(blindLooks({ darts501: { at: tonight, days: 35, unread: 35 } })).toEqual([{ game: 'darts501', label: expect.any(String), unread: 35, days: 35 }]);
    expect(blindLooks({ darts501: { at: tonight, days: 35, unread: 17 } })).toEqual([]);
    expect(blindLooks({ darts501: { at: tonight, days: 35, unread: 18 } })).toHaveLength(1);
    expect(blindLooks({ darts501: { at: tonight, days: 0, unread: 0 } })).toEqual([]);
    expect(blindLooks({ tenable: { at: tonight, days: 33, unread: 0 } })).toEqual([]);
    expect(blindLooks({ darts501: { days: 35, unread: 35 } })).toEqual([]);
  });

  it('stays after a night without a look, and over the hours when the night begins, until a better look', () => {
    // No new look since yesterday: the old one still counts, at any hour.
    expect(blindLooks({ darts501: { at: lastNight, days: 35, unread: 35 } })).toHaveLength(1);
    expect(blindLooks({ darts501: { at: lastNight, days: 35, unread: 35, failed: tonight } })).toHaveLength(1);
    expect(blindLooks({ darts501: { at: tonight, days: 35, unread: 0 } })).toEqual([]);
  });

  it('after the quiet hours, names each game whose look failed tonight or never came; before ten nothing is late', () => {
    expect(unlookedGames(allLooked(tonight), midday)).toEqual([]);
    expect(unlookedGames(allLooked(lastNight), morning)).toEqual([]);
    expect(unlookedGames(allLooked(tonight, { darts501: { at: lastNight, days: 35, unread: 0 } }), midday)).toEqual([{ game: 'darts501', label: expect.any(String), failed: false }]);
    expect(unlookedGames(allLooked(tonight, { pistas: { at: tonight, days: 20, failed: tonight } }), midday)).toEqual([{ game: 'pistas', label: expect.any(String), failed: true }]);
  });

  it('is one orange alarm a game, under keys of their own', () => {
    const lists = { games: [], unfinished: null, lacks: null };
    const said = alarmsOf({ paused: false, outputs: [], seats: [], queues: [], lists, blindDays: [{ game: 'moon', label: 'Moon Darts', unread: 12, days: 12 }], unlookedDays: [{ game: 'sun', label: 'Sun Quiz', failed: true }, { game: 'star', label: 'Star Quiz', failed: false }] }, [], midday);
    expect(said).toEqual([
      { key: 'hurt-days:unread:moon', name: 'Moon Darts', level: 'orange', text: expect.stringContaining('said nothing about 12 of its 12 stored days at the last look'), plain: expect.stringContaining('fact-days') },
      { key: 'hurt-days:unlooked:sun', name: 'Sun Quiz', level: 'orange', text: expect.stringContaining('the look at its stored days failed tonight'), plain: expect.any(String) },
      { key: 'hurt-days:unlooked:star', name: 'Star Quiz', level: 'orange', text: expect.stringContaining('were not looked at tonight'), plain: expect.any(String) },
    ]);
    // Neither may ring the owner's phone: the data server calls only what says a game is empty today or runs out.
    for (const a of said) expect(a.text).not.toMatch(/is EMPTY today|today has no|has too few pieces for one day|: [01] days left|match proof runs out/);
  });
});
