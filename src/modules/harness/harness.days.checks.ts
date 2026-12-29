import { sayable, fold } from '../room/games/codenames/codenames.rules.js';
import type { WordBoard, WordBoards } from '../codenames/codenames.word-days.js';
import { newDraft } from '../draft/draft.engine.js';
import { FORMATIONS, fitPenalty, rateSeason, XI, type ClubSeason, type Pos, type Slot, type Variant } from '../draft/draft.rules.js';
import { clubSeasonRecordProblems, type DraftClubRecord, type DraftPack, type ServerUniverse } from '../draft/draft.universe.js';
import type { DraftDaySetup } from '../draft/draft.content.js';
import { SOLO_TARGET } from '../football-race/football-race.constants.js';
import type { DayRace } from '../football-race/football-race.types.js';
import { compare, FAIR, type RaceTournamentData } from '../room/games/football-race/football-race.rules.js';
import { ROOM_LOCALES, type RoomLocale } from '../room/room.types.js';
import { BIG_NATIONS, RACE_REST, tiredNations, type RacedDay } from './harness.days.race.js';

// What code can prove of a stored day of Football Race, Football Draft and Codenames. Every sentence returned is a fault, and
// a day with one is never let through: it is made again until it has none. All pure.

// ── Football Race ──────────────────────────────────────────────────────────

/** How many of the day's numbers each nation leads alone. */
export function raceLeads(race: DayRace): number[] {
  const metricOf = new Map(race.data.metrics.map((m) => [m.id, m]));
  const leads = race.racers.map(() => 0);
  for (const s of race.data.stats) {
    const c = compare(s, metricOf.get(s.metric)!, race.racers);
    if (c?.leaders.length === 1) leads[c.leaders[0]!] += 1;
  }
  return leads;
}

/** `records`: the tournament as the release the day was cut from holds it; undefined when that release is gone. */
/** In every language the day has; our records may have more by now. */
const sameWords = (day: object, ours: object | undefined): boolean => !!ours && Object.entries(day).every(([lang, text]) => (ours as Record<string, unknown>)[lang] === text);

export function raceFaults(day: string, race: DayRace, raced: readonly RacedDay[], records: RaceTournamentData | undefined): string[] {
  const out: string[] = [];
  const nameOf = new Map(race.data.nations.map((n) => [n.id, n.name.en]));
  const names = (ids: readonly string[]) => ids.map((id) => nameOf.get(id) ?? id).join(', ');
  if (!race.racers.some((r) => BIG_NATIONS.has(r))) out.push('None of the four is a team many fans follow');
  const tired = tiredNations(day, raced);
  const again = race.racers.filter((r) => tired.has(r));
  if (again.length) out.push(`${names(again)}: more than ${RACE_REST.times} races in ${RACE_REST.days} days`);
  const leads = raceLeads(race);
  const stuck = race.racers.filter((_, i) => leads[i]! < SOLO_TARGET);
  if (stuck.length) out.push(`${names(stuck)} cannot reach the finish`);
  else if (Math.min(...leads) < FAIR.balance * Math.max(...leads)) out.push('One team is far ahead of the others');
  if (records) {
    const statOf = new Map(records.stats.map((s) => [s.id, s]));
    const wrong = race.data.stats.filter((s) => { const real = statOf.get(s.id); return !real || real.metric !== s.metric || real.scope !== s.scope || race.racers.some((r) => real.values[r] !== s.values[r]); });
    if (wrong.length) out.push(`${wrong.length} of ${race.data.stats.length} numbers are not those of our records`);
    const meant = new Map(records.metrics.map((m) => [m.id, m]));
    const turned = race.data.metrics.filter((m) => { const real = meant.get(m.id); return !real || real.dir !== m.dir || !sameWords(m.label, real.label); });
    if (turned.length) out.push(`${turned.map((m) => m.label.en).join(', ')}: not what our records call it`);
    const scopes = new Map(records.scopes.map((x) => [x.id, x.label]));
    if (race.data.scopes.some((x) => !sameWords(x.label, scopes.get(x.id)))) out.push('A span of years is not what our records call it');
    const real = new Map(records.nations.map((n) => [n.id, n.name]));
    const misnamed = race.data.nations.filter((n) => !sameWords(n.name, real.get(n.id))).map((n) => n.id);
    if (misnamed.length) out.push(`${names(misnamed)}: not the name in our records`);
  }
  return out;
}

// ── Football Draft ─────────────────────────────────────────────────────────

/** A season this good, this often, and fans of the league remember him. */
const KNOWN_RATING = 80;
const KNOWN_SEASONS = 3;
/** The footballers of a pack fans know: its legends, and those with several strong seasons. */
export function knownPeople(pack: DraftPack): Set<string> {
  const teams = new Map(pack.leagues.map((l) => [l.id, l.teams]));
  const strong = new Map<string, Set<number>>();
  const known = new Set<string>();
  for (const c of pack.clubs) for (const [, pos, , apps, goals, assists, cleanSheets, minutesShare, person, legend] of c.players) {
    if (legend) known.add(person);
    const { total } = rateSeason({ pos, minutesShare, apps, goals, assists, cleanSheets, finish: c.finish, teams: teams.get(c.league) ?? 20, legend: !!legend });
    // A season spent at two clubs is one season.
    if (total >= KNOWN_RATING) strong.set(person, (strong.get(person) ?? new Set()).add(c.year));
  }
  for (const [person, years] of strong) if (years.size >= KNOWN_SEASONS) known.add(person);
  return known;
}

/** Every version of the daily has a deal of its own (setupOf in draft-daily.service.ts). */
export const DRAFT_VERSIONS: readonly Variant[] = ['classic', 'knowledge', 'budget'];
export const dealOf = (u: ServerUniverse, setup: DraftDaySetup, variant: Variant): ClubSeason[] =>
  newDraft(u, { mode: 'daily', variant, leagueId: setup.leagueId, era: setup.era, formation: setup.formation, seed: `${setup.seed}|${variant}`, seats: [{ name: '', avatar: null, bot: false }] }).deal;

type Who = (person: string) => boolean;
const personOf = (p: { id: string; personId?: string | null }): string => p.personId ?? p.id;
/** The most places of the eleven that can be filled, one signing from each squad of the deal and nobody signed twice. */
export function placesFilled(deal: readonly ClubSeason[], slots: readonly Slot[], who: Who = () => true): number {
  // Hardly ever does a footballer of two squads make a difference: then the first or the last squad having him fills as many as both would.
  const most = filled(deal, slots, who, false);
  let best = Math.max(filled(deal, slots, who, true), filled([...deal].reverse(), slots, who, true));
  if (best === most) return best;
  const squadsOf = new Map<string, number>();
  for (const c of deal) for (const person of new Set(c.players.map(personOf))) squadsOf.set(person, (squadsOf.get(person) ?? 0) + 1);
  // Whom a squad can send to a place: `null`, somebody no other squad has, is as good as any; otherwise each of those it shares.
  const squads = deal.map((c) => slots.flatMap((slot, s) => {
    const fit = [...new Set(c.players.filter((p) => who(personOf(p)) && fitPenalty(p, slot) !== null).map(personOf))];
    return (fit.some((person) => squadsOf.get(person) === 1) ? [null] : fit).map((person) => ({ place: 1 << s, person }));
  })).sort((a, b) => a.length - b.length);
  const later = squads.map((_, i) => new Set(squads.slice(i).flatMap((o) => o.flatMap(({ person }) => (person === null ? [] : [person])))));
  const been = new Set<string>();
  const go = (i: number, taken: number, signed: readonly string[], count: number): void => {
    best = Math.max(best, count);
    if (best === most || count + squads.length - i <= best) return;
    const still = signed.filter((person) => later[i]!.has(person)).sort();
    const key = `${i}|${taken}|${still.join()}`;
    // No real deal comes near this; the search must never hold up the server.
    if (been.has(key) || been.size > 20_000) return;
    been.add(key);
    for (const { place, person } of squads[i]!) if (!(taken & place) && (person === null || !still.includes(person))) go(i + 1, taken | place, person === null ? still : [...still, person], count + 1);
    go(i + 1, taken, still, count);
  };
  go(0, 0, [], 0);
  return best;
}
/** `once`: a footballer of two squads counts only in the first of them. */
function filled(deal: readonly ClubSeason[], slots: readonly Slot[], who: Who, once: boolean): number {
  const seen = new Set<string>();
  const fits = deal.map((c) => { const men = c.players.filter((p) => who(personOf(p)) && !seen.has(personOf(p))); if (once) for (const p of men) seen.add(personOf(p)); return slots.map((s) => men.some((p) => fitPenalty(p, s) !== null)); });
  const takenBy = slots.map(() => -1);
  const place = (round: number, tried: Set<number>): boolean => slots.some((_, s) => {
    if (!fits[round]![s] || tried.has(s)) return false;
    tried.add(s);
    if (takenBy[s] !== -1 && !place(takenBy[s]!, tried)) return false;
    takenBy[s] = round;
    return true;
  });
  return deal.filter((_, round) => place(round, new Set())).length;
}

/** What each version must offer: footballers fans know in this many of its eleven squads, line by line, and in this many places at once. */
export const DRAFT_KNOWN = { lines: { GK: 1, DEF: 2, MID: 2, FWD: 2 } satisfies Record<Pos, number>, places: 7 } as const;
/** So many of eleven squads may be ones the same league's last day had. */
const DRAFT_SAME_SQUADS = 3;

export interface DraftAround {
  release: string;
  known: ReadonlySet<string>;
  /** The day before. */
  before?: DraftDaySetup;
  /** The last day with the same league. */
  lastSame?: DraftDaySetup;
  /** Authoritative club-season records (keyed by `${clubId}-${year}`), when available to verify dealt squads. */
  records?: ReadonlyMap<string, DraftClubRecord>;
}
export function draftFaults(u: ServerUniverse, setup: DraftDaySetup, { release, known, before, lastSame, records }: DraftAround): string[] {
  const out: string[] = [];
  if (setup.release !== release) out.push(`Its squads are of an older release (${setup.release})`);
  if (!u.leagues.some((l) => l.id === setup.leagueId) || !u.hasEra(setup.leagueId, setup.era)) return [...out, 'Its league has no squads in these years'];
  if (before && before.leagueId === setup.leagueId && before.era === setup.era) out.push('The same league and years as the day before');
  const slots = FORMATIONS[setup.formation];
  for (const variant of DRAFT_VERSIONS) {
    const deal = dealOf(u, setup, variant);
    const say = (what: string) => out.push(`${variant}: ${what}`);
    if (new Set(deal.map((c) => c.clubId)).size < XI) say('a club comes twice');
    if (placesFilled(deal, slots) < XI) say('no full team can be drafted');
    const short = (Object.entries(DRAFT_KNOWN.lines) as Array<[Pos, number]>)
      .filter(([line, least]) => slots.some((s) => s.pos === line) && deal.filter((c) => c.players.some((p) => p.pos === line && known.has(p.personId ?? p.id))).length < least).map(([line]) => line);
    if (short.length) say(`too few known footballers for ${short.join(', ')}`);
    const places = placesFilled(deal, slots, (person) => known.has(person));
    if (places < DRAFT_KNOWN.places) say(`only ${places} of 11 places can go to a footballer fans know`);
    if (lastSame && u.hasEra(lastSame.leagueId, lastSame.era)) {
      const seen = new Set(dealOf(u, lastSame, variant).map((c) => c.id));
      const same = deal.filter((c) => seen.has(c.id)).length;
      if (same > DRAFT_SAME_SQUADS) say(`${same} of 11 squads are those of the last day with this league`);
    }
    if (records) {
      for (const issue of clubSeasonRecordProblems(deal, records)) say(issue);
    }
  }
  return out;
}

// ── Codenames ──────────────────────────────────────────────────────────────

/** Languages written in letters of their own: a board of Latin words there is somebody else's. */
const SCRIPT: Partial<Record<RoomLocale, RegExp>> = { ka: /\p{Script=Georgian}/u, ru: /\p{Script=Cyrillic}/u, el: /\p{Script=Greek}/u, ar: /\p{Script=Arabic}/u };
const wordsOf = (b: WordBoard) => b.cards.map((c) => fold(c.word));

/** One language's board. Its form (25 cards, 9/8/7/1, four clues that cover the nine words) is wordBoardSchema's. */
export function boardFaults(lang: RoomLocale, boards: WordBoards): string[] {
  const board = boards[lang];
  if (!board) return ['There is no board, so its players get the English one'];
  const out: string[] = [];
  const words = wordsOf(board);
  if (new Set(words).size < words.length) out.push('A word is there twice');
  const script = SCRIPT[lang];
  const english = new Set(wordsOf(boards.en));
  if (lang !== 'en' && (words.every((w) => english.has(w)) || (script && board.cards.filter((c) => script.test(c.word)).length < words.length / 2))) out.push('The words are not in its language');
  const legal = sayable(board.cards.map((c) => c.word));
  const blocked = board.clues.filter((c) => !legal(c.word));
  if (blocked.length) out.push(`A clue gives a word of the board away: ${blocked.map((c) => c.word).join(', ')}`);
  if (new Set(board.clues.map((c) => fold(c.word))).size < board.clues.length) out.push('A clue is given twice');
  return out;
}
export const BOARD_LANGUAGES: readonly RoomLocale[] = [...ROOM_LOCALES].sort();

const languageName = (code: string) => new Intl.DisplayNames(['en'], { type: 'language' }).of(code) ?? code;
/** The board as the Day Judge reads it: one language alone. */
export function boardText(lang: RoomLocale, board: WordBoard): string {
  const cards = new Map(board.cards.map((c) => [c.id, c]));
  const of = (kind: WordBoard['cards'][number]['kind']) => board.cards.filter((c) => c.kind === kind).map((c) => c.word).join(', ');
  const clues = board.clues.map((c) => `${c.word} (${c.count}): ${c.cards.map(({ id }) => { const w = cards.get(id)!; return `${w.word} [football: ${w.football}; otherwise: ${w.other}]`; }).join(', ')}`).join(' / ');
  return `${languageName(lang)}. Clues with the player's words: ${clues}. The other side's words: ${of('theirs')}. Neutral: ${of('neutral')}. Forbidden: ${of('owngoal')}.`;
}
