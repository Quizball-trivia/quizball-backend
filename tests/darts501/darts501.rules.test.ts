import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { categoryProblems, categoryRecordProblems, d501CategorySchema, MIN_SCORING, finishWithin, recordValueFor } from '../../src/modules/darts501/darts501.content.js';
import { checkoutWindow, D501, outs, rankScore, readDart, scoreDart } from '../../src/modules/darts501/darts501.rules.js';
import { footballerNamesOf, installFootballerNames } from '../../src/modules/footballers/footballers.names.js';
import { buildUniverse } from '../../src/modules/footballers/footballers.universe.js';
import { installTeamNames } from '../../src/modules/name-reader/name-teams.js';
import { buildDirectory, teamNamesOf } from '../../src/modules/tenable/tenable.identify.js';
import { boardFor, category, coverage, directory, UNCOVERED } from './fixture.js';

describe('scoreDart', () => {
  it('takes the number off, checks out from 0 down to the floor, and busts below it', () => {
    expect(scoreDart(501, 180)).toEqual({ verdict: 'score', after: 321 });
    expect(scoreDart(60, 60)).toEqual({ verdict: 'checkout', after: 0 });
    expect(scoreDart(60, 70)).toEqual({ verdict: 'checkout', after: D501.floor });
    expect(scoreDart(60, 71)).toEqual({ verdict: 'bust', after: 60 });
  });

  it('over 180 and a miss score nothing; bogeys only under pro rules', () => {
    expect(scoreDart(501, 181)).toEqual({ verdict: 'over180', after: 501 });
    expect(scoreDart(501, null)).toEqual({ verdict: 'miss', after: 501 });
    expect(scoreDart(501, 163)).toEqual({ verdict: 'score', after: 338 });
    expect(scoreDart(501, 163, true)).toEqual({ verdict: 'bogey', after: 501 });
  });
});

describe('checkoutWindow', () => {
  it('is [remaining, remaining + 10] capped at 180, and closed above 180 or at 0', () => {
    expect(checkoutWindow(60)).toEqual({ low: 60, high: 70 });
    expect(checkoutWindow(175)).toEqual({ low: 175, high: 180 });
    expect(checkoutWindow(180)).toEqual({ low: 180, high: 180 });
    expect(checkoutWindow(181)).toBeNull();
    expect(checkoutWindow(0)).toBeNull();
  });
});

describe('readDart: who first, then the category', () => {
  const board = boardFor(category());
  it('a covered footballer outside the category is a miss that uses the dart', () => {
    expect(readDart(board, new Set(), 501, 'Udo Varn', null)).toMatchObject({ free: false, verdict: 'miss', eid: 'p10', value: null, after: 501 });
  });
  it('an uncovered footballer, an unknown name, an ambiguous name and a repeat are free', () => {
    expect(readDart(board, new Set(), 501, 'Wim Xell', null)).toEqual({ free: true, verdict: 'uncovered', eid: UNCOVERED });
    expect(readDart(board, new Set(), 501, 'Nobody Atall', null)).toEqual({ free: true, verdict: 'unknown', eid: null });
    expect(readDart(board, new Set(), 501, 'Zorrr', null)).toMatchObject({ free: true });
    expect(readDart(board, new Set(['p0']), 501, 'Bandel', null)).toEqual({ free: true, verdict: 'repeat', eid: 'p0' });
  });
  it('reads a slip the directory does not forgive, unless it may be the start of another name', () => {
    const rows = [
      { eid: 'big', name: 'Rolo Mettvarnik', known: 'Mettvarnik', fame: 90, aliases: [], qualifier: null },
      { eid: 'other', name: 'Ivo Oskel', known: 'Oskel', fame: 60, aliases: [], qualifier: null },
    ];
    const read = (people: typeof rows, text: string) => {
      installFootballerNames(footballerNamesOf(buildUniverse('rel', people.map((p) => ({ pid: p.eid, name: p.name, game: p.known, fame: p.fame, aliases: [] })))));
      try {
        return readDart({ directory: buildDirectory('player', 'rel', people), coverage: new Set(people.map((p) => p.eid)), entries: new Map([['big', 40]]) }, new Set(), 501, text, null);
      } finally { installFootballerNames(null); }
    };
    expect(read(rows, 'Metvranik')).toMatchObject({ verdict: 'score', eid: 'big' });
    expect(read(rows, 'Xetvranok')).toMatchObject({ free: true, verdict: 'unknown' });
    expect(read([...rows, { eid: 'start', name: 'Metvranikosta', known: 'Metvranikosta', fame: 80, aliases: [], qualifier: null }], 'Metvranik')).toMatchObject({ free: true });
  });
  describe('what nobody is called, against the category', () => {
    const clubs = (...aliases: string[]) => installTeamNames('club', teamNamesOf(buildDirectory('club', 'g', [{ eid: 'c', name: 'Oddmere Rovers', known: 'Oddmere', fame: 5, aliases, qualifier: null }]))[0]!);
    beforeEach(() => clubs());
    afterEach(() => installTeamNames('club', null));
    const P = (eid: string, name: string, fame: number) => ({ eid, name, known: name.split(' ').at(-1)!, fame, aliases: [], qualifier: null });
    const read = (people: Array<ReturnType<typeof P>>, text: string, inIt: string, used: string[] = [], { worth = 40, left = 501, pro = false, room = false } = {}) => {
      installFootballerNames(footballerNamesOf(buildUniverse('rel', people.map((p) => ({ pid: p.eid, name: p.name, game: p.known, fame: p.fame, aliases: [] })))));
      try {
        return readDart({ directory: buildDirectory('player', 'rel', people), coverage: new Set(people.map((p) => p.eid)), entries: new Map([[inIt, worth]]), ...(room ? {} : { solo: true as const }) }, new Set(used), left, text, null, pro);
      } finally { installFootballerNames(null); }
    };
    const rufo = P('rufo', 'Rufo Zanderic', 30);
    const other = P('other', 'Ivo Oskel', 60);
    it('can score, and never costs the dart', () => {
      expect(read([rufo, other], 'Znderc', 'rufo')).toMatchObject({ free: false, verdict: 'score', eid: 'rufo' });
      expect(read([rufo, other], 'Znderc', 'other')).toMatchObject({ free: true });
      expect(read([rufo, other], 'Znderc', 'rufo', ['rufo'])).toEqual({ free: true, verdict: 'unknown', eid: null });
      // A bust, over 180 and a bogey would cost the dart: the text stays free and not known. A checkout counts.
      expect(read([rufo, other], 'Znderc', 'rufo', [], { left: 20 })).toEqual({ free: true, verdict: 'unknown', eid: null });
      expect(read([rufo, other], 'Znderc', 'rufo', [], { worth: 181 })).toEqual({ free: true, verdict: 'unknown', eid: null });
      expect(read([rufo, other], 'Znderc', 'rufo', [], { worth: 163, pro: true })).toEqual({ free: true, verdict: 'unknown', eid: null });
      expect(read([rufo, other], 'Znderc', 'rufo', [], { left: 40 })).toMatchObject({ free: false, verdict: 'checkout', after: 0 });
      // Somebody else is as near, or it is his first name.
      expect(read([rufo, P('near', 'Udo Zandrec', 20)], 'Zndric', 'rufo')).toMatchObject({ free: true });
      expect(read([rufo, P('first', 'Zandr Morvik', 1)], 'Zandr', 'rufo')).toMatchObject({ free: true });
    });
    it('is read in Latin letters only, and a country or a club is nobody', () => {
      const nobody = { free: true, verdict: 'unknown', eid: null };
      expect(read([P('greek', 'Ζάντερικ', 30), other], 'Ζντερκκ', 'greek')).toEqual(nobody);
      // Tuvalu is a country, though one man of the category is near it.
      const tuvall = P('tuvall', 'Rufo Tuvallo', 30);
      expect(read([tuvall, other], 'Tvvallu', 'tuvall')).toMatchObject({ verdict: 'score', eid: 'tuvall' });
      expect(read([tuvall, other], 'Tuvalu', 'tuvall')).toEqual(nobody);
      // The alias of a club hardly anybody knows; and before the clubs are loaded nobody can tell.
      clubs('Znderc');
      expect(read([rufo, other], 'Znderc', 'rufo')).toEqual(nobody);
      installTeamNames('club', null);
      expect(read([rufo, other], 'Znderc', 'rufo')).toEqual(nobody);
    });
    it('is not read in a room: a server that has loaded the names says the same as one that has not', () => {
      expect(read([rufo, other], 'Znderc', 'rufo', [], { room: true })).toEqual({ free: true, verdict: 'unknown', eid: null });
      const board = { directory: buildDirectory('player', 'rel', [rufo, other]), coverage: new Set(['rufo', 'other']), entries: new Map([['rufo', 40]]) };
      installFootballerNames(null);
      expect(readDart(board, new Set(), 501, 'Znderc', null)).toEqual({ free: true, verdict: 'unknown', eid: null });
    });
  });
  it('a slip that costs a dart is a sure one: somebody else as near, or a short text and no star, stays free', () => {
    const P = (eid: string, name: string, fame: number) => ({ eid, name, known: name.split(' ').at(-1)!, fame, aliases: [], qualifier: null });
    const read = (people: Array<ReturnType<typeof P>>, text: string) => {
      installFootballerNames(footballerNamesOf(buildUniverse('rel', people.map((p) => ({ pid: p.eid, name: p.name, game: p.known, fame: p.fame, aliases: [] })))));
      try {
        return readDart({ directory: buildDirectory('player', 'rel', people), coverage: new Set(people.filter((p) => p.eid !== 'near').map((p) => p.eid)), entries: new Map() }, new Set(), 501, text, null);
      } finally { installFootballerNames(null); }
    };
    const star = P('star', 'Rolo Mettvarnik', 60);
    // Nobody else it could be: he is outside the category, so the dart is lost as with the right spelling.
    expect(read([star], 'Metvranik')).toMatchObject({ free: false, verdict: 'miss', eid: 'star' });
    expect(read([star, P('near', 'Udo Mettvarnok', 90)], 'Mettvarnk')).toMatchObject({ free: true });
    const unheard = P('unheard', 'Udo Oskal', 5);
    expect(read([P('known', 'Ivo Oskel', 60), unheard], 'Oskil')).toMatchObject({ free: false, verdict: 'miss' });
    expect(read([P('known', 'Ivo Oskel', 30), unheard], 'Oskil')).toMatchObject({ free: true });
  });
  it('a name the release gives to someone outside the category scores its one namesake inside it', () => {
    const named = buildDirectory('player', 'rel', [
      { eid: 'big', name: 'Rolo Mett', known: 'Mett', fame: 90, aliases: [], qualifier: null },
      { eid: 'small', name: 'Ivo Mett', known: 'Mett', fame: 10, aliases: [], qualifier: null },
    ]);
    const cov = new Set(['big', 'small']);
    expect(readDart({ directory: named, coverage: cov, entries: new Map([['small', 40]]) }, new Set(), 501, 'Mett', null)).toMatchObject({ verdict: 'score', eid: 'small', value: 40 });
    // Two holders on the board: free "please choose" even when one is much better known or already thrown (owner rule 2026-12-30).
    expect(readDart({ directory: named, coverage: cov, entries: new Map([['big', 30], ['small', 40]]) }, new Set(), 501, 'Mett', null)).toEqual({ free: true, verdict: 'ambiguous', eid: null, reason: 'board_surname' });
    expect(readDart({ directory: named, coverage: cov, entries: new Map([['big', 30], ['small', 40]]) }, new Set(['big']), 501, 'Mett', null)).toEqual({ free: true, verdict: 'ambiguous', eid: null, reason: 'board_surname' });
    expect(readDart({ directory: named, coverage: cov, entries: new Map() }, new Set(), 501, 'Mett', null)).toMatchObject({ verdict: 'miss', eid: 'big' });
    // An uncovered release reading stays free and is never rescued: otherwise a free guess could score.
    expect(readDart({ directory: named, coverage: new Set(['small']), entries: new Map([['small', 40]]) }, new Set(), 501, 'Mett', null)).toEqual({ free: true, verdict: 'uncovered', eid: 'big' });
    // A miss already thrown is a free repeat, never a rescue.
    expect(readDart({ directory: named, coverage: cov, entries: new Map([['small', 40]]) }, new Set(['big']), 501, 'Mett', null)).toMatchObject({ free: true, verdict: 'repeat', eid: 'big' });
    // The namesake thrown already is said again, by the name that found him: free.
    expect(readDart({ directory: named, coverage: cov, entries: new Map([['small', 40]]) }, new Set(['small']), 501, 'Mett', null)).toEqual({ free: true, verdict: 'repeat', eid: 'small' });
    // The full name of the other one is that other one: it costs the dart.
    expect(readDart({ directory: named, coverage: cov, entries: new Map([['small', 40]]) }, new Set(['small']), 501, 'Rolo Mett', null)).toMatchObject({ free: false, verdict: 'miss', eid: 'big' });
    // Only a man who scored is said again: with neither in the category, a miss thrown before leaves the shared name a miss.
    expect(readDart({ directory: named, coverage: cov, entries: new Map([['none', 1]]) }, new Set(['small']), 501, 'Mett', null)).toMatchObject({ free: false, verdict: 'miss', eid: 'big' });
    // A stale pick falls back to the typed text, rescue included.
    expect(readDart({ directory: named, coverage: cov, entries: new Map([['small', 40]]) }, new Set(), 501, 'Mett', 'nope')).toMatchObject({ verdict: 'score', eid: 'small' });
    // A picked id is that footballer.
    expect(readDart({ directory: named, coverage: cov, entries: new Map([['small', 40]]) }, new Set(), 501, 'Mett', 'big')).toMatchObject({ verdict: 'miss', eid: 'big' });
  });
  it('a shared name scores its holder in the category, misses when none is in it, and stays free when one holder is uncovered and none is in it', () => {
    const named = buildDirectory('player', 'rel', [
      { eid: 'a', name: 'Teo Vask', known: 'Vask', fame: 50, aliases: [], qualifier: null },
      { eid: 'b', name: 'Rui Vask', known: 'Vask', fame: 50, aliases: [], qualifier: null },
    ]);
    const cov = new Set(['a', 'b']);
    expect(named.identify('Vask')).toEqual({ kind: 'ambiguous' });
    expect(readDart({ directory: named, coverage: cov, entries: new Map([['b', 40]]) }, new Set(), 501, 'Vask', null)).toMatchObject({ verdict: 'score', eid: 'b' });
    expect(readDart({ directory: named, coverage: cov, entries: new Map([['b', 40]]) }, new Set(['b']), 501, 'Vask', null)).toEqual({ free: true, verdict: 'repeat', eid: 'b' });
    expect(readDart({ directory: named, coverage: cov, entries: new Map() }, new Set(), 501, 'Vask', null)).toMatchObject({ free: false, verdict: 'miss' });
    // Two holders on the board: free "please choose", also after one is thrown (never collects a second man by itself).
    expect(readDart({ directory: named, coverage: cov, entries: new Map([['a', 30], ['b', 40]]) }, new Set(), 501, 'Vask', null)).toEqual({ free: true, verdict: 'ambiguous', eid: null, reason: 'board_surname' });
    expect(readDart({ directory: named, coverage: cov, entries: new Map([['a', 30], ['b', 40]]) }, new Set(['a']), 501, 'Vask', null)).toEqual({ free: true, verdict: 'ambiguous', eid: null, reason: 'board_surname' });
    expect(readDart({ directory: named, coverage: cov, entries: new Map([['a', 30]]) }, new Set(['a']), 501, 'Vask', null)).toEqual({ free: true, verdict: 'repeat', eid: 'a' });
    const part = new Set(['b']);
    // An uncovered holder: the one holder in the category scores, none stays free.
    expect(readDart({ directory: named, coverage: part, entries: new Map([['b', 40]]) }, new Set(), 501, 'Vask', null)).toMatchObject({ free: false, verdict: 'score', eid: 'b' });
    expect(readDart({ directory: named, coverage: part, entries: new Map() }, new Set(), 501, 'Vask', null)).toEqual({ free: true, verdict: 'ambiguous', eid: null });
    // Said again it is the one who scored, not "which one?".
    expect(readDart({ directory: named, coverage: part, entries: new Map([['b', 40]]) }, new Set(['b']), 501, 'Vask', null)).toEqual({ free: true, verdict: 'repeat', eid: 'b' });
    // A miss thrown before says nothing about the category.
    expect(readDart({ directory: named, coverage: cov, entries: new Map([['c', 1]]) }, new Set(['b']), 501, 'Vask', null)).toMatchObject({ free: false, verdict: 'miss' });
  });
  it('every free verdict is the same whatever the category holds (no oracle)', () => {
    const other = { ...board, entries: new Map([['p13', 7]]) };
    for (const text of ['Wim Xell', 'Nobody Atall']) expect(readDart(other, new Set(), 501, text, null)).toEqual(readDart(board, new Set(), 501, text, null));
  });
});

describe('outs and finishes', () => {
  const entries = boardFor(category()).entries;
  it('counts footballers in the window not thrown yet', () => {
    // 50..60: Gian Holt 60, Yan Zorr 50.
    expect(outs(undefined, entries, new Set(), 50)).toBe(2);
    expect(outs(undefined, entries, new Set(['p3']), 50)).toBe(1);
    expect(outs(undefined, entries, new Set(), 400)).toBeNull();
  });
});

describe('rankScore', () => {
  it('orders any checkout above any run without one, then fewer darts, then closer to 0', () => {
    const order = [rankScore(true, 3, 0), rankScore(true, 3, -1), rankScore(true, 4, 0), rankScore(true, 10, -10), rankScore(false, 10, 1), rankScore(false, 10, 501)];
    expect([...order].sort((a, b) => b - a)).toEqual(order);
    expect(new Set(order).size).toBe(order.length);
  });
});

describe('content', () => {
  const filler = Array.from({ length: MIN_SCORING }, (_, i) => ({ eid: `f${i}`, value: i + 1 }));
  it('accepts a category with enough scoring entries', () => {
    expect(d501CategorySchema.safeParse({ ...category(), entries: filler }).success).toBe(true);
  });
  it('refuses duplicate footballers and too few scoring entries', () => {
    expect(d501CategorySchema.safeParse({ ...category(), entries: [...filler, filler[0]] }).success).toBe(false);
    expect(d501CategorySchema.safeParse({ ...category(), entries: filler.map((f) => ({ ...f, value: 181 + f.value })) }).success).toBe(false);
  });
  it('categoryProblems: a footballer may not stand in a category under two ids', () => {
    const [one, two] = category().entries.map(({ eid }) => eid);
    const twice = { ...directory, entity: (eid: string) => { const man = directory.entity(eid); return man && (eid === one || eid === two) ? { ...man, records: [one, two] } : man; } };
    expect(categoryProblems(category(), twice, coverage)).toEqual([[one, two].sort().join(' and ') + ' are one footballer']);
  });

  it('categoryProblems: names a broken word in the title or the note', () => {
    const c = category();
    expect(categoryProblems({ ...c, title: { ...c.title, en: 'Most games for Br\u0456sa Town' } }, directory, coverage)).toEqual([expect.stringMatching(/^title\.en: .*Br\u0456sa/)]);
  });
  it('categoryProblems: every entry must be in the release and covered', () => {
    expect(categoryProblems(category(), directory, coverage)).toEqual([]);
    const bad = { ...category(), entries: [...category().entries, { eid: 'ghost', value: 3 }, { eid: UNCOVERED, value: 4 }] };
    expect(categoryProblems(bad, directory, coverage)).toEqual(['ghost is not in the release', `${UNCOVERED} is not covered`]);
  });

  it('holds every Darts 501 figure, derived count and covered player against football records', () => {
    const cat = category();
    const records = new Map(cat.entries.map((e) => [e.eid, { apps: e.value, goals: Math.max(0, e.value - 1) }]));
    // Covered player outside the category has 0 apps -> valid miss
    records.set('p10', { apps: 0, goals: 0 });
    expect(categoryRecordProblems(cat, records, coverage)).toEqual([]);

    // Derived unit apps_minus_goals checks apps - goals accurately and catches wrong subtraction
    expect(recordValueFor('apps_minus_goals', { apps: 95, goals: 12 })).toBe(83);
    const derived = { unit: 'apps_minus_goals' as const, entries: cat.entries.map((e) => ({ eid: e.eid, value: records.get(e.eid)!.apps - records.get(e.eid)!.goals })) };
    expect(categoryRecordProblems(derived, records, coverage)).toEqual([]);
    const wrongDerived = { ...derived, entries: derived.entries.map((e, i) => (i === 0 ? { ...e, value: e.value + 1 } : e)) };
    expect(categoryRecordProblems(wrongDerived, records, coverage)).toEqual([`${derived.entries[0]!.eid}: claims ${derived.entries[0]!.value + 1} apps_minus_goals, records say ${derived.entries[0]!.value}`]);

    // Planted wrong figure
    const wrongValue = { ...cat, entries: cat.entries.map((e, i) => (i === 1 ? { ...e, value: e.value + 7 } : e)) };
    expect(categoryRecordProblems(wrongValue, records, coverage)).toEqual([`${cat.entries[1]!.eid}: claims ${cat.entries[1]!.value + 7} apps, records say ${cat.entries[1]!.value}`]);

    // Planted entry with no positive record
    const missingRecord = new Map(records);
    missingRecord.delete(cat.entries[0]!.eid);
    expect(categoryRecordProblems(cat, missingRecord, coverage)).toEqual([`${cat.entries[0]!.eid}: no positive apps figure in our records`]);

    // Planted covered footballer with a valid positive record omitted from entries (would wrongly be graded a miss)
    const omittedScorer = new Map(records).set('p10', { apps: 14, goals: 3 });
    expect(categoryRecordProblems(cat, omittedScorer, coverage)).toEqual(['p10: has 14 apps in our records but is missing from the category']);
  });
});

describe('finishWithin', () => {
  const ones = Array.from({ length: 40 }, (_, i) => ({ eid: `o${i}`, value: 1 }));
  const withSame = (value: number, n: number) => ({ ...category(), entries: [...ones, ...Array.from({ length: n }, (_, i) => ({ eid: `t${i}`, value }))] });
  it('three darts: footballers whose numbers total 501..511 (landing 0 to −10)', () => {
    expect(finishWithin(category(), 3)).toBe(true); // 180 + 141 + 180 = 501
    expect(finishWithin(withSame(170, 3), 3)).toBe(true); // 510: checks out on −9
    expect(finishWithin(withSame(164, 3), 3)).toBe(false); // 492: leaves 9
  });
  it('one footballer is never thrown twice, and unthrowable ones do not count', () => {
    expect(finishWithin({ ...category(), entries: [{ eid: 'x', value: 167 }, ...ones] }, 4)).toBe(false);
    expect(finishWithin(category(), 3, (eid) => eid !== 'p8')).toBe(false); // one 180 left: 180 + 163 + 141 = 484
  });
});
