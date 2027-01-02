import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import '../setup.js';
import { badTeammates, foldsAway, keepNames, measureNight, NIGHT_MAX, nightRow, nightSources, readNightInputs, runRow, stopReason, withNote } from '../../scripts/football-grid-nightly.js';
import type { TypedName } from '../../src/modules/football-grid/football-grid-square-judge.js';
import { append, emptiedPacks } from '../../scripts/football-grid-judge-build.js';

const typed = (text: string, kind: TypedName['kind'], n = 1): TypedName => ({ row: 'club:lumen', column: 'country:vesper', text, kind, n });
const accepts = (...names: string[]) => (name: TypedName) => names.includes(name.text);

describe('the nightly update of the answers', () => {
  it('counts the right names accepted before and after, every time one was typed', () => {
    const names = [typed('Quill', 'accepted', 8), typed('Novo', 'refused', 2)];
    expect(measureNight(names, accepts('Quill'), accepts('Quill', 'Novo'))).toEqual({ typed: 10, inGame: 8, before: 8, after: 10, lost: 0, skipped: 0 });
  });

  it('counts a name the new answers would start refusing, even when they accept more in all', () => {
    const names = [typed('Quill', 'accepted'), typed('Novo', 'refused', 5)];
    expect(measureNight(names, accepts('Quill'), accepts('Novo'))).toMatchObject({ before: 1, after: 5, lost: 1 });
  });

  it('does not count a doubted name as lost once the real boards still accept it', () => {
    const [quill, novo] = [typed('Quill', 'accepted', 3), typed('Novo', 'accepted', 2)];
    const numbers = measureNight([quill, novo], accepts('Quill', 'Novo'), accepts());
    expect(keepNames(numbers, [quill])).toMatchObject({ before: 5, after: 3, lost: 2 });
    expect(stopReason({ facts: 1, players: 0 }, keepNames(numbers, [quill]), [])).toMatch(/accepted: 2/);
    expect(stopReason({ facts: 1, players: 0 }, keepNames(numbers, [quill, novo]), [])).toBeNull();
  });

  it('leaves out a square one of the versions does not know', () => {
    expect(measureNight([typed('Quill', 'accepted', 3)], () => null, accepts('Quill'))).toMatchObject({ typed: 0, skipped: 3 });
  });

  it('stops when nothing could be measured, or most typed names are in squares the answers do not know', () => {
    const none = { typed: 0, inGame: 0, before: 0, after: 0, lost: 0, skipped: 0 };
    expect(stopReason({ facts: 40, players: 2 }, none, [])).toMatch(/No typed name could be measured/);
    expect(stopReason({ facts: 40, players: 2 }, { ...none, typed: 10, before: 10, after: 10, skipped: 11 }, [])).toMatch(/11 of 21/);
    expect(stopReason({ facts: 40, players: 2 }, { ...none, typed: 10, before: 10, after: 10, skipped: 10 }, [])).toBeNull();
  });

  it('reads the fill\'s files only when each is there and each typed name has a count', () => {
    const dir = mkdtempSync(join(tmpdir(), 'grid-night-'));
    const put = (file: string, text: string) => writeFileSync(join(dir, file), text);
    put('summary.json', JSON.stringify({ waiting: 3, sources: { typedNights: 2 } }));
    put('facts.jsonl', `${JSON.stringify({ player_id: 'p1', criterion_key: 'club:lumen' })}\n`);
    put('players.jsonl', '');
    expect(() => readNightInputs(dir)).toThrow(/typed.jsonl is missing/);
    put('typed.jsonl', '');
    expect(() => readNightInputs(dir)).toThrow(/empty/);
    put('typed.jsonl', JSON.stringify({ ...typed('Quill', 'accepted'), n: 0 }));
    expect(() => readNightInputs(dir)).toThrow(/line 1/);
    put('typed.jsonl', JSON.stringify({ ...typed('Quill', 'accepted'), kind: 'maybe' }));
    expect(() => readNightInputs(dir)).toThrow(/line 1/);
    put('typed.jsonl', [typed('Quill', 'accepted', 2), { ...typed('Novo', 'refused'), row: 'club:aaa' }].map((row) => JSON.stringify(row)).join('\n'));
    expect(readNightInputs(dir)).toMatchObject({ summary: { waiting: 3 }, counts: { facts: 1, players: 0 }, typed: [{ text: 'Novo' }, { text: 'Quill' }] });
    put('summary.json', JSON.stringify({ sources: {} }));
    expect(() => readNightInputs(dir)).toThrow(/waiting/);
  });

  it('stops on a lost name, a missing language or too much at once, and on nothing else', () => {
    const fine = { typed: 10, inGame: 8, before: 8, after: 9, lost: 0, skipped: 0 };
    expect(stopReason({ facts: 40, players: 2 }, fine, [])).toBeNull();
    expect(stopReason({ facts: 40, players: 2 }, { ...fine, lost: 1 }, [])).toMatch(/no longer be accepted: 1/);
    expect(stopReason({ facts: 40, players: 2 }, fine, ['3 footballers in el'])).toMatch(/3 footballers in el/);
    expect(stopReason({ facts: NIGHT_MAX.facts + 1, players: 0 }, null, [])).toMatch(/person/);
    expect(stopReason({ facts: 1, players: NIGHT_MAX.players + 1 }, null, [])).toMatch(/person/);
    expect(stopReason({ facts: 1, players: 0, links: NIGHT_MAX.links + 1 }, null, [])).toMatch(/second records/);
    expect(stopReason({ facts: 1, players: 0, links: NIGHT_MAX.links }, null, [])).toBeNull();
  });

  it('a night run again leaves no count from the earlier run', () => {
    expect(nightRow('2001-01-01', { status: 'failed', note: 'boom' })).toMatchObject({
      status: 'failed', note: 'boom', version_label: null, right_typed: 0, right_after: 0, players_added: 0, facts_added: 0, waiting: 0,
    });
  });

  it('keeps a run\'s after, lost and skipped only when the two sets were really compared', () => {
    const numbers = { typed: 10, inGame: 8, before: 9, after: 9, lost: 1, skipped: 2 };
    const row = { status: 'stopped', note: 'x'.repeat(600), players_added: 3, sources: { footballDb: '2030-01-01', typedNights: 14 } };
    expect(runRow('2030-01-02', row, { kind: 'nightly', base: 'old', candidate: 'new', numbers, compared: true })).toMatchObject({
      kind: 'nightly', status: 'stopped', base_label: 'old', candidate_label: 'new', compared: true, right_typed: 10, right_before: 9, right_after: 9,
      lost: 1, skipped: 2, players_added: 3, facts_added: 0, typed_nights: 14, football_db: '2030-01-01',
    });
    expect((runRow('2030-01-02', row, { kind: 'nightly', base: 'old', candidate: 'new', numbers, compared: true }).note as string).length).toBe(500);
    // The set in use measured against itself is no check: no "0 lost".
    expect(runRow('2030-01-02', { status: 'nothing_new' }, { kind: 'nightly', base: 'old', candidate: null, numbers, compared: false })).toMatchObject({
      compared: false, right_typed: 10, right_before: 9, right_after: null, lost: null, skipped: null, waiting: null, note: null,
    });
    expect(runRow('2030-01-02', { status: 'failed' }, { kind: 'sweep', base: null, candidate: null, numbers: null, compared: true })).toMatchObject({ compared: false, right_typed: null, lost: null });
  });

  it('keeps only the dates and counts of what a night read', () => {
    expect(nightSources({ footballDb: '2026-11-18', typedNights: 14, freshPlayers: -1, player: 'x' })).toEqual({ footballDb: '2026-11-18', typedNights: 14 });
    expect(nightSources({ footballDb: 'yesterday' })).toBeNull();
    expect(nightSources({ footballDb: '2026-02-30', typedNights: 1e25 })).toBeNull();
    expect(nightSources({ footballDb: '2026-99-99', freshPlayers: 2.5 })).toBeNull();
    expect(nightSources(null)).toBeNull();
  });

  it('says on the night what was left out, beside its own reason and within the room there is', () => {
    expect(withNote({ status: 'updated' }, null)).toEqual({ status: 'updated' });
    expect(withNote({ status: 'updated', note: null }, 'Left out: one is missing')).toEqual({ status: 'updated', note: 'Left out: one is missing' });
    const both = withNote({ status: 'stopped', note: 'x'.repeat(400) }, 'y'.repeat(300)).note as string;
    expect(both).toHaveLength(500);
  });
});

describe('switching the answers in use', () => {
  const pack = (theme: string, nowCertified: number, now: number, nextCertified: number, next: number) => ({ theme, now, next, nowCertified, nextCertified });

  it('refuses a version that leaves a pack nothing to deal where only checked boards are dealt', () => {
    expect(emptiedPacks([pack('lumen', 1, 1, 1, 0), pack('vesper', 4, 4, 4, 3)], true)).toEqual(['lumen']);
  });

  it('lets a pointless but checked board through where every board is dealt', () => {
    expect(emptiedPacks([pack('lumen', 1, 1, 1, 0)], false)).toEqual([]);
  });

  it('refuses a version that judges no board of a pack where every board is dealt', () => {
    expect(emptiedPacks([pack('lumen', 1, 1, 0, 0), pack('vesper', 4, 4, 2, 2)], false)).toEqual(['lumen']);
  });

  it('stops before building, dry run or not, on a teammate without a season both played in', () => {
    const dir = mkdtempSync(join(tmpdir(), 'grid-night-'));
    const facts = (...details: string[]) => writeFileSync(join(dir, 'facts.jsonl'), details.map((detail) => JSON.stringify({ player_id: 'a', criterion_key: 'teammate:b', family: 'teammate', evidence: [{ detail }] })).join('\n'));
    facts('shared 1 club season(s), e.g. club 91 in 2003');
    expect(badTeammates(dir)).toBeNull();
    facts('shared 1 club season(s), e.g. club 91 in 2003', 'both at Vesper Athletic 2015-15');
    expect(badTeammates(dir)).toMatch(/^1 facts cannot go in/);
    facts('shared 1 club season(s), e.g. club 91 in 2003');
    writeFileSync(join(dir, 'facts.jsonl'), JSON.stringify({ player_id: 'a', criterion_key: 'country:Lumen', family: 'country', evidence: [{ source: 'person', detail: 'looks fine to me' }] }));
    expect(badTeammates(dir)).toMatch(/fixed words only/);
  });
});

describe('a large batch of answers', () => {
  it('adds half a million names without running out of stack', () => {
    const names = Array.from({ length: 500_000 }, (_, i) => ({ player_id: `p${i}`, alias: `Ivo Quill ${i}` }));
    expect(() => [].push(...(names as never[]))).toThrow(RangeError);
    const target = [{ player_id: 'p', alias: 'Lumen' }];
    expect(append(target, names)).toBe(target);
    expect(target).toHaveLength(500_001);
    expect(target[500_000]).toEqual({ player_id: 'p499999', alias: 'Ivo Quill 499999' });
  });

  it('says whether a night folds a second record away, which may be what fills a missing name', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'night-'));
    const asked: unknown[][] = [];
    const answers = (rows: unknown[]) => (async (_text: TemplateStringsArray, ...values: unknown[]) => { asked.push(values); return rows; }) as never;
    expect(await foldsAway(answers([{ held: 1 }]), 'v', dir)).toBe(false);
    writeFileSync(join(dir, 'identity.jsonl'), '{"stub_player_id":"s1","identified_player_id":"r1"}\n');
    expect(await foldsAway(answers([{ held: 1 }]), 'v', dir)).toBe(true);
    expect(await foldsAway(answers([]), 'v', dir)).toBe(false);
    expect(asked).toEqual([['v', ['s1']], ['v', ['s1']]]);
  });
});
