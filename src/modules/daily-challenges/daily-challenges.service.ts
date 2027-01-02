import { portraitBalls } from '../badges/badges.flair.js';
import { createHash } from 'node:crypto';
import { contentGaps } from '../content-gaps/content-gaps.recorder.js';
import { pacer } from '../harness/harness.days.facts.js';
import { revisionOfLong } from '../content-gaps/content-gaps.context.js';
import type { Json } from '../../db/types.js';
import { getOrLoadJson, readJsonCache } from '../../core/json-cache.js';
import {
  AuthorizationError,
  DailyChallengeAlreadyCompletedError,
  DailyChallengeContentUnavailableError,
  NotFoundError,
  ValidationError,
} from '../../core/errors.js';
import { markGameplay } from '../../core/request-context.js';
import { logger } from '../../core/logger.js';
import { config } from '../../core/config.js';
import { emailEnabled } from '../../core/email.js';
import { coinPartsToDisplay } from '../store/coin-amount.js';
import { isRewardsEnabled } from '../rewards/rewards.service.js';
import { getLocalizedString, mergeLocalizedAcceptedAnswers } from '../../lib/localization.js';
import { categoriesRepo } from '../categories/categories.repo.js';
import {
  questionPayloadSchema,
  type QuestionPayload,
  type QuestionType,
} from '../questions/questions.schemas.js';
import { DAILY_CHALLENGE_DEFINITIONS } from './daily-challenges.definitions.js';
import { gameWords, nameIn, type CardWords } from './card-detective.words.js';
import { rankDailyChallenges } from './daily-challenges.recommendations.js';
import { dailyChallengesRepo, type PassChainPlayerRow } from './daily-challenges.repo.js';
import {
  careerPathSettingsSchema,
  cluesSettingsSchema,
  countdownSettingsSchema,
  fifaCardsSettingsSchema,
  cardDetectiveSettingsSchema,
  footballLogicSettingsSchema,
  missingXiSettingsSchema,
  passChainSettingsSchema,
  statSniperSettingsSchema,
  highLowSettingsSchema,
  imposterSettingsSchema,
  moneyDropSettingsSchema,
  putInOrderSettingsSchema,
  trueFalseSettingsSchema,
  dailyChallengeTypeEnum,
  type DailyChallengeSettings,
} from './daily-challenges.schemas.js';
import type {
  DailyChallengeAvailableCategoryRow,
  DailyChallengeCardOutcomeInput,
  DailyChallengeCompletionRow,
  DailyChallengeConfigRow,
  DailyChallengeLocalizedText,
  DailyChallengeType,
  FifaCardRow,
  DailyFifaCardSetRow,
  QuestionContentRow,
} from './daily-challenges.types.js';
import { buildFifaFaceUrl } from './fifa-face-url.js';
import { countryQuestions } from './guest-days.js';
import { guestSet, inGuestSets, knowsReserve, reservedNow } from './guest-reserve.js';
import { drawLocal, isDeskItem, isLocalDaily, localQuestionsOn, withLocal, type LocalDaily, type LocalRow } from './local-questions.js';
import { missingXiServedSlots } from './missing-xi-layout.js';
import { guestRepo } from '../guest/guest.repo.js';
import { marketMixService, weightedOrder } from '../markets/index.js';
import { normalizeAnswerString } from './answer-normalize.js';
import { withFeeSource } from '../questions/fee-source.js';
import { recordsOfOneMan } from '../footballers/footballers.same-man.js';
import { preparePassChainNames, resolvePassChainPlayer, type PassChainStep, type PassChainUnread } from './pass-chain.resolve.js';
import {
  minimumPerAnswer,
  moneyDropDifficultyQuota,
  orderByDifficultyAscending,
  rebalanceBinaryAnswers,
} from './question-balance.js';

/** Placeholder actor for guest set building: never written anywhere (no served-history, no completion). */
const GUEST_ACTOR = '00000000-0000-4000-8000-000000000000';
const guestSetKey = (day: string, type: string, locale?: string) => `guest:daily:v1:${day}:${type}:${locale ?? 'en'}`;
const guestSetMemo = new Map<string, { value: unknown; expiresAt: number }>();
/** The sets of the countries' guests as they are played, by day, country, game and language: put together from their row once a minute by each server, always the same. */
const guestCountryMemo = new Map<string, { value: Promise<unknown>; until: number }>();
const GUEST_SET_MS = 60_000;
/** A guests' set may only take so many of the world's questions that a member's draw has this many times what it needs left. */
const LEFT_FOR_MEMBERS = 4;
function secondsUntilNextUtcDay(): number {
  const now = new Date();
  const next = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
  return Math.max(60, Math.floor((next - now.getTime()) / 1000));
}

function getDailyChallengeDay(now = new Date()): string {
  return now.toISOString().slice(0, 10);
}

function addUtcDays(day: string, amount: number): string {
  const date = new Date(`${day}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + amount);
  return date.toISOString().slice(0, 10);
}

function consecutiveDailyStreakDays(completionDays: string[], throughDay: string): number {
  const completed = new Set(completionDays);
  let streak = 0;
  let cursor = throughDay;
  while (completed.has(cursor)) {
    streak += 1;
    cursor = addUtcDays(cursor, -1);
  }
  return streak;
}

function comebackBonusCoins(): number {
  // Season 3: the Matchday streak replaces the daily comeback bonus.
  return config.DAILY_COMEBACK_REWARDS_ENABLED && !isRewardsEnabled()
    ? config.DAILY_STREAK_BONUS_COINS
    : 0;
}

/** Tomorrow at 14:00 Georgia time (UTC+4, no DST). */
function nextDailyReminderAt(now = new Date()): Date {
  const geNow = new Date(now.getTime() + 4 * 60 * 60 * 1_000);
  const year = geNow.getUTCFullYear();
  const month = geNow.getUTCMonth();
  const day = geNow.getUTCDate() + 1;
  return new Date(Date.UTC(year, month, day, 10, 0, 0, 0));
}

const dailyChallengeSettingsSchemas = {
  moneyDrop: moneyDropSettingsSchema,
  trueFalse: trueFalseSettingsSchema,
  countdown: countdownSettingsSchema,
  clues: cluesSettingsSchema,
  putInOrder: putInOrderSettingsSchema,
  imposter: imposterSettingsSchema,
  careerPath: careerPathSettingsSchema,
  highLow: highLowSettingsSchema,
  footballLogic: footballLogicSettingsSchema,
  missingXi: missingXiSettingsSchema,
  passChain: passChainSettingsSchema,
  statSniper: statSniperSettingsSchema,
  fifaCards: fifaCardsSettingsSchema,
  cardDetective: cardDetectiveSettingsSchema,
} as const;

const SUPPORTED_DAILY_CHALLENGE_LOCALES = ['en', 'ka', 'es', 'tr', 'ru', 'pt', 'de', 'fr', 'el', 'it', 'id', 'ar'] as const;
const DAILY_CONTENT_CACHE_TTL_SECONDS = 30;

type QuestionPayloadType = QuestionPayload['type'];
type PayloadOfType<TType extends QuestionPayloadType> = Extract<QuestionPayload, { type: TType }>;
type DailyChallengeLocale = (typeof SUPPORTED_DAILY_CHALLENGE_LOCALES)[number];
type ContentAvailabilityDetails = {
  categoryIds: string[];
  questionType: QuestionPayloadType;
  rawPublishedInSelectedCategories?: number;
  validPublishedInSelectedCategories?: number;
  rawPublishedAcrossAllCategories?: number;
  validPublishedAcrossAllCategories?: number;
};

function isDailyChallengeType(value: unknown): value is DailyChallengeType {
  return dailyChallengeTypeEnum.safeParse(value).success;
}

function isKnownDailyChallengeConfig(config: DailyChallengeConfigRow): boolean {
  return isDailyChallengeType(config.challenge_type);
}

function normalizeDailyChallengeLocale(locale?: string): DailyChallengeLocale {
  const normalized = locale?.trim().toLowerCase();
  if (!normalized) {
    return 'en';
  }
  if (normalized === 'ka' || normalized.startsWith('ka-')) {
    return 'ka';
  }
  if (normalized === 'es' || normalized.startsWith('es-')) {
    return 'es';
  }
  if (normalized === 'tr' || normalized.startsWith('tr-')) {
    return 'tr';
  }
  if (normalized === 'ru' || normalized.startsWith('ru-')) {
    return 'ru';
  }
  if (normalized === 'pt' || normalized.startsWith('pt-')) {
    return 'pt';
  }
  if (normalized === 'de' || normalized.startsWith('de-')) {
    return 'de';
  }
  if (normalized === 'ar' || normalized.startsWith('ar-')) return 'ar';
  if (normalized === 'id' || normalized.startsWith('id-')) {
    return 'id';
  }
  if (normalized === 'it' || normalized.startsWith('it-')) {
    return 'it';
  }
  if (normalized === 'fr' || normalized.startsWith('fr-')) {
    return 'fr';
  }
  if (normalized === 'el' || normalized.startsWith('el-')) {
    return 'el';
  }
  return 'en';
}

function getLocalePreferences(locale?: string): string[] {
  const normalized = normalizeDailyChallengeLocale(locale);
  return normalized === 'en' ? ['en'] : [normalized, 'en'];
}

function getLocalizationOptions(locale?: string, fallback?: string) {
  return {
    preferredLocales: getLocalePreferences(locale),
    ...(fallback !== undefined ? { fallback } : {}),
  };
}

function throwAlreadyCompleted(challengeType: DailyChallengeType): never {
  throw new DailyChallengeAlreadyCompletedError({ challengeType });
}

function shuffle<T>(items: T[]): T[] {
  const copy = [...items];
  for (let index = copy.length - 1; index > 0; index -= 1) {
    const swapIndex = Math.floor(Math.random() * (index + 1));
    [copy[index], copy[swapIndex]] = [copy[swapIndex], copy[index]];
  }
  return copy;
}

function pickRandom<T>(items: T[], count: number): T[] {
  return shuffle(items).slice(0, count);
}

const RECENTLY_SERVED_WINDOW_DAYS = 14;

/** Rows read for one set when a country has levels: enough to find a small category in, few enough to stay quick. */
const LEVELED_SAMPLE_MAX = 160;

// Owner decision 2026-09-05: a Football Logic round is 60% easy, 20% medium,
// 20% hard (3-1-1 at five questions); rounding leftovers go to easy.
function footballLogicDifficultyQuota(count: number): Record<string, number> {
  const medium = Math.floor(count * 0.2);
  const hard = Math.floor(count * 0.2);
  return { easy: count - medium - hard, medium, hard };
}

function answerKeysOf(value: Json | null | undefined): string[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
  return Object.values(value)
    .map(normalizeAnswerString)
    .filter((key): key is string => key !== null);
}

interface PickOptions<T> {
  idOf: (item: T) => string;
  recentlyServedIds?: Set<string>;
  recentlyServedAnswerKeys?: Set<string>;
  answerKeysOf?: (item: T) => string[];
  /** What this player got from the draw for their country: again only when nothing else is left, of whatever difficulty. */
  hadLocallyIds?: ReadonlySet<string>;
  // Per-difficulty quota (e.g. 4 easy / 3 medium / 3 hard). Soft: when a
  // tier runs dry the remaining slots are filled from whatever is left.
  difficultyQuota?: Record<string, number>;
  difficultyOf?: (item: T) => string;
  /** How likely each item is for this player's country; left out: all the same. */
  weightOf?: (item: T) => number;
}

// Random pick that (a) prefers questions the user hasn't been served recently —
// by question id AND by answer, so "Zidane again under a different question id"
// counts as seen — and (b) avoids serving two questions with the same answer in
// one session. All soft preferences: when the pool is too small the pick falls
// back to duplicates/recently-served rather than failing availability.
export function pickChallengeQuestions<T>(
  items: T[],
  count: number,
  options: PickOptions<T>
): T[] {
  const { hadLocallyIds, ...others } = options;
  if (hadLocallyIds?.size) {
    // Taken out before a difficulty is looked at: the only hard one of the sample would come back every time.
    const picked = pickChallengeQuestions(items.filter((item) => !hadLocallyIds.has(options.idOf(item))), count, others);
    if (picked.length >= count) return picked;
    const { difficultyQuota: _quota, ...rest } = others;
    return shuffle([...picked, ...pickChallengeQuestions(items.filter((item) => hadLocallyIds.has(options.idOf(item))), count - picked.length, rest)]);
  }
  const { weightOf } = options;
  const shuffled = weightOf ? weightedOrder(items, weightOf, Math.random) : shuffle(items);
  // tier 0: fresh question, fresh answer; tier 1: fresh question, recently
  // served answer; tier 2: recently served question. A candidate matches on
  // ANY of its locale keys, so differing locale coverage between history and
  // candidate ({en} vs {en,ka}) still counts as the same answer.
  const tierOf = (item: T): number => {
    if (options.recentlyServedIds?.has(options.idOf(item))) return 2;
    const answerKeys = options.answerKeysOf?.(item) ?? [];
    if (answerKeys.some((key) => options.recentlyServedAnswerKeys?.has(key))) return 1;
    return 0;
  };
  const ordered = options.recentlyServedIds?.size || options.recentlyServedAnswerKeys?.size
    ? [0, 1, 2].flatMap((tier) => shuffled.filter((item) => tierOf(item) === tier))
    : shuffled;

  const picked: T[] = [];
  const usedAnswerKeys = new Set<string>();
  const remainingQuota = options.difficultyQuota ? { ...options.difficultyQuota } : null;

  // Takes what fits, in order, and answers what it left.
  const take = (from: T[], byDifficulty: boolean): T[] => {
    const left: T[] = [];
    for (const item of from) {
      const answerKeys = options.answerKeysOf?.(item) ?? [];
      if (picked.length >= count || answerKeys.some((key) => usedAnswerKeys.has(key))) {
        left.push(item);
        continue;
      }
      if (byDifficulty && remainingQuota && options.difficultyOf) {
        const difficulty = options.difficultyOf(item);
        if ((remainingQuota[difficulty] ?? 0) <= 0) {
          left.push(item);
          continue;
        }
        remainingQuota[difficulty] -= 1;
      }
      answerKeys.forEach((key) => usedAnswerKeys.add(key));
      picked.push(item);
    }
    return left;
  };

  let skipped: T[];
  if (weightOf && items.some((item) => !(weightOf(item) > 0))) {
    // A country's "never" weighs more than the mix of difficulties, and less than a question the player had lately.
    const first = (item: T) => weightOf(item) > 0 && tierOf(item) === 0;
    const left = take(take(ordered.filter(first), true), false);
    const rest = take(ordered.filter((item) => !first(item)), false);
    skipped = [...left, ...rest];
  } else {
    skipped = take(ordered, true);
  }

  for (const item of skipped) {
    if (picked.length >= count) break;
    picked.push(item);
  }

  return shuffle(picked);
}

const NO_IDS: ReadonlySet<string> = new Set();
interface RecentlyServed {
  /** What the guests' sets hold, when it was asked for with the rest. */
  reserved?: ReadonlySet<string>;
  ids: Set<string>;
  answerKeys: Set<string>;
  /** From the draw for the player's country, however long ago. */
  local: Set<string>;
}

/**
 * The player's best score on earlier days, shown as a target (Money Drop bank,
 * Stat Sniper accuracy). null = no earlier completion; undefined = unknown (a
 * guest, or the read failed) — the field is then left out of the session.
 */
async function loadPersonalBest(userId: string, challengeType: DailyChallengeType, day: string): Promise<number | null | undefined> {
  try {
    return await dailyChallengesRepo.getBestCompletionScoreBeforeDay(userId, challengeType, day);
  } catch (error) {
    logger.warn({ err: error, userId, challengeType }, 'Failed to load daily challenge personal best');
    return undefined;
  }
}

const personalBestField = (personalBest: number | null | undefined) =>
  personalBest === undefined ? {} : { personalBest };

/** `reservedOf`: a game of which this server has not read lately what the guests' sets hold: that comes with it. */
async function loadRecentlyServed(userId: string, reservedOf?: string): Promise<RecentlyServed> {
  try {
    const rows = await (reservedOf ? dailyChallengesRepo.listRecentlyServedQuestions(userId, RECENTLY_SERVED_WINDOW_DAYS, reservedOf) : dailyChallengesRepo.listRecentlyServedQuestions(userId, RECENTLY_SERVED_WINDOW_DAYS));
    const ids = new Set(rows.filter((row) => !row.by_country && !row.reserved).map((row) => row.question_id));
    const local = new Set(rows.filter((row) => row.by_country).map((row) => row.question_id));
    const answerKeys = new Set(rows.flatMap((row) => row.answer_keys ?? []));
    return { ids, answerKeys, local, ...(reservedOf && { reserved: new Set(rows.filter((row) => row.reserved).map((row) => row.question_id)) }) };
  } catch (error) {
    if (reservedOf) {
      // The member's own history does not go with it, and what this server knew last of the guests' sets still holds (`reserved` in getChallengeSession).
      logger.warn({ err: error, challengeType: reservedOf }, 'What the guests\' sets hold could not be read; the last list this server has is used');
      return loadRecentlyServed(userId);
    }
    logger.warn({ err: error, userId }, 'Failed to load recently served daily challenge questions');
    return { ids: new Set(), answerKeys: new Set(), local: new Set() };
  }
}

function servedEntriesOf<T extends { row: { id: string }; payload: unknown }>(
  selected: T[],
  // Types without a display_answer record the same keys their selection dedupes on.
  keysOf: (entry: T) => string[] = ({ payload }) => answerKeysOf(((payload as { display_answer?: Json }).display_answer) ?? null),
): Array<{ id: string; answerKeys: string[] }> {
  return selected.map((entry) => ({ id: entry.row.id, answerKeys: keysOf(entry) }));
}

/**
 * Deterministic daily pick: every player gets the same questions on the same day
 * (a leaderboard needs identical papers) and restarting cannot reroll them.
 */
async function pickDaySeeded<T>(rows: T[], count: number, day: string, idOf: (row: T) => string, difficultyOf: (row: T) => string, quota: Record<string, number>): Promise<T[]> {
  const keyed = [];
  for (const [index, row] of rows.entries()) {
    if (index && index % 128 === 0) await new Promise<void>(resolve => setImmediate(resolve));
    keyed.push({ row, key: createHash('sha1').update(`${day}:${idOf(row)}`).digest('hex') });
  }
  const ordered = keyed.sort((a, b) => (a.key < b.key ? -1 : 1)).map(x => x.row);
  const picked: T[] = [];
  for (const [difficulty, wanted] of Object.entries(quota)) {
    for (const row of ordered) {
      if (picked.length >= count) break;
      if (picked.filter((p) => difficultyOf(p) === difficulty).length >= wanted) break;
      if (difficultyOf(row) === difficulty && !picked.includes(row)) picked.push(row);
    }
  }
  for (const row of ordered) { if (picked.length >= count) break; if (!picked.includes(row)) picked.push(row); }
  return picked.slice(0, count);
}

async function markQuestionsServedForUser(
  userId: string,
  served: Array<{ id: string; answerKeys: string[] }>
): Promise<void> {
  if (served.length === 0) return;
  try {
    await dailyChallengesRepo.recordServedQuestions(userId, served);
  } catch (error) {
    logger.warn({ err: error, userId }, 'Failed to record served daily challenge questions');
  }
}

const FIFA_CARDS_POINTS_PER_SOLVE = 10;
const FIFA_CARDS_ROTATION_SALT = 'fifa-cards-rotation-v1';
const FIFA_CARDS_MAX_CLUES = 3;

/** Card Detective: every card starts with 100 clue coins; a solve scores what is left. */
export const CARD_DETECTIVE_START_COINS = 100;
export const CARD_DETECTIVE_WRONG_GUESS_COST = 15;
export const CARD_DETECTIVE_CLUE_COSTS = {
  rating: 25,
  club: 20,
  league: 15,
  nation: 10,
  position: 10,
  pac: 5, sho: 5, pas: 5, dri: 5, def: 5, phy: 5,
} as const;
const CARD_DETECTIVE_MAX_CLUES = Object.keys(CARD_DETECTIVE_CLUE_COSTS).length;
const CARD_DETECTIVE_ROTATION_SALT = 'card-detective-rotation-v1';

type CardSetType = 'fifaCards' | 'cardDetective';
const isCardSetType = (type: DailyChallengeType): type is CardSetType => type === 'fifaCards' || type === 'cardDetective';
const CARD_SET_REPO: Record<CardSetType, {
  get: (day: string) => Promise<DailyFifaCardSetRow | null>;
  allocate: (day: string, count: number, salt: string) => Promise<DailyFifaCardSetRow>;
  salt: string;
}> = {
  fifaCards: {
    get: (day) => dailyChallengesRepo.getDailyFifaCardSet(day),
    allocate: (day, count, salt) => dailyChallengesRepo.allocateDailyFifaCardSet(day, count, salt),
    salt: FIFA_CARDS_ROTATION_SALT,
  },
  cardDetective: {
    get: (day) => dailyChallengesRepo.getDailyCardDetectiveSet(day),
    allocate: (day, count, salt) => dailyChallengesRepo.allocateDailyCardDetectiveSet(day, count, salt),
    salt: CARD_DETECTIVE_ROTATION_SALT,
  },
};

/**
 * Everyone plays the same cards on a given (UTC) day. The set is materialised on
 * the day's first request from never-served cards (stable salted-hash order),
 * recycling least-recently-served cards only once the pool is exhausted; a
 * concurrent first request loses the insert race harmlessly and re-reads.
 */
async function getOrCreateDailyCardSet(
  day: string,
  count: number,
  challengeType: CardSetType
): Promise<FifaCardRow[]> {
  const repo = CARD_SET_REPO[challengeType];
  const set = (await repo.get(day)) ?? (await repo.allocate(day, count, repo.salt));
  // A short pool still yields a playable (smaller) round; an empty one is a
  // content outage, reported like any other type's missing content.
  ensureEnough(set.card_ids, 1, challengeType, { needed: count, challengeDay: day });

  const rows = await dailyChallengesRepo.listFifaCardsByIds(set.card_ids);
  const byId = new Map(rows.map((row) => [row.id, row]));
  const ordered = set.card_ids.map((id) => byId.get(id));
  if (ordered.some((row) => row == null) || new Set(set.card_ids).size !== set.card_ids.length) {
    // Dangling or duplicate ids in a stored set mean the row was hand-edited
    // badly; refuse to serve a half-set rather than silently shrinking it.
    throw new DailyChallengeContentUnavailableError({ challengeType, challengeDay: day, reason: 'corrupt_daily_set' });
  }
  return ordered as FifaCardRow[];
}

/** `words` is null as long as HQ does not deal the days: then every field is what it always was, and there are no new ones. */
export function toFifaSessionCard(card: FifaCardRow, words: CardWords | null, rawLocale?: string) {
  const locale = words ? normalizeDailyChallengeLocale(rawLocale) : rawLocale;
  const name = (words || locale !== 'ar' ? nameIn(card, locale) : null) ?? card.name;
  const acceptedAnswers = Array.from(
    new Set([card.name, card.name_ka ?? '', ...card.accepted].map((value) => value.trim()).filter(Boolean))
  );
  return {
    id: card.id,
    edition: card.edition,
    editionLabel: card.edition_label,
    name,
    acceptedAnswers,
    overall: card.overall,
    position: card.position,
    nation: words?.say('nation', card.nation, locale) ?? card.nation,
    nationCode: card.nation_code,
    // The website and the phone apps find the badges by these two, as they stand on the card.
    league: card.league,
    club: card.club,
    ...(words && { leagueName: words.say('league', card.league, locale), clubName: words.say('club', card.club, locale) }),
    stats: { pac: card.pac, sho: card.sho, pas: card.pas, dri: card.dri, def: card.def, phy: card.phy },
    faceUrl: buildFifaFaceUrl(card.photo_id, card.photo_ver),
    difficulty: card.difficulty,
  };
}

/**
 * Card-based completions (FIFA Cards, Card Detective) are only accepted with one
 * outcome per card of today's served set — no missing, unknown or duplicate
 * cards — and the score is derived from the reported outcomes rather than
 * taken from the client: solves × 10 for FIFA Cards, clue coins left on solved
 * cards for Card Detective. Without a served set there is nothing to complete.
 * (The individual `solved` / `coinsLeft` values are still client-reported and
 * bounded by the type's ceiling; server-side guess validation is a
 * platform-wide follow-up shared with every other daily type.)
 */
async function reconcileCardOutcomes(
  challengeType: DailyChallengeType,
  day: string,
  score: number,
  outcomes: DailyChallengeCardOutcomeInput[] | undefined
): Promise<{ score: number; outcomes: DailyChallengeCardOutcomeInput[] }> {
  if (challengeType !== 'fifaCards' && challengeType !== 'cardDetective') {
    return { score, outcomes: [] };
  }
  const label = challengeType === 'fifaCards' ? 'FIFA Cards' : 'Card Detective';
  const set = await CARD_SET_REPO[challengeType].get(day);
  if (!set || set.card_ids.length === 0) {
    throw new ValidationError(`No ${label} set has been served today`, { challengeDay: day });
  }
  if (!outcomes || outcomes.length !== set.card_ids.length) {
    throw new ValidationError(`${label} completion must report one outcome per card in today's set`, {
      expected: set.card_ids.length,
      received: outcomes?.length ?? 0,
    });
  }
  const allowed = new Set(set.card_ids);
  const seen = new Set<string>();
  const maxClues = challengeType === 'fifaCards' ? FIFA_CARDS_MAX_CLUES : CARD_DETECTIVE_MAX_CLUES;
  for (const outcome of outcomes) {
    if (!allowed.has(outcome.cardId)) {
      throw new ValidationError("Outcome references a card that is not in today's set", { cardId: outcome.cardId });
    }
    if (seen.has(outcome.cardId)) {
      throw new ValidationError('Duplicate card outcome', { cardId: outcome.cardId });
    }
    if (outcome.cluesRevealed > maxClues) {
      throw new ValidationError('Too many clues revealed for this challenge', { cardId: outcome.cardId, max: maxClues });
    }
    seen.add(outcome.cardId);
  }

  if (challengeType === 'fifaCards') {
    const solved = outcomes.filter((outcome) => outcome.solved).length;
    return {
      score: solved * FIFA_CARDS_POINTS_PER_SOLVE,
      outcomes: outcomes.map((outcome) => ({ cardId: outcome.cardId, solved: outcome.solved, cluesRevealed: outcome.cluesRevealed })),
    };
  }

  // Card Detective: each outcome must say how many clue coins were left; an
  // unsolved card scores nothing regardless.
  let total = 0;
  const normalized = outcomes.map((outcome) => {
    const coinsLeft = outcome.coinsLeft;
    if (coinsLeft == null || !Number.isInteger(coinsLeft) || coinsLeft < 0 || coinsLeft > CARD_DETECTIVE_START_COINS) {
      throw new ValidationError('Card Detective outcomes must report coins left (0..100)', { cardId: outcome.cardId });
    }
    if (outcome.solved) total += coinsLeft;
    return { cardId: outcome.cardId, solved: outcome.solved, cluesRevealed: outcome.cluesRevealed, coinsLeft };
  });
  return { score: total, outcomes: normalized };
}

function ensureEnough<T>(
  items: T[],
  needed: number,
  challengeType: DailyChallengeType,
  details: object
): T[] {
  if (items.length < needed) {
    throw new DailyChallengeContentUnavailableError({
      challengeType,
      needed,
      available: items.length,
      ...details,
    });
  }
  return items;
}

async function ensureActiveCategories(
  challengeType: DailyChallengeType,
  categoryIds: string[]
): Promise<void> {
  if (categoryIds.length === 0) {
    return;
  }

  const categories = await categoriesRepo.listByIds(categoryIds);
  const activeIds = new Set(categories.filter((row) => row.is_active).map((row) => row.id));
  const invalidIds = categoryIds.filter((categoryId) => !activeIds.has(categoryId));

  if (invalidIds.length > 0) {
    throw new ValidationError('Daily challenge references inactive or missing categories', {
      challengeType,
      invalidCategoryIds: invalidIds,
    });
  }
}

function getDefinition(challengeType: DailyChallengeType) {
  return DAILY_CHALLENGE_DEFINITIONS[challengeType];
}

function getDefinitionText(value: DailyChallengeLocalizedText, locale?: string): string {
  return getLocalizedString(value as unknown as Json, getLocalizationOptions(locale, value.en));
}

function getDefinitionTitle(challengeType: DailyChallengeType, locale?: string): string {
  return getDefinitionText(getDefinition(challengeType).title, locale);
}

function getDefinitionDescription(challengeType: DailyChallengeType, locale?: string): string {
  return getDefinitionText(getDefinition(challengeType).description, locale);
}

function getQuestionTypeForChallenge(challengeType: DailyChallengeType): QuestionType | null {
  switch (challengeType) {
    case 'moneyDrop':
      return 'mcq_single';
    case 'trueFalse':
      return 'true_false';
    case 'countdown':
      return 'countdown_list';
    case 'clues':
      return 'clue_chain';
    case 'putInOrder':
      return 'put_in_order';
    case 'imposter':
      return 'imposter_multi_select';
    case 'careerPath':
      return 'career_path';
    case 'highLow':
      return 'high_low';
    case 'footballLogic':
      return 'football_logic';
    case 'missingXi':
      return 'missing_xi';
    case 'passChain':
      return 'pass_chain';
    case 'statSniper':
      return 'stat_sniper';
    case 'fifaCards':
    case 'cardDetective':
      // Cards live in fifa_cards, not in the questions pool.
      return null;
  }
}

/**
 * Coins paid per score point for each challenge type. Score semantics:
 * number of correct answers (trueFalse/imposter/careerPath/highLow),
 * answers found (countdown), or leftover budget (moneyDrop — paid 1:1,
 * capped at MONEY_DROP_COIN_CAP).
 */
const COINS_PER_SCORE_POINT: Record<DailyChallengeType, number> = {
  moneyDrop: 1, // leftover budget paid 1:1 (capped below)
  trueFalse: 200,
  countdown: 75,
  imposter: 500,
  careerPath: 300,
  highLow: 400,
  clues: 20,
  putInOrder: 20,
  footballLogic: 20,
  missingXi: 30, // per shirt named: 3 squads × 11 shirts → 990 coins for a perfect day
  passChain: 150, // per puzzle solved: 2 puzzles → 300 coins for a perfect day
  statSniper: 3, // score = accuracy 0–100 → 300 coins for a perfect day
  fifaCards: 1, // 10 points per solved card → at most 100 coins/day
  cardDetective: 0.1, // coins left per solved card (≤1,000/day) → at most 100 coins/day
};

const MONEY_DROP_COIN_CAP = 1500;

/**
 * Per-round ceilings for the two types whose score is bounded by payload
 * content rather than settings (countdown counts every answer found across a
 * round's answer groups; highLow counts every correct matchup). Payloads have
 * no schema maximum, so these are deliberately generous gameplay ceilings —
 * their job is to stop minted scores, not to referee a perfect round.
 */
const COUNTDOWN_MAX_ANSWERS_PER_ROUND = 25;
// The daily Countdown client plays exactly two rounds regardless of config
// (CountdownGame.tsx slices to 2), so extra configured rounds can't score.
const COUNTDOWN_PLAYED_ROUNDS = 2;
const CLUES_MAX_POINTS_PER_QUESTION = 100;
const PUT_IN_ORDER_POINTS_PER_ROUND = 100;

/**
 * Highest score a legitimate round of this type can produce, derived from the
 * challenge's settings. Settings that don't parse fail closed: a session could
 * never have been issued from them (getChallengeSession parses strictly), so a
 * completion against them is not a real round.
 */
export function getMaxScoreForCompletion(challengeType: DailyChallengeType, settings: unknown): number {
  const schema = dailyChallengeSettingsSchemas[challengeType];
  const parsed = schema.safeParse(settings);
  if (!parsed.success) {
    throw new ValidationError('Invalid daily challenge settings', parsed.error.flatten());
  }
  const s = parsed.data as unknown as { questionCount?: number; roundCount?: number; startingMoney?: number; cardCount?: number; squadCount?: number; puzzleCount?: number };
  const questionCount = s.questionCount ?? 20;
  const roundCount = s.roundCount ?? 10;

  switch (challengeType) {
    case 'moneyDrop':
      return s.startingMoney ?? 100000;
    case 'trueFalse':
    case 'imposter':
    case 'careerPath':
    case 'footballLogic':
      return questionCount;
    case 'missingXi':
      return (s.squadCount ?? 3) * 11;
    case 'passChain':
      return s.puzzleCount ?? 2;
    case 'statSniper':
      // Score is the average proximity (0–100) over the round, not a sum, so a day is always out of 100.
      return 100;
    case 'clues':
      return questionCount * CLUES_MAX_POINTS_PER_QUESTION;
    case 'putInOrder':
      return roundCount * PUT_IN_ORDER_POINTS_PER_ROUND;
    case 'countdown':
      return Math.min(roundCount, COUNTDOWN_PLAYED_ROUNDS) * COUNTDOWN_MAX_ANSWERS_PER_ROUND;
    case 'highLow':
      // One point per round cleared (HighLowGame.resolveRound), not per matchup.
      return roundCount;
    case 'fifaCards':
      return (s.cardCount ?? 10) * FIFA_CARDS_POINTS_PER_SOLVE;
    case 'cardDetective':
      return (s.cardCount ?? 10) * CARD_DETECTIVE_START_COINS;
  }
}

function clampScoreForCompletion(challengeType: DailyChallengeType, score: number, settings: unknown): number {
  const normalizedScore = Math.max(0, Math.floor(score));
  return Math.min(normalizedScore, getMaxScoreForCompletion(challengeType, settings));
}

function getCoinsAwardedForCompletion(challengeType: DailyChallengeType, score: number): number {
  const normalizedScore = Math.max(0, Math.floor(score));

  if (challengeType === 'moneyDrop') {
    return Math.min(normalizedScore, MONEY_DROP_COIN_CAP);
  }

  // Fractional rates (Card Detective) must never mint fractional coins.
  return Math.floor(normalizedScore * COINS_PER_SCORE_POINT[challengeType]);
}

function toAvailableCategoryOption(row: DailyChallengeAvailableCategoryRow) {
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    questionCount: row.question_count,
    easyCount: row.easy_count,
    mediumCount: row.medium_count,
    hardCount: row.hard_count,
  };
}

function parsePayloadOfType<TType extends QuestionPayloadType>(
  row: QuestionContentRow,
  questionType: TType
): PayloadOfType<TType> | null {
  const parsed = questionPayloadSchema.safeParse(row.payload);
  if (!parsed.success || parsed.data.type !== questionType) {
    return null;
  }
  return parsed.data as PayloadOfType<TType>;
}

function getQuestionCategory(row: QuestionContentRow, locale?: string): string {
  return getLocalizedString(row.category_name, getLocalizationOptions(locale, 'Football'));
}

function getLegacyPayloadPrompt(payload: Json | null, locale?: string): string | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return null;
  }

  const candidate = payload as Record<string, unknown>;
  const promptValue =
    candidate.prompt ??
    candidate.question ??
    candidate.title ??
    candidate.stem;

  if (typeof promptValue === 'string') {
    const normalized = promptValue.trim();
    return normalized.length > 0 ? normalized : null;
  }

  if (promptValue && typeof promptValue === 'object' && !Array.isArray(promptValue)) {
    const localizedPrompt = getLocalizedString(promptValue as Json, getLocalizationOptions(locale, '')).trim();
    return localizedPrompt.length > 0 ? localizedPrompt : null;
  }

  return null;
}

function parseStringifiedLocalizedPrompt(value: string, locale?: string): string | null {
  const normalized = value.trim();
  if (!normalized.startsWith('{') || !normalized.endsWith('}')) {
    return null;
  }

  try {
    const parsed: unknown = JSON.parse(normalized);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }

    const prompt = getLocalizedString(parsed as Json, getLocalizationOptions(locale, '')).trim();
    return prompt.length > 0 ? prompt : null;
  } catch {
    return null;
  }
}

function getPromptText(value: Json | null, locale?: string): string | null {
  if (typeof value === 'string') {
    const localizedPrompt = parseStringifiedLocalizedPrompt(value, locale);
    if (localizedPrompt) {
      return localizedPrompt;
    }

    const normalized = value.trim();
    return normalized.length > 0 ? normalized : null;
  }

  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }

  const prompt = getLocalizedString(value, getLocalizationOptions(locale, '')).trim();
  return prompt.length > 0 ? prompt : null;
}

function getQuestionPrompt(row: QuestionContentRow, locale?: string): string {
  const prompt = getPromptText(row.prompt, locale);
  if (prompt) {
    return prompt;
  }

  const legacyPrompt = getLegacyPayloadPrompt(row.payload, locale);
  if (legacyPrompt) {
    return legacyPrompt;
  }

  return 'Question';
}

function getOptionalQuestionPrompt(row: QuestionContentRow, locale?: string): string | null {
  const prompt = getQuestionPrompt(row, locale);
  return prompt === 'Question' ? null : prompt;
}

function getQuestionPromptOrFallback(row: QuestionContentRow, fallback: string, locale?: string): string {
  const prompt = getOptionalQuestionPrompt(row, locale);
  return prompt ?? fallback;
}

// --- Pass Chain helpers -------------------------------------------------------
type PassChainClub = { key: string; kind?: 'club' | 'manager'; en: string; ka?: string; es?: string; de?: string; id?: string; ar?: string; it?: string; fr?: string; el?: string };
const PASS_CHAIN_UNIVERSE_TTL_MS = 10 * 60 * 1000;
interface PassChainUniverse {
  loadedAt: number;
  players: PassChainPlayerRow[];
  byId: Map<string, PassChainPlayerRow>;
  byTm: Map<number, PassChainPlayerRow>;
  /** Two ids are one footballer: he may be held twice. */
  oneMan: (a: string, b: string) => boolean;
  records: (id: string) => readonly string[];
}
let passChainUniverseCache: PassChainUniverse | null = null;

const PASS_CHAIN_GAP_DEDUPE_MS = 2 * 60_000;
const passChainGapSeen = new Map<string, number>();
/** True the first time (place, text) is seen in the window; the map is pruned as it grows. */
function passChainGapFresh(place: string, text: string): boolean {
  const now = Date.now();
  const key = `${place}|${text.trim().toLowerCase()}`;
  const at = passChainGapSeen.get(key);
  if (at !== undefined && now - at < PASS_CHAIN_GAP_DEDUPE_MS) return false;
  if (passChainGapSeen.size >= 5_000) {
    for (const [k, t] of passChainGapSeen) if (now - t >= PASS_CHAIN_GAP_DEDUPE_MS) passChainGapSeen.delete(k);
    if (passChainGapSeen.size >= 5_000) passChainGapSeen.clear();
  }
  passChainGapSeen.set(key, now);
  return true;
}

/**
 * "unknown" also covers a name two players share that the step cannot tell apart. Stateless: the same text at the same
 * place is counted once per 2 minutes per replica, absorbing client retries.
 */
function notePassChain(universe: { players: PassChainPlayerRow[] }, boardKey: string, text: string, verdict: 'unknown' | 'accepted' | 'miss', locale?: string, resolvedId?: string): void {
  if (!passChainGapFresh(`${boardKey}|${verdict}`, text)) return;
  void revisionOfLong(universe.players).catch(() => '-').then((revision) => {
    contentGaps.record({ game: 'pass_chain', mode: 'daily', boardKey, context: `pass_chain_players|${revision}`, verdict, text, locale, ...(resolvedId && { resolvedId }) });
  }).catch(() => undefined);
}

/**
 * A known footballer who shares nothing with the chain's end: a club may be missing in our data, so the pair is written
 * down as `puzzle#end`. Trying the target too early, or somebody who is in the
 * chain already, is an ordinary move and says nothing about the data.
 */
function notePassChainMiss(universe: { players: PassChainPlayerRow[] }, puzzleId: string, text: string, at: { from: PassChainPlayerRow; target: PassChainPlayerRow; tried: PassChainPlayerRow; chain?: readonly string[] }, locale?: string): void {
  if (at.tried.id === at.from.id || at.tried.id === at.target.id || at.chain?.includes(at.tried.id)) return;
  notePassChain(universe, `${puzzleId}#${at.from.id}`, text, 'miss', locale, at.tried.id);
}

async function loadPassChainUniverse(maxAgeMs = PASS_CHAIN_UNIVERSE_TTL_MS): Promise<PassChainUniverse> {
  if (passChainUniverseCache && Date.now() - passChainUniverseCache.loadedAt < maxAgeMs) return passChainUniverseCache;
  return readPassChainUniverse();
}

async function readPassChainUniverse(): Promise<PassChainUniverse> {
  const players = await dailyChallengesRepo.listAllPassChainPlayers();
  // Read here, not from the shared names: those may still be loading, and a server without them would link him to himself.
  const twice = new Map((await recordsOfOneMan('Pass Chain', readPassChainUniverse)).flatMap((ids) => ids.map((id) => [id, ids] as const)));
  const readAt = Date.now();
  await preparePassChainNames(players);
  passChainUniverseCache = {
    loadedAt: readAt,
    players,
    byId: new Map(players.map((p) => [p.id, p])),
    byTm: new Map(players.map((p) => [p.tm_id, p])),
    records: (id) => twice.get(id) ?? [id],
    oneMan: (a, b) => a === b || (twice.get(a)?.includes(b) ?? false),
  };
  return passChainUniverseCache;
}

function passChainClubs(row: PassChainPlayerRow): PassChainClub[] {
  return Array.isArray(row.clubs) ? (row.clubs as unknown as PassChainClub[]) : [];
}

function passChainLinks(row: PassChainPlayerRow): PassChainClub[] {
  const managers = Array.isArray(row.managers) ? (row.managers as unknown as PassChainClub[]) : [];
  return [...passChainClubs(row).map((c) => ({ ...c, kind: 'club' as const })), ...managers.map((m) => ({ ...m, kind: 'manager' as const }))];
}

/** Everything he can be linked by: the clubs and coaches of each record the pool has of him, his own first. */
function linksOf({ byId, records }: PassChainUniverse, row: PassChainPlayerRow): PassChainClub[] {
  const others = records(row.id).flatMap((id) => (id === row.id ? [] : byId.get(id) ?? []));
  if (others.length === 0) return passChainLinks(row);
  const seen = new Set<string>();
  const each = [row, ...others].flatMap(passChainLinks).filter(({ key }) => !seen.has(key) && seen.add(key));
  // Clubs before coaches, as for a man with one record.
  return [...each.filter(({ kind }) => kind === 'club'), ...each.filter(({ kind }) => kind !== 'club')];
}

/** How a name is read at this point of the chain; of namesakes that all fit, the one with the most ways onward. */
const passChainStep = (universe: PassChainUniverse, from: PassChainPlayerRow, target: PassChainPlayerRow, chain: readonly string[] = []): PassChainStep<PassChainPlayerRow> => ({
  links: (row) => !universe.oneMan(row.id, from.id) && sharedClub(universe, from, row) !== null,
  reaches: (row) => universe.oneMan(row.id, target.id) || sharedClub(universe, row, target) !== null,
  used: (row) => chain.some((id) => universe.oneMan(id, row.id)),
  weight: (row) => linksOf(universe, row).length,
  records: universe.records,
});

/** A footballer who already stands in the puzzle under his other id is that one: the target, or a link that is used. */
const passChainPlayerMeant = ({ byId, oneMan }: PassChainUniverse, row: PassChainPlayerRow, inPuzzle: readonly string[]): PassChainPlayerRow =>
  byId.get(inPuzzle.find((id) => oneMan(id, row.id)) ?? row.id) ?? row;

/** Shared club first, shared coach otherwise. */
function sharedClub(universe: PassChainUniverse, a: PassChainPlayerRow, b: PassChainPlayerRow): PassChainClub | null {
  const keys = new Set(linksOf(universe, b).map((link) => link.key));
  return linksOf(universe, a).find((link) => keys.has(link.key)) ?? null;
}

/**
 * Cooperatively sliced three-pass bridge check: returns true iff some footballer in `universe.players` (other than
 * `from` and `target`) shares a club or coach with `from` and another with `target`. Precomputes `from`/`target`
 * link-key sets once and yields via `pacer()` so scanning 20,000+ players never stalls the game server.
 */
export async function hasPassChainBetween(
  universe: Pick<PassChainUniverse, 'players' | 'byId' | 'records' | 'oneMan'>,
  from: PassChainPlayerRow,
  target: PassChainPlayerRow,
  pace: () => Promise<void> = pacer(5),
): Promise<boolean> {
  const full = universe as PassChainUniverse;
  const fromKeys = new Set(linksOf(full, from).map((link) => link.key));
  const targetKeys = new Set(linksOf(full, target).map((link) => link.key));
  if (fromKeys.size === 0 || targetKeys.size === 0) return false;
  for (let i = 0; i < universe.players.length; i += 1) {
    const x = universe.players[i]!;
    if (!universe.oneMan(x.id, from.id) && !universe.oneMan(x.id, target.id)) {
      let hitFrom = false;
      let hitTarget = false;
      for (const link of linksOf(full, x)) {
        if (!hitFrom && fromKeys.has(link.key)) hitFrom = true;
        if (!hitTarget && targetKeys.has(link.key)) hitTarget = true;
        if (hitFrom && hitTarget) return true;
      }
    }
    if ((i & 63) === 63) await pace();
  }
  return false;
}

/**
 * The footballers of a puzzle as the game knows them now, each with the clubs and coaches of all his records, and whether
 * a third man fits right between its two ends (asked only for a longer way). A minute old at most.
 */
export async function passChainNow(puzzle: { start_tm_id: number; target_tm_id: number; solution: ReadonlyArray<{ tm_id: number }> }): Promise<{ men: Array<{ tm_id: number; name: Json; clubs: PassChainClub[]; coaches: string[] }>; between: boolean }> {
  const universe = await loadPassChainUniverse(60_000);
  const ids = [puzzle.start_tm_id, ...puzzle.solution.map((s) => s.tm_id)];
  const rows = ids.flatMap((id) => universe.byTm.get(id) ?? []);
  const [from, target] = [puzzle.start_tm_id, puzzle.target_tm_id].map((id) => universe.byTm.get(id));
  const between = puzzle.solution.length > 2 && !!from && !!target && await hasPassChainBetween(universe, from, target);
  return {
    men: rows.map((row) => { const links = linksOf(universe, row); return { tm_id: row.tm_id, name: row.name, clubs: links.filter((l) => l.kind === 'club'), coaches: links.filter((l) => l.kind === 'manager').map((l) => l.key) }; }),
    between,
  };
}

function toPassChainSessionPlayer(row: PassChainPlayerRow, locale?: string) {
  return {
    id: row.id,
    name: getLocalizedText(row.name, 'Player', locale),
    clubs: passChainClubs(row).map((club) => getLocalizedText(club as unknown as Json, club.en, locale)),
    imageUrl: row.image_url,
  };
}

function getLocalizedText(value: Json, fallback: string, locale?: string): string {
  const localized = getLocalizedString(value, getLocalizationOptions(locale, fallback)).trim();
  return localized.length > 0 ? localized : fallback;
}

function getQuestionClue(explanation: Json | null, locale?: string): string | null {
  if (!explanation) {
    return null;
  }

  const clue = getLocalizedString(explanation, getLocalizationOptions(locale, '')).trim();
  return clue.length > 0 ? clue : null;
}

async function listAvailableCategoriesForChallenge(challengeType: DailyChallengeType) {
  const questionType = getQuestionTypeForChallenge(challengeType);
  if (!questionType) return [];
  const rows = await dailyChallengesRepo.listAvailableCategoriesByQuestionType(questionType);
  return rows.map(toAvailableCategoryOption);
}

async function ensureEligibleCategories(
  challengeType: DailyChallengeType,
  categoryIds: string[]
): Promise<void> {
  if (categoryIds.length === 0) {
    return;
  }

  const availableCategories = await listAvailableCategoriesForChallenge(challengeType);
  const availableCategoryIds = new Set(availableCategories.map((category) => category.id));
  const invalidIds = categoryIds.filter((categoryId) => !availableCategoryIds.has(categoryId));

  if (invalidIds.length > 0) {
    throw new ValidationError('Daily challenge references categories without eligible question content', {
      challengeType,
      invalidCategoryIds: invalidIds,
      requiredQuestionType: getQuestionTypeForChallenge(challengeType),
    });
  }
}

function toListItem(
  config: DailyChallengeConfigRow,
  completion: DailyChallengeCompletionRow | undefined,
  locale?: string
) {
  const definition = getDefinition(config.challenge_type);
  return {
    challengeType: config.challenge_type,
    title: getDefinitionText(definition.title, locale),
    description: getDefinitionText(definition.description, locale),
    iconToken: definition.iconToken,
    coinReward: completion?.coins_awarded ?? (isRewardsEnabled() ? 0 : config.coin_reward),
    xpReward: config.xp_reward,
    showOnHome: config.show_on_home,
    completedToday: completion != null,
    availableToday: completion == null,
  };
}

type DailyItem<TType extends QuestionPayloadType> = { row: QuestionContentRow; payload: PayloadOfType<TType> };

async function listTypedQuestionRows<TType extends QuestionPayloadType>(
  categoryIds: string[],
  questionType: TType,
  options?: { limit?: number; excludeImagePayloads?: boolean; firstOptionCorrect?: boolean }
): Promise<Array<{ row: QuestionContentRow; payload: PayloadOfType<TType> }>> {
  const cacheKey = sharedDailyContentKey(
    'rows',
    questionType,
    categoryIds,
    options?.limit,
    options?.excludeImagePayloads,
    options?.firstOptionCorrect
  );
  const rows = await getOrLoadJson(cacheKey, DAILY_CONTENT_CACHE_TTL_SECONDS, () =>
    dailyChallengesRepo.listPublishedQuestionsByTypeAndCategories(
      questionType,
      categoryIds,
      options
    )
  );

  return typedRows(rows, questionType);
}

function typedRows<TType extends QuestionPayloadType>(rows: QuestionContentRow[], questionType: TType): Array<DailyItem<TType>> {
  return rows
    .map((row) => {
      const payload = parsePayloadOfType(row, questionType);
      return payload ? { row, payload } : null;
    })
    .filter((item): item is { row: QuestionContentRow; payload: PayloadOfType<TType> } => item !== null);
}

function sharedDailyContentKey(
  kind: 'rows' | 'count',
  questionType: QuestionPayloadType,
  categoryIds: string[],
  limit?: number,
  excludeImagePayloads?: boolean,
  firstOptionCorrect?: boolean
): string {
  const identity = JSON.stringify([
    questionType,
    [...categoryIds].sort(),
    limit ?? null,
    excludeImagePayloads ?? false,
    // Appended only when set, so the existing cache keys stay unchanged.
    ...(firstOptionCorrect === undefined ? [] : [firstOptionCorrect]),
  ]);
  const digest = createHash('sha256').update(identity).digest('hex');
  return `daily:content:v1:${kind}:${digest}`;
}

async function countPublishedQuestions(
  questionType: QuestionPayloadType,
  categoryIds: string[]
): Promise<number> {
  const cacheKey = sharedDailyContentKey('count', questionType, categoryIds);
  return getOrLoadJson(cacheKey, DAILY_CONTENT_CACHE_TTL_SECONDS, () =>
    dailyChallengesRepo.countPublishedQuestionsByTypeAndCategories(questionType, categoryIds)
  );
}

async function getContentAvailabilityDetails<TType extends QuestionPayloadType>(
  categoryIds: string[],
  questionType: TType,
  validRows: Array<{ row: QuestionContentRow; payload: PayloadOfType<TType> }>
): Promise<ContentAvailabilityDetails> {
  const rawPublishedInSelectedCategories =
    await countPublishedQuestions(questionType, categoryIds);

  if (categoryIds.length === 0) {
    return {
      categoryIds,
      questionType,
      rawPublishedInSelectedCategories,
      validPublishedInSelectedCategories: validRows.length,
    };
  }

  const allValidRows = await listTypedQuestionRows([], questionType);
  const rawPublishedAcrossAllCategories =
    await countPublishedQuestions(questionType, []);

  return {
    categoryIds,
    questionType,
    rawPublishedInSelectedCategories,
    validPublishedInSelectedCategories: validRows.length,
    rawPublishedAcrossAllCategories,
    validPublishedAcrossAllCategories: allValidRows.length,
  };
}

type DailyLevels = Map<string, QuestionContentRow['difficulty']>;
// One in-flight read per game and day, including a cached fallback during a database incident.
const levelsCache = new Map<string, { day: string; until: number; levels: Promise<DailyLevels> }>();
function dailyLevels(game: 'statSniper' | 'missingXi', day: string, changed: boolean): Promise<DailyLevels> {
  if (!changed) return Promise.resolve(new Map());
  const cached = levelsCache.get(game);
  if (cached?.day === day && cached.until > Date.now()) return cached.levels;
  const levels = (async (): Promise<DailyLevels> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        dailyChallengesRepo.learnedLevels(game, day),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Level read timed out')), 1000); }),
      ]);
    } catch (err) {
      logger.warn({ err, game, day }, 'Using original daily question levels for ten minutes');
      return new Map();
    } finally {
      clearTimeout(timer);
    }
  })();
  levelsCache.set(game, { day, until: Date.now() + 600_000, levels });
  return levels;
}

/** Everybody gets the same cards of the day in these: nothing in them is drawn for one player. */
const SAME_FOR_ALL: ReadonlySet<DailyChallengeType> = new Set(['statSniper', 'fifaCards', 'cardDetective']);

/** What a game's settings call the number of its questions. */
const COUNT_KEY: Record<LocalDaily, string> = { moneyDrop: 'questionCount', careerPath: 'questionCount', missingXi: 'squadCount', countdown: 'roundCount' };

/** Pure: what a game can deal. Money Drop shows no picture, and a line-up reaches players only when a second source (UEFA / Wikipedia) confirmed it. */
const dealable = (locale?: string) => ({ row, payload }: { row: QuestionContentRow; payload: PayloadOfType<QuestionPayloadType> }): boolean => {
  if (payload.type === 'missing_xi') return Boolean(payload.verified);
  return payload.type !== 'mcq_single' || (getOptionalQuestionPrompt(row, locale) !== null && (payload as { image?: unknown }).image == null);
};

/** The questions of a set, whatever its game calls them. */
const guestItems = (session: unknown): Array<{ id: string }> => { const s = session as Record<string, Array<{ id: string }> | undefined>; return s.questions ?? s.squads ?? s.rounds ?? []; };

export const dailyChallengesService = {
  /** The question types a member's own set is drawn from, where there is more than one category to draw from (no ids: all of them). */
  async drawnQuestionTypes(): Promise<Array<{ type: QuestionType; categoryIds: string[] }>> {
    const configs = await dailyChallengesRepo.listConfigs(true);
    return configs.flatMap((row) => {
      const type = SAME_FOR_ALL.has(row.challenge_type) ? null : getQuestionTypeForChallenge(row.challenge_type);
      const ids = (row.settings as { categoryIds?: unknown } | null)?.categoryIds;
      const categoryIds = Array.isArray(ids) ? ids.map(String) : [];
      return type && categoryIds.length !== 1 ? [{ type, categoryIds }] : [];
    });
  },

  async listActiveChallenges(userId: string, locale?: string) {
    const day = getDailyChallengeDay();
    const [configs, completions] = await Promise.all([
      dailyChallengesRepo.listConfigs(true),
      dailyChallengesRepo.listCompletionsForUserOnDay(userId, day),
    ]);
    const knownConfigs = configs.filter(isKnownDailyChallengeConfig);
    const completionByType = new Map(completions.map((item) => [item.challenge_type, item]));

    return knownConfigs.map((config) => toListItem(config, completionByType.get(config.challenge_type), locale));
  },

  /**
   * "Up next" for the completion screen: rank the challenges this player can
   * still start today by what other players are finishing (trending), what
   * they themselves play least (freshness) and what resembles the one they
   * just finished (tags), with a diversity rule across the picks.
   */
  async listRecommendations(userId: string, justPlayed?: string, limit = 2, locale?: string) {
    const day = getDailyChallengeDay();
    // 14 days is long enough to see a habit, short enough to stay current.
    const since = new Date(Date.parse(`${day}T00:00:00Z`) - 13 * 86_400_000)
      .toISOString()
      .slice(0, 10);
    const [configs, completions, playersToday, userPlays] = await Promise.all([
      dailyChallengesRepo.listConfigs(true),
      dailyChallengesRepo.listCompletionsForUserOnDay(userId, day),
      dailyChallengesRepo.countCompletionsByTypeOnDay(day),
      dailyChallengesRepo.countCompletionsForUserSince(userId, since),
    ]);
    const doneToday = new Set(completions.map((row) => row.challenge_type));
    const candidates = configs
      .filter(isKnownDailyChallengeConfig)
      .map((row) => row.challenge_type)
      .filter((type) => !doneToday.has(type) && type !== justPlayed);

    const ranked = rankDailyChallenges({
      candidates,
      playersToday: new Map(playersToday.map((row) => [row.challenge_type, row.players])),
      playsByUser: new Map(userPlays.map((row) => [row.challenge_type, row.plays])),
      justPlayed: (justPlayed ?? null) as never,
    }, limit);

    const configByType = new Map(configs.map((row) => [row.challenge_type, row]));
    return ranked
      .map((item) => {
        const config = configByType.get(item.challengeType);
        if (!config) return null;
        return { ...toListItem(config, undefined, locale), reason: item.reason };
      })
      .filter((item): item is NonNullable<typeof item> => item !== null);
  },

  async getComebackState(userId: string) {
    const today = getDailyChallengeDay();
    const [completionDays, reminder, canReceiveReminder] = await Promise.all([
      dailyChallengesRepo.listDistinctCompletionDays(userId, today),
      dailyChallengesRepo.getPendingReminder(userId),
      dailyChallengesRepo.canReceiveReminderEmail(userId),
    ]);
    const projectedDays = completionDays.includes(today)
      ? completionDays
      : [today, ...completionDays];

    return {
      projectedStreakDays: consecutiveDailyStreakDays(projectedDays, today),
      tomorrowBonusCoins: comebackBonusCoins(),
      rewardEnabled: config.DAILY_COMEBACK_REWARDS_ENABLED && !isRewardsEnabled(),
      remindersEnabled: config.DAILY_REMINDERS_ENABLED && emailEnabled() && canReceiveReminder,
      reminderScheduled: reminder != null,
      reminderAt: reminder?.remind_at ?? null,
    };
  },

  async setComebackReminder(userId: string, enabled: boolean) {
    if (!enabled) {
      await dailyChallengesRepo.cancelReminder(userId);
      return { enabled: false as const, reminderAt: null };
    }
    if (
      !config.DAILY_REMINDERS_ENABLED
      || !emailEnabled()
      || !await dailyChallengesRepo.canReceiveReminderEmail(userId)
    ) {
      throw new ValidationError('Daily Challenge reminders are not enabled');
    }
    const reminder = await dailyChallengesRepo.upsertReminder(userId, nextDailyReminderAt());
    return { enabled: true as const, reminderAt: reminder.remind_at };
  },

  async listAdminConfigs() {
    const configs = (await dailyChallengesRepo.listConfigs(false)).filter(isKnownDailyChallengeConfig);
    const categoryOptionsByType = new Map(
      await Promise.all(
        configs.map(async (config) => [
          config.challenge_type,
          await listAvailableCategoriesForChallenge(config.challenge_type),
        ] as const)
      )
    );

    return configs.map((config) => ({
      ...toListItem(config, undefined),
      isActive: config.is_active,
      sortOrder: config.sort_order,
      settings: this.parseSettings(config.challenge_type, config.settings),
      availableCategories: categoryOptionsByType.get(config.challenge_type) ?? [],
    }));
  },

  async updateConfig(
    challengeType: DailyChallengeType,
    input: {
      isActive: boolean;
      sortOrder: number;
      showOnHome: boolean;
      coinReward: number;
      xpReward: number;
      settings: unknown;
    }
  ) {
    const settings = this.parseSettings(challengeType, input.settings);
    const categoryIds = this.extractCategoryIds(challengeType, settings);

    await ensureActiveCategories(challengeType, categoryIds);
    await ensureEligibleCategories(challengeType, categoryIds);

    const config = await dailyChallengesRepo.upsertConfig({
      challengeType,
      ...input,
      settings,
    });

    const availableCategories = await listAvailableCategoriesForChallenge(challengeType);

    return {
      ...toListItem(config, undefined),
      isActive: config.is_active,
      sortOrder: config.sort_order,
      settings: this.parseSettings(config.challenge_type, config.settings),
      availableCategories,
    };
  },

  parseSettings(challengeType: DailyChallengeType, settings: unknown) {
    const schema = dailyChallengeSettingsSchemas[challengeType];
    const parsed = schema.safeParse(settings);

    if (!parsed.success) {
      throw new ValidationError('Invalid daily challenge settings', parsed.error.flatten());
    }

    return { challengeType, ...parsed.data } as DailyChallengeSettings;
  },

  extractCategoryIds(challengeType: DailyChallengeType, settings: unknown): string[] {
    const parsed = this.parseSettings(challengeType, settings);
    return parsed.categoryIds;
  },

  /** Validate one typed link of a Pass Chain: resolve the name inside the player universe, check the
   *  shared club with the chain's current end, and report whether the target is now reachable. */
  async linkPassChain(userId: string, body: { puzzleId: string; fromPlayerId: string; text: string }, locale?: string) {
    const question = await dailyChallengesRepo.getQuestionPayload(body.puzzleId);
    if (!question || question.type !== 'pass_chain') throw new NotFoundError('Puzzle not found');
    const payload = questionPayloadSchema.parse(question.payload);
    if (payload.type !== 'pass_chain') throw new NotFoundError('Puzzle not found');
    const universe = await loadPassChainUniverse();
    const from = universe.byId.get(body.fromPlayerId);
    const target = universe.byTm.get(payload.target_tm_id);
    if (!from || !target) throw new NotFoundError('Puzzle not found');
    logger.debug({ userId, puzzleId: body.puzzleId }, 'pass chain link attempt');

    const { row, why } = resolvePassChainPlayer(universe.players, body.text, passChainStep(universe, from, target));
    const none = { player: null, viaClub: null, viaKind: null, reachesTarget: false, targetClub: null, targetKind: null };
    if (!row) {
      notePassChain(universe, body.puzzleId, body.text, 'unknown', locale);
      return { status: 'unknown' as const, ...none, ...(why ? { why } : {}) };
    }
    const candidate = passChainPlayerMeant(universe, row, [from.id, target.id]);
    const via = sharedClub(universe, from, candidate);
    // The name resolved but shares nothing with the chain's end: say so with the player, not "unknown".
    if (!via || candidate.id === from.id) {
      notePassChainMiss(universe, body.puzzleId, body.text, { from, target, tried: candidate }, locale);
      return { status: 'noLink' as const, ...none, player: toPassChainSessionPlayer(candidate, locale) };
    }
    notePassChain(universe, body.puzzleId, body.text, 'accepted', locale);
    const toTarget = candidate.id === target.id ? via : sharedClub(universe, candidate, target);
    return {
      status: 'linked' as const,
      player: toPassChainSessionPlayer(candidate, locale),
      viaClub: getLocalizedText(via as Json, 'Club', locale),
      viaKind: via.kind ?? 'club',
      reachesTarget: Boolean(toTarget),
      targetClub: toTarget ? getLocalizedText(toTarget as Json, 'Club', locale) : null,
      targetKind: toTarget ? toTarget.kind ?? 'club' : null,
    };
  },

  /** Loads the Pass Chain player universe if this process has none (or it expired). */
  async warmPassChainUniverse(): Promise<void> {
    await loadPassChainUniverse();
  },

  /** The same judgement for a verified attempt: the chain's end and the target come from the attempt, not the browser. */
  async judgePassChainLink(input: { puzzleId: string; fromPlayerId: string; targetPlayerId: string; chain?: readonly string[]; text: string }, locale?: string) {
    // The caller warmed it before it took the lock of the attempt: one that expired since then is still good here.
    const universe = await loadPassChainUniverse(2 * PASS_CHAIN_UNIVERSE_TTL_MS);
    const from = universe.byId.get(input.fromPlayerId);
    const target = universe.byId.get(input.targetPlayerId);
    if (!from || !target) throw new NotFoundError('Puzzle not found');
    const { row, why } = resolvePassChainPlayer(universe.players, input.text, passChainStep(universe, from, target, input.chain));
    const none = { player: null, viaClub: null, viaKind: null, reachesTarget: false, targetClub: null, targetKind: null };
    if (!row) {
      notePassChain(universe, input.puzzleId, input.text, 'unknown', locale);
      return { status: 'unknown' as const, ...none, ...(why ? { why } : {}) };
    }
    const candidate = passChainPlayerMeant(universe, row, [from.id, target.id, ...(input.chain ?? [])]);
    const via = sharedClub(universe, from, candidate);
    if (!via || candidate.id === from.id) {
      notePassChainMiss(universe, input.puzzleId, input.text, { from, target, tried: candidate, chain: input.chain }, locale);
      return { status: 'noLink' as const, ...none, player: toPassChainSessionPlayer(candidate, locale) };
    }
    notePassChain(universe, input.puzzleId, input.text, 'accepted', locale);
    const toTarget = candidate.id === target.id ? via : sharedClub(universe, candidate, target);
    return {
      status: 'linked' as const,
      player: toPassChainSessionPlayer(candidate, locale),
      viaClub: getLocalizedText(via as Json, 'Club', locale),
      viaKind: via.kind ?? 'club',
      reachesTarget: Boolean(toTarget),
      targetClub: toTarget ? getLocalizedText(toTarget as Json, 'Club', locale) : null,
      targetKind: toTarget ? toTarget.kind ?? 'club' : null,
    };
  },

  /** Today's most accurate Stat Sniper players (top N) plus the caller's own rank. */
  async getStatSniperLeaderboard(userId: string | null, limit = 10) {
    const day = getDailyChallengeDay();
    const [rows, me] = await Promise.all([
      dailyChallengesRepo.listTopCompletionsForDay('statSniper', day, limit),
      userId ? dailyChallengesRepo.getCompletionRankForDay(userId, 'statSniper', day) : Promise.resolve(null),
    ]);
    const balls = await portraitBalls(rows.map((row) => row.user_id));
    return {
      challengeDay: day,
      entries: rows.map((row, index) => ({
        userId: row.user_id,
        rank: index + 1,
        username: row.nickname,
        avatarCustomization: row.avatar_customization,
        ballId: balls.get(row.user_id),
        country: row.country,
        score: row.score,
      })),
      me,
    };
  },

  /**
   * Today's set for a player. Guests (public game pages) get the same selection
   * rules and real content but no completion gate and no served-history: they
   * have no users row, and their play must not consume a member's history.
   */
  async getChallengeSession(userId: string, challengeType: DailyChallengeType, locale?: string, options: { guest?: boolean; /** The words of the cards, when the caller has asked for them already. */ words?: CardWords | null; /** For an attempt that stays on the server and opens its items one by one: it is told which are the local desk's, and what stands in for them. */ kept?: boolean; /** A guests' set of a country: these questions in this order. `own`: which of them are the country's, with what stands in; or `candidates`, of which at most `places` go into it. */ given?: { set: QuestionContentRow[]; country: string; own?: Array<{ local: LocalRow; spare: QuestionContentRow }>; candidates?: LocalRow[]; places?: number }; /** For a new guests' set: none of these. */ without?: ReadonlySet<string> } = {}) {
    const day = getDailyChallengeDay();
    const today = await dailyChallengesRepo.getConfig(challengeType);
    if (!today || !today.is_active) {
      throw new NotFoundError('Daily challenge not available');
    }
    // A set that is written down keeps its own number of questions, whatever the settings say by now.
    const config = options.given ? { ...today, settings: { ...(today.settings as object), [COUNT_KEY[challengeType as LocalDaily]]: options.given.set.length } } : today;

    if (!options.guest) {
      const completion = await dailyChallengesRepo.getCompletionForUserOnDay(userId, challengeType, day);
      if (completion) {
        throwAlreadyCompleted(challengeType);
      }
    }

    // Seeded sets never consult player history. For the remaining games the
    // history read can overlap loading settings and the first questions.
    const ownSet = !options.guest && !SAME_FOR_ALL.has(challengeType);
    // What is in the guests' sets of the countries goes to no member. It is known by heart; a server that has not read it lately gets it with the history.
    const unread = ownSet && isLocalDaily(challengeType) && !knowsReserve();
    const history = ownSet
      ? loadRecentlyServed(userId, unread ? challengeType : undefined)
      : Promise.resolve<RecentlyServed>({ ids: new Set<string>(), answerKeys: new Set<string>(), local: new Set<string>() });
    const reserved = async (): Promise<ReadonlySet<string>> => (unread ? (await history).reserved ?? reservedNow(challengeType) : options.without ?? (ownSet ? reservedNow(challengeType) : NO_IDS));
    // What HQ set for the player's country. Without any levels nothing below differs from a plain draw.
    const mix = ownSet ? await marketMixService.forMatch('daily_challenges', [userId]) : null;
    const levelOf = mix?.leveled.length ? ({ row }: { row: QuestionContentRow }) => mix.category(row.category_id) : undefined;
    // A wider sample, or a small category that is wanted more would seldom be in it at all.
    const sample: typeof listTypedQuestionRows = async (categoryIds, type, wanted) => {
      if (options.given) return typedRows(options.given.set, type);
      const sampled = await listTypedQuestionRows(categoryIds, type,
        levelOf && wanted?.limit ? { ...wanted, limit: Math.max(wanted.limit, Math.min(wanted.limit * 4, LEVELED_SAMPLE_MAX)) } : wanted);
      const not = await reserved();
      if (not.size === 0) return sampled;
      const left = sampled.filter(({ row }) => !not.has(row.id));
      // Out, before anything is chosen. Where that leaves too few to choose from, others are drawn; those never come back.
      if (left.length === sampled.length || left.length >= (wanted?.limit ?? 0) / 2) return left;
      return typedRows(await dailyChallengesRepo.listPublishedQuestionsByTypeAndCategories(type, categoryIds, { ...wanted, notIds: [...not] }), type);
    };
    const pick = <T extends { row: QuestionContentRow }>(items: T[], count: number, wanted: PickOptions<T>) =>
      options.given ? items.slice(0, count) : pickChallengeQuestions(items, count, levelOf ? { ...wanted, weightOf: levelOf } : wanted);
    const markQuestionsServed = options.guest
      ? async () => undefined
      : (id: string, served: Array<{ id: string; answerKeys: string[] }>) => markQuestionsServedForUser(id, served);

    /**
     * The country's own questions in a chosen set. `playable`: the game's own rule for what it
     * can deal. `keep` marks them for an attempt that opens its items one by one, with the version it was made of.
     */
    const withCountry = async <TType extends QuestionPayloadType>(type: TType, chosen: Array<DailyItem<TType>>, { hardForHard = false, among = chosen.length, playable = () => true, keysOf }: { hardForHard?: boolean; among?: number; playable?: (item: DailyItem<TType>) => boolean; keysOf?: (item: DailyItem<TType>) => string[] } = {}) => {
      type Item = DailyItem<TType>;
      const from = new Map<Item, LocalRow>();
      const choose = (found: LocalRow[], places: number) => {
        const can = found.flatMap((f): Item[] => {
          const payload = parsePayloadOfType(f.row, type);
          const item = payload && { row: f.row, payload };
          if (!item || !playable(item)) return [];
          from.set(item, f);
          return [item];
        });
        const set = withLocal(chosen, can, { places: Math.min(places, among), among, ...(keysOf && { keysOf }) });
        return { set, took: [...set.spares.keys()].map(({ row }) => row.id) };
      };
      const { given } = options;
      // As it was written down: nothing is chosen any more.
      const asWritten = () => {
        const spares = new Map(chosen.flatMap((item): Array<[Item, Item]> => {
          const own = given!.own!.find((o) => o.local.row.id === item.row.id);
          const payload = own && parsePayloadOfType(own.spare, type);
          if (!own || !payload) return [];
          from.set(item, own.local);
          return [[item, { row: own.spare, payload }]];
        }));
        return { dealt: chosen, spares };
      };
      const local = given ? (given.own ? asWritten() : choose(given.candidates ?? [], given.places ?? 0).set)
        : ownSet && localQuestionsOn(challengeType) ? await drawLocal(userId, challengeType, {
          have: [...chosen.map(({ row }) => row.id), ...await reserved()], hard: hardForHard && chosen.slice(0, among).some(({ row }) => row.difficulty === 'hard'),
        }, choose) : null;
      const { dealt, spares } = local ?? { dealt: chosen, spares: new Map<Item, Item>() };
      return {
        dealt, spares, any: local !== null,
        keep: <S extends object>(item: Item, shown: (x: Item) => S): S | (S & { desk: true; version: string; country?: string; spare: S }) => {
          const spare = options.kept ? spares.get(item) : undefined;
          return spare ? { ...shown(item), desk: true, version: from.get(item)!.version, ...(options.given && { country: options.given.country }), spare: shown(spare) } : shown(item);
        },
      };
    };

    if (challengeType === 'moneyDrop') {
      const settings = moneyDropSettingsSchema.parse(config.settings);
      const personalBestPromise = options.guest ? Promise.resolve(undefined) : loadPersonalBest(userId, challengeType, day);
      await ensureActiveCategories(config.challenge_type, settings.categoryIds);

      // Image MCQs publish as plain mcq_single, but their stem references the
      // photo ("who is pictured…") and this response schema carries no image —
      // served here they'd be unanswerable. Ranked renders the image; Money
      // Drop must skip them (359 published image MCQs sat in this pool).
      // Excluded in SQL, BEFORE the sample limit — a post-limit filter could
      // come up short in image-heavy categories. The in-memory check stays as
      // a belt-and-braces guard for cached rows.
      // A wider sample than the other dailies: the difficulty curve below needs
      // enough medium and hard rows to draw from, not just the easy majority.
      const validRows = await sample(
        settings.categoryIds,
        'mcq_single',
        { limit: settings.questionCount * 8, excludeImagePayloads: true }
      );
      const recentlyServed = await history;
      const playable = dealable(locale);
      const validQuestions = validRows.filter(playable);
      // A deliberate difficulty curve: a mix of tiers, played easy → hard, so the
      // run opens with a warm-up and the bank is tested hardest at the end.
      const selected = orderByDifficultyAscending(
        pick(
          ensureEnough(validQuestions, settings.questionCount, challengeType, { categoryIds: settings.categoryIds }),
          settings.questionCount,
          {
            idOf: ({ row }) => row.id,
            recentlyServedIds: recentlyServed.ids,
            hadLocallyIds: recentlyServed.local,
            difficultyQuota: moneyDropDifficultyQuota(settings.questionCount),
            difficultyOf: ({ row }) => row.difficulty,
          }
        ),
        ({ row }) => row.difficulty
      );
      const country = await withCountry('mcq_single', selected, { playable, keysOf: ({ payload }) => answerKeysOf(payload.options.find((o) => o.is_correct)?.text as Json) });
      const dealt = country.any ? orderByDifficultyAscending(country.dealt, ({ row }) => row.difficulty) : selected;
      await markQuestionsServed(userId, servedEntriesOf(country.dealt));
      const personalBest = await personalBestPromise;

      const shown = ({ row, payload }: (typeof selected)[number]) => ({
        id: row.id,
        category: getQuestionCategory(row, locale),
        difficulty: row.difficulty,
        prompt: getQuestionPrompt(row, locale),
        options: payload.options.map((option) => getLocalizedText(option.text as Json, 'Option', locale)),
        correctAnswerIndex: payload.options.findIndex((option) => option.is_correct),
        clue: getQuestionClue(row.explanation, locale),
      });
      return {
        challengeType,
        title: getDefinitionTitle(challengeType, locale),
        description: getDefinitionDescription(challengeType, locale),
        questionCount: settings.questionCount,
        secondsPerQuestion: settings.secondsPerQuestion,
        startingMoney: settings.startingMoney,
        ...personalBestField(personalBest),
        questions: dealt.map((item) => country.keep(item, shown)),
      };
    }

    if (challengeType === 'trueFalse') {
      const settings = trueFalseSettingsSchema.parse(config.settings);
      await ensureActiveCategories(config.challenge_type, settings.categoryIds);

      const validRows = await sample(
        settings.categoryIds,
        'true_false',
        { limit: settings.questionCount * 5 }
      );
      // Only a shortage needs the cross-category counts and full bank scan.
      const trueFalsePool = validRows.length >= settings.questionCount ? validRows : ensureEnough(
        validRows, settings.questionCount, challengeType,
        await getContentAvailabilityDetails(settings.categoryIds, 'true_false', validRows),
      );
      const recentlyServed = await history;
      // Never an all-true (or all-false) set: always pressing one side must not clear the round.
      const answerOf = ({ payload }: (typeof trueFalsePool)[number]) => payload.options[0].is_correct;
      const minEach = minimumPerAnswer(settings.questionCount);
      const rebalanceOptions = {
        idOf: ({ row }: (typeof trueFalsePool)[number]) => row.id,
        answerOf,
        minEach,
        // What a country never wants comes before a statement the player had lately, after every other.
        rankOf: (item: (typeof trueFalsePool)[number]) => (recentlyServed.ids.has(item.row.id) ? 2 : 0) + (levelOf && levelOf(item) <= 0 ? 1 : 0),
      };
      let trueFalseSet = rebalanceBinaryAnswers(
        pick(
          trueFalsePool,
          settings.questionCount,
          { idOf: ({ row }) => row.id, recentlyServedIds: recentlyServed.ids }
        ),
        trueFalsePool,
        rebalanceOptions
      );
      // The random sample can miss a rare answer entirely (a category with few false
      // statements). Then fetch that answer on its own and rebalance from the wider pool.
      const missingAnswer = [true, false].find(
        (answer) => trueFalseSet.filter((item) => answerOf(item) === answer).length < minEach
      );
      if (missingAnswer !== undefined) {
        const extraRows = await sample(
          settings.categoryIds,
          'true_false',
          { limit: settings.questionCount * 5, firstOptionCorrect: missingAnswer }
        );
        const poolIds = new Set(trueFalsePool.map(({ row }) => row.id));
        trueFalseSet = rebalanceBinaryAnswers(
          trueFalseSet,
          [...trueFalsePool, ...extraRows.filter(({ row }) => !poolIds.has(row.id))],
          rebalanceOptions
        );
      }
      const selected = shuffle(trueFalseSet);
      await markQuestionsServed(userId, servedEntriesOf(selected));

      return {
        challengeType,
        title: getDefinitionTitle(challengeType, locale),
        description: getDefinitionDescription(challengeType, locale),
        questionCount: settings.questionCount,
        secondsPerQuestion: settings.secondsPerQuestion,
        questions: selected.map(({ row, payload }) => ({
          id: row.id,
          category: getQuestionCategory(row, locale),
          difficulty: row.difficulty,
          prompt: getQuestionPrompt(row, locale),
          trueLabel: getLocalizedText(payload.options[0].text as Json, 'True', locale),
          falseLabel: getLocalizedText(payload.options[1].text as Json, 'False', locale),
          correctAnswer: payload.options[0].is_correct,
        })),
      };
    }

    if (challengeType === 'missingXi') {
      const settings = missingXiSettingsSchema.parse(config.settings);
      await ensureActiveCategories(config.challenge_type, settings.categoryIds);
      const playable = dealable(locale);
      const levels = await dailyLevels('missingXi', day, !options.given && !!config.has_learned_levels);
      const validRows = (await sample(settings.categoryIds, 'missing_xi', { limit: settings.squadCount * 40 }))
        .filter(playable).map((item) => ({ ...item, row: { ...item.row, difficulty: levels.get(item.row.id) ?? item.row.difficulty } }));
      markGameplay('poolLoaded');
      const recentlyServed = await history;
      const selected = pick(
        ensureEnough(validRows, settings.squadCount, challengeType, { categoryIds: settings.categoryIds }),
        settings.squadCount,
        {
          idOf: ({ row }) => row.id,
          recentlyServedIds: recentlyServed.ids,
          recentlyServedAnswerKeys: recentlyServed.answerKeys,
          hadLocallyIds: recentlyServed.local,
          answerKeysOf: ({ payload }) => answerKeysOf(payload.team as Json),
          // Two famous squads and one harder one per day; soft, like Football Logic.
          difficultyQuota: { easy: Math.max(1, settings.squadCount - 1), medium: 1, hard: 0 },
          difficultyOf: ({ row }) => row.difficulty,
        }
      );
      const country = await withCountry('missing_xi', selected, { playable, keysOf: ({ payload }) => answerKeysOf(payload.team as Json) });
      const [faceUrls] = await Promise.all([
        dailyChallengesRepo.listPlayerImagesByTransfermarktIds(
          Array.from(new Set(
            [...country.dealt, ...(options.kept ? country.spares.values() : [])].flatMap(({ payload }) => payload.slots.map((slot) => slot.tm_id))
              .filter((id): id is number => typeof id === 'number')
              .map(String)
          ))
        ),
        markQuestionsServed(userId, servedEntriesOf(country.dealt, ({ payload }) => answerKeysOf(payload.team as Json))),
      ]);
      markGameplay('facesLoaded');

      return {
        challengeType,
        title: getDefinitionTitle(challengeType, locale),
        description: getDefinitionDescription(challengeType, locale),
        squadCount: settings.squadCount,
        secondsPerSquad: settings.secondsPerSquad,
        squads: country.dealt.map((item) => country.keep(item, ({ row, payload }) => ({
          id: row.id,
          difficulty: row.difficulty,
          team: getLocalizedText(payload.team as Json, 'Team', locale),
          opponent: getLocalizedText(payload.opponent as Json, 'Opponent', locale),
          matchLabel: getLocalizedText(payload.match_label as Json, 'Match', locale),
          score: payload.score ?? null,
          formation: payload.formation,
          // UEFA-sourced line-ups were stored mirrored left/right; served corrected.
          slots: missingXiServedSlots(payload).map((slot) => ({
            id: slot.id,
            position: slot.position,
            number: slot.number ?? null,
            x: slot.x,
            y: slot.y,
            name: getLocalizedText(slot.name as Json, 'Player', locale),
            acceptedAnswers: mergeLocalizedAcceptedAnswers(slot.accepted_answers, slot.name as Json),
            imageUrl: (typeof slot.tm_id === 'number' && faceUrls.get(String(slot.tm_id))) || null,
          })),
        }))),
      };
    }


    const recentlyServed = await history;
    if (challengeType === 'countdown') {
      const settings = countdownSettingsSchema.parse(config.settings);
      const personalBestPromise = options.guest ? Promise.resolve(undefined) : loadPersonalBest(userId, challengeType, day);
      await ensureActiveCategories(config.challenge_type, settings.categoryIds);

      const validRows = await sample(
        settings.categoryIds,
        'countdown_list',
        { limit: settings.roundCount * 5 }
      );
      const selected = pick(
        ensureEnough(validRows, settings.roundCount, challengeType, { categoryIds: settings.categoryIds }),
        settings.roundCount,
        { idOf: ({ row }) => row.id, recentlyServedIds: recentlyServed.ids, hadLocallyIds: recentlyServed.local }
      );
      const country = await withCountry('countdown_list', selected, { among: COUNTDOWN_PLAYED_ROUNDS, hardForHard: true });
      await markQuestionsServed(userId, servedEntriesOf(country.dealt));
      const personalBest = await personalBestPromise;

      return {
        challengeType,
        title: getDefinitionTitle(challengeType, locale),
        description: getDefinitionDescription(challengeType, locale),
        roundCount: settings.roundCount,
        secondsPerRound: settings.secondsPerRound,
        ...personalBestField(personalBest),
        rounds: country.dealt.map((item) => country.keep(item, ({ row, payload }) => ({
          id: row.id,
          category: getQuestionCategory(row, locale),
          prompt: getLocalizedText(payload.prompt as Json, 'Countdown', locale),
          answerGroups: payload.answer_groups.map((group) => ({
            id: group.id,
            display: getLocalizedText(group.display as Json, 'Answer', locale),
            acceptedAnswers: mergeLocalizedAcceptedAnswers(group.accepted_answers, group.display as Json),
          })),
        }))),
      };
    }

    if (challengeType === 'clues') {
      const settings = cluesSettingsSchema.parse(config.settings);
      await ensureActiveCategories(config.challenge_type, settings.categoryIds);

      const validRows = await sample(
        settings.categoryIds,
        'clue_chain',
        // 20x: the pool holds many questions per player, so a 5x random sample
        // can be crowded by duplicated answers before tiering ever runs
        { limit: settings.questionCount * 20 }
      );
      const selected = pick(
        ensureEnough(validRows, settings.questionCount, challengeType, { categoryIds: settings.categoryIds }),
        settings.questionCount,
        {
          idOf: ({ row }) => row.id,
          recentlyServedIds: recentlyServed.ids,
          recentlyServedAnswerKeys: recentlyServed.answerKeys,
          answerKeysOf: ({ payload }) => answerKeysOf(payload.display_answer as Json),
        }
      );
      await markQuestionsServed(userId, servedEntriesOf(selected));

      return {
        challengeType,
        title: getDefinitionTitle(challengeType, locale),
        description: getDefinitionDescription(challengeType, locale),
        questionCount: settings.questionCount,
        secondsPerClueStep: settings.secondsPerClueStep,
        questions: selected.map(({ row, payload }) => ({
          id: row.id,
          category: getQuestionCategory(row, locale),
          difficulty: row.difficulty,
          displayAnswer: getLocalizedText(payload.display_answer as Json, 'Answer', locale),
          acceptedAnswers: mergeLocalizedAcceptedAnswers(payload.accepted_answers, payload.display_answer as Json),
          clues: payload.clues.map((clue) => ({
            type: clue.type,
            content: getLocalizedText(clue.content as Json, 'Clue', locale),
          })),
        })),
      };
    }

    if (challengeType === 'putInOrder') {
      const settings = putInOrderSettingsSchema.parse(config.settings);
      await ensureActiveCategories(config.challenge_type, settings.categoryIds);

      const validRows = await sample(
        settings.categoryIds,
        'put_in_order',
        { limit: settings.roundCount * 5 }
      );
      const validRounds = validRows.filter(({ payload }) => payload.items.length >= settings.itemsPerRound);
      const selected = pick(
        ensureEnough(validRounds, settings.roundCount, challengeType, { categoryIds: settings.categoryIds }),
        settings.roundCount,
        { idOf: ({ row }) => row.id, recentlyServedIds: recentlyServed.ids }
      );
      await markQuestionsServed(userId, servedEntriesOf(selected));

      return {
        challengeType,
        title: getDefinitionTitle(challengeType, locale),
        description: getDefinitionDescription(challengeType, locale),
        roundCount: settings.roundCount,
        itemsPerRound: settings.itemsPerRound,
        rounds: selected.map(({ row, payload }) => {
          const subset = pickRandom(payload.items, settings.itemsPerRound);
          return {
            id: row.id,
            category: getQuestionCategory(row, locale),
            prompt: getLocalizedText(payload.prompt as Json, 'Put in order', locale),
            direction: payload.direction,
            items: shuffle(subset).map((item) => ({
              id: item.id,
              label: getLocalizedText(item.label as Json, 'Item', locale),
              details: item.details ? getLocalizedText(item.details as Json, '', locale) : null,
              emoji: item.emoji ?? null,
              sortValue: item.sort_value,
            })),
          };
        }),
      };
    }

    if (challengeType === 'imposter') {
      const settings = imposterSettingsSchema.parse(config.settings);
      await ensureActiveCategories(config.challenge_type, settings.categoryIds);

      const validRows = await sample(
        settings.categoryIds,
        'imposter_multi_select',
        { limit: settings.questionCount * 5 }
      );
      const validQuestions = validRows.filter(({ row }) => getOptionalQuestionPrompt(row, locale) !== null);
      const selected = pick(
        ensureEnough(validQuestions, settings.questionCount, challengeType, { categoryIds: settings.categoryIds }),
        settings.questionCount,
        { idOf: ({ row }) => row.id, recentlyServedIds: recentlyServed.ids }
      );
      await markQuestionsServed(userId, servedEntriesOf(selected));

      return {
        challengeType,
        title: getDefinitionTitle(challengeType, locale),
        description: getDefinitionDescription(challengeType, locale),
        questionCount: settings.questionCount,
        secondsPerQuestion: settings.secondsPerQuestion,
        questions: selected.map(({ row, payload }) => ({
          id: row.id,
          category: getQuestionCategory(row, locale),
          difficulty: row.difficulty,
          prompt: getQuestionPrompt(row, locale),
          options: payload.options.map((option) => ({
            id: option.id,
            text: getLocalizedText(option.text as Json, 'Option', locale),
          })),
          correctOptionIds: payload.options.filter((option) => option.is_correct).map((option) => option.id),
        })),
      };
    }

    if (challengeType === 'careerPath') {
      const settings = careerPathSettingsSchema.parse(config.settings);
      await ensureActiveCategories(config.challenge_type, settings.categoryIds);

      const validRows = await sample(
        settings.categoryIds,
        'career_path',
        { limit: settings.questionCount * 20 }
      );
      const selected = pick(
        ensureEnough(validRows, settings.questionCount, challengeType, { categoryIds: settings.categoryIds }),
        settings.questionCount,
        {
          idOf: ({ row }) => row.id,
          recentlyServedIds: recentlyServed.ids,
          hadLocallyIds: recentlyServed.local,
          recentlyServedAnswerKeys: recentlyServed.answerKeys,
          answerKeysOf: ({ payload }) => answerKeysOf(payload.display_answer as Json),
        }
      );
      const country = await withCountry('career_path', selected, { keysOf: ({ payload }) => answerKeysOf(payload.display_answer as Json), hardForHard: true });
      await markQuestionsServed(userId, servedEntriesOf(country.dealt));

      return {
        challengeType,
        title: getDefinitionTitle(challengeType, locale),
        description: getDefinitionDescription(challengeType, locale),
        questionCount: settings.questionCount,
        secondsPerQuestion: settings.secondsPerQuestion,
        questions: country.dealt.map((item) => country.keep(item, ({ row, payload }) => {
          const clubs = payload.clubs.map((club) => getLocalizedText(club as Json, 'Club', locale));
          const clubMatchNames = payload.clubs.map((club) => getLocalizedText(club as Json, 'Club', 'en'));
          return {
            id: row.id,
            category: getQuestionCategory(row, locale),
            difficulty: row.difficulty,
            prompt: getQuestionPromptOrFallback(row, clubs.join(' ➔ '), locale),
            clubs,
            clubMatchNames,
            displayAnswer: getLocalizedText(payload.display_answer as Json, 'Answer', locale),
            acceptedAnswers: mergeLocalizedAcceptedAnswers(payload.accepted_answers, payload.display_answer as Json),
          };
        })),
      };
    }

    if (challengeType === 'highLow') {
      const settings = highLowSettingsSchema.parse(config.settings);
      await ensureActiveCategories(config.challenge_type, settings.categoryIds);

      const validRows = await sample(
        settings.categoryIds,
        'high_low',
        { limit: settings.roundCount * 5 }
      );
      const selected = pick(
        ensureEnough(validRows, settings.roundCount, challengeType, { categoryIds: settings.categoryIds }),
        settings.roundCount,
        { idOf: ({ row }) => row.id, recentlyServedIds: recentlyServed.ids }
      );
      await markQuestionsServed(userId, servedEntriesOf(selected));

      return {
        challengeType,
        title: getDefinitionTitle(challengeType, locale),
        description: getDefinitionDescription(challengeType, locale),
        roundCount: settings.roundCount,
        secondsPerRound: settings.secondsPerRound,
        rounds: selected.map(({ row, payload }) => ({
          id: row.id,
          category: getQuestionCategory(row, locale),
          difficulty: row.difficulty,
          prompt: getQuestionPromptOrFallback(
            row,
            getLocalizedText(payload.stat_label as Json, 'High Low', locale),
            locale
          ),
          statLabel: getLocalizedText(payload.stat_label as Json, 'Stat', locale),
          matchups: payload.matchups.map((matchup) => ({
            id: matchup.id,
            leftName: getLocalizedText(matchup.left_name as Json, 'Left', locale),
            leftValue: matchup.left_value,
            rightName: getLocalizedText(matchup.right_name as Json, 'Right', locale),
            rightValue: matchup.right_value,
          })),
        })),
      };
    }

    if (challengeType === 'cardDetective') {
      const settings = cardDetectiveSettingsSchema.parse(config.settings);
      const cards = await getOrCreateDailyCardSet(day, settings.cardCount, challengeType);
      const words = options.words === undefined ? await gameWords() : options.words;

      return {
        challengeType,
        title: getDefinitionTitle(challengeType, locale),
        description: getDefinitionDescription(challengeType, locale),
        cardCount: cards.length,
        startCoins: CARD_DETECTIVE_START_COINS,
        clueCosts: { ...CARD_DETECTIVE_CLUE_COSTS },
        wrongGuessCost: CARD_DETECTIVE_WRONG_GUESS_COST,
        cards: cards.map((card) => toFifaSessionCard(card, words, locale)),
      };
    }

    if (challengeType === 'fifaCards') {
      const settings = fifaCardsSettingsSchema.parse(config.settings);
      const cards = await getOrCreateDailyCardSet(day, settings.cardCount, challengeType);
      const words = options.words === undefined ? await gameWords() : options.words;

      return {
        challengeType,
        title: getDefinitionTitle(challengeType, locale),
        description: getDefinitionDescription(challengeType, locale),
        cardCount: cards.length,
        pointsPerSolve: FIFA_CARDS_POINTS_PER_SOLVE,
        cards: cards.map((card) => toFifaSessionCard(card, words, locale)),
      };
    }

    if (challengeType === 'passChain') {
      const settings = passChainSettingsSchema.parse(config.settings);
      await ensureActiveCategories(config.challenge_type, settings.categoryIds);
      const validRows = await sample(settings.categoryIds, 'pass_chain', { limit: settings.puzzleCount * 20 });
      const selected = pick(
        ensureEnough(validRows, settings.puzzleCount, challengeType, { categoryIds: settings.categoryIds }),
        settings.puzzleCount,
        {
          idOf: ({ row }) => row.id,
          recentlyServedIds: recentlyServed.ids,
          recentlyServedAnswerKeys: recentlyServed.answerKeys,
          answerKeysOf: ({ payload }) => [String(payload.start_tm_id), String(payload.target_tm_id)],
          // one warm-up chain and one that needs a less obvious bridge
          difficultyQuota: { easy: 1, medium: Math.max(0, settings.puzzleCount - 1), hard: 0 },
          difficultyOf: ({ row }) => row.difficulty,
        }
      );
      await markQuestionsServed(userId, servedEntriesOf(selected, ({ payload }) => [String(payload.start_tm_id), String(payload.target_tm_id)]));
      const tmIds = Array.from(new Set(selected.flatMap(({ payload }) => [payload.start_tm_id, payload.target_tm_id, ...payload.solution.map((step) => step.tm_id)])));
      const players = new Map((await dailyChallengesRepo.listPassChainPlayersByTmIds(tmIds)).map((row) => [row.tm_id, row]));
      const playerOf = (tmId: number) => {
        const row = players.get(tmId);
        if (!row) throw new DailyChallengeContentUnavailableError({ challengeType, categoryIds: settings.categoryIds });
        return toPassChainSessionPlayer(row, locale);
      };

      return {
        challengeType,
        title: getDefinitionTitle(challengeType, locale),
        description: getDefinitionDescription(challengeType, locale),
        puzzleCount: settings.puzzleCount,
        secondsPerPuzzle: settings.secondsPerPuzzle,
        puzzles: selected.map(({ row, payload }) => ({
          id: row.id,
          difficulty: row.difficulty,
          par: payload.par,
          start: playerOf(payload.start_tm_id),
          target: playerOf(payload.target_tm_id),
          solution: payload.solution.map((step) => ({ player: playerOf(step.tm_id), via: getLocalizedText(step.via as Json, 'Club', locale), kind: step.kind })),
        })),
      };
    }

    if (challengeType === 'statSniper') {
      const settings = statSniperSettingsSchema.parse(config.settings);
      const personalBestPromise = options.guest ? Promise.resolve(undefined) : loadPersonalBest(userId, challengeType, day);
      await ensureActiveCategories(config.challenge_type, settings.categoryIds);
      // Cache only the two small papers for the existing 30s window. Both
      // are derived from the same validated pool, with distinct seeds. Localize
      // after selection and never share a player's personal best.
      const key = sharedDailyContentKey('rows', 'stat_sniper', settings.categoryIds, 5000);
      const papers = await getOrLoadJson(`${key}:papers:${day}:${settings.questionCount}`, DAILY_CONTENT_CACHE_TTL_SECONDS, async () => {
        const select = <T extends Pick<QuestionContentRow, 'id' | 'difficulty'>>(pool: T[], seed: string) =>
          pickDaySeeded(pool, settings.questionCount, seed, item => item.id, item => item.difficulty,
            footballLogicDifficultyQuota(settings.questionCount));

        // Both seeds depend only on id and difficulty. Recheck publication and
        // validate the chosen payloads before returning either paper.
        const levels = await dailyLevels('statSniper', day, !!config.has_learned_levels);
        const candidates = (await dailyChallengesRepo.listStatSniperCandidates(settings.categoryIds))
          .map((row) => ({ ...row, difficulty: levels.get(row.id) ?? row.difficulty }));
        if (candidates.length >= settings.questionCount && candidates.length <= 5000) {
          const member = await select(candidates, day);
          const guest = await select(candidates, `${day}:guest`);
          const questionIds = [...new Set([...member, ...guest].map(item => item.id))];
          const rows = await dailyChallengesRepo.listPublishedQuestionsByTypeAndCategories(
            'stat_sniper', settings.categoryIds, { questionIds },
          );
          const byId = new Map(rows.map(row => [row.id, row]));
          const hydrate = (items: typeof candidates) => items.flatMap(({ id, difficulty }) => {
            const row = byId.get(id);
            const payload = row && (levels.get(row.id) ?? row.difficulty) === difficulty && parsePayloadOfType(row, 'stat_sniper');
            return payload ? [{ id, difficulty, payload }] : [];
          });
          const papers = { member: hydrate(member), guest: hydrate(guest) };
          if (papers.member.length === settings.questionCount && papers.guest.length === settings.questionCount) {
            return papers;
          }
        }

        // Missing, invalid or edited choice, or an oversized pool: reproduce
        // the full validated draw, including its original 5,000-row cap.
        const rows = await dailyChallengesRepo.listPublishedQuestionsByTypeAndCategories(
          'stat_sniper', settings.categoryIds, { limit: 5000 },
        );
        const valid = [];
        for (const [index, row] of rows.entries()) {
          if (index && index % 32 === 0) await new Promise<void>(resolve => setImmediate(resolve));
          const payload = parsePayloadOfType(row, 'stat_sniper');
          if (payload) valid.push({ id: row.id, difficulty: levels.get(row.id) ?? row.difficulty, payload });
        }
        const pool = ensureEnough(valid, settings.questionCount, challengeType, { categoryIds: settings.categoryIds });
        return { member: await select(pool, day), guest: await select(pool, `${day}:guest`) };
      });
      const selected = options.guest ? papers.guest : papers.member;
      const personalBest = await personalBestPromise;

      return {
        challengeType,
        title: getDefinitionTitle(challengeType, locale),
        description: getDefinitionDescription(challengeType, locale),
        questionCount: settings.questionCount,
        secondsPerQuestion: settings.secondsPerQuestion,
        ...personalBestField(personalBest),
        questions: selected.map(({ id, difficulty, payload }) => ({
          id,
          difficulty,
          kind: payload.kind,
          prompt: withFeeSource(payload.kind, getLocalizedText(payload.prompt as Json, 'Stat', locale)),
          unit: getLocalizedText(payload.unit as Json, '', locale),
          value: payload.value,
          min: payload.min,
          max: payload.max,
          step: payload.step,
        })),
      };
    }

    if (challengeType !== 'footballLogic') {
      throw new NotFoundError('Daily challenge not available');
    }

    const settings = footballLogicSettingsSchema.parse(config.settings);
    await ensureActiveCategories(config.challenge_type, settings.categoryIds);

    const validRows = await sample(
      settings.categoryIds,
      'football_logic',
      { limit: settings.questionCount * 20 }
    );
    const selected = pick(
      ensureEnough(validRows, settings.questionCount, challengeType, { categoryIds: settings.categoryIds }),
      settings.questionCount,
      {
        idOf: ({ row }) => row.id,
        recentlyServedIds: recentlyServed.ids,
        recentlyServedAnswerKeys: recentlyServed.answerKeys,
        answerKeysOf: ({ payload }) => answerKeysOf(payload.display_answer as Json),
        difficultyQuota: footballLogicDifficultyQuota(settings.questionCount),
        difficultyOf: ({ row }) => row.difficulty,
      }
    );
    await markQuestionsServed(userId, servedEntriesOf(selected));

    return {
      challengeType,
      title: getDefinitionTitle(challengeType, locale),
      description: getDefinitionDescription(challengeType, locale),
      questionCount: settings.questionCount,
      secondsPerQuestion: settings.secondsPerQuestion,
      questions: selected.map(({ row, payload }) => ({
        id: row.id,
        category: getQuestionCategory(row, locale),
        difficulty: row.difficulty,
        prompt: getOptionalQuestionPrompt(row, locale) ?? (payload.prompt ? getLocalizedText(payload.prompt as Json, 'Football Logic', locale) : null),
        imageAUrl: payload.image_a_url,
        imageBUrl: payload.image_b_url,
        displayAnswer: getLocalizedText(payload.display_answer as Json, 'Answer', locale),
        acceptedAnswers: mergeLocalizedAcceptedAnswers(payload.accepted_answers, payload.display_answer as Json),
        explanation:
          payload.explanation
            ? getLocalizedText(payload.explanation as Json, '', locale)
            : getQuestionClue(row.explanation, locale),
      })),
    };
  },

  /**
   * The guest set for a day/type/locale is frozen on first use and served to every
   * guest, so freely minted guest identities can only ever read one bounded set per
   * day instead of walking the question bank. Redis holds it across replicas; an
   * in-process copy covers a Redis outage.
   */
  async getGuestChallengeSession(challengeType: DailyChallengeType, rawLocale?: string) {
    const day = getDailyChallengeDay();
    // Canonical locale: an unknown or aliased value must not mint another frozen set / cache key.
    const locale = normalizeDailyChallengeLocale(rawLocale);
    const words = isCardSetType(challengeType) ? await gameWords() : null;
    const key = guestSetKey(day, challengeType, locale) + (words ? ':words' : '');
    const local = guestSetMemo.get(key);
    if (local && local.expiresAt > Date.now()) return local.value;
    const value = await getOrLoadJson(key, secondsUntilNextUtcDay(), () => this.getChallengeSession(GUEST_ACTOR, challengeType, locale, { guest: true, words }));
    guestSetMemo.set(key, { value, expiresAt: Date.now() + secondsUntilNextUtcDay() * 1000 });
    return value;
  },

  /**
   * Today's set of a country's guests in a game with questions of their own (guest-days.ts): the same questions in the same order
   * for all of them, in every language and from every server. Without a country, or when it cannot be put together, the game is what
   * it was for guests: not there.
   */
  async getGuestCountrySession(country: string | undefined, challengeType: LocalDaily, rawLocale?: string) {
    const closed = new NotFoundError('Daily challenge not available');
    if (!country) throw closed;
    const day = getDailyChallengeDay();
    const locale = normalizeDailyChallengeLocale(rawLocale);
    const key = `${day}:${country}:${challengeType}:${locale}`;
    let made = guestCountryMemo.get(key);
    if (!made || made.until <= Date.now()) {
      for (const [old, { until }] of guestCountryMemo) if (until <= Date.now()) guestCountryMemo.delete(old);
      made = { value: this.guestSession(day, country, challengeType, locale), until: Date.now() + GUEST_SET_MS };
      guestCountryMemo.set(key, made);
      const mine = made;
      made.value.catch(() => { if (guestCountryMemo.get(key) === mine) guestCountryMemo.delete(key); });
    }
    try {
      const session = await made.value;
      if (!session) throw closed;
      return session;
    } catch (error) {
      if (error !== closed) logger.warn({ err: error, country, challengeType }, 'A guests\' set could not be put together; the game stays closed for them');
      throw closed;
    }
  },

  forgetGuestCountrySets(): void { guestCountryMemo.clear(); },

  /** The set of the day as its row says. In the place of a question that was taken out since comes what the row says too. Null: none of the country's own is left, or too few are. */
  async guestSession(day: string, country: string, challengeType: LocalDaily, locale: string) {
    const set = guestSet(day, challengeType, country);
    if (!set) return null;
    const type = getQuestionTypeForChallenge(challengeType)! as QuestionPayloadType;
    const [world, locals] = await Promise.all([
      dailyChallengesRepo.listPublishedQuestionsByTypeAndCategories(type, [], { questionIds: [...set.questions.filter((id) => !set.own.includes(id)), ...set.instead, ...set.spares] }),
      countryQuestions(challengeType, country, set.own),
    ]);
    // The game's own rule comes before a spare is chosen: what it cannot deal by now is as good as taken out.
    const fits = (list: QuestionContentRow[]) => typedRows(list, type).filter(dealable(locale)).map(({ row }) => row);
    const rows = new Map(fits(world).map((row) => [row.id, row]));
    const own = new Map(locals.filter(({ row }) => fits([row]).length > 0).map((l) => [l.row.id, l]));
    const kept = new Set([...set.questions, ...set.instead]);
    const spares = set.spares.filter((id) => rows.has(id) && !kept.has(id));
    const spare = () => rows.get(spares.shift() ?? '');
    const questions: QuestionContentRow[] = [];
    const ours: Array<{ local: LocalRow; spare: QuestionContentRow }> = [];
    for (const id of set.questions) {
      const at = set.own.indexOf(id);
      const theirs = rows.get(at < 0 ? id : set.instead[at]!) ?? spare();
      if (!theirs) return null;
      const local = own.get(id);
      if (local) ours.push({ local, spare: theirs });
      questions.push(local?.row ?? theirs);
    }
    if (ours.length === 0) return null;
    return this.getChallengeSession(GUEST_ACTOR, challengeType, locale, { guest: true, kept: true, given: { set: questions, own: ours, country } });
  },

  /** For a new set of a country: the world's questions with at most `places` of these in them, the first that fit. Null: none fits. */
  async guestCountrySet(challengeType: LocalDaily, country: string, world: { questions: readonly string[]; spares: readonly string[] }, own: readonly string[], places: number): Promise<{ questions: string[]; own: string[]; instead: string[] } | null> {
    const type = getQuestionTypeForChallenge(challengeType)! as QuestionPayloadType;
    const [rows, candidates] = await Promise.all([
      dailyChallengesRepo.listPublishedQuestionsByTypeAndCategories(type, [], { questionIds: [...world.questions, ...world.spares] }), countryQuestions(challengeType, country, own),
    ]);
    const there = new Map(typedRows(rows, type).filter(dealable('en')).map(({ row }) => [row.id, row]));
    const spares = world.spares.filter((id) => there.has(id));
    const set = world.questions.flatMap((id) => there.get(id) ?? there.get(spares.shift() ?? '') ?? []);
    if (set.length < world.questions.length) return null;
    const items = guestItems(await this.getChallengeSession(GUEST_ACTOR, challengeType, 'en', { guest: true, kept: true, given: { set, candidates, places, country } }));
    const desk = items.filter(isDeskItem);
    return desk.length ? { questions: items.map((x) => x.id), own: desk.map((x) => x.id), instead: desk.map((x) => x.spare.id) } : null;
  },

  /** The world's questions for a day of guests, by the game's own choice, and as many again for those that are taken out: none of `without`, and none that the members already have to do without. */
  async guestWorld(challengeType: LocalDaily, without: ReadonlySet<string>): Promise<{ questions: string[]; spares: string[] }> {
    const held = [...reservedNow(challengeType), ...without];
    const choose = async (not: readonly string[]) => guestItems(await this.getChallengeSession(GUEST_ACTOR, challengeType, 'en', { guest: true, without: new Set([...held, ...not]) })).map((x) => x.id);
    const questions = await choose([]);
    const spares = await choose(questions);
    return { questions, spares };
  },

  /** Whether the members keep four times what a set of `size` needs when these are kept from them too, beside what is `held` by now: the country's own questions can be of everybody's bank. */
  async leavesEnough(challengeType: LocalDaily, size: number, ids: readonly string[], held: readonly string[]): Promise<boolean> {
    const config = await dailyChallengesRepo.getConfig(challengeType);
    const { categoryIds = [] } = (config?.settings ?? {}) as { categoryIds?: string[] };
    const type = getQuestionTypeForChallenge(challengeType)! as QuestionPayloadType;
    const wanted = size * LEFT_FOR_MEMBERS;
    // Only what the game deals: no picture in Money Drop, no line-up without its second source.
    const left = typedRows(await dailyChallengesRepo.listPublishedQuestionsByTypeAndCategories(type, categoryIds, { limit: wanted * 10, excludeImagePayloads: challengeType === 'moneyDrop', notIds: [...held, ...ids] }), type)
      .filter(dealable('en'));
    if (left.length >= wanted) return true;
    logger.warn({ challengeType }, 'No guests\' set: too few questions would be left for the members');
    return false;
  },

  /**
   * Question ids in the frozen guest sets of today and yesterday (UTC, any locale). Those sets are public with their
   * answers, so the partner dailies never draw them. Read-only: a missing set is not created.
   */
  async listPublicGuestSetQuestionIds(challengeType: DailyChallengeType): Promise<string[]> {
    const today = getDailyChallengeDay();
    const ids = new Set<string>(inGuestSets(challengeType, [today, addUtcDays(today, -1)]));
    for (const day of [today, addUtcDays(today, -1)]) {
      for (const locale of SUPPORTED_DAILY_CHALLENGE_LOCALES) {
        const key = guestSetKey(day, challengeType, locale);
        const cached = (guestSetMemo.get(key)?.value ?? (await readJsonCache(key))) as
          | { questions?: Array<{ id?: unknown }>; rounds?: Array<{ id?: unknown }> }
          | null;
        for (const entry of [...(cached?.questions ?? []), ...(cached?.rounds ?? [])]) {
          if (typeof entry?.id === 'string') ids.add(entry.id);
        }
      }
    }
    return [...ids];
  },

  /** True when the puzzle belongs to one of today's frozen guest sets (any locale); guests may only link inside those. */
  async isGuestPuzzleToday(puzzleId: string): Promise<boolean> {
    const day = getDailyChallengeDay();
    for (const locale of SUPPORTED_DAILY_CHALLENGE_LOCALES) {
      const key = guestSetKey(day, 'passChain', locale);
      // Read-only: a miss must not cache a null set for the locale.
      const cached = guestSetMemo.get(key)?.value ?? (await readJsonCache(key));
      const puzzles = (cached as { puzzles?: Array<{ id: string }> } | null)?.puzzles ?? [];
      if (puzzles.some((p) => p.id === puzzleId)) return true;
    }
    return false;
  },

  /** A guest's result: best score of the day is kept for the results screen; nothing is awarded. */
  async completeChallengeForGuest(guestId: string, challengeType: DailyChallengeType, score: number) {
    const day = getDailyChallengeDay();
    const config = await dailyChallengesRepo.getConfig(challengeType);
    if (!config || !config.is_active) {
      throw new NotFoundError('Daily challenge not available');
    }
    const cappedScore = clampScoreForCompletion(challengeType, score, config.settings);
    const saved = await guestRepo.upsertDailyCompletion({ guestId, challengeType, challengeDay: day, score: cappedScore });
    return { status: 'completed' as const, guest: true as const, score: cappedScore, bestScore: saved.best_score, attempts: saved.attempts, coinsAwarded: 0, xpAwarded: 0 };
  },

  async completeChallenge(
    userId: string,
    challengeType: DailyChallengeType,
    score: number,
    outcomes?: DailyChallengeCardOutcomeInput[]
  ) {
    const day = getDailyChallengeDay();
    const config = await dailyChallengesRepo.getConfig(challengeType);
    if (!config || !config.is_active) {
      throw new NotFoundError('Daily challenge not available');
    }
    // The client reports its own score; card types replace it with a score
    // derived from validated outcomes. Either way the result is clamped to what
    // this challenge can legitimately produce before it turns into coins or
    // gets recorded.
    const { score: reconciledScore, outcomes: validatedOutcomes } = await reconcileCardOutcomes(
      challengeType,
      day,
      score,
      outcomes
    );
    // Card types are already bounded by the served set (one outcome per served
    // card, each worth at most its per-card maximum); clamping them against the
    // current settings would shrink a legitimate round after a config edit.
    const cappedScore = isCardSetType(challengeType)
      ? reconciledScore
      : clampScoreForCompletion(challengeType, reconciledScore, config.settings);
    // Season 3: client-reported scores pay nothing (the rewards ledger pays verified finishes; these types are not
    // server-verified yet, so they count for neither Matchday nor first-finish pay).
    const coinsAwarded = isRewardsEnabled() ? 0 : getCoinsAwardedForCompletion(challengeType, cappedScore);
    const configuredStreakBonus = comebackBonusCoins();

    return dailyChallengesRepo.runInTransaction(async (txRepo) => {
      const existing = await txRepo.getCompletionForUserOnDay(userId, challengeType, day);
      if (existing) {
        throwAlreadyCompleted(challengeType);
      }

      const completionDaysBefore = await txRepo.listDistinctCompletionDays(userId, day, 370);

      let completionId: string | null = null;
      try {
        const created = await txRepo.createCompletion({
          userId,
          challengeType,
          challengeDay: day,
          score: cappedScore,
          coinsAwarded,
          xpAwarded: config.xp_reward,
        });
        completionId = created?.id ?? null;
      } catch (error) {
        if (typeof error === 'object' && error !== null && 'code' in error && error.code === '23505') {
          throwAlreadyCompleted(challengeType);
        }
        throw error;
      }

      if (completionId && validatedOutcomes.length > 0) {
        await txRepo.createCardOutcomes(completionId, validatedOutcomes);
      }

      const completedYesterday = completionDaysBefore.includes(addUtcDays(day, -1));
      const streakBonusAwarded = completedYesterday && configuredStreakBonus > 0
        && await txRepo.createStreakBonusAward(userId, day, configuredStreakBonus)
        ? configuredStreakBonus
        : 0;
      const wallet = await txRepo.addCoins(userId, coinsAwarded + streakBonusAwarded);
      await txRepo.grantXp({
        userId,
        sourceType: 'daily_challenge_completion',
        sourceKey: `${challengeType}:${day}`,
        xpDelta: config.xp_reward,
        metadata: {
          challengeType,
          challengeDay: day,
        },
      });

      const completionDaysAfter = completionDaysBefore.includes(day)
        ? completionDaysBefore
        : [day, ...completionDaysBefore];

      return {
        challengeType,
        completedToday: true as const,
        coinsAwarded,
        streakBonusAwarded,
        dailyStreakDays: consecutiveDailyStreakDays(completionDaysAfter, day),
        nextStreakBonusCoins: configuredStreakBonus,
        xpAwarded: config.xp_reward,
        wallet: wallet
          ? {
              coins: wallet.coin_fraction_minor == null
                ? wallet.coins
                : coinPartsToDisplay(wallet.coins, wallet.coin_fraction_minor),
              // Same legacy constant as the store wallet: old clients gate ranked on it.
              tickets: 5,
            }
          : undefined,
      };
    });
  },

  assertDevResetAllowed(role: string | undefined): void {
    if (role !== 'admin') {
      throw new AuthorizationError('Access denied');
    }
  },

  async resetChallengeForToday(userId: string, challengeType: DailyChallengeType) {
    const day = getDailyChallengeDay();
    await dailyChallengesRepo.deleteCompletionForUserOnDay(userId, challengeType, day);

    return {
      challengeType,
      reset: true as const,
    };
  },
};

/** HQ tries a name on one step of the chain, by the rules judgePassChainLink plays by. Nothing is noted down. */
export const passChainTrial = {
  async players(): Promise<Array<{ id: string; name: string; clubs: string[] }>> {
    return (await loadPassChainUniverse()).players.map((row) => ({ id: row.id, name: getLocalizedText(row.name, 'Player', 'en'), clubs: passChainClubs(row).map((c) => c.en).filter(Boolean) }));
  },
  async linked(fromId: string): Promise<string[]> {
    const universe = await loadPassChainUniverse();
    const from = universe.byId.get(fromId);
    return from ? universe.players.filter((row) => !universe.oneMan(row.id, from.id) && sharedClub(universe, from, row)).map((row) => getLocalizedText(row.name, 'Player', 'en')) : [];
  },
  async judge(fromId: string, text: string): Promise<{ status: 'unknown' | 'noLink' | 'linked'; name: string | null; via: string | null; why?: PassChainUnread | null }> {
    const universe = await loadPassChainUniverse();
    const { byId, players, oneMan } = universe;
    const from = byId.get(fromId);
    if (!from) throw new NotFoundError('Player not found');
    const { row, why } = resolvePassChainPlayer(players, text, { ...passChainStep(universe, from, from), reaches: undefined });
    if (!row) return { status: 'unknown', name: null, via: null, why };
    const via = oneMan(row.id, from.id) ? null : sharedClub(universe, from, row);
    return { status: via ? 'linked' : 'noLink', name: getLocalizedText(row.name, 'Player', 'en'), via: via && getLocalizedText(via as unknown as Json, 'Club', 'en') };
  },
};
