import type { KnownPlatform } from '../../core/client-platform.js';
import { logger } from '../../core/logger.js';
import type { DailyPlayer } from '../daily/daily.repo.js';
import { withoutContacts } from '../harness/harness.feedback.js';
import { gameReportsRepo } from './game-reports.repo.js';
import { resolveReported } from './game-reports.resolver.js';
import { COMMENT_MAX, TYPED_MAX, type GameReportBody } from './game-reports.schemas.js';

/** Reports one player may file in a day, all games together. */
export const REPORT_DAILY_BUDGET = 20;

/** Pure: a text as it is kept: on one line, without how to reach somebody. Null when nothing is left to read. */
export function keptText(text: string | undefined, max: number): string | null {
  const kept = withoutContacts((text ?? '').normalize('NFKC'))
    // Shorter numbers than the reader of feedback lets through: no answer in football has seven digits in a row.
    .replace(/\p{Nd}(?:[\s().-]?\p{Nd}){6,}/gu, '[number]')
    .replace(/\s+/g, ' ').trim().slice(0, max).trim();
  return /[\p{L}\p{N}]/u.test(kept.replace(/\[(email|link|handle|number)\]/g, '')) ? kept : null;
}

export const gameReportsService = {
  /** Never throws: a report is a favour from the player, and losing one must not disturb a game. */
  async file(body: GameReportBody, player: DailyPlayer, platform: KnownPlatform | null): Promise<boolean> {
    const typed = keptText(body.typed, TYPED_MAX);
    // "I was right" says nothing without the answer.
    if (body.kind === 'answer_right' && !typed) return false;
    try {
      const found = await resolveReported({ ...body, typed: typed ?? undefined }, player);
      if (!found) return false;
      const { game, place, context, round, locale } = body;
      // Not known to have been refused: a person reads it, and it never reaches the answer check as a refused answer.
      const words = found.unproven
        ? { kind: 'other' as const, typed: null, comment: keptText([typed, body.comment].filter(Boolean).join(' · '), COMMENT_MAX) }
        : { kind: body.kind, typed: found.typed === undefined ? typed : keptText(found.typed, TYPED_MAX), comment: keptText(body.comment, COMMENT_MAX) };
      if (words.kind === 'answer_right' && !words.typed) return false;
      return await gameReportsRepo.file({ game, place, context, round, locale, platform, ...words, refusalChecked: words.kind === 'answer_right' && found.checked === true, item: found.item, subject: found.subject?.slice(0, 200) ?? null }, player, REPORT_DAILY_BUDGET);
    } catch (error) {
      logger.warn({ err: error, game: body.game, place: body.place }, 'Game report not stored');
      return false;
    }
  },
};
