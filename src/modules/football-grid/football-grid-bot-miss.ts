import type { FootballGridBoardPlayer } from './football-grid-options.js';

/**
 * Whom a computer player "meant" by a wrong answer. A person's miss shows the rival the footballer they named, so a
 * computer player's has to name one too, or the missing name would say who is a computer. It names what a person
 * most often gets wrong: a footballer who fits one of the square's two clues and not the other, taken from the
 * squares of the same row and column. A square that is already claimed is used first (nobody can use its answers any
 * more, so the name gives nothing away); only without one does it come from a square still open, as a person's does.
 */

/** Of a square's answers (best known first), how many a miss is drawn from: names a person would plausibly try. */
const WELL_KNOWN = 8;

const sharesClue = (a: number, b: number): boolean => a !== b && (Math.floor(a / 3) === Math.floor(b / 3) || a % 3 === b % 3);

export function footballGridBotMiss(input: {
  cellIndex: number;
  /** Every square's answers, best known first. */
  boardPlayers: ReadonlyMap<number, readonly FootballGridBoardPlayer[]>;
  claims: ReadonlyArray<{ cellIndex: number; footballPlayerId: string }>;
  /** 0..1, the bot's own draw for this turn. */
  unit: number;
}): FootballGridBoardPlayer | null {
  const fits = new Set((input.boardPlayers.get(input.cellIndex) ?? []).map((player) => player.playerId));
  const used = new Set(input.claims.map((claim) => claim.footballPlayerId));
  const claimed = new Set(input.claims.map((claim) => claim.cellIndex));
  const cells = [...input.boardPlayers.keys()].filter((cell) => cell !== input.cellIndex).sort((a, b) => a - b);
  const pools = [
    cells.filter((cell) => sharesClue(cell, input.cellIndex) && claimed.has(cell)),
    cells.filter((cell) => sharesClue(cell, input.cellIndex) && !claimed.has(cell)),
    cells.filter((cell) => !sharesClue(cell, input.cellIndex)),
  ];
  for (const pool of pools) {
    const seen = new Set<string>();
    const names = pool.flatMap((cell) => (input.boardPlayers.get(cell) ?? [])
      .filter((player) => !fits.has(player.playerId) && !used.has(player.playerId))
      .slice(0, WELL_KNOWN))
      .filter((player) => !seen.has(player.playerId) && Boolean(seen.add(player.playerId)));
    if (names.length > 0) return names[Math.min(names.length - 1, Math.floor(Math.max(0, input.unit) * names.length))];
  }
  return null;
}
