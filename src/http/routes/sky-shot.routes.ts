import { guestSessionRequired } from '../../modules/daily/daily.errors.js';
import { skyShotController } from '../../modules/sky-shot/sky-shot.controller.js';
import { answerSchema, dayQuerySchema, moveSchema, reviewQuerySchema, startSchema } from '../../modules/wordgame-daily/wordgame-daily.shared.js';
import { createDailyGameRouter } from './daily-game.router.js';

/**
 * Sky Shot, the solo daily. A run is seven prompts: seven `next`, and an answer or a few per prompt (a wrong one blocks
 * the input for a second); guests can practise today without ranking.
 */
export const skyShotRoutes = createDailyGameRouter({
  name: 'sky-shot',
  guestBudget: { address: 6_000, session: 1_000 },
  guestSessionRequired,
  schemas: { start: startSchema, dayQuery: dayQuerySchema, reviewQuery: reviewQuerySchema },
  start: skyShotController.start,
  moves: [
    { path: 'next', schema: moveSchema, handler: skyShotController.next },
    { path: 'answer', schema: answerSchema, handler: skyShotController.answer },
  ],
  current: skyShotController.current,
  boards: skyShotController.boards,
  review: skyShotController.review,
  leaderboard: skyShotController.leaderboard,
  extra: (router, kit) => {
    router.get('/streak', kit.varyOnPlayer, kit.optionalPlayer, kit.limiter(60), skyShotController.streak);
  },
});
