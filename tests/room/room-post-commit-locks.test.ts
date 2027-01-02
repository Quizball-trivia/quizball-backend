import { beforeEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';

const events = vi.hoisted(() => ({
  log: [] as string[],
  mainTxOpen: false,
  blockProjection: false,
  projectionStarted: null as (() => void) | null,
  releaseProjection: null as (() => void) | null,
  failProjection: false,
  rollbackMainTx: false,
  retryMainTxOnce: false,
  badgeFactsReturnNull: false,
  throwInEngineProjection: false,
}));

const repo = vi.hoisted(() => ({
  withTx: vi.fn(async (fn: (tx: any) => Promise<any>) => {
    const isMain = !events.mainTxOpen && events.log.length === 0;
    const runAttempt = async (): Promise<any> => {
      if (isMain) {
        events.mainTxOpen = true;
        events.log.push('mainTx:start');
      } else {
        events.log.push('projTx:start');
      }
      const tx: any = {
        savepoint: async (spFn: (sp: any) => Promise<any>) => spFn(tx),
      };
      try {
        const out = await fn(tx);
        if (isMain && events.retryMainTxOnce) {
          events.retryMainTxOnce = false;
          events.mainTxOpen = false;
          events.log.push('mainTx:retry');
          return runAttempt();
        }
        if (isMain && events.rollbackMainTx) throw new Error('main tx rollback');
        if (isMain) {
          events.mainTxOpen = false;
          events.log.push('mainTx:commit');
        } else {
          events.log.push('projTx:commit');
        }
        return out;
      } catch (err) {
        if (isMain) {
          events.mainTxOpen = false;
          events.log.push('mainTx:rollback');
        } else {
          events.log.push('projTx:rollback');
        }
        throw err;
      }
    };
    return runAttempt();
  }),
  getMatch: vi.fn(),
  lockMatch: vi.fn(),
  seats: vi.fn(),
  findCommand: vi.fn(async () => null),
  insertCommand: vi.fn(async () => undefined),
  finish: vi.fn(async () => { events.log.push('roomRepo.finish'); }),
  saveState: vi.fn(),
  getContent: vi.fn(async () => ({ items: [] })),
  deactivate: vi.fn(async () => undefined),
  bumpPresence: vi.fn(async () => undefined),
}));

const projections = vi.hoisted(() => ({
  categoryStats: vi.fn(async () => {
    events.log.push(`recordCategoryStats:mainTxOpen=${events.mainTxOpen}`);
    if (events.failProjection) throw new Error('category stats boom');
    return true;
  }),
  itemAnswers: vi.fn(async () => {
    events.log.push(`recordItemAnswers:mainTxOpen=${events.mainTxOpen}`);
    if (events.blockProjection) {
      await new Promise<void>((resolve) => {
        events.releaseProjection = resolve;
        events.projectionStarted?.();
      });
    }
    if (events.failProjection) throw new Error('item crowd boom');
  }),
  badgeFacts: vi.fn(async (_tx: any, _matchId: string, _seats: any, facts: any) => {
    events.log.push(`recordRoomBadgeFacts:mainTxOpen=${events.mainTxOpen}:null=${facts === null}`);
    if (events.failProjection) throw new Error('badge facts boom');
    return [];
  }),
}));

const mockEngine = vi.hoisted(() => ({
  game: 'zone_match',
  version: 1,
  commandSchema: { safeParse: (raw: unknown) => ({ success: true, data: raw }) },
  parseContent: (c: unknown) => c,
  tick: (s: any, _c: any, nowMs: number) => (s.deadline <= nowMs ? { phase: 'done', deadline: Infinity, status: ['playing', 'playing'] } : s),
  apply: () => ({ state: { phase: 'done', deadline: Infinity, status: ['playing', 'playing'] } }),
  terminal: (s: any) => (s.phase === 'done' ? 'completed' : null),
  standings: () => [{ seat: 0, points: 10, roundWins: 1, place: 1 }, { seat: 1, points: 5, roundWins: 0, place: 2 }],
  categoryStats: () => {
    if (events.throwInEngineProjection) throw new Error('engine categoryStats threw');
    return [{ seat: 0, categoryId: 'c1', answered: 5, correct: 4 }];
  },
  itemAnswers: () => {
    if (events.throwInEngineProjection) throw new Error('engine itemAnswers threw');
    return [{ seat: 0, itemId: 'i1', pick: 1 }];
  },
  badgeFacts: () => {
    if (events.throwInEngineProjection) throw new Error('engine badgeFacts threw');
    return events.badgeFactsReturnNull ? null : [{ seat: 0, perfect: false, comeback: false, specialist: [] }];
  },
}));

vi.mock('../../src/modules/room/room.repo.js', () => ({ roomRepo: repo }));
vi.mock('../../src/modules/room/room.registry.js', () => ({
  roomEngineFor: () => mockEngine,
  currentRoomEngine: () => mockEngine,
  isRoomGameEnabled: () => true,
  roomGameSeats: () => 6,
  ROOM_GAMES: ['zone_match'],
}));
vi.mock('../../src/modules/room/room.category-stats.js', () => ({
  recordCategoryStats: projections.categoryStats,
  categoryStatsRepo: { unrecorded: vi.fn(async () => []) },
}));
vi.mock('../../src/modules/room/room.item-crowd.js', () => ({
  recordItemAnswers: projections.itemAnswers,
}));
vi.mock('../../src/modules/badges/badges.facts.js', () => ({
  recordRoomBadgeFacts: projections.badgeFacts,
  badgeActivationTick: vi.fn(async () => undefined),
  unrecordedMatches: vi.fn(async () => []),
}));
vi.mock('../../src/modules/room/room.online.js', () => ({
  finishOnlineTable: vi.fn(async () => null),
  releaseTableBots: vi.fn(async () => undefined),
  onlineStartContext: vi.fn(async () => ({})),
  unpaidTables: vi.fn(async () => []),
}));
vi.mock('../../src/modules/room/room.rank.js', () => ({
  recordRoomOutcomeTx: vi.fn(async () => false),
}));
vi.mock('../../src/modules/room/room.waiting-answers.js', () => ({
  waitingAnswers: { any: vi.fn(async () => false) },
}));
vi.mock('../../src/modules/footballers/footballers.russian.js', async (original) => ({
  ...await original<typeof import('../../src/modules/footballers/footballers.russian.js')>(),
  activeRussianVersion: vi.fn(async () => null),
  russianIndex: vi.fn(),
}));
vi.mock('../../src/modules/footballers/footballers.greek.js', async (original) => ({
  ...await original<typeof import('../../src/modules/footballers/footballers.greek.js')>(),
  activeGreekVersion: vi.fn(async () => null),
  greekIndex: vi.fn(),
}));

import { roomService } from '../../src/modules/room/room.service.js';

function setupActiveMatch(matchId = 'rm-1', overdue = false) {
  const now = new Date('2026-12-29T10:00:00Z');
  const deadlineMs = overdue ? now.getTime() - 1_000 : now.getTime() + 30_000;
  const row = {
    id: matchId,
    game: 'zone_match',
    engine_version: 1,
    lobby_id: null,
    status: 'active',
    state: { phase: 'playing', deadline: deadlineMs, status: ['playing', 'playing'] },
    state_version: 2,
    phase_token: 1,
    phase_deadline_at: new Date(deadlineMs),
    result: null,
    has_content: true,
    now,
  };
  const seats = [
    { user_id: 'u1', slot: 0, seat: 0, admitted: true, active: true, connected: true, is_guest: false, is_ai: false, locale: 'en', ready_at: now, absence_deadline_at: null, absence_used_ms: 0, left_at: null, presence_gen: 1 },
    { user_id: 'u2', slot: 1, seat: 1, admitted: true, active: true, connected: true, is_guest: false, is_ai: false, locale: 'en', ready_at: now, absence_deadline_at: null, absence_used_ms: 0, left_at: null, presence_gen: 1 },
  ];
  repo.getMatch.mockResolvedValue(row);
  repo.lockMatch.mockResolvedValue(row);
  repo.seats.mockResolvedValue(seats);
}

beforeEach(() => {
  events.log.length = 0;
  events.mainTxOpen = false;
  events.blockProjection = false;
  events.projectionStarted = null;
  events.releaseProjection = null;
  events.failProjection = false;
  events.rollbackMainTx = false;
  events.retryMainTxOnce = false;
  events.badgeFactsReturnNull = false;
  events.throwInEngineProjection = false;
  vi.clearAllMocks();
});

describe('Room post-commit projection isolation', () => {
  it('P0: runs category stats, item crowd, and badge facts AFTER main FOR UPDATE transaction commits', async () => {
    setupActiveMatch('rm-post-1');
    events.blockProjection = true;
    const reachedItemCrowd = new Promise<void>((resolve) => { events.projectionStarted = resolve; });

    const pending = roomService.command('rm-post-1', 'u1', 'cmd-1', { answer: 1 });
    await reachedItemCrowd;

    expect(events.mainTxOpen).toBe(false);
    expect(events.log).toContain('mainTx:commit');
    expect(events.log).toContain('recordCategoryStats:mainTxOpen=false');
    expect(events.log).toContain('recordItemAnswers:mainTxOpen=false');

    events.releaseProjection?.();
    const out = await pending;
    expect(out.effects?.status).toBe('completed');
    expect(events.log).toContain('recordRoomBadgeFacts:mainTxOpen=false:null=false');
  });

  it('P0: deferPostCommit returns immediately on commit without waiting on blocked projections', async () => {
    setupActiveMatch('rm-defer');
    events.blockProjection = true;
    const reachedItemCrowd = new Promise<void>((resolve) => { events.projectionStarted = resolve; });

    const out = await roomService.command('rm-defer', 'u1', 'cmd-defer', { answer: 1 }, undefined, { deferPostCommit: true });
    expect(out.effects?.status).toBe('completed');
    expect(events.mainTxOpen).toBe(false);

    // Wait for background projection to reach the blocked item crowd step, then release and drain.
    await reachedItemCrowd;
    events.releaseProjection?.();
    await roomService.drainPostCommit();
    expect(projections.badgeFacts).toHaveBeenCalledTimes(1);
  });

  it('P0: main transaction rollback runs ZERO post-commit tasks', async () => {
    setupActiveMatch('rm-rollback');
    events.rollbackMainTx = true;

    await expect(roomService.command('rm-rollback', 'u1', 'cmd-2', { answer: 1 })).rejects.toThrow('main tx rollback');
    expect(projections.categoryStats).not.toHaveBeenCalled();
    expect(projections.itemAnswers).not.toHaveBeenCalled();
    expect(projections.badgeFacts).not.toHaveBeenCalled();
  });

  it('P0/P1: throwing engine projections never abort finishMatch, and null badgeFacts still records its receipt', async () => {
    setupActiveMatch('rm-throw-eng');
    events.throwInEngineProjection = true;

    const out = await roomService.command('rm-throw-eng', 'u1', 'cmd-3', { answer: 1 });
    expect(out.result.ok).toBe(true);
    expect(out.effects?.status).toBe('completed');
    expect(events.log).toContain('roomRepo.finish');
    expect(events.log).toContain('mainTx:commit');

    // Reset and verify null badgeFacts still invokes recordRoomBadgeFacts(..., null) to persist receipt.
    events.log.length = 0;
    events.throwInEngineProjection = false;
    events.badgeFactsReturnNull = true;
    setupActiveMatch('rm-null-badge');
    await roomService.command('rm-null-badge', 'u1', 'cmd-4', { answer: 1 });
    expect(events.log).toContain('recordRoomBadgeFacts:mainTxOpen=false:null=true');
  });

  it('P1: transaction retries run post-commit tasks exactly once, and expire() completion also isolates projections', async () => {
    setupActiveMatch('rm-retry');
    events.retryMainTxOnce = true;

    await roomService.command('rm-retry', 'u1', 'cmd-5', { answer: 1 });
    expect(projections.categoryStats).toHaveBeenCalledTimes(1);
    expect(projections.itemAnswers).toHaveBeenCalledTimes(1);
    expect(projections.badgeFacts).toHaveBeenCalledTimes(1);

    // Expire-triggered completion
    events.log.length = 0;
    vi.clearAllMocks();
    setupActiveMatch('rm-expire', true);
    const expired = await roomService.expire('rm-expire', 1);
    expect(expired?.status).toBe('completed');
    expect(events.log).toContain('mainTx:commit');
    expect(events.log).toContain('recordCategoryStats:mainTxOpen=false');
    expect(events.log).toContain('recordRoomBadgeFacts:mainTxOpen=false:null=false');
  });
});
