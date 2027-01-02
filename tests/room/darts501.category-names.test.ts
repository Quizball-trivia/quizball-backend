import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { config } from '../../src/core/config.js';
import { footballerNamesOf, installFootballerNames } from '../../src/modules/footballers/footballers.names.js';
import { spellingsOf } from '../../src/modules/footballers/footballers.spellings.js';
import { darts501Coverage } from '../../src/modules/darts501/darts501.coverage.js';
import { tenableDirectories } from '../../src/modules/tenable/tenable.directories.js';
import { buildUniverse } from '../../src/modules/footballers/footballers.universe.js';
import { installTeamNames } from '../../src/modules/name-reader/name-teams.js';
import { applyCommand, INTRO_MS, startMatch, tick, type Darts501Content } from '../../src/modules/room/games/darts501/darts501.engine.js';
import { darts501RoomEngine } from '../../src/modules/room/games/darts501/darts501.room.js';
import { darts501DailyContent } from '../../src/modules/darts501-daily/darts501-daily.service.js';
import { TRIAL_GAMES } from '../../src/modules/harness/harness.answer-trial.games.js';
import { boardPrepared, buildDirectory, prepareBoardFully, teamNamesOf } from '../../src/modules/tenable/tenable.identify.js';
import { boardFor, category, coverage, directory, PLAYERS } from '../darts501/fixture.js';

// Invented footballers and clubs only: the repository is public.
const clubs = () => installTeamNames('club', teamNamesOf(buildDirectory('club', 'g', [{ eid: 'c', name: 'Oddmere Rovers', known: 'Oddmere', fame: 5, aliases: [], qualifier: null }]))[0]!);
const before = config.NAME_NEAREST_LISTED;
beforeEach(() => {
  config.NAME_NEAREST_LISTED = 'on';
  clubs();
  installFootballerNames(footballerNamesOf(buildUniverse('rel', PLAYERS.map(([name], i) => ({ pid: `p${i}`, name, game: name.split(' ')[1]!, fame: Math.max(1, 90 - i), aliases: [] })))));
});
afterEach(() => { vi.restoreAllMocks(); config.NAME_NEAREST_LISTED = before; installTeamNames('club', null); installFootballerNames(null); });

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
  it('and the Answer Tester says of it what the room says', async () => {
    vi.spyOn(tenableDirectories, 'get').mockResolvedValue(directory);
    vi.spyOn(darts501Coverage, 'get').mockResolvedValue(coverage);
    const ask = async (id: string) => {
      vi.spyOn(darts501DailyContent, 'get').mockResolvedValue(new Map([['2030-01-05', { day: '2030-01-05', category: category(id, 'easy') }]]) as never);
      return (await TRIAL_GAMES.find((game) => game.id === 'darts')!.open('2030-01-05:0'))!.judge('Bnadle');
    };
    expect(await ask('tried')).toMatchObject({ verdict: 'accepted', means: PLAYERS[0]![0] });
    config.NAME_NEAREST_LISTED = 'off';
    expect((await ask('tried-off')).verdict).toBe('refused');
  });
  describe('dealing', () => {
    // A category that may be dealt has 40 numbers a dart can score.
    const withEnough = (c: ReturnType<typeof category>) => ({ ...c, entries: [...c.entries, ...Array.from({ length: 40 }, (_, i) => ({ eid: `x${i}`, value: 1 }))] });
    const items = ['easy', 'medium', 'hard'].map((tier) => ({ item_id: `item-${tier}`, difficulty: tier, payload: withEnough(category(`dealt-${tier}`, tier as 'easy')) }));
    const deal = () => {
      vi.spyOn(tenableDirectories, 'get').mockResolvedValue(directory);
      vi.spyOn(tenableDirectories, 'ready').mockReturnValue(directory);
      vi.spyOn(darts501Coverage, 'get').mockResolvedValue(coverage);
      vi.spyOn(darts501Coverage, 'ready').mockReturnValue(coverage);
      return darts501RoomEngine.deal((async () => items) as never, null, 2, {} as never);
    };
    const hydrated = async (content: unknown) => (await darts501RoomEngine.hydrate!(darts501RoomEngine.parseContent(JSON.parse(JSON.stringify(content)))!, null as never, {} as never)).boards!;
    it('reads ahead the very boards the match is played on', async () => {
      const dealt = await deal();
      await new Promise((resolve) => setTimeout(resolve, 50));
      // Ready the moment the match has its boards: hydrating starts no second reading of its own.
      expect((await hydrated(dealt!.content)).map((board) => boardPrepared(board.directory, board.entries))).toEqual([true, true, true]);
    });
    it('builds nothing when switched off', async () => {
      config.NAME_NEAREST_LISTED = 'off';
      const other = items.map((item) => ({ ...item, payload: { ...item.payload, id: `off-${item.difficulty}` } }));
      vi.spyOn(tenableDirectories, 'get').mockResolvedValue(directory);
      vi.spyOn(tenableDirectories, 'ready').mockReturnValue(directory);
      vi.spyOn(darts501Coverage, 'get').mockResolvedValue(coverage);
      vi.spyOn(darts501Coverage, 'ready').mockReturnValue(coverage);
      const boards = await hydrated((await darts501RoomEngine.deal((async () => other) as never, null, 2, {} as never))!.content);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(boards.some((board) => boardPrepared(board.directory, board.entries))).toBe(false);
    });
  });
  it('a board nobody of is spelt in the script of the text is read through once, not for every text', async () => {
    const universe = buildUniverse('rel', PLAYERS.map(([name], i) => ({ pid: `p${i}`, name, game: name.split(' ')[1]!, fame: Math.max(1, 90 - i), aliases: [] })));
    const names = footballerNamesOf(universe, null, { spellings: spellingsOf('t', [{ pid: 'p0', spellings: ['ბანდელი'] }] as never) });
    const asked = vi.spyOn(names, 'spellingsOf' as never);
    installFootballerNames(names);
    const content = fresh();
    await read(content);
    asked.mockClear();
    expect(say(content, 'Bnadle')).toMatchObject({ v: 'score', e: 'p0' });
    say(content, 'Drarni');
    expect(asked).not.toHaveBeenCalled();
  });
});
