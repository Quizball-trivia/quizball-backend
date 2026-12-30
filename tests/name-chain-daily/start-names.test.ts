import { describe, expect, it, vi } from 'vitest';
import { buildGreekIndex, buildUniverse, type UniversePlayer } from '../../src/modules/footballers/footballers.universe.js';
import { judgingUniverse, overlayView } from '../../src/modules/footballers/footballers.overlay.js';
import { prepareStarts } from '../../src/modules/name-chain-daily/name-chain-daily.service.js';
import { draw, letterExhausted, pickStart, startsReady, warmStarts } from '../../src/modules/room/games/name-chain/name-chain.core.js';

// No names in other alphabets switched on: nothing is read from a database.
vi.mock('../../src/modules/wordgame-daily/wordgame-daily.shared.js', async (original) => ({ ...(await original<object>()), overlaysForStart: async () => ({ russianVersion: null, greekVersion: null }) }));

// Invented names: syllables put together by number. Every 50th man has a second record under another name.
const PARTS = ['ba', 'ko', 'ri', 'nu', 'te', 'lo', 'mi', 'sa', 'du', 've', 'zor', 'kin', 'pal', 'gest', 'hum'];
const word = (n: number) => { const w = PARTS[n % 15] + PARTS[Math.floor(n / 15) % 15] + PARTS[Math.floor(n / 225) % 15]; return w[0].toUpperCase() + w.slice(1); };
const rows = (n: number): UniversePlayer[] => Array.from({ length: n }, (_, i) => {
  const twin = i % 50 === 0 ? i + 1 : i % 50 === 1 ? i - 1 : null;
  const name = `${word(i * 7 + 3)} ${word(i * 13 + 5)}`;
  return { pid: `p-${i}`, name, game: name.split(' ')[1], fame: (i * 37) % 100, aliases: [], ...(twin === null ? {} : { records: [`p-${Math.min(i, twin)}`, `p-${Math.max(i, twin)}`] }) } as UniversePlayer;
});

describe('name chain: starting names worked out before anybody plays', () => {
  it('gives the same names as working them out at once', async () => {
    const [cold, warm] = [buildUniverse('r', rows(3_000)), buildUniverse('r', rows(3_000))];
    await warmStarts(warm);
    expect(startsReady(warm)).toBe(true);
    for (const bucket of [0, 1] as const) {
      const used = new Set<string>();
      for (let i = 0; i < 300; i += 1) {
        const pid = pickStart(cold, used, bucket, draw(9, i));
        expect(pickStart(warm, used, bucket, draw(9, i))).toBe(pid);
        used.add(pid!);
      }
      for (const letter of cold.alphabet) expect(letterExhausted(warm, used, letter)).toBe(letterExhausted(cold, used, letter));
    }
  });

  it('does the same for names in another alphabet, and only once for many callers', async () => {
    const greek = ['Αβα', 'Βοκα', 'Κορι', 'Ανου', 'Ιτελ', 'Λομα'];
    const make = () => {
      const latin = buildUniverse('r', rows(600));
      const index = buildGreekIndex('g', rows(600).map((p, i) => ({ ...p, name: greek[i % 6], game: greek[i % 6] })));
      return judgingUniverse(latin, null, 'greek', overlayView(latin, index));
    };
    const [cold, warm] = [make(), make()];
    const first = warmStarts(warm);
    expect(warmStarts(warm)).toBe(first);
    await first;
    for (let i = 0; i < 100; i += 1) expect(pickStart(warm, new Set(), 0, draw(3, i))).toBe(pickStart(cold, new Set(), 0, draw(3, i)));
  });

  it('lets others run in between', async () => {
    const universe = buildUniverse('r', rows(2_000));
    // Each look at a footballer takes a moment, so all of it together takes far longer than one slice.
    const wait = () => { const end = performance.now() + 0.05; while (performance.now() < end); };
    const slow = { ...universe, player: (pid: string) => { wait(); return universe.player(pid); } };
    let ticks = 0;
    const timer = setInterval(() => { ticks += 1; }, 1);
    await warmStarts(slow);
    clearInterval(timer);
    expect(ticks).toBeGreaterThan(5);
  });

  it('pauses also when no single letter is long', async () => {
    const universe = buildUniverse('r', rows(100));
    const wait = () => { const end = performance.now() + 0.25; while (performance.now() < end); };
    const slow = { ...universe, alphabet: universe.alphabet, player: (pid: string) => { wait(); return universe.player(pid); } };
    let ticks = 0;
    const timer = setInterval(() => { ticks += 1; }, 1);
    await warmStarts(slow);
    clearInterval(timer);
    expect(Math.max(...universe.alphabet.map((letter) => universe.starting(letter).length)) * 0.5).toBeLessThan(15);
    expect(ticks).toBeGreaterThan(2);
  });

  it('prepares today\'s release for every set of letters, and does nothing when all is ready', async () => {
    const day = { day: '2026-01-01', number: 1, contentVersion: 1, release: 'r', seed: 1, universe: buildUniverse('r', rows(500)) };
    const days = async () => new Map([['2025-12-31', { ...day, universe: buildUniverse('old', rows(10)) }], ['2026-01-01', day]]);
    expect(startsReady(day.universe)).toBe(false);
    expect(await prepareStarts(days, new Date('2026-01-01T12:00:00Z'))).toBe(1);
    expect(startsReady(day.universe)).toBe(true);
    expect(await prepareStarts(days, new Date('2026-01-01T12:00:00Z'))).toBe(0);
    // A list loaded anew is another one.
    day.universe = buildUniverse('r', rows(500));
    expect(await prepareStarts(days, new Date('2026-01-01T12:00:00Z'))).toBe(1);
    expect(await prepareStarts(async () => new Map())).toBe(0);
  });
});
