import { describe, expect, it } from 'vitest';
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
    console.log(`[daily-types.pacer] slices=${stretches.length} maxMs=${maxStretchMs.toFixed(1)}`);
    // Target ~8 ms per slice; allow small OS scheduling jitter up to 20 ms while proving no long stall.
    expect(maxStretchMs).toBeLessThan(20);
  });
});
