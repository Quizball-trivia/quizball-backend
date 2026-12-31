import { sql, type TransactionSql } from '../../db/index.js';
import type { KnownPlatform } from '../../core/client-platform.js';
import type { DailyPlayer } from '../daily/daily.repo.js';
import type { GameReportBody } from './game-reports.schemas.js';
import type { ReportedItem } from './game-reports.resolver.js';

export type StoredReport = Pick<GameReportBody, 'game' | 'place' | 'context' | 'round' | 'kind' | 'locale'> & { typed: string | null; comment: string | null; platform: KnownPlatform | null; item: ReportedItem | null; subject: string | null; /** The path it came in by asked the game whether it refused this answer to this player. */ refusalChecked?: boolean };

export const gameReportsRepo = {
  /** Stores a report unless its player already made it or has used the day's budget. */
  async file(r: StoredReport, player: DailyPlayer, dailyBudget: number): Promise<boolean> {
    const [userId, guestId] = player.kind === 'member' ? [player.userId, null] : [null, player.guestId];
    return sql.begin(async (t: TransactionSql) => {
      const tx = t as unknown as typeof sql;
      // One report of a player at a time, so that several sent at once cannot all find the budget unused. (Its own statement: the count must see what the one before it stored.)
      await tx`SELECT pg_advisory_xact_lock(hashtext('game_reports'), hashtext(${(userId ?? guestId)!}))`;
      const rows = await tx`
        INSERT INTO game_reports (game, place, context, round, shelf, item_id, content_version, kind, typed, comment, subject, locale, platform, user_id, guest_id, refusal_checked)
        SELECT ${r.item?.game ?? r.game}, ${r.place}, ${r.context}, ${r.round ?? null}, ${r.item?.shelf ?? null}, ${r.item?.itemId ?? null}, ${r.item?.version ?? null}, ${r.kind},
               ${r.typed}, ${r.comment}, ${r.subject}, ${r.locale}, ${r.platform}, ${userId}, ${guestId}, ${r.kind === 'answer_right' ? r.refusalChecked === true : null}
         WHERE (SELECT count(*) FROM game_reports x WHERE ${userId === null ? tx`x.guest_id = ${guestId}` : tx`x.user_id = ${userId}`}
                  AND x.source_ref IS NULL AND x.created_at > now() - interval '1 day') < ${dailyBudget}
        ON CONFLICT DO NOTHING RETURNING id`;
      return rows.length > 0;
    }) as Promise<boolean>;
  },
};
