/**
 * The countries a board can ask for, and how a footballer's first nationality is written for each of them (Transfermarkt's
 * names, and Wikidata's for the older ones). A country that is no more, or one that holds several national teams
 * ("United Kingdom"), contradicts none of those it may mean.
 */
const WRITTEN: Readonly<Record<string, readonly string[]>> = {
  ar: ['argentina'], at: ['austria'], be: ['belgium'], br: ['brazil'], ch: ['switzerland'], ci: ['cote d\'ivoire', 'ivory coast'], cl: ['chile'], cm: ['cameroon'],
  co: ['colombia'], de: ['germany', 'west germany', 'east germany'], dk: ['denmark', 'kingdom of denmark'], dz: ['algeria'], es: ['spain'], fr: ['france', 'guadeloupe', 'martinique', 'french guiana', 'reunion'],
  'gb-eng': ['england', 'united kingdom'], 'gb-sct': ['scotland', 'united kingdom'], 'gb-wls': ['wales', 'united kingdom'], ge: ['georgia', 'soviet union'], gh: ['ghana'], gr: ['greece'],
  hr: ['croatia', 'yugoslavia'], ie: ['ireland', 'republic of ireland'], it: ['italy'], jp: ['japan'], ma: ['morocco'], ml: ['mali'], mx: ['mexico'], ng: ['nigeria'],
  nl: ['netherlands', 'kingdom of the netherlands'], no: ['norway'], pl: ['poland'], pt: ['portugal'], rs: ['serbia', 'yugoslavia', 'serbia and montenegro'], se: ['sweden'], sn: ['senegal'],
  tr: ['turkey', 'turkiye'], ua: ['ukraine', 'soviet union'], us: ['united states'], uy: ['uruguay'],
};
/** The older boards name a country by its English name. */
const BY_NAME: Readonly<Record<string, string>> = {
  belgium: 'be', chile: 'cl', colombia: 'co', 'cote-d-ivoire': 'ci', croatia: 'hr', georgia: 'ge', morocco: 'ma', nigeria: 'ng', serbia: 'rs', 't-rkiye': 'tr', turkey: 'tr', 'united-states': 'us', uruguay: 'uy',
};

/**
 * Whether a footballer who counts for this country clue is first of all somebody else's: a second passport makes the typed
 * answer right, but nobody would name him. Such a one is not shown, offered or played by the computer. `country`: the
 * clue's entity, as `country:es` or `country-serbia`. Where either side is not known, no.
 */
export function firstOfAnother(country: string | null, nationality: string | null): boolean {
  if (!country || !nationality) return false;
  const code = country.startsWith('country:') ? country.slice(8) : BY_NAME[country.replace(/^country-/, '')];
  const written = code ? WRITTEN[code] : undefined;
  return written !== undefined && !written.includes(nationality.normalize('NFD').replace(/\p{M}/gu, '').replace(/’/g, "'").trim().toLowerCase());
}
