import { z } from 'zod';
import { newGameKeys, type NewGameKey } from '../games/new-games.js';
import { MIX_LEVELS } from '../markets/market-mix.logic.js';

export const updateHarnessSettingsBodySchema = z
  .object({
    paused: z.boolean().optional(),
    pausedReason: z.string().trim().max(500).nullable().optional(),
    maxConcurrentRuns: z.number().int().min(0).max(50).optional(),
    dailyRunLimit: z.number().int().min(0).max(100_000).optional(),
  })
  .refine((b) => Object.keys(b).length > 0, { message: 'provide at least one field' });
export type UpdateHarnessSettingsBody = z.infer<typeof updateHarnessSettingsBodySchema>;

/** The policies the CMS may change, with the values each accepts. */
export const EDITABLE_POLICIES = {
  'labels.stat_sniper': z.boolean(),
  'labels.missing_xi': z.boolean(),
  'labels.career_path': z.boolean(),
  // The level of a country's own questions from its own players' answers.
  'labels.countries': z.boolean(),
  // HQ orders a country's careers and line-ups by itself when they last less than the floor (harness.refill.ts).
  'local-content.refill.on': z.boolean(),
  // The games a job brings drafts for; no order is written for another. A game is added here together with its job.
  'local-content.refill.games': z.array(z.enum(['careerPath'])),
  // HQ orders a country's Tic Tac Toe boards by itself when they last less than the floor (harness.country-boards.ts).
  'local-content.boards.on': z.boolean(),
  // Kick Off copies held against the question bank (harness.kick-off-copies.ts): the switch, how many may go off in 24 hours, and how many that only read differently the daily check reads first.
  'copies.mode': z.enum(['off', 'dry', 'on']),
  'copies.most': z.number().int().min(0).max(500),
  // From when the 24 hours count, set by a person who allows as many again; a time to come counts as the moment it was set; empty: always the last 24 hours.
  'copies.count_from': z.union([z.literal(''), z.string().datetime({ offset: true })]),
  'copies.checks_per_day': z.number().int().min(0).max(200),
  'classic.release_status': z.enum(['draft', 'published']),
  'classic.brief_size': z.number().int().min(1).max(50),
  'classic.max_open_briefs_per_category': z.number().int().min(1).max(20),
  'classic.max_new_briefs_per_tick': z.number().int().min(0).max(100),
  'classic.min_quality_score': z.number().min(0).max(10),
  // Whether an agent of the other maker reads a translation the Locale Checker wrote again itself, before it goes live.
  'classic.second_reader.on': z.boolean(),
  // Whether the Fact Checker looks again at the pages it cited, without the web, before it searches a second time.
  'classic.rereads_cited.on': z.boolean(),
  // Whether the question agents write what Kick Off is short of, how many it wants per category and per day, and the
  // bank categories that should get in (harness.classic_health reads these).
  'classic.kick_off.on': z.boolean(),
  'classic.kick_off.target': z.number().int().min(1).max(300),
  'classic.kick_off.per_day': z.number().int().min(0).max(500),
  'classic.kick_off.next': z.array(z.string().trim().regex(/^[a-z0-9-]{1,80}$/)).max(50),
  // What the desk agents are told about the company.
  'company.profile': z.string().trim().min(20).max(4000),
  // The Day Builder: how many days ahead Who Am I? should be stored, and whether finished rounds become days.
  'days.pistas.ahead': z.number().int().min(0).max(90),
  'days.pistas.store': z.boolean(),
  'days.ultimo.ahead': z.number().int().min(0).max(90),
  'days.ultimo.store': z.boolean(),
  'days.minuto.ahead': z.number().int().min(0).max(90),
  'days.minuto.store': z.boolean(),
  // Games HQ draws by itself (harness.days.drawn.ts): how many days ahead, and whether it stores them.
  'days.name-chain.ahead': z.number().int().min(0).max(90),
  'days.name-chain.store': z.boolean(),
  'days.draft.ahead': z.number().int().min(0).max(90),
  'days.draft.store': z.boolean(),
  'days.football-race.ahead': z.number().int().min(0).max(90),
  'days.football-race.store': z.boolean(),
  'days.grid-daily.ahead': z.number().int().min(0).max(90),
  'days.grid-daily.store': z.boolean(),
  'days.grid-daily.judge': z.boolean(),
  // The Day Judge reads days stored before he began, and only looks (harness.days.look.ts).
  'days.shared-player.judge.stored': z.boolean(),
  'days.tenable.judge.stored': z.boolean(),
  'days.dato-falso.judge.stored': z.boolean(),
  'days.card-detective.judge.stored': z.boolean(),
  'days.conexiones.judge.stored': z.boolean(),
  'days.buscaminas.judge.stored': z.boolean(),
  'days.grid-daily.judge.acts': z.boolean(),
  'days.grid-daily.min-score': z.number().gt(0).lt(1),
  'days.card-detective.ahead': z.number().int().min(0).max(90),
  'days.card-detective.store': z.boolean(),
  'days.card-detective.judge': z.boolean(),
  'days.shared-player.ahead': z.number().int().min(0).max(90),
  'days.shared-player.store': z.boolean(),
  'days.shared-player.official': z.boolean(),
  'days.shared-player.judge': z.boolean(),
  'days.dato-falso.ahead': z.number().int().min(0).max(90),
  'days.dato-falso.store': z.boolean(),
  'days.dato-falso.judge': z.boolean(),
  'days.conexiones.ahead': z.number().int().min(0).max(90),
  'days.conexiones.store': z.boolean(),
  'days.conexiones.judge': z.boolean(),
  'days.buscaminas.ahead': z.number().int().min(0).max(90),
  'days.buscaminas.store': z.boolean(),
  'days.buscaminas.judge': z.boolean(),
  'days.tenable.ahead': z.number().int().min(0).max(90),
  'days.tenable.store': z.boolean(),
  'days.tenable.judge': z.boolean(),
  ...(Object.fromEntries(newGameKeys.flatMap((k) => [[`days.${k}.ahead`, z.number().int().min(0).max(90)], [`days.${k}.store`, z.boolean()], [`days.${k}.judge`, z.boolean()]])) as Record<`days.${NewGameKey}.${'store' | 'judge'}`, z.ZodBoolean> & Record<`days.${NewGameKey}.ahead`, z.ZodNumber>),
  // Football Race, Codenames and Football Draft (harness.days.readers.ts): whether each new day is checked, whether the days
  // stored before that are too, whether a bad day may be changed at all, how many new boards a bad one gets, and the most calls to
  // the two readers in a day.
  'days.football-race.judge': z.boolean(),
  'days.codenames.judge': z.boolean(),
  'days.draft.judge': z.boolean(),
  'days.readers.stored': z.boolean(),
  'days.readers.replace': z.boolean(),
  'days.readers.tries': z.number().int().min(0).max(5),
  'days.readers.per_day': z.number().int().min(0).max(40),
  'days.stored.per_day': z.number().int().min(0).max(40),
  // The Answer Tester: whether it tries answers every day, whether what both agents find right goes in by itself, and the most a day.
  'answer_tester.on': z.boolean(),
  'answer_tester.add': z.boolean(),
  'answer_tester.add_per_day': z.number().int().min(0).max(500),
  // The Quality Reader (harness.quality.ts): whether it reads, and how many times a day.
  'quality.on': z.boolean(),
  'quality.per_day': z.number().int().min(0).max(40),
  // The Doubt Checker (harness.doubts.ts): whether two AIs settle what the reader found untrue, and how many a day.
  'doubts.on': z.boolean(),
  'doubts.per_day': z.number().int().min(0).max(100),
  // Closest Wins takes Kick Off's good number questions by itself (harness.closest-wins.ts).
  'closest_wins.kick_off': z.boolean(),
  // Friend duels take the good rounds of days played long ago (harness.duel-days.ts).
  'duels.past_days': z.boolean(),
  // Darts 501 with friends takes the good boards of days played long ago (harness.room-days.ts).
  'rooms.past_days': z.boolean(),
  // Football Treble takes a new list of footballers by itself once the Quality Reader has read it (harness.treble-men.ts).
  'treble.men': z.boolean(),
  // The Daily questions maker (harness.daily-types.ts): whether it works, how many drafts it looks at a day, and whether
  // what it publishes also goes into the partner games.
  'types.on': z.boolean(),
  'types.per_day': z.number().int().min(0).max(200),
  'types.partner': z.boolean(),
  'types.missing_xi': z.boolean(),
  'types.pass_chain': z.boolean(),
  // The Goal maker (harness.goal-boards.ts): whether it draws goals from their clips, and how many a day.
  'goals.on': z.boolean(),
  'goals.per_day': z.number().int().min(0).max(20),
  // Whether its gate puts goals in the game without a person, and how many a day at most.
  'goals.auto': z.boolean(),
  'goals.auto_per_day': z.number().int().min(0).max(5),
  // The most AI calls for one goal in its whole life, and for all goals in one day.
  'goals.calls_per_goal': z.number().int().min(1).max(60),
  'goals.calls_per_day': z.number().int().min(0).max(300),
  // At how many goals that wait for a person the maker draws no more.
  'goals.most_waiting': z.number().int().min(0).max(100),
  // Words the letter check stops although they are right (questions/broken-words.ts): passed in every language.
  'words.allowed': z.array(z.string().trim().min(1).max(60)).max(500),
  // Stored days that today's facts call wrong (harness.days.hurt.ts): with more than this many at once HQ waits for a person;
  // and whether it puts Darts 501 boards right by what the football database's machine proves.
  'hurt.same_fact': z.boolean(),
  'hurt.most': z.number().int().min(1).max(500),
  'hurt.darts501': z.boolean(),
  // How often in seven days Who Am I? footballers are ordered only because a stored day has to change one.
  'hurt.pistas_orders': z.number().int().min(0).max(20),
  // The Transfer Scout (harness.transfer-scout.ts): whether it works, and how often a day it reads while clubs may sign.
  'transfers.on': z.boolean(),
  'transfers.per_day': z.number().int().min(0).max(8),
} as const;

export const policyKeyParamSchema = z.object({
  key: z.enum(Object.keys(EDITABLE_POLICIES) as [keyof typeof EDITABLE_POLICIES, ...Array<keyof typeof EDITABLE_POLICIES>]),
});
export type PolicyKeyParam = z.infer<typeof policyKeyParamSchema>;

export const setPolicyBodySchema = z.object({ value: z.unknown() });
export type SetPolicyBody = z.infer<typeof setPolicyBodySchema>;

// ── steering (any active HQ team member) ────────────────────────────────────

export const STEERING_PRIORITIES = ['boost', 'normal', 'hold'] as const;

/**
 * The markets content can be made for; 'all' = for all markets. These are the game's own markets (public.markets):
 * a category with a home market is offered more often to players there, and one that is market-only is offered to nobody else.
 */
export const MARKETS = ['ge', 'tr', 'ar', 'uk', 'es', 'br'] as const;
export type Market = (typeof MARKETS)[number];
export const MARKET_NAMES: Record<Market, string> = { ge: 'Georgia', tr: 'Turkey', ar: 'Argentina', uk: 'the UK', es: 'Spain', br: 'Brazil' };
const marketOrAll = z.enum(['all', ...MARKETS]);
export type MarketOrAll = z.infer<typeof marketOrAll>;

export const categoryParamSchema = z.object({ categoryId: z.string().uuid() });
export type CategoryParam = z.infer<typeof categoryParamSchema>;

export const setSteeringBodySchema = z
  .object({
    priority: z.enum(STEERING_PRIORITIES).optional(),
    direction: z.string().trim().max(1000).optional(),
    market: marketOrAll.optional(),
    /** Only players in the category's market are offered it. Sent with or without `market`. */
    marketOnly: z.boolean().optional(),
  })
  .refine((b) => b.priority !== undefined || b.direction !== undefined || b.market !== undefined || b.marketOnly !== undefined, {
    message: 'provide priority, direction or market',
  })
  .refine((b) => !(b.market === 'all' && b.marketOnly), { message: 'a category for all markets cannot be market-only', path: ['marketOnly'] });
export type SetSteeringBody = z.infer<typeof setSteeringBodySchema>;

export const setDirectionBodySchema = z.object({ direction: z.string().trim().max(1000) });
export type SetDirectionBody = z.infer<typeof setDirectionBodySchema>;

export const createRequestBodySchema = z.object({
  categoryId: z.string().uuid(),
  difficulty: z.enum(['easy', 'medium', 'hard']),
  // One batch from the Question Maker: larger orders are placed as several.
  count: z.number().int().min(1).max(20),
  topic: z.string().trim().min(3).max(300),
  deadline: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
});
export type CreateRequestBody = z.infer<typeof createRequestBodySchema>;

const marketCode = z.string().regex(/^[a-z]{2,8}$/);
/** HQ → Content → Countries. */
export const countryParamSchema = z.object({ market: marketCode });
export const countryGameParamSchema = z.object({ market: marketCode, game: z.string().regex(/^[a-z0-9_-]{1,40}$/) });
export const countryOrderParamSchema = z.object({ market: marketCode, id: z.string().uuid() });
export const countryDaysQuerySchema = z.object({ days: z.enum(['7', '28']).default('28').transform(Number) });
export const setCountryLevelsBodySchema = z.object({ keys: z.array(z.string().uuid()).min(1).max(200), level: z.enum(MIX_LEVELS) });
export const createCountryOrderBodySchema = z.object({
  about: z.string().trim().min(3).max(300),
  game: z.enum(['kick-off', 'quiz']),
  categoryId: z.string().uuid().optional(),
  difficulty: z.enum(['easy', 'medium', 'hard', 'mixed']).default('mixed'),
  count: z.number().int().min(1).max(40),
});
/** HQ → Content → Games → Ask for content (harness.wishes.ts). */
export const createWishBodySchema = z.object({
  game: z.string().regex(/^[a-z0-9_-]{1,40}$/),
  market: marketCode.nullable(),
  amount: z.number().int().min(1).max(40),
  about: z.string().trim().max(300).optional(),
  categoryId: z.string().uuid().optional(),
  difficulty: z.enum(['easy', 'medium', 'hard', 'mixed']).default('mixed'),
}).strict();
export const wishCategoriesQuerySchema = z.object({ order: z.enum(['kick-off', 'quiz']) });
export type CreateWishBody = z.infer<typeof createWishBodySchema>;
export type CountryParam = z.infer<typeof countryParamSchema>;
export type CountryGameParam = z.infer<typeof countryGameParamSchema>;
export type CountryOrderParam = z.infer<typeof countryOrderParamSchema>;
export type CountryDaysQuery = z.infer<typeof countryDaysQuerySchema>;
export type SetCountryLevelsBody = z.infer<typeof setCountryLevelsBodySchema>;
export type CreateCountryOrderBody = z.infer<typeof createCountryOrderBodySchema>;

export const briefParamSchema = z.object({ briefId: z.string().uuid() });
export type BriefParam = z.infer<typeof briefParamSchema>;

export const itemParamSchema = z.object({ itemId: z.string().uuid() });
export type ItemParam = z.infer<typeof itemParamSchema>;

export const itemActionBodySchema = z
  .object({
    action: z.enum(['flag', 'approve', 'reject', 'send_back', 'again', 'use']),
    version: z.number().int().min(0),
    note: z.string().trim().max(500).default(''),
  })
  // Flagging and sending back teach the Question Maker: say what was wrong.
  .refine((b) => !['flag', 'send_back'].includes(b.action) || b.note.length >= 3, { message: 'say what is wrong', path: ['note'] });
export type ItemActionBody = z.infer<typeof itemActionBodySchema>;

// ── phase 2: events, new categories, Ask HQ ──────────────────────────────────

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
/** A real YYYY-MM-DD day: 2026-02-30 is not one, though Date.parse would roll it into March. */
export const isCalendarDate = (d: string) => {
  const t = Date.parse(`${d}T00:00:00Z`);
  return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === d;
};
const difficultyOrMixed = z.enum(['easy', 'medium', 'hard', 'mixed']);

export const createEventBodySchema = z.object({
  title: z.string().trim().min(3).max(200),
  happensOn: day,
  notes: z.string().trim().max(1000).default(''),
  categoryIds: z.array(z.string().uuid()).min(1).max(6),
  perCategory: z.number().int().min(1).max(20),
  difficulty: difficultyOrMixed.default('mixed'),
  market: marketOrAll.default('all'),
});
export type CreateEventBody = z.infer<typeof createEventBodySchema>;

export const createProposalBodySchema = z.object({
  name: z.string().trim().min(2).max(80),
  why: z.string().trim().max(1000).default(''),
  target: z.number().int().min(10).max(100).default(30),
  market: marketOrAll.default('all'),
});
export type CreateProposalBody = z.infer<typeof createProposalBodySchema>;

export const idParamSchema = z.object({ id: z.string().uuid() });
export type IdParam = z.infer<typeof idParamSchema>;

/** A subscription seat (harness.accounts.id, e.g. claude-premium-1). */
export const seatParamSchema = z.object({ id: z.string().regex(/^[a-z0-9][a-z0-9-]{1,40}$/) });
export type SeatParam = z.infer<typeof seatParamSchema>;
/** The login of a seat; null clears it. */
export const setSeatEmailBodySchema = z.object({ email: z.string().trim().toLowerCase().email().max(254).nullable() });
export type SetSeatEmailBody = z.infer<typeof setSeatEmailBodySchema>;

export const swapShowQuestionBodySchema = z.object({ index: z.number().int().min(0).max(359), seen: z.string().datetime() });
export type SwapShowQuestionBody = z.infer<typeof swapShowQuestionBodySchema>;

export const approveShowPackBodySchema = z.object({ seen: z.string().datetime() });
/** The Monday the page showed (YYYY-MM-DD): a stale page can't send another week's reminder. */
export const sendShowEmailBodySchema = z.object({ eventDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) });
export type SendShowEmailBody = z.infer<typeof sendShowEmailBodySchema>;
export type ApproveShowPackBody = z.infer<typeof approveShowPackBodySchema>;

/** Trimmed text between `min` and `max` characters, counted as the database counts them (an emoji is one, not two). */
const chars = (min: number, max: number) =>
  z.string().trim().refine((v) => { const n = [...v].length; return n >= min && n <= max; }, `must be ${min} to ${max} characters`);
export const createGameChangeBodySchema = z.object({
  gameKey: z.string().regex(/^[a-z0-9][a-z0-9-]{1,40}$/),
  title: chars(3, 140),
  request: chars(10, 6000),
});
export type CreateGameChangeBody = z.infer<typeof createGameChangeBodySchema>;
// ── reports (desk agents) ──

export const createReportBodySchema = z.object({ agent: z.string().regex(/^[a-z][a-z0-9-]{1,40}$/) });
export type CreateReportBody = z.infer<typeof createReportBodySchema>;

export const replanGameChangeBodySchema = z.object({ request: chars(10, 6000) });
export type ReplanGameChangeBody = z.infer<typeof replanGameChangeBodySchema>;

/** The commit of each built part as the page showed it, so an approval is for the code the person looked at. */
const commitSha = z.string().regex(/^[a-f0-9]{40}$/);
export const mergeGameChangeBodySchema = z.object({ seen: z.object({ web: commitSha.optional(), backend: commitSha.optional() }).strict() });
export type MergeGameChangeBody = z.infer<typeof mergeGameChangeBodySchema>;

export const createAskBodySchema = z.object({ message: z.string().trim().min(2).max(2000) });
export type CreateAskBody = z.infer<typeof createAskBodySchema>;

export const applyAskBodySchema = z.object({ indexes: z.array(z.number().int().min(0).max(19)).min(1).max(20) });
export type ApplyAskBody = z.infer<typeof applyAskBodySchema>;

/** What the HQ Assistant may propose: exactly the Content tab's own controls. */
export const askActionSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('priority'), categoryId: z.string().uuid(), priority: z.enum(STEERING_PRIORITIES) }),
  z.object({ type: z.literal('direction'), categoryId: z.string().uuid().nullable(), text: z.string().trim().max(1000) }),
  z.object({
    type: z.literal('order'),
    categoryId: z.string().uuid(),
    difficulty: z.enum(['easy', 'medium', 'hard']),
    count: z.number().int().min(1).max(20),
    topic: z.string().trim().min(3).max(300),
    deadline: day.nullable().optional(),
  }),
  z.object({
    type: z.literal('event'),
    title: z.string().trim().min(3).max(200),
    happensOn: day,
    notes: z.string().trim().max(1000).default(''),
    categoryIds: z.array(z.string().uuid()).min(1).max(6),
    perCategory: z.number().int().min(1).max(20),
    difficulty: difficultyOrMixed.default('mixed'),
  }),
]);
export type AskAction = z.infer<typeof askActionSchema>;

// ── ideas ────────────────────────────────────────────────────────────────────

export const IDEA_KINDS = ['category', 'event', 'questions', 'other'] as const;

export const createIdeaBodySchema = z.object({ text: chars(10, 2000), market: marketOrAll.default('all'), kind: z.enum(IDEA_KINDS).default('other') });
export type CreateIdeaBody = z.infer<typeof createIdeaBodySchema>;

/** Accepting with changes: one entry per step of the idea, in the idea's order. null leaves that step out. Without `actions` the idea is accepted as it is. */
export const acceptIdeaBodySchema = z.object({ actions: z.array(z.unknown()).max(20).optional() });
export type AcceptIdeaBody = z.infer<typeof acceptIdeaBodySchema>;

export const refuseIdeaBodySchema = z.object({ reason: z.string().trim().max(500).default('') });
export type RefuseIdeaBody = z.infer<typeof refuseIdeaBodySchema>;

export const scoutIdeasBodySchema = z.object({ market: marketOrAll.default('all') });
export type ScoutIdeasBody = z.infer<typeof scoutIdeasBodySchema>;

/** What accepting an idea may do: the Content tab's own controls, and starting a new category. */
export const ideaActionSchema = z.discriminatedUnion('type', [
  ...askActionSchema.options,
  z.object({ type: z.literal('category'), name: z.string().trim().min(2).max(80), why: z.string().trim().max(1000).default(''), target: z.number().int().min(10).max(100).default(30) }),
  // Work on the game itself: puts a task, with a brief for Claude Code, on the Engineering list. People build it.
  z.object({ type: z.literal('engineering'), title: z.string().trim().min(3).max(140), what: z.string().trim().min(10).max(1000), prompt: z.string().trim().min(40).max(6000) }),
]);
export type IdeaAction = z.infer<typeof ideaActionSchema>;

// ── engineering tasks ──

export const setEngTaskBodySchema = z.object({ status: z.enum(['open', 'doing', 'done', 'dropped']) });
export type SetEngTaskBody = z.infer<typeof setEngTaskBodySchema>;

// ── day builder ──

export const dayGameParamSchema = z.object({ game: z.string().regex(/^[a-z][a-z0-9-]{1,30}$/) });
export const dayRoundParamSchema = dayGameParamSchema.extend({ id: z.string().uuid() });
/** The round as the person saw it (status: blocked[].version / released[].version): a request for an older one is refused. */
export const dayRoundActionBodySchema = z.object({ version: z.string().regex(/^[a-f0-9]{32}$/) });

/** The content map: how many days to show, and one day of one game. */
export const contentMapQuerySchema = z.object({ days: z.coerce.number().int().min(7).max(60).optional() });
export const contentDayParamSchema = dayGameParamSchema.extend({ day: z.string().refine(isCalendarDate, 'A real date as YYYY-MM-DD') });

/** A stored day as the person saw it: one that was changed since is left alone. */
export const hurtDayBodySchema = z.object({ version: z.string().regex(/^\d{1,12}$/) });
export const undoHurtDayBodySchema = hurtDayBodySchema.extend({ plan: z.string().min(1).max(100) });

/** What one game has on one of its shelves: a group (a category's id, a kind, a day), some words, a page. */
export const gameItemsParamSchema = dayGameParamSchema.extend({ shelf: z.string().regex(/^[a-z]{2,20}$/) });
export const gameItemsQuerySchema = z.object({
  group: z.string().regex(/^[\w-]{1,64}$/).optional(),
  q: z.string().trim().min(3).max(80).optional(),
  page: z.coerce.number().int().min(0).max(2000).default(0),
});
export type GameItemsQuery = z.infer<typeof gameItemsQuerySchema>;
