import { clubNames, spokenWords, teamWords, tellsTeam } from '../name-reader/name-teams.js';
import { compact, countryKeys, normalizeAnswer } from '../name-reader/name-text.js';
import type { AnswerKind } from './sky-shot.rules.js';

/** Clubs less known than this do not make a word unclear. */
const KNOWN = 40;
/** A club this well known is who a word means when it is called just that, whatever else has the word in it. */
const WELL_KNOWN = 60;

/**
 * A refused text that does not say which club is meant: a town, "United", "Real". The player hears "write the full name"
 * instead of a plain no. Only the words change: it is asked after the verdict, never in its place, and it looks at the clubs
 * of every game, never at the question's answers, so it tells nothing about them.
 *
 * `read`: whom the check took the text for. Never while the clubs are not loaded: then nobody can tell.
 */
export function asksWhichClub(kind: AnswerKind, typed: string, read?: string | null): boolean {
  if (kind !== 'club') return false;
  const clubs = clubNames();
  const words = teamWords(typed);
  if (!clubs?.whole || !clubs.sharing || !tellsTeam(words) || countryKeys().has(compact(normalizeAnswer(typed)))) return false;
  const holders = new Set(clubs.sharing(typed, KNOWN));
  if (holders.size < 2) return false;
  // One clear club: its whole name, or what only one well known club is called while no other one has the word in its name.
  const known = (eids: readonly string[], least: number) => [...new Set(eids)].filter((eid) => (clubs.fame?.(eid) ?? 0) >= least);
  const called = known(clubs.all(typed), WELL_KNOWN);
  if (clubs.whole(typed, WELL_KNOWN) || (called.length === 1 && clubs.sharing(typed, WELL_KNOWN).every((eid) => eid === called[0]))) return false;
  // All of one club's own name, or a name with its "FC": there is no fuller one to write.
  if (normalizeAnswer(typed).split(' ').length > words.length && known(clubs.named(typed), KNOWN).length > 0) return false;
  // The same in letters our list of clubs lacks: the check wrote the whole name of a well known club for it, and no longer one.
  return !(read && spokenWords(read) <= words.length && clubs.whole(read, WELL_KNOWN));
}
