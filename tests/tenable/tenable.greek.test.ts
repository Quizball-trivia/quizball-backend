import { describe, expect, it } from 'vitest';
import { buildDirectory, judge, withGreek, withRussian, type TenableEntity } from '../../src/modules/tenable/tenable.identify.js';
import { entriesOf, readDart, type Board } from '../../src/modules/darts501/darts501.rules.js';

// Invented clubs and footballers only: the repository is public.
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
  E('c-lyon', 'Олд Лайонсфорд', 'Лайонсфорд', 60),
  E('c-dun', 'Данмор Таун', 'Данмор', 40, [], 'Шотландия'),
  E('c-dun2', 'Данмор Юнайтед', 'Данмор', 35, [], 'Ирландия'),
];
const GREEK = [
  E('c-north', 'Νόρθγκεϊτ Ρόβερς', 'Νόρθγκεϊτ', 90, ['Ρόβερς']),
  E('c-vale', 'Βέιλ Αθλέτικ', 'Βέιλ', 70),
  E('c-lyon', 'Όλντ Λάιονσφορντ', 'Λάιονσφορντ', 60),
  E('c-dun', 'Ντάνμορ Τάουν', 'Ντάνμορ', 40, [], 'Σκωτία'),
  E('c-dun2', 'Ντάνμορ Γιουνάιτεντ', 'Ντάνμορ', 35, [], 'Ιρλανδία'),
];
const latin = buildDirectory('club', 'rel', LATIN);
const russian = withRussian(latin, buildDirectory('club', 'rel', RUSSIAN, 'cyrillic'));
const all = withGreek(russian, buildDirectory('club', 'rel', GREEK, 'greek'));

describe('Tenable in Greek', () => {
  it('a Greek answer is read with the Greek names, a Cyrillic one with the Russian names, every other text as before', () => {
    expect(all.identify('Νόρθγκεϊτ Ρόβερς')).toEqual({ kind: 'entity', eid: 'c-north' });
    // Accents and final sigma are optional, small typos forgiven.
    expect(all.identify('νορθγκειτ ροβερσ')).toEqual({ kind: 'entity', eid: 'c-north' });
    expect(all.identify('ΡΟΒΕΡΣ')).toEqual({ kind: 'entity', eid: 'c-north' });
    expect(all.identify('Βέιλ Αθλέτκ')).toEqual({ kind: 'entity', eid: 'c-vale' });
    expect(all.identify('Ντάνμορ')).toEqual({ kind: 'ambiguous' });
    for (const text of ['Нортгейт Роверс', 'Вейл', 'Данмор', 'Роверс']) expect(all.identify(text)).toEqual(russian.identify(text));
    for (const text of ['Northgate Rovers', 'Vale', 'Dunmore', 'nobody', 'Lyonsford']) expect(all.identify(text)).toEqual(latin.identify(text));
    expect(russian.identify('Βέιλ')).toEqual({ kind: 'unknown' });
    expect(all.russian).toBe(russian.russian);
  });
});

describe('a shared Greek name keeps the board-first rule (namesakes go through the Greek wrapper)', () => {
  const ROWS = [E('star', 'Alvo Bressan', 'Alvo', 95), E('other', 'Alvo Carrel', 'Alvo', 20), E('third', 'Alvo Denner', 'Alvo', 15), E('solo', 'Pim Quaid', 'Quaid', 40)];
  const EL: Record<string, [string, string]> = { star: ['Άλβο Μπρεσάν', 'Άλβο'], other: ['Άλβο Καρέλ', 'Άλβο'], third: ['Άλβο Ντένερ', 'Άλβο'], solo: ['Πιμ Κουέιντ', 'Κουέιντ'] };
  const dir = withGreek(buildDirectory('player', 'rel', ROWS), buildDirectory('player', 'rel', ROWS.map((r) => ({ ...r, name: EL[r.eid][0], known: EL[r.eid][1] })), 'greek'));

  it('the one holder of the typed Greek name on the board is right, like the Latin name', () => {
    expect(dir.identify('Άλβο')).toEqual({ kind: 'entity', eid: 'star' });
    expect([...dir.namesakes('Άλβο')].sort()).toEqual(['other', 'star', 'third']);
    expect(judge(dir, ['other', 'solo'], new Set(), 'Άλβο')).toEqual({ kind: 'right', slot: 0, eid: 'other' });
    expect(judge(dir, ['other', 'solo'], new Set(), 'Alvo')).toEqual({ kind: 'right', slot: 0, eid: 'other' });
    expect(judge(dir, ['star', 'other'], new Set(), 'αλβο')).toEqual({ kind: 'right', slot: 0, eid: 'star' });
    expect(judge(dir, ['solo'], new Set(), 'Άλβο')).toEqual({ kind: 'wrong', eid: 'star' });
  });
});

describe('Football Darts 501 in Greek', () => {
  const P = (eid: string, name: string, fame: number) => E(eid, name, name.split(' ')[1], fame);
  const ROWS = [P('rik', 'Rik Zeller', 30), P('tam', 'Tam Zeller', 20), P('pol', 'Pol Zeller', 10), P('kai', 'Kai Morrow', 40)];
  const EL: Record<string, string> = { rik: 'Ρικ Ζέλερ', tam: 'Ταμ Ζέλερ', pol: 'Πολ Ζέλερ', kai: 'Κάι Μόροου' };
  const directory = withGreek(buildDirectory('player', 'rel', ROWS), buildDirectory('player', 'rel', ROWS.map((r) => ({ ...r, name: EL[r.eid], known: EL[r.eid].split(' ')[1] })), 'greek'));
  const board = (entries: Array<[string, number]>, coverage = ['rik', 'tam', 'kai']): Board =>
    ({ directory, coverage: new Set(coverage), entries: entriesOf({ entries: entries.map(([eid, value]) => ({ eid, value })) }) });

  it('a Greek name throws its footballer', () => {
    expect(readDart(board([['kai', 60]]), new Set(), 501, 'Κάι Μόροου', null)).toMatchObject({ free: false, verdict: 'score', eid: 'kai', value: 60 });
    expect(readDart(board([['kai', 60]]), new Set(['kai']), 501, 'μοροου', null)).toEqual({ free: true, verdict: 'repeat', eid: 'kai' });
  });

  it('a shared Greek surname follows the Latin rule: read against the category when its best-known holder is covered', () => {
    expect(readDart(board([['tam', 40]]), new Set(), 501, 'Zeller', null)).toMatchObject({ free: false, eid: 'tam', value: 40 });
    expect(readDart(board([['tam', 40]]), new Set(), 501, 'Ζέλερ', null)).toMatchObject({ free: false, eid: 'tam', value: 40 });
    // Its best-known holder uncovered: the one holder in the category still scores; none in it stays free.
    expect(readDart(board([['tam', 40]], ['tam', 'pol', 'kai']), new Set(), 501, 'Ζέλερ', null)).toMatchObject({ free: false, verdict: 'score', eid: 'tam' });
    expect(readDart(board([['kai', 40]], ['tam', 'pol', 'kai']), new Set(), 501, 'Ζέλερ', null)).toEqual({ free: true, verdict: 'ambiguous', eid: null });
  });
});

describe('loading a release\'s Greek names', () => {
  const fakeDb = (pinned: boolean, rows: Array<{ eid: string; name: string; known: string }>) =>
    (async (strings: TemplateStringsArray) => (strings.join('?').includes('tenable_el_releases')
      ? (pinned ? [{ players_version: null, names_version: 'v' }] : [])
      : rows.map((r) => ({ ...r, aliases: [], qualifier: null })))) as never;

  it('a release without a pin, or a set that misses one entity, has no Greek names at all', async () => {
    const { greekPinOf, greekRows } = await import('../../src/modules/tenable/tenable.greek.js');
    const named = GREEK.map(({ eid, name, known }) => ({ eid, name, known }));
    const pin = { players_version: null, names_version: 'v' };
    expect(await greekPinOf(fakeDb(false, named), 'club', 'rel')).toBeNull();
    expect(await greekPinOf(fakeDb(true, named), 'club', 'rel')).toEqual(pin);
    expect(await greekRows(fakeDb(true, named.slice(1)), 'club', 'rel', LATIN, pin)).toBeNull();
    const rows = await greekRows(fakeDb(true, named), 'club', 'rel', LATIN, pin);
    expect(rows?.map((r) => [r.eid, r.fame, r.qualifier])).toEqual(LATIN.map((e) => [e.eid, e.fame, e.qualifier]));
  });
});
