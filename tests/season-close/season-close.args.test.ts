import { describe, expect, it } from 'vitest';
import { CloseArgsError, parseCloseArgs } from '../../src/modules/season-close/season-close.args.js';

describe('season-close CLI arguments', () => {
  it('reads both the spaced and the equals form', () => {
    expect(parseCloseArgs(['--season', '3', '--end-now', '--apply', '--limit', '500', '--wait-seconds', '60']))
      .toEqual({ seasonNumber: 3, apply: true, endNow: true, limit: 500, waitSeconds: 60 });
    expect(parseCloseArgs(['--season=3', '--limit=2', '--wait-seconds=1'])).toEqual({ seasonNumber: 3, apply: false, endNow: false, limit: 2, waitSeconds: 1 });
    expect(parseCloseArgs(['--season', '7'])).toEqual({ seasonNumber: 7, apply: false, endNow: false });
  });

  it.each([
    [['--season', '3', '--limit=0']],
    [['--season', '3', '--limit', '0']],
    [['--season', '3', '--limit', '-5']],
    [['--season', '3', '--limit', '1.5']],
    [['--season', '3', '--limit', 'abc']],
    [['--season', '3', '--limit=']],
    [['--season', '3', '--limit']],
    [['--season', '3', '--limit', '--apply']],
    [['--season', '3', '--wait-seconds=NaN']],
    [['--season', '3', '--wait-seconds', '0']],
    [['--season', '0']],
    [['--season=03']],
    [['--apply']],
    [[]],
    [['--season', '3', '--apply', '--apply']],
    [['--season', '3', '--season', '4']],
    [['--season', '3', '--limit', '5', '--limit=6']],
    [['--season', '3', '--apply=yes']],
    [['--season', '3', '--end_now']],
    [['--season', '3', '--force']],
    [['--season', '3', 'apply']],
    [['-s', '3']],
  ])('refuses %j', (argv) => {
    expect(() => parseCloseArgs(argv)).toThrow(CloseArgsError);
  });
});
