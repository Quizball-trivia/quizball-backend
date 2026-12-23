import { foldArabic } from '../../../lib/arabic-fold.js';
/**
 * The classic dailies' answer matching, ported 1:1 from the web (frontend `src/lib/answerMatching.ts` and
 * `src/features/mini-games/lib/matching.ts`): the browser judged these games until Season 3, so the server judges them
 * with the same rules and a name accepted before is accepted now. Keep the two in step.
 */

const MIN_PREFIX_LENGTH = 3;

type MatchKind = 'exact' | 'wholeWord' | 'alias' | 'typo';
interface Match {
  kind: MatchKind;
  distance: number;
}

export function normalizeAnswer(value: string): string {
  return foldArabic(value)
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
    .replace(/ς/g, 'σ');
}

export function levenshtein(left: string, right: string): number {
  const matrix: number[][] = [];
  for (let row = 0; row <= right.length; row += 1) matrix[row] = [row];
  for (let column = 0; column <= left.length; column += 1) matrix[0][column] = column;
  for (let row = 1; row <= right.length; row += 1) {
    for (let column = 1; column <= left.length; column += 1) {
      matrix[row][column] = right[row - 1] === left[column - 1]
        ? matrix[row - 1][column - 1]
        : Math.min(matrix[row - 1][column - 1] + 1, matrix[row][column - 1] + 1, matrix[row - 1][column] + 1);
    }
  }
  return matrix[right.length][left.length];
}

function containsWholeWord(haystack: string, needle: string): boolean {
  if (haystack === needle) return true;
  if (haystack.startsWith(`${needle} `)) return true;
  if (haystack.endsWith(` ${needle}`)) return true;
  return haystack.includes(` ${needle} `);
}

const tokens = (value: string): string[] => value.split(' ').filter(Boolean);

const TOKEN_ALIASES = new Map([['man', 'manchester'], ['utd', 'united']]);
function tokensMatchByAlias(input: string, accepted: string): boolean {
  return input === accepted || TOKEN_ALIASES.get(input) === accepted || TOKEN_ALIASES.get(accepted) === input;
}

function hasTokenAliasMatch(input: string, accepted: string): boolean {
  const a = tokens(input);
  const b = tokens(accepted);
  if (a.length < 2 || a.length !== b.length) return false;
  return a.every((token, index) => tokensMatchByAlias(token, b[index]));
}

function maxTypoDistance(target: string): number {
  if (target.length < 5) return 0;
  return target.length > 6 ? 2 : 1;
}

function matchRank(kind: MatchKind): number {
  if (kind === 'exact') return 3;
  if (kind === 'wholeWord' || kind === 'alias') return 2;
  return 1;
}

function better(current: Match | null, next: Match): Match {
  if (!current) return next;
  const a = matchRank(current.kind);
  const b = matchRank(next.kind);
  if (a !== b) return b > a ? next : current;
  return next.distance < current.distance ? next : current;
}

function matchNormalized(input: string, accepted: string): Match | null {
  if (!accepted) return null;
  if (input === accepted) return { kind: 'exact', distance: 0 };
  if (containsWholeWord(accepted, input)) return { kind: 'wholeWord', distance: 0 };
  if (hasTokenAliasMatch(input, accepted)) return { kind: 'alias', distance: 0 };
  if (input.length < 4) return null;
  let best: Match | null = null;
  for (const target of [accepted, ...tokens(accepted)]) {
    const allowed = maxTypoDistance(target);
    if (allowed <= 0) continue;
    const distance = levenshtein(input, target);
    if (distance <= allowed) best = better(best, { kind: 'typo', distance });
  }
  return best;
}

function matchAccepted(input: string, accepted: string[]): Match | null {
  const normalized = normalizeAnswer(input);
  if (!normalized) return null;
  return accepted.reduce<Match | null>((best, answer) => {
    const match = matchNormalized(normalized, normalizeAnswer(answer));
    return match ? better(best, match) : best;
  }, null);
}

/** The free-text check of Who Am I, Career Path, Football Logic and Missing XI. */
export function fuzzyMatchesAnswer(input: string, accepted: string[]): boolean {
  return matchAccepted(input, accepted) !== null;
}

function hasPrefixMatch(accepted: string[], normalizedInput: string): boolean {
  return accepted.some((answer) => {
    const normalized = normalizeAnswer(answer);
    if (!normalized) return false;
    return normalized.startsWith(normalizedInput) || tokens(normalized).some((token) => token.startsWith(normalizedInput));
  });
}

export interface CountdownGroup {
  id: string;
  acceptedAnswers: string[];
}

/** Countdown: the one answer group a guess names (strongest match kind wins; ambiguity names none), unless found. */
export function countdownMatch(input: string, groups: CountdownGroup[], found: string[]): string | null {
  const normalized = normalizeAnswer(input);
  if (!normalized) return null;
  const foundSet = new Set(found);
  const candidates = groups
    .map((group) => ({ group, match: matchAccepted(input, group.acceptedAnswers) }))
    .filter((entry): entry is { group: CountdownGroup; match: Match } => entry.match !== null);
  for (const kind of ['exact', 'wholeWord', 'alias', 'typo'] satisfies MatchKind[]) {
    const ofKind = candidates.filter((candidate) => candidate.match.kind === kind);
    if (ofKind.length === 0) continue;
    if (new Set(ofKind.map((candidate) => candidate.group.id)).size !== 1) return null;
    const id = ofKind[0].group.id;
    if (!foundSet.has(id)) return id;
  }
  if (normalized.length < MIN_PREFIX_LENGTH) return null;
  const prefix = groups.filter((group) => hasPrefixMatch(group.acceptedAnswers, normalized));
  if (prefix.length !== 1) return null;
  return foundSet.has(prefix[0].id) ? null : prefix[0].id;
}

const GEORGIAN_TO_LATIN: Record<string, string> = {
  ა: 'a', ბ: 'b', გ: 'g', დ: 'd', ე: 'e', ვ: 'v', ზ: 'z', თ: 't', ი: 'i',
  კ: 'k', ლ: 'l', მ: 'm', ნ: 'n', ო: 'o', პ: 'p', ჟ: 'zh', რ: 'r', ს: 's',
  ტ: 't', უ: 'u', ფ: 'p', ქ: 'k', ღ: 'gh', ყ: 'q', შ: 'sh', ჩ: 'ch', ც: 'ts',
  ძ: 'dz', წ: 'ts', ჭ: 'ch', ხ: 'kh', ჯ: 'j', ჰ: 'h',
};

function normalizeName(value: string): string {
  let out = '';
  for (const ch of value) out += GEORGIAN_TO_LATIN[ch] ?? ch;
  return normalizeAnswer(out.replace(/ı/g, 'i').replace(/İ/g, 'i'));
}

/** Card Detective's name check (typo, accent and Georgian/Turkish transliteration tolerant). */
export function matchesName(input: string, accepted: string[]): boolean {
  const ni = normalizeName(input);
  if (!ni) return false;
  for (const answer of accepted) {
    const na = normalizeName(answer);
    if (!na) continue;
    if (ni === na) return true;
    const parts = na.split(' ');
    if (ni.length >= 4 && (parts.includes(ni) || na.includes(ni))) return true;
    const allowed = ni.length < 5 ? 1 : ni.length > 8 ? 3 : 2;
    for (const target of [na, ...parts]) {
      if (Math.abs(target.length - ni.length) > allowed) continue;
      if (levenshtein(ni, target) <= allowed) return true;
    }
  }
  return false;
}
