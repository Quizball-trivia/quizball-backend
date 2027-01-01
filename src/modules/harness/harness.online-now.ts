import { logger } from '../../core/logger.js';
import { countActivities, ONLINE_USERS_KEY, type ActivityCounts } from '../../realtime/friend-presence.js';
import { getRedisClient } from '../../realtime/redis.js';
import { GAMES } from './harness.games.js';

// "Online now" on the HQ home page. The total is one Redis read, so it can be asked every few seconds. What those
// people are doing comes from the game database: worked out at most every 30 seconds and shared by every server.
// A solo daily game runs in the browser with nothing live behind it, so its player counts as online, not as playing.

const ACTIVITY_KEY = 'hq:online-now:activity';
const ACTIVITY_MS = 30_000;
/** Older than this it is no longer "now": better no split than a stale one. */
const ACTIVITY_DEAD_MS = 120_000;

export interface OnlineActivity extends Omit<ActivityCounts, 'games'> {
  at: string;
  /** Most players first. */
  games: Array<{ name: string; players: number }>;
}
export interface OnlineNow {
  at: string;
  /** Null when it could not be counted: never a false zero. */
  online: number | null;
  activity: OnlineActivity | null;
}

const MODE_KEYS: Record<string, string> = {
  ranked_sim: 'ranked',
  friendly_possession: 'friendly',
  friendly_party_quiz: 'party-quiz',
  duel: 'duels',
};

/** The name HQ uses for a game, from the key the live tables hold. */
export function liveGameName(key: string): string {
  if (!key) return 'Other';
  const hqKey = MODE_KEYS[key] ?? key.replace(/_/g, '-');
  const game = GAMES.find((g) => g.key === hqKey) ?? GAMES.find((g) => g.modes?.includes(`room_${key}`));
  if (game) return game.name;
  const words = key.replace(/_/g, ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export function shapeActivity(counts: ActivityCounts, at: number): OnlineActivity {
  const byName = new Map<string, number>();
  for (const [key, players] of Object.entries(counts.games)) {
    const name = liveGameName(key);
    byName.set(name, (byName.get(name) ?? 0) + players);
  }
  return {
    at: new Date(at).toISOString(),
    playing: counts.playing,
    searching: counts.searching,
    waiting: counts.waiting,
    games: [...byName].map(([name, players]) => ({ name, players })).sort((a, b) => b.players - a.players || a.name.localeCompare(b.name)),
  };
}

let refreshing: Promise<OnlineActivity | null> | null = null;
let failedAt = 0;

async function refresh(): Promise<OnlineActivity | null> {
  const redis = getRedisClient();
  if (!redis?.isReady) return null;
  const at = Date.now();
  const activity = shapeActivity(await countActivities(await redis.sMembers(ONLINE_USERS_KEY)), at);
  await redis.set(ACTIVITY_KEY, JSON.stringify(activity), { PX: ACTIVITY_DEAD_MS });
  return activity;
}

async function currentActivity(): Promise<OnlineActivity | null> {
  const redis = getRedisClient();
  if (!redis?.isReady) return null;
  const stored = await redis.get(ACTIVITY_KEY);
  const last = stored ? (JSON.parse(stored) as OnlineActivity) : null;
  if (last && Date.now() - Date.parse(last.at) < ACTIVITY_MS) return last;
  // After a failure the database gets the same 30 seconds of rest.
  if (!refreshing && Date.now() - failedAt < ACTIVITY_MS) return last;
  refreshing ??= refresh()
    .catch((err) => {
      failedAt = Date.now();
      logger.warn({ err }, 'hq: could not count what online players are doing');
      return null;
    })
    .finally(() => { refreshing = null; });
  return (await refreshing) ?? last;
}

export const onlineNow = {
  async read(): Promise<OnlineNow> {
    const redis = getRedisClient();
    const soft = (what: string) => (err: unknown) => {
      logger.warn({ err }, `hq: could not read ${what}`);
      return null;
    };
    const [online, activity] = await Promise.all([
      redis?.isReady ? redis.sCard(ONLINE_USERS_KEY).catch(soft('the online count')) : null,
      currentActivity().catch(soft('the online activity')),
    ]);
    return { at: new Date().toISOString(), online, activity: online === null ? null : activity };
  },
};
