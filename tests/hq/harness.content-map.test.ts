import { describe, expect, it } from 'vitest';
import '../setup.js';

const { CONTENT_FACTS, DAY_READERS, calendarCells, dayView, showCells } = await import('../../src/modules/harness/harness.content-map.js');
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
  });

  it('describes every game that is not retired, and reads a day of every calendar game', () => {
    for (const g of GAMES) if (g.state() !== 'retired') expect(CONTENT_FACTS[g.key], g.key).toBeDefined();
    for (const g of DAILY_GAMES) if (g.key !== 'ultimo') expect(DAY_READERS[g.key], g.key).toBeDefined();
    // A reader is fixed SQL over the day's own columns: nothing from a request is ever put into it.
    for (const r of Object.values(DAY_READERS)) for (const part of [r.title, r.items, r.text]) expect(part).not.toMatch(/\$\d|;/);
    expect(Object.values(CONTENT_FACTS).every((f) => ['hq', 'hand'].includes(f.madeIn) && f.content && f.how)).toBe(true);
  });

  it('shows a stored day as lines of text, and a missing one as not stored', () => {
    const game = { key: 'pistas', name: 'Football Clues' };
    expect(dayView(game, '2026-12-05', undefined)).toEqual({ game: 'pistas', name: 'Football Clues', day: '2026-12-05', stored: false, number: null, title: null, items: [], languages: [], storedAt: null });
    const view = dayView(game, '2026-12-05', { number: 40, title: 'Footballers to guess', items: ['A', null, '', 7, 'B'], languages: ['ka', 'en'], stored_at: new Date('2026-12-01T10:00:00Z') });
    expect(view).toMatchObject({ stored: true, number: 40, items: ['A', 'B'], languages: ['en', 'ka'], storedAt: '2026-12-01T10:00:00.000Z' });
    expect(dayView(game, '2026-12-05', { number: 1, title: null, items: null, languages: null, stored_at: new Date() }).items).toEqual([]);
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
