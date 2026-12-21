import { GRID_RANK_KEY, gridBotMmr } from '../football-grid/football-grid.rank.js';
import { db, rankLayerReady } from './rank.db.js';
import { FORMULA_VERSION, formulaFor, PLACEMENT_GAMES, REPEAT_FACTOR, REPEAT_FROM_MEETING, START_MMR } from './rank.formula.js';
import { rankRepo } from './rank.repo.js';

async function roomContest(matchId: string, viewer: string) {
  const admission = await rankRepo.admission(undefined, 'room', matchId);
  if (!admission || admission.seats.length !== 2) return null;
  const self = admission.seats.find(s => s.userId === viewer);
  const other = admission.seats.find(s => s.userId !== viewer);
  if (!self || self.kind === 'bot' || self.unrated || !other) return null;
  const [live] = await db()`SELECT 1 FROM room_matches WHERE id = ${matchId} AND status IN ('ready', 'active')`;
  if (!live) return null;
  return { game: admission.game_key, season: admission.season_id, version: admission.formula_version,
    opponent: other.userId, bot: other.kind === 'bot', pinned: other.ephemeral || other.unrated, fallback: other.mmr };
}

// Grid writes its admission at settlement. Use the season pinned when the series opened.
async function gridContest(matchId: string, viewer: string) {
  const [row] = await db()<Array<{ season: number; opponent: string; bot: boolean; tier: string | null }>>`
    SELECT s.rank_season_id AS season, p.user_id AS opponent, p.is_bot AS bot, m.bot_tier AS tier
    FROM football_grid_matches m JOIN football_grid_series s ON s.id = m.series_id
    JOIN football_grid_participants me ON me.match_id = m.match_id AND me.user_id = ${viewer}
    JOIN users u ON u.id = me.user_id
    JOIN football_grid_participants p ON p.match_id = m.match_id AND p.user_id <> me.user_id
    WHERE m.match_id = ${matchId} AND m.origin = 'random' AND s.rank_season_id IS NOT NULL
      AND NOT me.is_bot AND NOT u.is_guest AND m.phase IN ('handoff', 'loading', 'countdown')`;
  if (!row) return null;
  return { game: GRID_RANK_KEY, season: row.season, version: FORMULA_VERSION,
    opponent: row.opponent, bot: row.bot, pinned: row.bot, fallback: row.bot ? gridBotMmr(row.tier) : START_MMR };
}

/** Read-only estimate for the requesting seat. Settlement may include intervening results. */
export async function rankPreview(viewer: string, source: 'room' | 'grid', matchId: string) {
  if (!(await rankLayerReady())) return null;
  const contest = await (source === 'room' ? roomContest : gridContest)(matchId, viewer);
  if (!contest) return null;
  const { game, season, version, opponent, bot, fallback } = contest;
  const base = { source, matchId, game };
  const step = formulaFor(version);
  const mine = await rankRepo.rating(undefined, viewer, game, season);
  if (!step || !mine || mine.placement_played < PLACEMENT_GAMES) return base;
  const [other, meetings] = await Promise.all([
    contest.pinned ? null : rankRepo.rating(undefined, opponent, game, season),
    bot ? 0 : rankRepo.meetings(undefined, viewer, opponent, new Date()),
  ]);
  const repeat = meetings + 1 >= REPEAT_FROM_MEETING ? REPEAT_FACTOR : 1;
  const state = { mmr: Number(mine.mmr), rp: mine.rp, placementPlayed: mine.placement_played };
  const delta = (result: 'win' | 'loss' | 'draw') => step(state, Number(other?.mmr ?? fallback), result, repeat).deltaRp;
  return { ...base, deltas: { win: delta('win'), loss: delta('loss'), ...(source === 'grid' ? { draw: delta('draw') } : {}) } };
}
