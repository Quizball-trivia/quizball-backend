import { describe, expect, it } from 'vitest';
import { LoadFirst } from '../../src/modules/daily/daily.service.js';
import { buildGreekIndex, buildUniverse, type UniversePlayer } from '../../src/modules/footballers/footballers.universe.js';
import { judgingUniverse, overlayView } from '../../src/modules/footballers/footballers.overlay.js';
import { dayForRun } from '../../src/modules/name-chain-daily/name-chain-daily.service.js';
import { newState } from '../../src/modules/name-chain-daily/name-chain-daily.rules.js';
import { startMatch } from '../../src/modules/room/games/name-chain/name-chain.engine.js';
import { nameChainRoomEngine } from '../../src/modules/room/games/name-chain/name-chain.room.js';
import { draw, letterExhausted, pickStart, startsReady, warmStarts } from '../../src/modules/room/games/name-chain/name-chain.core.js';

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

  it('under a move asks for them once, and the second try has them', async () => {
    const day = { day: '2026-01-01', number: 1, contentVersion: 1, release: 'r', seed: 1, universe: buildUniverse('r', rows(500)) };
    const missing = await dayForRun(day, newState()).catch((error: unknown) => error);
    expect(missing).toBeInstanceOf(LoadFirst);
    await (missing as LoadFirst).load();
    expect(await dayForRun(day, newState())).toBe(day);
  });

  it('never keeps a player on the clock waiting for them', async () => {
    const day = { day: '2026-01-01', number: 1, contentVersion: 1, release: 'r', seed: 1, universe: buildUniverse('r', rows(500)) };
    const playing = { ...newState(), open: true, dl: Date.now() + 5_000 };
    expect(await dayForRun(day, playing)).toBe(day);
    // Worked out behind the player's back all the same.
    await warmStarts(day.universe);
    expect(startsReady(day.universe)).toBe(true);
    const late = { ...day, universe: buildUniverse('r', rows(500)) };
    await expect(dayForRun(late, { ...playing, dl: Date.now() - 60_000 })).rejects.toBeInstanceOf(LoadFirst);
  });

  it('a room waits for them between rounds only', async () => {
    const pack = { release: 'r', seed: 1 };
    const at = async (phase: 'intro' | 'turn', tx?: never) => {
      const wait = () => { const end = performance.now() + 0.1; while (performance.now() < end); };
      const built = buildUniverse('r', rows(1_000));
      const universe = { ...built, player: (pid: string) => { wait(); return built.player(pid); } };
      await nameChainRoomEngine.hydrate!({ pack, universe } as never, { ...startMatch(2, 0), phase } as never, tx);
      return startsReady(universe);
    };
    expect(await at('intro')).toBe(true);
    expect(await at('turn')).toBe(false);
    expect(await at('intro', {} as never)).toBe(false);
  });
});
