// How a whole Tic Tac Toe board is shown to the Quality Reader (harness.quality-rules.ts): the shelf of boards and the daily
// board give it the same lines.

export const BOARD_READING = {
  about: 'A 3×3 board with three headings down and three across: a club or league somebody played for, his country, a trophy he won, his coach, a team mate, his position, his years. '
    + 'In each square the player types a footballer who fits both headings, against another player or against the clock; any right name counts and nobody can be used twice. The number behind each square is how many footballers count there. '
    + 'Look at every square by itself: could a fan of European and world football name somebody? A club or a league means having played there at any time, a coach having played under him at any club. '
    + 'GOOD: known headings, in every square somebody a fan can think of, some easy squares and some that need thinking; one hard square is fine. '
    + 'BAD: two or more headings hardly anybody knows, or a square even a real fan would leave empty (too obscure); two or more squares that a heading answers by itself, such as a club and the league it plays in, or the same heading twice (too obvious; one such square alone makes the board medium); '
    + 'a heading that can be understood two ways (confusing); a square nobody can fill at all is untrue: say so as a doubt. A league that is about one country may use its clubs.',
} as const;

/** Pure: one line for each heading down, with the headings across and how many footballers count. */
export const boardLines = (rows: readonly string[], columns: readonly string[], cells: readonly number[]): string[] =>
  cells.length === 9 ? rows.map((row, i) => `${row}: ${columns.map((c, j) => `${c} ${cells[i * 3 + j]}`).join(', ')}`) : [];
