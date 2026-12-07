import { describe, expect, it } from 'vitest';

import { parseBatchArgs } from '../../scripts/bot-burnin/batch.js';

describe('batch burn-in arguments', () => {
  it('accepts the documented flags', () => {
    const a = parseBatchArgs(['--batch', 'loc-1', '--season-end', '2026-12-06T00:00:00Z', '--execute', '--allow-remote', '--seed', '7']);
    expect(a).toEqual({ values: { batch: 'loc-1', 'season-end': '2026-12-06T00:00:00Z', seed: '7' }, execute: true, allowRemote: true });
  });

  it.each([
    [['--batch', 'loc-1', '--execute', '--limit', '10'], /limit/],
    [['--batch', 'loc-1', '--season-end'], /season-end/],
    [['--batch', '--execute'], /batch/],
    [['--batch', 'loc-1', 'stray'], /stray|positional/i],
    [['--batch', 'loc-1', '--seed', 'x'], /--seed must be an integer/],
    [['--batch', 'loc-1', '--margin-rp='], /--margin-rp needs a value/],
    [['--batch=', '--batch', 'loc-1'], /--batch given twice/],
    [['--batch', 'loc-1', '--margin-rp=-2000'], /--margin-rp must be an integer >= 0/],
    [['--batch', 'loc-1', '--human-top10-rp', '0'], /--human-top10-rp must be an integer >= 1/],
    [['--batch', 'loc-1', '--seed', '1.0000000000000001'], /--seed must be an integer/],
    [['--batch', 'loc-1', '--seed', '9007199254740993'], /--seed must be an integer/],
  ])('refuses %j before any planning', (argv, message) => {
    expect(() => parseBatchArgs(argv)).toThrow(message);
  });
});
