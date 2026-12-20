import { randomInt } from 'node:crypto';
import { logger } from '../../../../core/logger.js';
import type { RoomDealContext, RoomEngine, RoomPoolPick } from '../../room.engine.js';
import { getCategoryStats } from '../../room.category-stats.js';
import {
  afterOutage, applyCommand, badgeFacts, categoryTally, chargeOf, consumeOf, seatsChanged, unspentItems, standings, startMatch, tick, viewOf, zoneMatchCommandSchema, zoneMatchPackSchema, zoneMcqPoolItemSchema, zoneStatPoolItemSchema,
  ZONE_DRAFT_MIN, ZONE_DRAFT_POOL, type ZoneMatchCommand, type ZoneMatchContent, type ZoneMatchState, type ZoneMcq,
} from './zone-match.engine.js';
import { botCategoryStats } from './zone-match.bot.js';
import { seatCards } from './zone-match.seat-cards.js';
import { dealLoadouts } from './zone-match.loadouts.js';
import type { RoomPoolItem } from '../../room.repo.js';

/** Categories dealt into a match at random (each side gets five; the rest stand in when a category runs dry). */
const CATEGORIES = 12;
/** Usable questions a dealt category must bring: a round uses up to ~4 (duels, a Substitution), the shootout any. */
const PER_CATEGORY = 10;
/**
 * Number questions dealt with each category. A category is one round and a round has at most three duels, so its own
 * never run out (a category without this many is not dealt: the number question is always about the round's category).
 */
export const ZONE_STATS_PER_CATEGORY = 4;
/** Number questions asked of the pool, per category and difficulty: enough for ZONE_STATS_PER_CATEGORY whatever the mix. */
export const ZONE_STATS_WANTED = { easy: 4, medium: 4, hard: 4 };
/** MCQs asked of the private pool per difficulty: generous room to fill CATEGORIES × PER_CATEGORY after grouping. */
export const ZONE_MCQS_WANTED = { easy: 150, medium: 150, hard: 150 };

/** The engine version with paid helplines (the server charges them); 1 is the free beta before them. */
export const ZONE_MATCH_PAID_VERSION = 2;
/**
 * The turn-by-turn category draft (one ban each, then picks in snake order) and its Season 3 items twin. Nothing is
 * dealt at these versions any more: they only finish the matches that began under them (a draft still open is dealt
 * at random). (3 was a pre-search category pick that never left development.)
 */
export const ZONE_MATCH_PICK_DRAFT_VERSION = 4;
export const ZONE_MATCH_PICK_ITEMS_VERSION = 5;
/**
 * The ban-only draft (packs carry `draft`): each player bans two of the pool's fourteen categories, and what is left
 * is shuffled and dealt, five each; paid helplines as in 2. A tab from before it has no screen for it (it declares at
 * most `zone_match@5`), so it gets a match dealt at random (2).
 */
export const ZONE_MATCH_DRAFT_VERSION = 6;
/**
 * Season 3 items (packs carry `loadouts`): each seat plays the helplines it picked and owns, used up from its inventory
 * (no coins), with its celebration and tifo shown to both; otherwise as 6 (the draft when the pool allows). Dealt only
 * with SEASON3_ITEMS_ENABLED and when every human seat's screen declares `zone_match@7`.
 */
export const ZONE_MATCH_ITEMS_VERSION = 7;
/**
 * The targeted draw for every draft category: per category and difficulty. A draftable category has 30+ questions,
 * so whatever its difficulty mix it brings at least 20 here, unseen ones first.
 */
export const ZONE_PICKED_WANTED = { easy: 20, medium: 20, hard: 20 };
/** Candidates drawn beyond the pool: stand-ins for a category that turns out short (retired since the catalog was read). */
const DRAFT_SPARES = 4;

type Bucket = { category: ZoneMatchContent['categories'][number]; mcqs: ZoneMcq[] };

/** Never-seen questions first (random among them), then the longest-ago seen. */
function unseenFirst<T extends { id: string }>(questions: readonly T[], seenAt: ReadonlyMap<string, number>): T[] {
  return shuffled(questions).sort((a, b) => (seenAt.get(a.id) ?? 0) - (seenAt.get(b.id) ?? 0));
}

const shuffled = <T>(xs: readonly T[]): T[] => {
  const out = [...xs];
  for (let i = out.length - 1; i > 0; i--) {
    const j = randomInt(0, i + 1);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
};

/** Groups pool rows by their embedded category; each row checked on its own (a bad one is left out, not the deal). */
function collector() {
  const byCategory = new Map<string, Bucket>();
  const seenAt = new Map<string, number>();
  const add = (item: RoomPoolItem) => {
    const raw = item.payload as Record<string, unknown> | null;
    const parsed = zoneMcqPoolItemSchema.safeParse({ ...(raw ?? {}), id: item.item_id });
    if (!parsed.success) return;
    const { category, ...q } = parsed.data;
    const bucket = byCategory.get(category.id) ?? { category, mcqs: [] };
    if (bucket.mcqs.some((m) => m.id === q.id)) return;
    bucket.mcqs.push({ id: q.id, categoryId: category.id, prompt: q.prompt, options: q.options, correctIndex: q.correctIndex });
    seenAt.set(q.id, item.seen_at ? new Date(item.seen_at).getTime() : 0);
    byCategory.set(category.id, bucket);
  };
  return { byCategory, seenAt, add };
}

/** The draftable categories (30+ valid questions), from the per-replica catalog; empty when it can't be read. */
async function draftableIds(): Promise<string[]> {
  try {
    // Imported here: the catalog module reads this one's constants.
    const { zoneCategoryCatalog } = await import('./zone-match.categories.js');
    const catalog = await zoneCategoryCatalog.get();
    return catalog.choosable ? catalog.categories.map((c) => c.id) : [];
  } catch (error) {
    logger.warn({ err: error }, 'Zone match draft catalog unavailable: dealing at random');
    return [];
  }
}

/**
 * Each seat's record in the pool's categories: signed-in humans from their stats, a bot believable numbers of its own
 * (it must look like any player), guests none. A failed read shows no records; it never fails the match.
 */
async function seatStats(players: RoomDealContext['players'], pool: readonly string[]): Promise<[Record<string, [number, number]>, Record<string, [number, number]>]> {
  const seats = [0, 1].map((seat) => players?.[seat] ?? null);
  const members = seats.flatMap((p) => (p && !p.isBot && !p.isGuest ? [p.userId] : []));
  let known = new Map<string, Record<string, { answered: number; correct: number }>>();
  if (members.length > 0) {
    try {
      known = await getCategoryStats(members, pool, 'zone_match');
    } catch (error) {
      logger.warn({ err: error }, 'Zone match draft stats unavailable');
    }
  }
  const of = (p: (typeof seats)[number]): Record<string, [number, number]> => {
    if (!p || p.isGuest) return {};
    if (p.isBot) return botCategoryStats(pool);
    const rec = known.get(p.userId) ?? {};
    return Object.fromEntries(pool.flatMap((id) => {
      const r = rec[id];
      return r && r.answered > 0 ? [[id, [r.answered, Math.min(r.correct, r.answered)] as [number, number]]] : [];
    }));
  };
  return [of(seats[0]), of(seats[1])];
}

/** Each category's number questions, ZONE_STATS_PER_CATEGORY of them, unseen first; a category short of that is left out. */
async function dealStats(pick: RoomPoolPick, categories: string[]): Promise<Map<string, ZoneMatchContent['numerics']>> {
  const byCategory = new Map<string, ZoneMatchContent['numerics']>();
  const seenAt = new Map<string, number>();
  for (const item of await pick(ZONE_STATS_WANTED, 'stat', { categories })) {
    const raw = item.payload as Record<string, unknown> | null;
    const parsed = zoneStatPoolItemSchema.safeParse({ ...(raw ?? {}), id: item.item_id });
    if (!parsed.success) continue;
    const { category, kind: _kind, source: _source, ...q } = parsed.data;
    seenAt.set(q.id, item.seen_at ? new Date(item.seen_at).getTime() : 0);
    byCategory.set(category.id, [...(byCategory.get(category.id) ?? []), { ...q, categoryId: category.id, step: q.step ?? 10 ** -q.precision }]);
  }
  return new Map([...byCategory].flatMap(([id, stats]) =>
    stats.length >= ZONE_STATS_PER_CATEGORY ? [[id, unseenFirst(stats, seenAt).slice(0, ZONE_STATS_PER_CATEGORY)] as const] : []));
}

type Dealt = Pick<ZoneMatchContent, 'categories' | 'mcqs' | 'numerics' | 'draft'>;

/** The draft's pool: ZONE_DRAFT_POOL draftable categories, each on its own quota; null when fewer than the draft needs. */
async function dealDraft(pick: RoomPoolPick, ctx: RoomDealContext | undefined): Promise<Dealt | null> {
  const candidates = shuffled(await draftableIds()).slice(0, ZONE_DRAFT_POOL + DRAFT_SPARES);
  if (candidates.length < ZONE_DRAFT_MIN) return null;
  const { byCategory, seenAt, add } = collector();
  for (const item of await pick(ZONE_PICKED_WANTED, 'mcq', { categories: candidates })) add(item);
  const stats = await dealStats(pick, candidates);
  // A candidate retired (or emptied for this audience) since the catalog was read is passed over.
  const pool = candidates.filter((id) => (byCategory.get(id)?.mcqs.length ?? 0) >= PER_CATEGORY && stats.has(id)).slice(0, ZONE_DRAFT_POOL);
  if (pool.length < ZONE_DRAFT_MIN) return null;
  const bucket = (id: string) => byCategory.get(id)!;
  return {
    categories: pool.map((id) => bucket(id).category),
    // Unseen questions first: players who keep drafting the same categories meet what they haven't seen before repeats.
    mcqs: pool.flatMap((id) => unseenFirst(bucket(id).mcqs, seenAt).slice(0, PER_CATEGORY)),
    numerics: pool.flatMap((id) => stats.get(id)!),
    draft: { pool, stats: await seatStats(ctx?.players, pool) },
  };
}

/**
 * Every category a random deal can fill, draft or no draft: from the catalog, or when it cannot be read from one small
 * query of the ids alone; empty only when neither can be read.
 */
async function dealableIds(): Promise<string[]> {
  const { zoneCategoryCatalog, zoneDealableIdsDirect } = await import('./zone-match.categories.js');
  try {
    const catalog = await zoneCategoryCatalog.get();
    return catalog.dealable ?? catalog.categories.map((c) => c.id);
  } catch (error) {
    logger.warn({ err: error }, 'Zone match catalog unavailable: reading the dealable categories alone');
  }
  try {
    return await zoneDealableIdsDirect();
  } catch (error) {
    logger.warn({ err: error }, 'Zone match categories unavailable: dealing from one sample');
    return [];
  }
}

/**
 * Today's random deal: CATEGORIES categories at random. They are chosen first (with spares) from every category that can
 * fill a match and each gets its own quota, so a big pool can always fill one; a global sample spread over 70+
 * categories cannot. Only without the catalogue (the database unreadable a moment ago) is that sample tried.
 */
async function dealRandom(pick: RoomPoolPick): Promise<Dealt | null> {
  const ids = await dealableIds();
  const candidates = shuffled(ids).slice(0, CATEGORIES + DRAFT_SPARES);
  const { byCategory, add } = collector();
  if (candidates.length >= CATEGORIES) for (const item of await pick(ZONE_PICKED_WANTED, 'mcq', { categories: candidates })) add(item);
  else for (const item of await pick(ZONE_MCQS_WANTED, 'mcq')) add(item);
  const full = [...byCategory.values()].filter((b) => b.mcqs.length >= PER_CATEGORY);
  if (full.length < CATEGORIES) return null;
  const stats = await dealStats(pick, full.map((b) => b.category.id));
  const dealt = shuffled(full.filter((b) => stats.has(b.category.id))).slice(0, CATEGORIES);
  if (dealt.length < CATEGORIES) return null;
  return {
    categories: dealt.map((b) => b.category),
    mcqs: dealt.flatMap((b) => shuffled(b.mcqs).slice(0, PER_CATEGORY)),
    numerics: dealt.flatMap((b) => stats.get(b.category.id)!),
  };
}

/** What every version shares: the pack, the deal, the clock, the commands. Each version below states its own pricing. */
const zoneMatchBase: RoomEngine<ZoneMatchContent, ZoneMatchState, ZoneMatchCommand, null> = {
  game: 'zone_match',
  version: ZONE_MATCH_DRAFT_VERSION,
  // Items (7) when the pack carries loadouts; else the draft (6); a pool too small to draft deals at random (2).
  versionForContent: (content) => (content.loadouts ? ZONE_MATCH_ITEMS_VERSION : content.draft ? ZONE_MATCH_DRAFT_VERSION : ZONE_MATCH_PAID_VERSION),
  commandSchema: zoneMatchCommandSchema,

  parseContent(raw) {
    const parsed = zoneMatchPackSchema.safeParse(raw);
    return parsed.success ? parsed.data : null;
  },

  parseOptions(raw) {
    return raw === null || raw === undefined ? null : undefined;
  },

  /**
   * The draft's pool (ZONE_DRAFT_POOL categories, ten questions each, unseen first) with each seat's record in them,
   * and each category's own number questions — all from the private pool (room_pool, game zone_match: tags mcq and stat). Ranked
   * content never touches the public questions tables — those can be enumerated through the questions API, answers
   * included. A pool with too few draftable categories, or a seat whose screen can't draw the draft (ctx.maxVersion),
   * deals twelve at random, as before the draft (version 2). Null when the pool can't fill a match. With Season 3
   * items (ctx.maxVersion 7, the server switch on) the pack also carries each seat's loadout (version 7).
   */
  async deal(pick, _options, _seats, ctx) {
    // The draft only where every human seat's screen can draw it (an older or Season-3-off tab gets today's deal).
    const drafts = (ctx?.maxVersion ?? 0) >= ZONE_MATCH_DRAFT_VERSION;
    const dealt = (drafts ? await dealDraft(pick, ctx) : null) ?? (await dealRandom(pick));
    if (!dealt) return null;
    const loadouts = await dealLoadouts(ctx, ZONE_MATCH_ITEMS_VERSION);
    const content = {
      seed: randomInt(0, 0x100000000),
      ...(loadouts ? { loadouts } : {}),
      ...dealt,
      fallback: shuffled(dealt.mcqs.map((q) => q.id)).slice(0, 24),
      rules: { counters: false, downsides: false, attackerWinsTies: false, energy: false, hiddenLoadouts: false, bicycle: 'comeback' as const },
    };
    const parsed = zoneMatchPackSchema.safeParse(content);
    if (!parsed.success) return null;
    return { itemIds: [...dealt.mcqs.map((q) => q.id), ...dealt.numerics.map((n) => n.id)], content: parsed.data };
  },

  start: (seats, content, nowMs) => startMatch(seats, content, nowMs),
  tick: (state, content, nowMs) => tick(state, content, nowMs),
  afterOutage: (state, _content, nowMs) => afterOutage(state, nowMs),
  seatsChanged: (state, changes) => seatsChanged(state, changes),
  apply: (state, content, seat, command, nowMs) => applyCommand(state, content, seat, command, nowMs),
  categoryStats: (state) => categoryTally(state),
  badgeFacts: (state) => badgeFacts(state),
  terminal: (state) => (state.phase === 'over' ? 'completed' : state.phase === 'cancelled' ? 'cancelled' : null),
  standings: (state) => standings(state),
  // Who lost by walking out or going silent (a forfeit when the match is rated); a seat that left after full time did not.
  forfeited: (state) => state.status.map((_, seat) => state.end?.loser === seat),
  // Questions put to the seat and answered by it, and whether any was right (a match stored before the count: unknown).
  participation: (state) => state.status.map((_, seat) => {
    const mine = categoryTally(state).filter((t) => t.seat === seat);
    const attempted = mine.reduce((n, t) => n + t.answered, 0);
    return { attempted, total: state.faced === undefined ? null : Math.max(state.faced, attempted), scored: mine.some((t) => t.correct > 0) || standings(state)[seat].points > 0 };
  }),
  view: (state, content, seat, locale) => ({ ...viewOf(state, content, seat, locale), helplinesPaid: true, chosenCategories: Boolean(content.draft) }),
  seatCards: (matchId, seats, waitMs) => seatCards(matchId, seats, waitMs),
};

/** Version 6 (the ban-only draft) — and the coins: every seat holds HELPLINES, each use charged (HELPLINE_COINS). */
export const zoneMatchRoomEngine: RoomEngine<ZoneMatchContent, ZoneMatchState, ZoneMatchCommand, null> = {
  ...zoneMatchBase,
  version: ZONE_MATCH_DRAFT_VERSION,
  charge: (before, after, seat, command) => chargeOf(before, after, seat, command),
  consume: undefined,
  unspent: undefined,
};

/** Matches started under version 2 (paid helplines, random categories) finish as they began; a small pool still deals them. */
export const zoneMatchPaidV2Engine: RoomEngine<ZoneMatchContent, ZoneMatchState, ZoneMatchCommand, null> = {
  ...zoneMatchBase,
  version: ZONE_MATCH_PAID_VERSION,
  charge: (before, after, seat, command) => chargeOf(before, after, seat, command),
  consume: undefined,
  unspent: undefined,
};

/**
 * Version 7 (Season 3 items): no coins — each seat's picked helplines are used up from its inventory (consume), and a
 * Shuffle Press left waiting at the end is given back (unspent). It is also the dealer for new matches: the pack decides
 * the version (versionForContent), so with the switch off it still deals 6 or 2, run by those versions' engines.
 * Existing items matches stay playable whatever the switch says.
 */
export const zoneMatchItemsEngine: RoomEngine<ZoneMatchContent, ZoneMatchState, ZoneMatchCommand, null> = {
  ...zoneMatchBase,
  version: ZONE_MATCH_ITEMS_VERSION,
  charge: undefined,
  consume: (before, after, seat, command) => consumeOf(before, after, seat, command),
  unspent: (state) => unspentItems(state),
  view: (state, content, seat, locale) => ({ ...viewOf(state, content, seat, locale), helplinesPaid: false, items: true, chosenCategories: Boolean(content.draft) }),
};

/**
 * A match dealt for the turn-by-turn draft whose ready gate closes on this build starts without a draft: its players'
 * tabs declare only `zone_match@4` / `@5` and cannot draw the bans and the deal, so their categories are dealt at
 * random (the screen every such tab has).
 */
const startWithoutDraft = (seats: number, content: ZoneMatchContent, nowMs: number): ZoneMatchState => {
  const { draft: _draft, ...dealt } = content;
  return startMatch(seats, dealt, nowMs);
};

/**
 * Matches of the turn-by-turn draft (4: coins, 5: items) finish as they began: the same charging or consuming as
 * their successors (6 and 7), on the same engine — which deals a draft still open at random — and one that has not
 * started yet starts with a random deal (startWithoutDraft).
 */
export const zoneMatchPickDraftV4Engine: RoomEngine<ZoneMatchContent, ZoneMatchState, ZoneMatchCommand, null> = {
  ...zoneMatchRoomEngine,
  version: ZONE_MATCH_PICK_DRAFT_VERSION,
  start: startWithoutDraft,
};
export const zoneMatchPickItemsV5Engine: RoomEngine<ZoneMatchContent, ZoneMatchState, ZoneMatchCommand, null> = {
  ...zoneMatchItemsEngine,
  version: ZONE_MATCH_PICK_ITEMS_VERSION,
  start: startWithoutDraft,
};

/**
 * Matches started under version 1 (before helplines) finish as they began, whichever build runs them: free, with the
 * loadout pick and each seat's own cards on a round's first question (a stored one still at its pick resumes there).
 */
export const zoneMatchFreeV1Engine: RoomEngine<ZoneMatchContent, ZoneMatchState, ZoneMatchCommand, null> = {
  ...zoneMatchBase,
  version: 1,
  start: (seats, content, nowMs) => startMatch(seats, content, nowMs, 'loadout'),
  tick: (state, content, nowMs) => tick(state, content, nowMs, 'loadout'),
  apply: (state, content, seat, command, nowMs) => applyCommand(state, content, seat, command, nowMs, 'loadout'),
  charge: undefined,
  consume: undefined,
  unspent: undefined,
  view: (state, content, seat, locale) => ({ ...viewOf(state, content, seat, locale), helplinesPaid: false }),
};
