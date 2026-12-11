import { describe, expect, it } from 'vitest';
import {
  ABANDONED_AFTER_MS,
  AUCTION_ESTIMATE_MS,
  DEFAULT_CAP_MS,
  canonicalPlayGame,
  capFor,
  playedMs,
  recentFrom,
  rollup,
  type PlayRow,
} from '../../src/modules/play-time/play-time.rules.js';

const T0 = Date.parse('2026-11-20T10:00:00Z');
const play = (over: Partial<PlayRow> = {}): PlayRow => ({ game: 'tenable', startMs: T0, endMs: T0 + 60_000, walkedOut: false, outcome: null, ...over });

describe('play time rules v1', () => {
  it('counts the server span of a finished play', () => {
    expect(playedMs(play({ endMs: T0 + 95_000 }))).toBe(95_000);
  });

  it('caps a play at 2x the measured median, else 20 minutes', () => {
    expect(capFor('tenable')).toBe(178_000);
    expect(capFor('quiz_match')).toBe(462_000);
    expect(capFor('buscaminas')).toBe(314_000);
    expect(capFor('daily_challenges')).toBe(10 * 60_000);
    expect(capFor('weekend_league')).toBe(686_000);
    expect(canonicalPlayGame('weekend_league')).toBe('weekend_league');
    expect(capFor('name_chain')).toBe(DEFAULT_CAP_MS);
    expect(playedMs(play({ endMs: T0 + 30 * 60_000 }))).toBe(178_000);
    expect(playedMs(play({ game: 'name_chain', endMs: T0 + 45 * 60_000 }))).toBe(DEFAULT_CAP_MS);
  });

  it('gives no time to a walk-out or idle forfeit, a play left open over 60 minutes, or a broken span', () => {
    expect(playedMs(play({ walkedOut: true }))).toBe(0);
    expect(playedMs(play({ endMs: T0 + ABANDONED_AFTER_MS + 1 }))).toBe(0);
    expect(playedMs(play({ endMs: T0 + ABANDONED_AFTER_MS }))).toBe(178_000);
    expect(playedMs(play({ endMs: T0 - 1 }))).toBe(0);
    expect(playedMs(play({ endMs: Number.NaN }))).toBe(0);
  });

  it('Auction counts a flat 5 minutes (no real start); a walk-out still counts nothing', () => {
    expect(playedMs(play({ game: 'auction', endMs: T0 + 2_000, fixedMs: AUCTION_ESTIMATE_MS }))).toBe(AUCTION_ESTIMATE_MS);
    expect(playedMs(play({ game: 'auction', endMs: T0 + 3 * 86_400_000, fixedMs: AUCTION_ESTIMATE_MS }))).toBe(AUCTION_ESTIMATE_MS);
    expect(playedMs(play({ game: 'auction', walkedOut: true, fixedMs: AUCTION_ESTIMATE_MS }))).toBe(0);
  });

  it('one game per name; stake games count nothing', () => {
    expect(canonicalPlayGame('zone_match')).toBe('quiz_match');
    expect(canonicalPlayGame('ranked_sim')).toBe('quiz_match');
    expect(canonicalPlayGame('friendly_possession')).toBe('quiz_match');
    expect(canonicalPlayGame('grid_daily')).toBe('football_grid');
    expect(canonicalPlayGame('draft_free')).toBe('draft');
    expect(canonicalPlayGame('friendly_party_quiz')).toBe('party_quiz');
    expect(canonicalPlayGame('trivia_mines')).toBeNull();
    expect(canonicalPlayGame('squad_spin')).toBeNull();
    expect(canonicalPlayGame('')).toBeNull();
    expect(rollup([play({ game: 'free_kicks' })])).toEqual([]);
  });

  it('rolls up per game and UTC day: time, plays, wins, results, last end; a walk-out is a play and a loss', () => {
    const late = Date.parse('2026-11-20T23:59:00Z');
    const rows = rollup([
      play({ game: 'zone_match', outcome: 'win', endMs: T0 + 100_000 }),
      play({ game: 'ranked_sim', outcome: 'draw', endMs: T0 + 200_000 }),
      play({ game: 'zone_match', outcome: 'loss', walkedOut: true, endMs: T0 + 50_000 }),
      play({ game: 'zone_match', startMs: late, endMs: late + 120_000, outcome: 'win' }), // ends 00:01 UTC next day
      play({ game: 'tenable', endMs: T0 + 30_000 }),
    ]).sort((a, b) => (a.game + a.day).localeCompare(b.game + b.day));
    expect(rows).toEqual([
      { game: 'quiz_match', day: '2026-11-20', ms: 300_000, plays: 3, wins: 1, decided: 3, lastAt: T0 + 200_000 },
      { game: 'quiz_match', day: '2026-11-21', ms: 120_000, plays: 1, wins: 1, decided: 1, lastAt: late + 120_000 },
      { game: 'tenable', day: '2026-11-20', ms: 30_000, plays: 1, wins: 0, decided: 0, lastAt: T0 + 30_000 },
    ]);
  });

  it('"last two weeks" is today (UTC) and the 13 days before', () => {
    expect(recentFrom(Date.parse('2026-12-02T08:00:00Z'))).toBe('2026-11-19');
    expect(recentFrom(Date.parse('2026-12-02T23:59:59Z'))).toBe('2026-11-19');
  });
});
