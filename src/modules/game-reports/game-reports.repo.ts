import { sql } from '../../db/index.js';
import type { KnownPlatform } from '../../core/client-platform.js';
import type { DailyPlayer } from '../daily/daily.repo.js';
import type { GameReportBody } from './game-reports.schemas.js';
import type { ReportedItem } from './game-reports.resolver.js';

export type StoredReport = Pick<GameReportBody, 'game' | 'place' | 'context' | 'round' | 'kind' | 'locale'> & { typed: string | null; comment: string | null; platform: KnownPlatform | null; item: ReportedItem | null };

export const gameReportsRepo = {
  /** Stores a report unless its player already made it or has used the day's budget; one statement either way. */
  async file(r: StoredReport, player: DailyPlayer, dailyBudget: number): Promise<boolean> {
    const [userId, guestId] = player.kind === 'member' ? [player.userId, null] : [null, player.guestId];
    const rows = await sql`
      INSERT INTO game_reports (game, place, context, round, shelf, item_id, content_version, kind, typed, comment, locale, platform, user_id, guest_id)
      SELECT ${r.item?.game ?? r.game}, ${r.place}, ${r.context}, ${r.round ?? null}, ${r.item?.shelf ?? null}, ${r.item?.itemId ?? null}, ${r.item?.version ?? null}, ${r.kind},
             ${r.typed}, ${r.comment}, ${r.locale}, ${r.platform}, ${userId}, ${guestId}
       WHERE (SELECT count(*) FROM game_reports x WHERE ${userId === null ? sql`x.guest_id = ${guestId}` : sql`x.user_id = ${userId}`}
                AND x.source_ref IS NULL AND x.created_at > statement_timestamp() - interval '1 day') < ${dailyBudget}
      ON CONFLICT DO NOTHING RETURNING id`;
    return rows.length > 0;
  },
};
