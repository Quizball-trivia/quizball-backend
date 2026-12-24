import type { QuizballServer, QuizballSocket } from '../socket-server.js';
import { logger } from '../../core/logger.js';
import type { RatedSource } from '../../modules/rank/rank.types.js';
import { karmaService, KarmaVoteError } from '../../modules/karma/karma.service.js';

type Asked = { source: RatedSource; matchId: string };

export const karmaRealtimeService = {
  async handleGet(socket: QuizballSocket, data: Asked): Promise<void> {
    try {
      socket.emit('karma:state', await karmaService.forMatch(socket.data.user.id, data.source, data.matchId));
    } catch (error) {
      logger.warn({ err: error, ...data }, 'Karma unavailable');
    }
  },

  async handleAnswer(io: QuizballServer, socket: QuizballSocket, data: Asked, answer: { start: true } | { yes: boolean }): Promise<void> {
    try {
      const people = await karmaService.answer(socket.data.user.id, data.source, data.matchId, answer);
      for (const userId of people) io.to(`user:${userId}`).emit('karma:changed');
    } catch (error) {
      if (!(error instanceof KarmaVoteError)) logger.warn({ err: error, ...data }, 'Karma vote failed');
      // Refused (too late, already asked): the screen shows what is true now.
      await this.handleGet(socket, data);
    }
  },

  /** True: the player still has to wait after a leave, and was told so. */
  async refuseSearch(socket: QuizballSocket): Promise<boolean> {
    const userId = socket.data.user?.id;
    const waiting = userId ? await karmaService.blockedUntil(userId) : null;
    if (!waiting?.blockedUntil) return false;
    socket.emit('karma:blocked', { score: waiting.score, band: waiting.band, waitMs: Math.max(0, Date.parse(waiting.blockedUntil) - Date.now()) });
    return true;
  },
};
