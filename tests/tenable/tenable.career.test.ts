import { expect, it } from 'vitest';
import { withCareerNames } from '../../src/modules/tenable/tenable.career.js';
import { buildDirectory } from '../../src/modules/tenable/tenable.identify.js';

it('only rescues exact, unique, current full names of the same release identity', () => {
  const base = buildDirectory('player', 'test', ['Ivo Lumen', 'Jude Lumen'].map((name,i) =>
    ({ name, known: name, eid: String(i), qualifier: null, aliases: [], fame: 20 })));
  const row = { alias: 'ივო ლუმენ', eid: '0', canonical: 'Ivo Lumen', expiry: Date.now() + 50000 };
  const d = withCareerNames(base, [row, { ...row, alias: 'jude lumen' }, { ...row, alias: 'expired name', expiry: 1 },
    { ...row, alias: 'other person', eid: '1' }, { ...row, alias: 'shared name' }, { ...row, alias: 'shared name' }]);
  expect(d.identify(row.alias)).toEqual({ kind: 'entity', eid: '0' });
  expect(d.identify('Jude Lumen')).toEqual({ kind: 'entity', eid: '1' });
  for (const name of ['ლუმენ','expired name','other person','shared name']) expect(d.identify(name)).toEqual(base.identify(name));
});
