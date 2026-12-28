import { describe, expect, it } from 'vitest';
import '../setup.js';

const { CONTENT_FACTS, DAY_READERS, calendarCells, dayView, directoryOf, showCells } = await import('../../src/modules/harness/harness.content-map.js');
const { GAMES } = await import('../../src/modules/harness/harness.games.js');
const { DAILY_GAMES } = await import('../../src/modules/harness/harness.runway.js');
const { contentDayParamSchema, contentMapQuerySchema } = await import('../../src/modules/harness/harness.schemas.js');

describe('content map', () => {
  const days = ['2026-12-03', '2026-12-04', '2026-12-05', '2026-12-06', '2026-12-07', '2026-12-08'];
  const states = (cells: Array<{ state: string }>) => cells.map((c) => c.state);

  it('marks today live, stored days ready and the rest empty', () => {
    const stored = new Set(['2026-12-03', '2026-12-04', '2026-12-06']);
    expect(states(calendarCells(days, stored, '2026-12-03', null, false))).toEqual(['live', 'ready', 'none', 'ready', 'none', 'none']);
    // Nothing stored for today: the game has no new board, and the page says so.
    expect(states(calendarCells(days, new Set(), '2026-12-03', null, false))[0]).toBe('none');
  });

  it('shows the first missing day as being made when agents have rounds on their way, and only that one', () => {
    expect(states(calendarCells(days, new Set(['2026-12-03', '2026-12-04']), '2026-12-03', null, true))).toEqual(['live', 'ready', 'making', 'none', 'none', 'none']);
  });

  it('has nothing after a calendar that ends in code', () => {
    expect(states(calendarCells(days, new Set(days), '2026-12-03', '2026-12-05', true))).toEqual(['live', 'ready', 'ready', 'off', 'off', 'off']);
  });

  it('gives the weekly show a day on Mondays only, by where its pack stands', () => {
    // 7 December 2026 is a Monday.
    const none = new Set<string>();
    const at = (status?: string, loaded: ReadonlySet<string> = none) => states(showCells(days, new Map(status ? [['2026-12-07', status]] : []), loaded, '2026-12-03'));
    expect(at()).toEqual(['off', 'off', 'off', 'off', 'none', 'off']);
    expect(at('checking')[4]).toBe('making');
    expect(at('flagged')[4]).toBe('making');
    expect(at('ready')[4]).toBe('waiting');
    expect(at('approved')[4]).toBe('ready');
    expect(states(showCells(days, new Map([['2026-12-07', 'approved']]), none, '2026-12-07'))[4]).toBe('live');
    // A pack loaded for the show by hand is playable with no pack of HQ's own; a change to a loaded pack still waits for a person.
    const loaded = new Set(['2026-12-07']);
    expect(at(undefined, loaded)[4]).toBe('ready');
    expect(at('checking', loaded)[4]).toBe('ready');
    expect(at('ready', loaded)[4]).toBe('waiting');
    // The show runs on Georgian time: once Monday is over there, that show is gone, even while the daily games are still on Monday.
    expect(states(showCells(days, new Map([['2026-12-07', 'approved']]), none, '2026-12-08'))[4]).toBe('off');
  });

  it('describes every game that is not retired, and reads a day of every calendar game', () => {
    // By name, not by state: a game's state follows switches that differ from one environment to the next.
    const gone = new Set(['ultimo', 'road-to-goal', 'trivia-mines']);
    for (const g of GAMES) if (!gone.has(g.key)) expect(CONTENT_FACTS[g.key], g.key).toBeDefined();
    for (const g of DAILY_GAMES) if (g.key !== 'ultimo') expect(DAY_READERS[g.key], g.key).toBeDefined();
    // A reader names one column of the day's own table: nothing from a request is ever put into the query.
    for (const r of Object.values(DAY_READERS)) expect(r.column).toMatch(/^[a-z_]+$/);
    expect(Object.values(CONTENT_FACTS).every((f) => ['hq', 'hand'].includes(f.madeIn) && f.content && f.how)).toBe(true);
  });

  it('shows a stored day as it is stored, block by block, and a missing one as not stored', () => {
    const at = new Date('2026-12-01T10:00:00Z');
    expect(dayView({ key: 'pistas', name: 'Who Am I?' }, '2026-12-05', undefined)).toEqual({ game: 'pistas', name: 'Who Am I?', day: '2026-12-05', stored: false, number: null, sections: [], languages: [], storedAt: null, version: null });
    // Invented content.
    const clues = dayView({ key: 'pistas', name: 'Who Am I?' }, '2026-12-05', {
      number: 40, stored_at: at,
      payload: [{ difficulty: 'easy', answer: { display: { en: 'A Player', ka: 'x' } }, clues: [{ text: { en: 'First clue.', ka: 'x' } }, { text: { en: 'Second clue.' } }] }],
    });
    expect(clues).toMatchObject({ stored: true, number: 40, languages: ['en', 'ka'], storedAt: '2026-12-01T10:00:00.000Z', sections: [{ title: 'A Player (easy)', lines: ['First clue.', 'Second clue.'] }] });

    // A list names its answers through the entity names it is given; an unknown one shows its id.
    const list = dayView({ key: 'tenable', name: 'Football Tenable' }, '2026-12-05', {
      number: 3, stored_at: at,
      payload: { title: { en: 'An invented list', es: 'x' }, note: { en: 'One entry each.' }, slots: [{ eid: 'e1', figure: { value: 9 } }, { eid: 'e2' }] },
    }, new Map([['e1', 'First Answer']]));
    expect(list.sections).toEqual([{ title: 'An invented list', lines: ['1. First Answer (9)', '2. e2'] }, { title: 'The rule of the list', lines: ['One entry each.'] }]);

    // Minesweeper: which cards fit and which are mines, from the answers kept beside the board.
    const mines = dayView({ key: 'buscaminas', name: 'Minesweeper' }, '2026-12-05', {
      number: 1, stored_at: at,
      payload: { rounds: [{ id: 'r1', difficulty: 'hard', prompt: { en: 'Born before 1990' }, cards: [{ id: 'a', name: 'Fits' }, { id: 'b', name: 'Mine' }] }] },
      extra: { answers: { r1: ['a'] } },
    });
    expect(mines.sections).toEqual([{ title: 'Born before 1990 (hard)', lines: ['Fit: Fits', 'Mines: Mine'] }]);

    // Odd One Out marks the false fact; Connections names the footballers of each group.
    const odd = dayView({ key: 'dato-falso', name: 'Odd One Out' }, '2026-12-05', { number: 1, stored_at: at, payload: { cards: [{ fake: 1, player: { name: { en: 'A Player' } }, options: [{ label: { en: 'True' } }, { label: { en: 'Made up' } }], explain: { en: 'Why.' } }] } });
    expect(odd.sections).toEqual([{ title: 'A Player', lines: ['True', 'Made up (the false one)', 'Why.'] }]);
    const groups = dayView({ key: 'conexiones', name: 'Connections' }, '2026-12-05', { number: 1, stored_at: at, payload: { board: { tiles: [{ id: 't1', name: { en: 'One' } }], groups: [{ link: { en: 'A link' }, members: ['t1', 't9'] }] } } });
    expect(groups.sections).toEqual([{ title: 'A link', lines: ['One', 't9'] }]);

    // Names are read from the directory the day names: its own release, and footballers unless it says another kind.
    expect(directoryOf({ kind: 'club', release: 'r1' })).toEqual({ kind: 'club', release: 'r1' });
    expect(directoryOf({ release: 'r2', pairs: [] })).toEqual({ kind: 'player', release: 'r2' });

    // A payload that is not what the reader expects shows nothing and does not throw.
    for (const key of Object.keys(DAY_READERS)) expect(() => dayView({ key, name: key }, '2026-12-05', { number: 1, stored_at: at, payload: { unexpected: true } })).not.toThrow();
  });

  it('shows the board of a Tic Tac Toe day by its headings, and gives a day without them no title a reader could take for a board', () => {
    const row = (extra: unknown) => ({ number: 1, payload: { boardId: 'b1' }, extra, stored_at: new Date('2026-12-01T00:00:00Z') });
    const day = (extra: unknown) => dayView({ key: 'grid-daily', name: 'Daily Tic Tac Toe' }, '2026-12-05', row(extra)).sections;
    expect(day({ rows: ['Moon FC', 'Moonland', 'Crater Cup winner'], columns: ['Dust City', 'Forward', 'Ollo Brindle'], cells: [1, 2, 3, 4, 5, 6, 7, 8, 9] })).toMatchObject([{
      title: 'Moon FC, Moonland, Crater Cup winner × Dust City, Forward, Ollo Brindle', lines: ['Moon FC: Dust City 1, Forward 2, Ollo Brindle 3', 'Moonland: Dust City 4, Forward 5, Ollo Brindle 6', 'Crater Cup winner: Dust City 7, Forward 8, Ollo Brindle 9'],
    }]);
    expect(day(null)).toMatchObject([{ title: '' }]);
  });

  it('accepts a real date and a span of 7 to 60 days', () => {
    expect(contentDayParamSchema.safeParse({ game: 'tenable', day: '2026-12-05' }).success).toBe(true);
    expect(contentDayParamSchema.safeParse({ game: 'tenable', day: '2026-02-30' }).success).toBe(false);
    expect(contentDayParamSchema.safeParse({ game: 'x; drop', day: '2026-12-05' }).success).toBe(false);
    expect(contentMapQuerySchema.safeParse({ days: '30' }).data).toEqual({ days: 30 });
    expect(contentMapQuerySchema.safeParse({ days: '90' }).success).toBe(false);
    expect(contentMapQuerySchema.safeParse({}).success).toBe(true);
  });
});
