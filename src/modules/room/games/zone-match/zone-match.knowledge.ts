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
  /** How quick it is by nature (tempoOf); 1 is ordinary. */
  tempo?: number;
}
export const EMPTY_MIND: BotMind = { crowd: new Map(), leans: {} };

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));
const logit = (p: number) => Math.log(p / (1 - p));
const sigmoid = (z: number) => 1 / (1 + Math.exp(-z));

/** Right answers the crowd gives to a question nobody has rated, by its label (people in Kick Off, production, tags of 2026-12-24). */
const LABEL_RIGHT: Record<string, number> = { easy: 0.73, medium: 0.52, hard: 0.32 };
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
 * How long people take, measured on production (2026-12-22). A four-option question whose answers show after it (the old
 * ranked quiz, 10 s): 2.2 s from there in the middle when right and 3.3 s when wrong, a tenth of them within 1 s, spread
 * wide (log deviation 0.55 from one question to the next, 0.3 from one player to the next). Most answers come early, a
 * few in the dying second, and 2–3 in a hundred not at all. Half a second to read the answers, the rest is thinking (an
 * estimate on seven seconds: measure again once people have played on this clock). A number question on its 15 s: 8.4 s,
 * never under 4.
 */
const READ_MS = 500;
/** Nobody reads four answers and hits one sooner than this. */
const LEAST_MS = 600;
const THINK_MS = { knows: { easy: 1700, hard: 2250 }, guesses: { easy: 2150, hard: 2700 } };
const NUMBER_MS = { median: 8400, least: 4200, spread: 0.3 };
/** Of the answers that would come too late, the share that never comes; the others are rushed in just before the end. */
const TOO_LATE = 0.3;

/** How long a four-option answer would take this player once the answers show: longer the harder it is. `pace` is its share of people's thinking time. */
export function answerTimeMs(right: number, knows: boolean, pace: number, random: () => number = Math.random): number {
  const { easy, hard } = knows ? THINK_MS.knows : THINK_MS.guesses;
  const think = easy + (hard - easy) * clamp((0.9 - right) / 0.55, 0, 1);
  // (The least is a little different every time too: no two answers at the same millisecond.)
  return Math.max(LEAST_MS * (1 + 0.2 * random()), READ_MS * (1 + 0.1 * clamp(normal(random), -2, 2)) + think * pace * Math.exp(0.55 * normal(random)));
}

/** How long a typed number would take it. */
export function numberTimeMs(pace: number, random: () => number = Math.random): number {
  return Math.max(NUMBER_MS.least * (1 + 0.2 * random()), NUMBER_MS.median * Math.sqrt(pace) * Math.exp(NUMBER_MS.spread * normal(random)));
}

/** When the answer really goes in on a clock that ends at `deadline`: as planned, rushed in at the end, or never (Infinity). */
export function beatTheClock(at: number, deadline: number, random: () => number = Math.random): number {
  if (at <= deadline - 700) return at;
  // (A quarter of a second for the move itself to get through.)
  return random() < TOO_LATE ? Infinity : deadline - 250 - 1500 * random();
}

/** Some players are quick and some take their time, the same ones every match: a factor on the thinking time. */
export const tempoOf = (userId: string): number => Math.exp(0.45 * habit(userId, 'tempo'));

/** Men's World Cup finals: a question about one is answered with one, never with a year in between. */
const WORLD_CUPS = [1930, 1934, 1938, ...Array.from({ length: 40 }, (_, i) => 1950 + 4 * i)];

export interface NumberQuestion { value: number; step: number; prompt?: Readonly<Record<string, string>>; unit?: Readonly<Record<string, string>> }
/** What anybody knows before knowing the answer: the numbers it can be at all. */
interface Sense {
  least: number;
  most: number;
  /** The typical miss is never above this share of the value: junk people type ("1" for a year) counts in what is learned. */
  error: number;
  /** Which way people lean, where what they type can't tell (one "1" for a year outweighs every honest answer). */
  lean?: number;
  /** How often a round number is typed. */
  round: number;
  /** The only answers that make sense. */
  among?: readonly number[];
}

function senseOf({ value, step, prompt, unit }: NumberQuestion, thisYear: number): Sense {
  const asked = prompt?.en ?? '';
  const measure = unit?.en ?? '';
  const within = (least: number, most: number, error: number, round: number): Sense => ({ least: Math.min(least, value), most: Math.max(most, value), error, round });
  if (!measure && Number.isInteger(value) && value >= 1850 && value <= thisYear + 30 && (/\b(which|what) year\b|^when\b/i.test(asked) || !/\bhow (many|much)\b|\battendance\b/i.test(asked))) {
    // People miss a year by more the longer ago it was: 2–3 years on average for a recent one, 10 for the sixties (production, 2026-12-23).
    const typical = Math.min(11, 1 + 0.09 * Math.abs(thisYear - value));
    const cups = /\bworld cup\b/i.test(asked) && !/\b(born|club world cup)\b/i.test(asked) && WORLD_CUPS.includes(value);
    return {
      least: value - 3 * typical, most: value > thisYear ? value + 3 * typical : Math.min(thisYear, value + 3 * typical), error: typical / value, lean: 0, round: 0,
      ...(cups ? { among: WORLD_CUPS.filter((year) => year <= Math.max(thisYear, value)) } : {}),
    };
  }
  if (measure === 'cm') return within(160, 205, 0.025, 0);
  if (/\bhow old\b/i.test(asked)) return within(16, 42, 0.12, 0);
  if (/\bwhich minute\b/i.test(asked)) return within(1, value <= 90 ? 90 : 120, 2, 0.2);
  if (/\b(shirt|squad|jersey) number\b/i.test(asked)) return within(1, value <= 26 ? 26 : 99, 0.5, 0);
  if (/\bpoints\b/i.test(asked) && value >= 40) return within(40, 105, 0.12, 0.75);
  if (measure === 'fans' || /\battendance\b/i.test(asked)) return within(15_000, value <= 110_000 ? 110_000 : 200_000, 0.35, 0.75);
  // More matches than a player can have at one tournament or at all his World Cups, or more than anybody ever cost, makes no sense.
  const most = measure === 'matches' && /\bplay\b.*\bthe \d{4}\b/.test(asked) ? 8
    : measure === 'matches' && /\bworld cup matches\b/i.test(asked) ? 30
      : measure === '€M' ? 225 : Infinity;
  return within(Math.max(step, 0.4 * value - 2), Math.min(most, 2 * value + 2), 0.5, 0.75);
}

/** A typed guess: off by as much as people are on this question (times `miss`), mostly a round number, always one that makes sense. */
export function guessNumber(q: NumberQuestion, guess: QuestionCrowd['guess'], miss: number, random: () => number = Math.random, thisYear = new Date().getUTCFullYear()): number {
  const sense = senseOf(q, thisYear);
  const crowd = guess ?? DEFAULT_GUESS;
  const error = Math.min(crowd.error, sense.error);
  const bias = sense.lean ?? clamp(crowd.bias, -error, error);
  // Nobody answers with a number the question itself names (the 32 of a season 2031/32 is not one).
  const named = new Set((q.prompt?.en?.match(/(?<![\d/–-])\d+/g) ?? []).map(Number).filter((n) => n !== q.value));
  // A number that makes no sense is thought over again.
  for (let tries = 0; tries < 60; tries += 1) {
    // (A normal's typical miss is 0.67 of its deviation.)
    const raw = q.value * (1 + bias * Math.min(1, miss) + (error / 0.67) * miss * normal(random));
    let typed: number;
    if (sense.among) {
      typed = sense.among.reduce((best, x) => (Math.abs(x - raw) < Math.abs(best - raw) ? x : best));
    } else {
      const size = Math.abs(raw);
      const digit = 10 ** Math.floor(Math.log10(Math.max(1, size)));
      // Where people are nearly right to the unit, they type units; elsewhere they type 45, 120, 80,000.
      const round = error >= 0.05 && size >= 20 && random() < sense.round ? (digit / 10) * (size >= 100 && size < 3 * digit ? 1 : 5) : q.step;
      const grid = Math.max(q.step, round);
      typed = Number((Math.round(raw / grid) * grid).toFixed(3));
    }
    if (typed >= sense.least && typed <= sense.most && !named.has(typed)) return typed;
  }
  return q.value;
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
