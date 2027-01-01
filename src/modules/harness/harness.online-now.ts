import { logger } from '../../core/logger.js';
import { countActivities, ONLINE_USERS_KEY, type ActivityCounts } from '../../realtime/friend-presence.js';
import { acquireLock, releaseLock } from '../../realtime/locks.js';
import { getRedisClient } from '../../realtime/redis.js';
import { GAMES } from './harness.games.js';

// "Online now" on the HQ home page. The total is one Redis read, so it can be asked every few seconds. What those
// people are doing comes from the game database: worked out at most every 30 seconds and shared by every server.
// A solo daily game runs in the browser with nothing live behind it, so its player counts as online, not as playing.

const ACTIVITY_KEY = 'hq:online-now:activity';
const REFRESH_LOCK = 'hq:online-now:refresh';
const ACTIVITY_MS = 30_000;
const WAIT_MS = 1_500;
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

// Written only while the lock is still ours: after that another server may have a newer count in there.
const PUBLISH_SCRIPT = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[2], ARGV[2], 'PX', ARGV[3])
return 1
`;

const fresh = (activity: OnlineActivity | null) => !!activity && Date.now() - Date.parse(activity.at) < ACTIVITY_MS;

async function stored(): Promise<OnlineActivity | null> {
  const text = await getRedisClient()?.get(ACTIVITY_KEY);
  return text ? (JSON.parse(text) as OnlineActivity) : null;
}

/** One server counts for all of them. A failed count keeps the lock, so the database rests until it runs out. */
async function refresh(): Promise<OnlineActivity | null> {
  const redis = getRedisClient();
  if (!redis?.isReady) return null;
  const lock = await acquireLock(REFRESH_LOCK, ACTIVITY_MS);
  if (!lock.acquired) return null;
  // Another server may have finished between our read and the lock.
  let activity = await stored();
  if (!fresh(activity)) {
    const at = Date.now();
    activity = shapeActivity(await countActivities(await redis.sMembers(ONLINE_USERS_KEY)), at);
    const published = await redis.eval(PUBLISH_SCRIPT, {
      keys: [REFRESH_LOCK, ACTIVITY_KEY],
      arguments: [lock.token!, JSON.stringify(activity), String(ACTIVITY_DEAD_MS)],
    });
    if (!published) throw new Error('The count came too late');
  }
  await releaseLock(REFRESH_LOCK, lock.token!).catch(() => undefined);
  return activity;
}

async function currentActivity(): Promise<OnlineActivity | null> {
  const last = await stored();
  if (fresh(last)) return last;
  refreshing ??= refresh()
    .catch((err) => {
      logger.warn({ err }, 'hq: could not count what online players are doing');
      return null;
    })
    .finally(() => { refreshing = null; });
  // The total never waits long for the split: a slow count is there for the next question, five seconds later.
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<null>((resolve) => { timer = setTimeout(resolve, WAIT_MS, null); });
  const next = await Promise.race([refreshing, late]).finally(() => clearTimeout(timer));
  return next ?? last;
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
      (redis?.isReady ? currentActivity() : Promise.resolve(null)).catch(soft('the online activity')),
    ]);
    return { at: new Date().toISOString(), online, activity: online === null ? null : activity };
  },
};
