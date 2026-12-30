import type { AuctionFootballer, PositionGroup } from '../auction.types.js';
import { AUCTION2_LAST_DEAL, AUCTION2_MIN_PLAYER_COST, AUCTION2_STARTING_BUDGET } from './auction2.constants.js';
import { deckBandOf, ratingInPack, type Auction2PackLevel } from './auction2.packs.js';
import { positionInLine } from './auction2.positions.js';
import type { Auction2DealClue, Auction2DealRegion, Auction2LastDeal } from './auction2.types.js';

/**
 * The last deal: only one manager still needs a player in this line, so there is nobody to bid against. Instead of
 * being handed whoever comes up, he chooses between two cards: a player he can see, at what such a player goes for,
 * and a mystery player for the minimum price with two very general clues.
 */

const MILLION = 1_000_000;

/** What a player of each rating goes for at a full ranked table, in millions (medians of simulated matches, 2026-12-30). */
const MARKET: readonly (readonly [rating: number, price: number])[] = [
  [77, 3], [78, 4], [79, 4], [80, 5], [81, 6], [82, 10], [83, 14], [84, 18], [85, 23], [86, 28], [87, 32],
  [88, 37], [89, 41], [90, 44], [91, 49], [92, 53], [93, 56], [94, 58], [95, 60], [96, 62],
];

/** The market price of a rating as it counts in the pack; between two whole ratings, in between. */
export function marketPriceOf(rating: number): number {
  const [lowest] = MARKET;
  const highest = MARKET[MARKET.length - 1];
  if (rating <= lowest[0]) return lowest[1] * MILLION;
  if (rating >= highest[0]) return highest[1] * MILLION;
  const at = MARKET.findIndex(([known]) => known >= rating);
  const [above, dearer] = MARKET[at];
  const [below, cheaper] = MARKET[at - 1];
  return (cheaper + (dearer - cheaper) * (rating - below) / (above - below)) * MILLION;
}

const REGIONS: Record<Auction2DealRegion, readonly string[]> = {
  europe: [
    'Albania', 'Andorra', 'Armenia', 'Austria', 'Azerbaijan', 'Belarus', 'Belgium', 'Bosnia and Herzegovina', 'Bosnia-Herzegovina',
    'Bulgaria', 'Croatia', 'Cyprus', 'Czech Republic', 'Czechia', 'Denmark', 'England', 'Estonia', 'Faroe Islands', 'Finland', 'France',
    'Georgia', 'Germany', 'Gibraltar', 'Greece', 'Hungary', 'Iceland', 'Ireland', 'Italy', 'Kingdom of Denmark',
    'Kingdom of the Netherlands', 'Kosovo', 'Latvia', 'Liechtenstein', 'Lithuania', 'Luxembourg', 'Malta', 'Moldova', 'Montenegro',
    'Netherlands', 'North Macedonia', 'Northern Ireland', 'Norway', 'Poland', 'Portugal', 'Republic of Ireland', 'Romania', 'Russia',
    'San Marino', 'Scotland', 'Serbia', 'Slovakia', 'Slovenia', 'Spain', 'Sweden', 'Switzerland', 'Türkiye', 'Turkey', 'Ukraine',
    'United Kingdom', 'Wales',
  ],
  south_america: ['Argentina', 'Bolivia', 'Brazil', 'Chile', 'Colombia', 'Ecuador', 'Paraguay', 'Peru', 'Uruguay', 'Venezuela'],
  north_america: [
    'Bermuda', 'Canada', 'Costa Rica', 'Cuba', 'Curacao', 'Curaçao', 'Dominican Republic', 'El Salvador', 'Grenada', 'Guatemala', 'Haiti',
    'Honduras', 'Jamaica', 'Martinique', 'Guadeloupe', 'Mexico', 'Nicaragua', 'Panama', 'Trinidad and Tobago', 'United States',
  ],
  africa: [
    'Algeria', 'Angola', 'Benin', 'Botswana', 'Burkina Faso', 'Burundi', 'Cameroon', 'Cape Verde', 'Central African Republic', 'Chad',
    'Comoros', 'Congo', "Cote d'Ivoire", "Côte d'Ivoire", 'DR Congo', 'Egypt', 'Equatorial Guinea', 'Ethiopia', 'Gabon', 'Ghana',
    'Guinea', 'Guinea-Bissau', 'Ivory Coast', 'Kenya', 'Liberia', 'Libya', 'Madagascar', 'Malawi', 'Mali', 'Mauritania', 'Morocco',
    'Mozambique', 'Namibia', 'Niger', 'Nigeria', 'Rwanda', 'Senegal', 'Sierra Leone', 'Somalia', 'South Africa', 'Sudan', 'Tanzania',
    'The Gambia', 'Gambia', 'Togo', 'Tunisia', 'Uganda', 'Zambia', 'Zimbabwe',
  ],
  asia: [
    'China', 'India', 'Indonesia', 'Iran', 'Iraq', 'Japan', 'Jordan', 'Korea, South', 'Lebanon', 'Oman', 'Palestine', 'Qatar',
    'Saudi Arabia', 'South Korea', 'Syria', 'Thailand', 'United Arab Emirates', 'Uzbekistan', 'Vietnam',
  ],
  oceania: ['Australia', 'New Zealand'],
};

const REGION_OF = new Map(Object.entries(REGIONS).flatMap(([region, countries]) => (
  countries.map((country) => [country, region as Auction2DealRegion] as const)
)));

/** The part of the world he comes from. Null for a country not on the list: no clue is better than a wrong one. */
export const regionOf = (nationality: string | null | undefined): Auction2DealRegion | null => (
  nationality ? REGION_OF.get(nationality.trim()) ?? null : null
);

/** At this age a player without a rating for today has stopped; younger ones may only be missing from today's lists. */
const SURELY_RETIRED_AGE = 44;

/** Everything general that is known about him, one clue of a kind. */
function cluesOf(card: AuctionFootballer, line: PositionGroup, year: number): Auction2DealClue[] {
  const region = regionOf(card.nationality);
  const born = card.bornYear;
  const career: 'playing' | 'retired' | null = card.stillPlaying ? 'playing' : born && year - born >= SURELY_RETIRED_AGE ? 'retired' : null;
  return [
    ...(region ? [{ kind: 'region' as const, value: region }] : []),
    ...(born ? [{ kind: 'born' as const, value: Math.floor(born / 10) * 10 }] : []),
    // Keepers all play in the same place: whether he still plays says more.
    ...(line === 'GK'
      ? (career ? [{ kind: 'career' as const, value: career }] : [])
      : (card.position && positionInLine(card.position, line) ? [{ kind: 'position' as const, value: card.position }] : [])),
  ];
}

function shuffled<T>(items: readonly T[], random: () => number): T[] {
  const left = [...items];
  const drawn: T[] = [];
  while (left.length > 0) drawn.push(...left.splice(Math.floor(random() * left.length), 1));
  return drawn;
}

/** Two clues, first those that tell him apart from the rest ("from Europe" says nothing in a pack of Italians). */
function twoClues(card: AuctionFootballer, options: readonly AuctionFootballer[], line: PositionGroup, year: number, random: () => number): Auction2DealClue[] {
  const all = shuffled(cluesOf(card, line, year), random);
  const others = options.filter((other) => other !== card).map((other) => cluesOf(other, line, year));
  const says = (clue: Auction2DealClue) => others.some((known) => known.some((other) => other.kind === clue.kind && other.value !== clue.value));
  return [...all.filter(says), ...all.filter((clue) => !says(clue))].slice(0, 2);
}

/**
 * The two cards for the last manager of a line, or null when there are not two players left to choose between.
 * `mostHePays`: his budget without what he must keep for his other empty places. He can always afford either card.
 */
export function drawLastDeal(input: {
  seatId: string;
  line: PositionGroup;
  options: readonly AuctionFootballer[];
  mostHePays: number;
  startingBudget: number;
  packLevel?: Auction2PackLevel | null;
  year: number;
  random: () => number;
}): Auction2LastDeal | null {
  const { options, random } = input;
  if (options.length < 2 || input.mostHePays < AUCTION2_MIN_PLAYER_COST) return null;
  const counts = (card: AuctionFootballer) => ratingInPack(card.rating ?? 0, input.packLevel);
  const pick = (from: readonly AuctionFootballer[]) => from[Math.floor(random() * from.length)];
  const best = [...options].sort((a, b) => counts(b) - counts(a));

  // The player he sees: one of the better ones left, at about what the table would have paid. The price is never
  // exact, or it would give his rating away.
  const priced = best.map((footballer) => {
    const off = 1 + AUCTION2_LAST_DEAL.priceSwing * (2 * random() - 1);
    const price = marketPriceOf(counts(footballer)) * off * (input.startingBudget / AUCTION2_STARTING_BUDGET);
    return { footballer, price: Math.max(AUCTION2_MIN_PLAYER_COST, Math.round(price / MILLION) * MILLION) };
  });
  const better = priced.slice(0, Math.max(1, Math.ceil(priced.length * AUCTION2_LAST_DEAL.namedShare)));
  const within = better.filter((card) => card.price <= input.mostHePays);
  const named = within.length > 0
    ? within[Math.floor(random() * within.length)]
    // Short of money: the best of the rest he can pay for, and failing that the plainest one, for the minimum.
    : priced.find((card) => card.price <= input.mostHePays) ?? { footballer: best[best.length - 1], price: AUCTION2_MIN_PLAYER_COST };

  // The mystery player: one of the plainer ones left, and once in a while a star.
  const rest = best.filter((card) => card !== named.footballer);
  const isStar = (card: AuctionFootballer) => ['superstar', 'star'].includes(deckBandOf(counts(card)));
  const stars = rest.filter(isStar);
  const plain = rest.filter((card) => !isStar(card));
  const lucky = stars.length > 0 && random() < AUCTION2_LAST_DEAL.mysteryStarChance;
  const from = lucky ? stars : plain.length > 0 ? plain.slice(-Math.ceil(plain.length * AUCTION2_LAST_DEAL.mysteryShare)) : rest;
  // One we can say two things about, if there is one.
  const known = from.filter((card) => cluesOf(card, input.line, input.year).length >= 2);
  const mystery = pick(known.length > 0 ? known : from);

  return {
    seatId: input.seatId,
    named,
    mystery: {
      footballer: mystery,
      price: AUCTION2_MIN_PLAYER_COST,
      clues: twoClues(mystery, options, input.line, input.year, random),
    },
  };
}
