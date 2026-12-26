/**
 * Error codes matching the Python backend error contract.
 */
export const ErrorCode = {
  INTERNAL_ERROR: 'INTERNAL_ERROR',
  AUTHENTICATION_ERROR: 'AUTHENTICATION_ERROR',
  AUTHORIZATION_ERROR: 'AUTHORIZATION_ERROR',
  NOT_FOUND: 'NOT_FOUND',
  CONFLICT: 'CONFLICT',
  BAD_REQUEST: 'BAD_REQUEST',
  VALIDATION_ERROR: 'VALIDATION_ERROR',
  RATE_LIMIT_EXCEEDED: 'RATE_LIMIT_EXCEEDED',
  DB_OVERLOADED: 'DB_OVERLOADED',
  EXTERNAL_SERVICE_ERROR: 'EXTERNAL_SERVICE_ERROR',
  NICKNAME_CHANGE_COOLDOWN: 'NICKNAME_CHANGE_COOLDOWN',
  DAILY_CHALLENGE_ALREADY_COMPLETED: 'DAILY_CHALLENGE_ALREADY_COMPLETED',
  DAILY_CHALLENGE_CONTENT_UNAVAILABLE: 'DAILY_CHALLENGE_CONTENT_UNAVAILABLE',
  AUCTION_CONTENT_UNAVAILABLE: 'auction_content_unavailable',
  AUCTION_STARTING_PRICE_UNAVAILABLE: 'auction_starting_price_unavailable',
  /** Buscaminas: the client's day content differs from the server's; reload the day. */
  BUSCAMINAS_CONTENT_CHANGED: 'content_changed',
  /** Buscaminas: the run moved on (another tab/device) since the client's version; re-sync via /start. */
  BUSCAMINAS_STALE_STATE: 'stale_state',
  /** Buscaminas: the ranked day ended in Buenos Aires; the run is closed. */
  BUSCAMINAS_DAY_OVER: 'day_over',
  /** Buscaminas: guests cannot play the live ranked day; the client asks them to sign in (or plays a past day). */
  BUSCAMINAS_SIGN_IN_FOR_TODAY: 'sign_in_for_today',
  /** Buscaminas: neither a member session nor a guest session was sent. */
  BUSCAMINAS_GUEST_SESSION_REQUIRED: 'guest_session_required',
  /** Pistas futboleras: the day's content changed since the client (or this run) loaded it; re-sync via /start. */
  PISTAS_CONTENT_CHANGED: 'content_changed',
  /** Pistas futboleras: the run moved on (another tab/device) since the client's version; re-sync via /start. */
  PISTAS_STALE_STATE: 'stale_state',
  /** Pistas futboleras: the ranked day ended in Buenos Aires; the run is closed. */
  PISTAS_DAY_OVER: 'day_over',
  /** Pistas futboleras: guests play closed days only; the client asks them to sign in for today. */
  PISTAS_SIGN_IN_FOR_TODAY: 'sign_in_for_today',
  /** Pistas futboleras: neither a member session nor a guest session was sent. */
  PISTAS_GUEST_SESSION_REQUIRED: 'guest_session_required',
  GGT_GUEST_SESSION_REQUIRED: 'guest_session_required',
  /** The caller's account kind (a guest) cannot do this; the client opens the sign-up dialog. */
  CAPABILITY_REQUIRED: 'CAPABILITY_REQUIRED',
  /** Store: a one-off item (cosmetic, or every item of a bundle) is already in the inventory. */
  ALREADY_OWNED: 'already_owned',
  /** A refund or dispute on an earlier purchase of it is still open: not sold again until it settles. */
  REVERSAL_PENDING: 'reversal_pending',
  /** Store: a once-per-account product (the Starter chest) was already bought; a refunded one still counts. */
  ALREADY_CLAIMED: 'already_claimed',
  /** Store: this purchase request id was already used for another product. */
  REQUEST_ID_REUSED: 'request_id_reused',
  /** Store: a pack/bundle child is missing or off sale, so nothing is sold. */
  ITEM_UNAVAILABLE: 'item_unavailable',
  /** Store: an earn-only item (or one sold only inside a cash product) can't be bought for coins. */
  EARN_ONLY: 'earn_only',
  /** The server-side feature switch is off (e.g. SEASON3_ITEMS_ENABLED). */
  FEATURE_DISABLED: 'feature_disabled',
  /** Store: the game item now costs more than the client's maxPrice (details.price = the current price). */
  PRICE_CHANGED: 'price_changed',
  /** A loadout names an item the account doesn't own. */
  NOT_OWNED: 'not_owned',
  INVALID_PIN: 'invalid_pin',
  STAMP_MISMATCH: 'stamp_mismatch',
  /** Streak: the account already holds the most freezes it may. */
  FREEZES_FULL: 'freezes_full',
  /** Streak: no lost streak can be repaired now. */
  NOT_REPAIRABLE: 'not_repairable',
  NOT_ENOUGH_COINS: 'not_enough_coins',
  /** The client acted for another account than the signed-in one (an account switch in flight); nothing ran. */
  ACCOUNT_MISMATCH: 'account_mismatch',
  /** QuizBall Ads: the balance does not cover the order (details.shortCents). */
  ADS_INSUFFICIENT_FUNDS: 'INSUFFICIENT_FUNDS',
  /** QuizBall Ads: why a campaign cannot be sent as it is (422; details.problems lists every reason). */
  ADS_BUDGET_TOO_LOW: 'BUDGET_TOO_LOW',
  ADS_BUDGET_TOO_HIGH: 'BUDGET_TOO_HIGH',
  ADS_START_TOO_SOON: 'START_TOO_SOON',
  ADS_END_TOO_FAR: 'END_TOO_FAR',
  ADS_TOO_SHORT: 'TOO_SHORT',
  ADS_TOO_LONG: 'TOO_LONG',
  ADS_NO_INVENTORY: 'NO_INVENTORY',
  /** QuizBall Ads: card payments are not configured; the client offers a bank transfer. */
  ADS_CARD_UNAVAILABLE: 'CARD_UNAVAILABLE',
  /** QuizBall Ads: this industry cannot advertise in the self-serve tool. */
  ADS_INDUSTRY_BLOCKED: 'INDUSTRY_BLOCKED',
  /** QuizBall Ads: the campaign's budget is not the one the client showed (details.totalCents = the current budget). */
  ADS_PRICE_CHANGED: 'PRICE_CHANGED',
  /** QuizBall Ads: the advertiser has not passed the business check yet, or is blocked. */
  ADS_ADVERTISER_NOT_VERIFIED: 'ADVERTISER_NOT_VERIFIED',
  ADS_ADVERTISER_BLOCKED: 'ADVERTISER_BLOCKED',
} as const;

export type ErrorCodeType = (typeof ErrorCode)[keyof typeof ErrorCode];

/**
 * Base application error class.
 * All domain errors should extend this class.
 */
export class AppError extends Error {
  public readonly statusCode: number;
  public readonly code: ErrorCodeType;
  public readonly details: unknown;

  constructor(
    message: string,
    statusCode = 500,
    code: ErrorCodeType = ErrorCode.INTERNAL_ERROR,
    details: unknown = null
  ) {
    super(message);
    this.name = this.constructor.name;
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;

    // Maintains proper stack trace for where error was thrown
    Error.captureStackTrace(this, this.constructor);
  }
}

export class CapabilityRequiredError extends AppError {
  constructor(capability: string, message = 'An account is required for this action') {
    super(message, 403, ErrorCode.CAPABILITY_REQUIRED, { capability });
  }
}

export class AuthenticationError extends AppError {
  constructor(message = 'Authentication failed', details: unknown = null) {
    super(message, 401, ErrorCode.AUTHENTICATION_ERROR, details);
  }
}

export class AuthorizationError extends AppError {
  constructor(message = 'Not authorized', details: unknown = null) {
    super(message, 403, ErrorCode.AUTHORIZATION_ERROR, details);
  }
}

export class NotFoundError extends AppError {
  constructor(message = 'Resource not found', details: unknown = null) {
    super(message, 404, ErrorCode.NOT_FOUND, details);
  }
}

export class ConflictError extends AppError {
  constructor(message = 'Resource conflict', details: unknown = null) {
    super(message, 409, ErrorCode.CONFLICT, details);
  }
}

export class DailyChallengeAlreadyCompletedError extends AppError {
  constructor(details: unknown = null) {
    super(
      'Daily challenge already completed',
      409,
      ErrorCode.DAILY_CHALLENGE_ALREADY_COMPLETED,
      details
    );
  }
}

export class DailyChallengeContentUnavailableError extends AppError {
  constructor(details: unknown = null) {
    super(
      'Daily challenge content unavailable',
      404,
      ErrorCode.DAILY_CHALLENGE_CONTENT_UNAVAILABLE,
      details
    );
  }
}

export class BadRequestError extends AppError {
  constructor(message = 'Bad request', details: unknown = null) {
    super(message, 400, ErrorCode.BAD_REQUEST, details);
  }
}

export class ValidationError extends AppError {
  constructor(message = 'Validation failed', details: unknown = null) {
    super(message, 422, ErrorCode.VALIDATION_ERROR, details);
  }
}

export class RateLimitError extends AppError {
  constructor(message = 'Too many requests', details: unknown = null) {
    super(message, 429, ErrorCode.RATE_LIMIT_EXCEEDED, details);
  }
}

export class ExternalServiceError extends AppError {
  constructor(message = 'External service error', details: unknown = null) {
    super(message, 502, ErrorCode.EXTERNAL_SERVICE_ERROR, details);
  }
}

export class InternalError extends AppError {
  constructor(message = 'Internal server error', details: unknown = null) {
    super(message, 500, ErrorCode.INTERNAL_ERROR, details);
  }
}

/**
 * Standard error response shape.
 */
export interface ErrorResponse {
  code: ErrorCodeType;
  message: string;
  details: unknown;
  request_id: string | null;
}
