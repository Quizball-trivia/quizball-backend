import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import '../setup.js';
import { heard, independent, stageOf, type Part } from '../../src/modules/harness/harness.days.readers.js';

const word = (over: object = {}) => ({ id: '', verdict: 'good' as const, reasons: [], right: null, doubt: '', why: '', ...over });
const weak = (model: string) => word({ verdict: 'weak', model });
const part = (over: Partial<Part> = {}): Part => ({ part: 'en', print: 'p1', ...over });
const made = (over: object = {}) => ({ board: {}, print: 'p2', ...over });
const [CLAUDE, GPT] = ['claude-moon-1', 'gpt-moon-1'];

describe('what has to be true before a Codenames board is changed', () => {
  it('two makers called it bad, and the new one was read and is good', () => {
    expect(stageOf(part(), 2)).toBe('read');
    expect(stageOf(part({ said: word({ model: CLAUDE }) }), 2)).toBe('fine');
    expect(stageOf(part({ said: weak(CLAUDE) }), 2)).toBe('second');
    expect(stageOf(part({ said: weak(CLAUDE), second: weak('claude-moon-2') }), 2)).toBe('second');
    expect(stageOf(part({ said: weak(CLAUDE), second: word({ model: GPT }) }), 2)).toBe('fine');
    const both = { said: weak(CLAUDE), second: weak(GPT) };
    expect(stageOf(part(both), 2)).toBe('make');
    expect(stageOf(part({ ...both, tries: 1, made: made() }), 2)).toBe('check');
    expect(stageOf(part({ ...both, tries: 1, made: made({ said: weak(CLAUDE) }) }), 2)).toBe('make');
    expect(stageOf(part({ ...both, tries: 2, made: made({ said: weak(CLAUDE) }) }), 2)).toBe('stuck');
    expect(stageOf(part({ ...both, tries: 2, made: made({ said: word() }) }), 2)).toBe('ready');
    // Fine for a board that is there already, not enough for one that takes its place.
    expect(stageOf(part({ said: word({ verdict: 'ok', model: CLAUDE }) }), 2)).toBe('fine');
    expect(stageOf(part({ ...both, tries: 1, made: made({ said: word({ verdict: 'ok' }) }) }), 2)).toBe('make');
    expect(stageOf(part({ ...both, tries: 2, made: made({ said: word({ verdict: 'ok' }) }) }), 2)).toBe('stuck');
    expect(stageOf(part({ ...both, tries: 2, made: made({ said: word({ doubt: 'moon' }) }) }), 2)).toBe('stuck');
    // A fault code found is a fact, but its new board is read all the same.
    expect(stageOf(part({ hard: true }), 0)).toBe('make');
    expect(stageOf(part({ hard: true, tries: 1, made: made() }), 0)).toBe('check');
  });

  it('knows no maker it was not told of', () => {
    expect([independent(CLAUDE, GPT), independent(GPT, CLAUDE), independent(CLAUDE, 'claude-moon-2'), independent(CLAUDE, 'moon'), independent(undefined, GPT)]).toEqual([true, true, false, false, false]);
  });

  it('takes a word only for the very board that was read, and no answer is no word', () => {
    const says = (print: string, said?: ReturnType<typeof word>) => new Map([[print, said]]);
    expect(heard(part(), { second: false }, says('p1', word()), CLAUDE)).toMatchObject({ said: { verdict: 'good', model: CLAUDE }, calls: 1 });
    expect(heard(part(), { second: false }, says('older', word({ verdict: 'weak' })), CLAUDE)).toEqual(part());
    expect(heard(part(), { second: false }, says('p1'), CLAUDE, 3)).toEqual(part({ silent: 1, calls: 3 }));
    expect(heard(part(), { second: false }, says('p1', word()), null)).toEqual(part({ silent: 1, calls: 1 }));
    const once = part({ said: weak(CLAUDE) });
    expect(heard(once, { second: true }, says('p1', word({ verdict: 'weak' })), 'claude-moon-2')).toEqual({ ...once, silent: 1, calls: 1 });
    expect(heard(once, { second: true }, says('p1', word({ verdict: 'weak' })), GPT)).toMatchObject({ second: { model: GPT } });
    // A new board nobody reads is given up, not taken for bad or good.
    const waits = part({ said: weak(CLAUDE), second: weak(GPT), tries: 1, silent: 2, made: made() });
    expect(heard(waits, { second: false }, says('p2'), CLAUDE)).toEqual(part({ said: weak(CLAUDE), second: weak(GPT), tries: 1 }));
    // Nor is it asked for more than six calls, however few readings these were.
    expect(heard({ ...waits, silent: 0 }, { second: false }, says('p2'), CLAUDE, 5)).toMatchObject({ made: { calls: 5 } });
    expect(heard({ ...waits, silent: 0 }, { second: false }, says('p2'), CLAUDE, 6).made).toBeUndefined();
  });

  it('its rollback locks a reading before its job, as the worker does when it hands in an answer', () => {
    const undo = readFileSync(new URL('../../supabase/rollbacks/20261230120000_harness_day_reads_rollback.sql', import.meta.url), 'utf8');
    expect(undo.indexOf('UPDATE harness.day_readings')).toBeGreaterThan(0);
    expect(undo.indexOf('UPDATE harness.jobs')).toBeGreaterThan(undo.indexOf('UPDATE harness.day_readings'));
  });
});
