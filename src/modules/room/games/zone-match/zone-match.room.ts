import { randomInt } from 'node:crypto';
import { inSlices } from '../../../../core/index-build.js';
import { logger } from '../../../../core/logger.js';
import { HOME_MARKET_WEIGHT, marketMixService, weightedOrder, type MatchMix, type WeightOf } from '../../../markets/index.js';
import type { RoomDealContext, RoomEngine, RoomPoolPick } from '../../room.engine.js';
import type { ZoneCategoryCatalog } from './zone-match.categories.js';
import { getCategoryStats } from '../../room.category-stats.js';
import {
  afterOutage, applyCommand, badgeFacts, categoryTally, itemAnswers, judgedByArrival, openToAnswers, parsePackInSlices, seatsChanged, standings, startMatch, tick, toldOf, viewOf, withOptionOrder, zoneMatchCommandSchema, zoneMatchPackSchema, zoneMcqPoolItemSchema, zoneStatPoolItemSchema,
  ZONE_DRAFT_MIN, ZONE_DRAFT_POOL, type ZoneMatchCommand, type ZoneMatchContent, type ZoneMatchState, type ZoneMcq,
} from './zone-match.engine.js';
import { botCategoryStats } from './zone-match.bot.js';
import { topicLeans } from './zone-match.knowledge.js';
import { seatCards } from './zone-match.seat-cards.js';
import { dealLoadouts } from './zone-match.loadouts.js';
import type { MergedTopic } from './zone-match.topics.js';
import type { RoomPoolItem } from '../../room.repo.js';

/** Categories dealt into a match at random (each side gets five; the rest stand in when a category runs dry). */
const CATEGORIES = 12;
/** Usable questions a dealt category must bring: a round uses up to ~4 duels, the shootout any. */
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

/**
 * The random deal (twelve categories). Its matches were once played with paid helplines; helplines are gone and every
 * version now deals empty hands. 1 is the beta with playstyle loadouts.
 */
export const ZONE_MATCH_PAID_VERSION = 2;
/**
 * The turn-by-turn category draft (one ban each, then picks in snake order) and its Season 3 cosmetics twin. Nothing is
 * dealt at these versions any more: they only finish the matches that began under them (a draft still open is dealt
 * at random). (3 was a pre-search category pick that never left development.)
 */
export const ZONE_MATCH_PICK_DRAFT_VERSION = 4;
export const ZONE_MATCH_PICK_ITEMS_VERSION = 5;
/**
 * The ban-only draft (packs carry `draft`): each player bans two of the pool's fourteen categories, and what is left
 * is shuffled and dealt, five each. A tab from before it has no screen for it (it declares at
 * most `zone_match@5`), so it gets a match dealt at random (2).
 */
export const ZONE_MATCH_DRAFT_VERSION = 6;
/**
 * Season 3 items (packs carry `loadouts`): each seat's celebration and tifo shown to both; otherwise as 6 (the draft when
 * the pool allows). Dealt only with SEASON3_ITEMS_ENABLED and when every human seat's screen declares `zone_match@7`.
 */
export const ZONE_MATCH_ITEMS_VERSION = 7;
/**
 * The targeted draw for every draft category: per category and difficulty. A draftable category has 30+ questions,
 * so whatever its difficulty mix it brings at least 20 here, unseen ones first.
 */
export const ZONE_PICKED_WANTED = { easy: 20, medium: 20, hard: 20 };
/** Candidates drawn beyond the pool: stand-ins for a category that turns out short (retired since the catalog was read). */
const DRAFT_SPARES = 4;
/** How many of a joined category's parts bring their questions to one match (each on its own quota). */
export const MERGED_PARTS = 5;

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

/** Categories in random order, those the players' markets are to see more of tending to come first (even: a shuffle). */
const offered = (ids: readonly string[], weightOf: WeightOf): string[] => weightedOrder(ids, weightOf, () => randomInt(0, 2 ** 32) / 2 ** 32);

/** The World Cup card is always offered to a player whose market does not see less of it. */
export const alwaysOffered = (weight: number): boolean => weight >= 1;

/**
 * What the markets of the people in this match see more or less of (HQ's settings), and which categories that only one country sees
 * they may have: those of the country every one of them is from. Both come from one look at where they are from, once for a match and
 * all its attempts, within the time a start waits for it at most; not known by then, there are none. A computer player has no say; a
 * guest is from nowhere.
 */
interface Audience { mix: MatchMix; own: ReadonlySet<string>; /** Their market when something of its own could come; the draw checks with it. */ market: string | null }
async function audienceOf(ctx: RoomDealContext | undefined, own: NonNullable<ZoneCategoryCatalog['own']>): Promise<Audience> {
  const people = (ctx?.players ?? []).filter((p) => !p.isBot);
  const mix = await marketMixService.forMatch('zone_match', people.map((p) => p.userId), { shared: own.length > 0 });
  return { mix, market: own.length > 0 ? mix.shared : null, own: new Set(own.filter((c) => mix.shared !== null && c.market === mix.shared).map((c) => c.id)) };
}
/** The catalog as this match is dealt from it, read once for all its attempts; null: it cannot be read. */
async function catalogNow(): Promise<ZoneCategoryCatalog | null> {
  try {
    // Imported here: the catalog module reads this one's constants.
    const { zoneCategoryCatalog } = await import('./zone-match.categories.js');
    return await zoneCategoryCatalog.get();
  } catch (error) {
    logger.warn({ err: error }, 'Zone match catalog unavailable: dealing at random');
    return null;
  }
}
/** The categories of one country that could come at all. None, as long as none is open: then nobody is asked where they are from. */
function countryCategories(catalog: ZoneCategoryCatalog | null, ctx: RoomDealContext | undefined): NonNullable<ZoneCategoryCatalog['own']> {
  const people = (ctx?.players ?? []).filter((p) => !p.isBot);
  return people.length === 0 || people.some((p) => p.isGuest) ? [] : catalog?.own ?? [];
}
/** One of their own country comes more often, as everywhere. */
const weightIn = ({ mix, own }: Audience): WeightOf => (id) => mix.category(id) * (own.has(id) ? HOME_MARKET_WEIGHT : 1);

/**
 * Groups pool rows by their embedded category; each row checked on its own (a bad one is left out, not the deal).
 * A part of a joined category goes into that category's own bucket, which opens with the category's own first row: read
 * those first (see dealDraft), and without any of them the joined card is simply not dealt.
 */
function collector(merged: MergedTopic | null = null) {
  const byCategory = new Map<string, Bucket>();
  const seenAt = new Map<string, number>();
  const add = (item: RoomPoolItem) => {
    const raw = item.payload as Record<string, unknown> | null;
    const parsed = zoneMcqPoolItemSchema.safeParse({ ...(raw ?? {}), id: item.item_id });
    if (!parsed.success) return;
    const { category: own, ...q } = parsed.data;
    const part = merged !== null && own.id !== merged.into && merged.ids.includes(own.id);
    const bucket = byCategory.get(part ? merged.into : own.id) ?? (part ? null : { category: own, mcqs: [] });
    if (!bucket) return;
    const { category } = bucket;
    if (bucket.mcqs.some((m) => m.id === q.id)) return;
    bucket.mcqs.push({ id: q.id, categoryId: category.id, prompt: q.prompt, options: q.options, correctIndex: q.correctIndex });
    seenAt.set(q.id, item.seen_at ? new Date(item.seen_at).getTime() : 0);
    byCategory.set(category.id, bucket);
  };
  return { byCategory, seenAt, add };
}

/** The draftable categories (30+ valid questions), from the per-replica catalog; empty when it can't be read. */
function draftable(catalog: ZoneCategoryCatalog | null): { ids: string[]; merged: MergedTopic | null } {
  return catalog?.choosable ? { ids: catalog.categories.map((c) => c.id), merged: catalog.merged ?? null } : { ids: [], merged: null };
}

/**
 * Each seat's record in the pool's categories: signed-in humans from their stats, a bot believable numbers of its own
 * (it must look like any player), guests none. A failed read shows no records; it never fails the match.
 */
async function seatStats(players: RoomDealContext['players'], pool: readonly string[], merged: MergedTopic | null): Promise<[Record<string, [number, number]>, Record<string, [number, number]>]> {
  const seats = [0, 1].map((seat) => players?.[seat] ?? null);
  const members = seats.flatMap((p) => (p && !p.isBot && !p.isGuest ? [p.userId] : []));
  let known = new Map<string, Record<string, { answered: number; correct: number }>>();
  if (members.length > 0) {
    try {
      known = await getCategoryStats(members, merged ? [...new Set([...pool, ...merged.ids])] : pool, 'zone_match');
    } catch (error) {
      logger.warn({ err: error }, 'Zone match draft stats unavailable');
    }
  }
  const leans = new Map(await Promise.all(seats.flatMap((p) => (p?.isBot ? [topicLeans(p.userId, pool).then((l) => [p.userId, l] as const)] : []))));
  const of = (p: (typeof seats)[number]): Record<string, [number, number]> => {
    if (!p || p.isGuest) return {};
    if (p.isBot) return botCategoryStats(pool, p.skill, leans.get(p.userId), p.userId);
    const rec = known.get(p.userId) ?? {};
    // A joined category's record is what the player did in all of its parts.
    const recordIn = (id: string) => (id !== merged?.into ? rec[id] : merged.ids.reduce(
      (sum, part) => ({ answered: sum.answered + (rec[part]?.answered ?? 0), correct: sum.correct + (rec[part]?.correct ?? 0) }), { answered: 0, correct: 0 }));
    return Object.fromEntries(pool.flatMap((id) => {
      const r = recordIn(id);
      return r && r.answered > 0 ? [[id, [r.answered, Math.min(r.correct, r.answered)] as [number, number]]] : [];
    }));
  };
  return [of(seats[0]), of(seats[1])];
}

/** Each category's number questions, ZONE_STATS_PER_CATEGORY of them, unseen first; a category short of that is left out. */
async function dealStats(pick: RoomPoolPick, categories: string[], merged: MergedTopic | null = null): Promise<Map<string, ZoneMatchContent['numerics']>> {
  const byCategory = new Map<string, ZoneMatchContent['numerics']>();
  const seenAt = new Map<string, number>();
  await inSlices(await pick(ZONE_STATS_WANTED, 'stat', { categories }), (item) => {
    const raw = item.payload as Record<string, unknown> | null;
    const parsed = zoneStatPoolItemSchema.safeParse({ ...(raw ?? {}), id: item.item_id });
    if (!parsed.success) return;
    const { category, kind: _kind, source: _source, ...q } = parsed.data;
    const id = merged?.ids.includes(category.id) ? merged.into : category.id;
    seenAt.set(q.id, item.seen_at ? new Date(item.seen_at).getTime() : 0);
    byCategory.set(id, [...(byCategory.get(id) ?? []), { ...q, categoryId: id, step: q.step ?? 10 ** -q.precision }]);
  });
  return new Map([...byCategory].flatMap(([id, stats]) =>
    stats.length >= ZONE_STATS_PER_CATEGORY ? [[id, unseenFirst(stats, seenAt).slice(0, ZONE_STATS_PER_CATEGORY)] as const] : []));
}

type Dealt = Pick<ZoneMatchContent, 'categories' | 'mcqs' | 'numerics' | 'draft'>;

/** The draft's pool: ZONE_DRAFT_POOL draftable categories, each on its own quota; null when fewer than the draft needs. */
async function dealDraft(pick: RoomPoolPick, ctx: RoomDealContext | undefined, catalog: ZoneCategoryCatalog | null, who: Audience, apart = false): Promise<Dealt | null> {
  const { ids, merged: joined } = draftable(catalog);
  const { mix, own } = who;
  const homeWeight = weightIn(who);
  const merged = apart ? null : joined;
  // The World Cup is always offered, once, and every other category competes for the rest of the cards. Only a market that
  // sees less of it makes it compete too: one player, drawn at random, decides that for the match, so each counts half.
  const cupWeight = merged ? mix.oneCategory(merged.into) : 1;
  const cup = merged && alwaysOffered(cupWeight) ? merged.into : null;
  const weightOf: WeightOf = (id) => (id === merged?.into ? cupWeight : homeWeight(id));
  const competing = ids.filter((id) => (id === merged?.into ? cup === null : !merged?.ids.includes(id)));
  const candidates = [...(cup ? [cup] : []), ...offered([...competing, ...own], weightOf)].slice(0, ZONE_DRAFT_POOL + DRAFT_SPARES);
  if (candidates.length < ZONE_DRAFT_MIN) return null;
  const parts = merged && candidates.includes(merged.into) ? offered(merged.ids.filter((id) => id !== merged.into), mix.category).slice(0, MERGED_PARTS - 1) : [];
  const { byCategory, seenAt, add } = collector(merged);
  const drawn = await pick(ZONE_PICKED_WANTED, 'mcq', { categories: [...candidates, ...parts] });
  const ofPart = (item: RoomPoolItem) => parts.includes(String((item.payload as { category?: { id?: unknown } } | null)?.category?.id));
  await inSlices([...drawn.filter((item) => !ofPart(item)), ...drawn.filter(ofPart)], add);
  const stats = await dealStats(pick, [...candidates, ...parts], merged);
  // A candidate retired (or emptied for this audience) since the catalog was read is passed over.
  const pool = shuffled(candidates.filter((id) => (byCategory.get(id)?.mcqs.length ?? 0) >= PER_CATEGORY && stats.has(id)).slice(0, ZONE_DRAFT_POOL));
  if (pool.length < ZONE_DRAFT_MIN) return null;
  const bucket = (id: string) => byCategory.get(id)!;
  return {
    categories: pool.map((id) => bucket(id).category),
    // Unseen questions first: players who keep drafting the same categories meet what they haven't seen before repeats.
    mcqs: pool.flatMap((id) => unseenFirst(bucket(id).mcqs, seenAt).slice(0, PER_CATEGORY)),
    numerics: pool.flatMap((id) => stats.get(id)!),
    draft: { pool, stats: await seatStats(ctx?.players, pool, merged) },
  };
}

/**
 * Every category a random deal can fill, draft or no draft: from the catalog, or when it cannot be read from one small
 * query of the ids alone; empty only when neither can be read.
 */
async function dealableIds(catalog: ZoneCategoryCatalog | null, apart: boolean): Promise<string[]> {
  if (catalog) {
    const ids = catalog.dealable ?? catalog.categories.map((c) => c.id);
    // One World Cup category at most here too.
    const { merged } = catalog;
    return merged && !apart ? ids.filter((id) => id === merged.into || !merged.ids.includes(id)) : ids;
  }
  try {
    return await (await import('./zone-match.categories.js')).zoneDealableIdsDirect();
  } catch (error) {
    logger.warn({ err: error }, 'Zone match categories unavailable: dealing from one sample');
    return [];
  }
}

/**
 * Today's random deal: CATEGORIES categories at random. They are chosen first (with spares) from every category that can
 * fill a match and each gets its own quota, so a big pool can always fill one; a global sample spread over 70+
 * categories cannot. Only without the catalogue (the database unreadable a moment ago) is that sample tried.
 * `apart`: the last resort, with joined categories each on their own again, when the others alone could not fill a match.
 */
async function dealRandom(pick: RoomPoolPick, catalog: ZoneCategoryCatalog | null, who: Audience, apart = false): Promise<Dealt | null> {
  const candidates = offered([...await dealableIds(catalog, apart), ...who.own], weightIn(who)).slice(0, CATEGORIES + DRAFT_SPARES);
  const { byCategory, add } = collector();
  await inSlices(await (candidates.length >= CATEGORIES ? pick(ZONE_PICKED_WANTED, 'mcq', { categories: candidates }) : pick(ZONE_MCQS_WANTED, 'mcq')), add);
  const full = [...byCategory.values()].filter((b) => b.mcqs.length >= PER_CATEGORY);
  if (full.length < CATEGORIES) return null;
  const stats = await dealStats(pick, full.map((b) => b.category.id));
  const place = new Map(candidates.map((id, i) => [id, i]));
  // The spares stand in only for a candidate that came up short, so they come after the others.
  const dealt = shuffled(shuffled(full.filter((b) => stats.has(b.category.id)))
    .sort((a, b) => (place.get(a.category.id) ?? 0) - (place.get(b.category.id) ?? 0)).slice(0, CATEGORIES));
  if (dealt.length < CATEGORIES) return null;
  return {
    categories: dealt.map((b) => b.category),
    mcqs: dealt.flatMap((b) => shuffled(b.mcqs).slice(0, PER_CATEGORY)),
    numerics: dealt.flatMap((b) => stats.get(b.category.id)!),
  };
}

/** What every version shares: the pack, the deal, the clock, the commands. */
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
  parseContentInSlices: parsePackInSlices,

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
  async deal(from, _options, _seats, ctx) {
    // The draft only where every human seat's screen can draw it (an older or Season-3-off tab gets today's deal).
    const drafts = (ctx?.maxVersion ?? 0) >= ZONE_MATCH_DRAFT_VERSION;
    const catalog = await catalogNow();
    const own = countryCategories(catalog, ctx);
    // Where the players are from is one more read before the deal, so what is read for them after it is read beside it instead: a match
    // starts no later for it.
    const early = own.length > 0 ? dealLoadouts(ctx, ZONE_MATCH_ITEMS_VERSION) : null;
    early?.catch(() => undefined);
    const who = await audienceOf(ctx, own);
    const pick: RoomPoolPick = (wanted, tag, opts) => from(wanted, tag, { ...opts, market: who.market });
    const dealt = (drafts ? await dealDraft(pick, ctx, catalog, who) : null) ?? (await dealRandom(pick, catalog, who))
      // The joined categories left too few after all: deal as if none were joined.
      ?? (drafts ? await dealDraft(pick, ctx, catalog, who, true) : null) ?? (await dealRandom(pick, catalog, who, true));
    if (!dealt) return null;
    const loadouts = await (early ?? dealLoadouts(ctx, ZONE_MATCH_ITEMS_VERSION));
    const content = {
      seed: randomInt(0, 0x100000000),
      ...(loadouts ? { loadouts } : {}),
      ...dealt,
      mcqs: dealt.mcqs.map((q) => withOptionOrder(q, shuffled([0, 1, 2, 3]))),
      fallback: shuffled(dealt.mcqs.map((q) => q.id)).slice(0, 24),
      rules: { counters: false, downsides: false, attackerWinsTies: false, energy: false, hiddenLoadouts: false, bicycle: 'comeback' as const },
    };
    const parsed = await parsePackInSlices(content);
    if (!parsed) return null;
    return { itemIds: [...dealt.mcqs.map((q) => q.id), ...dealt.numerics.map((n) => n.id)], content: parsed };
  },

  start: (seats, content, nowMs) => startMatch(seats, content, nowMs),
  tick: (state, content, nowMs) => tick(state, content, nowMs),
  afterOutage: (state, _content, nowMs) => afterOutage(state, nowMs),
  seatsChanged: (state, changes, nowMs) => seatsChanged(state, changes, nowMs),
  apply: (state, content, seat, command, nowMs, arrivedMs) => applyCommand(state, content, seat, command, nowMs, 'match', arrivedMs),
  judgedByArrival,
  told: (state, seat, command) => toldOf(state, seat, command),
  openToAnswers,
  categoryStats: (state) => categoryTally(state),
  itemAnswers: (state, content) => itemAnswers(state, content),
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
  view: (state, content, seat, locale) => ({ ...viewOf(state, content, seat, locale), chosenCategories: Boolean(content.draft) }),
  seatCards: (matchId, seats, waitMs) => seatCards(matchId, seats, waitMs),
};

/** Version 6 (the ban-only draft): the current dealer when Season 3 items are off. */
export const zoneMatchRoomEngine: RoomEngine<ZoneMatchContent, ZoneMatchState, ZoneMatchCommand, null> = { ...zoneMatchBase, version: ZONE_MATCH_DRAFT_VERSION };

/** Matches started under version 2 (random categories) finish as they began; a small pool still deals them. */
export const zoneMatchPaidV2Engine: RoomEngine<ZoneMatchContent, ZoneMatchState, ZoneMatchCommand, null> = { ...zoneMatchBase, version: ZONE_MATCH_PAID_VERSION };

/**
 * Version 7 (Season 3 items: celebrations and tifos). It is also the dealer for new matches: the pack decides the version
 * (versionForContent), so with the switch off it still deals 6 or 2, run by those versions' engines.
 */
export const zoneMatchItemsEngine: RoomEngine<ZoneMatchContent, ZoneMatchState, ZoneMatchCommand, null> = { ...zoneMatchBase, version: ZONE_MATCH_ITEMS_VERSION };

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
 * Matches of the turn-by-turn draft (4, and 5 with items) finish on the engine of their successors (6 and 7) — which
 * deals a draft still open at random — and one that has not started yet starts with a random deal (startWithoutDraft).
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
 * Matches started under version 1 finish as they began, whichever build runs them: the loadout pick and each seat's own
 * cards on a round's first question (a stored one still at its pick resumes there).
 */
export const zoneMatchFreeV1Engine: RoomEngine<ZoneMatchContent, ZoneMatchState, ZoneMatchCommand, null> = {
  ...zoneMatchBase,
  version: 1,
  start: (seats, content, nowMs) => startMatch(seats, content, nowMs, 'loadout'),
  tick: (state, content, nowMs) => tick(state, content, nowMs, 'loadout'),
  apply: (state, content, seat, command, nowMs, arrivedMs) => applyCommand(state, content, seat, command, nowMs, 'loadout', arrivedMs),
  view: (state, content, seat, locale) => viewOf(state, content, seat, locale),
};
