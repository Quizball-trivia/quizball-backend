import { rankService } from './rank.service.js';

/**
 * The asking seat's win/loss (and draw) Elo for the 1v1 showdown: the stakes pinned when the match was admitted, so the
 * numbers shown are the ones applied (placement games included). Null for anyone not playing a rated match.
 */
export async function rankPreview(viewer: string, source: 'room' | 'grid', matchId: string) {
  const s = await rankService.stakesFor(viewer, source, matchId);
  if (!s.game || s.state !== 'rated') return null;
  const base = { source, matchId, game: s.game };
  if (!s.stakes || s.stakes.length !== 2) return base;
  return { ...base, deltas: { win: s.stakes[0], loss: s.stakes[1], ...(s.draw !== undefined ? { draw: s.draw } : {}) } };
}
