import { NotFoundError } from '../../core/errors.js';
import { getOrLoadJson } from '../../core/json-cache.js';
import { getRedisClient } from '../../realtime/redis.js';
import { sql } from '../../db/index.js';
import { addDays, georgiaToday } from '../analytics-board/analytics-board.days.js';
import { readOnly, type Tx } from '../analytics-board/analytics-board.db.js';
import { appHealthRepo, MAX_ALERT_CRASHES, MAX_SESSION_PROBLEMS, MAX_SESSION_STEPS, type FacetRow, type GroupRow, type SessionDbRow } from './app-health.repo.js';
import type {
  Alerts, Group, GroupDetail, Groups, GroupsQuery, GroupStateBody, Overview, OverviewQuery, Session, SessionDetail, Sessions, SessionsQuery, Versions, VersionsQuery,
} from './app-health.schemas.js';
import { newestSeen } from './app-telemetry.versions.js';

const CACHE_SECONDS = 60;
/** A month is the heaviest read and moves the least. */
const cacheSeconds = (range: OverviewQuery['range']) => (range === '30d' ? 600 : CACHE_SECONDS);
const TIMEOUT_MS = 8_000;
const HOUR_MS = 60 * 60_000;
const MAX_FACETS = 5;
const STEPS_KEPT_MS = 45 * 24 * HOUR_MS;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CRASH_FREE_MIN = 98;
const CRASH_FREE_MIN_SESSIONS = 50;
/** Words from a phone, for a chat message: one line, and nothing the chat would turn into a link or a mention. */
export const plainWords = (text: string, max: number) =>
  [...text.replace(/[\s\p{C}]+/gu, ' ').trim()].slice(0, max).join('').replace(/([.:@/])(?=\S)/g, '$1\u200b');
/** Raised when a group's state changes, so the lists do not show the old one until the cache runs out. */
const REVISION_KEY = 'app-health:revision';

function read<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
  return readOnly(async (tx) => {
    await tx.unsafe(`SET LOCAL statement_timeout = ${TIMEOUT_MS}`);
    return fn(tx);
  }, { snapshot: true });
}

async function revision(): Promise<string> {
  try {
    const redis = getRedisClient();
    return (redis?.isOpen ? await redis.get(REVISION_KEY) : null) ?? '0';
  } catch {
    return '0';
  }
}

const startOfDay = (day: string) => new Date(`${day}T00:00:00+04:00`);

/** 24 h = the running hour and the 23 before it; 7 and 30 days = whole Georgia days, today included. */
export function windowOf(range: OverviewQuery['range'], now = new Date()): { from: Date; bucket: 'h' | 'd'; days: string[] } {
  const today = georgiaToday(now);
  if (range === '24h') return { from: new Date(Math.floor(now.getTime() / HOUR_MS) * HOUR_MS - 23 * HOUR_MS), bucket: 'h', days: [addDays(today, -1), today] };
  const n = range === '7d' ? 7 : 30;
  const days = Array.from({ length: n }, (_, i) => addDays(today, i - n + 1));
  return { from: startOfDay(days[0]!), bucket: 'd', days };
}

/** Rounded down: 99.96% must not read as "no crashes". */
function shareWithout(bad: number, all: number): number | null {
  return all === 0 ? null : Math.floor(((all - bad) * 1000) / all) / 10;
}

/** What a player feels most comes first; a screen with one crash outranks one with a few taps beside a button. */
const trouble = (s: { problems: number; angry: number; dead: number; requests: number }) => s.problems * 10 + s.angry * 3 + s.requests * 2 + s.dead;

function top(facets: FacetRow[], fingerprint: string, facet: FacetRow['facet']) {
  return facets.filter((f) => f.fingerprint === fingerprint && f.facet === facet && f.name).slice(0, MAX_FACETS).map((f) => ({ name: f.name!, count: f.count }));
}

const platformsLabel = (platforms: string[]) => (platforms.length > 1 ? 'Android and iPhone app' : platforms[0] === 'ios' ? 'iPhone app' : 'Android app');

function toGroup(row: GroupRow, facets: FacetRow[]): Group {
  return {
    fingerprint: row.fingerprint, state: row.state, stateAt: row.state_at?.toISOString() ?? null, kind: row.kind, fatal: row.fatal,
    name: row.name, message: row.message, count: row.count, players: row.players, firstSeen: row.first_seen.toISOString(),
    lastSeen: row.last_seen.toISOString(), platforms: top(facets, row.fingerprint, 'platform'), versions: top(facets, row.fingerprint, 'version'), phones: top(facets, row.fingerprint, 'phone'),
    screens: top(facets, row.fingerprint, 'screen'),
  };
}

function toSession(s: SessionDbRow): Session {
  return {
    id: s.id, install: s.install, userId: s.user_id, nickname: s.nickname, platform: s.platform, os: s.os, model: s.model, memoryMb: s.memory_mb,
    appVersion: s.app_version, build: s.build, update: s.update_id, locale: s.locale, graphics: s.graphics, test: s.test, country: s.country,
    startedAt: s.started_at.toISOString(), lastAt: s.last_at.toISOString(), screens: s.screens, taps: s.taps, deadTaps: s.dead_taps,
    angryTaps: s.angry_taps, events: s.events, problems: s.problems, crashed: s.crashed,
  };
}

export const appHealthService = {
  overview(q: OverviewQuery): Promise<Overview> {
    const now = new Date();
    const { from, bucket, days } = windowOf(q.range, now);
    const key = `app-health:overview:v2:${from.getTime()}:${JSON.stringify([q.range, q.platform, q.version, q.includeTest])}`;
    return getOrLoadJson(key, cacheSeconds(q.range), () => read(async (tx) => {
      const { totals, days: sessionDays, versions } = await appHealthRepo.sessionSummary(tx, from, q);
      const problemDays = await appHealthRepo.problemDays(tx, from, q);
      const screens = await appHealthRepo.screens(tx, bucket, from, q);
      const buttons = await appHealthRepo.buttons(tx, startOfDay(days[0]!), q);
      return {
        from: from.toISOString(), computedAt: now.toISOString(), sessions: totals.sessions, players: totals.players,
        sessionsWithCrash: totals.crashed, playersWithCrash: totals.crashed_players,
        crashFreeSessions: shareWithout(totals.crashed, totals.sessions), crashFreePlayers: shareWithout(totals.crashed_players, totals.players),
        averageSessionSeconds: totals.avg_seconds === null ? null : Math.round(totals.avg_seconds),
        days: days.map((day) => {
          const s = sessionDays.find((d) => d.name === day);
          return {
            day, sessions: s?.sessions ?? 0, sessionsWithCrash: s?.crashed ?? 0,
            problems: Object.fromEntries(problemDays.filter((p) => p.day === day).map((p) => [p.kind, p.count])),
          };
        }),
        worstScreens: screens.filter((s) => s.screen && trouble(s) > 0).sort((a, b) => trouble(b) - trouble(a) || (a.screen < b.screen ? -1 : 1)).slice(0, 12)
          .map((s) => ({ screen: s.screen, opens: s.opens, problems: s.problems, deadTaps: s.dead, angryTaps: s.angry, badRequests: s.requests })),
        topScreens: screens.filter((s) => s.screen && s.opens > 0).sort((a, b) => b.opens - a.opens || (a.screen < b.screen ? -1 : 1)).slice(0, 12)
          .map((s) => ({ screen: s.screen, opens: s.opens })),
        topButtons: buttons,
        versions: versions.map((v) => ({ version: v.name!, sessions: v.sessions, sessionsWithCrash: v.crashed })),
      };
    }));
  },

  versions(q: VersionsQuery): Promise<Versions> {
    const { from } = windowOf(q.range);
    const key = `app-health:versions:v1:${from.getTime()}:${JSON.stringify([q.range, q.platform, q.includeTest])}`;
    return getOrLoadJson(key, cacheSeconds(q.range), () => read(async (tx) => ({ versions: (await appHealthRepo.versions(tx, from, q)).map((v) => v.version) })));
  },

  async groups(q: GroupsQuery): Promise<Groups> {
    const { from } = windowOf(q.range);
    const key = `app-health:groups:v2:${await revision()}:${from.getTime()}:${JSON.stringify([q.range, q.platform, q.version, q.includeTest, q.state, q.limit, q.offset])}`;
    return getOrLoadJson(key, cacheSeconds(q.range), () => read(async (tx) => {
      const rows = await appHealthRepo.groups(tx, from, q);
      const facets = rows.length ? await appHealthRepo.facets(tx, rows.map((r) => r.fingerprint), from, q) : [];
      // A page past the end has no row to tell the total.
      const total = rows[0]?.total ?? (q.offset > 0 ? (await appHealthRepo.groups(tx, from, { ...q, limit: 1, offset: 0 }))[0]?.total : 0) ?? 0;
      return { total, groups: rows.map((r) => toGroup(r, facets)) };
    }));
  },

  group(fingerprint: string, includeTest: boolean): Promise<GroupDetail> {
    const { from, days } = windowOf('30d');
    return read(async (tx) => {
      const [row] = await appHealthRepo.group(tx, fingerprint, includeTest);
      if (!row) throw new NotFoundError('No such problem');
      const facets = await appHealthRepo.facets(tx, [fingerprint], null, { includeTest });
      const perDay = await appHealthRepo.groupDays(tx, fingerprint, from, includeTest);
      const occurrences = await appHealthRepo.occurrences(tx, fingerprint, includeTest);
      return {
        ...toGroup(row, facets),
        days: days.map((day) => ({ day, count: perDay.find((d) => d.day === day)?.count ?? 0 })),
        occurrences: occurrences.map((o) => ({
          id: o.id, at: o.happened_at.toISOString(), fatal: o.fatal, name: o.name, message: o.message, stack: o.stack, screen: o.screen,
          trail: o.trail as (string | number)[][], info: o.info, sessionId: o.session_id, sessionStartedAt: o.session_started_at?.toISOString() ?? null,
          install: o.install, userId: o.user_id, nickname: o.nickname, platform: o.platform, os: o.os, model: o.model, memoryMb: o.memory_mb,
          graphics: o.graphics, appVersion: o.app_version, build: o.build, update: o.update_id, test: o.test,
        })),
      };
    });
  },

  async setGroupState(fingerprint: string, next: GroupStateBody['state'], by: string): Promise<void> {
    const found = await sql.begin(async (raw) => {
      const tx = raw as unknown as Tx;
      await tx.unsafe(`SET LOCAL statement_timeout = ${TIMEOUT_MS}`);
      const fixedIn = next === 'fixed' ? newestSeen(await appHealthRepo.seenIn(tx, fingerprint)) : null;
      return appHealthRepo.setState(tx, fingerprint, next, by, fixedIn);
    });
    if (!found) throw new NotFoundError('No such problem');
    try {
      const redis = getRedisClient();
      if (redis?.isOpen) await redis.incr(REVISION_KEY);
    } catch { /* the lists catch up within a minute */ }
  },

  sessions(q: SessionsQuery): Promise<Sessions> {
    return read(async (tx) => {
      const userIds = !q.user ? null : UUID.test(q.user) ? [q.user] : await appHealthRepo.userIdsByNickname(tx, q.user);
      if (userIds?.length === 0) return { sessions: [], next: null };
      const sessions = (await appHealthRepo.sessions(tx, q, userIds)).map(toSession);
      const last = sessions.at(-1);
      return { sessions, next: last && sessions.length === q.limit ? { before: last.startedAt, beforeId: last.id } : null };
    });
  },

  session(id: string): Promise<SessionDetail> {
    return read(async (tx) => {
      const row = await appHealthRepo.session(tx, id);
      if (!row) throw new NotFoundError('No such session');
      const batches = await appHealthRepo.steps(tx, id);
      const problems = await appHealthRepo.sessionProblems(tx, id);
      const steps = batches.flatMap((b) => b.steps).slice(0, MAX_SESSION_STEPS).sort((a, b) => a[0] - b[0]);
      return {
        session: toSession(row), steps: steps as (string | number)[][],
        stepsExpired: Date.now() - row.started_at.getTime() > STEPS_KEPT_MS, stepsCut: batches[0]?.cut ?? false,
        problemsCut: problems.length > MAX_SESSION_PROBLEMS,
        problems: problems.slice(0, MAX_SESSION_PROBLEMS).map((p) => ({
          id: p.id, fingerprint: p.fingerprint, kind: p.kind, fatal: p.fatal, name: p.name, message: p.message, screen: p.screen,
          test: p.test, at: p.happened_at.toISOString(),
        })),
      };
    });
  },

  /** What a sender outside the backend should tell the team now. It sends each key once. */
  alerts(now = new Date()): Promise<Alerts> {
    return getOrLoadJson('app-health:alerts:v1', CACHE_SECONDS, () => read(async (tx) => {
      const crashes = await appHealthRepo.thirdPlayers(tx);
      const hour = await appHealthRepo.totals(tx, new Date(now.getTime() - HOUR_MS), { includeTest: false });
      const perPlatform = [];
      for (const platform of ['android', 'ios'] as const) {
        perPlatform.push({ platform, ...await appHealthRepo.totals(tx, new Date(now.getTime() - HOUR_MS), { includeTest: false, platform }) });
      }
      const crashFree = shareWithout(hour.crashed, hour.sessions);
      const alerts: Alerts['alerts'] = crashes.map((c) => ({
        key: `app-crash:${c.fingerprint}:${georgiaToday(c.reached_at)}`,
        type: 'new_crash' as const,
        text: `${platformsLabel(c.platforms)}: ${c.state === 'came_back' ? 'a fixed crash came back' : 'a new crash'} hit ${c.players} players. `
          + `${plainWords([c.name, c.message].filter(Boolean).join(': ') || c.kind.replace('_', ' '), 200)}. Screen ${plainWords(c.screen, 80) || 'unknown'}, version ${plainWords(c.app_version, 40)}.`,
      }));
      if (crashes.length >= MAX_ALERT_CRASHES) {
        alerts.push({ key: `app-crash-many:${georgiaToday(now)}`, type: 'new_crash', text: `App: ${MAX_ALERT_CRASHES} or more new crashes at once, some are not in these messages.` });
      }
      for (const p of perPlatform) {
        if (p.sessions < CRASH_FREE_MIN_SESSIONS || (p.sessions - p.crashed) * 100 >= CRASH_FREE_MIN * p.sessions) continue;
        alerts.push({
          key: `app-crash-free:${p.platform}:${georgiaToday(now)}`,
          type: 'crash_free_low',
          text: `${platformsLabel([p.platform])}: ${p.crashed} of ${p.sessions} sessions in the last hour ended in a crash (${shareWithout(p.crashed, p.sessions)}% without one, the line is ${CRASH_FREE_MIN}%).`,
        });
      }
      return { computedAt: now.toISOString(), alerts, lastHour: { sessions: hour.sessions, sessionsWithCrash: hour.crashed, crashFreeSessions: crashFree } };
    }));
  },
};
