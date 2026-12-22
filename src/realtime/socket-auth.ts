import { NATIVE_ORIGIN } from '../http/native-origin.js';
import { GUEST_TOKEN_SHAPE } from '../modules/guest/guest.service.js';
import { declaredGames } from './client-games.js';
import type { Socket } from 'socket.io';
import { guestCountry } from '../modules/guest/guest-country.js';
import { detectCountryFromHeaders } from '../core/geo.js';
import { getAuthProvider } from '../modules/auth/index.js';
import { GuestAuthProvider, getGuestAuthProvider } from '../modules/auth/guest-auth-provider.js';
import { config } from '../core/config.js';
import { allowGuestOperation } from '../modules/guest/guest-rate-limit.js';
import { bucketIp } from '../core/ip-bucket.js';
import { normalizeClientIp } from '../http/client-ip.js';
import { usersService } from '../modules/users/index.js';
import { logger } from '../core/logger.js';
import { withSpan } from '../core/tracing.js';
import type { AuthIdentity } from '../core/types.js';
import type { User as DbUser } from '../db/types.js';
import { getCachedUser } from '../modules/users/user-cache.js';
import { isPartnerToken } from '../modules/partners/partner-token.js';
import type { PartnerPrincipal } from '../modules/partners/partner-player-auth.js';
import { authenticatePartnerSocket } from '../modules/partners/games/ranked/ranked-realtime.js';
import { rememberCurrentCountry } from './session-country.js';
import { AppError } from '../core/errors.js';
import { DbOverloadedError } from '../db/index.js';
import { isPoolAuthenticationProtocolError } from '../db/connection-errors.js';

export interface SocketAuthData {
  user: DbUser;
  identity: AuthIdentity;
  currentCountry?: string | null;
  lobbyId?: string;
  /** Room games this tab can draw (handshake `auth.games`); see client-games.ts. */
  games?: string[];
  /** The client declares no games at all: the store app from before Auction 2.0, which can only draw the legacy auction. */
  legacyClient?: boolean;
  /** Counts this socket's Ready / Un-ready commands: one that waited for the room lock gives way to a later one. */
  lobbyReadySeq?: number;
  matchId?: string;
  gridMatchId?: string;
  /** The live duel this socket was seen in (connect or a duel:* event); disconnect bookkeeping keys off it. */
  duelMatchId?: string;
  /** The connect-time live-duel lookup has completed for this socket. */
  duelChecked?: boolean;
  /** The live room match this socket was seen in (connect or a room:* event). */
  roomMatchId?: string;
  /** The connect-time live-room lookup has completed for this socket. */
  roomChecked?: boolean;
  connectedAt?: number;
  /** A Freecroco player (partner access token): only the ranked events are allowed on this socket. */
  partner?: PartnerPrincipal;
  /** Set once the connect-time session check admitted this partner socket. */
  partnerAdmitted?: boolean;
  /** This server closed the connection to hand the player over before it stops: not a disconnect of theirs. */
  serverMove?: boolean;
  /** Set when the server moves a player: the ranked search they had then. */
  rankedSearchLeft?: Promise<string | null>;
  /** The match this tab has had on screen; the shared heartbeat only remembers a player's latest tab. */
  shownMatchId?: string;
  /** The rooms the socket was in when its connection ended; `rooms` is empty by the time that is handled. */
  roomsLeft?: string[];
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * Address bucket for the handshake budget. Same trust policy as the HTTP
 * limiter (http/client-ip.ts): only Railway's X-Real-IP outside local, never
 * X-Forwarded-For (caller-controlled, would let one host rotate the key).
 */
function socketClientIp(socket: Pick<Socket, 'handshake'>): string | undefined {
  if (config.NODE_ENV === 'local') return normalizeClientIp(socket.handshake.address);
  const realIp = socket.handshake.headers?.['x-real-ip'];
  return normalizeClientIp(Array.isArray(realIp) ? realIp[0] : realIp);
}

export function socketIpBucket(socket: Pick<Socket, 'handshake'>): string {
  return bucketIp(socketClientIp(socket));
}

function extractToken(socket: Socket): string | null {
  const authToken = socket.handshake.auth?.token;
  if (typeof authToken === 'string' && authToken.trim()) {
    return authToken;
  }
  const cookieHeader = socket.handshake.headers?.origin === NATIVE_ORIGIN ? undefined : socket.handshake.headers?.cookie;
  if (typeof cookieHeader === 'string') {
    const cookies = Object.fromEntries(
      cookieHeader.split(';').map((part) => {
        const [rawKey, ...rawValue] = part.trim().split('=');
        return [rawKey, safeDecode(rawValue.join('='))];
      })
    );
    const cookieToken = cookies.qb_access_token;
    if (typeof cookieToken === 'string' && cookieToken.trim()) {
      return cookieToken.trim();
    }
  }
  const header = socket.handshake.headers?.authorization;
  if (typeof header === 'string') {
    return header.replace(/^Bearer\s+/i, '').trim() || null;
  }
  return null;
}

/**
 * A refusal through `next(error)` is final for a socket.io client: it never tries again by itself, and the player sits
 * on "reconnecting" until a page reload. A closed connection it retries, always after about a second, so the growing
 * pause between attempts has to come from here: the more are waiting, the longer each one waits.
 */
let turnedAway = 0;
function sendAwayToRetry(socket: Socket, next: (err?: Error) => void): void {
  turnedAway += 1;
  setTimeout(() => {
    turnedAway -= 1;
    socket.conn.close();
    // The connection is closed, so no refusal is sent; socket.io only lets go of the waiting socket when this is called.
    next(new Error('Busy'));
  }, 2_000 + Math.random() * Math.min(25_000, 4_000 + turnedAway * 50)).unref?.();
}

export async function socketAuthMiddleware(
  socket: Socket,
  next: (err?: Error) => void
): Promise<void> {
  try {
    await withSpan('realtime.socket_auth', {
      'quizball.socket_id': socket.id,
    }, async (span) => {
      const token = extractToken(socket);
      if (!token) {
        span.setAttribute('quizball.auth_token_present', false);
        logger.warn({ socketId: socket.id }, 'Socket authentication missing token');
        next(new Error('Authentication required'));
        return;
      }

      span.setAttribute('quizball.auth_token_present', true);
      // Partner tokens never go to Supabase: a valid partner access token with a live session plays ranked only.
      if (isPartnerToken(token)) {
        let partnerAuth: Awaited<ReturnType<typeof authenticatePartnerSocket>>;
        try {
          partnerAuth = await authenticatePartnerSocket(token);
        } catch (error) {
          span.setAttribute('quizball.partner_refused', true);
          const refused = new Error('Authentication required');
          const reason = (error as { reason?: unknown }).reason;
          (refused as Error & { data?: unknown }).data = { code: 'PARTNER_SESSION_ENDED', reason: typeof reason === 'string' ? reason : 'expired' };
          next(refused);
          return;
        }
        span.setAttribute('quizball.partner', true);
        span.setAttribute('quizball.user_id', partnerAuth.user.id);
        const data: SocketAuthData = {
          user: partnerAuth.user,
          identity: { provider: 'partner', subject: partnerAuth.partner.playerId, claims: {} },
          currentCountry: null,
          partner: partnerAuth.partner,
        };
        socket.data = { ...(socket.data ?? {}), ...data };
        next();
        return;
      }
      // Guest tokens (64 hex, minted for the public pages) authenticate friend-room
      // play only. Drain order: provisioning off stops NEW guests and new rooms
      // (existing guests may finish); reconnect off refuses every guest socket.
      // The web resolves its principal over HTTP before the first handshake, so
      // reconnect must stay on for provisioning to be usable at all.
      const isGuestToken = GuestAuthProvider.handles(token);
      if (isGuestToken && !config.GUEST_LOBBIES_RECONNECT_ENABLED) {
        span.setAttribute('quizball.guest_refused', 'disabled');
        next(new Error('Authentication required'));
        return;
      }
      if (isGuestToken && !(await allowGuestOperation(`ip:${socketIpBucket(socket)}`, 'socket_admission'))) {
        span.setAttribute('quizball.guest_refused', 'rate_limited');
        next(new Error('Too many connections'));
        return;
      }
      const authProvider = isGuestToken ? getGuestAuthProvider() : getAuthProvider();
      const identity = await authProvider.verifyToken(token);
      const cached = await getCachedUser(identity.provider, identity.subject);
      // Only hit the bounded geo lookup when we
      // don't already know the user's country. On every socket RECONNECT for a
      // known user this used to fire unconditionally — under a reconnect storm
      // (e.g. token-refresh churn) that floods outbound geo fetches and holds
      // the auth path open, amplifying DB/pool pressure. The CF header path is
      // still instant; this just skips the network fallback when redundant.
      const detectedCountry = cached?.country
        ? null
        : isGuestToken
          ? guestCountry(socketClientIp(socket))
          : await detectCountryFromHeaders(socket.handshake.headers, socket.handshake.address, 'backfill');
      let user: DbUser;
      if (isGuestToken) {
        const guest = await usersService.getOrCreateGuest(identity, detectedCountry, {
          allowCreate: config.GUEST_LOBBIES_PROVISIONING_ENABLED,
        });
        user = guest.user;
        span.setAttribute('quizball.is_guest', true);
      } else {
        // A browser that played as a guest sends its guest token beside the account's: when this connection is the one
        // that creates the account, the guest session is linked in that same transaction (the sign-up record itself),
        // so its journey and its provisional ranks bind to the account's creation, not to a later request.
        const rawGuestToken = (socket.handshake.auth as { guestToken?: unknown } | undefined)?.guestToken;
        const guestToken = typeof rawGuestToken === 'string' && GUEST_TOKEN_SHAPE.test(rawGuestToken) ? rawGuestToken : undefined;
        user = await usersService.getOrCreateFromIdentity(identity, detectedCountry, guestToken ? { accountCreation: { guestToken } } : undefined);
      }
      // Partner staff are CMS principals, not players.
      if (user.role === 'partner_staff') {
        span.setAttribute('quizball.staff_refused', true);
        next(new Error('Authentication required'));
        return;
      }
      if (detectedCountry) {
        await rememberCurrentCountry(user.id, detectedCountry);
      }

      span.setAttribute('quizball.user_id', user.id);
      const data: SocketAuthData = {
        user,
        identity,
        currentCountry: detectedCountry ?? cached?.country ?? user.country ?? null,
        games: declaredGames(socket.handshake.auth?.games),
        legacyClient: !Array.isArray(socket.handshake.auth?.games),
      };
      socket.data = { ...(socket.data ?? {}), ...data };

      logger.debug({ userId: user.id, socketId: socket.id }, 'Socket authenticated');
      next();
    });
  } catch (error) {
    logger.warn(
      { error: error instanceof Error ? error.message : error, socketId: socket.id },
      'Socket authentication failed'
    );
    // Preserve the ban reason so the client can show the ACCOUNT BANNED screen
    // instead of a generic connection error. Everything else stays opaque.
    const reason =
      error instanceof AppError &&
      typeof error.details === 'object' &&
      error.details !== null &&
      (error.details as { reason?: unknown }).reason === 'banned'
        ? 'banned'
        : null;
    if (reason === 'banned') {
      const bannedError = new Error('Account is banned');
      (bannedError as Error & { data?: unknown }).data = { reason: 'banned' };
      next(bannedError);
      return;
    }
    // Busy, or the auth or database service is away: that says nothing about this token.
    if (error instanceof DbOverloadedError
      || (error instanceof AppError && error.statusCode >= 500)
      || isPoolAuthenticationProtocolError(error)) {
      sendAwayToRetry(socket, next);
      return;
    }
    next(new Error('Invalid token'));
  }
}
