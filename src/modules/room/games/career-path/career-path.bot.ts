import { withBots, type BotPolicy } from '../../kit/with-bots.js';
import type { RoomEngine } from '../../room.engine.js';
import { rankedSeatsChanged, textIn } from '../claim-duel/claim-duel.js';
import { CAREER_MS, CP_CAREERS, type Career, type CareerPathCommand, type CareerPathContent, type CareerPathState } from './career-path.engine.js';
import { careerPathRoomEngine } from './career-path.room.js';

/**
 * A computer seat for Career Path: it knows the footballer or it does not, with a chance that follows the career's
 * difficulty and its own strength, and passes when it does not. Set against people's daily Career Path scores
 * (production aggregates, 60 days to 2026-12-16, about 2,100 runs: 48% of careers named): a seat of strength 0.5 knows
 * about as many.
 */
export const CAREER_PATH_BOT_MODEL = 'career-path-bot-v1';
export const CAREER_PATH_BOT_DEFAULT_SKILL = 0.5;
const PEOPLE_RIGHT = { easy: 0.62, medium: 0.46, hard: 0.3 } as const;
const clamp01 = (x: number) => Math.min(1, Math.max(0, x));
export const namedChance = (skill: number, difficulty: Career['difficulty']): number =>
  Math.min(0.95, Math.max(0.08, PEOPLE_RIGHT[difficulty] + (clamp01(skill) - 0.5) * 0.6));

const policy: BotPolicy<CareerPathState, CareerPathContent, CareerPathCommand> = {
  decisionKey: (s, seat) => (s.phase === 'career' && !s.passed[seat] && s.tries[seat] === 0 ? `career:${s.career}` : null),
  decide(s, content, _seat, rand, skill) {
    const [roll, speed] = [rand(), rand()];
    const strength = clamp01(skill ?? CAREER_PATH_BOT_DEFAULT_SKILL);
    const career = content.careers[s.career];
    if (roll >= namedChance(strength, career.difficulty)) return { thinkMs: 11_000 + Math.floor(speed * 11_000), command: { type: 'pass', career: s.career } };
    const thinkMs = Math.min(CAREER_MS - 1_500, Math.round((5_000 + speed * 11_000) * (1.25 - strength * 0.5)));
    return { thinkMs, command: { type: 'guess', career: s.career, n: 0, text: textIn(career.answer, 'en').slice(0, 60) } };
  },
};

const ranked: RoomEngine<CareerPathContent, CareerPathState, CareerPathCommand, null> = {
  ...careerPathRoomEngine,
  seatsChanged: rankedSeatsChanged<CareerPathContent, 'intro' | 'career' | 'reveal', CareerPathState, CareerPathCommand>(careerPathRoomEngine, (s) => s.phase === 'reveal' && s.results.length >= CP_CAREERS),
  // A career the other player named first counts as attempted only when the seat tried or passed on it: being beaten to
  // it is left out of the total instead (it had no chance to finish its turn), unless it never tried at all.
  participation: (state) => state.status.map((_, seat) => {
    const attempted = state.results.filter((r) => r.tries[seat] > 0 || r.passed[seat]).length;
    const beaten = state.results.filter((r) => r.winner !== null && r.winner !== seat && r.tries[seat] === 0 && !r.passed[seat]).length;
    return { attempted, total: attempted === 0 ? state.results.length : state.results.length - beaten, scored: state.results.some((r) => r.winner === seat) };
  }),
  /** Careers closed. */
  unitsPlayed: (state) => state.results.length,
};

/** Version 2: the stored state wraps the game's (`game`, `bots`); friend rooms keep version 1. */
export const CAREER_PATH_ONLINE_VERSION = 2;
export const careerPathOnlineEngine = { ...withBots(ranked, policy), version: CAREER_PATH_ONLINE_VERSION };
