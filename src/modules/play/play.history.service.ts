import { AppError, ErrorCode } from '../../core/errors.js';
import { ONLINE_GAMES, ONLINE_TABLES } from '../online/online.registry.js';
import { playHistoryRepo } from './play.history.repo.js';
import {
  RECENT, ROW_LIMIT, historyGame, soloSummary, supportedModes, topRival, versusEntry, versusSummary,
  type GameHistory, type HistoryMode, type HistoryPlayer, type VersusRow,
} from './play.history.rules.js';

/**
 * The member's record in one game (by card slug). Never cached on the server: a game just finished shows at once, and
 * an opponent who deleted their account is never named from a stored answer.
 */
export async function gameHistory(rawUserId: string, slug: string): Promise<GameHistory> {
  const g = historyGame(slug);
  if (!g) throw new AppError('This game has no record', 404, ErrorCode.NOT_FOUND);
  const userId = rawUserId.toLowerCase();

  const [soloRows, versus] = await Promise.all([playHistoryRepo.solo(userId, g), playHistoryRepo.versus(userId, g)]);
  const online = versus.rows.filter((r) => r.mode === 'online');
  const friends = versus.rows.filter((r) => r.mode === 'friends');
  const rival = topRival(friends);
  const shown = [...online.slice(0, RECENT), ...friends.slice(0, RECENT)];
  // The rival's latest play too, so their name is there when it is older than the plays shown.
  const rivalPlay = rival ? friends.find((r) => r.opponentId === rival.opponentId) : undefined;
  const ids = [...new Set([...shown.map((r) => r.id), ...(rivalPlay ? [rivalPlay.id] : [])])];
  const players = await playHistoryRepo.opponents(userId, ids);
  const others = (r: VersusRow): HistoryPlayer[] => players.get(r.id) ?? [];
  const rivalPlayer = rival ? findPlayer(friends, players, rival.opponentId) : null;

  const solo = soloSummary(g, soloRows);
  const onlineSummary = versusSummary(online);
  const friendsSummary = versusSummary(friends);
  const modes: HistoryMode[] = [];
  if (solo) modes.push('solo');
  if (onlineSummary) modes.push('online');
  if (friendsSummary) modes.push('friends');
  const capped = new Set<HistoryMode>(versus.capped);
  if (soloRows.length >= ROW_LIMIT) capped.add('solo');

  return {
    game: slug,
    supports: supportedModes(g, (room) => Object.hasOwn(ONLINE_GAMES, room) || Object.hasOwn(ONLINE_TABLES, room)),
    modes,
    stat: g.stat,
    solo,
    online: onlineSummary ? { ...onlineSummary, recent: online.slice(0, RECENT).map((r) => versusEntry(r, others(r))) } : null,
    friends: friendsSummary
      ? { ...friendsSummary, recent: friends.slice(0, RECENT).map((r) => versusEntry(r, others(r))), rival: rival && rivalPlayer ? { player: rivalPlayer, wins: rival.wins, draws: rival.draws, losses: rival.losses } : null }
      : null,
    capped: [...capped].filter((mode) => modes.includes(mode)),
  };
}

/** The rival's name and picture, from a play against them (a rival who deleted their account has none: no rival line). */
function findPlayer(rows: readonly VersusRow[], players: Map<string, HistoryPlayer[]>, opponentId: string): HistoryPlayer | null {
  for (const r of rows) {
    const p = players.get(r.id)?.find((x) => x.id === opponentId);
    if (p) return { ...p, points: null, place: null };
  }
  return null;
}
