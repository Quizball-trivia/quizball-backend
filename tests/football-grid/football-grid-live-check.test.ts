import { config } from '../../src/core/config.js';
import { contradiction } from '../../src/modules/football-grid/football-grid-contradictions.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Reply = (query: string, values: unknown[]) => unknown[];
const db = vi.hoisted(() => ({ replies: [] as Array<{ match: string; reply: Reply }>, queries: [] as Array<{ query: string; values: unknown[] }> }));
const model = vi.hoisted(() => ({ recall: vi.fn(), search: vi.fn(), readEvidence: vi.fn(), takeCheck: vi.fn(), giveBackCheck: vi.fn() }));

vi.mock('../../src/db/index.js', () => {
  const sql = (strings: TemplateStringsArray, ...values: unknown[]) => {
    const query = strings.join('?').replace(/\s+/g, ' ');
    db.queries.push({ query, values });
    const handler = db.replies.find((candidate) => query.includes(candidate.match));
    return Promise.resolve(handler ? handler.reply(query, values) : []);
  };
  return { sql: Object.assign(sql, { begin: (run: (tx: typeof sql) => unknown) => run(sql) }) };
});
vi.mock('../../src/modules/open-answers/open-answers.check.js', () => ({
  checksEnabled: () => true,
  recall: model.recall,
  search: model.search,
  readEvidence: model.readEvidence,
}));
vi.mock('../../src/modules/open-answers/open-answers.budget.js', () => ({ takeCheck: model.takeCheck, giveBackCheck: model.giveBackCheck,
  takeCheckOn: async (...args: unknown[]) => ((await model.takeCheck(...args)) ? '2030-01-02' : null) }));

import {
  clueRule, liveCheckCandidate, liveCheckOutcome, liveCheckPolicy, liveCheckQuestion, nameJudged,
  onFootballGridLiveCheck, runFootballGridLiveCheck, storedLiveCheck, type LiveCheckEvent,
} from '../../src/modules/football-grid/football-grid-live-check.js';
import { provableVerdicts, provenTogether, sheetIsHis } from '../../src/modules/football-grid/football-grid-sheets.js';
import type {
  FootballGridCriterionView, FootballGridResolvedAnswer, FootballGridState,
} from '../../src/modules/football-grid/football-grid.types.js';

function refused(reason: FootballGridResolvedAnswer['diagnostics']['reason'], ids: string[], outcome: FootballGridResolvedAnswer['outcome'] = 'wrong'): FootballGridResolvedAnswer {
  return {
    outcome, playerId: null, aliasId: null, normalizedInput: 'ivo lumen',
    diagnostics: { version: 1, reason, method: 'exact', candidatePlayerIds: ids, candidateCount: ids.length, candidatesTruncated: false, cellCandidateCount: 0 },
  };
}

const criterion = (key: string, labelEn: string, family: FootballGridCriterionView['family'] = 'club'): FootballGridCriterionView => ({
  id: key, key, family, labelEn, labelKa: labelEn, assetKey: null, difficulty: 'normal',
});

const yes = { verdict: 'yes' as const, name: 'Ivo Lumen', rarity: 2, source: null };
const no = { ...yes, verdict: 'no' as const };
const unsure = { ...yes, verdict: 'unsure' as const };
const page = 'https://example.org/ivo-lumen';

describe('Tic Tac Toe live check: which answers are checked', () => {
  it('checks one known footballer the square does not list', () => {
    expect(liveCheckCandidate(refused('recognized_not_in_cell', ['p1']), [])).toBe('p1');
  });

  it('never checks unknown names, several namesakes, used footballers or game-rule refusals', () => {
    expect(liveCheckCandidate(refused('no_matching_alias', []), [])).toBeNull();
    expect(liveCheckCandidate(refused('nearest_typo_not_in_cell', ['p1']), [])).toBeNull();
    expect(liveCheckCandidate(refused('recognized_not_in_cell', ['p1', 'p2']), [])).toBeNull();
    expect(liveCheckCandidate(refused('recognized_not_in_cell', ['p1']), ['p1'])).toBeNull();
    const identities = new Map([['stub', 'p1']]);
    expect(liveCheckCandidate(refused('recognized_not_in_cell', ['p1']), ['stub'], identities)).toBeNull();
    expect(liveCheckCandidate(refused('recognized_not_in_cell', ['stub']), ['p1'], identities)).toBeNull();
    expect(liveCheckCandidate(refused('player_already_used', ['p1'], 'already_used'), [])).toBeNull();
    expect(liveCheckCandidate(refused('multiple_cell_candidates', ['p1'], 'ambiguous'), [])).toBeNull();
  });
});

describe('Tic Tac Toe live check: the question uses the game\'s own rules', () => {
  it('asks about both clues with each family\'s rule', () => {
    const question = liveCheckQuestion(criterion('club:lumen-fc', 'Lumen FC'), criterion('teammate:quill', 'Club teammate Q. Quill', 'teammate'))!;
    expect(question.question).toContain('"Lumen FC"');
    expect(question.question).toContain('"Club teammate Q. Quill"');
    expect(question.rule).toContain('youth-team spells alone do not count');
    expect(question.rule).toContain('same club in the same season');
    expect(question.rule).toContain('national-team teammates alone do not count');
    expect(question.kind).toBe('a footballer');
  });

  it('takes a verdict about one of several namesakes only with his birth year', () => {
    expect(nameJudged('Oskar Vesper', null)).toBe('Oskar Vesper');
    expect(nameJudged('Oskar Vesper (1990)', 1990)).toBe('Oskar Vesper');
    expect(nameJudged('Oskar Vesper (1991)', 1990)).toBeNull();
    expect(nameJudged('Oskar Vesper', 1990)).toBeNull();
  });

  it('knows trophies need an appearance for the winners, nationality needs no caps, decades are birth years', () => {
    expect(clueRule(criterion('trophy:lumen-cup', 'Lumen Cup', 'trophy_award'))).toContain('for the winning team');
    expect(clueRule(criterion('country:lumenia', 'Lumenia', 'country'))).toContain('has this nationality or');
    expect(clueRule(criterion('wildcard:born-1990s', 'Born in the 1990s', 'wildcard'))).toContain('between 1990 and 1999');
    expect(clueRule(criterion('wildcard:position-mid', 'Midfielder', 'wildcard'))).toContain('midfield');
  });

  it('does not check a square with a clue whose rule it does not know', () => {
    expect(liveCheckQuestion(criterion('club:lumen-fc', 'Lumen FC'), criterion('wildcard:new-idea', 'New idea', 'wildcard'))).toBeNull();
    expect(liveCheckQuestion(criterion('club:lumen-fc', 'Lumen FC'), criterion('wildcard:played-for-rivals', 'Played for both sides of a derby', 'wildcard'))).toBeNull();
  });
});

describe('Tic Tac Toe live check: what decides', () => {
  it('ranked: only a searched yes with a page counts', () => {
    expect(liveCheckOutcome('ranked', yes, null)).toBe('unsure');
    expect(liveCheckOutcome('ranked', yes, { ...yes, source: page })).toBe('accepted');
    expect(liveCheckOutcome('ranked', yes, { ...yes, source: null })).toBe('unsure');
    expect(liveCheckOutcome('ranked', unsure, { ...no, source: page })).toBe('refused');
    expect(liveCheckOutcome('ranked', no, null)).toBe('unsure');
  });

  it('other games: the model\'s own yes counts, a search settles an unsure', () => {
    expect(liveCheckOutcome('unranked', yes, null)).toBe('accepted');
    expect(liveCheckOutcome('unranked', unsure, { ...yes, source: page })).toBe('accepted');
    expect(liveCheckOutcome('unranked', unsure, null)).toBe('unsure');
    expect(liveCheckOutcome('unranked', no, null)).toBe('refused');
    expect(liveCheckOutcome('unranked', null, null)).toBe('unsure');
  });

  it('treats a match without a known origin as ranked', () => {
    expect(liveCheckPolicy(null)).toBe('ranked');
    expect(liveCheckPolicy('random')).toBe('ranked');
    expect(liveCheckPolicy('friend')).toBe('unranked');
  });

});

function state(overrides: Partial<FootballGridState> = {}): FootballGridState {
  const rows = [criterion('club:lumen-fc', 'Lumen FC'), criterion('club:quill-united', 'Quill United'), criterion('club:vesper', 'Vesper')];
  const columns = [criterion('country:lumenia', 'Lumenia', 'country'), criterion('wildcard:position-mid', 'Midfielder', 'wildcard'), criterion('wildcard:born-1990s', 'Born in the 1990s', 'wildcard')];
  return {
    matchId: 'm1', turnNumber: 3, stateVersion: 7, wrongAnswerVisibility: false,
    board: { boardId: 'b1', boardVersion: 1, checksum: 'c', rows, columns },
    ...overrides,
  } as unknown as FootballGridState;
}

const input = (policy: 'ranked' | 'unranked') => ({
  commandInboxId: 'cmd1', processingFence: 'f1', state: state(), policy, actorUserId: 'u1', cellIndex: 1,
  footballPlayerId: 'p1', judgeVersionId: 'v1', playerName: 'Ivo Lumen', typed: 'ivo lumen',
  // Our name index knows exactly one Ivo Lumen; his brother Jude Lumen is someone else.
  sameFootballer: async (name: string) => name === 'Ivo Lumen',
});

describe('Tic Tac Toe live check: one move', () => {
  let decided: string | null;
  let events: LiveCheckEvent[];
  beforeEach(() => {
    db.replies.length = 0;
    db.queries.length = 0;
    decided = null;
    events = [];
    onFootballGridLiveCheck((event) => events.push(event));
    model.recall.mockReset();
    model.search.mockReset();
    model.readEvidence.mockReset();
    model.takeCheck.mockReset().mockResolvedValue(true);
    model.giveBackCheck.mockReset().mockResolvedValue(undefined);
    db.replies.push(
      { match: 'SELECT outcome, verdict, searched, source_url', reply: () => [] },
      { match: 'AS today', reply: () => [{ today: 0 }] },
      { match: 'INSERT INTO football_grid_live_checks', reply: (_query, values) => [{ outcome: ['accepted', 'refused'].find((known) => values.includes(known)) ?? 'pending', started_at: new Date(), cutoff_at: new Date(Date.now() + 10_000) }] },
      { match: 'UPDATE football_grid_live_checks lc', reply: (_query, values) => { decided = String(values[0]); return [{ outcome: decided }]; } },
    );
  });

  describe('reviewed web evidence', () => {
    const pair = { first: 'wildcard:position-mid', second: 'club:lumen-fc', source: page };
    it.each(['ranked', 'unranked'] as const)('records the sourced %s acceptance against the current command', async policy => {
      const move = input(policy);
      expect(await runFootballGridLiveCheck({ ...move, reviews: [{ ...pair, decision: 'accept' }] })).toBe(true);
      const insert = db.queries.find(q => q.query.includes('INSERT INTO football_grid_live_checks'))!;
      expect(insert.values).toEqual(expect.arrayContaining(['cmd1', 'accepted', 'yes', true, page, 'cache', policy]));
      expect(model.takeCheck).not.toHaveBeenCalled();
      expect(events).toHaveLength(0);
    });
    it('rejects a reviewed miss immediately for an exact alias', async () => {
      expect(await runFootballGridLiveCheck({ ...input('ranked'), typed: 'Lumen', resolvedExactly: true,
        reviews: [{ ...pair, decision: 'reject' }] })).toBe(false);
      expect(db.queries).toHaveLength(0);
      expect(model.takeCheck).not.toHaveBeenCalled();
    });
    it('requests a spelling correction without revealing a different answer or starting a check', async () => {
      await expect(runFootballGridLiveCheck({ ...input('ranked'), locale: 'es',
        reviews: [{ ...pair, decision: 'clarify' }] })).rejects.toMatchObject({
        message: 'Revisa la ortografía y prueba con el nombre completo.', details: { gridCode: 'GRID_CHECK_SPELLING' },
      });
      expect(db.queries).toHaveLength(0);
      expect(events).toHaveLength(0);
    });
    it.each([{ first: 'club:other' }, { source: '' }, { typed: 'Ivo Lumenn' }])(
      'falls through for a different clue, missing source, or fuzzy identity %j', async change => {
        model.search.mockResolvedValue({ ...no, source: page });
        expect(await runFootballGridLiveCheck({ ...input('ranked'), ...change,
          reviews: [{ ...pair, ...change, decision: 'accept' }] })).toBe(false);
        expect(model.search).toHaveBeenCalledOnce();
      });
  });

  describe('evidence before asking Sonnet', () => {
    const original = config.FOOTBALL_GRID_CONTRADICTIONS;
    const ruledOut = config.FOOTBALL_GRID_RULED_OUT;
    const server = config.NODE_ENV;
    beforeEach(() => { config.FOOTBALL_GRID_CONTRADICTIONS = 'enforce'; });
    afterEach(() => { config.FOOTBALL_GRID_CONTRADICTIONS = original; config.FOOTBALL_GRID_RULED_OUT = ruledOut; config.NODE_ENV = server; });
    // Ruled-out clues only count next to a match-evidence lookup that answered, which only runs on a server.
    const ruledOutOn = () => { config.FOOTBALL_GRID_RULED_OUT = 'on'; config.NODE_ENV = 'staging'; };
    const defender = criterion('wildcard:position-def', 'Defender', 'wildcard');
    const evidence = { sourceId: '28003', dob: '1987-06-24', position: 'FWD', sourcePosition: 'Attack',
      usable: true, listed: ['wildcard:position-fwd', 'wildcard:born-1980s'] };
    const move = () => {
      const m = input('ranked');
      m.state.board.columns[1] = defender;
      return { ...m, typed: 'Lionel Messi', playerName: 'Lionel Messi', evidence };
    };

    it.each(['club-quill-united', 'league:serie-a'])('accepts a single bound %s appearance in ranked, even after an unreviewed refusal', async key => {
      const env = config.NODE_ENV;
      try {
        config.NODE_ENV = 'prod';
        const m = input('ranked');
        m.state.board.columns[1] = criterion(key, 'Test', key.startsWith('club') ? 'club' : 'league');
        db.replies[0].reply = () => [{ outcome: 'refused', searched: true, source_url: page, review: 'pending' }];
        db.replies.push({ match: 'JOIN football_career_snapshot', reply: () => [{
          canonical: m.playerName, listed: ['club:lumen-fc'], proof: { [key]: '31415' },
        }] });
        expect(await runFootballGridLiveCheck({ ...m, evidence })).toBe(true);
        const insert = db.queries.find(q => q.query.includes('INSERT INTO football_grid_live_checks'))!;
        expect(insert.values).toEqual(expect.arrayContaining(['appearance', 'career', false,
          'https://www.transfermarkt.com/spielbericht/index/spielbericht/31415']));
        expect(events).toHaveLength(0);
        expect(model.takeCheck).not.toHaveBeenCalled();
      } finally { config.NODE_ENV = env; }
    });

    it.each([
      ['major-leagues-3', { 'league:la-liga': '1', 'league:serie-a': '2', 'league:ligue-1': '3' }, true],
      ['major-leagues-3', { 'league:la-liga': '1', 'league:serie-a': '1', 'league:ligue-1': '3' }, false],
      ['titles-multiple-countries', { 'trophy:la-liga-title': '1', 'trophy:serie-a-title': '2' }, true],
      ['titles-multiple-countries', { 'trophy:la-liga-title': '1', 'trophy:fa-cup': '2' }, false],
    ] as const)('requires independent evidence for %s (%j)', async (key, proof, direct) => {
      const env = config.NODE_ENV;
      try {
        config.NODE_ENV = 'staging';
        const m = input('unranked');
        m.state.board.columns[1] = criterion('wildcard:' + key, 'Test', 'wildcard');
        db.replies.push({ match: 'JOIN football_career_snapshot', reply: () => [{
          canonical: m.playerName, listed: ['club:lumen-fc'], proof,
        }] });
        model.recall.mockResolvedValue(yes);
        expect(await runFootballGridLiveCheck({ ...m, evidence })).toBe(true);
        expect(model.recall).toHaveBeenCalledTimes(direct ? 0 : 1);
      } finally { config.NODE_ENV = env; }
    });

    it.each(['outfield', 'conflicting years', 'fuzzy identity', 'verified birth'])('checks safe rejection boundaries for %s', async reason => {
      config.FOOTBALL_GRID_CONTRADICTIONS = 'verified';
      const m = input('ranked');
      m.state.board.columns[1] = criterion(reason === 'outfield' ? 'wildcard:position-gk' : 'wildcard:born-1990s', 'Test', 'wildcard');
      const listed = reason === 'conflicting years' ? [...evidence.listed, 'wildcard:born-1970s'] : evidence.listed;
      model.search.mockResolvedValue({ ...yes, source: page });
      const result = await runFootballGridLiveCheck({ ...m, evidence: { ...evidence, listed },
        typed: reason === 'fuzzy identity' ? 'Ivo Lumn' : m.typed });
      expect(result).toBe(reason !== 'verified birth');
      expect(model.search).toHaveBeenCalledTimes(result ? 1 : 0);
    });

    it('accounts for returned tokens and web requests even on an unsure reading', async () => {
      model.search.mockImplementation(async (_q, _name, _ms, usage) => {
        usage({ input_tokens: 700, output_tokens: 40, server_tool_use: { web_search_requests: 1 } });
        return null;
      });
      await expect(runFootballGridLiveCheck(input('ranked'))).rejects.toThrow('try again');
      const update = db.queries.find(q => q.query.includes('UPDATE football_grid_live_checks lc'))!;
      expect(JSON.parse(String(update.values.find(v => String(v).startsWith('{')))).search)
        .toMatchObject({ input: 700, output: 40, searches: 1 });
    });

    it.each(['staging', 'prod'] as const)('uses a reviewed %s fact before the ranked clock pauses even with broad rules off', async environment => {
      const env = config.NODE_ENV;
      try {
        config.NODE_ENV = environment;
        config.FOOTBALL_GRID_CONTRADICTIONS = 'off';
        db.replies.push({ match: 'JOIN football_career_snapshot', reply: () => [{ excluded: true, proof: null }] });
        await expect(runFootballGridLiveCheck(move())).resolves.toBe(false);
        expect(events).toHaveLength(0);
        expect(model.takeCheck).not.toHaveBeenCalled();
        expect(db.queries.some(q => q.query.includes('INSERT'))).toBe(false);
      } finally { config.NODE_ENV = env; }
    });

    it('falls back when a reviewed exclusion contradicts positive match evidence', async () => {
      const env = config.NODE_ENV;
      try {
        config.NODE_ENV = 'staging';
        config.FOOTBALL_GRID_CONTRADICTIONS = 'off';
        const m = input('unranked');
        m.state.board.columns[1] = criterion('manager:someone', 'Someone', 'manager');
        db.replies.push({ match: 'JOIN football_career_snapshot', reply: () => [{
          canonical: 'Ivo Lumen', excluded: true, listed: ['club:lumen-fc'], proof: { 'manager:someone': '1234' },
        }] });
        model.recall.mockResolvedValue(no);
        await expect(runFootballGridLiveCheck({ ...m, evidence })).rejects.toThrow('try again');
        expect(model.takeCheck).toHaveBeenCalledOnce();
      } finally { config.NODE_ENV = env; }
    });

    it.each(['ranked', 'unranked'] as const)('preserves %s policy on match evidence', async policy => {
      const env = config.NODE_ENV;
      try {
        config.NODE_ENV = 'staging';
        config.FOOTBALL_GRID_CONTRADICTIONS = 'off';
        const m = input(policy);
        m.state.board.columns[1] = criterion('manager:someone', 'Someone', 'manager');
        db.replies.push({ match: 'JOIN football_career_snapshot', reply: () => [{
          canonical: 'Ivo Lumen', listed: ['club:lumen-fc'], proof: { 'manager:someone': '1234' },
        }] });
        model.search.mockResolvedValue({ ...no, source: page });
        const result = runFootballGridLiveCheck({ ...m, evidence });
        if (policy === 'ranked') await expect(result).rejects.toThrow('try again');
        else await expect(result).resolves.toBe(true);
        expect(db.queries.filter(q => /football_career_snapshot|football_answer_facts/.test(q.query))).toHaveLength(1);
        expect(model.takeCheck.mock.calls.length > 0).toBe(policy === 'ranked');
        if (policy === 'unranked') expect(events).toHaveLength(0);
      } finally { config.NODE_ENV = env; }
    });

    it.each(['fresh', 'unsettled name', 'pending', 'confirmed', 'searched'] as const)(
      'checks ranked match proof against the web while respecting %s verdicts', async status => {
        const env = config.NODE_ENV;
        try {
          config.NODE_ENV = 'staging';
          config.FOOTBALL_GRID_CONTRADICTIONS = 'off';
          const m = input('ranked');
          m.state.board.rows[0] = criterion('manager:first', 'First', 'manager');
          m.state.board.columns[1] = criterion('manager:second', 'Second', 'manager');
          if (status !== 'fresh' && status !== 'unsettled name') db.replies[0].reply = () => [{
            outcome: 'refused', verdict: 'no', review: status === 'confirmed' ? 'confirmed' : 'pending',
            searched: status === 'searched', source_url: status === 'searched' ? page : null,
          }];
          db.replies.push({ match: 'JOIN football_career_snapshot', reply: () => [{
            canonical: 'Ivo Lumen', listed: [], proof: { 'manager:first': '1234', 'manager:second': '5678' },
          }] });
          model.recall.mockResolvedValue(no);
          model.search.mockResolvedValue({ ...yes, source: page });
          await runFootballGridLiveCheck({ ...m, evidence, unsettledName: status === 'unsettled name' });
          expect(model.recall).not.toHaveBeenCalled();
          const verify = status !== 'confirmed';
          expect(model.search).toHaveBeenCalledTimes(verify ? 1 : 0);
          if (verify) expect(decided).toBe('accepted');
        } finally { config.NODE_ENV = env; }
      });

    it('keeps time for the model if career evidence stalls', async () => {
      const env = config.NODE_ENV;
      try {
        config.NODE_ENV = 'staging';
        config.FOOTBALL_GRID_CONTRADICTIONS = 'off';
        db.replies.push({ match: 'JOIN football_career_snapshot', reply: () => new Promise(() => {}) as never });
        model.recall.mockResolvedValue(yes);
        await expect(runFootballGridLiveCheck({ ...input('unranked'), evidence })).resolves.toBe(true);
        expect(model.recall).toHaveBeenCalledOnce();
      } finally { config.NODE_ENV = env; }
    });

    it.each([['club','club-quill-united'], ['club','club:quill-united'], ['teammate','teammate:other'], ['trophy_award','trophy:cup']] as const)(
      'permits a unique resolved name with verified %s evidence', async (family, key) => {
        const env = config.NODE_ENV;
        try {
          config.NODE_ENV = 'staging';
          config.FOOTBALL_GRID_CONTRADICTIONS = 'off';
          const m = input('unranked');
          m.state.board.columns[1] = criterion(key, 'Test', family);
          db.replies.push({ match: 'JOIN football_career_snapshot', reply: () => [{
            canonical: 'Ivo Lumen', listed: ['club:lumen-fc'], proof: { [key]: '1234' },
          }] });
          expect(await runFootballGridLiveCheck({ ...m, typed: 'Lumen', resolvedExactly: true, evidence })).toBe(true);
          expect(model.takeCheck).not.toHaveBeenCalled();
        } finally { config.NODE_ENV = env; }
      });

    it.each([
      ['club:quill-united', '1234'],
      ['club-quill-united', '0'],
      ['club-quill-united', 'invalid'],
    ])('keeps a legacy club unresolved for mismatched proof %s / %s', async (key, game) => {
      const env = config.NODE_ENV;
      try {
        config.NODE_ENV = 'staging';
        config.FOOTBALL_GRID_CONTRADICTIONS = 'off';
        const m = input('unranked');
        m.state.board.columns[1] = criterion('club-quill-united', 'Quill United', 'club');
        db.replies.push({ match: 'JOIN football_career_snapshot', reply: () => [{
          canonical: 'Ivo Lumen', listed: ['club:lumen-fc'], proof: { [key]: game },
        }] });
        model.recall.mockResolvedValue(no);
        expect(await runFootballGridLiveCheck({ ...m, resolvedExactly: true, evidence })).toBe(false);
        expect(model.recall).toHaveBeenCalledOnce();
      } finally { config.NODE_ENV = env; }
    });

    it.each(['list', 'career'])('uses a current %s exclusion for a club without a lookup', async scope => {
      db.replies.push({ match: 'JOIN football_grid_coverage', reply: () => [{ scope }] });
      await expect(runFootballGridLiveCheck({ ...input('ranked'), evidence })).resolves.toBe(false);
      expect(events).toHaveLength(0);
      expect(model.takeCheck).not.toHaveBeenCalled();
      expect(model.recall).not.toHaveBeenCalled();
      expect(model.search).not.toHaveBeenCalled();
    });

    it.each(['ranked', 'unranked'] as const)('%s: a clue his career rules out is refused without a check, even for a near spelling', async policy => {
      ruledOutOn();
      db.replies.push({ match: 'football_grid_ruled_out r', reply: () => [{ clue: 'club:lumen-fc' }] });
      await expect(runFootballGridLiveCheck({ ...input(policy), typed: 'ivo lumin', evidence })).resolves.toBe(false);
      const asked = db.queries.find(q => q.query.includes('football_grid_ruled_out r'))!;
      expect(asked.values).toEqual(expect.arrayContaining(['p1', evidence.sourceId, evidence.dob, 'club:lumen-fc', 'wildcard:position-mid']));
      expect(events).toHaveLength(0);
      expect(model.takeCheck).not.toHaveBeenCalled();
      expect(db.queries.some(q => q.query.includes('INSERT'))).toBe(false);
    });

    it('asks the model when the career rules nothing out, with the switch off, without a trusted identity or when the lookup fails', async () => {
      ruledOutOn();
      const ruled = { match: 'football_grid_ruled_out r', reply: (): unknown[] => [] };
      db.replies.push(ruled);
      model.search.mockResolvedValue({ ...yes, source: page });
      const ranked = { ...input('ranked'), evidence };
      await expect(runFootballGridLiveCheck(ranked)).resolves.toBe(true);
      ruled.reply = () => [{ clue: 'club:lumen-fc' }];
      await expect(runFootballGridLiveCheck({ ...ranked, evidence: { ...evidence, usable: false } })).resolves.toBe(true);
      await expect(runFootballGridLiveCheck({ ...ranked, evidence: { ...evidence, sourceId: null } })).resolves.toBe(true);
      config.FOOTBALL_GRID_RULED_OUT = 'off';
      const looked = db.queries.filter(q => q.query.includes('football_grid_ruled_out r')).length;
      await expect(runFootballGridLiveCheck(ranked)).resolves.toBe(true);
      expect(db.queries.filter(q => q.query.includes('football_grid_ruled_out r'))).toHaveLength(looked);
      config.FOOTBALL_GRID_RULED_OUT = 'on';
      ruled.reply = () => { throw new Error('relation does not exist'); };
      await expect(runFootballGridLiveCheck(ranked)).resolves.toBe(true);
      expect(model.search).toHaveBeenCalledTimes(5);
    });

    it('a ruled-out clue still refuses when the other clue only has an unproven contradiction', async () => {
      config.FOOTBALL_GRID_CONTRADICTIONS = 'verified';
      ruledOutOn();
      db.replies.push({ match: 'football_grid_ruled_out r', reply: () => [{ clue: 'club:lumen-fc' }] });
      const board = state().board;
      const keeper = criterion('wildcard:position-gk', 'Goalkeeper', 'wildcard');
      const columns = [board.columns[0], keeper, board.columns[2]] as typeof board.columns;
      await expect(runFootballGridLiveCheck({ ...input('ranked'), state: state({ board: { ...board, columns } }), typed: 'ivo lumin', evidence })).resolves.toBe(false);
      expect(model.search).not.toHaveBeenCalled();
    });

    it('does not refuse on a ruled-out clue while the fresher match evidence is unavailable', async () => {
      ruledOutOn();
      db.replies.push({ match: 'JOIN football_career_snapshot', reply: () => { throw new Error('timeout'); } },
        { match: 'football_grid_ruled_out r', reply: () => [{ clue: 'club:lumen-fc' }] });
      model.search.mockResolvedValue({ ...yes, source: page });
      await expect(runFootballGridLiveCheck({ ...input('ranked'), evidence })).resolves.toBe(true);
      expect(db.queries.some(q => q.query.includes('football_grid_ruled_out r'))).toBe(false);
    });

    it('does not use a ruled-out clue off a server, where the match evidence is never looked up', async () => {
      config.FOOTBALL_GRID_RULED_OUT = 'on';
      db.replies.push({ match: 'football_grid_ruled_out r', reply: () => [{ clue: 'club:lumen-fc' }] });
      model.search.mockResolvedValue({ ...yes, source: page });
      await expect(runFootballGridLiveCheck({ ...input('ranked'), evidence })).resolves.toBe(true);
      expect(db.queries.some(q => q.query.includes('football_grid_ruled_out r'))).toBe(false);
    });

    it('leaves a missing club on an incomplete list eligible for web verification', async () => {
      model.recall.mockResolvedValue(yes);
      model.search.mockResolvedValue({ ...yes, source: page });
      await expect(runFootballGridLiveCheck({ ...input('ranked'), evidence })).resolves.toBe(true);
      expect(model.search).toHaveBeenCalledOnce();
    });

    it('uses a stored role exclusion on either axis before pausing or spending', async () => {
      const env = config.NODE_ENV;
      config.NODE_ENV = 'staging';
      db.replies.push({ match: 'JOIN football_career_snapshot', reply: () => [{ excluded: true, proof: null }] });
      try {
        for (const reverse of [false, true]) {
          const m = move();
          const b = m.state.board;
          if (reverse) [b.rows[0], b.columns[1]] = [b.columns[1], b.rows[0]];
          await expect(runFootballGridLiveCheck(m)).resolves.toBe(false);
        }
      } finally { config.NODE_ENV = env; }
      expect(events).toHaveLength(0);
      expect(model.takeCheck).not.toHaveBeenCalled();
      expect(model.recall).not.toHaveBeenCalled();
      expect(model.search).not.toHaveBeenCalled();
      expect(db.queries.some(q => q.query.includes('INSERT'))).toBe(false);
    });

    it('keeps a ranked, sourced Vinagre rescue when his primary position is midfielder', async () => {
      const m = move();
      m.state.board.rows[0] = criterion('manager:nuno-espirito-santo', 'Nuno Espírito Santo', 'manager');
      model.recall.mockResolvedValue(yes);
      model.search.mockResolvedValue({ ...yes, source: page });
      await expect(runFootballGridLiveCheck({ ...m, playerName: 'Rúben Vinagre',
        evidence: { ...evidence, sourceId: '357158', dob: '1999-04-09', position: 'MID',
          sourcePosition: 'Midfield', listed: ['wildcard:position-mid'] } })).resolves.toBe(true);
      expect(model.search).toHaveBeenCalledOnce();
    });

    it('preserves accepted cache hits, including when axes are reversed', async () => {
      db.replies[0].reply = () => [{ outcome: 'accepted', verdict: 'yes', searched: true, source_url: page }];
      await expect(runFootballGridLiveCheck(move())).resolves.toBe(true);
      expect(db.queries[0].query).toContain('OR (row_key = ? AND column_key = ?)');
      expect(model.takeCheck).not.toHaveBeenCalled();
    });

    it.each(['shadow', 'off'] as const)('does not override Sonnet in %s mode', async mode => {
      config.FOOTBALL_GRID_CONTRADICTIONS = mode;
      model.search.mockResolvedValue({ ...no, source: page });
      await expect(runFootballGridLiveCheck(move())).resolves.toBe(false);
      expect(model.search).toHaveBeenCalledOnce();
      expect(model.recall).not.toHaveBeenCalled();
    });

    it('does not generalize from a winger to all positions or exclude uncertain players', () => {
      for (const change of [{ sourceId: 'other' }, { dob: null }, { usable: false }, { sourcePosition: null },
        { listed: [] }, { listed: [...evidence.listed, defender.key] }]) {
        expect(contradiction({ ...evidence, ...change }, defender)).toBeNull();
      }
      expect(contradiction(evidence, criterion('country:es', 'Spain', 'country'))).toBeNull();
      expect(contradiction(evidence, criterion('wildcard:position-gk', 'GK', 'wildcard'))).toBe('outfield');
      const decade = criterion('wildcard:born-1990s', '1990s', 'wildcard');
      expect(contradiction(evidence, decade)).toBe('birth_decade');
      expect(contradiction({ ...evidence, listed: [] }, decade)).toBeNull();
      expect(contradiction({ ...evidence, dob: '1990-01-01' }, decade)).toBeNull();
    });
  });

  it('starts a ranked search directly even after a memory-only refusal', async () => {
    db.replies[0].reply = () => [{ outcome: 'refused', verdict: 'no', review: 'pending', searched: false, source_url: null }];
    model.search.mockResolvedValue({ ...yes, source: page });
    await expect(runFootballGridLiveCheck(input('ranked'))).resolves.toBe(true);
    expect(model.takeCheck).toHaveBeenCalledOnce();
    expect(model.takeCheck).toHaveBeenCalledWith('football_grid_ranked', 'search', 0.25);
    expect(model.recall).not.toHaveBeenCalled();
  });

  describe('career sheets before a web search', () => {
    const wiki = 'https://en.wikipedia.org/wiki/Ivo_Lumen';
    const own = { key: 'player:p1', url: wiki, name: 'Ivo Lumen', dob: '1981-02-03', sheet: { page: 'Ivo Lumen', born: '1981-02-03', clubs: ['2001-2004 Lumen FC [90 league games, about 30 a season]'], honours: ['Lumen FC: Lumen Cup 2003'] } };
    const hold = (...rows: unknown[]) => db.replies.push({ match: 'FROM football_grid_sheets', reply: () => rows });

    it.each(['ranked', 'unranked'] as const)('%s: a sheet that proves both clues accepts, citing his page, without a search', async policy => {
      hold(own);
      model.readEvidence.mockResolvedValue(['yes', 'yes']);
      await expect(runFootballGridLiveCheck(input(policy))).resolves.toBe(true);
      expect(model.search).not.toHaveBeenCalled();
      // Memory is asked beside the sheet in other games, never in ranked.
      expect(model.recall).toHaveBeenCalledTimes(policy === 'ranked' ? 0 : 1);
      expect(model.takeCheck.mock.calls.map(([pool]) => pool)).toEqual(policy === 'ranked' ? ['football_grid_sheets'] : ['football_grid_unranked', 'football_grid_sheets']);
      const update = db.queries.find(q => q.query.includes('UPDATE football_grid_live_checks lc'))!;
      expect(update.values).toEqual(expect.arrayContaining(['accepted', 'yes', true, wiki, 'career', expect.stringContaining('"decidedBy":"sheet"')]));
    });

    it.each([['no', 'yes'], ['unsure', 'no'], ['no', 'no']])('one clue ruled out refuses (%s, %s)', async (...clues) => {
      hold(own);
      model.readEvidence.mockResolvedValue(clues);
      await expect(runFootballGridLiveCheck(input('ranked'))).resolves.toBe(false);
      expect(decided).toBe('refused');
      expect(model.search).not.toHaveBeenCalled();
    });

    it.each([[['yes', 'unsure']], [['unsure', 'unsure']], [null]])('what the sheet leaves open goes to the web (%j)', async clues => {
      hold(own);
      model.readEvidence.mockResolvedValue(clues);
      model.search.mockResolvedValue({ ...yes, source: page });
      await expect(runFootballGridLiveCheck(input('ranked'))).resolves.toBe(true);
      expect(model.search).toHaveBeenCalledOnce();
    });

    it('asks the web when a sheet is missing, the lookup fails, the switch is off or the allowance is used up', async () => {
      model.search.mockResolvedValue({ ...yes, source: page });
      const teammate = state();
      teammate.board.rows[0] = criterion('teammate:p9', 'Club teammate of Jory Vesper', 'teammate');
      hold(own);
      await expect(runFootballGridLiveCheck({ ...input('ranked'), state: teammate })).resolves.toBe(true);
      model.takeCheck.mockImplementation(async (_pool: string, step: string) => step === 'search');
      await expect(runFootballGridLiveCheck(input('ranked'))).resolves.toBe(true);
      model.takeCheck.mockResolvedValue(true);
      config.FOOTBALL_GRID_SHEETS = 'off';
      try { await expect(runFootballGridLiveCheck(input('ranked'))).resolves.toBe(true); } finally { config.FOOTBALL_GRID_SHEETS = 'on'; }
      db.replies.at(-1)!.reply = () => { throw new Error('no table'); };
      await expect(runFootballGridLiveCheck(input('ranked'))).resolves.toBe(true);
      expect(model.readEvidence).not.toHaveBeenCalled();
      expect(model.search).toHaveBeenCalledTimes(4);
    });

    it('a clue any record of ours speaks for is neither refused nor accepted by a doubtful page', async () => {
      hold(own);
      db.replies.push({ match: 'SELECT k.key FROM (VALUES', reply: () => [{ key: 'club:lumen-fc' }] });
      model.search.mockResolvedValue({ ...yes, source: page });
      for (const [i, clues] of [['no', 'yes'], ['unsure', 'yes'], ['no', 'unsure']].entries()) {
        model.readEvidence.mockResolvedValue(clues);
        await expect(runFootballGridLiveCheck(input('ranked'))).resolves.toBe(true);
        expect(model.search).toHaveBeenCalledTimes(i + 1);
      }
      model.readEvidence.mockResolvedValue(['yes', 'no']);
      await expect(runFootballGridLiveCheck(input('ranked'))).resolves.toBe(false);
      expect(model.search).toHaveBeenCalledTimes(3);
    });

    it('a player-manager may be his own manager', async () => {
      const boss = state();
      boss.board.rows[0] = criterion('manager:ivo-lumen', 'Ivo Lumen', 'manager');
      hold(own, { key: 'manager:ivo-lumen', url: wiki, sheet: { page: 'Ivo Lumen', managed: ['2003-2005 Lumen FC'] } });
      model.readEvidence.mockResolvedValue(['yes', 'yes']);
      model.search.mockResolvedValue({ ...yes, source: page });
      await expect(runFootballGridLiveCheck({ ...input('ranked'), state: boss })).resolves.toBe(true);
      expect(model.search).toHaveBeenCalledOnce();
      expect(String(model.readEvidence.mock.calls[0]![1])).toContain('2003-2005 Lumen FC');
    });

    describe('on the subscription, when his page is read slowly', () => {
      const wait = config.FOOTBALL_GRID_LIVE_CHECK_WAIT_MS;
      const after = <T,>(ms: number, value: T) => () => new Promise<T>((done) => { setTimeout(() => done(value), ms); });
      const web = { ...yes, source: page };
      /** The verdict, or why there is none, and after how many seconds. */
      const run = async (sheet: () => Promise<unknown>, search: () => Promise<unknown>, policy: 'ranked' | 'unranked' = 'ranked') => {
        hold(own);
        model.readEvidence.mockImplementation(sheet as never);
        model.search.mockImplementation(search as never);
        const began = Date.now();
        const check = runFootballGridLiveCheck(input(policy)).then((ok) => ok, (e: Error) => e.message).then((said) => [said, Math.round((Date.now() - began) / 1_000)]);
        await vi.advanceTimersByTimeAsync(20_000);
        return check;
      };
      beforeEach(() => { vi.useFakeTimers(); Object.assign(config, { ANSWER_CHECKER_URL: 'http://checker.test', FOOTBALL_GRID_LIVE_CHECK_WAIT_MS: 15_000 }); });
      afterEach(() => { vi.useRealTimers(); Object.assign(config, { ANSWER_CHECKER_URL: undefined, FOOTBALL_GRID_LIVE_CHECK_WAIT_MS: wait }); });

      it('the web search starts beside it, and the page decides when it is first', async () => {
        expect(await run(after(6_000, ['yes', 'yes']), after(11_000, web))).toEqual([true, 6]);
        expect(model.search).toHaveBeenCalledOnce();
        expect(model.search.mock.calls[0]![2]).toBeGreaterThan(10_000);
        const update = db.queries.find(q => q.query.includes('UPDATE football_grid_live_checks lc'))!;
        expect(update.values).toEqual(expect.arrayContaining(['accepted', 'career', expect.stringContaining('"decidedBy":"sheet"')]));
        expect(await run(after(6_000, ['yes', 'no']), after(11_000, web))).toEqual([false, 6]);
      });

      it('the web decides when it is first, and when the page leaves the square open', async () => {
        expect(await run(after(9_000, ['yes', 'yes']), after(3_000, web))).toEqual([true, 7]);
        expect(db.queries.find(q => q.query.includes('UPDATE football_grid_live_checks lc'))!.values).not.toContain('career');
        // The page agrees a moment later: it was the web that decided.
        db.queries.length = 0;
        expect(await run(after(7_200, ['yes', 'yes']), after(3_000, web))).toEqual([true, 7]);
        expect(db.queries.find(q => q.query.includes('UPDATE football_grid_live_checks lc'))!.values).not.toContain('career');
        expect(await run(after(6_000, ['yes', 'unsure']), after(8_000, web))).toEqual([true, 12]);
        expect(await run(after(6_000, null), after(8_000, { ...no, source: page }))).toEqual([false, 12]);
      });

      it('a web search that settles nothing or fails leaves it to the page', async () => {
        expect(await run(after(9_000, ['yes', 'yes']), after(3_000, { ...yes, source: null }))).toEqual([true, 9]);
        expect(await run(after(9_000, ['yes', 'yes']), async () => { throw new Error('down'); })).toEqual([true, 9]);
        model.takeCheck.mockImplementation(async (_pool: string, step: string) => step !== 'search');
        expect(await run(after(9_000, ['yes', 'yes']), after(3_000, web))).toEqual([true, 9]);
      });

      it('nobody knows when both have settled it and do not agree', async () => {
        expect(await run(after(7_000, ['yes', 'no']), after(3_000, web))).toEqual([expect.stringContaining('temporarily unavailable'), 7]);
        expect(decided).toBe('unsure');
        // A moment apart is as good as at once.
        expect(await run(after(7_150, ['yes', 'no']), after(3_000, web))).toEqual([expect.stringContaining('temporarily unavailable'), 7]);
      });

      it('memory does not go before a page that came while it was asked', async () => {
        model.recall.mockImplementation(after(4_600, no) as never);
        expect(await run(after(4_300, ['yes', 'yes']), after(3_000, web), 'unranked')).toEqual([true, 5]);
        expect(model.search).not.toHaveBeenCalled();
        db.replies.push({ match: 'SELECT k.key FROM (VALUES', reply: () => [{ key: 'club:lumen-fc' }] });
        expect(await run(after(4_300, ['no', 'yes']), after(3_000, web), 'unranked')).toEqual([true, 8]);
      });

      it('a page answered in time is in time, also while our own records are still asked', async () => {
        const records = (rows: unknown[]) => db.replies.push({ match: 'SELECT k.key FROM (VALUES', reply: () => new Promise((done) => { setTimeout(() => done(rows), 4_050); }) as never });
        model.recall.mockResolvedValue(yes);
        records([]);
        expect(await run(after(3_850, ['no', 'yes']), after(3_000, web), 'unranked')).toEqual([false, 4]);
        expect(model.search).not.toHaveBeenCalled();
      });

      it('an allowance that cannot be asked, or slowly, takes nothing from the page', async () => {
        const asked = (search: () => Promise<boolean>) => model.takeCheck.mockImplementation((_pool: string, step: string) => (step === 'search' ? search() : Promise.resolve(true)));
        asked(async () => { throw new Error('down'); });
        expect(await run(after(6_000, ['yes', 'yes']), after(3_000, web))).toEqual([true, 6]);
        asked(() => new Promise(() => {}));
        expect(await run(after(6_000, ['yes', 'yes']), after(3_000, web))).toEqual([true, 6]);
        expect(model.giveBackCheck).not.toHaveBeenCalled();
        asked(after(3_000, true));
        expect(await run(after(6_000, ['yes', 'yes']), after(3_000, web))).toEqual([true, 6]);
        expect(model.search).not.toHaveBeenCalled();
        // Taken after the page had decided, and no search was asked for it: it goes back, once.
        expect(model.giveBackCheck.mock.calls).toEqual([['football_grid_ranked', 'search', '2030-01-02']]);
        // Taken when all the time was gone: the same. One that was used up is none to give back.
        asked(after(14_000, true));
        await run(after(18_000, ['yes', 'yes']), after(3_000, web));
        expect(model.giveBackCheck).toHaveBeenCalledTimes(2);
        asked(async () => false);
        await run(after(6_000, ['yes', 'yes']), after(3_000, web));
        expect(model.giveBackCheck).toHaveBeenCalledTimes(2);
      });

      it('a search that was asked is never given back, also when the page was quicker', async () => {
        expect(await run(after(6_000, ['yes', 'yes']), after(11_000, web))).toEqual([true, 6]);
        expect(model.giveBackCheck).not.toHaveBeenCalled();
      });

      it('what the slower one used is noted after the verdict, and changes nothing else', async () => {
        const used = { input_tokens: 70, output_tokens: 7, server_tool_use: { web_search_requests: 1 } };
        const metered = <T,>(ms: number, value: T, at: number) => (...args: unknown[]) => new Promise<T>((done) => { setTimeout(() => { (args[at] as (u: typeof used) => void)(used); done(value); }, ms); });
        const notes = () => db.queries.filter((q) => q.query.startsWith('UPDATE football_grid_live_checks SET check_details')).map((q) => JSON.parse(String(q.values[0])));
        db.replies.push({ match: 'UPDATE football_grid_live_checks lc', reply: () => [{ outcome: 'accepted' }] });
        expect(await run(metered(6_000, ['yes', 'yes'], 3) as never, metered(5_000, web, 3) as never)).toEqual([true, 6]);
        expect(notes()).toEqual([expect.objectContaining({ decidedBy: 'sheet', sheet: expect.objectContaining({ input: 70 }), search: expect.objectContaining({ input: 70, searches: 1 }) })]);
        db.queries.length = 0;
        expect(await run(metered(9_000, ['yes', 'yes'], 3) as never, metered(3_000, web, 3) as never)).toEqual([true, 7]);
        expect(notes()).toEqual([expect.objectContaining({ sheet: expect.objectContaining({ input: 70 }) })]);
        // Nothing came after the verdict: nothing is written again.
        db.queries.length = 0;
        expect(await run(metered(3_000, ['yes', 'yes'], 3) as never, metered(3_000, web, 3) as never)).toEqual([true, 3]);
        expect(notes()).toEqual([]);
      });

      it('the paid key keeps the old order: the page is stopped, then the web is asked', async () => {
        Object.assign(config, { ANSWER_CHECKER_URL: undefined });
        hold(own);
        model.readEvidence.mockImplementation(((_t: string, _e: string, ms: number) => new Promise((done) => { setTimeout(() => done(ms >= 4_000 ? ['yes', 'yes'] : null), 3_900); })) as never);
        const began = Date.now();
        const check = runFootballGridLiveCheck(input('ranked')).then((ok) => [ok, Math.round((Date.now() - began) / 1_000)]);
        await vi.advanceTimersByTimeAsync(20_000);
        expect(await check).toEqual([true, 4]);
        expect(model.search).not.toHaveBeenCalled();
      });

      it('a page read in time decides alone', async () => {
        expect(await run(after(3_500, ['yes', 'yes']), after(3_000, web))).toEqual([true, 4]);
        expect(model.search).not.toHaveBeenCalled();
      });

      it('other games: what the model remembers still spares the search', async () => {
        model.recall.mockResolvedValue(no);
        expect(await run(after(9_000, ['yes', 'yes']), after(3_000, web), 'unranked')).toEqual([false, 4]);
        expect(model.search).not.toHaveBeenCalled();
      });
    });

    it('on the subscription: time for a web search stays free, and a sheet that has too little left is not read', async () => {
      const wait = config.FOOTBALL_GRID_LIVE_CHECK_WAIT_MS;
      Object.assign(config, { ANSWER_CHECKER_URL: 'http://checker.test', FOOTBALL_GRID_LIVE_CHECK_WAIT_MS: 15_000 });
      hold(own);
      model.readEvidence.mockResolvedValue(['yes', 'unsure']);
      model.search.mockResolvedValue({ ...yes, source: page });
      try {
        await expect(runFootballGridLiveCheck(input('ranked'))).resolves.toBe(true);
        expect(model.readEvidence.mock.calls[0]![2]).toBeGreaterThanOrEqual(2_000);
        expect(model.search.mock.calls[0]![2]).toBeGreaterThan(10_000);
        model.readEvidence.mockClear();
        await expect(runFootballGridLiveCheck({ ...input('ranked'), until: Date.now() + 12_400 })).resolves.toBe(true);
        expect(model.readEvidence).not.toHaveBeenCalled();
      } finally { Object.assign(config, { ANSWER_CHECKER_URL: undefined, FOOTBALL_GRID_LIVE_CHECK_WAIT_MS: wait }); }
    });

    it('ranked: a teammate whose seasons are on both pages is accepted without a search; without them the web is asked', async () => {
      const teammate = state();
      teammate.board.rows[0] = criterion('teammate:p9', 'Club teammate of Jory Vesper', 'teammate');
      const mate = { key: 'player:p9', url: 'https://en.wikipedia.org/wiki/Jory_Vesper', name: 'Jory Vesper', dob: '1980-01-02',
        sheet: { page: 'Jory Vesper', born: '1980-01-02', clubs: ['2005-2006 Lumen FC [9 league games]'] } };
      const evidence = { seasons: ['2005–06 | Lumen FC | League 9'] };
      model.readEvidence.mockResolvedValue(['yes', 'yes']);
      model.search.mockResolvedValue({ ...yes, source: page });
      hold({ ...own, evidence }, { ...mate, evidence });
      await expect(runFootballGridLiveCheck({ ...input('ranked'), state: teammate })).resolves.toBe(true);
      expect(model.search).not.toHaveBeenCalled();
      const asked = model.readEvidence.mock.calls[0]!;
      expect(asked[0]).toContain('season-by-season table');
      expect(JSON.parse(asked[1]).clue1['his seasons']).toEqual(evidence.seasons);
      db.replies.pop();
      hold({ ...own, evidence }, { ...mate, evidence: null });
      await expect(runFootballGridLiveCheck({ ...input('ranked'), state: teammate })).resolves.toBe(true);
      expect(model.search).toHaveBeenCalledOnce();
    });

    it('ranked: a teammate the dates prove is accepted without a search', async () => {
      const teammate = state();
      teammate.board.rows[0] = criterion('teammate:p9', 'Club teammate of Jory Vesper', 'teammate');
      hold(own, { key: 'player:p9', url: 'https://en.wikipedia.org/wiki/Jory_Vesper', name: 'Jory Vesper', dob: '1980-01-02',
        sheet: { page: 'Jory Vesper', born: '1980-01-02', clubs: ['2000-2005 Lumen FC [150 league games, about 30 a season]'] } });
      model.readEvidence.mockResolvedValue(['yes', 'yes']);
      await expect(runFootballGridLiveCheck({ ...input('ranked'), state: teammate })).resolves.toBe(true);
      expect(model.search).not.toHaveBeenCalled();
    });

    it('nobody is his own teammate, also under a second entry, and that costs nothing', async () => {
      const teammate = state();
      teammate.board.rows[0] = criterion('teammate:p9', 'Club teammate of Ivo Lumen', 'teammate');
      hold(own, { ...own, key: 'player:p9' });
      await expect(runFootballGridLiveCheck({ ...input('ranked'), state: teammate })).resolves.toBe(false);
      expect(model.readEvidence).not.toHaveBeenCalled();
      expect(model.takeCheck).not.toHaveBeenCalled();
    });

    it('a decision read from a sheet is stored so that no version of this code reuses it, and counts towards the guard', async () => {
      hold(own);
      model.readEvidence.mockResolvedValue(['no', 'no']);
      await runFootballGridLiveCheck(input('ranked'));
      expect(db.queries.find(q => q.query.includes('SELECT outcome, verdict, searched, source_url'))!.query).toContain("model IS DISTINCT FROM 'career'");
      expect(db.queries.find(q => q.query.includes('UPDATE football_grid_live_checks lc'))!.values).toContain('career');
      expect(db.queries.find(q => q.query.includes('AS today'))!.query).toContain("check_details->>'decidedBy' = 'sheet'");
    });

    it('a sheet filed under the wrong footballer is not read', async () => {
      hold({ ...own, sheet: { ...own.sheet, page: 'Jude Lumen', born: '1984-05-06' } });
      model.search.mockResolvedValue({ ...yes, source: page });
      await expect(runFootballGridLiveCheck(input('ranked'))).resolves.toBe(true);
      expect(model.readEvidence).not.toHaveBeenCalled();
      expect(model.search).toHaveBeenCalledOnce();
    });

    it('knows whose sheet it is', () => {
      const sheet = { page: 'Ivo Lúmen (footballer, born 1981)', born: '1981-02-03' };
      expect(sheetIsHis('player:p1', sheet, 'I. Lumen', '1981-02-03')).toBe(true);
      expect(sheetIsHis('player:p1', sheet, 'Ivo Lumen', '1981-01-01')).toBe(true);
      expect(sheetIsHis('player:p1', sheet, 'Jude Lumen', '1981-01-01')).toBe(false);
      expect(sheetIsHis('player:p1', { ...sheet, born: '1981-01-01' }, 'Jude Lumen', '1981-01-01')).toBe(false);
      expect(sheetIsHis('player:p1', sheet, 'Ivo Lumen', '1981-02-04')).toBe(false);
      expect(sheetIsHis('player:p1', sheet, 'Ivo Lumen', null)).toBe(true);
      expect(sheetIsHis('player:p1', sheet, 'Jude Lumen', null)).toBe(false);
      expect(sheetIsHis('player:p1', sheet, null, null)).toBe(false);
      expect(sheetIsHis('manager:ivo-lumen', { page: 'Ivo Lúmen' }, null, null)).toBe(true);
      expect(sheetIsHis('manager:ivo-lumen', { page: 'Jude Lumen' }, null, null)).toBe(false);
    });

    describe('a yes about playing with or under someone', () => {
      const clubs = (...list: string[]) => ({ clubs: list });
      const managed = (...list: string[]) => ({ managed: list });

      it.each([
        ['regulars through a whole year', ['2010-2013 Lumen [70 league games, about 23 a season]'], ['2011-2015 Lumen [90 league games, about 22 a season]'], true],
        ['years that only touch', ['2010-2012 Lumen [60 league games]'], ['2012-2015 Lumen [90 league games]'], false],
        ['one shared turn of the year', ['2010-2013 Lumen [70 league games]'], ['2012-2015 Lumen [90 league games]'], false],
        ['a season inside the other\'s time', ['2012-2013 Lumen (loan) [25 league games]'], ['2010-2015 Lumen [120 league games]'], true],
        ['out on loan that year', ['2010-2013 Lumen [70 league games]', '2011-2012 Vesper (loan) [30 league games]'], ['2010-2015 Lumen [120 league games]'], false],
        ['out on loan, games unknown', ['2010-2013 Lumen [70 league games]', '2011-2012 Vesper (loan) [? league games]'], ['2010-2015 Lumen [120 league games]'], false],
        ['out on loan, written badly', ['2010-2013 Lumen [70 league games]', '2011-2012 Vesper(loan [30]'], ['2010-2015 Lumen [120 league games]'], false],
        ['a club whose name differs by an accent', ['2010-2013 Lumení [70 league games]'], ['2010-2015 Lumeni [120 league games]'], false],
        ['a second team', ['2010-2013 Lumen-2 [70 league games]'], ['2010-2015 Lumen-2 [120 league games]'], false],
        ['a young team', ['2010-2013 Jong Lumen [70 league games]'], ['2010-2015 Jong Lumen [120 league games]'], false],
        ['a club without a name', ['2010-2013 unnamed club [70 league games]'], ['2010-2015 unnamed club [120 league games]'], false],
        ['there today, out until next summer', [`${new Date().getUTCFullYear() - 1}-now Lumen [90 league games]`, `${new Date().getUTCFullYear()}-${new Date().getUTCFullYear() + 1} Vesper (loan) [9 league games]`], ['2023-now Lumen [120 league games]'], false],
        ['there today, out for a part of this year', [`${new Date().getUTCFullYear()}-now Lumen [12 league games]`, `${new Date().getUTCFullYear()} Vesper (loan) [14 league games]`], [`${new Date().getUTCFullYear()}-now Lumen [11 league games]`], false],
        ['the other one out on loan', ['2012-2013 Lumen (loan) [25 league games]'], ['2010-2015 Lumen [120 league games]', '2012-2013 Vesper (loan) [30 league games]'], false],
        ['academy years', ['2010-2013 Lumen [70 league games]'], ['2010-2020 Lumen [150 league games, about 15 a season]'], false],
        ['a club that shares its name', ['2010-2013 Lumen (the club Lumen S.C.) [70 league games]'], ['2010-2015 Lumen (the club Lumen FC) [120 league games]'], false],
        ['a reserve side of the club', ['2010-2013 Lumen B (the club Lumen FC) [70 league games]'], ['2010-2015 Lumen B (the club Lumen FC) [120 league games]'], false],
        ['both there today', [`${new Date().getUTCFullYear() - 1}-now Lumen [28 league games]`], [`${new Date().getUTCFullYear()}-now Lumen [6 league games]`], true],
        ['there today, but out on loan', ['2025-now Lumen [28 league games]', '2026-now Vesper (loan) [9 league games]'], ['2026-now Lumen [6 league games]'], false],
        ['there today, hardly in the team', ['2024-now Lumen [1 league games, about 0 a season]'], ['2023-now Lumen [90 league games]'], false],
        ['years written the wrong way round', ['2014-2012 Lumen [25 league games]'], ['2010-2015 Lumen [120 league games]'], false],
        ['a line that cannot be read', ['2010-2013 Lumen [70 league games]', '2010, 2012 Vesper (loan) [9 league games]'], ['2010-2015 Lumen [120 league games]'], false],
      ])('teammate: %s', (_case, own, his, proven) => {
        expect(provenTogether('teammate', clubs(...own), clubs(...his))).toBe(proven);
        expect(provenTogether('teammate', clubs(...his), clubs(...own))).toBe(proven);
      });

      it('his academy years do not count, however many games came later', () => {
        const star = { born: '1993-03-03', ...clubs('2009-2023 Lumen [308 league games, about 22 a season]') };
        expect(provenTogether('teammate', { born: '1984-02-02', ...clubs('2009-2011 Lumen [65 league games]') }, star)).toBe(false);
        expect(provenTogether('teammate', { born: '1984-02-02', ...clubs('2015-2018 Lumen [65 league games]') }, star)).toBe(true);
      });

      it.each([
        ['a whole year under him', ['2010-2013 Lumen (the club Lumen F.C.) [70 league games]'], ['2011-2015 Lumen'], true],
        ['another club of that name', ['2010-2013 Lumen (the club Lumen S.C.) [70 league games]'], ['2011-2015 Lumen'], false],
        ['its youth team', ['2010-2013 Lumen [70 league games]'], ['2009-2015 Lumen (youth)'], false],
        ['he came the year the player left', ['2010-2012 Lumen [60 league games]'], ['2012-2015 Lumen'], false],
        ['both there today', [`${new Date().getUTCFullYear()}-now Lumen [6 league games]`], [`${new Date().getUTCFullYear()}-now Lumen`], true],
        ['the footballer has left', ['2024-2026 Lumen [50 league games]'], ['2026-now Lumen'], false],
      ])('manager: %s', (_case, own, his, proven) => {
        expect(provenTogether('manager', clubs(...own), managed(...his))).toBe(proven);
      });

      it('counts only with the dates behind it; a no always counts, and a winning campaign is never proven', () => {
        const page = (sheet: Record<string, unknown>) => ({ url: wiki, sheet });
        const club = { family: 'club' as const, key: 'club:x' };
        const mate = { family: 'teammate' as const, key: 'teammate:x' };
        const regular = page(clubs('2010-2015 Lumen [120 league games]'));
        const short = page(clubs('2015-2016 Lumen [20 league games]'));
        expect(provableVerdicts(['yes', 'yes'], [mate, club], { player: regular, clues: [regular, null] })).toEqual(['yes', 'yes']);
        expect(provableVerdicts(['yes', 'yes'], [mate, club], { player: regular, clues: [short, null] })).toEqual(['unsure', 'yes']);
        expect(provableVerdicts(['unsure', 'no'], [mate, mate], { player: regular, clues: [regular, regular] })).toEqual(['unsure', 'no']);
        for (const [family, key] of [['trophy_award', 'trophy:x'], ['wildcard', 'wildcard:treble-winner']] as const) {
          expect(provableVerdicts(['yes', 'no'], [{ family, key }, { family, key }], { player: regular, clues: [null, null] })).toEqual(['unsure', 'no']);
        }
      });
    });

    it.each(['slow', 'failed'])('other games: a %s allowance lookup for memory leads to the web, not to a cancelled move', async (how) => {
      config.FOOTBALL_GRID_SHEETS = 'off';
      const wait = config.FOOTBALL_GRID_LIVE_CHECK_WAIT_MS;
      config.FOOTBALL_GRID_LIVE_CHECK_WAIT_MS = 7_400;
      model.takeCheck.mockImplementation((_pool: string, step: string) => (step === 'search' ? Promise.resolve(true)
        : how === 'slow' ? new Promise(() => {}) : Promise.reject(new Error('busy'))));
      model.search.mockResolvedValue({ ...yes, source: page });
      try { await expect(runFootballGridLiveCheck(input('unranked'))).resolves.toBe(true); } finally {
        config.FOOTBALL_GRID_SHEETS = 'on';
        config.FOOTBALL_GRID_LIVE_CHECK_WAIT_MS = wait;
      }
      expect(model.recall).not.toHaveBeenCalled();
      expect(model.search).toHaveBeenCalledOnce();
    });

    describe('ranked, when the name did not settle who was meant', () => {
      const asked = { ...input('ranked'), unsettledName: true };

      it('his sheet decides before the model\'s memory', async () => {
        hold(own);
        model.readEvidence.mockResolvedValue(['yes', 'yes']);
        model.recall.mockResolvedValue(no);
        await expect(runFootballGridLiveCheck(asked)).resolves.toBe(true);
        expect(model.search).not.toHaveBeenCalled();
      });

      it('after an open sheet, a remembered no spares the search and a remembered yes still needs a page', async () => {
        hold(own);
        model.readEvidence.mockResolvedValue(['yes', 'unsure']);
        model.recall.mockResolvedValue(no);
        await expect(runFootballGridLiveCheck(asked)).resolves.toBe(false);
        expect(decided).toBe('refused');
        expect(model.search).not.toHaveBeenCalled();
        model.recall.mockResolvedValue(yes);
        model.search.mockResolvedValue({ ...yes, source: page });
        await expect(runFootballGridLiveCheck(asked)).resolves.toBe(true);
        expect(model.search).toHaveBeenCalledOnce();
      });

      it('a remembered no settles nothing while his sheet could not be read', async () => {
        hold(own);
        model.recall.mockResolvedValue(no);
        model.search.mockResolvedValue({ ...yes, source: page });
        await expect(runFootballGridLiveCheck({ ...asked, until: Date.now() + 6_500 })).resolves.toBe(true);
        expect(model.readEvidence).not.toHaveBeenCalled();
        model.readEvidence.mockResolvedValue(null);
        await expect(runFootballGridLiveCheck(asked)).resolves.toBe(true);
        expect(model.search).toHaveBeenCalledTimes(2);
      });

      it.each([
        ['its lookup is slow', () => new Promise(() => {}), async () => true, 1],
        ['its lookup fails', () => { throw new Error('down'); }, async () => true, 1],
        ['the allowance lookup is slow', () => [own], (pool: string) => (pool === 'football_grid_sheets' ? new Promise<boolean>(() => {}) : Promise.resolve(true)), 1],
        ['the allowance lookup fails', () => [own], async (pool: string) => { if (pool === 'football_grid_sheets') throw new Error('down'); return true; }, 1],
        ['there is none', () => [], async () => true, 0],
        ['the allowance is used up', () => [own], async (pool: string) => pool !== 'football_grid_sheets', 0],
      ] as const)('a sheet when %s: memory\'s no is only trusted once we know there is nothing to read', async (_when, rows, take, searches) => {
        db.replies.push({ match: 'FROM football_grid_sheets', reply: rows as () => unknown[] });
        model.takeCheck.mockImplementation(take as never);
        model.recall.mockResolvedValue(no);
        model.search.mockResolvedValue({ ...yes, source: page });
        await expect(runFootballGridLiveCheck(asked)).resolves.toBe(searches === 1);
        expect(model.search).toHaveBeenCalledTimes(searches);
      });

      it('a disputed sheet goes to the web whatever memory says', async () => {
        hold(own);
        db.replies.push({ match: 'SELECT k.key FROM (VALUES', reply: () => [{ key: 'club:lumen-fc' }] });
        model.readEvidence.mockResolvedValue(['no', 'yes']);
        model.recall.mockResolvedValue(no);
        model.search.mockResolvedValue({ ...yes, source: page });
        await expect(runFootballGridLiveCheck(asked)).resolves.toBe(true);
        expect(model.search).toHaveBeenCalledOnce();
      });
    });

    it('other games: a disputed refusal goes to the web, not to the model\'s memory', async () => {
      hold(own);
      db.replies.push({ match: 'SELECT k.key FROM (VALUES', reply: () => [{ key: 'club:lumen-fc' }] });
      model.readEvidence.mockResolvedValue(['no', 'yes']);
      model.recall.mockResolvedValue(no);
      model.search.mockResolvedValue({ ...yes, source: page });
      await expect(runFootballGridLiveCheck(input('unranked'))).resolves.toBe(true);
      expect(model.search).toHaveBeenCalledOnce();
    });

    it.each(['no', 'unsure'])('a long stay in a country leaves the page\'s %s on its nationality to the web, not to memory', async (said) => {
      const spain = state();
      spain.board.rows[0] = criterion('country:es', 'Spain', 'country');
      const evidence = { seasons: [1, 2, 3, 4, 5].map((year) => `Lumen FC | 200${year}–0${year + 1} | La Liga | League 9`) };
      model.recall.mockResolvedValue(no);
      model.readEvidence.mockResolvedValue([said, 'yes']);
      model.search.mockResolvedValue({ ...yes, source: page });
      for (const policy of ['ranked', 'unranked'] as const) {
        hold({ ...own, evidence });
        await expect(runFootballGridLiveCheck({ ...input(policy), state: spain })).resolves.toBe(true);
        db.replies.pop();
      }
      expect(model.search).toHaveBeenCalledTimes(2);
      hold({ ...own, evidence: { seasons: evidence.seasons.slice(1) } });
      await expect(runFootballGridLiveCheck({ ...input('unranked'), state: spain })).resolves.toBe(false);
      expect(model.search).toHaveBeenCalledTimes(2);
    });

    it('other games: memory runs beside the sheet, so an open sheet takes no time from it or from the search', async () => {
      hold(own);
      const start = Date.now();
      model.readEvidence.mockImplementation(() => new Promise((done) => setTimeout(() => done(null), 300)));
      model.recall.mockImplementation(() => new Promise((done) => setTimeout(() => done(unsure), 300)));
      model.search.mockResolvedValue({ ...yes, source: page });
      await expect(runFootballGridLiveCheck(input('unranked'))).resolves.toBe(true);
      expect(Date.now() - start).toBeLessThan(550);
      expect(model.recall.mock.calls[0]![2]).toBeLessThanOrEqual(config.FOOTBALL_GRID_LIVE_CHECK_WAIT_MS - 5_750);
      expect(model.search.mock.calls[0]![2]).toBeGreaterThanOrEqual(5_750);
    });

    it('other games: with the search allowance used up, memory still decides after an open sheet', async () => {
      hold(own);
      model.readEvidence.mockResolvedValue(['yes', 'unsure']);
      model.recall.mockResolvedValue(yes);
      model.takeCheck.mockImplementation(async (_pool: string, step: string) => step === 'recall');
      await expect(runFootballGridLiveCheck(input('unranked'))).resolves.toBe(true);
      expect(model.search).not.toHaveBeenCalled();
    });

    it('takes no allowance when the time left is too short to read, and the database ends a slow lookup itself', async () => {
      const wait = config.FOOTBALL_GRID_LIVE_CHECK_WAIT_MS;
      config.FOOTBALL_GRID_LIVE_CHECK_WAIT_MS = 7_350;
      db.replies.push({ match: 'FROM football_grid_sheets', reply: () => new Promise((done) => setTimeout(() => done([own]), 180)) as never });
      model.search.mockResolvedValue({ ...yes, source: page });
      try { await expect(runFootballGridLiveCheck(input('ranked'))).resolves.toBe(true); } finally { config.FOOTBALL_GRID_LIVE_CHECK_WAIT_MS = wait; }
      expect(model.takeCheck.mock.calls).toEqual([['football_grid_ranked', 'search', 0.25]]);
      expect(db.queries.find(q => q.query.includes("set_config('statement_timeout'"))!.values).toEqual(['250']);
    });

    it('leaves the web search its time, and spends its own allowance', async () => {
      hold(own);
      model.readEvidence.mockResolvedValue(null);
      model.search.mockResolvedValue({ ...yes, source: page });
      await runFootballGridLiveCheck(input('ranked'));
      const wait = config.FOOTBALL_GRID_LIVE_CHECK_WAIT_MS;
      expect(model.readEvidence.mock.calls[0]![2]).toBeLessThanOrEqual(wait - 5_500);
      config.FOOTBALL_GRID_LIVE_CHECK_WAIT_MS = 6_000;
      try { await runFootballGridLiveCheck(input('ranked')); } finally { config.FOOTBALL_GRID_LIVE_CHECK_WAIT_MS = wait; }
      expect(model.readEvidence).toHaveBeenCalledOnce();
      expect(db.queries.filter(q => q.query.includes('FROM football_grid_sheets'))).toHaveLength(1);
      expect(model.search).toHaveBeenCalledTimes(2);
      model.takeCheck.mockImplementation(async (pool: string) => { if (pool === 'football_grid_sheets') throw new Error('busy'); return true; });
      await expect(runFootballGridLiveCheck(input('ranked'))).resolves.toBe(true);
    });

    it('counts the allowance lookup before giving the sheet its time, and does not refuse when our own records do not answer', async () => {
      hold(own);
      model.takeCheck.mockImplementation(async (pool: string) => { if (pool === 'football_grid_sheets') await new Promise((done) => setTimeout(done, 300)); return true; });
      model.readEvidence.mockResolvedValue(['no', 'yes']);
      model.search.mockResolvedValue({ ...yes, source: page });
      db.replies.push({ match: 'SELECT k.key FROM (VALUES', reply: () => { throw new Error('busy'); } });
      await expect(runFootballGridLiveCheck(input('ranked'))).resolves.toBe(true);
      expect(model.readEvidence.mock.calls[0]![2]).toBeLessThanOrEqual(config.FOOTBALL_GRID_LIVE_CHECK_WAIT_MS - 5_500 - 290);
      expect(model.search).toHaveBeenCalledOnce();
    });

    it('an open sheet goes to the web at once, however long our own records take', async () => {
      hold(own);
      db.replies.push({ match: 'SELECT k.key FROM (VALUES', reply: () => new Promise(() => {}) as never });
      let asked = 0;
      model.readEvidence.mockImplementation(async () => { asked = Date.now(); return null; });
      model.search.mockImplementation(async () => { asked = Date.now() - asked; return { ...yes, source: page }; });
      await expect(runFootballGridLiveCheck(input('ranked'))).resolves.toBe(true);
      expect(asked).toBeLessThan(150);
    });

    it('sends the teammate\'s clubs but never his honours, and no text the player typed', async () => {
      const teammate = state();
      teammate.board.rows[0] = criterion('teammate:p9', 'Club teammate of Jory Vesper', 'teammate');
      hold(own, { key: 'player:p9', url: 'https://en.wikipedia.org/wiki/Jory_Vesper', name: 'Jory Vesper', dob: null,
        sheet: { page: 'Jory Vesper (footballer)', managed: [], clubs: ['2002-2005 Lumen FC [79 league games]'], honours: ['Quill Shield'] } });
      model.readEvidence.mockResolvedValue(['yes', 'yes']);
      model.search.mockResolvedValue({ ...yes, source: page });
      await runFootballGridLiveCheck({ ...input('ranked'), state: teammate, typed: 'typed words' });
      const sent = String(model.readEvidence.mock.calls[0]![1]);
      expect(sent).toContain('2002-2005 Lumen FC');
      expect(sent).toContain('same club in the same season');
      expect(sent).not.toMatch(/Quill Shield|typed words/);
    });
  });

  it('returns a retryable error for both fresh and replayed timeouts', async () => {
    db.replies[3].reply = () => [{ outcome: 'timeout' }];
    model.search.mockResolvedValue(null);
    await expect(runFootballGridLiveCheck(input('ranked'))).rejects.toThrow('try again');
    db.replies.push({ match: 'SELECT outcome FROM football_grid_live_checks', reply: () => [{ outcome: 'timeout' }] });
    await expect(storedLiveCheck('cmd1', 'f1')).rejects.toThrow('try again');
    expect(model.search).toHaveBeenCalledOnce();
  });

  it('ranked: a searched yes with a page about the same footballer accepts him', async () => {
    model.recall.mockResolvedValue(yes);
    model.search.mockResolvedValue({ ...yes, source: page });
    await expect(runFootballGridLiveCheck(input('ranked'))).resolves.toBe(true);
    expect(decided).toBe('accepted');
  });

  it('ranked: a page about a different footballer settles nothing', async () => {
    model.recall.mockResolvedValue({ ...yes, name: 'Vesper Quill' });
    model.search.mockResolvedValue({ ...yes, name: 'Vesper Quill', source: page });
    await expect(runFootballGridLiveCheck(input('ranked'))).rejects.toThrow('try again');
    expect(decided).toBe('unsure');
  });

  it('ranked: a recalled yes alone never accepts', async () => {
    model.recall.mockResolvedValue(yes);
    model.search.mockResolvedValue(null);
    await expect(runFootballGridLiveCheck(input('ranked'))).rejects.toThrow('try again');
    expect(decided).toBe('unsure');
  });

  it('names the move\'s turn and version when a check starts', async () => {
    model.recall.mockResolvedValue(no);
    await runFootballGridLiveCheck(input('unranked'));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ matchId: 'm1', cellIndex: 1, turnNumber: 3, stateVersion: 7 });
  });

  it('the final write is fenced by the command lease and the cutoff in database time', async () => {
    model.recall.mockResolvedValue(yes);
    await runFootballGridLiveCheck(input('unranked'));
    const update = db.queries.find((query) => query.query.includes('UPDATE football_grid_live_checks lc'))!;
    expect(update.query).toContain('WHEN now() <= lc.cutoff_at THEN');
    expect(update.query).toContain('i.processing_fence = ?');
    expect(update.values).toContain('f1');
  });

  it('reuses a recent decision for the same footballer and clues without asking the model', async () => {
    db.replies[0] = { match: 'SELECT outcome, verdict, searched, source_url', reply: () => [{ outcome: 'accepted', verdict: 'yes', searched: true, source_url: page }] };
    await expect(runFootballGridLiveCheck(input('ranked'))).resolves.toBe(true);
    expect(model.recall).not.toHaveBeenCalled();
    expect(events).toHaveLength(0);
  });

  it('reuses only decisions the model took, never a reused one or one HQ refused', async () => {
    model.recall.mockResolvedValue(no);
    await runFootballGridLiveCheck(input('unranked'));
    const lookup = db.queries.find((query) => query.query.includes('SELECT outcome, verdict, searched, source_url'))!;
    expect(lookup.query).toContain("model IS DISTINCT FROM 'cache'");
    expect(lookup.query).toContain("review <> 'refused'");
  });

  it('skips the model when the time left is too short', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    // The allowance lookup itself eats the whole wait.
    model.takeCheck.mockImplementation(async () => { vi.setSystemTime(Date.now() + 60_000); return true; });
    try {
      await expect(runFootballGridLiveCheck(input('ranked'))).rejects.toThrow('try again');
    } finally {
      vi.useRealTimers();
    }
    expect(model.recall).not.toHaveBeenCalled();
    expect(model.search).not.toHaveBeenCalled();
  });

  it.each([[299, true], [300, false]])('on a server, after %i checks today a move is still checked = %s; past the guard it is an ordinary miss, never a message', async (today, checked) => {
    const env = config.NODE_ENV;
    config.NODE_ENV = 'staging';
    db.replies[1] = { match: 'AS today', reply: () => [{ today }] };
    model.search.mockResolvedValue({ ...yes, source: page });
    try {
      await expect(runFootballGridLiveCheck(input('ranked'))).resolves.toBe(checked);
      expect(model.search).toHaveBeenCalledTimes(checked ? 1 : 0);
    } finally { config.NODE_ENV = env; }
  });

  it('keeps missing provider allowance retryable, including replay', async () => {
    model.takeCheck.mockResolvedValue(false);
    await expect(runFootballGridLiveCheck(input('ranked'))).rejects.toThrow('try again');
    expect(decided).toBe('unavailable');
    db.replies.push({ match: 'SELECT outcome FROM football_grid_live_checks', reply: () => [{ outcome: 'unavailable' }] });
    await expect(storedLiveCheck('cmd1', 'f2')).rejects.toThrow('try again');
    expect(model.search).not.toHaveBeenCalled();
  });

  it('a reading of a brother or namesake settles nothing, even with a page', async () => {
    model.recall.mockResolvedValue({ ...yes, name: 'Jude Lumen' });
    model.search.mockResolvedValue({ ...yes, name: 'Jude Lumen', source: page });
    await expect(runFootballGridLiveCheck(input('ranked'))).rejects.toThrow('try again');
    expect(decided).toBe('unsure');
  });

  it('a retried command returns the stored decision and asks nothing again', async () => {
    db.replies[2] = { match: 'INSERT INTO football_grid_live_checks', reply: () => [] };
    db.replies.push({ match: 'SELECT outcome FROM football_grid_live_checks', reply: () => [{ outcome: 'accepted' }] });
    await expect(runFootballGridLiveCheck(input('ranked'))).resolves.toBe(true);
    expect(model.recall).not.toHaveBeenCalled();
  });

  it('a check another worker left pending is closed as run out by the lease holder only, without waiting', async () => {
    db.replies.length = 0;
    db.replies.push(
      { match: 'SELECT outcome FROM football_grid_live_checks', reply: () => [{ outcome: 'pending' }] },
      { match: "SET outcome = 'timeout'", reply: () => [{ outcome: 'timeout' }] },
    );
    await expect(storedLiveCheck('cmd1', 'f2')).rejects.toThrow('try again');
    const close = db.queries.find((query) => query.query.includes("SET outcome = 'timeout'"))!;
    expect(close.query).toContain('i.processing_fence = ?');
    expect(close.values).toContain('f2');
  });

  it('no stored decision is null, so a switched-off check still replays an earlier one', async () => {
    db.replies.length = 0;
    await expect(storedLiveCheck('cmd1', 'f1')).resolves.toBeNull();
  });

  it('a lookup that does not answer in time counts as no allowance left', async () => {
    db.replies[1] = { match: 'AS today', reply: () => new Promise(() => undefined) as never };
    vi.useFakeTimers();
    try {
      const run = runFootballGridLiveCheck(input('unranked'));
      await vi.advanceTimersByTimeAsync(11_000);
      await expect(run).resolves.toBe(false);
    } finally {
      vi.useRealTimers();
    }
    expect(model.recall).not.toHaveBeenCalled();
  });
});
