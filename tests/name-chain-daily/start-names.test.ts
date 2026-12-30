import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildGreekIndex, buildUniverse, type ScopableIndex, type Universe, type UniversePlayer } from '../../src/modules/footballers/footballers.universe.js';
import { judgingUniverse, overlayView } from '../../src/modules/footballers/footballers.overlay.js';
import { newState } from '../../src/modules/name-chain-daily/name-chain-daily.rules.js';
import { frozenUniverse } from '../../src/modules/wordgame-daily/wordgame-daily.shared.js';
import { footballersService } from '../../src/modules/footballers/footballers.service.js';
import { prepareStarts } from '../../src/modules/name-chain-daily/name-chain-daily.service.js';
import { draw, letterExhausted, pickStart, startsReady, warmStarts } from '../../src/modules/room/games/name-chain/name-chain.core.js';

let version: string | null = null;
let arabicVersion: string | null = null;
let index: ScopableIndex | undefined;
vi.mock('../../src/modules/footballers/footballers.greek.js', async (original) => ({
  ...(await original<object>()), knownActiveGreekVersion: () => version, heldGreekIndex: (v: string) => (v === version ? index : undefined), peekGreekIndex: (v: string) => (v === version ? index : undefined),
}));
vi.mock('../../src/modules/footballers/footballers.arabic.js', async (original) => ({
  ...(await original<object>()), knownActiveArabicVersion: () => arabicVersion, peekArabicIndex: () => undefined,
}));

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

  describe('in the background', () => {
    let held: Array<Promise<Universe>> = [];
    vi.spyOn(footballersService, 'held').mockImplementation(() => held);
    const load = vi.spyOn(footballersService, 'universe');
    afterEach(() => { version = arabicVersion = null; index = undefined; });

    it('prepares what is held, once, and a list loaded anew again; it loads nothing', async () => {
      const universe = buildUniverse('r', rows(500));
      const failed = Promise.reject(new Error('release missing'));
      failed.catch(() => undefined); // whoever asked for it has heard
      held = [new Promise(() => undefined), failed, Promise.resolve(universe)];
      expect(await prepareStarts()).toBe(1);
      expect(startsReady(universe)).toBe(true);
      expect(await prepareStarts()).toBe(0);
      held = [Promise.resolve(buildUniverse('r', rows(500)))];
      expect(await prepareStarts()).toBe(1);
      expect(load).not.toHaveBeenCalled();
    });

    it('prepares the others while the Arabic names are not here', async () => {
      held = [Promise.resolve(buildUniverse('r', rows(300)))];
      arabicVersion = 'a-1';
      expect(await prepareStarts()).toBe(1);
    });

    it('prepares the very names a Greek run is judged with, and waits for names that are on their way', async () => {
      const universe = buildUniverse('r', rows(300));
      held = [Promise.resolve(universe)];
      version = 'g-1';
      expect(await prepareStarts()).toBe(0);
      index = buildGreekIndex('g-1', rows(300).map((p) => ({ ...p, name: 'Κορι', game: 'Κορι' })));
      expect(await prepareStarts()).toBe(2);
      const run = { ...newState(), oe: 'g-1', al: 'gr' as const };
      expect(startsReady(await frozenUniverse(universe, run, 'greek', false))).toBe(true);
      expect(startsReady(await frozenUniverse(universe, { oe: 'g-1' }, 'latin', false))).toBe(true);
    });
  });
});
