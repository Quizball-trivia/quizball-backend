import { compact, countryKeys, normalizeAnswer, PARTICLES } from './name-text.js';

/** What is known of every club, or of every national team: tells a team's own name from a word of another one's. */
export interface TeamNames {
  /** Some team is called that, by any of its names. */
  holds(text: string): boolean;
  /** The teams called just that, or else with that name but for "FC" and the like, or else with such an alias. */
  of(text: string): readonly string[];
  /** Every team that goes by it, whether as its name or as an alias. */
  all(text: string): readonly string[];
  /** Only those with that own name. */
  named(text: string): readonly string[];
  /** Whoever says it means another team than `own`: it is that one's whole name, or what a better known one goes by. */
  another(text: string, own: ReadonlySet<string>): boolean;
  /** The teams with a name or alias at most `limit` slips from this key (no spaces), with how well known each is. */
  near?(key: string, limit: number): Array<{ eid: string; distance: number; fame: number }>;
  /** The teams with a name or alias that begins like this key and goes on. */
  startingWith?(key: string): Array<{ eid: string; fame: number }>;
  /** The teams with this word in their own name (no spaces, as in `near`). */
  withWord?(word: string): Array<{ eid: string; fame: number }>;
  fame?(eid: string): number;
  /** All of a name some team goes by that is at least so well known, not one word of a longer one. */
  whole?(text: string, leastFame: number): boolean;
  /** Every team at least so well known that has these whole words in its own name (in Georgian letters, which no own name has, in an alias). */
  sharing?(text: string, leastFame: number): readonly string[];
}

const words = (list: string): string[] => normalizeAnswer(list).split(' ');
/** Words a team is written with that say nothing of which team it is, in every script the names come in. */
const EMPTY = new Set([
  ...PARTICLES,
  ...words('fc cf sc sk ac afc cd cp sv fk nk bk jk ks sd ud rc rcd cs if ik ifk bsc vfb vfl tsv ssc as us ss of the du and und et ve'),
  ...words('football futbol futebol fussball calcio soccer club clube klub kulubu team men mens selecao seleccion equipe association'),
  ...words('фк фс ск клуб футбольный сборная команда'),
  ...words('φκ παε κλαμπ ομαδα εθνικη'),
  ...words('ფკ კლუბი კლუბ საფეხბურთო გუნდი ნაკრები ეროვნული'),
  ...words('نادي النادي منتخب فريق'),
]);
/** Part of a team's name, and yet nobody's alone. */
const EMPTY_ALONE = new Set(words('national nacional nazionale spor sport sports sportclub milli'));

/** What hundreds of clubs open with: "Club Atlético Vellmora" is Vellmora, and nobody means it by "Atlético". */
const CLUB_OF = /^clube? (?:(?:social|y|e|de|atletico|athletico|deportivo|desportivo|sport|sportivo) )+(?=\p{L}{3})/u;

/** "F.C." is "FC". */
const INITIALS = /(?<!\p{L})\p{L}(?: \p{L}(?!\p{L}))+/gu;

/** A team's name word by word, without those that say nothing; a Georgian word without its case ending ("რეალი", "რეალ"). */
export const teamWords = (name: string, articles = false): string[] => normalizeAnswer(name).replace(INITIALS, (letters) => letters.replace(/ /g, '')).replace(CLUB_OF, '').split(' ')
  .filter((word) => word && (!EMPTY.has(word) || (articles && PARTICLES.has(word))))
  .map((word) => (/^[ა-ჰ]{4,}$/u.test(word) ? word.replace(/ი$/u, '') : word));

/** How many words people say of a name: "1. FC Oddmere" and "S.L. Oddmere" are one. */
export const spokenWords = (name: string): number => { const all = teamWords(name); return all.filter((word) => word.replace(/\P{L}/gu, '').length >= 3).length || all.length; };

/** Without spaces. An alias keeps its article: "La Dalvia" is one club, "Dalvia" another. */
export const nameKey = (name: string): string => teamWords(name).join('');
export const aliasKey = (alias: string): string => teamWords(alias, true).join('');

/** A reserve, youth or women's side: another team than the club it belongs to. */
const SIDES = new Set([
  ...words('u15 u16 u17 u18 u19 u20 u21 u23 reserve reserves youth juvenil primavera amateure'),
  ...words('women womens woman ladies femenino femenina feminino feminina feminine feminin feminines frauen femminile kadin kadinlar putri wanita'),
  ...words('женщины женская женский молодежка дубль'), ...words('γυναικων γυναικες'), ...words('ქალები ქალთა'), ...words('سيدات للسيدات'),
]);
/** The same after a name; before one they are its initial ("B. Marvenal"). */
const SIDE_AFTER = new Set(words('b c ii iii 2 3'));
/** The text names such a side, and none of the names of the team it was read as does. */
export function isOtherSide(text: string, names: Iterable<string>): boolean {
  const sidesOf = (name: string): string[] => normalizeAnswer(name).replace(INITIALS, (letters) => letters.replace(/ /g, '')).split(' ').filter((word, i) => SIDES.has(word) || (i > 0 && SIDE_AFTER.has(word)));
  const typed = sidesOf(text);
  if (typed.length === 0 || typed.length === normalizeAnswer(text).split(' ').length) return false;
  const own = new Set([...names].flatMap(sidesOf));
  return typed.some((word) => !own.has(word));
}

/** Three letters, and not only words any team may have. */
export const tellsTeam = (words: readonly string[]): boolean => words.some((word) => !EMPTY_ALONE.has(word) && word.replace(/\P{L}/gu, '').length >= 3);

/** It means another team than `own`, or a country, which no word of a club's or of another country's name does. */
export function meansAnother(teams: readonly TeamNames[], text: string, own: ReadonlySet<string>): boolean {
  if (teams.some((names) => names.another(text, own))) return true;
  if (!countryKeys().has(compact(normalizeAnswer(text)))) return false;
  const holders = teams.flatMap((names) => names.of(text));
  return holders.length === 0 || holders.some((eid) => !own.has(eid));
}

const installed = new Map<string, { names: TeamNames; release: string }>();
let current: readonly TeamNames[] = [];

/** The clubs and the national teams of the newest release loaded in this process; none before the first load. */
export const currentTeamNames = (): readonly TeamNames[] => current;

/** The clubs alone; null while they are not loaded. */
export const clubNames = (): TeamNames | null => installed.get('club')?.names ?? null;

/** The text is a country, or a registered name or alias of a club or national team, however little known. Null while the clubs are not loaded: nobody can tell. */
export function isTeamName(text: string): boolean | null {
  if (countryKeys().has(compact(normalizeAnswer(text)))) return true;
  return installed.has('club') ? current.some((teams) => teams.all(text).length > 0) : null;
}

const CLUB_WORDS = [...EMPTY].filter((word) => word.length >= 2 && !PARTICLES.has(word));

/** Surely no team's name however it is spaced, nor with a club's letters stuck to it ("fcoddmere"). Never sure while the clubs are not loaded. */
export function isNoTeamName(text: string): boolean {
  const key = compact(normalizeAnswer(text));
  const bare = CLUB_WORDS.flatMap((word) => [...(key.startsWith(word) ? [key.slice(word.length)] : []), ...(key.endsWith(word) ? [key.slice(0, -word.length)] : [])]);
  return [text, key, ...bare.filter((rest) => rest.length >= 3)].every((form) => isTeamName(form) === false);
}

/** An older release (the loader takes only ids that sort by date) loaded later changes nothing: servers read alike whatever came first. */
export function installTeamNames(kind: string, names: TeamNames | null, release = ''): void {
  if (names && release && release < (installed.get(kind)?.release ?? '')) return;
  if (names) installed.set(kind, { names, release });
  else installed.delete(kind);
  current = [...installed].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, held]) => held.names);
}
