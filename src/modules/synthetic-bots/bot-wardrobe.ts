/**
 * What a roster player wears and brings: a kit with one story (its country or its club), the way people build theirs.
 * Pure: `scripts/dress-bots.ts` deals it once and stores it as ordinary owned and equipped items, so every screen reads
 * it like anyone's. Only items on sale for coins, never an earned one.
 */

export type WardrobeSlot = 'jersey' | 'shorts' | 'socks' | 'boots' | 'hair' | 'glasses' | 'facialHair' | 'frame' | 'stadium' | 'ball' | 'celebration' | 'tifo' | 'card_animation';
export type Rarity = 'starter' | 'common' | 'rare' | 'epic' | 'legendary';
export interface WardrobeItem { productId: string; slot: WardrobeSlot; item: string; rarity: Rarity | null }
export interface StickerOption { id: string; page: string; finish: 'base' | 'shiny' | 'extra' }
export interface WardrobeBot { country: string | null; /** Canonical club id (leaderboard clubs). */ clubId: string | null; elo: number }

/** The avatar's parts, as stored on the user. */
export type Outfit = Partial<Record<'skin' | 'jersey' | 'shorts' | 'socks' | 'boots' | 'hair' | 'glasses' | 'facialHair' | 'frame', string>>;
export interface Wardrobe {
  outfit: Outfit;
  stadium: string | null;
  cardAnimation: string | null;
  ball: string | null;
  celebration: string | null;
  tifo: string | null;
  sticker: string | null;
  /** The store products behind it. */
  productIds: string[];
}

interface Story { jerseys?: string[]; frames?: string[]; stadiums?: string[]; tifos?: string[]; hair?: string[]; boots?: string[]; balls?: string[]; celebrations?: string[]; page?: string }

const COUNTRY_STORY: Readonly<Record<string, Story>> = {
  GE: { jerseys: ['jersey_georgia_retro', 'jersey_dinamo_tbilisi', 'jersey_mimino'], frames: ['frame_georgia', 'frame_kit_georgia'], stadiums: ['tbilisi'], page: 'GEO' },
  ES: { jerseys: ['jersey_spain'], frames: ['frame_spain', 'frame_kit_spain'], stadiums: ['madrid', 'barcelona'], hair: ['hair_ramos'], boots: ['boots_teen_pink_24'], page: 'ESP' },
  BR: { jerseys: ['jersey_brazil_retro'], frames: ['frame_brazil', 'frame_kit_brazil'], hair: ['hair_ronaldinho', 'hair_neymar_mohawk', 'hair_ronaldo_brazil'], boots: ['boots_golden_samba', 'boots_phenomenon_98', 'boots_third_star_70', 'boots_coral_dream_22', 'boots_kite_flyer_25'], balls: ['ribbons14', 'goldribbons14'], celebrations: ['samba'], page: 'BRA' },
  TR: { frames: ['frame_turkey', 'frame_kit_turkey'], stadiums: ['istanbul'], page: 'TUR' },
  AR: { jerseys: ['jersey_argentina_retro'], frames: ['frame_argentina', 'frame_kit_argentina'], stadiums: ['buenosaires'], boots: ['boots_golden_night_22', 'boots_century_goal_86'], balls: ['triads78', 'waves22', 'goldwaves22'], page: 'ARG' },
  GB: { jerseys: ['jersey_england_home', 'jersey_england_away'], frames: ['frame_england'], stadiums: ['london'], hair: ['hair_beckham_mohawk'], boots: ['boots_champagne_02', 'boots_golden_year_24'], balls: ['amber66'], page: 'ENG' },
  DE: { jerseys: ['jersey_germany_retro'], stadiums: ['munich', 'dortmund'], balls: ['white74', 'propeller06', 'wings24'], page: 'GER' },
  CO: { frames: ['frame_kit_colombia'], hair: ['hair_valderrama'] },
  CL: { frames: ['frame_kit_chile'] },
  PE: { frames: ['frame_kit_peru'] },
  MX: { jerseys: ['jersey_mexico'], frames: ['frame_mexico', 'frame_kit_mexico'], stadiums: ['mexico'], balls: ['aztec86', 'flow26'], page: 'MEX' },
  UY: { jerseys: ['jersey_uruguay'], frames: ['frame_kit_uruguay', 'frame_world'] },
  FR: { jerseys: ['jersey_france_retro'], frames: ['frame_france'], stadiums: ['paris', 'marseille'], hair: ['hair_zidane'], boots: ['boots_copper_hat_trick_22', 'boots_golden_farewell_06'], balls: ['tricolour98', 'streaks16'], page: 'FRA' },
  PT: { jerseys: ['jersey_portugal'], frames: ['frame_kit_portugal'], stadiums: ['lisbon'], hair: ['hair_ronaldo_goat'], boots: ['boots_teal_pride_18'], balls: ['silversweep04'], celebrations: ['siu'] },
  IT: { jerseys: ['jersey_italy_home', 'jersey_italy_away', 'jersey_italy_third'], frames: ['frame_kit_italy'], stadiums: ['milan'], hair: ['hair_baggio'], balls: ['lions90'] },
  GR: { frames: ['frame_greece'], stadiums: ['piraeus'], page: 'GRE' },
  US: { balls: ['orbits94', 'flow26'] },
  NG: { jerseys: ['jersey_nigeria'] },
  JP: { jerseys: ['jersey_japan'], balls: ['flame02'] },
  MA: { jerseys: ['jersey_morocco'] },
  HR: { jerseys: ['jersey_croatia'] },
  NL: { jerseys: ['jersey_netherlands_retro'], hair: ['hair_gullit'], balls: ['silverstream00'] },
  RU: { balls: ['pixels18'], page: 'RUS' },
};

const CLUB_STORY: Readonly<Record<string, Story>> = {
  'real-madrid-cf': { jerseys: ['jersey_real'], stadiums: ['madrid'], hair: ['hair_ramos', 'hair_ronaldo_goat'], boots: ['boots_madrid_debut_09', 'boots_kite_flyer_25', 'boots_golden_year_24'], celebrations: ['siu'] },
  'fc-barcelona': { jerseys: ['jersey_barcelona'], stadiums: ['barcelona'], tifos: ['twelfth-man'], hair: ['hair_ronaldinho'], boots: ['boots_white_magic_05', 'boots_teen_pink_24'] },
  'atletico-de-madrid': { jerseys: ['jersey_atletico_madrid'] },
  arsenal: { jerseys: ['jersey_arsenal'], stadiums: ['london'], boots: ['boots_unbeaten_red_04'] },
  chelsea: { jerseys: ['jersey_chelsea'], stadiums: ['london'] },
  'tottenham-hotspur': { jerseys: ['jersey_tottenham'], stadiums: ['london'] },
  liverpool: { jerseys: ['jersey_liverpool'], tifos: ['scarf-wall'], boots: ['boots_mint_record_18'] },
  'manchester-united': { jerseys: ['jersey_man_united'], hair: ['hair_beckham_mohawk', 'hair_ronaldo_goat'] },
  'manchester-city': { jerseys: ['jersey_man_city'], hair: ['hair_haaland'], boots: ['boots_treble_volt_23'], celebrations: ['zen'] },
  'newcastle-united': { jerseys: ['jersey_newcastle'] },
  celtic: { jerseys: ['jersey_celtic'], tifos: ['hoops', 'lions-cup'] },
  galatasaray: { jerseys: ['jersey_galatasaray'], stadiums: ['istanbul'], tifos: ['inferno', 'boxer-victory'] },
  fenerbahce: { jerseys: ['jersey_fenerbahce'], stadiums: ['istanbul'] },
  'boca-juniors': { jerseys: ['jersey_boca_juniors'], stadiums: ['buenosaires'] },
  'river-plate': { jerseys: ['jersey_river_plate'] },
  'paris-saint-germain': { jerseys: ['jersey_psg_retro'], stadiums: ['paris'], tifos: ['power-hero'], hair: ['hair_neymar_mohawk'], boots: ['boots_copper_hat_trick_22'] },
  'olympique-de-marseille': { jerseys: ['jersey_marseille'], stadiums: ['marseille'] },
  'fc-bayern-munich': { jerseys: ['jersey_bayern'], stadiums: ['munich'] },
  'borussia-dortmund': { jerseys: ['jersey_dortmund'], stadiums: ['dortmund'], tifos: ['lookout'], hair: ['hair_haaland'] },
  'ac-milan': { jerseys: ['jersey_milan'], stadiums: ['milan'], tifos: ['devil-reveal', 'matrix-save'], hair: ['hair_gullit'] },
  'inter-milan': { jerseys: ['jersey_inter'], stadiums: ['milan'], hair: ['hair_ronaldo_brazil'] },
  juventus: { jerseys: ['jersey_juve'], hair: ['hair_zidane', 'hair_baggio'] },
  'as-roma': { jerseys: ['jersey_roma'] },
  'ssc-napoli': { jerseys: ['jersey_napoli'], hair: ['hair_hamsik'] },
  'afc-ajax': { jerseys: ['jersey_ajax'] },
  'sl-benfica': { jerseys: ['jersey_benfica'], stadiums: ['lisbon'] },
  'sporting-cp': { jerseys: ['jersey_sporting'], stadiums: ['lisbon'] },
  'fc-porto': { jerseys: ['jersey_porto'] },
  'fc-dinamo-tbilisi': { jerseys: ['jersey_dinamo_tbilisi'], frames: ['frame_georgia'], stadiums: ['tbilisi'] },
};

/** Shirts of nobody in particular, for a bot whose country and club have none in the shop. */
const NEUTRAL: Story = { jerseys: ['jersey_neon_training', 'jersey_street_football', 'jersey_gold_champion', 'jersey_retro_keeper'] };
/**
 * Grounds anyone might pick (the famous ones, the epics a mid-table wardrobe can reach among them). Never the Local
 * ground: it is the screens' default, so a bot that bought it would look like one that has none.
 */
const NEUTRAL_STADIUMS = ['desert', 'london', 'madrid', 'milan', 'munich', 'paris'];
const NEUTRAL_FRAMES = ['frame_chalk', 'frame_kickabout', 'frame_world'];
const FREE = {
  skins: ['skin_male_white', 'skin_male_white_alt', 'skin_male_dark', 'skin_male_dark_alt'],
  jerseys: ['jersey_green', 'jersey_blue', 'jersey_yellow', 'jersey_red', 'jersey_violet', 'jersey_pink'],
  shorts: ['shorts_navy', 'shorts_white', 'shorts_black'],
  socks: ['socks_white', 'socks_navy', 'socks_black'],
} as const;
/** Hair that is nobody's: most of the roster; a star's or a wild one is the exception. */
const PLAIN_HAIR = ['hair_side_part', 'hair_wave', 'hair_buzz', 'hair_messy_fringe', 'hair_curly_crop', 'hair_short_twists', 'hair_spiky', 'hair_side_shave', 'hair_cornrows', 'hair_mullet', 'hair_ponytail'];

const RARITIES: readonly Rarity[] = ['starter', 'common', 'rare', 'epic', 'legendary'];

/**
 * How far a wardrobe has come at an Elo: the chance of something in each slot, how the rarities are weighted
 * (starter, common, rare, epic, legendary) and how many epic-or-better pieces there are at most (shirts apart: every
 * shop shirt costs the same).
 */
interface Band { below: number; kit: number; hair: number; boots: number; frame: number; stadium: number; item: number; move: number; sticker: number; weights: readonly [number, number, number, number, number]; showpieces: number }
const BANDS: readonly Band[] = [
  { below: 850, kit: 0.45, hair: 0.3, boots: 0.25, frame: 0.25, stadium: 0.3, item: 0.3, move: 0.1, sticker: 0.05, weights: [5, 4, 1, 0, 0], showpieces: 0 },
  { below: 1000, kit: 0.75, hair: 0.45, boots: 0.5, frame: 0.5, stadium: 0.5, item: 0.5, move: 0.3, sticker: 0.1, weights: [2, 4, 3, 1, 0], showpieces: 1 },
  { below: 1200, kit: 0.9, hair: 0.55, boots: 0.7, frame: 0.7, stadium: 0.7, item: 0.65, move: 0.45, sticker: 0.2, weights: [1, 3, 4, 3, 0.5], showpieces: 2 },
  { below: 1425, kit: 0.95, hair: 0.65, boots: 0.85, frame: 0.8, stadium: 0.85, item: 0.8, move: 0.6, sticker: 0.4, weights: [0, 1, 4, 5, 2], showpieces: 3 },
  { below: Infinity, kit: 1, hair: 0.65, boots: 1, frame: 0.9, stadium: 0.97, item: 0.9, move: 0.75, sticker: 0.6, weights: [0, 0, 2, 5, 5], showpieces: 5 },
];
/** Among the best, some keep it classic: the shirt, good boots and nothing else. */
const CLASSIC_FROM = 1425;
const CLASSIC_SHARE = 0.3;
const COUNTRY_SHARE = 0.6;
/** How often a slot takes the piece that fits the story when it can. */
const STORY_SHARE = 0.75;
const STAR_HAIR_SHARE = 0.25;

const pick = <T>(list: readonly T[], random: () => number): T => list[Math.min(list.length - 1, Math.floor(random() * list.length))]!;

export function dressBot(bot: WardrobeBot, shop: readonly WardrobeItem[], stickers: readonly StickerOption[], random: () => number): Wardrobe {
  const band = BANDS.find((b) => bot.elo < b.below)!;
  const country = COUNTRY_STORY[bot.country ?? ''];
  const club = CLUB_STORY[bot.clubId ?? ''];
  // One story for the whole outfit: the country's or the club's, whichever the shop has a shirt for.
  const stories = [country, club].filter((s): s is Story => Boolean(s?.jerseys));
  const story = stories.length === 2 ? (random() < COUNTRY_SHARE ? country! : club!) : stories[0] ?? { ...country, ...NEUTRAL };
  const classic = bot.elo >= CLASSIC_FROM && random() < CLASSIC_SHARE;

  const bought: WardrobeItem[] = [];
  let showpieces = classic ? 1 : band.showpieces;
  const isShowpiece = (i: WardrobeItem) => i.slot !== 'jersey' && (i.rarity === 'epic' || i.rarity === 'legendary');
  const affordable = (slot: WardrobeSlot) => shop.filter((i) => i.slot === slot && band.weights[RARITIES.indexOf(i.rarity ?? 'common')]! > 0 && (showpieces > 0 || !isShowpiece(i)));
  const take = (item: WardrobeItem | undefined): string | null => {
    if (!item) return null;
    bought.push(item);
    if (isShowpiece(item)) showpieces -= 1;
    return item.item;
  };
  /** The story's piece when there is one within reach, else one by rarity (of `neutral` when given: nobody supports a country by accident). */
  const choose = (slot: WardrobeSlot, chance: number, fitting: readonly string[] | undefined, neutral?: readonly string[]): string | null => {
    if (random() >= chance) return null;
    const within = affordable(slot);
    const fits = within.filter((i) => fitting?.includes(i.item));
    if (fits.length > 0 && random() < STORY_SHARE) return take(pick(fits, random));
    const options = neutral ? within.filter((i) => neutral.includes(i.item)) : within;
    if (options.length === 0) return null;
    const weight = (i: WardrobeItem) => band.weights[RARITIES.indexOf(i.rarity ?? 'common')]! / options.filter((o) => o.rarity === i.rarity).length;
    let roll = random() * options.reduce((sum, i) => sum + weight(i), 0);
    return take(options.find((i) => (roll -= weight(i)) < 0) ?? options[options.length - 1]);
  };
  const named = (slot: WardrobeSlot, ids: readonly string[]) => shop.filter((i) => i.slot === slot && ids.includes(i.item));

  // The shirt first (everyone can save up for the one they love), then the pieces people notice most.
  const shirts = named('jersey', story.jerseys ?? []);
  const shirt = random() < band.kit && shirts.length > 0 ? take(pick(shirts, random)) : null;
  const off = classic ? 0 : 1;
  const stadium = choose('stadium', band.stadium * off, story.stadiums ?? country?.stadiums ?? club?.stadiums, NEUTRAL_STADIUMS);
  const boots = choose('boots', band.boots, story.boots);
  const frame = choose('frame', band.frame * off, story.frames ?? country?.frames, NEUTRAL_FRAMES);
  const cardAnimation = choose('card_animation', band.move * off, undefined);
  const ball = choose('ball', band.item * off, story.balls);
  const tifo = choose('tifo', band.item * off, story.tifos);
  const celebration = choose('celebration', band.item * off, story.celebrations);
  const stars = named('hair', story.hair ?? []);
  const plain = named('hair', PLAIN_HAIR);
  const hair = random() >= band.hair ? null
    : stars.length > 0 && random() < STAR_HAIR_SHARE ? take(pick(stars, random)) : plain.length > 0 ? take(pick(plain, random)) : null;
  const beard = random() < 0.15 * off ? named('facialHair', shop.map((i) => i.item)) : [];
  const facialHair = beard.length > 0 ? take(pick(beard, random)) : null;
  const shades = random() < 0.08 * off ? named('glasses', shop.map((i) => i.item)) : [];
  const glasses = shades.length > 0 ? take(pick(shades, random)) : null;

  // The team's own shorts and socks follow the shirt; some mix in a plain pair.
  const skinRoll = random();
  const outfit: Outfit = {
    skin: FREE.skins[skinRoll < 0.45 ? 0 : skinRoll < 0.65 ? 1 : skinRoll < 0.85 ? 2 : 3],
    jersey: shirt ?? pick(FREE.jerseys, random),
    hair: hair ?? 'hair_boy_basic',
    shorts: random() < 0.75 ? 'shorts_team' : pick(FREE.shorts, random),
    socks: random() < 0.75 ? 'socks_team' : pick(FREE.socks, random),
    boots: boots ?? 'boots_black',
    ...(frame ? { frame } : {}), ...(facialHair ? { facialHair } : {}), ...(glasses ? { glasses } : {}),
  };

  const page = country?.page;
  const album = stickers.filter((s) => s.finish !== 'extra' && (bot.elo >= CLASSIC_FROM || s.finish === 'base'));
  const ours = album.filter((s) => s.page === page);
  const sticker = album.length > 0 && random() < band.sticker ? pick(ours.length > 0 && random() < STORY_SHARE ? ours : album, random).id : null;
  return { outfit, stadium, cardAnimation, ball, celebration, tifo, sticker, productIds: bought.map((i) => i.productId) };
}
