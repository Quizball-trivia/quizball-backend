import { createHash } from 'node:crypto';
import type { TransactionSql } from '../../db/index.js';
import { coinBuyable, itemMetaOf } from '../items/items.meta.js';
import { storeRepo } from './store.repo.js';
import type { StoreProductRow } from './store.types.js';

/**
 * The Fan Kit (owner 2026-12-25): the one real-money bundle, made for each player from their favourite club and their
 * detected country. Which shirts it holds is decided here and nowhere else; the web draws what the offer says.
 *
 *  - club and country known: one shirt of each, the buyer picks the version (current, retro) where there are several;
 *  - a player in the UK (we only know "GB"): the club's shirt and all four home nations';
 *  - only one of the two known: every version of that one;
 *  - neither: two shirts everybody knows.
 *
 * Plus one celebration and one card animation the buyer doesn't own, and coins. Sold once per club (`claim`): a player
 * who changes their favourite club gets a new kit.
 */

/** The bundle's price in coins never pays out for a shirt already owned: it simply isn't given again (owner 2026-12-25). */
export const OWNED_SHIRTS_PAY_COINS = false;

type Shirts = { current: string; alt?: string; retro?: string };
export type FanKitEra = keyof Shirts;

/** By canonical club id (leaderboard_club_aliases). Part ids; the product's slug is `avatar_<id>`. */
const CLUBS: Record<string, Shirts> = {
  'fc-barcelona': { current: 'jersey_barcelona', retro: 'jersey_barcelona_retro' },
  'real-madrid-cf': { current: 'jersey_real', retro: 'jersey_real_retro' },
  'manchester-united': { current: 'jersey_man_united', retro: 'jersey_man_united_retro' },
  // The London Red on sale since the start is the retro.
  arsenal: { current: 'jersey_arsenal_current', retro: 'jersey_arsenal' },
  liverpool: { current: 'jersey_liverpool', retro: 'jersey_liverpool_retro' },
  chelsea: { current: 'jersey_chelsea', retro: 'jersey_chelsea_retro' },
  'boca-juniors': { current: 'jersey_boca_juniors', retro: 'jersey_boca_juniors_retro' },
  'manchester-city': { current: 'jersey_man_city', retro: 'jersey_man_city_retro' },
  'river-plate': { current: 'jersey_river_plate', retro: 'jersey_river_plate_retro' },
  galatasaray: { current: 'jersey_galatasaray', retro: 'jersey_galatasaray_retro' },
  'fc-bayern-munich': { current: 'jersey_bayern', retro: 'jersey_bayern_retro' },
  'ac-milan': { current: 'jersey_milan', retro: 'jersey_milan_retro' },
  fenerbahce: { current: 'jersey_fenerbahce', retro: 'jersey_fenerbahce_retro' },
  'paris-saint-germain': { current: 'jersey_psg', retro: 'jersey_psg_retro' },
  'tottenham-hotspur': { current: 'jersey_tottenham', retro: 'jersey_tottenham_retro' },
  flamengo: { current: 'jersey_flamengo', retro: 'jersey_flamengo_retro' },
  besiktas: { current: 'jersey_besiktas', retro: 'jersey_besiktas_retro' },
  'aston-villa': { current: 'jersey_aston_villa', retro: 'jersey_aston_villa_retro' },
  corinthians: { current: 'jersey_corinthians', retro: 'jersey_corinthians_retro' },
  'atletico-de-madrid': { current: 'jersey_atletico_madrid', retro: 'jersey_atletico_madrid_retro' },
  juventus: { current: 'jersey_juve', retro: 'jersey_juventus_retro' },
  'inter-milan': { current: 'jersey_inter', retro: 'jersey_inter_retro' },
  'real-betis': { current: 'jersey_betis' },
  'as-roma': { current: 'jersey_roma', retro: 'jersey_roma_retro' },
  'athletic-club': { current: 'jersey_athletic', retro: 'jersey_athletic_retro' },
  'ssc-napoli': { current: 'jersey_napoli', retro: 'jersey_napoli_retro' },
  'borussia-dortmund': { current: 'jersey_dortmund' },
  'sl-benfica': { current: 'jersey_benfica' },
  'fc-porto': { current: 'jersey_porto' },
  'newcastle-united': { current: 'jersey_newcastle' },
  'sporting-cp': { current: 'jersey_sporting' },
  'fc-dinamo-tbilisi': { current: 'jersey_dinamo_tbilisi' },
  'afc-ajax': { current: 'jersey_ajax' },
  celtic: { current: 'jersey_celtic' },
  'olympique-de-marseille': { current: 'jersey_marseille' },
};

/** By `users.country`, and the UK's home nations by flag code. */
const NATIONS: Record<string, Shirts> = {
  GE: { current: 'jersey_georgia_retro', alt: 'jersey_georgia', retro: 'jersey_georgia_90s' },
  AR: { current: 'jersey_argentina', retro: 'jersey_argentina_retro' },
  BR: { current: 'jersey_brazil', retro: 'jersey_brazil_retro' },
  ES: { current: 'jersey_spain', retro: 'jersey_spain_retro' },
  TR: { current: 'jersey_turkey', retro: 'jersey_turkey_retro' },
  US: { current: 'jersey_usa', retro: 'jersey_usa_retro' },
  'GB-ENG': { current: 'jersey_england_home' },
  'GB-SCT': { current: 'jersey_scotland' },
  'GB-WLS': { current: 'jersey_wales' },
  'GB-NIR': { current: 'jersey_northern_ireland' },
  IN: { current: 'jersey_india' },
  CO: { current: 'jersey_colombia', retro: 'jersey_colombia_retro' },
  MX: { current: 'jersey_mexico', retro: 'jersey_mexico_retro' },
  CL: { current: 'jersey_chile' },
  GR: { current: 'jersey_greece', retro: 'jersey_greece_retro' },
  PE: { current: 'jersey_peru', retro: 'jersey_peru_retro' },
  DE: { current: 'jersey_germany', retro: 'jersey_germany_retro' },
  PT: { current: 'jersey_portugal', retro: 'jersey_portugal_retro' },
  IT: { current: 'jersey_italy_home' },
  FR: { current: 'jersey_france_retro' },
  NL: { current: 'jersey_netherlands_retro' },
  UY: { current: 'jersey_uruguay' },
  MA: { current: 'jersey_morocco' },
  HR: { current: 'jersey_croatia' },
  JP: { current: 'jersey_japan' },
  NG: { current: 'jersey_nigeria' },
};
const UK_NATIONS = ['GB-ENG', 'GB-SCT', 'GB-WLS', 'GB-NIR'] as const;
const ERAS = ['current', 'alt', 'retro'] as const satisfies readonly FanKitEra[];

export interface FanKitSlot {
  key: string;
  kind: 'club' | 'nation' | 'classic';
  /** The shirt's country (ISO code, or GB-ENG and the like); null for a club. */
  code: string | null;
  /** The versions of this shirt; more than one: the buyer picks. */
  options: Array<{ era: FanKitEra; slug: string }>;
}

export interface FanKit {
  /** full: club and country. club / nation: only that one is known or drawn. classics: neither. */
  kind: 'full' | 'club' | 'nation' | 'classics';
  club: string | null;
  country: string | null;
  /** store_chest_claims key: once per club, or per country for a player without a club we draw. */
  claim: string;
  slots: FanKitSlot[];
}

const versions = (shirts: Shirts): FanKitSlot['options'] =>
  ERAS.flatMap((era) => (shirts[era] ? [{ era, slug: `avatar_${shirts[era]}` }] : []));
const each = (slot: Omit<FanKitSlot, 'options'>, shirts: Shirts): FanKitSlot[] =>
  versions(shirts).map((option) => ({ ...slot, key: `${slot.key}-${option.era}`, options: [option] }));

const own = <T>(record: Record<string, T>, key: string | null): T | null => (key !== null && Object.hasOwn(record, key) ? record[key]! : null);

/** The kit of a canonical club id and a country code. */
export function fanKitFor(clubId: string | null, countryCode: string | null): FanKit {
  const shirts = own(CLUBS, clubId);
  const uk = countryCode === 'GB';
  const home = uk ? null : own(NATIONS, countryCode);
  const club = shirts ? clubId : null;
  const country = uk || home ? countryCode : null;
  const clubSlot = { key: 'club', kind: 'club' as const, code: null };
  const nationSlot = { key: 'nation', kind: 'nation' as const, code: country };
  const nations: FanKitSlot[] = uk
    ? UK_NATIONS.map((code) => ({ key: code.toLowerCase(), kind: 'nation', code, options: versions({ current: NATIONS[code]!.current }) }))
    : [];

  if (shirts) {
    const claim = `fan_kit_club_${club}`;
    if (!country) return { kind: 'club', club, country, claim, slots: each(clubSlot, shirts) };
    return { kind: 'full', club, country, claim, slots: [{ ...clubSlot, options: versions(shirts) }, ...(home ? [{ ...nationSlot, options: versions(home) }] : nations)] };
  }
  if (country) return { kind: 'nation', club, country, claim: `fan_kit_nation_${country.toLowerCase()}`, slots: home ? each(nationSlot, home) : nations };
  return {
    kind: 'classics', club, country, claim: 'fan_kit_classics',
    slots: (['BR', 'AR'] as const).map((code) => ({ key: code.toLowerCase(), kind: 'classic', code, options: versions({ current: NATIONS[code]!.retro! }).map((o) => ({ ...o, era: 'retro' as const })) })),
  };
}

/** Every shirt any kit can hold (the catalogue must have them all: checked by a test). */
export const FAN_KIT_SHIRT_SLUGS: readonly string[] = [...new Set([...Object.values(CLUBS), ...Object.values(NATIONS)].flatMap((shirts) => versions(shirts).map((o) => o.slug)))];

/** A pick is the chosen version's slug of every slot that has several, joined in slot order. */
const PICK_JOIN = '+';
export const picksOf = (kit: FanKit): string[] =>
  kit.slots
    .filter((slot) => slot.options.length > 1)
    .reduce<string[][]>((all, slot) => all.flatMap((picked) => slot.options.map((o) => [...picked, o.slug])), [[]])
    .filter((picked) => picked.length > 0)
    .map((picked) => picked.join(PICK_JOIN));

/** The shirts a pick gives, in slot order; null when it isn't one of this kit's picks (or one is missing). */
export function shirtsOf(kit: FanKit, pick: string | null): string[] | null {
  const picked = pick ? pick.split(PICK_JOIN) : [];
  let next = 0;
  const shirts: string[] = [];
  for (const slot of kit.slots) {
    if (slot.options.length === 1) {
      shirts.push(slot.options[0]!.slug);
      continue;
    }
    const slug = picked[next++];
    if (!slug || !slot.options.some((o) => o.slug === slug)) return null;
    shirts.push(slug);
  }
  return next === picked.length ? shirts : null;
}

/** The buyer's club (canonical id) and country as their account says now (the club's free text through its aliases). */
export async function clubAndCountryInTx(tx: TransactionSql, userId: string): Promise<{ club: string | null; country: string | null }> {
  const [row] = await tx.unsafe<Array<{ club: string | null; country: string | null }>>(
    `SELECT a.club_id AS club, upper(btrim(u.country)) AS country
     FROM users u LEFT JOIN leaderboard_club_aliases a ON a.alias = lower(btrim(u.favorite_club))
     WHERE u.id = $1`,
    [userId]
  );
  return { club: row?.club ?? null, country: row?.country ?? null };
}

export async function fanKitOfUserInTx(tx: TransactionSql, userId: string | null): Promise<FanKit> {
  if (!userId) return fanKitFor(null, null);
  const { club, country } = await clubAndCountryInTx(tx, userId);
  return fanKitFor(club, country);
}

export interface FanKitStock {
  kit: FanKit;
  /** Every version of every shirt on sale, by slug. */
  shirts: Map<string, StoreProductRow>;
  celebration: StoreProductRow | null;
  cardAnimation: StoreProductRow | null;
  /** Of the products above, those the buyer holds. */
  owned: ReadonlySet<string>;
}

/**
 * One of these items for this buyer and kit: always the same one until they own it, so an offer never changes by
 * itself. When they own every one, that same draw (it is then paid as coins).
 */
export function drawFor(seed: string, rows: readonly StoreProductRow[], owned: ReadonlySet<string>): StoreProductRow | null {
  const free = rows.filter((row) => !owned.has(row.id));
  const score = (row: StoreProductRow) => createHash('sha256').update(`${seed}:${row.slug}`).digest('hex');
  return (free.length > 0 ? free : [...rows])
    .map((row) => ({ row, score: score(row) }))
    .sort((a, b) => (a.score < b.score ? -1 : 1))[0]?.row ?? null;
}

/** Everything a buyer's kit is made of, read in the caller's transaction. */
export async function fanKitStockInTx(tx: TransactionSql, userId: string | null): Promise<FanKitStock> {
  const kit = await fanKitOfUserInTx(tx, userId);
  const slugs = [...new Set(kit.slots.flatMap((slot) => slot.options.map((o) => o.slug)))];
  const shirts = await storeRepo.getProductsBySlugsInTx(tx, slugs);
  const extras = (await tx.unsafe<StoreProductRow[]>(
    `SELECT * FROM store_products
     WHERE type = 'cosmetic' AND is_active AND currency = 'coins' AND metadata->>'slot' IN ('celebration', 'card_animation')
       -- Never one of the Toxic Cards: that pack is its own thing to buy, and not everybody's taste.
       AND metadata->>'pack' IS NULL
     ORDER BY id`
  )).filter((row) => coinBuyable(itemMetaOf(row.metadata)));
  const held = userId ? await storeRepo.getInventoryQuantitiesInTx(tx, userId, [...shirts, ...extras].map((row) => row.id)) : new Map<string, number>();
  const owned = new Set(held.keys());
  const seed = `${userId ?? 'guest'}:${kit.claim}`;
  const draw = (slot: string) => drawFor(`${seed}:${slot}`, extras.filter((row) => (row.metadata as { slot?: unknown } | null)?.slot === slot), owned);
  return { kit, shirts: new Map(shirts.map((row) => [row.slug, row])), celebration: draw('celebration'), cardAnimation: draw('card_animation'), owned };
}
