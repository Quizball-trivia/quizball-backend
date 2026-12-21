import { describe, expect, it } from 'vitest';
import { HISTORY_GAMES, ROW_LIMIT, historyGame, mergeSources, roomRow, soloSummary, supportedModes, topRival, versusSummary, type RoomRaw, type SoloRow, type VersusRow } from '../../src/modules/play/play.history.rules.js';
import { rankScore as dartsRankScore } from '../../src/modules/darts501/darts501.rules.js';
import { rankScore as draftRankScore, recordStat } from '../../src/modules/draft/draft.run.js';
import { PLAY_GAME_SLUGS } from '../../src/modules/play/play.games.js';

const at = (i: number) => new Date(Date.UTC(2026, 11, 16) - i * 86_400_000);
/** Newest first, like the repo. */
const solo = (scores: number[], stat = 0): SoloRow[] => scores.map((score, i) => ({ at: at(i), day: at(i).toISOString().slice(0, 10), score, stat }));
const vs = (outcomes: Array<VersusRow['outcome']>, opponentId: string | null = 'rival-1'): VersusRow[] =>
  outcomes.map((outcome, i) => ({ id: `m${i}`, mode: 'friends', at: at(i), outcome, walkedOut: false, place: null, seats: 2, points: null, opponentId }));

describe('game history rules', () => {
  it('only Play page cards have a record, every Season 3 game page has one, never a prototype key', () => {
    // Último and Sky Shot have Play cards (web playCatalog.ts) though not favourite slugs yet.
    for (const slug of Object.keys(HISTORY_GAMES)) expect(PLAY_GAME_SLUGS.has(slug) || ['ultimo', 'sky-shot'].includes(slug)).toBe(true);
    for (const slug of ['match', 'daily-moneyDrop', 'daily-countdown', 'daily-careerPath', 'daily-cardDetective', 'lab-missing-xi', 'daily-passChain', 'daily-statSniper']) expect(historyGame(slug)).not.toBeNull();
    expect(historyGame('toString')).toBeNull();
    expect(historyGame('__proto__')).toBeNull();
  });

  it('solo: plays, average, best, last ten oldest first and the trend of the last five against the five before', () => {
    const s = soloSummary(HISTORY_GAMES['shared-player']!, solo([10, 9, 9, 8, 9, 6, 7, 5, 7, 6, 4]))!;
    expect(s).toMatchObject({ plays: 11, best: 10, max: 10, successes: 1, last: [6, 7, 5, 7, 6, 9, 8, 9, 9, 10] });
    expect(s.average).toBe(7.3);
    expect(s.trend).toBe(2.8); // (10+9+9+8+9)/5 − (6+7+5+7+6)/5
    expect(s.recent[0]).toMatchObject({ value: 10, success: true });
    expect(soloSummary(HISTORY_GAMES['shared-player']!, [])).toBeNull();
    expect(soloSummary(HISTORY_GAMES['shared-player']!, solo([5, 6]))!.trend).toBeNull();
  });

  it('darts: decodes the board number into points off 501, the checkout and the fewest darts of a checkout', () => {
    const g = HISTORY_GAMES['football-darts-501']!;
    const rows: SoloRow[] = [
      { at: at(0), day: null, score: dartsRankScore(false, 9, 41), stat: 9 },
      { at: at(1), day: null, score: dartsRankScore(true, 6, 0), stat: 6 },
      { at: at(2), day: null, score: dartsRankScore(true, 8, 0), stat: 8 },
    ];
    const s = soloSummary(g, rows)!;
    expect(s.recent.map((e) => [e.value, e.success, e.stat])).toEqual([[460, false, 9], [501, true, 6], [501, true, 8]]);
    expect(s).toMatchObject({ successes: 2, bestStat: 6, best: 501 });
  });

  it('draft: points and wins from the encoded season', () => {
    const g = HISTORY_GAMES['football-draft']!;
    const s = soloSummary(g, [{ at: at(0), day: null, score: draftRankScore({ points: 81, gf: 70, ga: 30 }), stat: recordStat({ w: 25, d: 6, l: 7 }) }])!;
    expect(s.recent[0]).toMatchObject({ value: 81, stat: 25 });
    // Free runs keep no record column: points only, never "0 wins".
    expect(g.decode(draftRankScore({ points: 60, gf: 50, ga: 40 }), null)).toMatchObject({ value: 60, stat: null });
  });

  it('connections: the game\'s own points out of 8 (4 groups + mistakes left), solved from 4', () => {
    const g = HISTORY_GAMES['conexiones-futboleras']!;
    expect(g.decode(7, 95)).toEqual({ value: 7, max: 8, stat: 95, success: true });
    expect(g.decode(2, 0)).toMatchObject({ value: 2, success: false });
  });

  it('offers only the ways to play a game keeps a record of', () => {
    const queues = (room: string) => room !== 'codenames';
    expect(supportedModes(HISTORY_GAMES['daily-statSniper']!, queues)).toEqual(['solo', 'online', 'friends']);
    expect(supportedModes(HISTORY_GAMES['daily-moneyDrop']!, queues)).toEqual(['solo']);
    expect(supportedModes(HISTORY_GAMES['sky-shot']!, queues)).toEqual(['solo']);
    expect(supportedModes(HISTORY_GAMES.minuto!, queues)).toEqual(['solo', 'online', 'friends']);
    // Codenames has no queue: no Online tab.
    expect(supportedModes(HISTORY_GAMES['football-codenames']!, queues)).toEqual(['solo', 'friends']);
  });

  it('horse race: a won race is the goal; the fewest picks count over won races only', () => {
    const g = HISTORY_GAMES['football-horserace']!;
    const s = soloSummary(g, [
      { at: at(0), day: null, score: 1000 - 14, stat: 14 },
      { at: at(1), day: null, score: 3 * 100 + 99 - 9, stat: 9 },
    ])!;
    expect(s).toMatchObject({ successes: 1, bestStat: 14, average: null, best: null });
  });

  it('versus: wins, draws, losses, win rate, streaks (a play without a result neither breaks nor extends one)', () => {
    // Oldest → newest: W W L W W null W
    const s = versusSummary(vs(['win', null, 'win', 'win', 'loss', 'win', 'win']))!;
    expect(s).toMatchObject({ plays: 7, wins: 5, draws: 0, losses: 1, winRate: 83, currentStreak: 3, bestStreak: 3 });
    expect(s.last).toEqual(['W', 'W', 'L', 'W', 'W', null, 'W']);
    expect(versusSummary([])).toBeNull();
    expect(versusSummary(vs([null]))!.winRate).toBeNull();
  });

  it('rival: the friend met most 1v1 (twice or more), with the record against them', () => {
    const rows = [...vs(['win', 'loss', 'draw'], 'luka'), ...vs(['win'], 'niko'), { ...vs(['win'], 'mia')[0]!, seats: 4 }];
    expect(topRival(rows)).toEqual({ opponentId: 'luka', wins: 1, draws: 1, losses: 1 });
    expect(topRival(vs(['win'], 'luka'))).toBeNull();
  });

  describe('room matches', () => {
    const me = 'aaaa0000-0000-0000-0000-00000000000a';
    const base: RoomRaw = { id: 'r1', mode: 'friends', at: at(0), status: 'completed', standings: null, rated: null, seatPlace: null, seatPoints: null, seatCount: 2, seatFirsts: 0, quit: null };
    const st = (rows: Array<[string, number, number, boolean?]>) => rows.map(([userId, place, points, withdrawn = false], seat) => ({ seat, userId, place, points, withdrawn }));

    it('a Codenames team win is a win for each winner, not a draw', () => {
      const raw = { ...base, standings: st([[me, 1, 0], ['b', 2, 0], ['c', 1, 0], ['d', 2, 0]]) };
      expect(roomRow(raw, me, HISTORY_GAMES['football-codenames'])).toMatchObject({ outcome: 'win', place: 1, seats: 4, opponentId: null });
      expect(roomRow({ ...raw, standings: st([['x', 1, 0], [me, 2, 0], ['c', 1, 0], ['d', 2, 0]]) }, me, HISTORY_GAMES['football-codenames'])).toMatchObject({ outcome: 'loss' });
    });

    it('a room with no standings counts its shared firsts from the seats', () => {
      expect(roomRow({ ...base, seatPlace: 1, seatFirsts: 2 }, me, HISTORY_GAMES.tenable)).toMatchObject({ outcome: 'draw' });
      expect(roomRow({ ...base, seatPlace: 1, seatFirsts: 1 }, me, HISTORY_GAMES.tenable)).toMatchObject({ outcome: 'win' });
    });

    it('a Codenames player who left mid-game is marked even when their team won', () => {
      const standings = [{ userId: me, place: 1, points: 0, withdrawn: true }, { userId: 'b', place: 1, points: 0 }, { userId: 'c', place: 2, points: 0 }, { userId: 'd', place: 2, points: 0 }];
      expect(roomRow({ ...base, standings }, me, HISTORY_GAMES['football-codenames'])).toMatchObject({ outcome: 'win', walkedOut: true });
      expect(roomRow({ ...base, standings, quit: false }, me, HISTORY_GAMES['football-codenames'])).toMatchObject({ walkedOut: false });
    });

    it('a first place shared in a game of single players is a draw', () => {
      expect(roomRow({ ...base, seatCount: 3, standings: st([[me, 1, 5], ['b', 1, 5], ['c', 3, 2]]) }, me, HISTORY_GAMES.tenable)).toMatchObject({ outcome: 'draw', place: 1 });
      expect(roomRow({ ...base, seatCount: 3, standings: st([[me, 1, 6], ['b', 2, 5], ['c', 3, 2]]) }, me, HISTORY_GAMES.tenable)).toMatchObject({ outcome: 'win' });
    });

    it('Quiz Match penalties count in the score; a claimed guest seat is the member', () => {
      const standings = [{ userId: 'guest-1', place: 1, points: 1, roundWins: 3 }, { userId: 'b', place: 2, points: 1, roundWins: 2 }];
      expect(roomRow({ ...base, standings }, 'guest-1', HISTORY_GAMES.match)).toMatchObject({ outcome: 'win', points: 4, opponentId: 'b' });
      expect(roomRow({ ...base, standings }, 'guest-1', HISTORY_GAMES.tenable)).toMatchObject({ points: 1 });
      const rated = { kind: 'result', sides: [{ userId: 'guest-1', result: 'win', points: 1 }, { userId: 'b', result: 'loss', points: 1 }] };
      expect(roomRow({ ...base, standings, rated }, 'guest-1', HISTORY_GAMES.match)).toMatchObject({ outcome: 'win', points: 4, opponentId: 'b' });
    });

    it('a draw only when every seat is placed first; 1v1 names the opponent', () => {
      expect(roomRow({ ...base, standings: st([[me, 1, 3], ['b', 1, 3]]) }, me)).toMatchObject({ outcome: 'draw', points: 3, opponentId: 'b' });
    });

    it('a seat that forfeited by idling without leaving is marked as having left', () => {
      expect(roomRow({ ...base, quit: true, standings: st([[me, 2, 0], ['b', 1, 3]]) }, me)).toMatchObject({ outcome: 'loss', walkedOut: true });
      expect(roomRow({ ...base, quit: null, standings: st([[me, 2, 0], ['b', 1, 3]]) }, me)).toMatchObject({ outcome: 'loss', walkedOut: false });
    });

    it('leaving after winning keeps the win; a loser who left is marked only when the engine says it quit', () => {
      expect(roomRow({ ...base, standings: st([[me, 1, 3, true], ['b', 2, 1]]) }, me)).toMatchObject({ outcome: 'win', walkedOut: false });
      // An engine that does not say: a loser who left is marked.
      expect(roomRow({ ...base, standings: st([[me, 2, 1, true], ['b', 1, 3]]) }, me)).toMatchObject({ outcome: 'loss', walkedOut: true });
      // Left during the final reveal, after the match was decided: an ordinary loss.
      expect(roomRow({ ...base, quit: false, standings: st([[me, 2, 1, true], ['b', 1, 3]]) }, me)).toMatchObject({ outcome: 'loss', walkedOut: false });
      expect(roomRow({ ...base, quit: true, standings: st([[me, 2, 1, true], ['b', 1, 3]]) }, me)).toMatchObject({ outcome: 'loss', walkedOut: true });
    });

    it('Draft does not show standings points as a match score; its free runs keep wins in their state', () => {
      expect(HISTORY_GAMES['football-draft']!.roomScore).toBe(false);
      expect(HISTORY_GAMES['football-draft']!.runs.find((r) => r.table === 'draft_free_runs')).toMatchObject({ fromState: 'draftSeason' });
    });

    it('a rated (queue) match reads its outcome: forfeits, a cancelled match settled as one, and no contest dropped', () => {
      const rated = { kind: 'result', cause: 'forfeit', sides: [{ userId: 'b', result: 'win', forfeit: false, points: 0 }, { userId: me.toUpperCase(), result: 'loss', forfeit: true, points: 0 }] };
      expect(roomRow({ ...base, mode: 'online', status: 'cancelled', rated }, me)).toMatchObject({ outcome: 'loss', walkedOut: true, place: 2, opponentId: 'b' });
      expect(roomRow({ ...base, mode: 'online', rated: { kind: 'no_contest', cause: 'no_show' }, standings: st([[me, 1, 0], ['b', 2, 0]]) }, me)).toBeNull();
      expect(roomRow({ ...base, status: 'cancelled' }, me)).toBeNull();
    });
  });

  it('merges the sources of one way to play and counts only its newest ROW_LIMIT', () => {
    const many = (prefix: string, n: number, from: number, outcome: VersusRow['outcome']): VersusRow[] =>
      Array.from({ length: n }, (_, i) => ({ id: `${prefix}${i}`, mode: 'online', at: new Date(Date.UTC(2026, 0, 1) + (from - i) * 60_000), outcome, walkedOut: false, place: 1, seats: 2, points: null, opponentId: null }));
    const rooms = many('z', ROW_LIMIT, 10_000, 'win');
    const legacy = many('q', 300, 0, 'loss');
    const merged = mergeSources([{ mode: 'online', rows: rooms, full: true }, { mode: 'online', rows: legacy, full: false }, { mode: 'friends', rows: vs(['win']), full: false }]);
    const online = merged.rows.filter((r) => r.mode === 'online');
    expect(online).toHaveLength(ROW_LIMIT);
    expect(online.every((r) => r.outcome === 'win')).toBe(true);
    expect(merged.capped).toEqual(['online']);
    expect(merged.rows.filter((r) => r.mode === 'friends')).toHaveLength(1);

    const split = mergeSources([{ mode: 'online', rows: many('z', 300, 10_000, 'win'), full: false }, { mode: 'online', rows: many('q', 300, 0, 'loss'), full: false }]);
    expect(split.rows).toHaveLength(ROW_LIMIT);
    expect(split.capped).toEqual(['online']);
    expect(split.rows.filter((r) => r.outcome === 'loss')).toHaveLength(200);
  });
});

