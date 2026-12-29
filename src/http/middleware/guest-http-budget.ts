import type { NewGameKey } from '../../modules/games/new-games.js';
import type { Request, RequestHandler } from 'express';
import { config } from '../../core/config.js';
import { AppError, ErrorCode, RateLimitError } from '../../core/errors.js';
import { getRedisClient } from '../../realtime/redis.js';

export const requireGuestHttpEnabled: RequestHandler = (_req, _res, next) => {
  next(config.GUEST_HTTP_ENABLED ? undefined : new AppError('Guest play is temporarily unavailable', 503));
};

// One counter and expiry operation, shared by all replicas and surviving their
// restarts. If Redis is unavailable, no guest identity or game write proceeds.
const increment = `local count = redis.call('INCR', KEYS[1])
if count == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end
return count`;

export function guestHttpBudget(
  name: 'football-draft-address' | 'football-draft' | 'mint' | 'standings' | 'play-popularity' | 'zone-categories' | 'stat-sniper-board' | 'ip' | 'principal' | 'buscaminas-address' | 'buscaminas' | 'pistas-address' | 'pistas' | 'ultimo-address' | 'ultimo' | 'minuto-address' | 'minuto' | 'shared-player-address' | 'shared-player' | 'name-chain-address' | 'name-chain' | 'grid-daily-address' | 'grid-daily' | 'football-race-address' | 'football-race' | 'ggt-address' | 'ggt-start-address' | 'ggt' | 'tenable-address' | 'tenable' | 'codenames-address' | 'codenames' | 'codenames-words-address' | 'dato-falso-address' | 'dato-falso' | 'conexiones-address' | 'conexiones' | 'darts501-address' | 'darts501' | 'sky-shot-address' | 'sky-shot' | 'practice-questions-address' | 'reports-address' | 'reports' | 'invite-room' | NewGameKey | `${NewGameKey}-address`,
  limit: number,
  subject: (req: Request) => string,
  /**
   * What to do when the counter cannot be reached. 'refuse' (the default) for anything that writes or costs;
   * 'allow' only for a read that is already served from a copy the replica holds, where refusing would hide
   * that copy for no protection.
   */
  whenUncounted: 'refuse' | 'allow' = 'refuse',
): RequestHandler {
  const uncounted = (next: (error?: unknown) => void): void => {
    if (whenUncounted === 'allow') next();
    else next(new AppError('Guest play is temporarily unavailable', 503, ErrorCode.EXTERNAL_SERVICE_ERROR));
  };
  return async (req, res, next) => {
    const redis = getRedisClient();
    // A reconnecting client is still open but queues commands: a read with a copy to serve does not wait on it.
    if (!redis?.isOpen || (whenUncounted === 'allow' && !redis.isReady)) {
      uncounted(next);
      return;
    }
    const windowSeconds = 3600;
    const now = Date.now();
    const bucket = Math.floor(now / (windowSeconds * 1000));
    const resetSeconds = windowSeconds - Math.floor(now / 1000) % windowSeconds;
    try {
      const count = Number(await redis.eval(increment, {
        keys: [`guest:http:${name}:${subject(req)}:${bucket}`],
        arguments: [String(windowSeconds + 5)],
      }));
      if (!Number.isSafeInteger(count) || count < 1) throw new Error('Invalid guest budget response');
      res.setHeader('RateLimit-Limit', String(limit));
      res.setHeader('RateLimit-Remaining', String(Math.max(0, limit - count)));
      res.setHeader('RateLimit-Reset', String(resetSeconds));
      if (count > limit) {
        res.setHeader('Retry-After', String(resetSeconds));
        next(new RateLimitError());
      } else next();
    } catch {
      uncounted(next);
    }
  };
}
