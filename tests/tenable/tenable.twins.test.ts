import { expect, it } from 'vitest';
import '../setup.js';
import type { TenableEntity } from '../../src/modules/tenable/tenable.identify.js';
import { tellTwinsApart } from '../../src/modules/tenable/tenable.twins.js';

const row = (eid: string, name: string, qualifier: string | null = null): TenableEntity => ({ eid, name, known: name, fame: 1, aliases: [], qualifier });

it('tells names written alike apart by their Latin spelling, and lets games run meanwhile', async () => {
  const many = Array.from({ length: 2_000 }, (_, i) => row(`m${i}`, `Vexnor ${i}`));
  const rows = [row('a', 'ZORB'), row('b', 'zorb', 'Quell'), row('c', 'Blint', 'Quell'), ...many];
  const latin = new Map([row('a', 'Zorb'), row('b', 'Zohrb'), row('c', 'Blint'), ...many].map((e) => [e.eid, e]));
  let turns = 0;
  let going = true;
  const others = () => { turns += 1; if (going) setImmediate(others); };
  setImmediate(others);
  const told = await tellTwinsApart(rows, latin, (name) => name.toLowerCase());
  going = false;
  expect(turns).toBeGreaterThanOrEqual(3);
  expect(told.slice(0, 3).map((e) => e.qualifier)).toEqual(['Zorb', 'Quell · Zohrb', 'Quell']);
  expect(told.slice(3)).toEqual(many);
});
