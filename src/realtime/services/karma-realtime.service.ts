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
      const { people, later } = await karmaService.answer(socket.data.user.id, data.source, data.matchId, answer);
      const tell = () => { for (const userId of people) io.to(`user:${userId}`).emit('karma:changed'); };
      tell();
      // An answer written ahead is told when it is given, like one tapped just then.
      for (const at of later) {
        setTimeout(() => {
          karmaService.movedAt(data.source, data.matchId, at).then((moved) => { if (moved) tell(); }, (error) => logger.warn({ err: error, ...data }, 'Karma vote could not be read'));
        }, Math.max(0, at - Date.now()) + 20).unref();
      }
    } catch (error) {
      if (!(error instanceof KarmaVoteError)) logger.warn({ err: error, ...data }, 'Karma vote failed');
      // Refused (too late, already asked): the screen shows what is true now.
      await this.handleGet(socket, data);
    }
  },
};
