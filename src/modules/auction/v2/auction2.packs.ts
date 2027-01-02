import { POSITION_GROUPS } from '../auction.constants.js';
import type { AuctionFootballer, PositionGroup } from '../auction.types.js';
import { AUCTION2_MIN_PLAYER_COST } from './auction2.constants.js';
import type { Auction2PlayerType } from './auction2.player-types.js';
import { positionInLine, type Auction2Position } from './auction2.positions.js';
import type { Auction2CardPool } from './auction2.types.js';

/**
 * Packs: a hand-built list of footballers, one pack per match. A pack only
 * decides who is in; the rating belongs to the player and is the same in
 * every pack. The pack picks which of his two ratings its cards use. Pure.
 */

/**
 * 'prime' = everyone at his best sustained level; 'today' = everyone as he is now.
 * 'mixed' = a retired player at his prime; a player still playing as he is now, and
 * when he is clearly past his best he has a second card, at his prime. One match
 * sees one of the two.
 */
export type Auction2RatingBasis = 'prime' | 'today' | 'mixed';
/** Which of a footballer's two ratings one card shows. On every lot and squad card. */
export type Auction2CardVersion = 'prime' | 'today';
/** How far below his prime a player still playing must be to get a prime card of his own. */
export const AUCTION2_PRIME_CARD_GAP = 3;
export type Auction2PackStatus = 'draft' | 'active' | 'archived';

export interface Auction2Pack {
  id: string;
  slug: string;
  title: Record<string, string>;
  ratingBasis: Auction2RatingBasis;
  status: Auction2PackStatus;
  inRankedRotation: boolean;
  sortOrder: number;
  /** ISO country codes the pack is kept for. With `audienceLanguages` also empty, the pack is for everyone. */
  audienceCountries: readonly string[];
  /** Language codes the pack is kept for. */
  audienceLanguages: readonly string[];
}

/** What is known of one person at the table when the pack is drawn. */
export interface Auction2AudienceMember {
  country: string | null;
  language: string | null;
}

/** A pack with no audience is for everyone. */
export const isPackForEveryone = (pack: Pick<Auction2Pack, 'audienceCountries' | 'audienceLanguages'>): boolean => (
  pack.audienceCountries.length === 0 && pack.audienceLanguages.length === 0
);

/**
 * May a table of these people draw the pack? A pack kept for an audience needs
 * every one of them to belong to it, by country or by language: one outsider
 * at the table and the pack stays out. A table nobody is known at (no people
 * given) draws only the packs that are for everyone.
 */
export function isPackOpenTo(
  pack: Pick<Auction2Pack, 'audienceCountries' | 'audienceLanguages'>,
  members: readonly Auction2AudienceMember[]
): boolean {
  if (isPackForEveryone(pack)) return true;
  if (members.length === 0) return false;
  return members.every((member) => (
    (member.country !== null && pack.audienceCountries.includes(member.country.toUpperCase()))
    || (member.language !== null && pack.audienceLanguages.includes(baseLanguageOf(member.language)))
  ));
}

/** A profile may hold a regional tag ("ka-GE", "pt_BR"); an audience is written in base languages ("ka", "pt"). */
export const baseLanguageOf = (language: string): string => language.trim().toLowerCase().split(/[-_]/)[0];

/** A code list as the database returns it (text[] or a jsonb array), tidied; anything else is "no audience". */
export function audienceCodes(value: unknown, form: 'upper' | 'lower'): string[] {
  if (!Array.isArray(value)) return [];
  const codes = value.flatMap((entry) => (typeof entry === 'string' && entry.trim() ? [entry.trim()] : []));
  return [...new Set(codes.map((code) => (form === 'upper' ? code.toUpperCase() : code.toLowerCase())))];
}

/** One footballer of a pack as the repo returns him. */
export interface Auction2PackCardRow {
  footballPlayerId: string;
  name: string;
  imageUrl: string | null;
  nationality: string | null;
  currentClub: string | null;
  /** The pack's override when set, else the player's own position; null when neither exists. */
  positionGroup: PositionGroup | null;
  primeRating: number | null;
  todayRating: number | null;
  /** False when his card as he is today does not belong in this pack. */
  todayCard: boolean;
  /** The exact position he is known for and others he also plays, when on file. */
  position?: Auction2Position | null;
  altPositions?: readonly Auction2Position[];
  /** What kind of player he is, when on file (auction2.player-types.ts). */
  playerType?: Auction2PlayerType | null;
  bornYear?: number | null;
}

type RatedRow = Pick<Auction2PackCardRow, 'primeRating' | 'todayRating'> & Partial<Pick<Auction2PackCardRow, 'todayCard'>>;

/** The cards a footballer has in a pack, current form first. Only a player still playing has a rating for today. */
export function packCardsOf(row: RatedRow, basis: Auction2RatingBasis): { version: Auction2CardVersion; rating: number }[] {
  const prime = row.primeRating === null ? null : { version: 'prime' as const, rating: row.primeRating };
  const today = row.todayRating === null ? null : { version: 'today' as const, rating: row.todayRating };
  if (basis === 'prime') return prime ? [prime] : [];
  if (basis === 'today') return today ? [today] : [];
  // His card as he is today belongs only where he plays today (not in a Champions League pack from another continent).
  const current = today && row.todayCard !== false ? today : null;
  if (!current) return prime ? [prime] : [];
  if (prime && prime.rating - current.rating >= AUCTION2_PRIME_CARD_GAP) return [current, prime];
  return [current];
}

/** The rating a pack plays a footballer at when nothing chooses between his cards, or null when he has none (and so cannot be drawn). */
export function packRatingOf(row: RatedRow, basis: Auction2RatingBasis): number | null {
  return packCardsOf(row, basis)[0]?.rating ?? null;
}

/** A stable unsigned 32-bit draw from text: FNV-1a, then mixed so texts that differ only in their last characters do not land together. */
function seededHash(text: string): number {
  let hash = 2166136261;
  for (const char of text) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
  hash ^= hash >>> 16;
  hash = Math.imul(hash, 0x85ebca6b);
  hash ^= hash >>> 13;
  hash = Math.imul(hash, 0xc2b2ae35);
  hash ^= hash >>> 16;
  return hash >>> 0;
}

/**
 * Chooses between a player's two cards for one match: the same answer every time
 * the match asks, so the pool can be rebuilt between lots.
 */
export function primeCardPicker(matchId: string): (footballPlayerId: string) => boolean {
  return (footballPlayerId) => (seededHash(`${matchId}|${footballPlayerId}`) & 1) === 1;
}

/** Why a footballer of a pack cannot be dealt. The pack's editor sees these; the match never sees the card. */
export const AUCTION2_CARD_PROBLEMS = ['no_rating', 'no_line', 'no_photo', 'no_position', 'position_off_line'] as const;
export type Auction2CardProblem = (typeof AUCTION2_CARD_PROBLEMS)[number];

/**
 * What a card still needs before it can be put up. A card is a face and a
 * place on the pitch: without a picture we are free to show, or without the
 * exact position he plays (in the line he is filed in), he stays out of every match.
 */
export function packCardProblems(
  row: RatedRow & Pick<Auction2PackCardRow, 'positionGroup' | 'imageUrl' | 'position'>,
  basis: Auction2RatingBasis
): Auction2CardProblem[] {
  const problems: Auction2CardProblem[] = [];
  if (packCardsOf(row, basis).length === 0) problems.push('no_rating');
  const line = row.positionGroup !== null && POSITION_GROUPS.includes(row.positionGroup) ? row.positionGroup : null;
  if (!line) problems.push('no_line');
  if (!row.imageUrl) problems.push('no_photo');
  if (!row.position) problems.push('no_position');
  else if (line && !positionInLine(row.position, line)) problems.push('position_off_line');
  return problems;
}

export function buildPackPool(
  rows: readonly Auction2PackCardRow[],
  basis: Auction2RatingBasis,
  /** For a player with two cards: true plays his prime one. Without it, his current one. */
  prefersPrime: (footballPlayerId: string) => boolean = () => false
): Auction2CardPool {
  const pool: Record<PositionGroup, AuctionFootballer[]> = { GK: [], DEF: [], MID: [], FWD: [] };
  const seen = new Set<string>();
  for (const row of rows) {
    if (packCardProblems(row, basis).length > 0) continue;
    const cards = packCardsOf(row, basis);
    const card = cards.length > 1 && prefersPrime(row.footballPlayerId) ? cards[1] : cards[0];
    const line = row.positionGroup!;
    if (seen.has(row.footballPlayerId)) continue;
    seen.add(row.footballPlayerId);
    pool[line].push({
      id: row.footballPlayerId,
      name: row.name,
      positionGroup: line,
      rating: card.rating,
      trueValue: 0,
      startingPrice: AUCTION2_MIN_PLAYER_COST,
      imageUrl: row.imageUrl,
      // A prime card is the player at his peak: today's club would be the wrong one to show.
      currentClub: card.version === 'today' ? row.currentClub : null,
      nationality: row.nationality,
      league: null,
      version: card.version,
      position: row.position ?? null,
      altPositions: row.altPositions ?? [],
      ...(row.playerType ? { playerType: row.playerType } : {}),
      ...(row.bornYear ? { bornYear: row.bornYear } : {}),
      ...(row.todayRating !== null ? { stillPlaying: true } : {}),
    });
  }
  return pool;
}

/**
 * The least a pack must hold to be played: four squads in the most demanding
 * formation at each position, with room left to pass on players.
 */
export const AUCTION2_PACK_MINIMUM: Record<PositionGroup, number> = { GK: 8, DEF: 28, MID: 28, FWD: 20 };

export type Auction2PackCounts = Record<PositionGroup, number>;

export function packCounts(pool: Auction2CardPool): Auction2PackCounts {
  return { GK: pool.GK?.length ?? 0, DEF: pool.DEF?.length ?? 0, MID: pool.MID?.length ?? 0, FWD: pool.FWD?.length ?? 0 };
}

/** Positions where the pack is too thin for a match; empty means playable. */
export function packShortfall(pool: Auction2CardPool): Partial<Auction2PackCounts> {
  const counts = packCounts(pool);
  const short: Partial<Auction2PackCounts> = {};
  for (const position of POSITION_GROUPS) {
    if (counts[position] < AUCTION2_PACK_MINIMUM[position]) short[position] = AUCTION2_PACK_MINIMUM[position] - counts[position];
  }
  return short;
}

export function isPackPlayable(pool: Auction2CardPool): boolean {
  return Object.keys(packShortfall(pool)).length === 0;
}

export const AUCTION2_PACK_TIERS = ['elite', 'good', 'normal', 'weak'] as const;
export type Auction2PackTier = (typeof AUCTION2_PACK_TIERS)[number];

/** Share of a pack in each tier, best first: about 20 / 40 / 55 / 35 of 150 cards. */
const TIER_SHARE: Record<Auction2PackTier, number> = { elite: 0.13, good: 0.27, normal: 0.37, weak: 0.23 };

/**
 * Tiers are relative to the pack: in a pack of famous players nobody is bad in
 * absolute terms, so "weak" means the weakest names of THIS pack. Ranked
 * within each position, so every position has its own stars and fillers.
 */
export function packTiers(pool: Auction2CardPool): Map<string, Auction2PackTier> {
  const tiers = new Map<string, Auction2PackTier>();
  for (const position of POSITION_GROUPS) {
    const cards = [...(pool[position] ?? [])].sort((a, b) => (b.rating ?? 0) - (a.rating ?? 0) || a.id.localeCompare(b.id));
    let from = 0;
    let share = 0;
    for (const tier of AUCTION2_PACK_TIERS) {
      share += TIER_SHARE[tier];
      const to = tier === 'weak' ? cards.length : Math.round(cards.length * share);
      for (const card of cards.slice(from, to)) tiers.set(card.id, tier);
      from = Math.max(from, to);
    }
  }
  return tiers;
}

/**
 * The match deck: the cards of a pack one match can put up. A pack is a few
 * hundred names; a match sells 44 of them. Drawn blind from the whole pack, a
 * match is as rich as the pack happens to be. So a match is dealt a deck of a
 * fixed shape instead: a few superstars, more stars, and mostly good and squad
 * players, at every position. What is scarce is then the same in every match
 * and in every pack, and a pack can grow without watering its stars down.
 *
 * The bands are absolute ratings (one scale for every player in every pack);
 * the shares are what the 44 cards sold should hold: 4 superstars, 8 stars,
 * 14 good players, 18 squad players.
 */
export const AUCTION2_DECK_BANDS = [
  { band: 'superstar', from: 93, share: 4 / 44 },
  { band: 'star', from: 89, share: 8 / 44 },
  { band: 'good', from: 84, share: 14 / 44 },
  { band: 'squad', from: 0, share: 18 / 44 },
] as const;
export type Auction2DeckBand = (typeof AUCTION2_DECK_BANDS)[number]['band'];

/**
 * Cards dealt per position: the most four squads can need (4 keepers, 16
 * defenders, 20 midfielders, 12 forwards) and about a quarter more, so the
 * table can pass on a player and the last buyer still has someone to sign.
 */
export const AUCTION2_DECK_SIZE: Record<PositionGroup, number> = { GK: 6, DEF: 20, MID: 24, FWD: 15 };

/** The table size `AUCTION2_DECK_SIZE` and `AUCTION2_PACK_MINIMUM` are written for. */
export const AUCTION2_DECK_SEATS = 4;
/** The largest friendly table. */
export const AUCTION2_FRIENDLY_MAX_SEATS = 10;

/** How many managers this pack can seat: the pack minimum is for four, and a bigger table needs it in proportion. */
export function packSeatLimit(pool: Auction2CardPool): number {
  const counts = packCounts(pool);
  const seats = Math.min(...POSITION_GROUPS.map((position) => Math.floor(counts[position] * AUCTION2_DECK_SEATS / AUCTION2_PACK_MINIMUM[position])));
  return Math.max(0, Math.min(AUCTION2_FRIENDLY_MAX_SEATS, seats));
}

export function deckBandOf(rating: number | null | undefined): Auction2DeckBand {
  return AUCTION2_DECK_BANDS.find((entry) => (rating ?? 0) >= entry.from)!.band;
}

/** How many cards of each band a deck of this size holds: the shares, rounded so they add up (largest remainder first). */
export function deckQuota(size: number): Record<Auction2DeckBand, number> {
  const exact = AUCTION2_DECK_BANDS.map((entry) => ({ band: entry.band, want: size * entry.share }));
  const quota = Object.fromEntries(exact.map((entry) => [entry.band, Math.floor(entry.want)])) as Record<Auction2DeckBand, number>;
  let left = size - exact.reduce((sum, entry) => sum + Math.floor(entry.want), 0);
  for (const entry of [...exact].sort((a, b) => (b.want % 1) - (a.want % 1))) {
    if (left <= 0) break;
    quota[entry.band]++;
    left--;
  }
  return quota;
}

/**
 * How good the players of one match are, for packs weaker than the scale the bots' prices are written for. In a pack
 * of one country's players an 80 is a good signing; in All-Stars nobody wants him. `floor` is the player nobody needs
 * to pay for here, `stretch` how much a rating point counts where the ratings lie close together.
 */
export interface Auction2PackLevel { floor: number; stretch: number }

/** The player every manager can have for the minimum price, and the average one signed, in a pack of full strength. */
export const AUCTION2_REPLACEMENT_RATING = 81;
export const AUCTION2_EXPECTED_RATING = 86;
/** At most twice: ratings a point apart are close to a coin toss, in any pack. */
const LEVEL_MOST_STRETCH = 2;

/**
 * The level of a match's deck, read from the players its table will end up signing: the best of the deck, as many as
 * there are slots. Null for a pack of full strength (its ratings are taken as they are) and for a deck too small to tell.
 */
export function packLevelOf(deck: Auction2CardPool, slots: number): Auction2PackLevel | null {
  const ratings = POSITION_GROUPS.flatMap((position) => (deck[position] ?? []).map((card) => card.rating ?? 0)).sort((a, b) => b - a);
  if (slots <= 0 || ratings.length < slots) return null;
  const signed = ratings.slice(0, slots);
  const floor = signed[signed.length - 1] - 1;
  if (floor >= AUCTION2_REPLACEMENT_RATING) return null;
  const mean = signed.reduce((sum, rating) => sum + rating, 0) / signed.length;
  const usual = AUCTION2_EXPECTED_RATING - AUCTION2_REPLACEMENT_RATING;
  return { floor, stretch: Math.max(1, Math.min(LEVEL_MOST_STRETCH, usual / (mean - floor))) };
}

/** A rating as it counts in this match: the same number in a pack of full strength, higher in a weaker one. */
export function ratingInPack(rating: number, level: Auction2PackLevel | null | undefined): number {
  return level ? AUCTION2_REPLACEMENT_RATING + (rating - level.floor) * level.stretch : rating;
}

/**
 * The most often one card may come up: in about this share of the matches of its pack. A band a pack is thin in at a
 * position (two superstar defenders, one superstar keeper) would otherwise put the same faces up in every match.
 * So a band deals at most this share of the cards the pack has there, and what it cannot deal is owed to the band below.
 */
export const AUCTION2_DECK_CARD_SHARE = 1 / 3;

/** How a card is written down in a player's memory of recent deals: short, so a match's state stays small. */
export const dealKeyOf = (footballPlayerId: string): string => footballPlayerId.slice(0, 8);

/**
 * How a match's deck is dealt. A match keeps the rule it was made under to its end, because its pool is rebuilt
 * between lots: 1 = every band dealt in full (matches made before 2026-12-24), 2 = the share and the table's memory.
 */
export const AUCTION2_DECK_RULE = 2;
export type Auction2DeckRule = 1 | 2;

export interface Auction2DeckOptions {
  /** Cards the people at this table were dealt lately (`dealKeyOf`): they go to the back of their band's draw. */
  avoid?: ReadonlySet<string>;
  /** The rule the match was made under. Absent: the current one. */
  rule?: Auction2DeckRule;
}

/**
 * How many of a band's `count` cards one match may deal: the share (for a table of four; a bigger table is dealt in
 * proportion), with the fraction decided by the match's own draw.
 */
function bandCap(count: number, seed: string, seatCount: number): number {
  const exact = Math.min(count, count * AUCTION2_DECK_CARD_SHARE * Math.max(1, seatCount / AUCTION2_DECK_SEATS));
  const whole = Math.floor(exact);
  return whole + (seededHash(seed) / 4294967296 < exact - whole ? 1 : 0);
}

/**
 * Deals one match's deck from its pool. The same match always gets the same
 * deck, so the pool can be rebuilt between lots. A band the pack is short of
 * at a position is made up from the band below, and only when there is
 * nothing below from the cards above. No band deals more than a third of its
 * cards (`AUCTION2_DECK_CARD_SHARE`), and cards the table saw lately come
 * last in their band, so the same faces do not come up match after match. The
 * cards left over are the match's reserve: a player who went unsold never
 * comes back, so a table that keeps passing is shown new ones from there.
 */
export function buildMatchDeck(
  pool: Auction2CardPool,
  matchId: string,
  seatCount: number = AUCTION2_DECK_SEATS,
  options: Auction2DeckOptions = {}
): Auction2CardPool {
  const deck: Record<PositionGroup, AuctionFootballer[]> = { GK: [], DEF: [], MID: [], FWD: [] };
  const reserve: Record<PositionGroup, AuctionFootballer[]> = { GK: [], DEF: [], MID: [], FWD: [] };
  const shared = (options.rule ?? AUCTION2_DECK_RULE) >= 2;
  const seenLately = (card: AuctionFootballer) => (shared && options.avoid?.has(dealKeyOf(card.id))) ?? false;
  for (const position of POSITION_GROUPS) {
    // A draw per card for this match; ids break a tie so the order never depends on how the pool was listed.
    const drawn = [...(pool[position] ?? [])]
      .map((card) => ({ card, draw: seededHash(`${matchId}|deck|${card.id}`) }))
      .sort((a, b) => a.draw - b.draw || a.card.id.localeCompare(b.card.id))
      .map((entry) => entry.card);
    // Fresh cards first, in the match's order; the ones this table saw lately keep that order behind them.
    const cards = [...drawn.filter((card) => !seenLately(card)), ...drawn.filter(seenLately)];
    // A friendly table of another size is dealt in proportion: the same room to pass per manager.
    const size = Math.min(Math.ceil(AUCTION2_DECK_SIZE[position] * seatCount / AUCTION2_DECK_SEATS), cards.length);
    const quota = deckQuota(size);
    const dealt = new Set<AuctionFootballer>();
    let owed = 0;
    for (const { band } of AUCTION2_DECK_BANDS) {
      const inBand = cards.filter((card) => deckBandOf(card.rating) === band);
      const want = quota[band] + owed;
      const most = shared ? bandCap(inBand.length, `${matchId}|cap|${position}|${band}`, seatCount) : inBand.length;
      const taken = inBand.slice(0, Math.min(want, most));
      for (const card of taken) dealt.add(card);
      owed = want - taken.length;
    }
    if (shared) {
      // Still short: the pack is too small here for the share to hold. The lowest band fills up first, in the match's
      // order, so a thin pack costs variety among its squad players before it puts its few stars up every time.
      for (const { band } of [...AUCTION2_DECK_BANDS].reverse()) {
        for (const card of cards) {
          if (dealt.size >= size) break;
          if (deckBandOf(card.rating) === band) dealt.add(card);
        }
      }
    } else {
      // The rule before: the best of what is left would tilt the match, so it is the draw that decides.
      for (const card of cards) {
        if (dealt.size >= size) break;
        dealt.add(card);
      }
    }
    deck[position] = drawn.filter((card) => dealt.has(card));
    // The rest of the pack, for a table that passes on more players than the deck allows for. Good and squad
    // players first, in the match's own order: passing on players must not be a way to more stars.
    const rest = cards.filter((card) => !dealt.has(card));
    const plain = (card: AuctionFootballer) => deckBandOf(card.rating) === 'good' || deckBandOf(card.rating) === 'squad';
    reserve[position] = [...rest.filter(plain), ...rest.filter((card) => !plain(card))];
  }
  return { ...pool, ...deck, reserve };
}

/**
 * One match's deal, for an editor to look at: the deck a table with no recent
 * matches behind it is dealt for this id (the same functions the match itself uses), each line in an order
 * its cards could come up in. In a match the order inside a line is a fresh
 * draw every lot, and how many of a line are put up depends on the bidding;
 * the deck, and which of a player's two cards is in it, are exactly the match's.
 */
export function simulatePackDeal(
  rows: readonly Auction2PackCardRow[],
  basis: Auction2RatingBasis,
  matchId: string
): Record<PositionGroup, AuctionFootballer[]> {
  const deck = buildMatchDeck(buildPackPool(rows, basis, primeCardPicker(matchId)), matchId);
  const lines = { GK: [], DEF: [], MID: [], FWD: [] } as Record<PositionGroup, AuctionFootballer[]>;
  for (const position of POSITION_GROUPS) lines[position] = dealOrder(deck[position] ?? [], `${matchId}|${position}`);
  return lines;
}

/** A shuffle that is the same every time for the same seed. */
export function dealOrder<T extends { id: string }>(cards: readonly T[], seed: string): T[] {
  return cards
    .map((card) => ({ card, draw: seededHash(`${seed}|order|${card.id}`) }))
    .sort((a, b) => a.draw - b.draw || a.card.id.localeCompare(b.card.id))
    .map((entry) => entry.card);
}
