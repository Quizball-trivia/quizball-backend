import { randomBytes } from 'node:crypto';
import type { sql } from '../../db/index.js';
import { normalizeAnswer, samePlayer } from '../pistas/pistas.normalize.js';
import { canonical, parseDayFile, repeatedPlayers } from '../pistas/pistas.seed.js';
import type { PistasDayRow, PistasDifficulty, StoredRound } from '../pistas/pistas.types.js';
import { careers, withoutNamesakes, type Career } from './harness.days.careers.js';
import { answerSet, clues, factsInUse, foldText, footballers, mergeClubs, newestRelease, pacer, type Clue, type Footballer, type Held } from './harness.days.facts.js';
import { storedRound, takenPlayers, type CheckedRound, type LocalizedRound } from './harness.days.js';
import { chipTexts } from './harness.days.languages.js';
import { claimIs, STRICT, TROPHIES, type Kind, type Topic } from './harness.days.oddone.js';
import type { OwnGame } from './harness.days.own.js';
import { clubCore, clubNames, countryOf, holds, LEAGUES, refName } from './harness.days.places.js';
import type { Plan, Swap } from './harness.days.remake.js';
import { listInUse } from './harness.lists.js';

// Stored Who Am I? days: ten footballers, each told in ten clues. A stored clue is a sentence with a kind and a picture; the
// pages it came from are not kept with it. So only these can be held against today's facts:
//
//   decade     by his date of birth, when his page and his record have the same one
//   confed     by the national teams on his page, and his nationality
//   position   only whether he is a goalkeeper
//   fact       where the sentence says in plain words that he played for or joined a club, played in a league, won one of twelve
//              trophies or won so many caps in all (a sentence with anything else in it is unsure). A "no" needs the two proofs every maker asks for (claimIs): his career rules it
//              out, and his page does not mention it.
//
// Everything else (his foot, fees, dates, stories) is counted, never taken for right. And first of all he has to be found: by
// his name, and by two clubs or countries of his page that the clues name too. A namesake would make every clue look wrong.
//
// A round with a mistake leaves its day, and the next ready one of the same difficulty takes its place. The others stay.

type Db = typeof sql;
type Row = { day: string; content: object };
type Thing = Pick<Topic, 'key' | 'refs' | 'players' | 'names'>;
type Stored = StoredRound['clues'][number];

export interface Known { topics: Record<Kind, readonly Thing[]>; squads: ReadonlyMap<string, ReadonlySet<string>> }
export interface Man { id: string; name: string; career: Career; nationality: string | null; keeper: boolean | null }

const CONFED: Readonly<Record<string, string>> = {
  UEFA: 'albania andorra armenia austria azerbaijan belarus belgium bosnia and herzegovina bulgaria croatia cyprus czech republic czechia denmark england estonia faroe islands finland france georgia germany gibraltar greece hungary iceland ireland republic of ireland northern ireland israel italy kazakhstan kosovo latvia liechtenstein lithuania luxembourg malta moldova montenegro netherlands north macedonia macedonia norway poland portugal romania russia san marino scotland serbia slovakia slovenia spain sweden switzerland turkey turkiye ukraine wales soviet union yugoslavia fr yugoslavia serbia and montenegro czechoslovakia west germany east germany cis',
  CONMEBOL: 'argentina bolivia brazil chile colombia ecuador paraguay peru uruguay venezuela',
  CONCACAF: 'canada costa rica cuba curacao dominican republic el salvador guatemala guyana haiti honduras jamaica mexico nicaragua panama puerto rico suriname trinidad and tobago united states usa bermuda martinique guadeloupe',
  CAF: 'algeria angola benin botswana burkina faso burundi cameroon cape verde central african republic chad comoros congo dr congo zaire egypt equatorial guinea eritrea ethiopia gabon gambia ghana guinea guinea bissau ivory coast cote d ivoire kenya liberia libya madagascar malawi mali mauritania mauritius morocco mozambique namibia niger nigeria rwanda senegal sierra leone somalia south africa sudan tanzania togo tunisia uganda zambia zimbabwe',
  AFC: 'afghanistan bahrain bangladesh china china pr hong kong india indonesia iran iraq japan jordan south korea korea republic north korea kuwait lebanon malaysia oman pakistan palestine philippines qatar saudi arabia singapore syria tajikistan thailand turkmenistan united arab emirates uzbekistan vietnam yemen',
};
/** These changed confederation, or are told either way. */
const EITHER = new Set(['australia', 'israel', 'kazakhstan', 'new zealand', 'guyana', 'suriname']);
/** Pure: the confederation of a country, or null when it is not surely one. */
export function confedOf(country: string): string | null {
  const name = foldText(country);
  if (EITHER.has(name) || !name) return null;
  // A name inside a longer one ("Guinea", "Equatorial Guinea") stands in the same list, and no name in two.
  const found = Object.keys(CONFED).filter((c) => holds(CONFED[c]!, name));
  return found.length === 1 ? found[0]! : null;
}

/** true: the facts say so too. false: they rule it out, in words. null: nothing sure can be said, or it was not asked. */
export interface Word { is: boolean | null; why: string }
const unsure: Word = { is: null, why: '' };
const word = (is: boolean | null, why: string): Word => (is === null ? unsure : { is, why: is ? '' : why });

/** Another part than the footballer's, or something that did not happen: such a sentence is left alone. */
const NOT_AS_PLAYER = /\b(coach|coached|coaching|manage[drs]?|manager|managing|assistant|director|president|scout|academy|youth|youngster|junior|reserves?|b team|under-?\d+|u-?\d+|trial|trials|women|never|not|nearly|almost|refused|rejected|turned down|instead|agreed|supported|fan|legends|charity|friendly|testimonial|would|could|should|father|brother|son|uncle|cousin|twin)\b/i;
const PLAYED_FOR = /(?:^| )i (?:also |later |then |first |briefly |once )?(?:played(?: my \w+ football)? for|joined|rejoined|signed for|captained|moved to|was loaned to|made my (?:senior |professional |league |first team )?debut for)$/;
/** What may follow a club's name when the name ends there: "Barcelona Guayaquil" is another club. */
const ENDS = new Set('and in from before where until with on at between for when after while during aged then but twice making winning scoring helping or to by through alongside under because wearing'.split(' '));
const NUMBERS = 'the my one two three four five six seven eight nine ten eleven twelve both several many first second third fourth fifth and consecutive successive straight back-to-back unbeaten uefa'.split(' ');
/** What may stand between "I won" and the trophy: a list of what he won, and with whom. Any other word begins another story. */
const IN_A_LIST = new Set([...NUMBERS, ...'a an in with at on of under all to then also title titles league cup cups times twice double treble edition row club loan style trophy trophies'.split(' ')]);
const NOT_A_TITLE = /\b(award|awards|player of|goal of|golden|boot|best|final|semi-final|match|matches|game|scorer|scorers|top-scor|promotion|promoted|monthly|named|voted|runner|runners|lost|penalt|record|qualif|youth|under-?\d+)/i;
const LEAGUE_NAMES: ReadonlyArray<[RegExp, string]> = [[/\bpremier league\b/i, 'gb-eng'], [/\bla liga\b/i, 'es'], [/\bserie a\b/i, 'it'], [/\bbundesliga\b/i, 'de'], [/\bligue 1\b/i, 'fr'], [/\bprimeira liga\b/i, 'pt'], [/\bs[uü]per lig\b/i, 'tr'], [/\beredivisie\b/i, 'nl']];
/** Caps are counted a little differently from page to page: a few apart prove nothing. */
const CAPS_APART = 5;

/** Pure: the clubs a sentence says he played for or joined, by the name he is told of. */
export function clubsSaid(clause: string, clubs: readonly Thing[]): Thing[] {
  if (NOT_AS_PLAYER.test(clause)) return [];
  const text = ` ${clubCore(clause)} `;
  return clubs.filter((c) => c.names.some((n) => {
    for (let at = text.indexOf(` ${n} `); at >= 0; at = text.indexOf(` ${n} `, at + 1)) {
      const next = text.slice(at + n.length + 2).split(' ')[0]!;
      if (PLAYED_FOR.test(text.slice(0, at)) && (next === '' || /^\d+$/.test(next) || ENDS.has(next))) return true;
    }
    return false;
  }));
}

/** Pure: the trophies a sentence says he won himself. */
export function trophiesSaid(clause: string): string[] {
  if (NOT_AS_PLAYER.test(clause) || NOT_A_TITLE.test(clause)) return [];
  const won = /\bI(?:'ve| have| also| later| then| twice| even)* won\b/i.exec(clause);
  if (!won) return [];
  return Object.entries(TROPHIES).flatMap(([ref, t]) => {
    const found = t.page.exec(clause);
    if (!found || found.index < won.index) return [];
    // "The Russian Premier League", "the AFC Champions League": another competition with the same name.
    const before = clause.slice(0, found.index).trim().split(/[\s,(]+/).at(-1)!.toLowerCase();
    const between = clause.slice(won.index + won[0].length, found.index).split(/[^\p{L}'-]+/u).filter(Boolean);
    if (between.some((w) => /^\p{Ll}/u.test(w) && !IN_A_LIST.has(w))) return [];
    return before === 'won' || NUMBERS.includes(before) || /^[\d–/-]+$/.test(before) ? [ref] : [];
  });
}

/** Pure: how many caps a sentence gives him in all, for which country, and whether it says "more than". With one word more it may tell of a year, a spell or a milestone. */
export function capsSaid(clause: string): { n: number; least: boolean; country: string | null } | null {
  if (NOT_AS_PLAYER.test(clause)) return null;
  const found = /^\s*I(?:'ve| have)? (?:won|earned|collected|made|have|got|finished with|retired with|ended with) (more than |over |at least )?(\d{1,3}) (?:senior |full |international )*caps(?: for (?:the )?(\p{Lu}[\p{L}'-]*(?: (?:and |of )?\p{Lu}[\p{L}'-]*)*))?[.!]?\s*$/u.exec(clause);
  return found ? { n: Number(found[2]), least: !!found[1], country: found[3]?.trim() ?? null } : null;
}

function capsWord({ n, least, country }: NonNullable<ReturnType<typeof capsSaid>>, man: Man): Word {
  const teams = man.career.nations.filter((t) => t.caps > 0 && (country === null || foldText(t.name) === foldText(country)));
  if (teams.length !== 1 || !man.career.whole) return unsure;
  const { caps, to, name } = teams[0]!;
  const why = `the clue says ${least ? 'more than ' : ''}${n} caps, and his page has ${caps} for ${name}`;
  if (caps > n + CAPS_APART) return least ? word(true, '') : word(false, why);
  // He may have played since his page was read.
  if (caps < n - CAPS_APART) return to === 9999 ? unsure : word(false, why);
  return least ? (caps >= n ? word(true, '') : unsure) : caps === n ? word(true, '') : unsure;
}

/** Sentences, and their halves: what stands before a semicolon says nothing about what stands after it. */
const clausesOf = (text: string): string[] => text.split(/(?<=[.!?])\s+(?=[A-ZÀ-Þ"“])|;\s*/).filter(Boolean);
const LABEL: Record<Kind, string> = { clubs: 'played for', leagues: 'played league football in', trophies: 'won' };

/** Pure: what the facts say of one clue. A sentence that says several things is wrong as soon as one of them is. */
export function clueWord(clue: Pick<Stored, 'kind' | 'icon'> & { text: { en: string } }, man: Man, known: Known): Word {
  const { career } = man;
  if (clue.kind === 'decade') {
    if (!career.born || !/^\d{4}$/.test(clue.icon ?? '')) return unsure;
    return word(Math.floor(Number(career.born.slice(0, 4)) / 10) * 10 === Number(clue.icon), `the clue says born in the ${clue.icon}s, and he was born in ${career.born.slice(0, 4)}`);
  }
  if (clue.kind === 'confed') {
    const lands = [...career.nations.filter((n) => n.caps > 0).map((n) => n.name), ...(man.nationality ? [man.nationality] : [])];
    const all = lands.map(confedOf);
    if (all.includes(clue.icon)) return word(true, '');
    return career.whole && all.length > 0 && !all.includes(null) && Object.hasOwn(CONFED, clue.icon ?? '') ? word(false, `the clue says ${clue.icon}, and he plays for ${[...new Set(lands)].join(' and ')}`) : unsure;
  }
  if (clue.kind === 'position') {
    if (man.keeper === null) return unsure;
    const says = clue.icon === 'GK';
    return says === man.keeper ? word(says ? true : null, '') : word(false, says ? 'the clue says he is a goalkeeper, and he is none' : 'he is a goalkeeper, and the clue says otherwise');
  }
  if (clue.kind !== 'fact') return unsure;
  const clauses = clausesOf(clue.text.en);
  const words = clauses.flatMap((clause): Word[] => {
    const said = (kind: Kind, t: Thing | undefined): Word[] => {
      if (!t) return [];
      const is = claimIs(kind, t, man.id, career, known.squads);
      return [word(is, `the clue says he ${LABEL[kind]} ${kind === 'trophies' ? `the ${TROPHIES[t.key]!.name}` : kind === 'leagues' ? LEAGUE_WORD[t.key] ?? t.key : t.names[0]}, and his career page rules it out`)];
    };
    const league = NOT_AS_PLAYER.test(clause) ? undefined : /\bI (?:also |later |then )?(?:played|scored) in (?:the |Spain's |Italy's |England's |Germany's |France's )?(.{3,20})/i.exec(clause)?.[1];
    // What stands beside it can say when that was.
    const caps = clauses.length === 1 ? capsSaid(clause) : null;
    return [
      ...clubsSaid(clause, known.topics.clubs).flatMap((c) => said('clubs', c)),
      ...trophiesSaid(clause).flatMap((ref) => said('trophies', known.topics.trophies.find((t) => t.key === ref))),
      ...LEAGUE_NAMES.filter(([name]) => league !== undefined && name.exec(league)?.index === 0).flatMap(([, country]) => said('leagues', known.topics.leagues.find((t) => t.key === country))),
      ...(caps ? [capsWord(caps, man)] : []),
    ];
  });
  return words.find((w) => w.is === false) ?? (words.length > 0 && words.every((w) => w.is === true) ? words[0]! : unsure);
}
const LEAGUE_WORD: Readonly<Record<string, string>> = { 'gb-eng': 'England', es: 'Spain', it: 'Italy', de: 'Germany', fr: 'France', pt: 'Portugal', tr: 'Turkey', nl: 'the Netherlands' };

type Round = Pick<StoredRound, 'difficulty' | 'clues' | 'answer'>;
/** Pure: how many clubs and countries of his page the clues name too; no club among them counts as none. */
export function agrees(round: Pick<Round, 'clues'>, career: Pick<Career, 'spells' | 'nations'>): number {
  const facts = round.clues.filter((c) => c.kind === 'fact').map((c) => c.text.en);
  const [cores, plain] = [facts.map(clubCore), facts.map(foldText)];
  const clubs = new Set(career.spells.flatMap((s) => (s.name.split(' | ').some((n) => n.length > 3 && cores.some((t) => holds(t, n))) ? [s.name] : [])));
  const lands = new Set(career.nations.map((n) => foldText(n.name)).filter((n) => plain.some((t) => holds(t, n))));
  return clubs.size ? clubs.size + lands.size : 0;
}
/** Clubs and countries the clues and his page have to share before he is taken for the man. */
const SURE = 2;

/** Pure: the one man a round is about, among those with the name, or null. */
export function manOf(round: Pick<Round, 'clues'>, men: readonly Man[]): Man | null {
  const fits = men.map((man) => ({ man, n: agrees(round, man.career) })).filter((x) => x.n > 0);
  const sure = fits.filter((x) => x.n >= SURE);
  return sure.length === 1 && fits.length === 1 ? sure[0]!.man : null;
}

const namesOf = (r: Pick<Round, 'answer'>): string[] => [...new Set([r.answer.display.en, ...r.answer.accepted.filter((a) => a.trim().includes(' '))].map(foldText).filter(Boolean))];

/** What the rounds are held against: everybody they may be about, and what their clues may speak of. */
export async function clueJudge(tx: Db, rounds: readonly Round[]): Promise<(round: Round) => { man: Man | null; words: Word[] }> {
  const version = await answerSet(tx);
  const people = await footballers(tx, version, await newestRelease(tx), STRICT.fame.hard[0]);
  const byName = new Map<string, Footballer[]>();
  for (const p of people) byName.set(foldText(p.name), [...(byName.get(foldText(p.name)) ?? []), p]);
  const about = (r: Pick<Round, 'answer'>) => [...new Set(namesOf(r).flatMap((n) => byName.get(n) ?? []))];
  const ids = [...new Set(rounds.flatMap(about).map((p) => p.id))];
  const lists = await clues(tx, version, ['club', 'league', 'trophy_award'], people);
  const careerOf = withoutNamesakes(await careers(tx, version, ids), people, lists);
  const more = new Map((await tx<Array<{ id: string; nationality: string | null; position: string | null }>>`
    SELECT id::text AS id, nationality, position_group AS position FROM football_players WHERE id = ANY(${tx.array(ids)}::uuid[])`).map((r) => [r.id, r]));
  const known = knownOf(lists);
  return (round) => {
    const man = manOf(round, about(round).flatMap((p): Man[] => {
      const career = careerOf.get(p.id);
      const m = more.get(p.id);
      return career ? [{ id: p.id, name: p.name, career, nationality: m?.nationality ?? null, keeper: m?.position ? m.position === 'GK' : null }] : [];
    }));
    return { man, words: round.clues.map((c) => (man ? clueWord(c, man, known) : unsure)) };
  };
}

/** Pure: the clubs, leagues and trophies clues can speak of. */
export function knownOf(lists: readonly Clue[]): Known {
  const clubs = mergeClubs(lists.filter((c) => c.family === 'club')).map((same): Thing => ({
    key: same[0]!.ref, refs: same.map((c) => c.ref), players: new Set(same.flatMap((c) => [...c.players])),
    names: clubNames(same.flatMap((c) => [...(c.label ? [c.label.en] : []), refName(c.ref).replaceAll('-', ' ')])),
  }));
  const leagues = new Map<string, Thing & { players: Set<string> }>();
  for (const c of lists.filter((x) => x.family === 'club' || x.family === 'league')) {
    const country = countryOf(c.ref);
    if (!country || ![...LEAGUES.values()].includes(country)) continue;
    const at = leagues.get(country) ?? { key: country, refs: [], players: new Set<string>(), names: [] };
    at.refs.push(c.ref);
    for (const p of c.players) at.players.add(p);
    leagues.set(country, at);
  }
  const trophies = lists.filter((c) => c.family === 'trophy_award' && c.how === 'winning-campaign-appearance' && Object.hasOwn(TROPHIES, c.ref)).map((c): Thing => ({ key: c.ref, refs: [c.ref], players: c.players, names: [] }));
  return { topics: { clubs, leagues: [...leagues.values()], trophies }, squads: new Map(lists.filter((c) => c.family === 'trophy_award' && c.how !== 'winning-campaign-appearance').map((c) => [c.ref, c.players])) };
}

const roundsOf = (content: object): StoredRound[] => (Array.isArray(content) ? (content as StoredRound[]).filter((r) => Array.isArray(r?.clues) && !!r.answer?.display?.en) : []);

export async function cluesWrongNow(tx: Db, rows: ReadonlyArray<Row>): Promise<Held> {
  const factKeys = new Map<string, string>();
  const judge = await clueJudge(tx, rows.flatMap((r) => roundsOf(r.content)));
  const turn = pacer();
  const wrong = new Map<string, string[]>();
  let unseen = 0;
  for (const { day, content } of rows) {
    for (const [i, round] of roundsOf(content).entries()) {
      await turn();
      const { words, man } = judge(round);
      const bad = words.findIndex((w) => w.is === false);
      if (man && bad >= 0) factKeys.set(day, JSON.stringify([man.id, round.clues[bad]!.text.en, words[bad]!.why]));
      unseen += words.filter((w) => w.is === null).length;
      const said = words.filter((w) => w.is === false).map((w) => `Footballer ${i + 1}, ${round.answer.display.en}: ${w.why}`);
      if (said.length) wrong.set(day, [...(wrong.get(day) ?? []), ...said]);
    }
  }
  return { wrong, factKeys, unseen };
}

const readyRounds = (tx: Db) => tx<Array<{ id: string; difficulty: PistasDifficulty; checked: CheckedRound; localized: LocalizedRound; at: string }>>`
  SELECT id::text AS id, difficulty, checked, localized, updated_at::text AS at FROM harness.day_rounds
   WHERE game = 'pistas' AND status = 'ready' AND checked IS NOT NULL AND localized IS NOT NULL ORDER BY updated_at, number`;
const answerOf = (r: Pick<Round, 'answer'>) => ({ display: Object.values(r.answer.display) as string[], accepted: r.answer.accepted });
/** Pure: whether none of these is him, as the Day Builder compares two men. */
const isFree = (round: StoredRound, taken: ReadonlyArray<ReturnType<typeof answerOf>>): boolean => !taken.some((t) => samePlayer(answerOf(round), t));
/** Pure: the places of the rounds whose man has a round already, as the seed script compares names. */
const repeatsOf = (stored: readonly PistasDayRow[], rounds: StoredRound[]): Set<number> => new Set(repeatedPlayers(stored, [{ day: 'x', number: 1, contentVersion: 1, rounds }]).map((r) => Number(/ r(\d+)$/.exec(r)![1]) - 1));
const storedDays = async (tx: Db): Promise<PistasDayRow[]> => (await tx<Array<{ day: string; number: number; rounds: StoredRound[] }>>`SELECT day::text AS day, number, rounds FROM pistas_days`).map((r) => ({ ...r, contentVersion: 0 }));

/** Whether somebody of these has a round in a stored day or a duel now. */
const inUse = async (tx: Db, rounds: StoredRound[]): Promise<boolean> => {
  const taken = await takenPlayers(tx);
  return repeatsOf(await storedDays(tx), rounds).size > 0 || !rounds.every((r) => isFree(r, taken));
};

const TOOK = (plan: string) => `It took the place of a round with an old mistake, plan ${plan}`;
const LEFT = (day: string, plan: string) => `It left ${day}: today's facts call a clue wrong, plan ${plan}`;

export const WHO_AM_I: OwnGame = {
  label: 'Who Am I?', table: 'pistas_days', column: 'rounds', lock: 'harness.days.pistas', store: 'days.pistas.store', finds: 'who-am-i',
  wrongNow: cluesWrongNow,
  // The Day Builder's own lock, and the one of the seed script, which holds back no player.
  async hold(tx) {
    await tx`SELECT pg_advisory_xact_lock(hashtext('harness_day_build'), hashtext('pistas'))`;
    await tx`LOCK TABLE public.pistas_days IN SHARE ROW EXCLUSIVE MODE`;
  },
  async plan(db, day, now) {
    const [row] = await db<Array<{ number: number; version: string; content: StoredRound[] }>>`SELECT number, content_version::text AS version, rounds AS content FROM pistas_days WHERE day = ${day}::date`;
    if (!row) return { gone: true };
    const ready = await readyRounds(db);
    const chips = await chipTexts(db);
    const made = ready.flatMap((r) => {
      let round: ReturnType<typeof storedRound>;
      // One that cannot be read is the Day Builder's to drop.
      try { round = storedRound(r.checked, r.localized, chips, r.difficulty); } catch { return []; }
      return round.ok ? [{ ...r, round: { id: '', ...round.round } as StoredRound }] : [];
    });
    const rounds = roundsOf(row.content);
    if (rounds.length !== row.content.length) return { person: 'A round of this day can no longer be read' };
    const judge = await clueJudge(db, [...rounds, ...made.map((m) => m.round)]);
    const isWrong = (r: Round) => judge(r).words.some((w) => w.is === false);
    const bad = rounds.flatMap((r, i) => (isWrong(r) ? [i] : []));
    const repeats = repeatsOf(await storedDays(db), made.map((m) => m.round));
    const taken = await takenPlayers(db);
    const turn = pacer();
    const next = [...rounds];
    const swaps: Swap[] = [];
    for (const place of bad) {
      const { difficulty, answer } = rounds[place]!;
      let come: (typeof made)[number] | undefined;
      for (const [i, m] of made.entries()) {
        if (m.difficulty !== difficulty || repeats.has(i) || swaps.some((s) => s.id === m.id)) continue;
        await turn();
        if (isWrong(m.round) || !isFree(m.round, taken)) continue;
        next[place] = { ...m.round, id: `${day}-r${place + 1}` };
        // The rules of the seed script decide, as for every day.
        try { parseDayFile(day, { day, number: row.number, rounds: next }); come = m; break; } catch { next[place] = rounds[place]!; }
      }
      if (!come) return { waits: `No other ${difficulty} footballer is ready to take the place of ${answer.display.en}` };
      taken.push(answerOf(come.round));
      swaps.push({ place, id: come.id, at: come.at, out: normalizeAnswer(answer.display.en) });
    }
    const after = parseDayFile(day, { day, number: row.number, rounds: next });
    const items = (all: readonly StoredRound[]) => all.map((r) => ({ key: r.answer.display.en, text: `[${r.difficulty}] ${r.answer.display.en}: ${r.clues.map((c) => c.text.en).join(' ')}` }));
    const plan: Plan = {
      id: `pistas-${now.toISOString().slice(0, 19)}-${randomBytes(3).toString('hex')}`, game: 'pistas', madeAt: now.toISOString(), rooms: '', left: [],
      days: [{
        day, before: { number: row.number, version: row.version, content: row.content, apart: null }, after: { day, number: row.number, contentVersion: after.contentVersion, content: after.rounds }, state: 'good',
        items: { before: items(rounds), after: items(after.rounds) }, swaps,
      }],
    };
    return { plan };
  },
  facts: async (db, _d, held) => factsInUse(db, await listInUse(db), held),
  async guard(tx, d) {
    const swaps = d.swaps ?? [];
    const rows = await tx<Array<{ id: string; at: string }>>`SELECT id::text AS id, updated_at::text AS at FROM harness.day_rounds WHERE id = ANY(${tx.array(swaps.map((s) => s.id))}::uuid[]) AND status = 'ready' ORDER BY number FOR UPDATE`;
    if (swaps.some((s) => !rows.some((r) => r.id === s.id && r.at === s.at))) return 'the footballer who was to come in has gone elsewhere since: plan it again';
    return (await inUse(tx, swaps.map((s) => (d.after.content as StoredRound[])[s.place]!))) ? 'the footballer who was to come in has a round elsewhere since: plan it again' : null;
  },
  async back(tx, now, old) {
    const here = new Set(roundsOf(now).map(canonical));
    return (await inUse(tx, roundsOf(old).filter((r) => !here.has(canonical(r))))) ? 'the old footballer has a round in another day or in a duel by now' : null;
  },
  async stored(tx, plan, d) {
    for (const s of d.swaps ?? []) {
      // Days from before the Day Builder have no such line.
      const gone = (await tx<Array<{ id: string; names: string[] }>>`
        SELECT id::text AS id, ARRAY[subject, coalesce(checked->>'name', ''), coalesce(localized->'display'->>'en', '')] AS names FROM harness.day_rounds WHERE game = 'pistas' AND status = 'used' AND used_on = ${d.day}::date FOR UPDATE`)
        .filter((r) => r.names.map(normalizeAnswer).includes(s.out));
      if (gone.length === 1) await tx`UPDATE harness.day_rounds SET status = 'dropped', used_on = NULL, note = right(concat_ws(' ', note, ${LEFT(d.day, plan)}::text), 1000), updated_at = now() WHERE id = ${gone[0]!.id}`;
      await tx`UPDATE harness.day_rounds SET status = 'used', used_on = ${d.day}::date, note = right(concat_ws(' ', note, ${TOOK(plan)}::text), 1000), updated_at = now() WHERE id = ${s.id}`;
    }
  },
  async undone(tx, plan, day) {
    // What the checker had noted of a round stays with it.
    const back = (said: string) => tx`note = nullif(btrim(replace(note, ${said}::text, '')), ''), updated_at = now()`;
    await tx`UPDATE harness.day_rounds SET status = 'ready', used_on = NULL, ${back(TOOK(plan))} WHERE game = 'pistas' AND status = 'used' AND used_on = ${day}::date AND strpos(note, ${TOOK(plan)}) > 0`;
    await tx`UPDATE harness.day_rounds SET status = 'used', used_on = ${day}::date, ${back(LEFT(day, plan))} WHERE game = 'pistas' AND status = 'dropped' AND strpos(note, ${LEFT(day, plan)}) > 0`;
  },
};
