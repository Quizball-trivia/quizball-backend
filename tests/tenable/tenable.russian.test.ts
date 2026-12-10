import { describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({ rows: [] as Array<{ list_id: string; src: string; title: string; note: string | null }>, reads: 0 }));
vi.mock('../../src/db/index.js', () => ({ sql: vi.fn(async () => { db.reads += 1; return db.rows; }) }));

import type { TenableList } from '../../src/modules/tenable/tenable.content.js';
import { buildDirectory, judge, withRussian, type TenableEntity } from '../../src/modules/tenable/tenable.identify.js';
import { forgetRussianText, refreshRussianText, withRussianText } from '../../src/modules/tenable/tenable.text.js';

// Invented clubs only: the repository is public.
const E = (eid: string, name: string, known: string, fame: number, aliases: string[] = [], qualifier: string | null = null): TenableEntity =>
  ({ eid, name, known, fame, aliases, qualifier });
const LATIN = [
  E('c-north', 'Northgate Rovers', 'Northgate', 90, ['Rovers']),
  E('c-vale', 'Vale Athletic', 'Vale', 70),
  E('c-lyon', 'Old Lyonsford', 'Lyonsford', 60),
  E('c-dun', 'Dunmore Town', 'Dunmore', 40, [], 'Scotland'),
  E('c-dun2', 'Dunmore United', 'Dunmore', 35, [], 'Ireland'),
];
const RUSSIAN = [
  E('c-north', 'Нортгейт Роверс', 'Нортгейт', 90, ['Роверс']),
  E('c-vale', 'Вейл Атлетик', 'Вейл', 70),
  E('c-lyon', 'Олд Лайонсфорд', 'Лайонсфорд', 60, ['Лайонсфорд Ёлки']),
  E('c-dun', 'Данмор Таун', 'Данмор', 40, [], 'Шотландия'),
  E('c-dun2', 'Данмор Юнайтед', 'Данмор', 35, [], 'Ирландия'),
];
const latin = buildDirectory('club', 'rel', LATIN);
const both = withRussian(latin, buildDirectory('club', 'rel', RUSSIAN, 'cyrillic'));

describe('Tenable in Cyrillic', () => {
  it('a Cyrillic answer is read with the Russian names; every other text exactly as before', () => {
    expect(both.identify('Нортгейт Роверс')).toEqual({ kind: 'entity', eid: 'c-north' });
    expect(both.identify('роверс')).toEqual({ kind: 'entity', eid: 'c-north' });
    expect(both.identify('Данмор')).toEqual({ kind: 'ambiguous' });
    for (const text of ['Northgate Rovers', 'Vale', 'Dunmore', 'nobody', 'Lyonsford']) expect(both.identify(text)).toEqual(latin.identify(text));
    expect(latin.identify('Нортгейт')).toEqual({ kind: 'unknown' });
  });

  it('ё is е and й is и, small typos are forgiven, particles mean no one', () => {
    expect(both.identify('лаионсфорд елки')).toEqual({ kind: 'entity', eid: 'c-lyon' });
    expect(both.identify('Вейл Атлетк')).toEqual({ kind: 'entity', eid: 'c-vale' });
    expect(both.identify('фк')).toEqual({ kind: 'unknown' });
  });

  it('judging looks at the list only after the identity: a Cyrillic off-list club is a wrong answer', () => {
    const slots = ['c-north', 'c-vale'];
    expect(judge(both, slots, new Set(), 'Вейл')).toEqual({ kind: 'right', slot: 1, eid: 'c-vale' });
    expect(judge(both, slots, new Set(), 'Олд Лайонсфорд')).toEqual({ kind: 'wrong', eid: 'c-lyon' });
    expect(judge(both, slots, new Set(), 'Данмор', 'c-dun2')).toEqual({ kind: 'wrong', eid: 'c-dun2' });
  });
});

describe('Russian titles and notes', () => {
  const list = { id: 'l-1', title: { en: 'Top scorers', es: 'x', ka: 'x', tr: 'x' }, note: { en: 'All competitions', es: 'x', ka: 'x', tr: 'x' } } as Pick<TenableList, 'id' | 'title' | 'note'>;

  it('a failed read is retried after the refresh interval, never on every view', async () => {
    forgetRussianText();
    const { sql } = await import('../../src/db/index.js');
    const read = vi.mocked(sql as unknown as () => Promise<unknown>);
    read.mockRejectedValueOnce(new Error('relation does not exist'));
    await refreshRussianText();
    const before = db.reads;
    for (let i = 0; i < 5; i += 1) withRussianText(list);
    await new Promise((r) => setTimeout(r, 0));
    expect(db.reads).toBe(before);
  });
});

describe('loading a release\'s Russian names', () => {
  const fakeDb = (pinned: boolean, rows: Array<{ eid: string; name: string; known: string }>) =>
    (async (strings: TemplateStringsArray) => (strings.join('?').includes('tenable_ru_releases')
      ? (pinned ? [{ players_version: null, names_version: 'v' }] : [])
      : rows.map((r) => ({ ...r, aliases: [], qualifier: null })))) as never;

  it('a release without a pin, or a set that misses one entity, has no Russian names at all', async () => {
    const { russianPinOf, russianRows } = await import('../../src/modules/tenable/tenable.russian.js');
    const all = RUSSIAN.map(({ eid, name, known }) => ({ eid, name, known }));
    const pin = { players_version: null, names_version: 'v' };
    expect(await russianPinOf(fakeDb(false, all), 'club', 'rel')).toBeNull();
    expect(await russianPinOf(fakeDb(true, all), 'club', 'rel')).toEqual(pin);
    expect(await russianRows(fakeDb(true, all.slice(1)), 'club', 'rel', LATIN, pin)).toBeNull();
    const rows = await russianRows(fakeDb(true, all), 'club', 'rel', LATIN, pin);
    expect(rows?.map((r) => [r.eid, r.fame, r.qualifier])).toEqual(LATIN.map((e) => [e.eid, e.fame, e.qualifier]));
  });
});
