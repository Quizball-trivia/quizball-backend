import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { config } from '../../src/core/config.js';
import type { FootballGridCriterionView, FootballGridResolvedAnswer } from '../../src/modules/football-grid/football-grid.types.js';

interface Man { id: string; born: number | null; support: number; ruled?: boolean }
const world = vi.hoisted(() => ({ men: [] as Man[], failLookup: false }));
const model = vi.hoisted(() => ({ read: vi.fn(), takeCheck: vi.fn() }));

vi.mock('../../src/db/index.js', () => ({
  sql: (strings: TemplateStringsArray, ...values: unknown[]) => {
    if (world.failLookup) return Promise.reject(new Error('down'));
    const ids = JSON.parse(String(values.find((value) => typeof value === 'string' && value.startsWith('['))));
    return Promise.resolve(world.men.filter((man) => ids.includes(man.id))
      .sort((a, b) => b.support - a.support)
      .map((man) => ({ ...man, sourceId: man.id, dob: man.born ? `${man.born}-05-05` : null })));
  },
}));
vi.mock('../../src/modules/open-answers/open-answers.check.js', () => ({ readFootballers: model.read }));
vi.mock('../../src/modules/open-answers/open-answers.budget.js', () => ({ takeCheck: model.takeCheck }));
vi.mock('../../src/modules/football-grid/football-grid-coverage.js', () => ({
  ruledOutClue: async (_sql: unknown, _version: string, id: string) => (world.men.find((man) => man.id === id)?.ruled ? 'club:lumen-fc' : null),
}));

import { findNamedFootballer, forgetNameReadings, NAME_READINGS_PER_DAY, nameUnsettled } from '../../src/modules/football-grid/football-grid-name-check.js';

type Reason = FootballGridResolvedAnswer['diagnostics']['reason'];
const answer = (reason: Reason, ids: string[] = [], over: Partial<FootballGridResolvedAnswer> = {}): FootballGridResolvedAnswer => ({
  outcome: 'wrong', playerId: null, aliasId: null, normalizedInput: 'kwill',
  diagnostics: { version: 1, reason, method: 'exact', candidatePlayerIds: ids, candidateCount: ids.length, candidatesTruncated: false, cellCandidateCount: 0 },
  ...over,
});
const clue = (key: string): FootballGridCriterionView => ({ id: key, key, family: 'club', labelEn: key, labelKa: key, assetKey: null, difficulty: 'normal' });
/** Names as the square reads them. */
const square: Record<string, FootballGridResolvedAnswer> = {
  'Ivo Quill': answer('accepted', ['listed'], { outcome: 'correct', playerId: 'listed', aliasId: 'a1' }),
  'Tam Quill': answer('player_already_used', ['spent'], { outcome: 'already_used', playerId: 'spent' }),
  'Oskar Vesper': answer('recognized_not_in_cell', ['alone']),
  'Lumen': answer('recognized_not_in_cell', ['old', 'young']),
};
const onRead = vi.fn();
const find = (resolution: FootballGridResolvedAnswer, used: string[] = []) => findNamedFootballer({
  resolution, typed: 'Kwill', actorUserId: 'u1', judgeVersionId: 'v1', row: clue('club:lumen-fc'), column: clue('club:vesper'),
  isUsed: (id) => used.includes(id), judge: async (name) => square[name] ?? answer('no_matching_alias'), onRead,
});

const before = { ruled: config.FOOTBALL_GRID_RULED_OUT, contradictions: config.FOOTBALL_GRID_CONTRADICTIONS };
beforeEach(() => {
  forgetNameReadings();
  onRead.mockReset();
  model.read.mockReset().mockResolvedValue([]);
  model.takeCheck.mockReset().mockResolvedValue(true);
  world.failLookup = false;
  world.men = [
    { id: 'listed', born: 1980, support: 2 }, { id: 'spent', born: 1981, support: 2 }, { id: 'alone', born: 1990, support: 0 },
    { id: 'old', born: 1960, support: 0 }, { id: 'young', born: 2001, support: 1 },
  ];
  config.FOOTBALL_GRID_RULED_OUT = 'on';
  config.FOOTBALL_GRID_CONTRADICTIONS = 'verified';
});
afterEach(() => { config.FOOTBALL_GRID_RULED_OUT = before.ruled; config.FOOTBALL_GRID_CONTRADICTIONS = before.contradictions; });

describe('Tic Tac Toe: which refused texts have an unsettled name', () => {
  it('takes unknown, near-miss and shared names only', () => {
    expect(nameUnsettled(answer('no_matching_alias'))).toBe(true);
    expect(nameUnsettled(answer('nearest_typo_not_in_cell', ['p1']))).toBe(true);
    expect(nameUnsettled(answer('recognized_not_in_cell', ['p1', 'p2']))).toBe(true);
    expect(nameUnsettled(answer('recognized_not_in_cell', ['p1']))).toBe(false);
    expect(nameUnsettled(answer('accepted', ['p1'], { outcome: 'correct' }))).toBe(false);
    expect(nameUnsettled(answer('multiple_typo_candidates', ['p1', 'p2'], { outcome: 'ambiguous' }))).toBe(false);
  });
  it('leaves scraps alone', () => {
    expect(nameUnsettled(answer('no_matching_alias', [], { normalizedInput: 'pu' }))).toBe(false);
  });
});

describe('Tic Tac Toe: a shared name', () => {
  it('sends the one our list half knows to the live check, without reading the name', async () => {
    expect(await find(answer('recognized_not_in_cell', ['old', 'young']))).toEqual({ kind: 'unlisted', playerId: 'young', born: 2001 });
    expect(model.read).not.toHaveBeenCalled();
    expect(onRead).not.toHaveBeenCalled();
  });
  it.each(['ruled out', 'used'])('passes over a namesake who is %s', async (why) => {
    if (why === 'ruled out') world.men.find((man) => man.id === 'young')!.ruled = true;
    expect(await find(answer('recognized_not_in_cell', ['old', 'young']), why === 'used' ? ['young'] : [])).toBeNull();
    expect(model.read).toHaveBeenCalledOnce();
  });
  it('reads the name when no clue speaks for any of them: a bigger name may be misspelt', async () => {
    model.read.mockResolvedValue([{ name: 'Ivo Quill', born: 1980 }]);
    expect(await find(answer('recognized_not_in_cell', ['old', 'alone']))).toMatchObject({ kind: 'listed', resolution: { playerId: 'listed' } });
  });
});

describe('Tic Tac Toe: an unrecognised name', () => {
  const unknown = answer('no_matching_alias');
  it('credits a footballer on the square\'s list, keeping the text as typed', async () => {
    model.read.mockResolvedValue([{ name: 'Nobody Known', born: null }, { name: 'Ivo Quill', born: 1981 }]);
    expect(await find(unknown)).toMatchObject({ kind: 'listed', resolution: { outcome: 'correct', playerId: 'listed', aliasId: null, normalizedInput: 'kwill' } });
    expect(onRead).toHaveBeenCalledOnce();
  });
  it('credits whoever of that very name is on the list, as for a name typed correctly', async () => {
    model.read.mockResolvedValue([{ name: 'Ivo Quill', born: 1955 }]);
    expect(await find(unknown)).toMatchObject({ kind: 'listed', resolution: { playerId: 'listed' } });
  });
  it('says already used only when nobody else it names is right', async () => {
    model.read.mockResolvedValue([{ name: 'Tam Quill', born: 1981 }]);
    expect(await find(unknown)).toMatchObject({ kind: 'listed', resolution: { outcome: 'already_used' } });
    forgetNameReadings();
    model.read.mockResolvedValue([{ name: 'Tam Quill', born: 1981 }, { name: 'Ivo Quill', born: 1980 }]);
    expect(await find(unknown)).toMatchObject({ kind: 'listed', resolution: { outcome: 'correct' } });
  });
  it('sends an unlisted footballer to the live check, telling namesakes apart by birth year', async () => {
    model.read.mockResolvedValue([{ name: 'Oskar Vesper', born: null }]);
    expect(await find(unknown)).toEqual({ kind: 'unlisted', playerId: 'alone', born: null });
    forgetNameReadings();
    model.read.mockResolvedValue([{ name: 'Lumen', born: 1961 }]);
    expect(await find(unknown)).toEqual({ kind: 'unlisted', playerId: 'old', born: 1960 });
    forgetNameReadings();
    model.read.mockResolvedValue([{ name: 'Lumen', born: null }]);
    expect(await find(unknown)).toBeNull();
  });
  it('is refused as before when nothing can be read or looked up', async () => {
    model.read.mockResolvedValueOnce(null);
    expect(await find(unknown)).toBeNull();
    model.takeCheck.mockResolvedValueOnce(false);
    expect(await find(unknown)).toBeNull();
    world.failLookup = true;
    model.read.mockResolvedValue([{ name: 'Oskar Vesper', born: null }]);
    expect(await find(unknown)).toBeNull();
  });
  it('reads the same text once', async () => {
    await find(unknown);
    await find(unknown);
    expect(model.read).toHaveBeenCalledOnce();
    expect(onRead).toHaveBeenCalledOnce();
  });

  it('credits a near spelling of the name read only to a footballer shown to be the same man', async () => {
    const near = { ...square['Ivo Quill'], diagnostics: { ...square['Ivo Quill'].diagnostics, method: 'safe_typo' as const } };
    square['Ivo Quills'] = near;
    model.read.mockResolvedValue([{ name: 'Ivo Quills', born: null }]);
    expect(await find(answer('no_matching_alias'))).toBeNull();
    forgetNameReadings();
    model.read.mockResolvedValue([{ name: 'Ivo Quills', born: 1955 }]);
    expect(await find(answer('no_matching_alias'))).toBeNull();
    forgetNameReadings();
    model.read.mockResolvedValue([{ name: 'Ivo Quills', born: 1980 }]);
    expect(await find(answer('no_matching_alias'))).toMatchObject({ kind: 'listed', resolution: { playerId: 'listed' } });
  });

  it('looks at every namesake, not only the first ones the diagnostics keep', async () => {
    expect(await find(answer('recognized_not_in_cell', ['old', 'alone'], { namesakeIds: ['old', 'alone', 'young'] })))
      .toEqual({ kind: 'unlisted', playerId: 'young', born: 2001 });
  });

  it('stops reading for a player who keeps sending texts nobody can read, and tells no one it is checking', async () => {
    for (let i = 0; i < NAME_READINGS_PER_DAY + 5; i += 1) await find(answer('no_matching_alias', [], { normalizedInput: `zz${i}` }));
    expect(model.read).toHaveBeenCalledTimes(NAME_READINGS_PER_DAY);
    expect(onRead).toHaveBeenCalledTimes(NAME_READINGS_PER_DAY);
  });

  it('rules nobody out while contradictions are switched off', async () => {
    world.men.find((man) => man.id === 'young')!.ruled = true;
    const shared = answer('recognized_not_in_cell', ['old', 'young']);
    expect(await find(shared)).toBeNull();
    config.FOOTBALL_GRID_CONTRADICTIONS = 'off';
    expect(await find(shared)).toMatchObject({ kind: 'unlisted', playerId: 'young' });
  });
});
