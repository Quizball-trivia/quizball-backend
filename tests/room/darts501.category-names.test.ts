import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { config } from '../../src/core/config.js';
import { footballerNamesOf, installFootballerNames } from '../../src/modules/footballers/footballers.names.js';
import { buildUniverse } from '../../src/modules/footballers/footballers.universe.js';
import { installTeamNames } from '../../src/modules/name-reader/name-teams.js';
import { applyCommand, INTRO_MS, startMatch, tick, type Darts501Content } from '../../src/modules/room/games/darts501/darts501.engine.js';
import { darts501RoomEngine } from '../../src/modules/room/games/darts501/darts501.room.js';
import { buildDirectory, prepareBoardFully, teamNamesOf } from '../../src/modules/tenable/tenable.identify.js';
import { boardFor, category, PLAYERS } from '../darts501/fixture.js';

// Invented footballers and clubs only: the repository is public.
const clubs = () => installTeamNames('club', teamNamesOf(buildDirectory('club', 'g', [{ eid: 'c', name: 'Oddmere Rovers', known: 'Oddmere', fame: 5, aliases: [], qualifier: null }]))[0]!);
const before = config.NAME_NEAREST_LISTED;
beforeEach(() => {
  config.NAME_NEAREST_LISTED = 'on';
  clubs();
  installFootballerNames(footballerNamesOf(buildUniverse('rel', PLAYERS.map(([name], i) => ({ pid: `p${i}`, name, game: name.split(' ')[1]!, fame: Math.max(1, 90 - i), aliases: [] })))));
});
afterEach(() => { config.NAME_NEAREST_LISTED = before; installTeamNames('club', null); installFootballerNames(null); });

describe('a Darts room reads a badly misspelt name against its category, as the daily does', () => {
  const legs = [category('a', 'easy'), category('b', 'medium'), category('c', 'hard')];
  const fresh = (): Darts501Content => ({ pack: { legs, seed: 0 }, boards: legs.map((leg) => { const board = boardFor(leg); return { ...board, entries: new Map(board.entries) }; }) });
  const say = (content: Darts501Content, text: string) => {
    const s = tick(startMatch(2, content, 0), INTRO_MS);
    return applyCommand(s, content, s.turn, { type: 'throw', epoch: s.epoch, attempt: s.attempts, text }, INTRO_MS).state.last;
  };
  const read = (content: Darts501Content) => Promise.all(content.boards!.map((board) => prepareBoardFully(board.directory, board.entries, () => [...board.entries.keys()])));

  it('once its names are read, and not before', async () => {
    const content = fresh();
    expect(say(content, 'Bnadle')?.v).toBe('unknown');
    await read(content);
    expect(say(content, 'Bnadle')).toMatchObject({ v: 'score', e: 'p0' });
  });
  it('never at the cost of a dart, and not when switched off', async () => {
    const content = fresh();
    await read(content);
    // Over 180 his number would use the dart up.
    const over = { ...content, boards: content.boards!.map((board) => ({ ...board, entries: new Map([...board.entries, ['p0', 181]]) })) } as Darts501Content;
    await read(over);
    expect(say(content, 'Bnadle')).toMatchObject({ v: 'score', e: 'p0' });
    expect(say(over, 'Bnadle')?.v).toBe('unknown');
    config.NAME_NEAREST_LISTED = 'off';
    expect(say(content, 'Bnadle')?.v).toBe('unknown');
  });
  it('is not read while the clubs are not loaded, and is read after they are', async () => {
    const content = fresh();
    installTeamNames('club', null);
    await read(content);
    expect(say(content, 'Bnadle')?.v).toBe('unknown');
    clubs();
    expect(say(content, 'Bnadle')?.v).toBe('unknown');
    await read(content);
    expect(say(content, 'Bnadle')).toMatchObject({ v: 'score', e: 'p0' });
  });
  it('a text that counted is no refusal to report', async () => {
    const content = fresh();
    const over = { ...tick(startMatch(2, content, 0), INTRO_MS), phase: 'over' as const, leg: 2, revealed: 3 };
    expect(darts501RoomEngine.refusal!(over, content, 0, 'Bnadle')).not.toBeNull();
    await read(content);
    expect(darts501RoomEngine.refusal!(over, content, 0, 'Bnadle')).toBeNull();
  });
});
