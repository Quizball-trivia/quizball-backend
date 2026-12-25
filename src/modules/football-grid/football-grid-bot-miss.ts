import type { FootballGridBoardPlayer } from './football-grid-options.js';

/**
 * Whom a computer player "meant" by a wrong answer. A person's miss shows the rival the footballer they named, so a
 * computer player's names one too, or the missing name would say who is a computer. It must give nothing away: nobody
 * who fits a square still open is ever named. It names what a person often gets wrong, a footballer from a square
 * already claimed (of the same row or column first), else a well-known one from boards played lately who has no
 * place on this one. With neither, nobody: the rival reads that the name was not right, as for a person's typo.
 */

/** Of a square's answers (best known first), how many a miss is drawn from: names a person would plausibly try. */
const WELL_KNOWN = 8;
/** Well-known footballers of the boards this process has lately seen, newest last. */
const REMEMBERED = 400;
const remembered = new Map<string, FootballGridBoardPlayer>();

/** Every board a computer player sits at leaves its best-known names behind, for its misses on other boards. */
export function rememberFootballGridNames(boardPlayers: ReadonlyMap<number, readonly FootballGridBoardPlayer[]>): void {
  for (const players of boardPlayers.values()) {
    for (const player of players.slice(0, WELL_KNOWN)) {
      remembered.delete(player.playerId);
      remembered.set(player.playerId, player);
    }
  }
  for (const id of remembered.keys()) {
    if (remembered.size <= REMEMBERED) break;
    remembered.delete(id);
  }
}

const sharesClue = (a: number, b: number): boolean => a !== b && (Math.floor(a / 3) === Math.floor(b / 3) || a % 3 === b % 3);

export function footballGridBotMiss(input: {
  cellIndex: number;
  /** Every square's answers, best known first. */
  boardPlayers: ReadonlyMap<number, readonly FootballGridBoardPlayer[]>;
  claims: ReadonlyArray<{ cellIndex: number; footballPlayerId: string }>;
  /** 0..1, the bot's own draw for this turn. */
  unit: number;
  /** Tests: the names from other boards. */
  elsewhere?: readonly FootballGridBoardPlayer[];
}): FootballGridBoardPlayer | null {
  const claimed = new Set(input.claims.map((claim) => claim.cellIndex));
  const used = new Set(input.claims.map((claim) => claim.footballPlayerId));
  const cells = [...input.boardPlayers.keys()].sort((a, b) => a - b);
  // The square answered is open too: a miss is never one of its right answers.
  const helps = new Set(cells.filter((cell) => cell === input.cellIndex || !claimed.has(cell))
    .flatMap((cell) => (input.boardPlayers.get(cell) ?? []).map((player) => player.playerId)));
  // By name as well: a namesake of an open square's answer would hand the rival that answer.
  // (In every language the miss is shown in, and without accents, as an answer is read.)
  const plain = (name: string) => name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim().toLowerCase();
  const namesOf = (player: FootballGridBoardPlayer) => [player.name, player.nameKa, player.nameRu, player.nameEl, player.nameAr]
    .filter((name): name is string => Boolean(name)).map(plain);
  const helpNames = new Set(cells.filter((cell) => cell === input.cellIndex || !claimed.has(cell))
    .flatMap((cell) => (input.boardPlayers.get(cell) ?? []).flatMap(namesOf)));
  const nobodysAnswer = (player: FootballGridBoardPlayer) => !helps.has(player.playerId) && !used.has(player.playerId) && !namesOf(player).some((name) => helpNames.has(name));
  const closed = cells.filter((cell) => cell !== input.cellIndex && claimed.has(cell));
  const from = (pool: readonly number[]) => pool.flatMap((cell) => (input.boardPlayers.get(cell) ?? []).filter(nobodysAnswer).slice(0, WELL_KNOWN));
  const pools = [
    () => from(closed.filter((cell) => sharesClue(cell, input.cellIndex))),
    () => from(closed.filter((cell) => !sharesClue(cell, input.cellIndex))),
    () => (input.elsewhere ?? [...remembered.values()]).filter(nobodysAnswer),
  ];
  for (const pool of pools) {
    const names = [...new Map(pool().map((player) => [player.playerId, player])).values()];
    if (names.length > 0) return names[Math.min(names.length - 1, Math.floor(Math.max(0, input.unit) * names.length))];
  }
  return null;
}
