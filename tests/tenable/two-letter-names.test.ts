import { describe, expect, it } from 'vitest';
import { entriesOf, readDart, type Board } from '../../src/modules/darts501/darts501.rules.js';
import { buildDirectory, judge, type TenableEntity } from '../../src/modules/tenable/tenable.identify.js';

// Invented footballers only: the repository is public.
const E = (eid: string, name: string, fame: number, known = name.split(' ').at(-1)!, aliases: string[] = []): TenableEntity => ({ eid, name, known, fame, aliases, qualifier: null });
const directory = buildDirectory('player', 'rel', [
  E('zu-a', 'Zú', 31), E('zu-b', 'Zú', 1), E('xi', 'Xí', 20), E('xi-b', 'Xí', 22), E('pq', 'PQ', 19), E('moss', 'Teo Moss', 50, 'Moss', ['Qo']), E('li', 'Varn Li', 40), E('kai', 'Kai Morrow', 60),
]);
const board = (...eids: string[]): Board => ({ directory, coverage: new Set(['zu-a', 'zu-b', 'xi', 'moss', 'li', 'kai', 'xi-b', 'pq']), entries: entriesOf({ entries: eids.map((eid) => ({ eid, value: 5 })) }) });
const read = (text: string, ...eids: string[]) => readDart(board(...eids), new Set(), 501, text, null);

describe('a footballer whose whole name has two letters', () => {
  it('is found by it, with or without the accent, also when a namesake is not in the category', () => {
    for (const text of ['Zú', 'zu', ' ZU ']) expect(read(text, 'zu-a', 'kai'), text).toMatchObject({ free: false, verdict: 'score', eid: 'zu-a' });
    expect(read('Xi', 'xi', 'kai')).toMatchObject({ verdict: 'score', eid: 'xi' });
    expect(judge(directory, ['zu-a', 'kai', 'moss'], new Set(), 'Zu')).toEqual({ kind: 'right', slot: 0, eid: 'zu-a' });
  });
  it('is asked for when two in the category have it', () => {
    expect(read('Xi', 'xi', 'xi-b')).toMatchObject({ free: true, verdict: 'ambiguous' });
  });
  it('is found by it only when he is known: a little-known "PQ" takes no dart from anybody', () => {
    expect(read('Zu', 'zu-a', 'zu-b')).toMatchObject({ verdict: 'score', eid: 'zu-a' });
    expect(read('PQ', 'pq', 'kai')).toEqual({ free: true, verdict: 'unknown', eid: null });
    expect(read('Zu', 'kai')).toMatchObject({ eid: 'zu-a' });
  });
  it('is never somebody else: no alias, surname, slip or longer text', () => {
    for (const text of ['Qo', 'Li', 'Zo', 'Ko', 'z', 'xu']) {
      expect(read(text, 'zu-a', 'moss', 'li', 'kai', 'xi'), text).toEqual({ free: true, verdict: 'unknown', eid: null });
      expect(judge(directory, ['zu-a', 'moss', 'li', 'kai', 'xi'], new Set(), text).kind, text).toBe('unknown');
    }
  });
});
