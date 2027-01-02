import { clubNames, teamWords, tellsTeam } from '../name-reader/name-teams.js';
import { compact, countryKeys, normalizeAnswer } from '../name-reader/name-text.js';
import type { Matcher } from './sky-shot.match.js';
import type { SkyShotPrompt } from './sky-shot.rules.js';

/**
 * A club this well known (0 to 100) is who its whole name means, whatever else has that word in it. Below it a word is
 * nobody's alone: of 2,008 answers that were only a part of a listed club's name, this line leaves the big clubs' own
 * names on one side and towns, "United", "City" and the small clubs called just like their town on the other (2 January 2027).
 */
const WELL_KNOWN = 60;

/**
 * A word of a listed club's name that does not say which club is meant: a town, "United", "Real". It is no wrong answer,
 * and no model is asked: it would read it as the best known club with that word and call it wrong. The player is asked for the
 * full name. Never while the clubs are not loaded: then nobody can tell.
 */
export function asksWhichClub(prompt: Pick<SkyShotPrompt, 'kind' | 'answers'>, matcher: Pick<Matcher, 'holding'>, typed: string): boolean {
  if (prompt.kind !== 'club') return false;
  const clubs = clubNames();
  const words = teamWords(typed).length;
  if (!clubs?.whole || !tellsTeam(teamWords(typed)) || countryKeys().has(compact(normalizeAnswer(typed))) || clubs.whole(typed, WELL_KNOWN)) return false;
  const holding = matcher.holding(typed);
  // "Freiberg" is all of "SC Freiberg", and "West Hamlin" what everybody calls a big club of the list: the judge knows them.
  if (holding.length === 0 || holding.some(({ text }) => teamWords(text).length <= words)) return false;
  const called = new Set(clubs.all(typed).filter((eid) => (clubs.fame?.(eid) ?? 0) >= WELL_KNOWN));
  return called.size === 0 || ![...new Set(holding.map(({ index }) => index))].some((index) => clubs.of(prompt.answers[index]!.name.en ?? '').some((eid) => called.has(eid)));
}
