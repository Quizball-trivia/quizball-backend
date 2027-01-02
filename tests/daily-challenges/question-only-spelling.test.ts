import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fuzzyMatchesAnswer, matchesName } from '../../src/modules/daily-challenges/verified/answer-matching.js';
import { rulesFor } from '../../src/modules/daily-challenges/verified/attempt.rules.js';
import { installFootballerNames, footballerNamesOf } from '../../src/modules/footballers/footballers.names.js';
import { spellingsOf } from '../../src/modules/footballers/footballers.spellings.js';
import { buildUniverse, type UniversePlayer } from '../../src/modules/footballers/footballers.universe.js';
import { installTeamNames } from '../../src/modules/name-reader/name-teams.js';
import { buildDirectory, teamNamesOf } from '../../src/modules/tenable/tenable.identify.js';

// Invented people, clubs and texts only: the repository is public.
const man = (pid: string, fame: number): UniversePlayer => ({ pid, name: 'Olo Varnik', game: 'Varnik', fame, aliases: [] });
// Two men of one name: the name alone does not say whose answer it is.
const universe = buildUniverse('rel', [man('mine', 45), man('namesake', 40), { pid: 'dov', name: 'Pim Dovarel', game: 'Dovarel', fame: 70, aliases: [] }]);
const names = footballerNamesOf(universe, null, { spellings: spellingsOf('v1', [{ pid: 'mine', spellings: [], in_place: ['zorro'] }]) });
const CLUBS = teamNamesOf(buildDirectory('club', 'g', [{ eid: 'c', name: 'Oddmere Rovers', known: 'Oddmere', fame: 5, aliases: [], qualifier: null }]))[0]!;
const ACCEPTED = ['Varnik', 'Olo Varnik'];

describe('a spelling that is his only in a question he answers', () => {
  beforeEach(() => {
    installTeamNames('club', CLUBS);
    installFootballerNames(names);
  });
  afterEach(() => {
    installFootballerNames(null);
    installTeamNames('club', null);
  });

  it('counts when the answer says which footballer it is, and only then', () => {
    expect(fuzzyMatchesAnswer('zorro', ACCEPTED, { footballerId: 'mine' })).toBe(true);
    expect(matchesName('zorro', ACCEPTED, undefined, 'mine')).toBe(true);
    expect(fuzzyMatchesAnswer('zorro', ACCEPTED)).toBe(false);
    expect(matchesName('zorro', ACCEPTED)).toBe(false);
    expect(fuzzyMatchesAnswer('zorro', ACCEPTED, { footballerId: 'namesake' })).toBe(false);
    expect(fuzzyMatchesAnswer('zorro', ['Pim Dovarel'], { footballerId: 'dov' })).toBe(false);
  });

  it('does not count when the answer was changed to another man and the id stayed', () => {
    expect(fuzzyMatchesAnswer('zorro', ['Dovarel', 'Pim Dovarel'], { footballerId: 'mine' })).toBe(false);
    expect(fuzzyMatchesAnswer('zorro', ['Varnik', 'Teo Varnik'], { footballerId: 'mine' })).toBe(false);
  });

  it('is not asked for a text the question has already said', () => {
    expect(fuzzyMatchesAnswer('zorro', ACCEPTED, { footballerId: 'mine', said: true })).toBe(false);
  });

  const slot = (footballerId?: string) => ({ id: 's1', name: 'Olo Varnik', acceptedAnswers: ACCEPTED, imageUrl: null, ...(footballerId ? { footballerId } : {}) });
  const guess = (footballerId?: string) => {
    const rules = rulesFor('missingXi')!;
    const item = { id: 'i', slots: [slot(footballerId), { ...slot(), id: 's2' }] };
    return rules.act(item, rules.initialState(item), { type: 'name', slotId: 's1', text: 'zorro' }, {} as never);
  };

  it('is asked by Missing XI, and a stored attempt without the id is judged as before', () => {
    expect(guess('mine').feedback).toMatchObject({ ok: true });
    expect(guess().feedback).toMatchObject({ ok: false });
  });

  it('never shows the id to the player', () => {
    const rules = rulesFor('missingXi')!;
    const item = { id: 'i', slots: [slot('mine')] };
    for (const state of [rules.initialState(item), { ...rules.initialState(item), resolved: true }]) {
      expect(JSON.stringify(rules.view(item, state, {} as never))).not.toContain('mine');
    }
  });
});
