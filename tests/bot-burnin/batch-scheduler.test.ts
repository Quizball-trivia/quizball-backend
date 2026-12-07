import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { parseBotModelParams } from '../../src/modules/bots/calibration/params-schema.js';
import { computeParticipantSettlement } from '../../src/modules/ranked/season-rp-formula.js';
import { buildBatchSchedule, offsetResolver, playDay, windowBounds, COHORT_DEPTH, type BatchBot, type Cohort } from '../../scripts/bot-burnin/batch-scheduler.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const params = parseBotModelParams(JSON.parse(readFileSync(path.join(here, 'fixtures/params.json'), 'utf8')));
const ladder = Array.from({ length: 101 }, (_, q) => Math.round(100 + q * q * 0.6));

// Santiago and New York change clocks inside the season (Sep 6, Nov 1), Santiago at local midnight inside a window:
// its 19:00–02:00 window loses an hour that night and must still close at 02:00.
const ZONES: [string, number, number][] = [
  ['America/Sao_Paulo', 18, 24], ['Europe/Madrid', 19, 25], ['Asia/Kolkata', 12, 22],
  ['America/Santiago', 23, 25], ['America/New_York', 19, 25], ['America/Santiago', 19, 26],
];
const COHORTS: Cohort[] = ['new', 'regular', 'veteran'];
const seasonStart = new Date('2026-07-21T00:00:00Z');
const seasonEnd = new Date('2026-12-06T00:00:00Z');

function makeBots(n: number): BatchBot[] {
  return Array.from({ length: n }, (_, i) => {
    const [tz, startHour, endHour] = ZONES[i % ZONES.length]!;
    const cohort = COHORTS[i % COHORTS.length]!;
    const joined = cohort === 'new' ? '2026-11-20' : cohort === 'regular' ? '2026-10-01' : '2026-08-01';
    return {
      userId: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
      nickname: `bot${i}`,
      baseSkill: -1 + (2 * ((i * 37) % n)) / n,
      dailyCap: 6 + (i % 5),
      cohort,
      joinedAt: new Date(`${joined}T15:00:00Z`),
      tz,
      startHour,
      endHour,
      sessionLength: [2, 5] as [number, number],
    };
  });
}

const bots = makeBots(150);
const plan = (ceilingRp = 16_000) => buildBatchSchedule({
  bots, params, seed: 11, seasonStart, seasonEnd, ceilingRp, ladder, categoryIds: ['c1', 'c2'], manifestHash: 'h',
});
const result = plan();
const byId = new Map(bots.map((b) => [b.userId, b]));
const localHour = (tz: string, at: Date) =>
  Number(new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', hourCycle: 'h23' }).format(at));

describe('batch burn-in plan', () => {
  it('refuses a calibration whose accuracy cap cannot produce live-shaped matches', () => {
    const capped = { ...params, clamps: { ...params.clamps, finalProbCap: 0 } };
    expect(() => buildBatchSchedule({
      bots, params: capped, seed: 11, seasonStart, seasonEnd, ceilingRp: 16_000, ladder, categoryIds: ['c1'], manifestHash: 'h',
    })).toThrow(/finalProbCap/);
  });

  it('is deterministic', () => {
    expect(plan().fixtures.map((f) => f.matchId)).toEqual(result.fixtures.map((f) => f.matchId));
    expect(result.fixtures.length).toBeGreaterThan(500);
  });

  it('is chronological, inside the season, and never before either bot joined', () => {
    for (let i = 0; i < result.fixtures.length; i++) {
      const f = result.fixtures[i]!;
      if (i > 0) expect(f.startedAt.getTime()).toBeGreaterThanOrEqual(result.fixtures[i - 1]!.startedAt.getTime());
      expect(f.endedAt.getTime()).toBeLessThanOrEqual(seasonEnd.getTime());
      for (const id of [f.botAUserId, f.botBUserId]) expect(f.startedAt.getTime()).toBeGreaterThan(byId.get(id)!.joinedAt.getTime());
      expect(f.botAUserId).not.toBe(f.botBUserId);
    }
  });

  it('never pairs a bot with one of either side\'s last five opponents', () => {
    const recent = new Map<string, string[]>();
    for (const f of result.fixtures) {
      const a = recent.get(f.botAUserId) ?? [];
      const b = recent.get(f.botBUserId) ?? [];
      expect(a.includes(f.botBUserId) || b.includes(f.botAUserId), `${f.botAUserId} vs ${f.botBUserId}`).toBe(false);
      recent.set(f.botAUserId, [f.botBUserId, ...a].slice(0, 5));
      recent.set(f.botBUserId, [f.botAUserId, ...b].slice(0, 5));
    }
  });

  it('puts every fixture inside both bots local windows', () => {
    for (const f of result.fixtures) {
      for (const id of [f.botAUserId, f.botBUserId]) {
        const b = byId.get(id)!;
        const inWindow = (at: Date) => {
          const h = localHour(b.tz, at);
          return b.endHour > 24 ? h >= b.startHour || h < b.endHour - 24 : h >= b.startHour && h < b.endHour;
        };
        const lastMinute = new Date(f.startedAt.getTime() + 7 * 60_000 - 1);
        expect(inWindow(f.startedAt), `${b.nickname} ${b.tz} ${f.startedAt.toISOString()}`).toBe(true);
        expect(inWindow(lastMinute), `${b.nickname} ${b.tz} ends ${lastMinute.toISOString()}`).toBe(true);
      }
    }
  });

  it('closes a window at its local end on the night clocks go forward', () => {
    // Santiago skips 00:00–01:00 on 2026-09-06: the 19:00–02:00 window opened on the 5th lasts six hours, not seven.
    const offset = offsetResolver();
    const w = { tz: 'America/Santiago', startHour: 19, endHour: 26 };
    const at = Date.parse('2026-09-06T05:30:00Z'); // 02:30 local, after the close
    const { start, end } = windowBounds(offset, w, playDay(offset, w, at));
    expect(new Date(start).toISOString()).toBe('2026-09-05T23:00:00.000Z');
    expect(new Date(end).toISOString()).toBe('2026-09-06T05:00:00.000Z');
    expect(at).toBeGreaterThan(end);
  });

  it('respects cohort depth and starts everyone unplaced at 450', () => {
    for (const o of result.outcomes) {
      expect(o.played).toBeLessThanOrEqual(COHORT_DEPTH[o.cohort][1]);
      if (o.played === 0) expect(o.rp).toBe(450);
      if (o.played < 3) expect(o.placementStatus).not.toBe('placed');
    }
  });

  it('projects exactly what the production settlement writes', () => {
    const state = new Map(bots.map((b) => [b.userId, {
      rp: 450, status: 'unplaced' as 'unplaced' | 'in_progress' | 'placed', played: 0, wins: 0, seed: null as number | null, streak: 0,
    }]));
    for (const f of result.fixtures) {
      const a = state.get(f.botAUserId)!;
      const b = state.get(f.botBUserId)!;
      const settle = (me: typeof a, opp: typeof a, isWin: boolean, margin: number) => computeParticipantSettlement({
        oldRp: me.rp, placementStatus: me.status, placementPlayed: me.played, placementWins: me.wins,
        placementSeedRp: me.seed, placementPerfSum: 0, placementPointsForSum: 0, placementPointsAgainstSum: 0,
        currentWinStreak: me.streak, placementRequired: 3, isWin, decision: f.decision, goalMargin: margin,
        opponentRp: opp.rp, opponentIsStronger: opp.rp > me.rp, isHumanForCoins: false,
      });
      const aWon = f.winnerUserId === f.botAUserId;
      const margin = f.scoreA.goals - f.scoreB.goals;
      const sa = settle(a, b, aWon, margin);
      const sb = settle(b, a, !aWon, -margin);
      expect(sa.newRp).toBe(f.projectedRpA);
      expect(sb.newRp).toBe(f.projectedRpB);
      for (const [s, r] of [[a, sa], [b, sb]] as const) {
        Object.assign(s, { rp: r.newRp, status: r.placementStatus, played: r.placementPlayed, wins: r.placementWins,
          seed: r.placementSeedRp, streak: r.currentWinStreak });
      }
    }
  });

  it('gives every bot that played a match in the final week', () => {
    const weekAgo = seasonEnd.getTime() - 7 * 24 * 60 * 60 * 1000;
    const stale = result.outcomes.filter((o) => o.played > 0 && o.lastPlayedAt!.getTime() < weekAgo);
    expect(stale.map((o) => `${o.nickname} ${o.lastPlayedAt!.toISOString()}`)).toEqual([]);
  });

  it('keeps every bot at or under the ceiling', () => {
    const low = plan(900);
    expect(Math.max(...low.outcomes.map((o) => o.rp))).toBeLessThanOrEqual(900);
  });
});
