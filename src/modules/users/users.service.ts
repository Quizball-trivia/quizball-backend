import type { User } from '../../db/types.js';
import { sql, type TransactionSql } from '../../db/index.js';
import { isPartnerOrStaff, isUnreleasedBot } from './account-kind.js';
import {
  isUserAccountInactive,
  isUserBanned,
  usersRepo,
  NICKNAME_COOLDOWN_DAYS,
  NICKNAME_FREE_CHANGES,
  type UpdateUserData,
} from './users.repo.js';
import { identitiesRepo } from './identities.repo.js';
import { AppError, AuthenticationError, BadRequestError, ConflictError, ErrorCode, NotFoundError } from '../../core/errors.js';
import type { AuthIdentity } from '../../core/types.js';
import { logger } from '../../core/logger.js';
import { tbilisiDay } from '../partner-stats/partner-days.js';
import { readPartnerSnapshot } from '../partner-stats/partner-totals.js';
import { getRequestId } from '../../core/request-context.js';
import { getCachedUser, invalidateByUserId, invalidateUser, setCachedUser, updateCachedUser } from './user-cache.js';
import { disconnectUserSockets } from '../../realtime/services/auth-realtime.service.js';
import { rankedRepo } from '../ranked/ranked.repo.js';
import { tierFromRp } from '../ranked/ranked.service.js';
import { statsService } from '../stats/stats.service.js';
import type {
  AdminProgressionResult,
  AdminSetProgressionBody,
  AdminUserListItem,
  AdminUsersListQuery,
  AdminUsersListResponse,
  PublicProfileData,
} from './users.schemas.js';
import type { Json } from '../../db/types.js';
import { progressionService } from '../progression/progression.service.js';
import type { RankedProfileResponse } from '../ranked/ranked.schemas.js';
import { friendsRepo } from '../friends/friends.repo.js';
import { storeRepo } from '../store/store.repo.js';
import { avatarMetadataSchema } from '../store/store.schemas.js';
import { isSeason3ItemsEnabled } from '../store/game-items.js';
import { notificationsService } from '../notifications/notifications.service.js';
import { config } from '../../core/config.js';
import {
  AVATAR_SLOTS,
  FREE_AVATAR_PART_IDS,
  parseStoredAvatarCustomization,
  type AvatarCustomization,
} from './avatar-customization.js';
import { findBannedNicknameTerm, isNicknameAllowed } from '../moderation/text-moderation.js';
import { trackAccountCreated } from '../../core/analytics.js';
import type { CampaignAttribution } from '../../core/campaign-attribution.js';
import { leaderboardClubs } from '../leaderboards/leaderboard-clubs.js';
import { invalidateAffiliationRanks } from '../leaderboards/rank-cache.js';
import type { BoardFilter } from '../leaderboards/board-filter.js';
import { normalizeSupportedCountryCode } from '../../core/country.js';
import { guestKitFor, guestNameCandidates } from '../guest/guest-identity.js';
import { profileItemsService } from '../profile-items/profile-items.service.js';
import { adminGameRanksOf, adminSetGameRanksInTx } from './admin-game-ranks.js';
import { ADMIN_LADDER_RP_MAX, ADMIN_RANK_GAMES, ADMIN_XP_MAX, type AdminRankGame } from './users.schemas.js';

interface UpdateProfileOptions {
  requesterRole?: string | null;
}

function resolveIdentityAuthMethod(identity: AuthIdentity): string {
  const appMetadata = identity.claims.app_metadata;
  if (appMetadata && typeof appMetadata === 'object') {
    const provider = (appMetadata as Record<string, unknown>).provider;
    if (typeof provider === 'string' && provider.trim()) return provider.toLowerCase();
  }
  return identity.email ? 'email' : identity.phoneNumber ? 'phone' : identity.provider;
}

export interface AccountDeletionStatus {
  deletionRequestedAt: string;
  pendingDeletionAt: string;
}

const PENDING_DELETION_DETAILS = { reason: 'pending_deletion' } as const;

function isPendingDeletionAccount(user: Pick<User, 'is_deleted' | 'deleted_at' | 'pending_deletion_at'>): boolean {
  return Boolean(user.pending_deletion_at && !user.deleted_at && !user.is_deleted);
}

function assertUserAccountActive(user: User): void {
  // Ban is checked first so a banned account always sees the ban screen, even if
  // it is also (e.g.) pending deletion. `reason: 'banned'` is the discriminator
  // the web client branches on to render the ACCOUNT BANNED screen.
  if (isUserBanned(user)) {
    throw new AuthenticationError('Account is banned', { reason: 'banned' });
  }
  if (isPendingDeletionAccount(user)) {
    throw new AuthenticationError('Account is scheduled for deletion', PENDING_DELETION_DETAILS);
  }
  if (isUserAccountInactive(user)) {
    throw new AuthenticationError('Account is no longer active', { reason: 'account_inactive' });
  }
}

function normalizeOptionalText(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : null;
}

export function assertNicknameAllowed(nickname: string, userId?: string): void {
  const match = findBannedNicknameTerm(nickname);
  if (!match) return;

  logger.warn(
    {
      userId,
      field: 'nickname',
      reason: match.reason,
      language: match.language,
    },
    'Blocked prohibited nickname'
  );
  throw new BadRequestError('Nickname is not allowed', {
    field: 'nickname',
    reason: 'prohibited_content',
  });
}

function isPgUniqueViolation(error: unknown): error is { code: string } {
  return typeof error === 'object' && error !== null && 'code' in error
    && (error as { code: unknown }).code === '23505';
}

/**
 * Apply a nickname change, classify it against the quota, and log it —
 * all in one transaction so a rename can never land unlogged.
 *
 * Uncounted (free) cases:
 *  - the one-shot onboarding naming pass (`onboarding_complete = false` and no
 *    'signup' row yet). Gated on an explicit marker rather than a row count,
 *    because an uncounted row never increments the counted total, which would
 *    otherwise leave EVERY pre-onboarding rename free.
 *  - case/whitespace-only edits (`nika` -> `NIKA`), so nobody burns a free
 *    change fixing their own capitalization.
 */
interface PreparedNicknameChange {
  params: {
    userId: string;
    oldNickname: string | null;
    newNickname: string;
    changedBy: 'signup' | 'user';
    counted: boolean;
  };
  isCaseOnly: boolean;
  isSignupPass: boolean;
}

/** Everything the rename needs to know, read before any transaction opens. */
async function prepareNicknameChange(
  id: string,
  currentUser: User,
  change: { from: string | null; to: string },
): Promise<PreparedNicknameChange> {
  const isCaseOnly =
    change.from !== null && change.from.toLowerCase() === change.to.toLowerCase();

  const isSignupPass =
    !currentUser.onboarding_complete && !(await usersRepo.hasConsumedSignupNaming(id));

  // Never publish an OAuth-derived real name (identity.name) as a previous
  // nickname. The quota still counts; there is simply nothing to show.
  const identityDerived = await usersRepo.getIdentityDerivedNickname(id);
  const publishableFrom =
    change.from && identityDerived && change.from.toLowerCase() === identityDerived.toLowerCase()
      ? null
      : change.from;

  return {
    params: {
      userId: id,
      oldNickname: publishableFrom,
      newNickname: change.to,
      changedBy: isSignupPass ? 'signup' : 'user',
      counted: !isSignupPass && !isCaseOnly,
    },
    isCaseOnly,
    isSignupPass,
  };
}

/** The rename quota refused inside a caller's transaction; reported after it rolls back. */
class NicknameQuotaRefusedError extends Error {}

async function nicknameCooldownError(id: string): Promise<AppError> {
  const quota = await usersRepo.getNicknameQuota(id);
  const remainingSeconds = quota.nextChangeAt
    ? Math.max(0, Math.ceil((Date.parse(quota.nextChangeAt) - Date.now()) / 1000))
    : 0;
  return new AppError(
    `You can change your nickname ${NICKNAME_FREE_CHANGES} times, then once every ${NICKNAME_COOLDOWN_DAYS} days.`,
    400,
    ErrorCode.NICKNAME_CHANGE_COOLDOWN,
    {
      field: 'nickname',
      changeCount: quota.countedChanges,
      nextAvailableAt: quota.nextChangeAt,
      remainingSeconds,
    }
  );
}

async function applyNicknameChange(
  id: string,
  currentUser: User,
  change: { from: string | null; to: string },
  prepared?: PreparedNicknameChange,
  tx?: TransactionSql
): Promise<User> {
  const { params, isCaseOnly, isSignupPass } = prepared ?? (await prepareNicknameChange(id, currentUser, change));
  const counted = params.counted;

  const updated = await usersRepo.changeNicknameInTx({ ...params, tx });

  if (!updated) {
    // Inside a caller's transaction no other connection may be used; the caller reports it.
    if (tx) throw new NicknameQuotaRefusedError();
    throw await nicknameCooldownError(id);
  }

  logger.info(
    { userId: id, counted, changedBy: isSignupPass ? 'signup' : 'user', caseOnly: isCaseOnly },
    'Nickname changed'
  );
  return updated;
}

async function confirmedPhoneTime(identity: AuthIdentity): Promise<string | null> {
  // A missing confirmation is not proof. A failed optional lookup must not block gameplay.
  try {
    const at = identity.resolvePhoneConfirmation
      ? await identity.resolvePhoneConfirmation()
      : identity.phoneVerifiedAt;
    return at && Number.isFinite(Date.parse(at)) ? at : null;
  } catch {
    logger.warn('Phone confirmation lookup failed, skipping phone update');
    return null;
  }
}

async function buildIdentityBackfill(
  user: User,
  identity: AuthIdentity,
  detectedCountry?: string | null,
): Promise<UpdateUserData> {
  const backfill: UpdateUserData = {};
  const phoneNumber = normalizeOptionalText(identity.phoneNumber);
  const detectedCountryCode = normalizeSupportedCountryCode(detectedCountry);
  if (!user.country && detectedCountryCode) {
    backfill.country = detectedCountryCode;
  }
  if (phoneNumber && (user.phone_number !== phoneNumber || !user.phone_verified_at)) {
    if (user.phone_number !== phoneNumber) {
      const existing = await usersRepo.getActiveByPhoneNumber(phoneNumber);
      if (existing && existing.id !== user.id) return backfill;
    }
    const verifiedAt = await confirmedPhoneTime(identity);
    if (verifiedAt) {
      backfill.expectedPhoneNumber = user.phone_number ?? null;
      backfill.phoneNumber = phoneNumber;
      backfill.phoneVerifiedAt = verifiedAt;
    }
  }
  return backfill;
}

async function assertAvatarCustomizationAllowed(
  userId: string,
  customization: AvatarCustomization | null | undefined,
  options?: UpdateProfileOptions
): Promise<void> {
  if (!customization) {
    return;
  }

  // Local-only admin bypass keeps development preview flows fast without weakening staging/prod.
  if (config.NODE_ENV === 'local' && options?.requesterRole === 'admin') {
    return;
  }

  const paidSelections = AVATAR_SLOTS.flatMap((slot) => {
    const partId = customization[slot];
    if (!partId || FREE_AVATAR_PART_IDS[slot].has(partId)) return [];
    return [{ slot, partId }];
  });
  if (paidSelections.length === 0) {
    return;
  }

  const inventory = await storeRepo.listInventoryWithProducts(userId);
  const ownedParts = new Set<string>();
  for (const item of inventory) {
    // Season 3 store frames are profile cosmetics (equipped by the loadout); owned ones also pass an avatar save.
    if (item.product_type === 'cosmetic' && isSeason3ItemsEnabled()) {
      const meta = item.product_metadata as { game?: unknown; slot?: unknown; itemId?: unknown } | null;
      if (meta?.game === 'profile' && meta.slot === 'frame' && typeof meta.itemId === 'string') ownedParts.add(`frame:${meta.itemId}`);
      continue;
    }
    if (item.product_type !== 'avatar') continue;

    const parsed = avatarMetadataSchema.safeParse(item.product_metadata);
    if (!parsed.success) {
      logger.warn(
        {
          userId,
          productId: item.product_id,
          productSlug: item.product_slug,
        },
        'Ignoring malformed avatar inventory metadata'
      );
      continue;
    }
    if (!parsed.data.avatarPartId || !parsed.data.slot) continue;

    ownedParts.add(`${parsed.data.slot}:${parsed.data.avatarPartId}`);
  }

  const missingParts = paidSelections.filter(
    ({ slot, partId }) => !ownedParts.has(`${slot}:${partId}`)
  );

  if (missingParts.length === 0) {
    return;
  }

  const currentUser = await usersRepo.getById(userId);
  const currentCustomization = parseStoredAvatarCustomization(currentUser?.avatar_customization);
  const newlyMissingParts = missingParts.filter(
    ({ slot, partId }) => currentCustomization?.[slot] !== partId
  );

  if (newlyMissingParts.length > 0) {
    throw new BadRequestError('Avatar customization includes unowned items', {
      missingParts: newlyMissingParts,
    });
  }
}

async function assertPhoneCanBeLinked(userId: string, phoneNumber: string): Promise<'available' | 'already_verified'> {
  const existing = await usersRepo.getActiveByPhoneNumber(phoneNumber);
  if (!existing) {
    return 'available';
  }
  if (existing.id !== userId) {
    throw new ConflictError('This phone number is already linked to another account', {
      field: 'phone',
    });
  }
  return existing.phone_verified_at ? 'already_verified' : 'available';
}

/**
 * Build and send the in-app notification for an admin XP/RP grant. Only the
 * fields that actually changed are mentioned. Best-effort: a notification
 * failure must not fail the underlying point change (which already committed).
 */
const GAME_RANK_NAMES: Record<AdminRankGame, string> = { kickoff: 'Kickoff', tic_tac_toe: 'Tic Tac Toe', auction: 'Auction' };

async function notifyProgressionChange(
  userId: string,
  change: { xpDelta: number; rpDelta: number; gameRankDeltas?: Array<{ game: AdminRankGame; delta: number }>; reason: string }
): Promise<void> {
  const parts: string[] = [];
  const partsKa: string[] = [];
  if (change.xpDelta !== 0) {
    parts.push(`${change.xpDelta > 0 ? '+' : ''}${change.xpDelta} XP`);
    partsKa.push(`${change.xpDelta > 0 ? '+' : ''}${change.xpDelta} XP`);
  }
  if (change.rpDelta !== 0) {
    parts.push(`${change.rpDelta > 0 ? '+' : ''}${change.rpDelta} RP`);
    partsKa.push(`${change.rpDelta > 0 ? '+' : ''}${change.rpDelta} RP`);
  }
  for (const { game, delta } of change.gameRankDeltas ?? []) {
    // The games' own names, as the app shows them in every language.
    const text = `${delta > 0 ? '+' : ''}${delta} RP (${GAME_RANK_NAMES[game]})`;
    parts.push(text);
    partsKa.push(text);
  }
  if (parts.length === 0) return;

  const summary = parts.join(' and ');
  try {
    await notificationsService.notify(userId, {
      type: 'points_adjustment',
      title: { en: 'Your rewards were updated', es: 'Tus recompensas se actualizaron', tr: 'Ödüllerin güncellendi', ka: 'შენი ჯილდოები განახლდა', ru: 'Твои награды обновлены', pt: 'Suas recompensas foram atualizadas', de: 'Deine Belohnungen wurden aktualisiert', id: "Hadiahmu telah diperbarui", ar: "تم تحديث مكافآتك", it: 'Le tue ricompense sono state aggiornate', fr: 'Tes récompenses ont été mises à jour', el: 'Οι ανταμοιβές σου ενημερώθηκαν' },
      body: {
        en: `You received ${summary}.`,
        es: `Recibiste ${parts.join(' y ')}.`,
        tr: `Aldıkların: ${parts.join(' ve ')}.`,
        ka: `მიიღე ${partsKa.join(' და ')}.`,
        ru: `Изменение прогресса: ${parts.join(' и ')}.`,
        pt: `Você recebeu ${parts.join(' e ')}.`,
        de: `Du hast ${parts.join(' und ')} erhalten.`,
        id: `Kamu menerima ${parts.join(' dan ')}.`,
        ar: `حصلت على ${parts.join(' و')}.`,
        it: `Hai ricevuto ${parts.join(' e ')}.`,
        fr: `Tu as reçu ${parts.join(' et ')}.`,
        el: `Έλαβες ${parts.join(' και ')}.`,
      },
      data: { xpDelta: change.xpDelta, rpDelta: change.rpDelta, gameRankDeltas: change.gameRankDeltas ?? [], reason: change.reason },
    });
  } catch (err) {
    logger.warn({ err, userId }, 'Failed to send progression-change notification');
  }
}

/**
 * Users service.
 * Contains ALL business logic for user operations.
 * NO Express types (req/res). NO direct Prisma calls.
 */
/** The write found the 30-day country/club lock closed (another request switched first). */
class AffiliationLockedError extends Error {}

// Country and club boards score a player's current country/club, so moving
// between two of them moves every point; one switch per 30 days each. Setting
// one for the first time is not a switch. Leaving a club is always allowed; the
// next club is then the switch (club_changed_at is set once a club was left).
const AFFILIATION_SWITCH_COOLDOWN_MS = 30 * 24 * 60 * 60 * 1000;

async function affiliationSwitches(
  current: User,
  next: { favoriteClub?: string | null; country?: string | null },
): Promise<{ club: boolean; country: boolean }> {
  const club = typeof next.favoriteClub === 'string'
    && (current.favorite_club?.trim()
      ? !(await sameClub(current.favorite_club, next.favoriteClub))
      : !!current.club_changed_at);
  const country = typeof next.country === 'string'
    && !!current.country
    && current.country !== next.country;

  const now = Date.now();
  const blocked = (changedAt: string | null) =>
    changedAt !== null && now - Date.parse(changedAt) < AFFILIATION_SWITCH_COOLDOWN_MS;
  if (club && blocked(current.club_changed_at)) {
    throw new ConflictError('Your club can change once every 30 days', {
      field: 'favoriteClub',
      reason: 'affiliation_cooldown',
      retryAt: new Date(Date.parse(current.club_changed_at!) + AFFILIATION_SWITCH_COOLDOWN_MS).toISOString(),
    });
  }
  if (country && blocked(current.country_changed_at)) {
    throw new ConflictError('Your country can change once every 30 days', {
      field: 'country',
      reason: 'affiliation_cooldown',
      retryAt: new Date(Date.parse(current.country_changed_at!) + AFFILIATION_SWITCH_COOLDOWN_MS).toISOString(),
    });
  }
  return { club, country };
}

/** The country and club boards these profiles belong to. */
async function affiliationBoards(users: User[]): Promise<BoardFilter[]> {
  const boards: BoardFilter[] = [];
  for (const user of users) {
    if (user.country) boards.push({ kind: 'country', country: user.country });
    const club = await leaderboardClubs.resolve(user.favorite_club);
    if (club) boards.push({ kind: 'club', club });
  }
  return boards;
}

/** "Real Madrid" and "Real Madrid CF" are the same club; unknown names compare as text. */
async function sameClub(a: string, b: string): Promise<boolean> {
  const [left, right] = await Promise.all([leaderboardClubs.resolve(a), leaderboardClubs.resolve(b)]);
  if (left && right) return left === right;
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

export const usersService = {
  /**
   * Guest provisioning (friend lobbies). Unlike getOrCreateFromIdentity it never
   * emits account_created, only fills a missing guest country, and inserts the row
   * with zero balances. `created` tells socket auth whether admission was a
   * first-time provision (gated by GUEST_LOBBIES_PROVISIONING_ENABLED) or a
   * returning guest (gated by GUEST_LOBBIES_RECONNECT_ENABLED).
   */
  async getOrCreateGuest(
    identity: AuthIdentity,
    detectedCountry?: string | null,
    opts?: { allowCreate?: boolean },
  ): Promise<{ user: User; created: boolean }> {
    const country = normalizeSupportedCountryCode(detectedCountry);
    const returningGuest = async (user: User, fromCache: boolean) => {
      assertUserAccountActive(user);
      if (country && user.is_guest && !user.country) {
        let filled: boolean;
        try {
          filled = await usersRepo.fillGuestCountry(user.id, identity.subject, country);
        } catch {
          logger.warn('Could not save guest country, will retry on a later visit');
          return { user, created: false };
        }
        // A concurrent profile edit may have refreshed Redis during the fill,
        // even on an initial cache miss. Never write our earlier snapshot back.
        await invalidateUser(identity.provider, identity.subject, user.id);
        if (filled) return { user: { ...user, country }, created: false };

        // Another request may have filled the country or the identity may have expired.
        const current = await identitiesRepo.getByProviderSubject(identity.provider, identity.subject);
        if (current?.user?.id !== user.id || !current.user.is_guest) {
          throw new AuthenticationError('Guest identity is no longer active');
        }
        assertUserAccountActive(current.user);
        return { user: current.user, created: false };
      }
      if (!fromCache) {
        try {
          await setCachedUser(identity.provider, identity.subject, user);
        } catch (err) {
          logger.warn({ err, userId: user.id }, 'Cache population failed (non-fatal)');
        }
      }
      return { user, created: false };
    };
    const cached = await getCachedUser(identity.provider, identity.subject);
    if (cached) return returningGuest(cached, true);
    const existingIdentity = await identitiesRepo.getByProviderSubject(identity.provider, identity.subject);
    if (existingIdentity?.user) return returningGuest(existingIdentity.user, false);
    if (opts?.allowCreate === false) {
      throw new AuthenticationError('Guest provisioning is disabled');
    }
    const creation = await usersRepo.createGuestWithIdentity(
      {
        nicknameCandidates: guestNameCandidates(identity.subject),
        country: country ?? undefined,
        avatarCustomization: guestKitFor(identity.subject),
      },
      { provider: identity.provider, subject: identity.subject },
    );
    if (!creation.created) return returningGuest(creation.user, false);
    logger.info({ userId: creation.user.id, provider: identity.provider }, 'Created guest user');
    try {
      await setCachedUser(identity.provider, identity.subject, creation.user);
    } catch (err) {
      logger.warn({ err, userId: creation.user.id }, 'Cache population failed (non-fatal)');
    }
    return creation;
  },

  /**
   * Get or create user from auth identity.
   * This is the main entry point after JWT verification.
   *
   * Flow:
   * 1. Check cache for user
   * 2. Look up UserIdentity by (provider, subject)
   * 3. If exists → cache and return associated User
   * 4. If not → create User + UserIdentity atomically, cache and return User
   */
  async getOrCreateFromIdentity(
    identity: AuthIdentity,
    detectedCountry?: string | null,
    opts?: {
      resolveCountry?: () => Promise<string | null>;
      onUserCreated?: (user: User) => void;
      accountCreation?: {
        clientPlatform?: import('../../core/client-platform.js').ClientPlatform;
        guestToken?: string;
        utm?: import('../../core/utm-attribution.js').UtmAttribution | null;
        method?: string;
        attribution?: CampaignAttribution | null;
      };
    },
  ): Promise<User> {
    const countryIfMissing = async (user?: User) => user?.country
      ? null
      : normalizeSupportedCountryCode(detectedCountry ?? await opts?.resolveCountry?.());
    // 1. Check cache first
    const cached = await getCachedUser(identity.provider, identity.subject);
    if (cached) {
      assertUserAccountActive(cached);

      // Backfill missing fields for existing users
      const backfill = await buildIdentityBackfill(cached, identity, await countryIfMissing(cached));

      if (Object.keys(backfill).length > 0) {
        const updated = await usersRepo.update(cached.id, backfill);
        if (updated) {
          try {
            await updateCachedUser(cached.id, updated);
          } catch (err) {
            logger.warn({ err, userId: cached.id }, 'Cache update failed (non-fatal)');
          }
          logger.info({ userId: cached.id, fields: Object.keys(backfill) }, 'Backfilled user fields');
          return updated;
        }
      }
      return cached;
    }

    // 2. Look up existing identity
    const existingIdentity = await identitiesRepo.getByProviderSubject(
      identity.provider,
      identity.subject
    );

    if (existingIdentity) {
      const existingUser = existingIdentity.user;
      assertUserAccountActive(existingUser);

      // Backfill missing fields for existing users
      const backfill = await buildIdentityBackfill(existingUser, identity, await countryIfMissing(existingUser));

      if (Object.keys(backfill).length > 0) {
        const updated = await usersRepo.update(existingUser.id, backfill);
        if (updated) {
          try {
            await setCachedUser(identity.provider, identity.subject, updated);
          } catch (err) {
            logger.warn({ err, userId: existingUser.id }, 'Cache update failed (non-fatal)');
          }
          logger.info({ userId: existingUser.id, fields: Object.keys(backfill) }, 'Backfilled user fields');
          return updated;
        }
      }

      try {
        await setCachedUser(identity.provider, identity.subject, existingUser);
      } catch (err) {
        logger.warn({ err, userId: existingUser.id }, 'Cache population failed (non-fatal)');
      }
      return existingUser;
    }

    // 3. Create new user with identity in a single transaction
    logger.info(
      { provider: identity.provider, subject: identity.subject },
      'Creating new user for identity'
    );

    const phoneNumber = normalizeOptionalText(identity.phoneNumber);
    const phoneVerifiedAt = phoneNumber ? await confirmedPhoneTime(identity) : null;
    const normalizedIdentityNickname = normalizeOptionalText(identity.name);
    const proposedNickname =
      normalizedIdentityNickname && isNicknameAllowed(normalizedIdentityNickname)
        ? normalizedIdentityNickname
        : null;
    if (normalizedIdentityNickname && !proposedNickname) {
      logger.warn(
        {
          provider: identity.provider,
          subject: identity.subject,
          field: 'nickname',
          reason: 'prohibited_content',
        },
        'Dropped prohibited identity nickname during user creation'
      );
    }

    const detectedCountryCode = await countryIfMissing();
    const creation = await usersRepo.createWithIdentity(
      {
        email: identity.email,
        phoneNumber: phoneVerifiedAt ? phoneNumber : null,
        signupPlatform: opts?.accountCreation?.clientPlatform,
        phoneVerifiedAt,
        nickname: proposedNickname,
        country: detectedCountryCode ?? undefined,
      },
      {
        provider: identity.provider,
        subject: identity.subject,
        email: identity.email,
      },
      ...(opts?.accountCreation?.guestToken ? [opts.accountCreation.guestToken] as [string] : [] as []),
    );
    const newUser = creation.user;

    logger.info(
      { userId: newUser.id, provider: identity.provider, country: detectedCountryCode },
      'Created new user and identity'
    );

    // Authoritative new-account signal. Gated on the DB insert above, so it fires
    // exactly once per real account even though this method is called from auth,
    // middleware, and socket paths (and races on first login are idempotent).
    if (creation.created) {
      // This is intentionally intrinsic to the insert result, not only an auth
      // controller callback. If socket auth and HTTP provisioning race, exactly
      // the process that won the insert emits the canonical conversion.
      trackAccountCreated(
        newUser,
        opts?.accountCreation?.method ?? resolveIdentityAuthMethod(identity),
        opts?.accountCreation?.attribution,
        opts?.accountCreation?.utm,
        opts?.accountCreation?.clientPlatform ?? 'unknown',
      );
      opts?.onUserCreated?.(newUser);
    }

    try {
      await setCachedUser(identity.provider, identity.subject, newUser);
    } catch (err) {
      logger.warn({ err, userId: newUser.id }, 'Cache population failed (non-fatal)');
    }
    return newUser;
  },

  /**
   * Get user by ID.
   * Throws NotFoundError if user doesn't exist.
   */
  async getById(id: string): Promise<User> {
    const user = await usersRepo.getById(id);

    if (!user) {
      throw new NotFoundError('User not found');
    }

    return user;
  },

  /**
   * Admin: paginated list of real users with progression, ranked and wallet data.
   */
  async listUsersForAdmin(query: AdminUsersListQuery): Promise<AdminUsersListResponse> {
    const { items, total } = await usersRepo.listUsersForAdmin({
      search: query.search,
      page: query.page,
      limit: query.limit,
      orderBy: query.orderBy,
      orderDir: query.orderDir,
    });

    const gameRanks = await adminGameRanksOf(items.map((row) => row.id));

    const mapped: AdminUserListItem[] = items.map((row) => {
      // total_xp is BIGINT — the pg driver returns it as a string. Coerce so the
      // API contract (number) holds and the CMS can do arithmetic on it.
      const totalXp = Number(row.total_xp);
      return {
        id: row.id,
        email: row.email,
        nickname: row.nickname,
        country: row.country,
        avatar_url: row.avatar_url,
        total_xp: totalXp,
        level: progressionService.getProgression(totalXp).level,
        rp: row.ranked_rp,
        tier: row.ranked_tier,
        placement_status: row.ranked_placement_status,
        game_ranks: gameRanks?.get(row.id.toLowerCase()) ?? null,
        coins: row.coins,
        tickets: 0,
        created_at: row.created_at,
        is_banned: row.is_banned,
      };
    });

    return {
      items: mapped,
      page: query.page,
      limit: query.limit,
      total,
      totalPages: Math.ceil(total / query.limit),
    };
  },

  /**
   * Admin: guest-inclusive user total for the CMS dashboard. Read-only.
   */
  async getUserTotalForAdmin(now = new Date()): Promise<{
    registered: number;
    guestsPlayed: number;
    converters: number;
    tableDerby: number;
    total: number;
  }> {
    const quizball = await usersRepo.getUserTotal();
    const td = await readPartnerSnapshot(tbilisiDay(now));
    const tableDerby = td?.totalUsers ?? 0;
    return { ...quizball, tableDerby, total: quizball.total + tableDerby };
  },

  /**
   * Admin: set or grant a user's XP and/or RP. Final values are clamped to >= 0.
   * XP is a safe single-column write (level recomputes on read); RP also updates
   * the stored tier via tierFromRp. Every adjustment is recorded in
   * store_transaction_logs with the acting admin's id for audit.
   */
  async adminSetProgression(
    userId: string,
    body: AdminSetProgressionBody,
    options: { actorId: string }
  ): Promise<AdminProgressionResult> {
    const user = await usersRepo.getById(userId);
    if (!user) {
      throw new NotFoundError('User not found');
    }

    // One transaction: the game ranks, the XP, the old ladder and the audit record are all saved or none is, so a
    // request that fails part-way changes nothing and can be sent again safely.
    const applied = await sql.begin(async (tx) => {
      const q = tx as unknown as typeof sql;
      const gameRankChanges = await adminSetGameRanksInTx(
        tx,
        userId,
        (Object.keys(ADMIN_RANK_GAMES) as AdminRankGame[]).flatMap((game) => {
          const change = body.gameRanks?.[game];
          return change ? [{ game, mode: change.mode, value: change.value }] : [];
        }),
      );

      // Read under a lock, so a grant adds to the value it saw. total_xp is BIGINT (a string from the driver).
      const [account] = await q<Array<{ total_xp: string | number }>>`SELECT total_xp FROM users WHERE id = ${userId} FOR NO KEY UPDATE`;
      if (!account) throw new NotFoundError('User not found');
      const oldXp = Number(account.total_xp);
      let newXp = oldXp;
      if (body.xp) {
        const target = body.xp.mode === 'set' ? body.xp.value : oldXp + body.xp.value;
        newXp = Math.min(ADMIN_XP_MAX, Math.max(0, target));
        await q`UPDATE users SET total_xp = ${newXp}, updated_at = NOW() WHERE id = ${userId}`;
      }

      const [profile] = await q<Array<{ rp: number; tier: string }>>`SELECT rp, tier FROM ranked_profiles WHERE user_id = ${userId} FOR UPDATE`;
      let oldRp: number | null = profile?.rp ?? null;
      let newRp: number | null = oldRp;
      let newTier: string | null = profile?.tier ?? null;
      if (body.rp) {
        if (!profile) {
          throw new BadRequestError(
            'User has no ranked profile yet; RP cannot be set until they play a ranked match'
          );
        }
        oldRp = profile.rp;
        const target = body.rp.mode === 'set' ? body.rp.value : profile.rp + body.rp.value;
        const clampedRp = Math.min(ADMIN_LADDER_RP_MAX, Math.max(0, target));
        const tier = tierFromRp(clampedRp);
        const written = await rankedRepo.setRankPoints(userId, clampedRp, tier, tx);
        if (written === null) {
          throw new BadRequestError('User has no ranked profile yet; RP cannot be set');
        }
        newRp = written;
        newTier = tier;
      }

      await storeRepo.insertTransactionLog({
        eventType: 'admin_progression_adjustment',
        outcome: 'success',
        userId,
        actorUserId: options.actorId,
        reason: body.reason,
        requestId: getRequestId(),
        metadata: {
          xp: body.xp ? { mode: body.xp.mode, value: body.xp.value, oldXp, newXp } : null,
          rp: body.rp ? { mode: body.rp.mode, value: body.rp.value, oldRp, newRp, newTier } : null,
          gameRanks: gameRankChanges.length > 0 ? gameRankChanges : null,
        } as unknown as Json,
      }, tx);
      // The answer's ranks are read before the commit: once the edit is saved, nothing that can fail is left to do
      // but the cache and the notification, which never fail the request.
      const gameRanks = (await adminGameRanksOf([userId], tx))?.get(userId.toLowerCase()) ?? null;
      return { gameRankChanges, gameRanks, oldXp, newXp, oldRp, newRp, newTier };
    });
    const { gameRankChanges, gameRanks, oldXp, newXp, oldRp, newRp, newTier } = applied;

    await invalidateByUserId(userId);

    if (body.notify) {
      const xpDelta = body.xp ? newXp - oldXp : 0;
      const rpDelta = body.rp && oldRp !== null && newRp !== null ? newRp - oldRp : 0;
      // A first rank has nothing to compare with, so it is not announced as a gain.
      const gameRankDeltas = gameRankChanges
        .filter((c) => c.oldRp !== null && c.newRp !== c.oldRp)
        .map((c) => ({ game: c.game, delta: c.newRp - (c.oldRp as number) }));
      await notifyProgressionChange(userId, { xpDelta, rpDelta, gameRankDeltas, reason: body.reason });
    }

    logger.info(
      { userId, actorId: options.actorId, oldXp, newXp, oldRp, newRp, gameRanks: gameRankChanges, reason: body.reason },
      'Admin progression adjustment applied'
    );

    return {
      userId,
      total_xp: newXp,
      level: progressionService.getProgression(newXp).level,
      rp: newRp,
      tier: newTier,
      game_ranks: gameRanks,
    };
  },

  async assertPhoneCanBeLinked(userId: string, phoneNumber: string): Promise<'available' | 'already_verified'> {
    return assertPhoneCanBeLinked(userId, phoneNumber);
  },

  async getVerifiedByPhoneNumber(phoneNumber: string): Promise<User | null> {
    const user = await usersRepo.getActiveByPhoneNumber(phoneNumber);
    if (!user || !user.phone_verified_at) {
      return null;
    }
    assertUserAccountActive(user);
    return user;
  },

  async getRestorableVerifiedByPhoneNumber(phoneNumber: string): Promise<User | null> {
    const user = await usersRepo.getActiveOrPendingByPhoneNumber(phoneNumber);
    if (!user || !user.phone_verified_at) {
      return null;
    }
    if (user.is_deleted || user.deleted_at) {
      return null;
    }
    return user;
  },

  async getPendingDeletionByEmail(email: string): Promise<User | null> {
    return usersRepo.getPendingDeletionByEmail(email);
  },

  async setVerifiedPhoneNumber(userId: string, phoneNumber: string, verifiedAt?: string | null): Promise<User> {
    const availability = await assertPhoneCanBeLinked(userId, phoneNumber);
    if (availability === 'already_verified') {
      const current = await usersRepo.getById(userId);
      if (!current) {
        throw new NotFoundError('User not found');
      }
      return current;
    }

    const user = await usersRepo.update(userId, {
      phoneNumber,
      phoneVerifiedAt: verifiedAt ?? new Date().toISOString(),
    });

    if (!user) {
      throw new NotFoundError('User not found');
    }

    try {
      await updateCachedUser(userId, user);
    } catch (err) {
      logger.warn({ err, userId }, 'Cache update failed (non-fatal)');
    }

    return user;
  },

  async assertPublicUserVisible(id: string): Promise<void> {
    const user = await usersRepo.getById(id);
    if (!user || isUserAccountInactive(user) || user.is_guest || isPartnerOrStaff(user) || isUnreleasedBot(user)) {
      throw new NotFoundError('User not found');
    }
  },

  /**
   * Update user profile.
   * Only allows updating: nickname, country, avatarUrl, favoriteClub, preferredLanguage
   */
  async updateProfile(
    id: string,
    data: Pick<UpdateUserData, 'nickname' | 'country' | 'avatarUrl' | 'avatarCustomization' | 'favoriteClub' | 'preferredLanguage'>,
    options?: UpdateProfileOptions
  ): Promise<User> {
    await assertAvatarCustomizationAllowed(id, data.avatarCustomization, options);

    const updateData: Pick<UpdateUserData, keyof typeof data | 'enforceAffiliationLock' | 'keepStoredFrame'> = { ...data };
    if (data.avatarCustomization && data.avatarCustomization.frame === undefined) updateData.keepStoredFrame = true;
    let nicknameChange: { from: string | null; to: string } | null = null;
    let currentUser: User | null = null;

    if (typeof data.country === 'string') {
      const country = normalizeSupportedCountryCode(data.country);
      if (!country) {
        throw new BadRequestError('Country must be a supported ISO 3166-1 alpha-2 code', {
          field: 'country',
          reason: 'unsupported_country_code',
        });
      }
      updateData.country = country;
    }

    if (updateData.favoriteClub !== undefined || updateData.country !== undefined) {
      currentUser = await usersRepo.getById(id);
      if (!currentUser) {
        throw new NotFoundError('User not found');
      }
      // Early, readable refusal; the write itself re-decides against the locked row.
      await affiliationSwitches(currentUser, updateData);
      updateData.enforceAffiliationLock = true;
    }

    if (typeof data.nickname === 'string') {
      const nickname = data.nickname.trim();
      if (nickname.length === 0) {
        throw new BadRequestError('Nickname is required', {
          field: 'nickname',
          reason: 'empty',
        });
      }
      assertNicknameAllowed(nickname, id);

      currentUser = await usersRepo.getById(id);
      if (!currentUser) {
        throw new NotFoundError('User not found');
      }
      const currentNickname = currentUser.nickname?.trim() ?? null;

      // Byte-identical resubmit (the client sends the whole profile): nothing to
      // do. Not a change, so it must not consume quota or write history.
      if (currentNickname === nickname) {
        delete updateData.nickname;
      } else {
        const taken = await usersRepo.isNicknameTaken(nickname, id);
        if (taken) {
          throw new ConflictError('Nickname is already taken', { field: 'nickname' });
        }
        if (await usersRepo.isNicknameReserved(nickname, id)) {
          throw new ConflictError('Nickname is already taken', {
            field: 'nickname',
            reason: 'recently_released',
          });
        }
        // Handled below, outside usersRepo.update, so the write and the history
        // row land in one transaction.
        delete updateData.nickname;
        nicknameChange = { from: currentNickname, to: nickname };
      }
    }

    // Rename first: it can still reject (cooldown). Doing it before the other
    // fields are written means a rejection leaves the whole request unapplied,
    // instead of committing `country` and then throwing 400 with a stale cache.
    // When the request also moves country/club, whose lock can refuse at write
    // time, both land in one transaction so a refusal rolls the rename back too.
    let user: User | null = null;
    const hasFields = Object.values(updateData).some((value) => value !== undefined);
    // What a Star Pack holds can be refunded at any moment: owned is checked again with the write, under one lock.
    const packParts = Object.entries(data.avatarCustomization ?? {}).flatMap(([slot, partId]) => (typeof partId === 'string' && partId.includes('_star_') ? [{ slot, partId }] : []));
    const writeInTx = async (tx: TransactionSql) => {
      // (A local admin may preview anything, as in the first check.)
      if (packParts.length > 0 && !(config.NODE_ENV === 'local' && options?.requesterRole === 'admin')) {
        const missingParts = await usersRepo.unownedPackPartsInTx(tx, id, packParts);
        if (missingParts.length > 0) throw new BadRequestError('Avatar customization includes unowned items', { missingParts });
      }
      return usersRepo.update(id, updateData, tx);
    };
    // A look with pack items can be refused at write time too.
    const renameWithAffiliation = nicknameChange !== null && hasFields && (updateData.enforceAffiliationLock === true || packParts.length > 0);
    try {
      if (renameWithAffiliation) {
        const prepared = await prepareNicknameChange(id, currentUser!, nicknameChange!);
        user = await sql.begin(async (tx) => {
          await applyNicknameChange(id, currentUser!, nicknameChange!, prepared, tx);
          const updated = await writeInTx(tx);
          if (!updated && updateData.enforceAffiliationLock) throw new AffiliationLockedError();
          return updated;
        });
      } else {
        if (nicknameChange) user = await applyNicknameChange(id, currentUser!, nicknameChange);
        if (hasFields) {
          const updated = packParts.length > 0 ? await sql.begin(writeInTx) : await usersRepo.update(id, updateData);
          if (!updated && updateData.enforceAffiliationLock) throw new AffiliationLockedError();
          user = updated;
        }
      }
    } catch (error) {
      if (error instanceof NicknameQuotaRefusedError) throw await nicknameCooldownError(id);
      if (error instanceof AffiliationLockedError) {
        // Another request switched first; report its lock like the early check does.
        const latest = await usersRepo.getById(id);
        if (latest) await affiliationSwitches(latest, updateData);
        throw new ConflictError('Your club or country can change once every 30 days', {
          field: updateData.favoriteClub !== undefined ? 'favoriteClub' : 'country',
          reason: 'affiliation_cooldown',
        });
      }
      // isNicknameTaken above is a check-then-act, so two users racing for the
      // same name both pass it and the loser trips uq_users_lower_nickname_real.
      // Report that as the conflict it is, not a 500.
      if (isPgUniqueViolation(error)) {
        throw new ConflictError('Nickname is already taken', { field: 'nickname' });
      }
      throw error;
    }
    if (!user) {
      user = currentUser ?? (await usersRepo.getById(id));
    }

    if (!user) {
      throw new NotFoundError('User not found');
    }

    if (currentUser && (currentUser.country !== user.country || currentUser.favorite_club !== user.favorite_club)) {
      try {
        await invalidateAffiliationRanks(id, await affiliationBoards([currentUser, user]));
      } catch (err) {
        logger.warn({ err, userId: id }, 'Board rank cache invalidation failed (non-fatal)');
      }
    }

    // Update cache with new user data (best-effort — don't fail the write).
    try {
      await updateCachedUser(id, user);
    } catch (err) {
      logger.warn({ err, userId: id }, 'Cache update failed (non-fatal)');
    }

    logger.debug({ userId: id }, 'Updated user profile');
    return user;
  },

  /**
   * Nickname quota for the caller's own profile, shaped for the /me response so
   * the edit UI can show remaining changes / the unlock date before the user
   * attempts a rename.
   */
  async getNicknameQuotaForResponse(
    userId: string
  ): Promise<{ changesRemaining: number; changesTotal: number; nextChangeAt: string | null }> {
    const quota = await usersRepo.getNicknameQuota(userId);
    return {
      changesRemaining: Math.max(0, NICKNAME_FREE_CHANGES - quota.countedChanges),
      changesTotal: NICKNAME_FREE_CHANGES,
      nextChangeAt: quota.nextChangeAt,
    };
  },

  /**
   * Get public profile for a target user, including ranked, stats, and H2H with the viewer.
   */
  async getPublicProfile(targetUserId: string, viewerUserId: string): Promise<PublicProfileData> {
    const user = await usersRepo.getById(targetUserId);
    // Guests, partner players and partner staff have no public projection (no profile, rank, history or achievements).
    if (!user || isUserAccountInactive(user) || user.is_guest || isPartnerOrStaff(user) || isUnreleasedBot(user)) {
      throw new NotFoundError('User not found');
    }

    // Extras for the Season 3 profile: a failure shows nothing there instead of failing the whole profile.
    const soft = <T>(what: string, run: () => Promise<T>): Promise<T | null> =>
      run().catch((err) => {
        logger.warn({ err, userId: targetUserId, what }, 'Public profile extra failed (non-fatal)');
        return null;
      });

    const [rankedProfile, statsSummary, headToHead, globalRank, countryRank, previousNicknames, cardAnimation, ticTacToeRank, auctionRank, flair] =
      await Promise.all([
        rankedRepo.getProfile(targetUserId),
        statsService.getUserStatsSummary(targetUserId),
        viewerUserId !== targetUserId
          ? statsService.getHeadToHead(viewerUserId, targetUserId)
          : Promise.resolve(null),
        rankedRepo.getUserRank(targetUserId),
        user.country ? rankedRepo.getUserRank(targetUserId, { kind: 'country', country: user.country }) : Promise.resolve(null),
        // Banned accounts expose no rename history (inactive/pending-deletion
        // users already 404 above).
        isUserBanned(user) ? Promise.resolve([]) : usersRepo.getPublicNicknameHistory(targetUserId),
        soft('cardAnimation', () => profileItemsService.publicCardAnimation(targetUserId)),
        // Loaded on use: the board repos build SQL fragments at import time.
        soft('ticTacToeRank', async () => (await import('../football-grid/football-grid-leaderboard.service.js')).footballGridLeaderboardService.getUserRank(targetUserId)),
        soft('auctionRank', async () => (await import('../auction/auction-leaderboard.service.js')).auctionLeaderboardService.getUserRank(targetUserId)),
        soft('flair', async () => {
          const { badgesVisible } = await import('../badges/badges.definitions.js');
          if (!isSeason3ItemsEnabled() && !badgesVisible()) return null;
          return (await import('../badges/badges.flair.js')).profileFlairService.forUser(targetUserId, { pins: 3 });
        }),
      ]);

    return {
      previousNicknames,
      user: {
        id: user.id,
        nickname: user.nickname,
        avatar_url: user.avatar_url,
        avatar_customization: user.avatar_customization,
        country: user.country,
        favorite_club: user.favorite_club,
        total_xp: user.total_xp,
      },
      progression: progressionService.getProgression(user.total_xp),
      ranked: rankedProfile ? {
        rp: rankedProfile.rp,
        tier: rankedProfile.tier,
        placementStatus: rankedProfile.placement_status,
        placementPlayed: rankedProfile.placement_played,
        placementRequired: rankedProfile.placement_required,
        placementWins: rankedProfile.placement_wins,
        currentWinStreak: rankedProfile.current_win_streak,
        lastRankedMatchAt: rankedProfile.last_ranked_match_at,
      } : null,
      stats: statsSummary,
      headToHead,
      globalRank: globalRank ? { rank: globalRank.rank, total: globalRank.total } : null,
      countryRank: countryRank ? { rank: countryRank.rank, total: countryRank.total } : null,
      cardAnimation,
      flair,
      boards: {
        ticTacToe: ticTacToeRank ? { rank: ticTacToeRank.rank, total: ticTacToeRank.total, points: ticTacToeRank.ticTacToePoints } : null,
        auction: auctionRank ? { rank: auctionRank.rank, total: auctionRank.total, points: auctionRank.auctionPoints } : null,
      },
    };
  },

  /**
   * Search users by nickname substring. Persistent roster bots are searchable
   * like real users (public masking); ephemeral/auction bots and the requester
   * are excluded.
   */
  async searchByNickname(query: string, excludeUserId: string) {
    const rows = await usersRepo.searchByNickname(query, excludeUserId);
    const relationshipStatuses = await friendsRepo.getRelationshipStatuses(
      excludeUserId,
      rows.map((row) => row.id)
    );

    const { portraitBalls } = await import('../badges/badges.flair.js');
    const balls = await portraitBalls(rows.map((row) => row.id));
    return rows.map((row) => ({
      id: row.id,
      nickname: row.nickname,
      avatarUrl: row.avatar_url,
      ballId: balls.get(row.id),
      avatarCustomization: parseStoredAvatarCustomization(row.avatar_customization),
      level: progressionService.getProgression(row.total_xp).level,
      // Always false here — searchByNickname already filters deleted/pending rows.
      // The field exists for API shape parity with friend list / friend request results.
      pendingDeletion: false,
      ranked: row.ranked_tier && row.ranked_placement_status
        ? ({
            rp: row.ranked_rp ?? 0,
            tier: row.ranked_tier as RankedProfileResponse['tier'],
            placementStatus: row.ranked_placement_status,
            placementPlayed: row.ranked_placement_played ?? 0,
            placementRequired: row.ranked_placement_required ?? 0,
            placementWins: row.ranked_placement_wins ?? 0,
            currentWinStreak: row.ranked_current_win_streak ?? 0,
            lastRankedMatchAt: row.ranked_last_ranked_match_at,
          } satisfies RankedProfileResponse)
        : null,
      friendStatus: relationshipStatuses.get(row.id) ?? 'none',
    }));
  },

  /**
   * Mark onboarding as complete.
   */
  async completeOnboarding(id: string): Promise<User> {
    const user = await usersRepo.update(id, { onboardingComplete: true });

    if (!user) {
      throw new NotFoundError('User not found');
    }

    // Update cache with new user data (best-effort).
    try {
      await updateCachedUser(id, user);
    } catch (err) {
      logger.warn({ err, userId: id }, 'Cache update failed (non-fatal)');
    }

    logger.info({ userId: id }, 'User completed onboarding');
    return user;
  },

  async requestAccountDeletion(id: string): Promise<AccountDeletionStatus> {
    const user = await usersRepo.requestDeletion(id);

    if (!user || !user.deletion_requested_at || !user.pending_deletion_at) {
      throw new NotFoundError('User not found');
    }

    await invalidateByUserId(id);

    // Best-effort: kick any open WebSocket sessions for this user so an open
    // browser tab can't keep playing matches after the account is locked.
    // Wrapped in try/catch defensively; the helper itself already swallows
    // its own errors but a future change might surface them.
    try {
      await disconnectUserSockets(id, 'account_deleted');
    } catch (err) {
      logger.warn({ err, userId: id }, 'Force-disconnect failed (non-fatal)');
    }

    logger.info({ userId: id, pendingDeletionAt: user.pending_deletion_at }, 'User requested account deletion');

    return {
      deletionRequestedAt: user.deletion_requested_at,
      pendingDeletionAt: user.pending_deletion_at,
    };
  },

  async resetOnboarding(id: string): Promise<User> {
    // Dev-only — mirrors the guard on /store/dev/grant-self. Even if a stale
    // route registration leaked into a non-local env, the service refuses.
    if (config.NODE_ENV !== 'local') {
      throw new NotFoundError('Not found');
    }

    const user = await usersRepo.update(id, { onboardingComplete: false });

    if (!user) {
      throw new NotFoundError('User not found');
    }

    await invalidateByUserId(id);

    logger.info({ userId: id }, 'Admin reset onboarding');
    return user;
  },

  async restorePendingDeletion(id: string): Promise<User> {
    const user = await usersRepo.cancelPendingDeletion(id);

    if (!user) {
      throw new BadRequestError('Account is not pending deletion or grace period has expired');
    }

    await invalidateByUserId(id);
    logger.info({ userId: id }, 'Admin restored pending account deletion');
    return user;
  },

  /**
   * Admin: soft-ban an account. Blocks login (enforced in assertUserAccountActive)
   * while preserving ALL history so the ban can be lifted later. Snapshots the
   * account's current RP/tier/placement into ban_metadata and zeroes RP so the
   * banned account stops polluting the leaderboard; unbanUser restores it.
   * Idempotent: re-banning an already-banned account refreshes reason but does
   * NOT re-snapshot RP (it's already 0), so the original RP survives.
   */
  async banUser(
    id: string,
    options: { reason?: string | null; actorId: string; zeroRp?: boolean }
  ): Promise<User> {
    const existing = await usersRepo.getById(id);
    if (!existing) {
      throw new NotFoundError('User not found');
    }

    const zeroRp = options.zeroRp ?? true;
    const alreadyBanned = isUserBanned(existing);

    // Snapshot RP only on the first ban — re-banning must not capture the
    // already-zeroed RP and clobber the real pre-ban value in ban_metadata.
    let metadata: Json | null =
      (existing.ban_metadata as Json | null) ?? null;
    let profileToZero: Awaited<ReturnType<typeof rankedRepo.getProfile>> = null;
    if (zeroRp && !alreadyBanned) {
      profileToZero = await rankedRepo.getProfile(id);
      metadata = {
        prev_rp: profileToZero?.rp ?? null,
        prev_tier: profileToZero?.tier ?? null,
        prev_placement: profileToZero?.placement_status ?? null,
        snapshot_at: new Date().toISOString(),
      } as unknown as Json;
    }

    // Persist the ban (with the RP snapshot in ban_metadata) BEFORE zeroing RP.
    // These repos each manage their own transaction and can't share one without
    // a cross-repo signature change, so ordering is the safety mechanism: the
    // recoverable snapshot is durably written first, so a failure between the
    // two writes never strands RP at 0 with no way for unban to restore it.
    const user = await usersRepo.setBanState(id, true, {
      reason: options.reason ?? null,
      metadata,
    });
    if (!user) {
      throw new NotFoundError('User not found');
    }

    if (profileToZero) {
      await rankedRepo.setRankPoints(id, 0, tierFromRp(0));
    }

    await storeRepo.insertTransactionLog({
      eventType: 'admin_account_ban',
      outcome: 'success',
      userId: id,
      actorUserId: options.actorId,
      reason: options.reason ?? null,
      requestId: getRequestId(),
      metadata: { banned: true, zeroedRp: zeroRp, snapshot: metadata } as unknown as Json,
    });

    await invalidateByUserId(id);

    // Kick any open sockets so an in-progress session can't keep playing.
    try {
      await disconnectUserSockets(id, 'banned');
    } catch (err) {
      logger.warn({ err, userId: id }, 'Force-disconnect on ban failed (non-fatal)');
    }

    // Don't log the free-form reason — it can carry sensitive moderation notes.
    // It is still persisted in the audit transaction log above.
    logger.info({ userId: id, actorId: options.actorId }, 'Admin banned account');
    return user;
  },

  /**
   * Admin: lift a ban and restore the RP that was snapshotted at ban time.
   */
  async unbanUser(id: string, options: { actorId: string }): Promise<User> {
    const existing = await usersRepo.getById(id);
    if (!existing) {
      throw new NotFoundError('User not found');
    }
    // Idempotent: unbanning an already-active account is a successful no-op.
    if (!isUserBanned(existing)) {
      return existing;
    }

    const snapshot = (existing.ban_metadata as { prev_rp?: number | null } | null) ?? null;
    const prevRp = typeof snapshot?.prev_rp === 'number' ? snapshot.prev_rp : null;
    if (prevRp !== null) {
      const profile = await rankedRepo.getProfile(id);
      if (profile) {
        await rankedRepo.setRankPoints(id, prevRp, tierFromRp(prevRp));
      }
    }

    const user = await usersRepo.setBanState(id, false);
    if (!user) {
      throw new NotFoundError('User not found');
    }

    await storeRepo.insertTransactionLog({
      eventType: 'admin_account_unban',
      outcome: 'success',
      userId: id,
      actorUserId: options.actorId,
      reason: null,
      requestId: getRequestId(),
      metadata: { banned: false, restoredRp: prevRp } as unknown as Json,
    });

    await invalidateByUserId(id);
    logger.info({ userId: id, actorId: options.actorId, restoredRp: prevRp }, 'Admin unbanned account');
    return user;
  },

  async restorePendingDeletionFromIdentity(identity: AuthIdentity): Promise<User> {
    const existingIdentity = await identitiesRepo.getByProviderSubject(
      identity.provider,
      identity.subject
    );

    if (!existingIdentity) {
      throw new BadRequestError('No restorable account found for this login');
    }

    const user = existingIdentity.user;
    if (!isPendingDeletionAccount(user)) {
      assertUserAccountActive(user);
      return user;
    }

    const restored = await usersRepo.cancelPendingDeletion(user.id);
    if (!restored) {
      throw new BadRequestError('Account is not pending deletion or grace period has expired');
    }

    await invalidateByUserId(restored.id);
    logger.info(
      { userId: restored.id, provider: identity.provider },
      'User restored pending account deletion'
    );
    return restored;
  },
};
