/**
 * Pure unit tests for the seed-cleanup CLI parser. No DB.
 */
import { describe, it, expect } from 'vitest';
import { parseArgs, validateArgv } from '../../scripts/seed-cleanup/index.js';

describe('validateArgv', () => {
  it('rejects unknown flags', () => {
    expect(() => validateArgv(['--scope', 'legacy', '--yolo'])).toThrow(/Unknown flag: --yolo/);
  });

  it('rejects single-dash flags and stray positionals', () => {
    // Both would otherwise pass silently, leaving the operator believing they
    // had scoped or limited a destructive run.
    expect(() => validateArgv(['-e', 'legacy'])).toThrow(/Unexpected argument: -e/);
    expect(() => validateArgv(['--scope', 'legacy', 'execute'])).toThrow(/Unexpected argument: execute/);
  });
});

describe('parseArgs', () => {
  it('defaults to dry-run', () => {
    expect(parseArgs(['--scope', 'legacy']).execute).toBe(false);
  });

  it('requires a scope or a drain — there is no implicit "all"', () => {
    expect(() => parseArgs([])).toThrow(/Nothing to do/);
  });

  it('rejects an unknown scope rather than silently matching nothing', () => {
    expect(() => parseArgs(['--scope', 'seeds'])).toThrow(/Unknown --scope 'seeds'/);
  });

  it('errors on a malformed batch size instead of falling back to the default', () => {
    expect(() => parseArgs(['--scope', 'legacy', '--batch-size', 'lots'])).toThrow(/Malformed value/);
    expect(() => parseArgs(['--scope', 'legacy', '--batch-size', '0'])).toThrow(/between 1 and/);
  });
});
