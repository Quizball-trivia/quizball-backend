import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({ rows: [] as Array<{ locale: string; kind: string; eid: string; name: string }>, fail: false, reads: 0 }));
vi.mock('../../src/db/index.js', () => {
  const mocked = {
  sql: vi.fn(async () => {
    db.reads += 1;
    if (db.fail) throw new Error('down');
    return db.rows;
  }),
  };
  return { ...mocked, withStatementTimeout: (run: (tx: unknown) => Promise<unknown>) => run(mocked.sql) };
});
const dirs = vi.hoisted(() => ({ current: null as unknown }));
vi.mock('../../src/modules/tenable/tenable.directories.js', () => ({
  tenableDirectories: { loaded: () => true, get: async () => dirs.current },
}));
vi.mock('../../src/modules/tenable-daily/tenable-daily.service.js', () => ({ tenableDailyContent: { get: async () => new Map() }, tenableRoomPairs: async () => [] }));

import { buildDirectory, TENABLE_MATCHER_VERSION, type TenableEntity } from '../../src/modules/tenable/tenable.identify.js';
import type { TenableList } from '../../src/modules/tenable/tenable.content.js';
import { refreshDisplayNames, setDisplayNames, shownName } from '../../src/modules/tenable/tenable.names.js';
import { suggest } from '../../src/modules/tenable/tenable.suggest.js';
import * as rules from '../../src/modules/tenable-daily/tenable-daily.rules.js';

// Invented clubs only: the repository is public.
const CLUBS = ['Vardo Munich', 'Pellin Rovers', 'Ostra United', 'Kelmar Athletic', 'Brisk Town', 'Corvel City', 'Danto Wanderers', 'Ferro Albion', 'Gessa Rangers', 'Hollin Vale', 'Ilmar County'];
const rows: TenableEntity[] = CLUBS.map((name, i) => ({ eid: `c${i}`, name, known: name, fame: 80 - i, aliases: i === 0 ? ['Vardo München'] : [], qualifier: null }));
const dir = buildDirectory('club', 'rel', rows);
const list: TenableList = {
  id: 'l', kind: 'club', release: 'rel', matcher: TENABLE_MATCHER_VERSION, tier: 'easy', topicKey: 't',
  title: { en: 'x', es: 'x', ka: 'x', tr: 'x' }, note: null, asOf: null,
  slots: rows.slice(0, 10).map((r, i) => ({ eid: r.eid, figure: { value: 10 - i, unit: 'titles' } })),
} as TenableList;
const GERMAN = [
  { locale: 'de', kind: 'club', eid: 'c0', name: 'Vardo München' },
  // Read as another club by this release: never shown.
  { locale: 'de', kind: 'club', eid: 'c1', name: 'Ostra United' },
];

beforeEach(() => { db.rows = GERMAN; db.fail = false; db.reads = 0; setDisplayNames(GERMAN); });

describe('shownName', () => {
  it('shows a German name only when the release reads it as the same entity', () => {
    expect(shownName(dir, 'c0', 'de')).toBe('Vardo München');
    expect(shownName(dir, 'c1', 'de')).toBe('Pellin Rovers');
    expect(shownName(dir, 'c2', 'de')).toBe('Ostra United');
  });

  it('views never read the database: a cold cache shows English until the timer has read the names; a failed read keeps them', async () => {
    setDisplayNames(null);
    db.reads = 0;
    expect(shownName(dir, 'c0', 'de')).toBe('Vardo Munich');
    expect(db.reads).toBe(0);
    await refreshDisplayNames();
    expect(shownName(dir, 'c0', 'de')).toBe('Vardo München');
    db.fail = true;
    await refreshDisplayNames();
    expect(shownName(dir, 'c0', 'de')).toBe('Vardo München');
  });
});

describe('an English row', () => {
  it('corrects the release\'s own name for every language without a name of its own, only when it means that entity', async () => {
    const nations = buildDirectory('nation', 'rel', [
      { eid: 'n1', name: 'Norlandish', known: 'Norlandish', fame: 60, aliases: ['Norland', 'Norlanda'], qualifier: null },
      { eid: 'n2', name: 'Sudland', known: 'Sudland', fame: 60, aliases: [], qualifier: null },
    ]);
    setDisplayNames([
      { locale: 'en', kind: 'nation', eid: 'n1', name: 'Norland' }, { locale: 'pt', kind: 'nation', eid: 'n1', name: 'Norlanda' },
      { locale: 'en', kind: 'nation', eid: 'n2', name: 'Westland' },
    ]);
    for (const locale of [undefined, 'en', 'ka', 'tr', 'de']) expect(shownName(nations, 'n1', locale)).toBe('Norland');
    expect(shownName(nations, 'n1', 'pt')).toBe('Norlanda');
    expect(shownName(nations, 'n2', 'en')).toBe('Sudland');
    dirs.current = nations;
    expect((await suggest('nation', 'rel', 'Norl'))[0].label).toBe('Norland');
  });
});

describe('namesakes beyond the suggestions', () => {
  it('a name another entity is called is refused even when many better-known names hide it', () => {
    const crowd = Array.from({ length: 12 }, (_, i) => ({ eid: `u${i}`, name: `Union Athletic ${String.fromCharCode(65 + i)}`, known: `Union Athletic ${String.fromCharCode(65 + i)}`, fame: 90, aliases: [], qualifier: null }));
    const d = buildDirectory('club', 'rel', [...crowd, { eid: 'lone', name: 'Union', known: 'Union', fame: 1, aliases: [], qualifier: null }, { eid: 'big', name: 'Northland', known: 'Northland', fame: 95, aliases: ['Union'], qualifier: null }]);
    setDisplayNames([{ locale: 'de', kind: 'club', eid: 'big', name: 'Union' }]);
    expect(shownName(d, 'big', 'de')).toBe('Northland');
  });
});

describe('cold start', () => {
  it('a labelled suggestion is a 503 while the names cannot be read at all (never an hour-cached English answer)', async () => {
    dirs.current = dir;
    setDisplayNames(null);
    db.fail = true;
    await expect(suggest('club', 'rel', 'Vardo', 'de')).rejects.toMatchObject({ statusCode: 503 });
    expect((await suggest('club', 'rel', 'Vardo')).length).toBeGreaterThan(0);
  });
});

describe('daily runs', () => {
  const now = Date.now();
  const extra = { ranked: true, disclose: false };

  it('found slots, misses and the last answer are shown in the run\'s language; judging is the same', () => {
    const de = rules.say(rules.newState({ locale: 'de' }), list, dir, 'Vardo Munich', null);
    const en = rules.say(rules.newState(), list, dir, 'Vardo Munich', null);
    expect(de.f).toEqual(en.f);
    const shown = rules.publicState(de, '2026-10-24', { list, directory: dir }, now, extra);
    expect(shown.slots[0].name).toBe('Vardo München');
    expect(shown.slots[1].name).toBeNull();
    expect(shown.last?.name).toBe('Vardo München');
    expect(rules.publicState(en, '2026-10-24', { list, directory: dir }, now, extra).slots[0].name).toBe('Vardo Munich');
    const missed = rules.say(rules.newState({ locale: 'de' }), { ...list, slots: list.slots.map((s, i) => (i === 0 ? { ...s, eid: 'c10' } : s)) }, dir, 'Vardo München', null);
    expect(rules.publicState(missed, '2026-10-24', { list, directory: dir }, now, extra).misses).toEqual(['Vardo München']);
  });
});

describe('suggestions', () => {
  it('are labelled in German for a German page; the same entities are found', async () => {
    dirs.current = dir;
    const en = await suggest('club', 'rel', 'Vardo');
    const de = await suggest('club', 'rel', 'Vardo', 'de');
    expect(de.map((s) => s.eid)).toEqual(en.map((s) => s.eid));
    expect(en[0].label).toBe('Vardo Munich');
    expect(de[0].label).toBe('Vardo München');
  });
});
