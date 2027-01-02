import { config as dotenvConfig } from "dotenv";
import { z } from "zod";
import { AppError, ErrorCode } from "./errors.js";

// Load .env file
dotenvConfig();

const configSchema = z.object({
  NODE_ENV: z.enum(["local", "staging", "prod"]).default("local"),
  PORT: z.coerce.number().default(8000),
  LOG_LEVEL: z.string().default("info"),
  LOG_PRETTY: z
    .enum(["true", "false", "1", "0", ""])
    .default("")
    .transform((val) => val === "true" || val === "1"),
  CORS_ORIGINS: z.string().default("http://localhost:3000"),
  DEFAULT_LOCALE: z.string().default("en"),
  PUSH_DELIVERY_ENABLED: z.enum(['true','false']).default('false').transform(v => v === 'true'),
  PUSH_REMINDERS_ENABLED: z.enum(['true','false']).default('false').transform(v => v === 'true'),
  PUSH_TEST_USER_IDS: z.string().default('').refine(v => v.split(',').map(id=>id.trim()).filter(Boolean).every(id=>z.string().uuid().safeParse(id).success), 'Push test users must be UUIDs'),
  PUSH_CAMPAIGN_MAX_DEVICES: z.coerce.number().int().min(1).max(10000).default(1000),
  PUSH_EXPO_ACCESS_TOKEN: z.string().optional(),
  // HQ's access to GitHub for building game changes (harness.game-builds.ts). Unset: building is not connected.
  HQ_GITHUB_TOKEN: z.string().optional(),
  PUSH_TOKEN_ENCRYPTION_KEY: z.string().regex(/^[a-f0-9]{64}$/i).optional(),
  PUSH_TOKEN_ENCRYPTION_KEY_ID: z.string().regex(/^[a-zA-Z0-9_-]{1,40}$/).default('v1'),
  PUSH_TOKEN_DECRYPTION_KEYS: z.string().optional(),
  PUSH_TOKEN_FINGERPRINT_KEY: z.string().regex(/^[a-f0-9]{64}$/i).optional(),
  PUBLIC_SITE_ORIGIN: z.preprocess(
    (value) => value === '' ? undefined : value,
    z.string().url().default('https://quizball.io'),
  ),
  CAMPAIGN_QUIZ_PREVIEW_BASE_URL: z.preprocess(
    (value) => value === '' ? undefined : value,
    z.string().url().default('https://staging.quizball.io'),
  ),
  CAMPAIGN_QUIZ_ASSET_BASE_URL: z.preprocess(
    (value) => value === '' ? undefined : value,
    z.string().url().optional(),
  ),
  GOOGLE_SEARCH_CONSOLE_SITE_URL: z.preprocess(
    (value) => value === '' ? undefined : value,
    z.string().min(1).optional(),
  ),
  GOOGLE_SEARCH_CONSOLE_SERVICE_ACCOUNT_EMAIL: z.preprocess(
    (value) => value === '' ? undefined : value,
    z.string().email().optional(),
  ),
  GOOGLE_SEARCH_CONSOLE_PRIVATE_KEY: z.preprocess(
    (value) => value === '' ? undefined : value,
    z.string().min(1).optional(),
  ),

  // Typed-answer matcher rollout: 'on' scores with the v2 matcher, 'shadow'
  // scores with v1 while logging v1/v2 divergences (v2 verdicts are also
  // recomputable offline from clue_guess_evaluations via
  // scripts/monitors/matcher-v2-shadow-report.ts), 'off' disables v2 entirely.
  // Shadow-by-default so a prod deploy observes before it changes scoring.
  ANSWER_MATCHER_V2: z.enum(['on', 'shadow', 'off']).default('shadow'),

  // Database
  DATABASE_URL: z.string().optional(),
  STAGING_DATABASE_URL: z.string().optional(),
  // Table Derby's database as its read-only td_stats_reader role (pooler URL). Unset = no partner-stats sync.
  TD_STATS_DATABASE_URL: z.string().optional(),
  // PEM of the Table Derby project's Supabase CA (dashboard → Database → SSL): the pooler's certificate is verified
  // against it. Required for a non-local TD_STATS_DATABASE_URL.
  TD_STATS_DATABASE_CA: z.string().optional(),
  // The Table Derby Supabase project ref this environment must read (staging → TD staging, prod → TD prod); the
  // URL's user has to be td_stats_reader.<this ref>.
  TD_STATS_PROJECT_REF: z.string().optional(),
  // Local prototyping only (ignored unless NODE_ENV=local): CMS Analytics tiles read this database instead,
  // always inside a READ ONLY transaction, so a local backend can show production numbers.
  ANALYTICS_READ_DATABASE_URL: z.string().optional(),
  // Comma-separated emails of team/test accounts left out of CMS Analytics ("filter out internal users").
  ANALYTICS_INTERNAL_EMAILS: z.string().optional(),
  // Staging uses 'true'. Production requires 'clickhouse-prod' and a complete export.
  ANALYTICS_BOARD_SNAPSHOTS: z.string().optional(),
  // First-party event collection into analytics.events (server trackEvent mirror + web relay). On unless 'false'/'0'.
  ANALYTICS_EVENTS_ENABLED: z.string().optional()
    .transform((value) => !['false', '0'].includes((value ?? '').trim().toLowerCase())),
  // The worker that fills analytics.player_events. On unless 'false'/'0'.
  PLAYER_EVENTS_ENABLED: z.string().optional()
    .transform((value) => !['false', '0'].includes((value ?? '').trim().toLowerCase())),
  // Mobile app telemetry (POST /api/v1/app/telemetry). On unless 'false'/'0'; off = 404 and the app stops sending.
  APP_TELEMETRY_ENABLED: z.string().optional()
    .transform((value) => !['false', '0'].includes((value ?? '').trim().toLowerCase())),
  // Above this size of its tables only crashes are kept.
  APP_TELEMETRY_MAX_DISK_GB: z.coerce.number().positive().max(100).default(5),
  // Background sweep that recomputes CMS/HQ Analytics caches every 8 min. Off unless 'true'/'1': on prod it kept
  // heavy analytics.events scans running back to back and starved gameplay of CPU (2026-12-11).
  ANALYTICS_BOARD_WARMER_ENABLED: z.string().optional()
    .transform((value) => ['true', '1'].includes((value ?? '').trim().toLowerCase())),
  // Shared secret of the web relay (x-qb-relay-secret on POST /api/v1/e). Unset = the relay answers 404.
  ANALYTICS_RELAY_SECRET: z.preprocess((value) => (value === '' ? undefined : value), z.string().optional()),
  // Per-process budget. Aggregate this across all application replicas and
  // leave headroom for Supabase services and operational connections.
  DB_POOL_MAX: z.coerce.number().int().min(1).max(30).default(12),
  DB_INFLIGHT_LIMIT: z.coerce.number().int().min(1).max(30).default(12),
  DB_QUEUE_LIMIT: z.coerce.number().int().min(0).max(1_000).default(12),
  DB_ACQUIRE_TIMEOUT_MS: z.coerce.number().int().min(100).max(10_000).default(1500),
  // A connection silent this long while it owes an answer is dropped. Keep it above the 60 s Supavisor lets a statement
  // wait for a server plus the 30 s it may then run: a write dropped before that is done anyway.
  DB_REPLY_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(600_000).default(100_000),
  DB_MAX_LIFETIME_SECONDS: z.coerce.number().int().min(60).max(7200).default(1800),
  /**
   * Prepared statements for operator scripts on a session connection (one round trip per query instead of two). Never
   * for the API: Supavisor transaction mode (:6543) cannot keep them, and src/db refuses it there anyway.
   */
  DB_PREPARE: z.enum(["true", "false", ""]).default("false").transform((val) => val === "true"),
  /** Only for programs that must not write (the daily player): see src/db/read-only.ts. */
  DB_READ_ONLY: z.enum(["on", "off", ""]).default("off").transform((val) => val === "on"),
  // Long-running content scripts raise this; the app keeps the 10 s default.
  DB_CONNECT_TIMEOUT_SECONDS: z.coerce.number().int().min(1).max(120).default(10),
  STALL_RECORDER_ENABLED: z
    .enum(["true", "false", "1", "0", ""])
    .default("true")
    .transform((val) => val !== "false" && val !== "0"),
  DB_WATCHDOG_ENABLED: z
    .enum(["true", "false", "1", "0", ""])
    .default("true")
    .transform((val) => val !== "false" && val !== "0"),
  DB_WATCHDOG_INTERVAL_MS: z.coerce.number().int().min(1000).max(60_000).default(10_000),
  DB_WATCHDOG_TIMEOUT_MS: z.coerce.number().int().min(500).max(15_000).default(4_000),
  DB_WATCHDOG_FAILURES: z.coerce.number().int().min(1).max(10).default(3),
  // On a deploy the old server moves its players over gradually and lets their games finish. Off: it closes at once,
  // in the same safe order. How long it may take is RAILWAY_DEPLOYMENT_DRAINING_SECONDS.
  DEPLOY_HANDOVER_ENABLED: z
    .enum(["true", "false", "1", "0", ""])
    .default("true")
    .transform((val) => val !== "false" && val !== "0"),

  // Redis
  REDIS_URL: z.string().url().optional(),
  // Auction kill switch. Blocks NEW auction entry (queue searches, AI matches,
  // friend-lobby starts) while letting in-flight matches finish — flipping it
  // off mid-incident must never strand live players. Default OFF so a fresh
  // deploy is dark until the operator explicitly enables the mode.
  AUCTION_ENABLED: z
    .enum(["true", "false", "1", "0", ""])
    .default("false")
    .transform((val) => val === "true" || val === "1"),
  // Auction 2.0 cutover switch. Off: the auction queue starts the legacy
  // 3-seat match. On: it seats four and starts the open-clock auction with the
  // simulated league. Read at match start only, so matches already running
  // finish in the mode they started in.
  AUCTION_V2_ENABLED: z
    .enum(["true", "false", "1", "0", ""])
    .default("false")
    .transform((val) => val === "true" || val === "1"),
  // Maximum durable realtime timers handled concurrently by each replica.
  // Keep the default conservative for small/local pools; large synchronized
  // gameplay starts can raise this explicitly after sizing the DB bulkhead.
  REALTIME_TIMER_HANDLER_CONCURRENCY: z.coerce.number().int().min(1).max(30).default(4),
  // Sudden-death rounds played BEFORE a level penalty shootout is declared a
  // DRAW. 0 (default) = no sudden death: level after the regulation 5 kicks
  // each is a draw straight away. N = up to N extra pairs of kicks, then a
  // draw if still level. There is no "unlimited" setting and no fallback
  // winner: a level shootout is always a draw (matches.winner_user_id NULL,
  // winnerDecisionMethod 'draw', +10 RP / 475 coins each in ranked).
  POSSESSION_MAX_SUDDEN_DEATH_ROUNDS: z.coerce.number().int().min(0).max(20).default(0),
  /** Auth requests per 15 min per IP. Carrier NAT puts a whole city on one IP. */
  RATE_LIMIT_AUTH_MAX: z.coerce.number().int().min(1).max(10_000).default(400),
  RANKED_HUMAN_QUEUE_ENABLED: z
    .enum(["true", "false", "1", "0", ""])
    .default("false")
    .transform((val) => val === "true" || val === "1"),
  RANKED_PLACEMENT_AI_ONLY: z
    .enum(["true", "false", "1", "0", ""])
    .default("true")
    .transform((val) => val === "true" || val === "1"),
  RANKED_MM_RESPECT_RP: z
    .enum(["true", "false", "1", "0", ""])
    .default("false")
    .transform((val) => val === "true" || val === "1"),
  // When false, objectives stop progressing and stop awarding coins/XP after
  // matches (paired with hiding the Objectives UI behind the frontend flag).
  OBJECTIVES_ENABLED: z
    .enum(["true", "false", "1", "0", ""])
    .default("true")
    .transform((val) => val !== "false" && val !== "0"),
  // Persistent-bot question_stats refresh job. Ships DISABLED: no scheduler is
  // wired to it in this PR. When a later PR adds a worker/pg_cron trigger, it
  // must gate on this flag. The manual `npm run bot:refresh-question-stats`
  // entrypoint runs regardless (it is invoked by a human, not the scheduler).
  QUESTION_STATS_REFRESH_ENABLED: z
    .enum(["true", "false", "1", "0", ""])
    .default("false")
    .transform((val) => val === "true" || val === "1"),
  // Persistent-bot live selection kill switch. Ships DISABLED (PR7). When OFF
  // the ranked AI-fallback path is byte-identical to today: an ephemeral bot is
  // created per match, no reservation row is ever touched. When ON, an eligible
  // roster bot is reserved and used where one exists; an empty roster or an
  // exhausted eligibility ladder always falls back to the ephemeral path, so
  // matchmaking never fails. Read at selection time (config reflects the
  // deployed env — flipping it is an env change, like every other flag here).
  PERSISTENT_BOTS_ENABLED: z
    .enum(["true", "false", "1", "0", ""])
    .default("false")
    .transform((val) => val === "true" || val === "1"),
  // Guess the Goal (solo knowledge mini-game). Ships DISABLED; the flag blocks
  // only NEW sessions — open sessions can always finish.
  GUESS_THE_GOAL_ENABLED: z
    .enum(["true", "false", "1", "0", ""])
    .default("false")
    .transform((val) => val === "true" || val === "1"),
  // Hard ceiling on the RP gap between a human and the roster bot selected for
  // them. Selection widens ±150 → ±BOT_PAIRING_MAX_RP_GAP and then STOPS: a
  // human with no bot inside the ceiling falls back to the ephemeral path rather
  // than being paired against a far-weaker bot. Exposed as an env var so the
  // ceiling can be retuned by an env change + restart rather than a code change
  // (wider = more roster coverage, worse parity).
  BOT_PAIRING_MAX_RP_GAP: z.coerce.number().int().min(150).max(2000).default(300),
  // How many DISTINCT recent bot identities ranked selection keeps out of a
  // human's fresh candidate pools before re-entry may repeat one. The old
  // 5-identity window let players above the roster's RP ceiling cycle the same
  // ~6 top bots forever — wide enough to be recognized and reported as bots.
  BOT_RANKED_RECENT_WINDOW: z.coerce.number().int().min(1).max(50).default(15),
  // Per-pair frequency cap: once a human has STARTED this many ranked matches
  // against one bot in the trailing 7 days, that bot leaves the fresh pools and
  // selection walks further down the ladder (a new identity beats a closer RP).
  // 0 disables the cap.
  BOT_RANKED_PAIR_WEEKLY_CAP: z.coerce.number().int().min(0).max(20).default(3),
  // Rubber-band governor kill switch (PR9). Ships ENABLED, unlike the flags
  // above, because it is a SAFETY loop, not a feature: it is what keeps roster
  // bots from climbing into the human top 10 and what steers win rate into the
  // 40-45% / 45-55% bands. It is inert while PERSISTENT_BOTS_ENABLED is off
  // (no persistent bot settles a match, so the governor is never invoked), so
  // defaulting ON adds no behavior until the roster actually ships.
  //
  // Turning it OFF zeroes the offset at PIN time (so every match created after
  // the flip runs on base calibrated skill) and additionally drives the stored
  // value to 0 at each bot's next settlement.
  //
  // Two residual windows it does NOT close, by construction:
  //   - a match ALREADY IN FLIGHT keeps the adjustment pinned into its
  //     ranked_context (that immutability is the §1.7 invariant — a live match
  //     must not change under the players);
  //   - during a ROLLING deploy, replicas still running the previous release
  //     read the stored offset directly and cannot honour the new flag.
  // Both drain within one match / one deploy. For an immediate, global stop,
  // zero the column: UPDATE synthetic_player_profiles SET governor_adjustment=0.
  // Base calibrated skill is still bound by the Layer-1 hard clamps either way,
  // so neither window is a safety hole — only a delay in the trim.
  BOT_GOVERNOR_ENABLED: z
    .enum(["true", "false", "1", "0", ""])
    .default("true")
    .transform((val) => val !== "false" && val !== "0"),


  // Free Kicks (real-coins solo mode). Ships DISABLED; the kill switch blocks
  // only NEW rounds — resume/cashout/sweeper keep running while liabilities
  // exist so no player pot is ever stranded.
  // Trivia Mines (house-banked solo mini game). Flag blocks only NEW rounds.
  TRIVIA_MINES_ENABLED: z
    .enum(["true", "false", "1", "0", ""])
    .default("false")
    .transform((val) => val === "true" || val === "1"),
  FREE_KICKS_ENABLED: z
    .enum(["true", "false", "1", "0", ""])
    .default("false")
    .transform((val) => val === "true" || val === "1"),
  // Roster bots playing Free Kicks for real (real stakes/ledger/events) so the
  // stats layer has genuine numbers before humans arrive.
  FREE_KICKS_BOTS_ENABLED: z
    .enum(["true", "false", "1", "0", ""])
    .default("false")
    .transform((val) => val === "true" || val === "1"),
  /** Deprecated 2026-09-06: bots now follow the shared activity model; kept so existing envs still parse. */
  FREE_KICKS_BOTS_TARGET: z.coerce.number().int().min(0).max(200).default(35),
  FREE_KICKS_BOTS_DAILY_SESSIONS: z.coerce.number().int().min(0).max(100000).default(0),
  // Shared audience size for the mini-game bot activity model (measured prod
  // average of daily active humans, 2026-09-06). Raise to make modes look busier.
  SYNTHETIC_ACTIVITY_DAU: z.coerce.number().int().min(0).max(100000).default(195),
  TRIVIA_MINES_BOTS_ENABLED: z
    .enum(["true", "false", "1", "0", ""])
    .default("false")
    .transform((val) => val === "true" || val === "1"),
  /** 0 = derive from SYNTHETIC_ACTIVITY_DAU × mode share. */
  TRIVIA_MINES_BOTS_DAILY_SESSIONS: z.coerce.number().int().min(0).max(100000).default(0),
  // Squad Spin (house-banked solo mini game). Flag blocks only NEW rounds.
  SQUAD_SPIN_ENABLED: z
    .enum(["true", "false", "1", "0", ""])
    .default("false")
    .transform((val) => val === "true" || val === "1"),
  SQUAD_SPIN_BOTS_ENABLED: z
    .enum(["true", "false", "1", "0", ""])
    .default("false")
    .transform((val) => val === "true" || val === "1"),
  SQUAD_SPIN_BOTS_DAILY_SESSIONS: z.coerce.number().int().min(0).max(100000).default(0),
  ROAD_TO_GOAL_BOTS_ENABLED: z
    .enum(["true", "false", "1", "0", ""])
    .default("false")
    .transform((val) => val === "true" || val === "1"),
  ROAD_TO_GOAL_BOTS_DAILY_SESSIONS: z.coerce.number().int().min(0).max(100000).default(0),
  // Road to Goal (real-coins solo mode). New rounds ship disabled; resume,
  // settlement, and stale-round cleanup remain available regardless.
  ROAD_TO_GOAL_ENABLED: z
    .enum(["true", "false", "1", "0", ""])
    .default("false")
    .transform((val) => val === "true" || val === "1"),
  FOOTBALL_GRID_QUEUE_ENABLED: z
    .enum(["true", "false", "1", "0", ""])
    .default("false")
    .transform((val) => val === "true" || val === "1"),
  FOOTBALL_GRID_LOBBY_ENABLED: z
    .enum(["true", "false", "1", "0", ""])
    .default("false")
    .transform((val) => val === "true" || val === "1"),
  FOOTBALL_GRID_BOTS_ENABLED: z
    .enum(["true", "false", "1", "0", ""])
    .default("false")
    .transform((val) => val === "true" || val === "1"),
  // Rolling-deploy gate: a replica of the previous release plays every series as best of 3 with 40-second typed
  // turns. Turn this on only once every replica runs a release that knows a series' own rules (rounds, turn time,
  // pick-from-four); until then rooms keep the standard game and newcomers type.
  FOOTBALL_GRID_RULES_ENABLED: z
    .enum(["true", "false", "1", "0", ""])
    .default("false")
    .transform((val) => val === "true" || val === "1"),
  // Rolling-deploy gate: ship code/migration with v1, then flip to 2 only once
  // every replica understands the immutable v2 policy and private audit schema.
  FOOTBALL_GRID_BOT_MODEL_VERSION: z.coerce.number().int().min(1).max(2).default(1),
  // 'easy' caps every grid bot (any tier, any governor adjustment) at the easy
  // ceilings so new players can beat them; 'adaptive' restores the tier model.
  FOOTBALL_GRID_BOT_DIFFICULTY: z.enum(["easy", "adaptive"]).default("easy"),
  // Grid-only bot safety loop. New matches pin the current adjustment; turning
  // this off pins zero while completed matches continue warming the EMA and
  // reset any stored nerf toward the safe v2 baseline.
  FOOTBALL_GRID_BOT_GOVERNOR_ENABLED: z
    .enum(["true", "false", "1", "0", ""])
    .default("true")
    .transform((val) => val !== "false" && val !== "0"),
  // Tic Tac Toe "Prove it" trial: one challenge per player per series against the rival's last answer. Needs the
  // football_grid_challenge migration; with the flag off neither its column nor its table is touched.
  /** Tic Tac Toe: a known footballer the square's list lacks is checked by a model before he is refused. */
  FOOTBALL_GRID_LIVE_CHECK_ENABLED: z
    .enum(["true", "false", "1", "0", ""])
    .default("false")
    .transform((val) => val === "true" || val === "1"),
  FOOTBALL_CAREER_PILOT: z.enum(["on", "off", "shadow"]).default("on"),
  FOOTBALL_GRID_CONTRADICTIONS: z.enum(["off", "shadow", "enforce", "verified"]).optional(),
  /** Refuse a clue the footballer's dated career rules out, instead of asking the model. */
  FOOTBALL_GRID_RULED_OUT: z.enum(["off", "on"]).default("off"),
  /** Ask a model whom a refused, unrecognised or shared name meant before refusing it (part of the live check). */
  FOOTBALL_GRID_NAME_CHECK: z.enum(["off", "on"]).default("on"),
  /**
   * Reads a badly misspelt name as the one answer of a question's own list it is clearly nearest to: clubs and countries
   * too, and footballers also when somebody off the list who is no household name is as near.
   */
  NAME_NEAREST_LISTED: z.enum(["off", "on"]).default("on"),
  /** Judge an unlisted footballer from his stored career sheet first; only what it leaves open pays for a web search. */
  FOOTBALL_GRID_SHEETS: z.enum(["off", "on"]).default("on"),
  /** The longest a Tic Tac Toe move waits for its check (a ranked one needs a web search). */
  FOOTBALL_GRID_LIVE_CHECK_WAIT_MS: z.coerce.number().int().min(2_000).max(20_000).default(10_000),
  FOOTBALL_GRID_RANKED_DAILY_SEARCHES: z.coerce.number().int().min(0).optional(),
  FOOTBALL_GRID_CHALLENGE_ENABLED: z
    .enum(["true", "false", "1", "0", ""])
    .default("false")
    .transform((val) => val === "true" || val === "1"),
  FOOTBALL_GRID_COINS_ENABLED: z
    .enum(["true", "false", "1", "0", ""])
    .default("false")
    .transform((val) => val === "true" || val === "1"),
  // Independent rollout gate for the competitive TP ledger/leaderboard. TP
  // intentionally remains available when coin payouts are paused or capped.
  FOOTBALL_GRID_POINTS_ENABLED: z
    .enum(["true", "false", "1", "0", ""])
    .default("false")
    .transform((val) => val === "true" || val === "1"),
  FOOTBALL_GRID_RISK_HASH_SECRET: z.string().optional(),
  // Guest friend lobbies (two flags so a rollback can DRAIN). Provisioning off:
  // no new guest users, no new guest rooms/memberships; guests already in a
  // room may reconnect and finish. Reconnect off: every guest token is refused
  // (HTTP principal and socket), so provisioning is only usable with reconnect on.
  GUEST_HTTP_ENABLED: z
    .enum(["true", "false", "1", "0", ""])
    .default("false")
    .transform((val) => val === "true" || val === "1"),
  GUEST_LOBBIES_PROVISIONING_ENABLED: z
    .enum(["true", "false", "1", "0", ""])
    .default("false")
    .transform((val) => val === "true" || val === "1"),
  /** Zone match (Ranked 2.0 beta): a host alone may start against the server bot. */
  ZONE_MATCH_BOT_ENABLED: z
    .enum(["true", "false", "1", "0", ""])
    .default("false")
    .transform((val) => val === "true" || val === "1"),
  /** Zone match (Ranked 2.0 beta): the matchmaking queue (search → human pair or bot fallback). */
  ZONE_MATCH_QUEUE_ENABLED: z
    .enum(["true", "false", "1", "0", ""])
    .default("false")
    .transform((val) => val === "true" || val === "1"),
  /**
   * Season 3 Quiz Match items (cosmetics, bundles): their catalogue entries, purchases, loadout writes and items match
   * creation. Off = today's store; owned items and running items matches keep working.
   */
  SEASON3_ITEMS_ENABLED: z
    .enum(["true", "false", "1", "0", ""])
    .default("false")
    .transform((val) => val === "true" || val === "1"),
  /** Season 3 store crates (random item, published odds). Needs SEASON3_ITEMS_ENABLED too. Off by default. */
  SEASON3_CRATES_ENABLED: z
    .enum(["true", "false", "1", "0", ""])
    .default("false")
    .transform((val) => val === "true" || val === "1"),
  /**
   * Season 3 stickers (album, packs from the Store / rank tiers / Road levels, loose stickers after wins, swaps). Needs
   * SEASON3_ITEMS_ENABLED and SEASON3_REWARDS_ENABLED too. Off by default.
   */
  SEASON3_STICKERS_ENABLED: z
    .enum(["true", "false", "1", "0", ""])
    .default("false")
    .transform((val) => val === "true" || val === "1"),
  /** Season 3 Season Road (Season XP, levels, level rewards). Needs SEASON3_REWARDS_ENABLED too. Off by default. */
  SEASON3_ROAD_ENABLED: z
    .enum(["true", "false", "1", "0", ""])
    .default("false")
    .transform((val) => val === "true" || val === "1"),
  /** Football Chess (played in the browser): its question sets. Off by default: hidden for launch (owner 2026-12-21). */
  SEASON3_FOOTBALL_CHESS_ENABLED: z
    .enum(["true", "false", "1", "0", ""])
    .default("false")
    .transform((val) => val === "true" || val === "1"),
  /** Season 3 unlock feed (new items / badges / titles announced once). Off by default. */
  SEASON3_UNLOCKS_ENABLED: z
    .enum(["true", "false", "1", "0", ""])
    .default("false")
    .transform((val) => val === "true" || val === "1"),
  /** Season 3 Play page server data (synced favourites, done-today). Off by default: the routes answer 404. */
  SEASON3_PLAY_ENABLED: z
    .enum(["true", "false", "1", "0", ""])
    .default("false")
    .transform((val) => val === "true" || val === "1"),
  /**
   * Auction 2.0, on trial (owner 2026-12-31): the league and the final are played chance by chance by the new match
   * engine. Staging only until the owner has checked it there. Matches keep the engine they were made with.
   */
  AUCTION_CHANCE_ENGINE_ENABLED: z
    .enum(["true", "false", "1", "0", ""])
    .default("false")
    .transform((val) => val === "true" || val === "1"),
  /**
   * Auction 2.0, on trial (owner 2026-12-30): the last manager who needs a player in a line chooses between one he sees
   * and a mystery player, instead of being handed whoever comes up. Matches keep the rule they were made with.
   */
  AUCTION_LAST_DEAL_ENABLED: z
    .enum(["true", "false", "1", "0", ""])
    .default("false")
    .transform((val) => val === "true" || val === "1"),
  /**
   * Auction packs (owner 2026-12-16): with this and REAL_MONEY_ENABLED on, every Auction 2.0 pack outside
   * AUCTION_FREE_PACKS is hosted only by someone who bought it (sold as `auction_pack` store products). Off: every pack
   * is free, as before. Only friendly rooms are gated: ranked, the online queue and practice draw every pack in the rotation.
   */
  AUCTION_PACKS_PAID: z
    .enum(["true", "false", "1", "0", ""])
    .default("false")
    .transform((val) => val === "true" || val === "1"),
  /** Comma-separated Auction pack slugs every host may put on a friendly table while AUCTION_PACKS_PAID is on. */
  AUCTION_FREE_PACKS: z
    .string()
    .default("all-stars")
    .transform((val) => val.split(",").map((slug) => slug.trim()).filter((slug) => /^[a-z0-9-]{1,32}$/.test(slug))),
  /**
   * The one cash switch: every sale for real money (Stripe Checkout) — Season 3 coin packs and chests and the legacy
   * coin pack checkout. Off = no cash product is listed or sold; webhooks for earlier payments still apply.
   */
  REAL_MONEY_ENABLED: z
    .enum(["true", "false", "1", "0", ""])
    .default("false")
    .transform((val) => val === "true" || val === "1"),
  /**
   * On: a lower-price checkout is charged only for a card issued in a lower-price country, else its hold is voided.
   * Off (owner 2026-12-21): any card pays the price the page showed.
   */
  STORE_CARD_COUNTRY_CHECK_ENABLED: z
    .enum(["true", "false", "1", "0", ""])
    .default("false")
    .transform((val) => val === "true" || val === "1"),
  /**
   * PLACEHOLDER PRICE (owner 12-03: "will work on pricing later"). The Season 3 Season Pass in USD cents, standard and
   * reduced tier; the Season Set's numbers until the owner sets the real ones. The pass's quote reads these, not its
   * store_products row.
   */
  // New passes cost coins. Historical Stripe purchases retain their recorded USD quote.
  SEASON_PASS_PRICE_COINS: z.coerce.number().int().positive().max(100000000).default(10000),
  SEASON_PASS_PRICE_CENTS: z.coerce.number().int().min(99).default(799),
  SEASON_PASS_REDUCED_PRICE_CENTS: z.coerce.number().int().min(99).default(449),
  /**
   * Season 3 ranked Elo: on = every ranked game is rated (Kick Off, Tic Tac Toe, Auction and the room games), no list.
   * Off = no ranked admission anywhere (the product before Season 3). Admitted matches finish and settle either way.
   */
  SEASON3_RANKED_ENABLED: z
    .enum(["true", "false", "1", "0", ""])
    .default("false")
    .transform((val) => val === "true" || val === "1"),
  /** Karma: leaving a ranked match costs karma and a wait. Off = nothing is counted, shown or refused. Needs ranked Elo on. */
  KARMA_ENABLED: z
    .enum(["true", "false", "1", "0", ""])
    .default("false")
    .transform((val) => val === "true" || val === "1"),
  /** Old per-game list (rank keys, comma-separated), still read so a deploy before SEASON3_RANKED_ENABLED changes nothing. */
  SEASON3_RANKED_GAMES: z
    .string()
    .default('')
    .transform((val) => val.split(',').map((game) => game.trim()).filter(Boolean)),
  /**
   * Season 3 Matchday and daily rewards: the Matchday calendar and streak, first-finish pay per game and day (one
   * reward ledger), and with them OFF the legacy daily-challenge score pay, Draft and Guess the Goal coins. Off = today.
   */
  SEASON3_REWARDS_ENABLED: z
    .enum(["true", "false", "1", "0", ""])
    .default("false")
    .transform((val) => val === "true" || val === "1"),
  /**
   * Season 3 badges, earned titles and stamped-frame stamps: 'off' = nothing is projected and nothing shows; 'shadow' =
   * grants are written, nothing is shown; 'on' = everything. Legacy achievements and event awards are untouched in every state.
   */
  /**
   * Season 3 profile: the Collection (the catalogue with what a player owns, on every profile), play-time stats (hours
   * per game) and the per-member visibility of both. Off = none of their endpoints answer and the profile is today's.
   */
  SEASON3_PROFILE_ENABLED: z
    .enum(["true", "false", "1", "0", ""])
    .default("false")
    .transform((val) => val === "true" || val === "1"),
  SEASON3_BADGES_ENABLED: z
    .enum(["off", "shadow", "on", ""])
    .default("off")
    .transform((val) => (val === "" ? "off" : val)),
  /**
   * ISO time of the Season 3 ranked reset: until then the cabinet freezes the legacy Classics a player is shown as unlocked
   * (their computed inputs change at the reset, so nothing new is frozen after it). Empty = no cutoff yet.
   */
  SEASON3_LEGACY_SNAPSHOT_UNTIL: z.string().default(''),
  /**
   * Season 3 kill switch for the server-verified classic Daily Challenges (on with SEASON3_REWARDS_ENABLED). Off with the
   * rewards on: the legacy browser-judged flow, which then pays and counts nothing (as before the verified build).
   */
  SEASON3_VERIFIED_DAILIES_ENABLED: z
    .enum(["true", "false", "1", "0", ""])
    .default("true")
    .transform((val) => val === "true" || val === "1"),
  /** The online queue: only people can take the seat for this long, then a bot joins after a random wait up to the max. */
  ONLINE_HUMAN_ONLY_MS: z.coerce.number().int().min(0).max(120_000).default(10_000),
  ONLINE_BOT_JOIN_MAX_MS: z.coerce.number().int().min(0).max(120_000).default(30_000),
  /** First day (Buenos Aires) of the daily Codenames word boards; the picture boards end the day before. The web has the same date. */
  CODENAMES_WORDS_START: z.string().regex(/^\d{4}-\d{2}-\d{2}$/)
    .refine((day) => { const ms = Date.parse(`${day}T00:00:00Z`); return !Number.isNaN(ms) && new Date(ms).toISOString().startsWith(day); }, 'Not a real date').default('2026-12-26'),
  /** The league the ranked Football Draft queue plays (one table for everyone; changed per season or week). */
  ONLINE_DRAFT_LEAGUE: z.string().trim().regex(/^[a-z0-9-]{1,20}$/).default('pl'),
  /** The bot-fallback window is drawn at random per search: a fixed delay reads as scripted (owner feedback 2026-08-26). */
  ZONE_MATCH_BOT_FALLBACK_MIN_MS: z.coerce.number().int().min(1_000).max(120_000).default(10_000),
  ZONE_MATCH_BOT_FALLBACK_MAX_MS: z.coerce.number().int().min(1_000).max(120_000).default(20_000),
  /** Kill switch: room games switched off by name, comma-separated. Every room game is on otherwise. */
  ROOM_GAMES_DISABLED: z
    .string()
    .default('')
    .transform((val) => val.split(',').map((game) => game.trim()).filter(Boolean)),
  /** Friend duels by game, comma-separated (e.g. "buscaminas,pistas"); empty = no duel rooms. */
  DUEL_GAMES_ENABLED: z
    .string()
    .default('')
    .transform((val) => val.split(',').map((game) => game.trim()).filter(Boolean)),
  GUEST_LOBBIES_RECONNECT_ENABLED: z
    .enum(["true", "false", "1", "0", ""])
    .default("false")
    .transform((val) => val === "true" || val === "1"),
  /**
   * Guest "Play now" bot matches (Tic Tac Toe / Auction) from the public game
   * pages. Kill switch only — a guest still needs provisioning + reconnect on.
   */
  // Season mode is switched only at a reviewed match boundary.
  POSSESSION_MCQ_ONLY: z.enum(['true', 'false', '1', '0', '']).default('false')
    .transform((value) => value === 'true' || value === '1'),
  GUEST_BOT_MATCHES_ENABLED: z
    .enum(["true", "false", "1", "0", ""])
    .default("false")
    .transform((val) => val === "true" || val === "1"),
  /** Random wait before a guest practice table is seated, so it feels like matchmaking. */
  GUEST_BOT_MATCH_DELAY_MIN_MS: z.coerce.number().int().min(0).default(5_000),
  GUEST_BOT_MATCH_DELAY_MAX_MS: z.coerce.number().int().min(0).default(25_000),
  /** Keys the stored guest ip/device hashes; falls back to the Supabase secret key. */
  GUEST_SIGNAL_HMAC_KEY: z.string().optional(),
  FOOTBALL_GRID_XP_ENABLED: z
    .enum(["true", "false", "1", "0", ""])
    .default("true")
    .transform((val) => val !== "false" && val !== "0"),
  FOOTBALL_GRID_PACK_PREVIEW_ENABLED: z
    .enum(["true", "false", "1", "0", ""])
    .default("false")
    .transform((value) => value === "true" || value === "1"),
  FOOTBALL_GRID_CONTENT_ENABLED: z
    .enum(["true", "false", "1", "0", ""])
    .default("false")
    .transform((val) => val === "true" || val === "1"),
  FOOTBALL_GRID_BOT_FALLBACK_MS: z.coerce.number().int().min(1_000).max(120_000).default(10_000),
  // Each realtime replica periodically attempts to drain the shared Grid
  // queue. The distributed matchmaking lock makes all but one attempt a cheap
  // no-op. Set to 0 for an emergency disable without disabling queue joins.
  FOOTBALL_GRID_MM_SWEEP_MS: z.coerce.number().int().min(0).max(60_000).default(750),

  // Supabase
  SUPABASE_URL: z.string().url().optional(),
  SUPABASE_ANON_KEY: z.string().optional(),
  // Modern server-only API key (sb_secret_...). Required only when hosted
  // Supabase Auth IP forwarding is explicitly enabled.
  SUPABASE_SECRET_KEY: z.string().optional(),
  SUPABASE_SERVICE_ROLE_KEY: z.string().optional(),
  SUPABASE_AUTH_IP_FORWARDING_ENABLED: z
    .enum(["true", "false", "1", "0", ""])
    .default("false")
    .transform((val) => val === "true" || val === "1"),
  // Separate per-process bulkhead for hosted Auth, whose work sits outside the
  // application's postgres.js pool.
  AUTH_INFLIGHT_LIMIT: z.coerce.number().int().min(1).max(30).default(4),
  AUTH_QUEUE_LIMIT: z.coerce.number().int().min(0).max(1000).default(16),
  AUTH_ACQUIRE_TIMEOUT_MS: z.coerce.number().int().min(100).max(10_000).default(2000),
  AUTH_REQUEST_TIMEOUT_MS: z.coerce.number().int().min(500).max(30_000).default(10_000),
  SMSOFFICE_API_KEY: z.string().optional(),
  SMSOFFICE_SENDER: z.string().default("QuizBall"),
  SMSOFFICE_DRY_RUN: z
    .enum(["true", "false", "1", "0", ""])
    .default("false")
    .transform((val) => val === "true" || val === "1"),
  SMSOFFICE_CALLBACK_SECRET: z.string().optional(),
  SUPABASE_SMS_HOOK_SECRET: z.string().optional(),

  // JWT Verification
  SUPABASE_JWKS_URL: z.string().url().optional(),
  SUPABASE_JWT_ISSUER: z.string().optional(),
  SUPABASE_JWT_AUDIENCE: z.string().optional(),
  // Local development only (honoured when NODE_ENV=local): tokens from this issuer are checked against this key set,
  // so a local stack accepts both real sign-ins (the normal path) and invented test players.
  LOCAL_TEST_AUTH_ISSUER: z.string().url().optional(),
  LOCAL_TEST_AUTH_JWKS_URL: z.string().url().optional(),
  SUPABASE_JWT_SECRET: z
    .string()
    .min(32, "JWT secret must be at least 32 characters")
    .optional(),

  // Token Lifetimes
  // Refresh token cookie max age in milliseconds (default: 7 days)
  REFRESH_TOKEN_MAX_AGE_MS: z.coerce.number().positive().optional(),

  // Who has the whole Dark Arts pack (celebrations and emotes) without buying it, to try it out: user ids, comma
  // separated. `all` (everybody, guests and computer players too) counts only when NODE_ENV=local. Default: nobody.
  DARK_ARTS_TESTERS: z.string().optional(),

  // The team's test accounts that hold everything on sale (coins or money) without buying it: user ids, comma
  // separated. No purchase is recorded for them. Default: nobody.
  ALL_ITEMS_USER_IDS: z
    .string()
    .default("")
    .transform((value) => value.split(",").map((part) => part.trim().toLowerCase()).filter(Boolean))
    .pipe(z.array(z.string().uuid()).max(5)),

  // Accounts that see a player's rating from the start of his lot in Auction, before anybody else at the
  // table does: user ids, comma separated. Default: nobody.
  AUCTION_RATING_VIEWERS: z
    .string()
    .default("")
    .transform((value) => value.split(",").map((part) => part.trim().toLowerCase()).filter(Boolean))
    .pipe(z.array(z.string().uuid()).max(5)),

  // Accounts that may ask which accounts are people and which the computer plays: user ids, comma separated.
  // Default: nobody, and the route answers 404.
  ACCOUNT_KIND_VIEWERS: z
    .string()
    .default("")
    .transform((value) => value.split(",").map((part) => part.trim().toLowerCase()).filter(Boolean))
    .pipe(z.array(z.string().uuid()).max(5)),

  // Load-testing rate-limit bypass. When set (NON-PROD ONLY), a request whose
  // `x-chaos-bypass` header matches this secret skips the API rate limiter so
  // the chaos harness can drive real RPS. Hard-disabled when NODE_ENV==='prod'.
  CHAOS_BYPASS_TOKEN: z.string().optional(),
  // Weekend League ops controls (pause/resume/cancel/test tournaments).
  // Unset = the WL ops surface is disabled entirely (404).
  WL_OPS_TOKEN: z.string().optional(),
  // Master switch for WL orchestration: weekly REAL tournament creation and
  // reconciler ticks. Default OFF — test tournaments via the ops API still
  // work when the orchestrator loop is started manually (force-tick), so
  // staging can exercise the flow before launch without auto-creating real
  // Saturday events that the stub engine would farce-complete.
  WL_ORCHESTRATION_ENABLED: z
    .string()
    .transform((v) => v === 'true')
    .pipe(z.boolean())
    .optional()
    .default('false'),

  // Orshabatoba (weekly podcast quiz night, owner 2026-11-23): every Monday
  // the orchestrator opens a fresh host-run event, and only the account with
  // this email can press Start. Empty = no weekly event is created.
  WL_HOST_EVENT_EMAIL: z.string().trim().toLowerCase().default('octopuswetransfer@gmail.com'),

  // Weekend League paused (owner 2026-11-13): no weekly events are created
  // and ranked matches stop accruing QP. Set "false" to bring it back.
  WL_PAUSED: z
    .enum(["true", "false", "1", "0", ""])
    .default("true")
    .transform((val) => val === "true" || val === "1"),

  // Daily comeback experiment mechanics. Rewards and outbound reminders ship
  // disabled so deploying the code cannot change the coin economy or send an
  // email before the matching product experiment is deliberately launched.
  DAILY_COMEBACK_REWARDS_ENABLED: z
    .enum(["true", "false", "1", "0", ""])
    .default("false")
    .transform((val) => val === "true" || val === "1"),
  DAILY_STREAK_BONUS_COINS: z.coerce.number().int().min(0).max(10_000).default(250),
  DAILY_REMINDERS_ENABLED: z
    .enum(["true", "false", "1", "0", ""])
    .default("false")
    .transform((val) => val === "true" || val === "1"),

  // Inactive-player comeback email experiment. This is a second, independent
  // kill switch in addition to the inactive PostHog feature flag: deploying
  // the worker alone can never assign players or send email.
  RETENTION_EMAIL_EXPERIMENT_ENABLED: z
    .enum(["true", "false", "1", "0", ""])
    .default("false")
    .transform((val) => val === "true" || val === "1"),
  RETENTION_EMAIL_MIN_INACTIVE_DAYS: z.coerce.number().int().min(1).max(30).default(3),
  RETENTION_EMAIL_MAX_INACTIVE_DAYS: z.coerce.number().int().min(2).max(60).default(7),
  RETENTION_EMAIL_FREQUENCY_DAYS: z.coerce.number().int().min(1).max(90).default(7),
  RETENTION_EMAIL_MIN_LEAD_HOURS: z.coerce.number().int().min(1).max(72).default(18),
  RETENTION_EMAIL_MAX_LEAD_HOURS: z.coerce.number().int().min(2).max(168).default(24),
  RETENTION_EMAIL_BATCH_SIZE: z.coerce.number().int().min(1).max(100).default(25),
  // Hard campaign-wide assignment cap. Zero is intentionally safe: even if
  // the worker switch is enabled, nobody is assigned until a rollout cap is
  // chosen. Roughly half of assignments receive email in the 50/50 test.
  RETENTION_EMAIL_ASSIGNMENT_CAP: z.coerce.number().int().min(0).max(10_000).default(0),
  // Optional staging/canary allowlist. UUIDs avoid putting recipient email
  // addresses in configuration or logs. Blank means no additional filter.
  RETENTION_EMAIL_USER_ID_ALLOWLIST: z
    .string()
    .default("")
    .transform((value) => value.split(",").map((part) => part.trim()).filter(Boolean))
    .pipe(z.array(z.string().uuid()).max(50)),

  // Separate campaign for established Georgian players who have been dormant
  // for weeks. It deliberately has its own kill switch and hard assignment
  // cap so changing the Weekend League campaign cannot start this audience.
  DORMANT_COMEBACK_EMAIL_EXPERIMENT_ENABLED: z
    .enum(["true", "false", "1", "0", ""])
    .default("false")
    .transform((val) => val === "true" || val === "1"),
  DORMANT_COMEBACK_EMAIL_MIN_INACTIVE_DAYS: z.coerce.number().int().min(7).max(180).default(14),
  DORMANT_COMEBACK_EMAIL_MAX_INACTIVE_DAYS: z.coerce.number().int().min(8).max(365).default(90),
  DORMANT_COMEBACK_EMAIL_MIN_LIFETIME_MATCHES: z.coerce.number().int().min(1).max(1_000).default(3),
  // Zero is the safe default. Approximately half of a 200-assignment test
  // receives email and half remains an intention-to-treat control.
  DORMANT_COMEBACK_EMAIL_ASSIGNMENT_CAP: z.coerce.number().int().min(0).max(10_000).default(0),
  DORMANT_COMEBACK_EMAIL_USER_ID_ALLOWLIST: z
    .string()
    .default("")
    .transform((value) => value.split(",").map((part) => part.trim()).filter(Boolean))
    .pipe(z.array(z.string().uuid()).max(50)),

  // Durable 3/7/14/30/60-day reactivation journey. The database configuration,
  // PostHog flag and this environment switch must all permit work; false is a
  // deployment-safe default and mobile marketing remains separately locked.
  REACTIVATION_JOURNEY_ENABLED: z
    .enum(["true", "false", "1", "0", ""])
    .default("false")
    .transform((val) => val === "true" || val === "1"),
  REACTIVATION_JOURNEY_BATCH_SIZE: z.coerce.number().int().min(1).max(100).default(25),
  REACTIVATION_JOURNEY_USER_ID_ALLOWLIST: z
    .string()
    .default("")
    .transform((value) => value.split(",").map((part) => part.trim()).filter(Boolean))
    .pipe(z.array(z.string().uuid()).max(50)),

  // API Docs (Swagger) - Basic Auth protection
  DOCS_ENABLED: z.enum(["true", "false", "1", "0", ""]).optional(),
  DOCS_USERNAME: z.string().optional(),
  DOCS_PASSWORD: z.string().optional(),

  // API Server URL (for OpenAPI documentation)
  API_BASE_URL: z.string().url().optional(),

  // OpenRouter (AI translation)
  OPENROUTER_API_KEY: z.string().optional(),
  OPENROUTER_MODEL: z.string().default("google/gemini-2.0-flash-001"),

  // OpenAI (CMS campaign artwork generation)
  OPENAI_API_KEY: z.preprocess(
    (value) => value === '' ? undefined : value,
    z.string().min(1).optional(),
  ),
  OPENAI_IMAGE_MODEL: z.string().min(1).default('gpt-image-2'),
  OPENAI_IMAGE_QUALITY: z.enum(['low', 'medium', 'high']).default('high'),

  // Anthropic (live checks of typed answers the stored list does not know). Without a key they are off.
  ANTHROPIC_API_KEY: z.preprocess(
    (value) => value === '' ? undefined : value,
    z.string().min(1).optional(),
  ),
  ANSWER_CHECK_MODEL: z.string().min(1).default('claude-sonnet-5-6'),
  /** The checker service that runs the checks on one HQ subscription (quizball-question-agents src/answer-checker). Set, it is used instead of the key. */
  ANSWER_CHECKER_URL: z.preprocess((value) => value === '' ? undefined : value, z.string().url().optional()),
  ANSWER_CHECKER_KEY: z.preprocess((value) => value === '' ? undefined : value, z.string().min(32).optional()),
  /** The longest a player waits for a verdict; a web search that takes longer finishes without them. */
  ANSWER_CHECK_WAIT_MS: z.coerce.number().int().min(1_000).max(15_000).default(6_000),
  /** Checks a day per game, over all servers: what the model knows, and web searches (the costly ones). */
  ANSWER_CHECK_DAILY_RECALLS: z.coerce.number().int().min(0).default(20_000),
  ANSWER_CHECK_DAILY_SEARCHES: z.coerce.number().int().min(0).default(500),
  /** Sky Shot days kept built ahead from today, every hour, from reviewed questions in the library; 0 = off (HQ builds them). */
  SKY_SHOT_DAYS_AHEAD: z.coerce.number().int().min(0).max(60).default(30),
  /** Whether checked answers are looked at again and added to the lists by themselves. Off: they wait for HQ. */
  ANSWER_LEARNING_ENABLED: z.enum(['true', 'false']).default('true').transform((value) => value === 'true'),

  // No native sales until the provider credentials and an explicit SKU map are present.
  NATIVE_IAP_ENABLED: z.enum(["true", "false"]).default("false").transform(value => value === "true"),
  NATIVE_IAP_PRODUCTS: z.string().optional(),
  APP_STORE_ROOT_CERTS_BASE64: z.string().optional(),
  APP_STORE_APP_ID: z.preprocess(
    value => typeof value === 'string' && !value.trim() ? undefined : value,
    z.coerce.number().int().positive().optional(),
  ),
  GOOGLE_PLAY_PUSH_AUDIENCE: z.string().optional(),
  GOOGLE_PLAY_PUSH_EMAIL: z.string().optional(),
  GOOGLE_PLAY_PUSH_SUBSCRIPTION: z.string().optional(),
  APP_STORE_ISSUER_ID: z.string().optional(),
  APP_STORE_KEY_ID: z.string().optional(),
  APP_STORE_PRIVATE_KEY: z.string().optional(),
  GOOGLE_PLAY_SERVICE_EMAIL: z.string().optional(),
  GOOGLE_PLAY_PRIVATE_KEY: z.string().optional(),
  // Stripe (Store payments)
  STRIPE_ACCOUNT_ID: z.string().optional(),
  STRIPE_SECRET_KEY: z.string().optional(),
  STRIPE_WEBHOOK_SECRET: z.string().optional(),
  // Incomplete checkout settings disable sales without preventing subscription management or API startup.
  STRIPE_SUCCESS_URL: z.string().url().optional().catch(undefined),
  STRIPE_CANCEL_URL: z.string().url().optional().catch(undefined),

  // Grafana Loki log shipping
  GRAFANA_LOKI_URL: z.string().url().optional(),
  GRAFANA_LOKI_USER: z.string().optional(),
  GRAFANA_LOKI_API_KEY: z.string().optional(),
  GRAFANA_LOKI_JOB: z.string().default("quizball-backend"),

  // PostHog read access for the CMS HQ analytics page (personal API key with
  // query:read on the project). All optional: without them /admin/hq/analytics/posthog
  // reports { connected: false }. POSTHOG_API_HOST defaults to the app host
  // derived from POSTHOG_HOST (us.i.posthog.com → us.posthog.com).
  POSTHOG_PERSONAL_API_KEY: z.preprocess((v) => (v === '' ? undefined : v), z.string().optional()),
  POSTHOG_PROJECT_ID: z.preprocess(
    (v) => (v === '' ? undefined : v),
    z.string().regex(/^\d+$/, 'POSTHOG_PROJECT_ID must be numeric').optional(),
  ),
  POSTHOG_API_HOST: z.preprocess((v) => (v === '' ? undefined : v), z.string().url().optional()),

  // Resend transactional email (used by the ops/daily-report endpoint)
  RESEND_API_KEY: z.string().optional(),
  RESEND_WEBHOOK_SECRET: z.string().optional(),
  // Email provider switch: 'resend' (default) or 'ses'. SES reads the standard
  // AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY env pair; the webhook token gates
  // the SNS bounce/complaint endpoint (SNS cannot sign like svix does).
  EMAIL_PROVIDER: z.enum(['resend', 'ses']).default('resend'),
  AWS_SES_REGION: z.string().default('eu-central-1'),
  SES_WEBHOOK_TOKEN: z.string().optional(),
  RESEND_FROM_EMAIL: z.string().default("Quizball Ops <ops@quizball.io>"),
  // Shared secret the scheduled report agent presents to POST the daily report.
  OPS_REPORT_TOKEN: z.string().optional(),
  // Quiz-page agent: sha256 (hex) of its bearer token and the user its writes are recorded as. Both unset = off.
  CAMPAIGN_AGENT_TOKEN_SHA256: z.preprocess((value) => value === '' ? undefined : value, z.string().regex(/^[a-f0-9]{64}$/).optional()),
  CAMPAIGN_AGENT_USER_ID: z.preprocess((value) => value === '' ? undefined : value, z.string().uuid().optional()),
  // Machines that run content makers for HQ: "server=<sha256 of its token>,facts=…,desk=…". Unset = the route answers 404.
  HQ_MACHINE_TOKENS_SHA256: z.string().optional(),
  // Where player contact/feedback submissions are emailed.
  FEEDBACK_RECIPIENT_EMAIL: z.string().email().default("nika@quizball.io"),
});

type ConfigSchema = z.infer<typeof configSchema>;

export interface Config extends Omit<ConfigSchema, "DOCS_ENABLED"> {
  DOCS_ENABLED: boolean;
}

class ConfigError extends AppError {
  constructor(message: string, details: unknown = null) {
    super(message, 500, ErrorCode.INTERNAL_ERROR, details);
  }
}

export function parseConfig(env: NodeJS.ProcessEnv): Config {
  const result = configSchema.safeParse(env);

  if (!result.success) {
    const fieldErrors = result.error.flatten().fieldErrors;
    throw new ConfigError(
      `Invalid configuration: ${JSON.stringify(fieldErrors)}`,
      { fieldErrors },
    );
  }

  if (result.data.PUSH_DELIVERY_ENABLED && (!result.data.PUSH_TOKEN_ENCRYPTION_KEY || !result.data.PUSH_TOKEN_FINGERPRINT_KEY)) {
    throw new ConfigError('Push delivery requires encryption and stable fingerprint keys.');
  }
  if (result.data.PUSH_DELIVERY_ENABLED && !result.data.PUSH_EXPO_ACCESS_TOKEN?.trim()) {
    throw new ConfigError('Push delivery requires an Expo access token and project enhanced push security.');
  }
  if (result.data.PUSH_TOKEN_DECRYPTION_KEYS) {
    try {
      const keys = JSON.parse(result.data.PUSH_TOKEN_DECRYPTION_KEYS);
      if (!keys || Array.isArray(keys) || typeof keys !== 'object' ||
          Object.entries(keys).some(([id, value]) => !/^[a-zA-Z0-9_-]{1,40}$/.test(id) || typeof value !== 'string' || !/^[a-f0-9]{64}$/i.test(value))) throw new Error();
    } catch { throw new ConfigError('Push decryption key ring must contain versioned 32-byte hexadecimal keys.'); }
  }

  const searchConsoleValues = [
    result.data.GOOGLE_SEARCH_CONSOLE_SITE_URL,
    result.data.GOOGLE_SEARCH_CONSOLE_SERVICE_ACCOUNT_EMAIL,
    result.data.GOOGLE_SEARCH_CONSOLE_PRIVATE_KEY,
  ];
  const configuredSearchConsoleValues = searchConsoleValues.filter(Boolean).length;
  if (configuredSearchConsoleValues > 0 && configuredSearchConsoleValues < searchConsoleValues.length) {
    throw new ConfigError(
      'Invalid configuration: Google Search Console credentials must be configured together.',
      { configuredSearchConsoleValues },
    );
  }

  if (result.data.GUEST_BOT_MATCH_DELAY_MIN_MS > result.data.GUEST_BOT_MATCH_DELAY_MAX_MS) {
    throw new ConfigError('Invalid configuration: GUEST_BOT_MATCH_DELAY_MIN_MS must not exceed GUEST_BOT_MATCH_DELAY_MAX_MS', {
      fieldErrors: { GUEST_BOT_MATCH_DELAY_MAX_MS: ['must be >= GUEST_BOT_MATCH_DELAY_MIN_MS'] },
    });
  }
  if (result.data.NODE_ENV !== 'local'
      && (result.data.FOOTBALL_GRID_COINS_ENABLED || result.data.FOOTBALL_GRID_POINTS_ENABLED)
      && (result.data.FOOTBALL_GRID_RISK_HASH_SECRET?.trim().length ?? 0) < 32) {
    throw new ConfigError('Invalid configuration: FOOTBALL_GRID_RISK_HASH_SECRET must be at least 32 characters when Football Grid coins or points are enabled.', { nodeEnv: result.data.NODE_ENV });
  }

  // REGRESSION_* harness flags pin question randomness / collapse matchmaking
  // delays for the test harness. They MUST never run outside local — in
  // staging/prod they would change real gameplay (deterministic questions, near-
  // instant matchmaking). Checked first so a misconfiguration fails boot fast.
  const regressionFlag =
    (["REGRESSION_DETERMINISTIC", "REGRESSION_FAST_TIMERS"] as const).find(
      (k) => env[k] === "1" || env[k] === "true",
    );
  if (regressionFlag && result.data.NODE_ENV !== "local") {
    throw new ConfigError(
      `Invalid configuration: ${regressionFlag} may only be set in the local environment (it is a regression-harness-only flag).`,
      { nodeEnv: result.data.NODE_ENV, flag: regressionFlag },
    );
  }

  if (result.data.RETENTION_EMAIL_MIN_INACTIVE_DAYS >= result.data.RETENTION_EMAIL_MAX_INACTIVE_DAYS) {
    throw new ConfigError(
      "Invalid configuration: RETENTION_EMAIL_MIN_INACTIVE_DAYS must be less than RETENTION_EMAIL_MAX_INACTIVE_DAYS.",
    );
  }

  if (result.data.RETENTION_EMAIL_MIN_LEAD_HOURS >= result.data.RETENTION_EMAIL_MAX_LEAD_HOURS) {
    throw new ConfigError(
      "Invalid configuration: RETENTION_EMAIL_MIN_LEAD_HOURS must be less than RETENTION_EMAIL_MAX_LEAD_HOURS.",
    );
  }

  if (
    result.data.DORMANT_COMEBACK_EMAIL_MIN_INACTIVE_DAYS
    >= result.data.DORMANT_COMEBACK_EMAIL_MAX_INACTIVE_DAYS
  ) {
    throw new ConfigError(
      "Invalid configuration: DORMANT_COMEBACK_EMAIL_MIN_INACTIVE_DAYS must be less than DORMANT_COMEBACK_EMAIL_MAX_INACTIVE_DAYS.",
    );
  }

  if (
    result.data.NODE_ENV !== "local"
    && result.data.CAMPAIGN_QUIZ_ASSET_BASE_URL
  ) {
    if (!result.data.SUPABASE_URL) {
      throw new ConfigError(
        "Invalid configuration: SUPABASE_URL is required when CAMPAIGN_QUIZ_ASSET_BASE_URL is set outside local.",
        { nodeEnv: result.data.NODE_ENV },
      );
    }
    const assetOrigin = new URL(result.data.CAMPAIGN_QUIZ_ASSET_BASE_URL).origin;
    const storageOrigin = new URL(result.data.SUPABASE_URL).origin;
    if (assetOrigin !== storageOrigin) {
      throw new ConfigError(
        "Invalid configuration: campaign quiz assets must use this environment's Supabase project.",
        { nodeEnv: result.data.NODE_ENV, assetOrigin, storageOrigin },
      );
    }
  }
  // Auto-disable docs in production unless explicitly enabled
  // Parse DOCS_ENABLED: true/1 = enabled, false/0 = disabled, undefined = auto (enabled except prod)
  const docsEnabled =
    result.data.DOCS_ENABLED === undefined
      ? result.data.NODE_ENV !== "prod"
      : result.data.DOCS_ENABLED === "true" || result.data.DOCS_ENABLED === "1";

  if (docsEnabled && result.data.NODE_ENV !== "local") {
    const hasDocsUsername = !!result.data.DOCS_USERNAME?.trim();
    const hasDocsPassword = !!result.data.DOCS_PASSWORD?.trim();
    if (!hasDocsUsername || !hasDocsPassword) {
      throw new ConfigError(
        "Invalid configuration: DOCS_USERNAME and DOCS_PASSWORD are required when DOCS_ENABLED is true outside local environment.",
        {
          docsEnabled,
          nodeEnv: result.data.NODE_ENV,
          hasDocsUsername,
          hasDocsPassword,
        },
      );
    }
  }

  // The SMS hook/status endpoints fail open (skip auth) when the secret is
  // unset, which is acceptable only locally. Require it outside local so the
  // server refuses to boot with unauthenticated SMS endpoints in staging/prod.
  if (result.data.NODE_ENV !== "local" && !result.data.SUPABASE_SMS_HOOK_SECRET?.trim()) {
    throw new ConfigError(
      "Invalid configuration: SUPABASE_SMS_HOOK_SECRET is required outside local environment.",
      { nodeEnv: result.data.NODE_ENV },
    );
  }

  if (result.data.SUPABASE_AUTH_IP_FORWARDING_ENABLED) {
    const secretKey = result.data.SUPABASE_SECRET_KEY?.trim();
    if (!secretKey?.startsWith("sb_secret_")) {
      throw new ConfigError(
        "Invalid configuration: SUPABASE_AUTH_IP_FORWARDING_ENABLED requires a modern SUPABASE_SECRET_KEY beginning with sb_secret_.",
        {
          nodeEnv: result.data.NODE_ENV,
          hasSecretKey: Boolean(secretKey),
        },
      );
    }
  }

  const hasAnyLokiConfig = Boolean(
    result.data.GRAFANA_LOKI_URL ||
    result.data.GRAFANA_LOKI_USER ||
    result.data.GRAFANA_LOKI_API_KEY,
  );

  if (hasAnyLokiConfig) {
    const requiredLokiVars = [
      "GRAFANA_LOKI_URL",
      "GRAFANA_LOKI_USER",
      "GRAFANA_LOKI_API_KEY",
    ] as const;

    const missing = requiredLokiVars.filter((name) => {
      const value = result.data[name];
      return typeof value !== "string" || value.trim() === "";
    });

    if (missing.length > 0) {
      throw new ConfigError(
        `Invalid configuration: missing required Grafana Loki vars: ${missing.join(", ")}`,
        { missing },
      );
    }
  }

  return {
    ...result.data,
    FOOTBALL_GRID_CONTRADICTIONS: result.data.FOOTBALL_GRID_CONTRADICTIONS ??
      (result.data.NODE_ENV === "local" ? "off" as const : "verified" as const),
    DOCS_ENABLED: docsEnabled,
  };
}

export const config = parseConfig(process.env);

/** Some ranked game admits matches: the switch on, or a game left in the old list. */
export const rankedLayerConfigured = (): boolean => config.SEASON3_RANKED_ENABLED || config.SEASON3_RANKED_GAMES.length > 0;
