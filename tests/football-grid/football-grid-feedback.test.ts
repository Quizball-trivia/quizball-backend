import { describe, expect, it } from 'vitest';
// Pure rules only: nothing here opens a connection (the setup points the database URL at a local placeholder).
import '../setup.js';

import {
  FOOTBALL_GRID_ANSWER_HANDOVER_MS,
  FOOTBALL_GRID_COUNTDOWN_MS,
  FOOTBALL_GRID_SERIES_COUNTDOWN_MS,
  FOOTBALL_GRID_SERIES_NEXT_GAME_DELAY_MS,
  FOOTBALL_GRID_TURN_MS,
  acknowledgeHandoff,
  applyResolvedAnswer,
  createFootballGridState,
  expireTurn,
  markReady,
  passTurn,
  startTurnAfterCountdown,
  type FootballGridBoardView,
  type FootballGridResolvedAnswer,
  type FootballGridState,
} from '../../src/modules/football-grid/index.js';
import { footballGridBotMiss } from '../../src/modules/football-grid/football-grid-bot-miss.js';
import { footballGridJudgeAnswer, meantBySuggestion } from '../../src/modules/football-grid/football-grid-judge.service.js';
import { GridSuggestIndex } from '../../src/modules/football-grid/football-grid-suggest.js';

const criterion = (id: string) => ({ id, key: id, family: 'club' as const, labelEn: id, labelKa: id, assetKey: null, difficulty: 'normal' as const });
const board: FootballGridBoardView = {
  boardId: 'board-1', boardVersion: 1, checksum: 'checksum',
  rows: [criterion('r1'), criterion('r2'), criterion('r3')],
  columns: [criterion('c1'), criterion('c2'), criterion('c3')],
};

function readyState(nowMs: number, countdownMs?: number): FootballGridState {
  const handoff = createFootballGridState({
    matchId: 'match-1', board, players: [{ userId: 'u1', seat: 1 }, { userId: 'u2', seat: 2 }], openerUserId: 'u1', nowMs,
  });
  const h1 = acknowledgeHandoff(handoff, 'u1', handoff.stateVersion, nowMs);
  const h2 = acknowledgeHandoff(h1, 'u2', h1.stateVersion, nowMs);
  const r1 = markReady(h2, 'u1', h2.stateVersion, nowMs, countdownMs);
  return markReady(r1, 'u2', r1.stateVersion, nowMs, countdownMs);
}

const turnState = (nowMs = 0): FootballGridState => {
  const ready = readyState(nowMs);
  return startTurnAfterCountdown(ready, ready.stateVersion, nowMs);
};

describe('the clock starts when the next player can act', () => {
  it('gives the turn after an answer the time its ball is in the air, right or wrong', () => {
    for (const outcome of ['correct', 'wrong'] as const) {
      const state = turnState();
      const next = applyResolvedAnswer(state, {
        userId: 'u1', expectedStateVersion: state.stateVersion, cellIndex: 0, outcome,
        footballPlayerId: outcome === 'correct' ? 'p1' : null, nowMs: 10_000,
      });
      expect(next.currentPlayerUserId).toBe('u2');
      expect(Date.parse(next.turnDeadlineAt!)).toBe(10_000 + FOOTBALL_GRID_TURN_MS + FOOTBALL_GRID_ANSWER_HANDOVER_MS);
      expect(next.turnRemainingMs).toBe(FOOTBALL_GRID_TURN_MS + FOOTBALL_GRID_ANSWER_HANDOVER_MS);
    }
  });

  it('adds nothing after a skip or a turn that ran out: no ball is sent', () => {
    const state = turnState();
    const skipped = passTurn(state, 'u1', state.stateVersion, 10_000);
    expect(Date.parse(skipped.turnDeadlineAt!)).toBe(10_000 + FOOTBALL_GRID_TURN_MS);
    const expired = expireTurn(state, state.stateVersion, 50_000);
    expect(Date.parse(expired.turnDeadlineAt!)).toBe(50_000 + FOOTBALL_GRID_TURN_MS);
  });

  it('keeps the first turn of a board as it was', () => {
    expect(Date.parse(turnState(5_000).turnDeadlineAt!)).toBe(5_000 + FOOTBALL_GRID_TURN_MS);
  });
});

describe('the gap between two boards of a series', () => {
  it('counts a later board in for less than the first, and never less than the board reveal', () => {
    expect(Date.parse(readyState(1_000).phaseDeadlineAt!)).toBe(1_000 + FOOTBALL_GRID_COUNTDOWN_MS);
    expect(Date.parse(readyState(1_000, FOOTBALL_GRID_SERIES_COUNTDOWN_MS).phaseDeadlineAt!)).toBe(1_000 + FOOTBALL_GRID_SERIES_COUNTDOWN_MS);
    // The web client reveals the board over the countdown's last 3 s.
    expect(FOOTBALL_GRID_SERIES_COUNTDOWN_MS).toBeGreaterThanOrEqual(3_000);
    expect(FOOTBALL_GRID_SERIES_NEXT_GAME_DELAY_MS + FOOTBALL_GRID_SERIES_COUNTDOWN_MS).toBeLessThanOrEqual(9_000);
  });
});

describe('a tapped suggestion says which namesake is meant', () => {
  const read = (outcome: FootballGridResolvedAnswer['outcome'], playerId: string | null, candidates: string[]): FootballGridResolvedAnswer => ({
    outcome, playerId, aliasId: playerId ? 'alias' : null, normalizedInput: 'danilo',
    diagnostics: { version: 1, reason: outcome === 'correct' ? 'accepted' : 'multiple_cell_candidates', method: 'exact', candidatePlayerIds: candidates, candidateCount: candidates.length, candidatesTruncated: false, cellCandidateCount: 2 },
  });
  const same = (id: string) => id;

  it('credits the tapped one where the name alone went to the better known', () => {
    expect(meantBySuggestion(read('correct', 'famous', ['famous', 'other']), 'other', ['famous', 'other'], same, []))
      .toMatchObject({ outcome: 'correct', playerId: 'other', aliasId: null });
  });

  it('settles a name the game would otherwise ask more about', () => {
    expect(meantBySuggestion(read('ambiguous', null, ['famous', 'other']), 'other', ['famous', 'other'], same, ['famous']))
      .toMatchObject({ outcome: 'correct', playerId: 'other' });
    expect(meantBySuggestion(read('ambiguous', null, ['famous', 'other']), 'famous', ['famous', 'other'], same, ['famous']))
      .toMatchObject({ outcome: 'already_used', playerId: 'famous' });
  });

  it('never credits a footballer the name was not read as, or one who does not fit the square', () => {
    const correct = read('correct', 'famous', ['famous', 'other']);
    expect(meantBySuggestion(correct, 'stranger', ['famous', 'other', 'stranger'], same, [])).toBe(correct);
    expect(meantBySuggestion(correct, 'other', ['famous'], same, [])).toBe(correct);
    const wrong: FootballGridResolvedAnswer = { ...read('wrong', null, ['other']), diagnostics: { ...read('wrong', null, ['other']).diagnostics, reason: 'recognized_not_in_cell' } };
    expect(meantBySuggestion(wrong, 'other', ['other'], same, [])).toBe(wrong);
  });

  it('reads a folded duplicate record as the footballer it stands for', () => {
    const fold = (id: string) => (id === 'stub' ? 'other' : id);
    expect(meantBySuggestion(read('correct', 'famous', ['famous', 'stub']), 'other', ['famous', 'other'], fold, []))
      .toMatchObject({ outcome: 'correct', playerId: 'other' });
  });
});

describe('a tap among many of one name, judged end to end', () => {
  const names = Array.from({ length: 28 }, (_, i) => `p${String(i).padStart(2, '0')}`);
  const [best, other] = ['p27', 'p26'];
  const content = {
    aliases: names.map((playerId) => ({ id: `alias-${playerId}`, playerId, alias: 'Paulinho', normalizedAlias: 'paulinho', locale: 'en' as const, acceptancePolicy: 'exact' as const })),
    validPlayerIdsByCell: new Map([[0, [best, other]]]),
    boardPlayerIds: names,
    boardPlayerNames: [],
    universe: { holders: () => [] },
    canonicalOf: undefined,
    renown: new Map([[best, 90], [other, 20]]),
  } as unknown as Parameters<typeof footballGridJudgeAnswer>[0];
  const judge = (tapped: string | null, used: string[] = []) => footballGridJudgeAnswer(content, 0, 'Paulinho', null, async () => used, tapped);

  it('credits the one tapped however many carry the name, used or not', async () => {
    expect(await judge(null)).toMatchObject({ outcome: 'correct', playerId: best });
    expect(await judge(other)).toMatchObject({ outcome: 'correct', playerId: other });
    expect(await judge(null, [best])).toMatchObject({ outcome: 'ambiguous' });
    expect(await judge(other, [best])).toMatchObject({ outcome: 'correct', playerId: other });
    expect(await judge(best, [best])).toMatchObject({ outcome: 'already_used', playerId: best });
  });

  it('takes a tap on one who does not fit as the answer it is, not as a free try', async () => {
    expect(await judge('p03', [best])).toMatchObject({ outcome: 'wrong', playerId: null, diagnostics: { reason: 'recognized_not_in_cell' } });
  });
});

describe('suggestions that tell namesakes apart', () => {
  const p = (id: string, nameEn: string) => ({ id, nameEn, nameKa: null, nameRu: null, nameEl: null, nameAr: null });
  const roster = [p('d1', 'Danilo'), p('d2', 'Danilo'), p('d3', 'Danilo'), p('dp', 'Danilo Pereira'), p('x1', 'Xabi Prieto'), p('x2', 'Xabi Prieto')];
  const facts = new Map([
    ['d1', { born: 1991, nat: 'Brazil', natCode: 'BR', pos: 'DEF' as const, img: 'https://img/d1.webp' }],
    ['d2', { born: 2001, nat: 'Brazil', natCode: 'BR', pos: 'MID' as const }],
    ['d3', { born: 1991, nat: 'Brazil', natCode: 'BR' }],
    ['dp', { born: 1991, nat: 'Portugal', natCode: 'PT' }],
    ['x1', { born: 1983, nat: 'Spain' }],
  ]);

  it('gives each of two footballers of one name a line with his facts, and marks both', async () => {
    const index = await GridSuggestIndex.build(roster, facts);
    expect(index.search('danilo', 'en')).toEqual([
      { id: 'd1', nameEn: 'Danilo', born: 1991, nat: 'Brazil', natCode: 'BR', pos: 'DEF', img: 'https://img/d1.webp', twin: true },
      { id: 'd2', nameEn: 'Danilo', born: 2001, nat: 'Brazil', natCode: 'BR', pos: 'MID', twin: true },
      { id: 'dp', nameEn: 'Danilo Pereira', born: 1991, nat: 'Portugal', natCode: 'PT' },
    ]);
  });

  it('keeps one line for the same footballer listed twice (nothing tells the records apart)', async () => {
    const index = await GridSuggestIndex.build(roster, facts);
    expect(index.search('xabi', 'en')).toEqual([{ id: 'x1', nameEn: 'Xabi Prieto', born: 1983, nat: 'Spain' }]);
    const bare = await GridSuggestIndex.build(roster);
    expect(bare.search('danilo', 'en').map((line) => line.id)).toEqual(['d1', 'dp']);
  });

  it('marks a line whose namesake did not fit in the list', async () => {
    const many = [...Array.from({ length: 5 }, (_, i) => p(`a${i}`, `Ab ${String.fromCharCode(97 + i)}`)), p('t1', 'Abc Twin'), p('t2', 'Abc Twin')];
    const index = await GridSuggestIndex.build(many, new Map([['t1', { born: 1980 }], ['t2', { born: 1990 }]]));
    const lines = index.search('ab', 'en');
    expect(lines).toHaveLength(6);
    expect(lines[5]).toEqual({ id: 't1', nameEn: 'Abc Twin', born: 1980, twin: true });
  });
});

describe('what a computer player names when it misses', () => {
  const player = (cellIndex: number, playerId: string) => ({ cellIndex, playerId, name: playerId, nameKa: null, nameRu: null, nameEl: null, imageUrl: null });
  const boardPlayers = new Map([
    [0, [player(0, 'fits-0'), player(0, 'both')]],
    [1, [player(1, 'both'), player(1, 'row-mate')]],
    [3, [player(3, 'col-mate'), player(3, 'used')]],
    [8, [player(8, 'far')]],
  ]);

  it('names a footballer who fits a clue of the square but not the square, from a claimed square first', () => {
    const missed = footballGridBotMiss({ cellIndex: 0, boardPlayers, claims: [{ cellIndex: 3, footballPlayerId: 'used' }], unit: 0 });
    expect(missed?.playerId).toBe('col-mate');
  });

  it('never names anyone who fits a square still open: nothing is given away', () => {
    // An empty board: every one of its answers would help the rival.
    expect(footballGridBotMiss({ cellIndex: 0, boardPlayers, claims: [], unit: 0, elsewhere: [] })).toBeNull();
    // Somebody well known from another board, who has no place on this one.
    const elsewhere = [player(4, 'row-mate'), player(4, 'famous')];
    for (let unit = 0; unit < 1; unit += 0.1) {
      expect(footballGridBotMiss({ cellIndex: 0, boardPlayers, claims: [], unit, elsewhere })?.playerId).toBe('famous');
      expect(['col-mate', 'famous']).toContain(footballGridBotMiss({ cellIndex: 0, boardPlayers, claims: [{ cellIndex: 3, footballPlayerId: 'used' }], unit, elsewhere })?.playerId);
    }
  });

  it('never names a right answer of the square, a footballer already on the board, or anyone when there is nobody', () => {
    for (let unit = 0; unit < 1; unit += 0.1) {
      const missed = footballGridBotMiss({ cellIndex: 0, boardPlayers, claims: [{ cellIndex: 3, footballPlayerId: 'used' }], unit });
      expect(['fits-0', 'both', 'used']).not.toContain(missed?.playerId);
    }
    expect(footballGridBotMiss({ cellIndex: 0, boardPlayers: new Map([[0, [player(0, 'fits-0')]]]), claims: [], unit: 0.5, elsewhere: [] })).toBeNull();
  });
});
