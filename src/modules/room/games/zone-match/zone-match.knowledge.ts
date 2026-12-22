import { sql } from '../../../../db/index.js';
import { logger } from '../../../../core/logger.js';

/**
 * What a computer player knows. Every question carries how the crowd answers it (the share of players picking each
 * option: an estimate made once, then real players' answers as they come in — room_item_crowd). A player of ordinary
 * strength answers like the crowd; a stronger one knows more of everything, a weaker one less. So nobody misses what
 * everyone knows and then gets the obscure one right, and a wrong answer is the one people actually fall for.
 *
 * Server only: nothing here may enter a match's content or a seat's view (it points at the right answer).
 */

export interface QuestionCrowd {
  /** Share of players picking each option, in the question's own order (sums to 1). */
  options?: readonly number[];
  /** A number question: how far off a typical guess is, and which way the crowd leans (shares of the true value). */
  guess?: { error: number; bias: number };
}

export interface BotMind {
  crowd: ReadonlyMap<string, QuestionCrowd>;
  /** How much better (or worse) than its usual self it is per category, on the log-odds scale. */
  leans: Readonly<Record<string, number>>;
}
export const EMPTY_MIND: BotMind = { crowd: new Map(), leans: {} };

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));
const logit = (p: number) => Math.log(p / (1 - p));
const sigmoid = (z: number) => 1 / (1 + Math.exp(-z));

/** Right answers the crowd gives to a question nobody has rated, by its label (people in Kick Off, production 2026-12-22). */
const LABEL_RIGHT: Record<string, number> = { easy: 0.66, medium: 0.46, hard: 0.39 };
const DEFAULT_GUESS = { error: 0.2, bias: 0 };
/** Somebody who doesn't know still lands on the right option this often. */
const LUCK = 0.2;
/** The share of an ordinary mix of questions the crowd knows. */
const CROWD_KNOWS = 0.39;

const known = (right: number) => clamp((right - LUCK) / (1 - LUCK), 0.02, 0.98);

export function labelCrowd(difficulty: string | null | undefined, correctIndex: number): number[] {
  const right = LABEL_RIGHT[difficulty ?? ''] ?? LABEL_RIGHT.medium;
  return [0, 1, 2, 3].map((i) => (i === correctIndex ? right : (1 - right) / 3));
}

/** Strength (0..1) → how far above or below the crowd it is, on the log-odds scale: steps that earn their Elo in simulated matches. */
const ABILITY_AT_SKILL = [[0, -1.35], [0.3, -0.55], [0.5, 0], [0.7, 0.55], [0.83, 1.1], [0.915, 2.1], [0.97, 3.2], [1, 3.5]] as const;
export function abilityAt(skill: number): number {
  const s = clamp(skill, 0, 1);
  const next = Math.max(1, ABILITY_AT_SKILL.findIndex(([at]) => s <= at));
  const [fromSkill, from] = ABILITY_AT_SKILL[next - 1];
  const [toSkill, to] = ABILITY_AT_SKILL[next];
  return from + ((s - fromSkill) / (toSkill - fromSkill)) * (to - from);
}

/** How much of an ordinary mix of questions that player gets right. (The mix spreads out, so an average moves less than one question.) */
export const averageRight = (ability: number): number => LUCK + (1 - LUCK) * sigmoid(logit(CROWD_KNOWS) + ability / 1.15);

/** The chance this player simply knows the answer. */
export function knowsChance(options: readonly number[], correctIndex: number, ability: number): number {
  return sigmoid(logit(known(options[correctIndex])) + ability);
}

/** What a player who doesn't know picks among the open options: as the crowd that doesn't know does. */
export function guessOption(options: readonly number[], correctIndex: number, open: readonly number[], random: () => number = Math.random): number {
  const right = options[correctIndex];
  const weight = (i: number) => (i === correctIndex ? Math.max(0.02, right - known(right)) : options[i]) + 0.02;
  let roll = random() * open.reduce((sum, i) => sum + weight(i), 0);
  for (const i of open) {
    roll -= weight(i);
    if (roll < 0) return i;
  }
  return open[open.length - 1];
}

const normal = (random: () => number) => Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random());

/**
 * How long people take in Kick Off: right answers in shootouts, production 2026-12-22 (3,500 kicks: 3.5 s at the 10th
 * percentile, 5.5 s in the middle, 8.8 s at the 90th), less the half second or so a bot's own steps add to its plan.
 * A wrong answer takes longer; its time decides nothing.
 */
const ANSWER_TIME = {
  easy: { correct: { p10Ms: 2700, medianMs: 4500, logSigma: 0.36 }, wrong: { p10Ms: 3000, medianMs: 5600, logSigma: 0.36 } },
  hard: { correct: { p10Ms: 3000, medianMs: 5300, logSigma: 0.36 }, wrong: { p10Ms: 3300, medianMs: 6400, logSigma: 0.36 } },
};
/** How long the answer takes: what real players need when they know it and when they don't, longer the harder it is. */
export function answerTimeMs(right: number, knows: boolean, pace: number, random: () => number = Math.random): number {
  const { easy, hard } = ANSWER_TIME;
  const [from, to] = knows ? [easy.correct, hard.correct] : [easy.wrong, hard.wrong];
  const t = clamp((0.9 - right) / 0.55, 0, 1);
  const mix = (a: number, b: number) => a + (b - a) * t;
  return Math.max(mix(from.p10Ms, to.p10Ms), mix(from.medianMs, to.medianMs) * pace * Math.exp(mix(from.logSigma, to.logSigma) * normal(random)));
}

/** A typed guess: off by as much as people are on this question (times `miss`), mostly a round number. */
export function guessNumber(q: { value: number; step: number }, guess: QuestionCrowd['guess'], miss: number, random: () => number = Math.random): number {
  const { error, bias } = guess ?? DEFAULT_GUESS;
  // (A normal's typical miss is 0.67 of its deviation.)
  const off = bias * Math.min(1, miss) + (error / 0.67) * miss * normal(random);
  const raw = q.value * (1 + clamp(off, -0.8, 2));
  const size = Math.abs(raw);
  // Where people are nearly right to the unit (heights), they type units; elsewhere they type 45, 120, 80,000.
  const round = error >= 0.05 && size >= 20 && random() < 0.75 ? 10 ** (Math.floor(Math.log10(size)) - 1) * 5 : q.step;
  const grid = Math.max(q.step, round);
  return Number((Math.max(1, Math.round(raw / grid)) * grid).toFixed(3));
}

/** Categories a player of that country follows more than most. */
const HOME_TOPICS: Record<string, readonly string[]> = {
  ES: ['spain', 'la-liga', 'real-madrid', 'spain-world-cup', 'barcelona'],
  GB: ['premier-league', 'england', 'england-world-cup'],
  IT: ['seria-a', 'italia-italy', 'italy-world-cup', 'world-cup-italy-1990'],
  DE: ['germany', 'germany-world-cup', 'bundesliga', 'world-cup-germany-2006'],
  FR: ['france', 'league-1', 'france-world-cup', 'world-cup-france-1998'],
  BR: ['brazil', 'brazil-world-cup', 'world-cup-brazil-2014', 'pele-world-cup'],
  AR: ['argentina', 'argentina-world-cup', 'argentina-1978', 'maradona-world-cup', 'messi-world-cup'],
  PT: ['portugal', 'ronaldo-world-cup'],
  MX: ['world-cup-mexico-1986', 'mexico-1970'],
  RU: ['world-cup-russia-2018', 'soviet-union-world-cup'],
};
const CLUB_LEAGUE: ReadonlyArray<readonly [RegExp, readonly string[]]> = [
  [/real madrid/i, ['real-madrid', 'la-liga']],
  [/barcelona|atl[eé]tico/i, ['barcelona', 'la-liga']],
  [/arsenal|chelsea|liverpool|manchester|tottenham/i, ['premier-league']],
  [/milan|inter|juventus|napoli|roma/i, ['seria-a']],
];

/** −1…1, the same for this player and this category every time. */
function habit(userId: string, categoryId: string): number {
  let hash = 0x811c9dc5;
  for (const ch of `${userId}|${categoryId}`) hash = Math.imul(hash ^ ch.charCodeAt(0), 0x01000193);
  hash ^= hash >>> 15;
  hash = Math.imul(hash, 0x2c1b3c6d);
  hash ^= hash >>> 12;
  return ((hash >>> 0) / 0x1_0000_0000) * 2 - 1;
}

export function topicLean(userId: string, categoryId: string, about: { slug?: string | null; country?: string | null; club?: string | null; affinity?: number | null } = {}): number {
  const slug = about.slug ?? '';
  const home = HOME_TOPICS[about.country ?? '']?.includes(slug) ? 0.6 : 0;
  const club = CLUB_LEAGUE.some(([name, slugs]) => name.test(about.club ?? '') && slugs.includes(slug)) ? 0.5 : 0;
  return clamp(0.35 * habit(userId, categoryId) + 3 * clamp(about.affinity ?? 0, -0.2, 0.2) + home + club, -0.9, 1.2);
}

/** A player's strong and weak categories: its own for good, its country's and its club's among the strong ones. */
export async function topicLeans(userId: string, categoryIds: readonly string[]): Promise<Record<string, number>> {
  let rows: Array<{ id: string; slug: string | null; country: string | null; club: string | null; affinity: number | null }> = [];
  try {
    rows = await sql<typeof rows>`
      SELECT c.id::text AS id, c.slug, u.country, p.favorite_club AS club, (p.category_affinities ->> c.slug)::float8 AS affinity
      FROM users u
      JOIN categories c ON c.id::text = ANY(${[...categoryIds]}::text[])
      LEFT JOIN synthetic_player_profiles p ON p.user_id = u.id
      WHERE u.id = ${userId}`;
  } catch (error) {
    logger.warn({ err: error }, 'Zone bot topics unavailable: its own habits only');
  }
  const known = new Map(rows.map((r) => [r.id, r]));
  return Object.fromEntries(categoryIds.map((id) => [id, topicLean(userId, id, known.get(id))]));
}
