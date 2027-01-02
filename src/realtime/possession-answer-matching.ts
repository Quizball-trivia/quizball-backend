import { JUNIOR } from '../modules/name-reader/name-text.js';
import type { MatchQuestionEvaluation } from '../modules/matches/matches.service.js';
import { editDistance } from '../lib/edit-distance.js';
import { foldLatin } from '../lib/latin-fold.js';
import { currentFootballerNames, namesPending, namesSomeoneElseThan, type FootballerNames } from '../modules/footballers/footballers.names.js';
import { namesFootballer } from '../modules/name-reader/accepted-answer.js';
import { clamp } from './scoring.js';

const MIN_PREFIX_LENGTH = 3;

/** Stricter matching for competitive play (partner plays); the defaults are the public game's. */
export interface CountdownMatchOptions {
  /** A partial name counts from this many characters. */
  minPrefixLength?: number;
  /** A misspelling counts from this many characters (a short guess is otherwise a partial name in disguise). */
  minTypoLength?: number;
}

type AcceptedAnswerMatchKind = 'exact' | 'wholeWord' | 'alias' | 'typo';

interface AcceptedAnswerMatch {
  kind: AcceptedAnswerMatchKind;
  distance: number;
}

interface CountdownCandidate {
  id: string;
  display: Record<string, string>;
  match: AcceptedAnswerMatch;
}

export function normalizeAnswer(value: string): string {
  return foldLatin(value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase())
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * A typo, or several words found inside a longer accepted name, never credits a text that is, as typed or with its
 * spaces placed anew, the name of a footballer the answer is not ("Tamas Varnik" or "TamasVarnik" for Tomas Varnik,
 * "Arlan Moss" inside "Teo Arlan Moss"), unless hardly anybody knows that footballer. While the names are loading no
 * typo is credited.
 */
function vetoed(kind: AcceptedAnswerMatchKind | 'spaceless', normalizedInput: string, acceptedAnswers: string[], names: FootballerNames | null): boolean {
  if (!names) return false;
  if (kind === 'typo' && namesPending(names, normalizedInput)) return true;
  const accepted = () => acceptedAnswers.map(normalizeAnswer).filter(Boolean);
  // Words typed without (some of) their spaces are read as the words they joined ("arlanm oss" is "arlan moss").
  const text = kind === 'spaceless' ? spacedSpan(normalizedInput.replace(/ /g, ''), accepted()) ?? normalizedInput : normalizedInput;
  if (kind !== 'typo' && !((kind === 'wholeWord' || kind === 'spaceless') && text?.includes(' '))) return false;
  return namesSomeoneElseThan(names, text!, accepted, { respace: kind === 'typo', knownOnly: true });
}

/** The run of an accepted answer's words that, joined, is this spaceless input. */
function spacedSpan(input: string, accepted: string[]): string | null {
  for (const answer of accepted) {
    const tokens = answer.split(' ');
    for (let start = 0; start < tokens.length; start += 1) {
      let joined = '';
      for (let end = start; end < tokens.length && joined.length < input.length; end += 1) {
        joined += tokens[end];
        if (joined === input && end > start) return tokens.slice(start, end + 1).join(' ');
      }
    }
  }
  return null;
}

/**
 * A match refused by the veto still counts as a reading: several answer groups the text could mean stay ambiguous.
 * `vetoed` is the refused reading's kind, so it only blocks readings as weak as it or weaker.
 */
interface VettedMatch<Match, Kind> { match: Match | null; vetoed: Kind | null }

const V1_KIND_RANK: Record<AcceptedAnswerMatchKind, number> = { exact: 4, wholeWord: 3, alias: 2, typo: 1 };

export function levenshtein(left: string, right: string): number {
  const matrix: number[][] = [];
  for (let row = 0; row <= right.length; row += 1) {
    matrix[row] = [row];
  }
  for (let column = 0; column <= left.length; column += 1) {
    matrix[0][column] = column;
  }
  for (let row = 1; row <= right.length; row += 1) {
    for (let column = 1; column <= left.length; column += 1) {
      matrix[row][column] = right[row - 1] === left[column - 1]
        ? matrix[row - 1][column - 1]
        : Math.min(
            matrix[row - 1][column - 1] + 1,
            matrix[row][column - 1] + 1,
            matrix[row - 1][column] + 1
          );
    }
  }
  return matrix[right.length][left.length];
}

// Whole-word match: input must appear as a complete token in the accepted
// answer (surrounded by string boundaries or whitespace), not as an interior
// substring. After normalizeAnswer, the only separators are single spaces.
function containsWholeWord(haystack: string, needle: string): boolean {
  if (haystack === needle) return true;
  if (haystack.startsWith(`${needle} `)) return true;
  if (haystack.endsWith(` ${needle}`)) return true;
  return haystack.includes(` ${needle} `);
}

function answerTokens(value: string): string[] {
  return value.split(' ').filter(Boolean);
}

function tokensMatchByAlias(inputToken: string, acceptedToken: string): boolean {
  if (inputToken === acceptedToken) return true;

  const aliases = new Map([
    ['man', 'manchester'],
    ['utd', 'united'],
  ]);

  return aliases.get(inputToken) === acceptedToken
    || aliases.get(acceptedToken) === inputToken;
}

function hasTokenAliasMatch(normalizedInput: string, normalizedAccepted: string): boolean {
  const inputTokens = answerTokens(normalizedInput);
  const acceptedTokens = answerTokens(normalizedAccepted);
  if (inputTokens.length < 2 || inputTokens.length !== acceptedTokens.length) return false;

  return inputTokens.every((token, index) => tokensMatchByAlias(token, acceptedTokens[index]));
}

function maxTypoDistance(target: string): number {
  if (target.length < 5) return 0;
  return target.length > 6 ? 2 : 1;
}

function betterAcceptedMatch(
  current: AcceptedAnswerMatch | null,
  next: AcceptedAnswerMatch
): AcceptedAnswerMatch {
  if (!current) return next;

  const kindRank: Record<AcceptedAnswerMatchKind, number> = {
    exact: 3,
    wholeWord: 2,
    alias: 2,
    typo: 1,
  };

  const currentRank = kindRank[current.kind];
  const nextRank = kindRank[next.kind];
  if (nextRank !== currentRank) return nextRank > currentRank ? next : current;
  return next.distance < current.distance ? next : current;
}

function matchNormalizedAcceptedAnswer(
  normalizedInput: string,
  normalizedAccepted: string
): AcceptedAnswerMatch | null {
  if (!normalizedAccepted) return null;
  if (normalizedInput === normalizedAccepted) return { kind: 'exact', distance: 0 };
  if (containsWholeWord(normalizedAccepted, normalizedInput)) {
    return { kind: 'wholeWord', distance: 0 };
  }
  if (hasTokenAliasMatch(normalizedInput, normalizedAccepted)) {
    return { kind: 'alias', distance: 0 };
  }

  if (normalizedInput.length < 4) return null;

  const typoTargets = [normalizedAccepted, ...answerTokens(normalizedAccepted)];
  let bestTypo: AcceptedAnswerMatch | null = null;

  for (const target of typoTargets) {
    const allowedDistance = maxTypoDistance(target);
    if (allowedDistance <= 0) continue;

    const distance = editDistance(normalizedInput, target);
    if (distance <= allowedDistance) {
      bestTypo = betterAcceptedMatch(bestTypo, { kind: 'typo', distance });
    }
  }

  return bestTypo;
}

function vetAcceptedAnswers(input: string, acceptedAnswers: string[], names: FootballerNames | null = currentFootballerNames()): VettedMatch<AcceptedAnswerMatch, AcceptedAnswerMatchKind> {
  const normalizedInput = normalizeAnswer(input);
  if (!normalizedInput) return { match: null, vetoed: null };

  const best = acceptedAnswers.reduce<AcceptedAnswerMatch | null>((found, acceptedAnswer) => {
    const match = matchNormalizedAcceptedAnswer(normalizedInput, normalizeAnswer(acceptedAnswer));
    return match ? betterAcceptedMatch(found, match) : found;
  }, null);
  return best && vetoed(best.kind, normalizedInput, acceptedAnswers, names) ? { match: null, vetoed: best.kind } : { match: best, vetoed: null };
}

function matchAcceptedAnswers(input: string, acceptedAnswers: string[], names: FootballerNames | null = currentFootballerNames()): AcceptedAnswerMatch | null {
  return vetAcceptedAnswers(input, acceptedAnswers, names).match;
}

export function fuzzyMatchesAnswer(input: string, acceptedAnswers: string[], names: FootballerNames | null = currentFootballerNames()): boolean {
  return matchAcceptedAnswers(input, acceptedAnswers, names) !== null;
}

export type ClueGuessRejectReason =
  | 'empty_normalized_guess'
  | 'empty_answer_set'
  | 'below_typo_min_length'
  | 'no_typo_eligible_target'
  | 'no_rule_matched'
  | 'give_up'
  /** A rule matched, but the guess is, as typed, another footballer's name (the name veto). */
  | 'names_someone_else';

export interface ClueGuessCandidateExplanation {
  accepted: string;
  normalizedAccepted: string;
  matchedRule: AcceptedAnswerMatchKind | null;
  /** Distance of the match the matcher actually made, when it matched. */
  matchDistance: number | null;
  /**
   * Closest target the matcher was WILLING to typo-match (budget > 0), and the
   * budget that applied to it. Reporting the globally closest target instead
   * would be misleading: short tokens get a budget of 0, so a "distance 1,
   * allowed 0" pair would imply a near-miss the matcher never considered.
   * Null when no target was typo-eligible.
   */
  closestTypoTarget: string | null;
  bestDistance: number | null;
  allowedDistance: number;
  /** Closest target of any kind, ignoring eligibility. Context only. */
  nearestDistance: number | null;
}

export interface ClueGuessExplanation {
  normalizedGuess: string;
  matchedRule: AcceptedAnswerMatchKind | null;
  matchDistance: number | null;
  rejectReason: ClueGuessRejectReason | null;
  candidates: ClueGuessCandidateExplanation[];
}

/**
 * Read-only diagnosis of how `fuzzyMatchesAnswer` reached its verdict.
 *
 * Instrumentation ONLY — the live verdict still comes from
 * `fuzzyMatchesAnswer`; this never feeds back into scoring. It deliberately
 * calls the same private rule helpers rather than reimplementing them, so the
 * recorded explanation cannot drift from the rules actually applied.
 */
export function explainClueGuess(input: string, acceptedAnswers: string[]): ClueGuessExplanation {
  const normalizedGuess = normalizeAnswer(input);

  const candidates: ClueGuessCandidateExplanation[] = acceptedAnswers.map((accepted) => {
    const normalizedAccepted = normalizeAnswer(accepted);
    const match = normalizedGuess && normalizedAccepted
      ? matchNormalizedAcceptedAnswer(normalizedGuess, normalizedAccepted)
      : null;

    // Mirror the matcher's own target list, scoring typo-ELIGIBLE targets
    // separately from the global nearest, so the recorded budget always belongs
    // to the target it is reported against.
    const typoTargets = [normalizedAccepted, ...answerTokens(normalizedAccepted)];
    let closestTypoTarget: string | null = null;
    let bestDistance: number | null = null;
    let allowedDistance = 0;
    let nearestDistance: number | null = null;

    for (const target of typoTargets) {
      if (!target) continue;
      const distance = editDistance(normalizedGuess, target);
      if (nearestDistance === null || distance < nearestDistance) {
        nearestDistance = distance;
      }
      const budget = maxTypoDistance(target);
      if (budget > 0 && (bestDistance === null || distance < bestDistance)) {
        closestTypoTarget = target;
        bestDistance = distance;
        allowedDistance = budget;
      }
    }

    return {
      accepted,
      normalizedAccepted,
      matchedRule: match?.kind ?? null,
      matchDistance: match ? match.distance : null,
      closestTypoTarget,
      bestDistance,
      allowedDistance,
      nearestDistance,
    };
  });

  // Use the distance the matcher itself produced rather than re-deriving it.
  const best = candidates.reduce<AcceptedAnswerMatch | null>((acc, candidate) => {
    if (!candidate.matchedRule) return acc;
    return betterAcceptedMatch(acc, {
      kind: candidate.matchedRule,
      distance: candidate.matchDistance ?? 0,
    });
  }, null);

  // Order matters: content-side failures are checked before guess-side ones, so
  // an unusable answer set is never mislabelled as "the player typed too little".
  let rejectReason: ClueGuessRejectReason | null = null;
  if (best && !fuzzyMatchesAnswer(input, acceptedAnswers)) {
    return { normalizedGuess, matchedRule: null, matchDistance: null, rejectReason: 'names_someone_else', candidates };
  }
  if (!best) {
    if (!normalizedGuess) rejectReason = 'empty_normalized_guess';
    else if (candidates.every((candidate) => !candidate.normalizedAccepted)) rejectReason = 'empty_answer_set';
    else if (candidates.every((candidate) => candidate.closestTypoTarget === null)) {
      // Every accepted answer was too short to earn a typo budget, so the typo
      // rule never ran. Distinct from a near-miss that blew a real budget —
      // conflating them points the investigation at the threshold instead of
      // at the fact that short names bypass typo matching entirely.
      rejectReason = 'no_typo_eligible_target';
    } else if (normalizedGuess.length < 4) rejectReason = 'below_typo_min_length';
    else rejectReason = 'no_rule_matched';
  }

  return {
    normalizedGuess,
    matchedRule: best?.kind ?? null,
    matchDistance: best ? best.distance : null,
    rejectReason,
    candidates,
  };
}

function hasPrefixMatch(acceptedAnswers: string[], normalizedGuess: string): boolean {
  return acceptedAnswers.some((accepted) => {
    const normalizedAccepted = normalizeAnswer(accepted);
    if (!normalizedAccepted) return false;
    return normalizedAccepted.startsWith(normalizedGuess)
      || answerTokens(normalizedAccepted).some((token) => token.startsWith(normalizedGuess));
  });
}

export function countdownMatch(
  evaluation: Extract<MatchQuestionEvaluation, { kind: 'countdown' }>,
  guess: string,
  foundIds: Set<string>,
  { minPrefixLength = MIN_PREFIX_LENGTH, minTypoLength = 0 }: CountdownMatchOptions = {}
): { id: string; display: Record<string, string> } | null {
  const normalizedGuess = normalizeAnswer(guess);
  if (!normalizedGuess) return null;

  let vetoedRank = 0;
  const candidates = evaluation.answerGroups.reduce<CountdownCandidate[]>((matches, answerGroup) => {
    const { match, vetoed: refused } = vetAcceptedAnswers(guess, answerGroup.acceptedAnswers);
    if (refused) { vetoedRank = Math.max(vetoedRank, V1_KIND_RANK[refused]); }
    if (match && !(match.kind === 'typo' && normalizedGuess.length < minTypoLength)) {
      matches.push({
        id: answerGroup.id,
        display: answerGroup.display,
        match,
      });
    }
    return matches;
  }, []);

  for (const kind of ['exact', 'wholeWord', 'alias', 'typo'] satisfies AcceptedAnswerMatchKind[]) {
    const matchesForKind = candidates.filter((candidate) => candidate.match.kind === kind);
    if (matchesForKind.length > 0) {
      // A group refused for naming somebody else was a reading too: a match elsewhere no stronger than it is not the answer.
      if (vetoedRank >= V1_KIND_RANK[kind] && (kind === 'typo' || (kind === 'wholeWord' && normalizedGuess.includes(' ')))) return null;
      const uniqueGroupIds = new Set(matchesForKind.map((candidate) => candidate.id));
      if (uniqueGroupIds.size !== 1) return null;

      const candidate = matchesForKind[0];
      if (!foundIds.has(candidate.id)) {
        return {
          id: candidate.id,
          display: candidate.display,
        };
      }
    }
  }

  if (normalizedGuess.length >= minPrefixLength) {
    const prefixCandidates: Array<{ id: string; display: Record<string, string> }> = [];
    for (const answerGroup of evaluation.answerGroups) {
      if (hasPrefixMatch(answerGroup.acceptedAnswers, normalizedGuess)) {
        prefixCandidates.push({ id: answerGroup.id, display: answerGroup.display });
      }
    }
    // A refused reading is stronger than any prefix: with one, a prefix is ambiguous and never wins.
    if (prefixCandidates.length === 1 && vetoedRank === 0) {
      const candidate = prefixCandidates[0];
      if (!foundIds.has(candidate.id)) return candidate;
    }
  }

  return null;
}

export function clueIndexForTimeMs(clueCount: number, timeMs: number, questionTimeMs: number): number {
  if (clueCount <= 1) return 0;
  const sliceMs = questionTimeMs / clueCount;
  return clamp(Math.floor(timeMs / sliceMs), 0, clueCount - 1);
}

// ---------------------------------------------------------------------------
// Matcher v2 — closes the two failure classes measured in the Shavski report
// while tightening the false-positive hole the fix would otherwise widen:
//   1. spaceless: a joined spelling matches its spaced accepted form
//      (დიმარია ↔ დი მარია) as an ADDITIONAL EXACT-ONLY comparison — it never
//      participates in whole-word, alias, typo or prefix logic, and both
//      spaceless forms must be ≥ SPACELESS_MIN_LENGTH code points.
//   2. whole-word guard: a bare token must be ≥ MIN_WHOLE_WORD_LENGTH code
//      points and not a name particle — before this, typing just "დი" matched
//      "დი მარია". Digit-bearing short aliases ("R9") stay allowed.
// Legacy behavior is preserved verbatim in the v1 functions above; callers
// choose per the ANSWER_MATCHER_V2 config ('on' scores with v2, 'shadow'
// scores with v1 and records the v2 verdict, 'off' ignores v2).
// ---------------------------------------------------------------------------

export const ANSWER_MATCHER_VERSION = 2;

const SPACELESS_MIN_LENGTH = 5;
const MIN_WHOLE_WORD_LENGTH = 3;

/** Name particles that must never count as a whole-word match on their own. */
const PARTICLE_STOPLIST = new Set([
  'de', 'di', 'da', 'la', 'el', 'van', 'von', 'der', 'den', 'dos', 'del', 'jr', 'junior',
  'ter', 'ten', 'das', 'bin', 'ben', 'dem', 'le', 'du', 'al',
  'დე', 'დი', 'და', 'ლა', 'ელ', 'ვან', 'ფონ', 'დერ', 'დენ', 'დოს', 'დელ', 'უმცროსი',
  'ტერ', 'ტენ', 'დას', 'ბინ', 'ბენ', 'დემ', 'ლე', 'დიუ', 'ალ', ...JUNIOR,
]);

export type AnswerMatchKind = AcceptedAnswerMatchKind | 'spaceless';

export interface AnswerMatchResult<Kind = AnswerMatchKind | 'reader'> {
  /** `reader`: only the reader the games share knew it (namesFootballer). */
  kind: Kind;
  matchedAnswer: string;
  distance: number;
}

const codePointLength = (value: string): number => [...value].length;

function spacelessForm(normalized: string): string {
  return normalized.replace(/ /g, '');
}

function wholeWordAllowed(normalizedInput: string): boolean {
  // Stoplist-only gate: at least one token must be a non-particle. A length
  // floor here silently rejected legitimate 2-letter surnames ("Demba Ba",
  // "Ze Roberto") — content the replay corpus can never surface — and a v2
  // reject in 'on' mode looks like an ordinary wrong answer, so that loss
  // would be invisible. The particles we actually fear are all enumerable.
  // countdownMatchV2's PREFIX fallback keeps a length floor separately
  // (unlimited countdown guesses make 2-letter prefix fishing cheap).
  const tokens = answerTokens(normalizedInput);
  if (tokens.length === 0) return false;
  return tokens.some((token) => !PARTICLE_STOPLIST.has(token));
}

/** Prefix fishing on countdown is cheap (unlimited guesses) — keep a floor there. */
function prefixGuessAllowed(normalizedInput: string): boolean {
  if (!wholeWordAllowed(normalizedInput)) return false;
  return codePointLength(normalizedInput) >= MIN_WHOLE_WORD_LENGTH || /\d/.test(normalizedInput);
}

function matchNormalizedAcceptedAnswerV2(
  normalizedInput: string,
  normalizedAccepted: string
): { kind: AnswerMatchKind; distance: number } | null {
  if (!normalizedAccepted) return null;
  if (normalizedInput === normalizedAccepted) return { kind: 'exact', distance: 0 };

  // Spaceless: the input's joined form must EQUAL the joined form of the full
  // accepted answer or of a contiguous multi-token span of it ("დიმარია" ↔
  // the "დი მარია" part of "ანხელ დი მარია"; "van dijk" ↔ "vandijk").
  // Symmetric in spacing on BOTH sides, exact equality only — never a
  // substring — and the joined form must be ≥ SPACELESS_MIN_LENGTH points.
  const inputSpaceless = spacelessForm(normalizedInput);
  if (codePointLength(inputSpaceless) >= SPACELESS_MIN_LENGTH) {
    const tokens = answerTokens(normalizedAccepted);
    const nonParticle = tokens.map((token) => !PARTICLE_STOPLIST.has(token));
    // A matched span must carry real name content — "vander" joined from the
    // particles of "van der Vaart" identifies nobody, same rule as whole-word.
    if (
      inputSpaceless === spacelessForm(normalizedAccepted)
      && nonParticle.some(Boolean)
    ) {
      return { kind: 'spaceless', distance: 0 };
    }
    for (let start = 0; start < tokens.length - 1; start += 1) {
      let joined = tokens[start];
      let hasContent = nonParticle[start];
      for (let end = start + 1; end < tokens.length; end += 1) {
        joined += tokens[end];
        hasContent = hasContent || nonParticle[end];
        if (joined === inputSpaceless && hasContent) return { kind: 'spaceless', distance: 0 };
        if (joined.length > inputSpaceless.length) break;
      }
    }
    // Mirror: a spaced input matching one joined accepted TOKEN
    // ("ter stegen" ↔ the "terstegen" token inside "marc terstegen").
    if (normalizedInput.includes(' ')) {
      const index = tokens.indexOf(inputSpaceless);
      if (index >= 0 && nonParticle[index]) return { kind: 'spaceless', distance: 0 };
    }
  }

  if (wholeWordAllowed(normalizedInput) && containsWholeWord(normalizedAccepted, normalizedInput)) {
    return { kind: 'wholeWord', distance: 0 };
  }
  if (hasTokenAliasMatch(normalizedInput, normalizedAccepted)) {
    return { kind: 'alias', distance: 0 };
  }

  if (normalizedInput.length < 4) return null;

  // "Junior" typed alone is no slip in a word of a name ("Boca Juniors"), and nobody's "Junior" is met by a slip.
  const typoTargets = [normalizedAccepted, ...(JUNIOR.has(normalizedInput) ? [] : answerTokens(normalizedAccepted).filter((token) => !JUNIOR.has(token)))];
  let bestTypo: { kind: AnswerMatchKind; distance: number } | null = null;
  for (const target of typoTargets) {
    const allowedDistance = maxTypoDistance(target);
    if (allowedDistance <= 0) continue;
    const distance = editDistance(normalizedInput, target);
    if (distance <= allowedDistance) {
      if (!bestTypo || distance < bestTypo.distance) bestTypo = { kind: 'typo', distance };
    }
  }
  return bestTypo;
}

const V2_KIND_RANK: Record<AnswerMatchKind, number> = {
  exact: 4,
  spaceless: 3,
  wholeWord: 2,
  alias: 2,
  typo: 1,
};

export function matchAnswerV2(input: string, acceptedAnswers: string[], names: FootballerNames | null = currentFootballerNames()): AnswerMatchResult | null {
  return vetAnswerV2(input, acceptedAnswers, names).match
    ?? (namesFootballer(input, acceptedAnswers, names) ? { kind: 'reader', matchedAnswer: acceptedAnswers[0], distance: 0 } : null);
}

function vetAnswerV2(input: string, acceptedAnswers: string[], names: FootballerNames | null = currentFootballerNames()): VettedMatch<AnswerMatchResult<AnswerMatchKind>, AnswerMatchKind> {
  const normalizedInput = normalizeAnswer(input);
  if (!normalizedInput) return { match: null, vetoed: null };

  let best: AnswerMatchResult<AnswerMatchKind> | null = null;
  for (const acceptedAnswer of acceptedAnswers) {
    const match = matchNormalizedAcceptedAnswerV2(normalizedInput, normalizeAnswer(acceptedAnswer));
    if (!match) continue;
    if (
      !best
      || V2_KIND_RANK[match.kind] > V2_KIND_RANK[best.kind]
      || (V2_KIND_RANK[match.kind] === V2_KIND_RANK[best.kind] && match.distance < best.distance)
    ) {
      best = { kind: match.kind, matchedAnswer: acceptedAnswer, distance: match.distance };
    }
  }
  return best && vetoed(best.kind, normalizedInput, acceptedAnswers, names) ? { match: null, vetoed: best.kind } : { match: best, vetoed: null };
}

export function fuzzyMatchesAnswerV2(input: string, acceptedAnswers: string[]): boolean {
  return matchAnswerV2(input, acceptedAnswers) !== null;
}

/**
 * Countdown matching under v2 rules. Same shape as countdownMatch: candidates
 * are ranked by match kind; a guess matching MORE THAN ONE answer group at the
 * same strength is ambiguous and rejected; the prefix fallback is unchanged
 * except that it now respects the whole-word guard (a bare particle can no
 * longer prefix-claim a group).
 */
export function countdownMatchV2(
  evaluation: Extract<MatchQuestionEvaluation, { kind: 'countdown' }>,
  guess: string,
  foundIds: Set<string>,
  { minPrefixLength = MIN_PREFIX_LENGTH, minTypoLength = 0 }: CountdownMatchOptions = {}
): { id: string; display: Record<string, string> } | null {
  const normalizedGuess = normalizeAnswer(guess);
  if (!normalizedGuess) return null;

  const candidates: Array<{ id: string; display: Record<string, string>; match: AnswerMatchResult<AnswerMatchKind> }> = [];
  let vetoedRank = 0;
  for (const answerGroup of evaluation.answerGroups) {
    const { match, vetoed: refused } = vetAnswerV2(guess, answerGroup.acceptedAnswers);
    if (refused) { vetoedRank = Math.max(vetoedRank, V2_KIND_RANK[refused]); }
    if (match && !(match.kind === 'typo' && normalizedGuess.length < minTypoLength)) {
      candidates.push({ id: answerGroup.id, display: answerGroup.display, match });
    }
  }

  // exact + spaceless share ONE ambiguity tier: separator removal is an exact
  // equivalence, so a guess exact in group A and spaceless in group B is the
  // same string resolving to two answers — ambiguous, not claimable.
  const kindTiers: AnswerMatchKind[][] = [['exact', 'spaceless'], ['wholeWord'], ['alias'], ['typo']];
  for (const tier of kindTiers) {
    const matchesForTier = candidates.filter((candidate) => tier.includes(candidate.match.kind));
    if (matchesForTier.length > 0) {
      // It names an answer already found, typed again: that is no slip in another one.
      if (tier.includes('typo') && matchesForTier.length < candidates.length) return null;
      // A group refused for naming somebody else was a reading too: a match elsewhere no stronger than it is not the answer.
      const tierRank = Math.max(...matchesForTier.map((candidate) => V2_KIND_RANK[candidate.match.kind]));
      if (vetoedRank >= tierRank && (tier.includes('typo') || (tier.includes('wholeWord') && normalizedGuess.includes(' '))
        || matchesForTier.some((candidate) => candidate.match.kind === 'spaceless'))) return null;
      const uniqueGroupIds = new Set(matchesForTier.map((candidate) => candidate.id));
      if (uniqueGroupIds.size !== 1) return null;
      const candidate = matchesForTier[0];
      if (!foundIds.has(candidate.id)) {
        return { id: candidate.id, display: candidate.display };
      }
    }
  }

  // "Junior" alone names the one footballer known by it.
  if (JUNIOR.has(normalizedGuess)) {
    const known = evaluation.answerGroups.filter((group) => namesFootballer(guess, group.acceptedAnswers, currentFootballerNames(), { only: false }));
    return known.length === 1 && !foundIds.has(known[0].id) ? { id: known[0].id, display: known[0].display } : null;
  }

  if (normalizedGuess.length >= minPrefixLength && prefixGuessAllowed(normalizedGuess)) {
    const prefixCandidates: Array<{ id: string; display: Record<string, string> }> = [];
    for (const answerGroup of evaluation.answerGroups) {
      if (hasPrefixMatch(answerGroup.acceptedAnswers, normalizedGuess)) {
        prefixCandidates.push({ id: answerGroup.id, display: answerGroup.display });
      }
    }
    // A refused reading is stronger than any prefix: with one, a prefix is ambiguous and never wins.
    if (prefixCandidates.length === 1 && vetoedRank === 0) {
      const candidate = prefixCandidates[0];
      if (!foundIds.has(candidate.id)) return candidate;
    }
  }

  return null;
}
