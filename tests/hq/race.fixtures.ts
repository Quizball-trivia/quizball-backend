import { raceTournamentDataSchema } from '../../src/modules/room/games/football-race/football-race.rules.js';

// An invented tournament: 14 nations, 24 kinds of number in two eras. Values are arithmetic, not football.
export const L = (en: string) => ({ en, es: en, ka: en, tr: en });
export const nations = Array.from({ length: 14 }, (_, i) => ({ id: `N${i}`, code: `C${i}`, flag: 'xx', name: L(`Nation ${i}`), tier: i }));
export const metrics = Array.from({ length: 24 }, (_, m) => ({ id: `m${m}`, family: `f${m % 5}`, dir: m % 3 === 0 ? 'low' as const : 'high' as const, unwanted: m % 4 === 3, decimals: 0, kind: 'count' as const, label: L(`Kind ${m}`), keywords: '' }));
export const stats = metrics.flatMap((m, mi) => ['all', 'late'].map((scope, si) => ({
  id: `${scope}.${m.id}`, scope, metric: m.id,
  values: Object.fromEntries(nations.map((n, ni) => [n.id, (ni * (mi + 3) * 7 + mi * 11 + si * 5 + ni * ni * (mi % 4)) % 97])),
  ...(mi === 0 ? { details: Object.fromEntries(nations.map((n) => [n.id, { en: `detail ${n.id}`, es: `detalle ${n.id}` }])) } : {}),
})));
export const tournament = (id: string) => raceTournamentDataSchema.parse({
  release: '2026-01-01-test', cutoff: '2026-01-01', source: L('Invented'), tournament: { id, label: L(`Cup ${id}`) },
  nations, scopes: [{ id: 'all', label: L('All') }, { id: 'late', label: L('Late') }, { id: 'unused', label: L('Unused') }],
  families: Array.from({ length: 6 }, (_, f) => ({ id: `f${f}`, label: L(`Family ${f}`) })), metrics, stats,
});
