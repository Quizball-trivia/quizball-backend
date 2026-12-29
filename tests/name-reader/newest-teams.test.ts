import { afterEach, describe, expect, it } from 'vitest';
import { currentTeamNames, installTeamNames, isTeamName } from '../../src/modules/name-reader/name-teams.js';
import { buildDirectory, teamNamesOf } from '../../src/modules/tenable/tenable.identify.js';

const names = (kind: 'club' | 'nation', name: string) => teamNamesOf(buildDirectory(kind, 'r', [{ eid: name, name, known: name, fame: 50, aliases: [], qualifier: null }]))[0]!;

describe('the team names in use', () => {
  afterEach(() => { installTeamNames('club', null); installTeamNames('nation', null); });

  it('are those of the newest release, whatever was loaded last', () => {
    const [older, newer, nations] = [names('club', 'Oddmere'), names('club', 'Vellmora'), names('nation', 'Vestrania')];
    const load = [() => installTeamNames('club', older, 'tenable-2031-02-03b'), () => installTeamNames('club', newer, 'tenable-2031-03-01'), () => installTeamNames('nation', nations, 'tenable-2031-02-03b')];
    for (const order of [[0, 1, 2], [1, 0, 2], [2, 1, 0], [0, 2, 1, 0]]) {
      installTeamNames('club', null);
      installTeamNames('nation', null);
      for (const n of order) load[n]!();
      expect(currentTeamNames(), String(order)).toEqual([newer, nations]);
      expect([isTeamName('Vellmora'), isTeamName('Oddmere')]).toEqual([true, false]);
    }
  });

  it('are read again when the same release is loaded again', () => {
    installTeamNames('club', names('club', 'Oddmere'), 'tenable-2031-03-01');
    installTeamNames('club', names('club', 'Vellmora'), 'tenable-2031-03-01');
    expect(isTeamName('Vellmora')).toBe(true);
  });
});
