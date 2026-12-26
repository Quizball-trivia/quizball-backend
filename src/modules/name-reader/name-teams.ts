import { normalizeAnswer, PARTICLES } from './name-text.js';

/** What is known of every club, or of every national team: tells a team's own name from a word of another one's. */
export interface TeamNames {
  /** Some team is called that, by any of its names. */
  holds(text: string): boolean;
  /** It is all of a team's own name ("Vellmora" of "FC Vellmora"), not a word of it. */
  named(text: string): boolean;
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
export const teamWords = (name: string): string[] => normalizeAnswer(name).replace(INITIALS, (letters) => letters.replace(/ /g, '')).replace(CLUB_OF, '').split(' ').filter((word) => word && !EMPTY.has(word))
  .map((word) => (/^[ა-ჰ]{4,}$/u.test(word) ? word.replace(/ი$/u, '') : word));

/** Three letters, and not only words any team may have. */
export const tellsTeam = (words: readonly string[]): boolean => words.some((word) => !EMPTY_ALONE.has(word) && word.replace(/\P{L}/gu, '').length >= 3);

const installed = new Map<string, TeamNames>();
let current: readonly TeamNames[] = [];

/** The clubs and the national teams loaded in this process; none before the first load. */
export const currentTeamNames = (): readonly TeamNames[] => current;

export function installTeamNames(kind: string, names: TeamNames | null): void {
  if (names) installed.set(kind, names);
  else installed.delete(kind);
  current = [...installed.values()];
}
