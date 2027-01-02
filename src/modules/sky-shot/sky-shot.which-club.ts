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
export function asksWhichClub(prompt: Pick<SkyShotPrompt, 'kind'>, matcher: Pick<Matcher, 'partOf'>, typed: string): boolean {
  if (prompt.kind !== 'club') return false;
  const clubs = clubNames();
  if (!clubs?.whole || !tellsTeam(teamWords(typed)) || countryKeys().has(compact(normalizeAnswer(typed)))) return false;
  return matcher.partOf(typed) && !clubs.whole(typed, WELL_KNOWN);
}
