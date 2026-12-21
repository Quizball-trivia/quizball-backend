import { config } from '../../core/config.js';
import { logger } from '../../core/logger.js';
import { activeRelease, draftPacks } from '../draft/draft.content.js';
import { closeRankedGame, reopenRankedGame } from '../rank/rank.games.js';
import { onlineGame } from './online.registry.js';

/**
 * Checks, when the queue service starts, that each ranked queue whose table comes from configuration can be dealt.
 * Football Draft: ONLINE_DRAFT_LEAGUE must be a league of the active pack with squads in the queue's era; otherwise the
 * Draft queue is closed on this process with a loud log (its card and route then show it as not open), instead of every
 * search ending unseated. Run again by the caller until the pack could be read.
 */
export async function checkOnlineTables(): Promise<'ok' | 'closed' | 'unknown'> {
  if (!config.SEASON3_RANKED_ENABLED && !config.SEASON3_RANKED_GAMES.includes('draft')) return 'ok';
  const options = onlineGame('draft')?.options as { leagueId: string; era: 'all' | 'modern' | 'legends' } | undefined;
  if (!options) return 'ok';
  let pack;
  try {
    pack = await draftPacks.get(await activeRelease());
  } catch (error) {
    logger.warn({ err: error }, 'Ranked Football Draft: the active pack could not be read; the league setting is not checked yet');
    return 'unknown';
  }
  if (pack.leagues.some((l) => l.id === options.leagueId) && pack.hasEra(options.leagueId, options.era)) {
    reopenRankedGame('draft');
    return 'ok';
  }
  closeRankedGame('draft', 'unknown_league');
  logger.error({ league: options.leagueId, leagues: pack.leagues.map((l) => l.id) },
    'ONLINE_DRAFT_LEAGUE is not a league of the active Football Draft pack: the ranked Draft queue is CLOSED on this process until the setting is fixed');
  return 'closed';
}
