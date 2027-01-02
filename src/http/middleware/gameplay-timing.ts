import type { RequestHandler } from 'express';
import { getRequestContext, markGameplay } from '../../core/request-context.js';
import { logger } from '../../core/logger.js';
import { newGameKeys } from '../../modules/games/new-games.js';

// Only literal game names and actions. Never emit a raw URL, query, player or run ID.
const daily = /^\/api\/v1\/((?:buscaminas|tenable|darts501|name-chain|shared-player|ultimo|pistas|football-race|codenames\/words\/daily|codenames|minuto|conexiones|dato-falso|grid-daily|draft\/(?:classic|budget|knowledge|play\/free)|football-grid\/solo|squad-spin\/rounds)(?:\/(?:start|answer|tap|next|bank|spin|respin|pick|finish|academy|undo|pass|reveal|guess|open|flip|giveup|stop|choose|tie|continue|options|current|suggest|boards))?)\/?$/;
const newKeys: ReadonlySet<string> = new Set(newGameKeys);
function newDaily(path: string): string | undefined {
  const [, game, action] = /^\/api\/v1\/([a-z0-9-]+)\/([a-z-]{1,20})\/?$/.exec(path) ?? [];
  return game && action && newKeys.has(game) ? `${game}/${action}` : undefined;
}
function operation(path: string) {
  const challenge = /^\/api\/v1\/daily-challenges\/(moneyDrop|trueFalse|statSniper|missingXi)\/session\/?$/.exec(path);
  if (challenge) return `daily-session/${challenge[1]}`;
  if (path === '/api/v1/campaign-quizzes') return 'campaign-list';
  if (path.startsWith('/api/v1/campaign-quizzes/')) return 'campaign';
  const start = /^\/partner\/v1\/games\/(quiz-board|card-detective|fake-fact)\/start\/?$/.exec(path);
  if (start) return `partner/${start[1]}/start`;
  if (path.startsWith('/partner/v1/games/')) return 'partner-game';
  return daily.exec(path)?.[1] ?? newDaily(path);
}

// Separate budgets so moderate delays cannot drown out multi-second stalls.
let windowStart = 0;
let moderate = 0;
let severe = 0;
function hasBudget(now: number, ms: number) {
  if (now - windowStart >= 60_000) {
    windowStart = now;
    moderate = severe = 0;
  }
  return ms >= 1000 ? ++severe <= 30 : ++moderate <= 30;
}

export const observeGameplay: RequestHandler = (req, res, next) => {
  const name = operation(req.path);
  const ctx = getRequestContext();
  if (!name || !ctx || (req.method !== 'POST' && req.method !== 'GET')) return next();
  const start = performance.now();
  const offsets: Record<string, number> = {};
  ctx.gameplay = { start, offsets };
  const edge = req.get('x-railway-request-id');
  req.once('end', () => { offsets.bodyEnd = Math.round(performance.now() - start); });
  const done = () => {
    res.off('finish', done);
    res.off('close', done);
    ctx.gameplay = undefined;
    const now = performance.now();
    const elapsedMs = Math.round(now - start);
    if (elapsedMs < 400 || !hasBudget(now, elapsedMs)) return;
    try {
      logger.info({
        request_id: undefined, // the application correlation ID can be supplied by the client
        edgeId: edge && /^[\w-]{10,64}$/.test(edge) ? edge : undefined,
        replica: process.env.RAILWAY_REPLICA_ID?.slice(0, 8),
        operation: name, method: req.method, elapsedMs, offsets,
        status: res.headersSent ? res.statusCode : undefined, aborted: !res.writableFinished,
      }, 'Gameplay latency');
    } catch { /* Observability must not interrupt a response. */ }
  };
  res.once('finish', done);
  res.once('close', done);
  next();
};

export const gameplayParsed: RequestHandler = (_req, _res, next) => {
  markGameplay('parsed');
  next();
};
