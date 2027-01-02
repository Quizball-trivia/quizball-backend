import { describe, expect, it } from 'vitest';
import '../setup.js';

const { DAILY_PLAYERS, NOT_PLAYED, notCovered } = await import('../../src/modules/daily-player/daily-player.games.js');
const { PLAY_GAME_SLUGS } = await import('../../src/modules/play/play.games.js');
const { GAMES } = await import('../../src/modules/harness/harness.games.js');
const { DAILY_GAMES } = await import('../../src/modules/harness/harness.runway.js');
const { ONLINE_GAMES, ONLINE_TABLES } = await import('../../src/modules/online/online.registry.js');

describe('every game has a daily player', () => {
  // A new game lands here first: give it a player in src/modules/daily-player/players, or a reason in NOT_PLAYED.
  it('plays every card of the Play page, every game of HQ and every daily calendar', () => {
    expect(notCovered([...PLAY_GAME_SLUGS, ...GAMES.map((g) => g.key), ...DAILY_GAMES.map((g) => g.key)])).toEqual([]);
  });

  it('plays every online game', () => {
    const ids = new Set(DAILY_PLAYERS.map((p) => p.id));
    const online = [...Object.keys(ONLINE_GAMES), ...Object.keys(ONLINE_TABLES)].filter((g) => !NOT_PLAYED[g]);
    expect(online.filter((g) => !ids.has(`online-${g.replace(/_/g, '-')}`))).toEqual([]);
  });

  it('says it when a new game was forgotten', () => {
    expect(notCovered(['tenable', 'moon-ball'])).toEqual(['moon-ball']);
  });

  it('has a reason for every game it leaves out, and plays none of them', () => {
    const covered = new Set(DAILY_PLAYERS.flatMap((p) => p.covers));
    expect(Object.entries(NOT_PLAYED).filter(([key, why]) => why.length < 10 || covered.has(key))).toEqual([]);
    expect(new Set(DAILY_PLAYERS.map((p) => p.id)).size).toBe(DAILY_PLAYERS.length);
  });
});
