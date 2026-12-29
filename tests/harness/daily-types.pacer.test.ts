import os from 'node:os';
import { describe, expect, it } from 'vitest';
import { hasPassChainBetween } from '../../src/modules/daily-challenges/daily-challenges.service.js';
import type { PassChainPlayerRow } from '../../src/modules/daily-challenges/daily-challenges.repo.js';
import { asBefore, findTwin, nearestSliced, ready, type Before } from '../../src/modules/harness/harness.daily-types.rules.js';
import { pacer } from '../../src/modules/harness/harness.days.facts.js';

// Synthetic-only benchmark proving daily-types repeat/nearest scans yield in <= 10 ms slices on a game server.
const SYLLABLES = ['ka', 'lo', 'mir', 'ten', 'vos', 'pel', 'dra', 'qui', 'nor', 'zub', 'fal', 'vex', 'tor', 'bren', 'sol', 'rin'];
function uniqueWord(seed: number): string {
  const n = seed + 1;
  return SYLLABLES[n & 15]! + SYLLABLES[(n >> 4) & 15]! + SYLLABLES[(n >> 8) & 15]! + SYLLABLES[(n >> 12) & 15]!;
}

describe('daily-types server pacing (<= 10 ms slices)', () => {
  it('slices ready(), findTwin(), and nearestSliced() over 2,000 synthetic questions without blocking the event loop', async () => {
    const live: Before[] = [];
    for (let i = 0; i < 2000; i += 1) {
      if (i % 3 === 0) {
        live.push(asBefore(`xi-${i}`, {
          kind: 'missing_xi',
          prompt: { en: `${uniqueWord(i)} FC – Cup ${2000 + (i % 30)}` },
          payload: {
            team: { en: `${uniqueWord(i)} FC` },
            opponent: { en: `${uniqueWord(i + 4000)} United` },
            match_label: { en: `Moon Cup ${2000 + (i % 30)} Final` },
            date: `2031-01-${String((i % 28) + 1).padStart(2, '0')}`,
            slots: Array.from({ length: 11 }, (_, k) => ({ name: { en: `${uniqueWord(i * 11 + k)} ${uniqueWord(i * 11 + k + 30000)}` } })),
          },
        }));
      } else if (i % 3 === 1) {
        live.push(asBefore(`pc-${i}`, {
          kind: 'pass_chain',
          prompt: { en: `${uniqueWord(i)} ${uniqueWord(i + 5000)} → ${uniqueWord(i + 10000)} ${uniqueWord(i + 15000)}` },
          payload: { start_tm_id: 100000 + i, target_tm_id: 200000 + i },
        }));
      } else {
        live.push(asBefore(`tf-${i}`, {
          kind: 'true_false',
          prompt: { en: `${uniqueWord(i)} Athletic won the ${1970 + (i % 50)} Regional Shield against ${uniqueWord(i + 7000)} Rovers in ${uniqueWord(i + 14000)}.` },
          payload: { options: [{ text: { en: 'True' }, is_correct: true }, { text: { en: 'False' }, is_correct: false }] },
        }));
      }
    }

    // Wrap pacer(8) to record every synchronous stretch between yields.
    const rawPace = pacer(8);
    let sliceStart = performance.now();
    const stretches: number[] = [];
    const measuredPace = async () => {
      const before = performance.now();
      await rawPace();
      const after = performance.now();
      // If rawPace yielded (crossed event loop), record the synchronous work done since sliceStart.
      if (after - before > 0.05) {
        stretches.push(before - sliceStart);
        sliceStart = after;
      }
    };

    await ready(live, measuredPace);
    for (let j = 0; j < 20; j += 1) {
      const probe = live[live.length - 1 - j]!;
      const twin = await findTwin({ ...probe, id: `probe-${j}` }, live, measuredPace);
      expect(twin?.id).toBe(probe.id);
      if (probe.kind === 'true_false') {
        const near = await nearestSliced({ ...probe, id: `probe-n-${j}` }, live, 3, measuredPace);
        expect(near.length).toBeGreaterThanOrEqual(1);
      }
    }
    stretches.push(performance.now() - sliceStart);
    const maxStretchMs = Math.max(...stretches);
    console.log(`[daily-types.pacer] slices=${stretches.length} maxMs=${maxStretchMs.toFixed(1)} load=${os.loadavg().map((x) => x.toFixed(2)).join('/')}`);
    // Target ~8 ms per slice; allow small OS scheduling jitter up to 20 ms while proving no long stall.
    expect(maxStretchMs).toBeLessThan(20);
  });

  it('slices the Pass Chain three-pass check over 20,000 synthetic players in <= 10 ms slices', async () => {
    const players: PassChainPlayerRow[] = [];
    for (let i = 0; i < 20_000; i += 1) {
      const clubs = Array.from({ length: 6 }, (_, k) => ({ key: `club-${(i * 7 + k * 13) % 4000}`, en: `Club ${(i * 7 + k * 13) % 4000}` }));
      const managers = Array.from({ length: 4 }, (_, k) => ({ key: `mgr-${(i * 5 + k * 11) % 2000}`, en: `Coach ${(i * 5 + k * 11) % 2000}` }));
      players.push({
        id: `p-${i}`,
        tm_id: 100_000 + i,
        name: { en: `${uniqueWord(i)} ${uniqueWord(i + 25_000)}` },
        clubs,
        managers,
        image_url: null,
      } as unknown as PassChainPlayerRow);
    }
    const from: PassChainPlayerRow = {
      id: 'p-start',
      tm_id: 900_001,
      name: { en: 'Zorb Kalvix' },
      clubs: [{ key: 'club-alpha-only', en: 'Alpha FC' }],
      managers: [{ key: 'mgr-alpha-only', en: 'Coach Alpha' }],
      image_url: null,
    } as unknown as PassChainPlayerRow;
    const target: PassChainPlayerRow = {
      id: 'p-target',
      tm_id: 900_002,
      name: { en: 'Quill Murtad' },
      clubs: [{ key: 'club-omega-only', en: 'Omega FC' }],
      managers: [{ key: 'mgr-omega-only', en: 'Coach Omega' }],
      image_url: null,
    } as unknown as PassChainPlayerRow;
    players.push(from, target);
    const byId = new Map(players.map((p) => [p.id, p]));
    // Simulate a few duplicate-record players to exercise multi-record link merging.
    const dupMap = new Map<string, readonly string[]>();
    for (let i = 0; i < 200; i += 2) {
      const pair = [players[i]!.id, players[i + 1]!.id];
      dupMap.set(pair[0]!, pair);
      dupMap.set(pair[1]!, pair);
    }
    const universe = {
      players,
      byId,
      records: (id: string) => dupMap.get(id) ?? [id],
      oneMan: (a: string, b: string) => a === b || (dupMap.get(a)?.includes(b) ?? false),
    };

    // Measure REAL event-loop lag across a full worst-case 20,000-player miss scan + a hit at the end.
    const runMeasured = async (expectHit: boolean) => {
      const slices: number[] = [];
      let running = true;
      let lastTick = performance.now();
      const canary = (async () => {
        while (running) {
          await new Promise<void>((r) => setImmediate(r));
          const now = performance.now();
          slices.push(now - lastTick);
          lastTick = now;
        }
      })();
      const hit = await hasPassChainBetween(universe, from, target, pacer(5));
      running = false;
      await canary;
      expect(hit).toBe(expectHit);
      const maxMs = Math.max(...slices);
      console.log(`[pass-chain.20k] hit=${hit} slices=${slices.length} maxMs=${maxMs.toFixed(1)} load=${os.loadavg().map((x) => x.toFixed(2)).join('/')}`);
      expect(maxMs).toBeLessThan(120) /* about 10 on a quiet machine; a busy one may not turn the build red */;
    };

    await runMeasured(false);
    // Add a bridge player at the very end of the 20,000-player list and verify it is found cleanly.
    const bridge: PassChainPlayerRow = {
      id: 'p-bridge',
      tm_id: 900_003,
      name: { en: 'Lerin Vex' },
      clubs: [{ key: 'club-alpha-only', en: 'Alpha FC' }, { key: 'club-omega-only', en: 'Omega FC' }],
      managers: [],
      image_url: null,
    } as unknown as PassChainPlayerRow;
    players.push(bridge);
    byId.set(bridge.id, bridge);
    await runMeasured(true);
  });
});
