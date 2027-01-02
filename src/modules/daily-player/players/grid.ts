import { sql } from '../../../db/index.js';
import { footballGridEligibilityRepo } from '../../football-grid/football-grid-eligibility.repo.js';
import { footballGridJudge } from '../../football-grid/football-grid-judge.service.js';
import { labelGaps, playerNameGaps, type Names } from '../../football-grid/football-grid.languages.js';
import { footballGridRepo } from '../../football-grid/football-grid.repo.js';
import { footballGridSoloService } from '../../football-grid/football-grid-solo.service.js';
import type { FootballGridBoardView } from '../../football-grid/football-grid.types.js';
import { createGridDailyService, gridDailyContent } from '../../grid-daily/grid-daily.service.js';
import { famousFootballers } from '../daily-player.names.js';
import type { GamePlayer, PlayContext, Sheet, Unit } from '../daily-player.sheet.js';
import { LOCALES, type Locale } from '../daily-player.texts.js';
import { nameKey, typeRight, typeWrong, wrongFootballers, type Right } from '../daily-player.typing.js';
import { gridDailyCountries } from '../../grid-daily/grid-daily.countries.js';
import { dailyPlayer, localesFor, ofCountries } from './daily-kit.js';
import { kitDeps, questionOf, reports, someOf } from './typed-daily.js';

const CELLS = [0, 1, 2, 3, 4, 5, 6, 7, 8];
interface Answers { /** Best known first. */ cells: string[][]; right(pid: string): Right }

async function answersOf(boardId: string, versionId: string | null): Promise<Answers> {
  const names = new Map<string, Right>();
  const cells: string[][] = CELLS.map(() => []);
  if (versionId) {
    const board = await footballGridJudge.getJudgedBoard(boardId, versionId);
    for (const cell of CELLS) cells[cell] = (board.boardPlayers.get(cell) ?? []).map((p) => p.playerId);
    for (const [pid, p] of board.playerNamesById) names.set(pid, { en: p.nameEn, names: { ka: p.nameKa, ru: p.nameRu, el: p.nameEl, ar: p.nameAr } });
  } else {
    for (const a of (await footballGridRepo.getBoardAnswersByBoard(boardId))?.answers ?? []) {
      cells[a.cellIndex]?.push(a.footballPlayerId);
      names.set(a.footballPlayerId, { en: a.playerNameEn, names: { ka: a.playerNameKa, ru: a.playerNameRu, el: a.playerNameEl, ar: a.playerNameAr } });
    }
  }
  return { cells, right: (pid) => names.get(pid) ?? { en: pid } };
}

/** Nine different footballers, one for each square; null when the board cannot be filled. A footballer counts once a board. */
export function fillBoard(cells: ReadonlyArray<readonly string[]>): string[] | null {
  const heldBy = new Map<string, number>();
  const place = (cell: number, tried: Set<string>): boolean => {
    for (const pid of cells[cell]!) {
      if (tried.has(pid)) continue;
      tried.add(pid);
      const other = heldBy.get(pid);
      if (other === undefined || place(other, tried)) { heldBy.set(pid, cell); return true; }
    }
    return false;
  };
  if (!cells.every((_, cell) => place(cell, new Set()))) return null;
  const out: string[] = [];
  for (const [pid, cell] of heldBy) out[cell] = pid;
  return out;
}

const title = (view: FootballGridBoardView, cell: number) => `${view.rows[Math.floor(cell / 3)]!.labelEn} and ${view.columns[cell % 3]!.labelEn}`;

function checkLabels(sheet: Sheet, view: FootballGridBoardView): void {
  for (const l of LOCALES) sheet.readIn.add(l);
  for (const c of [...view.rows, ...view.columns]) {
    const label = Object.fromEntries(LOCALES.map((l) => [l, (c as unknown as Record<string, string | null>)[`label${l[0]!.toUpperCase()}${l.slice(1)}`]])) as Names;
    const gaps = labelGaps(c.family, label);
    if (!gaps.length) sheet.ok();
    for (const locale of gaps) sheet.fault(label[locale]?.trim() ? 'text_english' : 'text_missing', `row or column ${c.labelEn}`, `"${label[locale] ?? ''}"`, locale);
  }
}

const versionFor = (boardId: string) => footballGridEligibilityRepo.getActiveVersionForBoard(sql as never, boardId, false);

async function checkBoard(sheet: Sheet, boardId: string, versionId: string | null, open: (cell: number) => string, game: string, ctx: PlayContext): Promise<{ way: string[] | null; answers: Answers; view: FootballGridBoardView }> {
  const rand = ctx.rand(`grid ${boardId}`);
  const [view, answers] = [await footballGridRepo.getBoardView(boardId), await answersOf(boardId, versionId)];
  checkLabels(sheet, view);
  for (const cell of CELLS) sheet.check(answers.cells[cell]!.length > 0, 'unfillable', title(view, cell), 'the square has no answer');
  const way = fillBoard(answers.cells);
  sheet.check(way !== null, 'unfillable', 'the whole board', 'the nine squares cannot be filled with nine different footballers');
  for (const cell of CELLS) {
    const pids = answers.cells[cell]!;
    if (!pids.length) continue;
    const { judge } = await questionOf(game, open(cell));
    for (const pid of someOf(pids, 1, rand)) {
      const right = answers.right(pid);
      const gaps = playerNameGaps(right.names ?? {});
      if (gaps.length) sheet.note('footballer without his name in every language');
      await typeRight(sheet, title(view, cell), judge, right, { people: true });
    }
    const rights = new Set(pids.map((pid) => nameKey(answers.right(pid).en)));
    await typeWrong(sheet, title(view, cell), judge,
      wrongFootballers(pids.slice(0, 6).map(answers.right), famousFootballers().filter((f) => !rights.has(nameKey(f))), rand, 2).filter((w) => !rights.has(nameKey(w.name))), rights);
  }
  return { way, answers, view };
}

const gridAbroad = ofCountries(gridDailyCountries);
export const dailyGrid = dailyPlayer({
  id: 'grid-daily', name: 'Daily Tic Tac Toe', covers: ['mini-football-grid', 'grid-daily', 'grid_daily'], days: () => gridDailyContent.get(), refresh: () => gridDailyContent.invalidate(), stat: 'speed',
  countries: { ...gridAbroad, of: gridAbroad.from },
  async play(day, sheet, { runs, ctx, days }) {
    const pinned = await footballGridJudge.pinForNew(undefined, { boardId: day.boardId, surface: 'daily', cohortKey: `daily-player ${day.day}` });
    const { way, answers, view } = await checkBoard(sheet, day.boardId, pinned, (cell) => `${day.day}:${cell}`, 'daily-tic-tac-toe', ctx);
    if (!way) return;
    for (const locale of sheet.playing(localesFor(day.day, ctx))) {
      const memory = runs();
      const game = createGridDailyService({
        ...kitDeps(memory), content: days, board: async () => view, judge: (input: Parameters<typeof footballGridSoloService.judge>[0]) => footballGridSoloService.judge(input), pinJudgeVersion: async () => pinned,
        samples: async () => [] as never, refusal: async () => null, reports,
      } as never);
      let run = await game.start(day.day, memory.member as never);
      run = await game.kickOff(memory.member as never, run.run.id, run.run.version);
      let asked = 0;
      for (const cell of CELLS) {
        memory.wait(5_000);
        const right = answers.right(way[cell]!);
        const typed = right.names?.[locale as Locale] ?? right.en;
        const said = await game.guess(memory.member as never, { day: day.day, runId: run.run.id, version: run.run.version, cellIndex: cell, text: typed });
        run = said;
        sheet.check(said.outcome === 'correct' || said.outcome === 'ambiguous', 'refused', `${title(view, cell)}: ${right.en}, playing in ${locale}`, () => `typed "${typed}": ${said.outcome}`);
        if (said.outcome === 'ambiguous') { asked += 1; sheet.note('full name asked back'); }
      }
      // A name two footballers share is asked back and spends nothing: only a refused one keeps the board open.
      sheet.check(run.state.done || run.state.cells.filter(Boolean).length + asked >= 9, 'cannot_finish', `the board in ${locale}`, () => `${run.state.cells.filter(Boolean).length} of 9 squares filled`);
    }
  },
});

/** Boards the online game and same-phone play deal from. */
export const gridBoards: GamePlayer = {
  id: 'tic-tac-toe', name: 'Tic Tac Toe (online boards)', covers: ['mini-football-grid', 'tic-tac-toe'],
  async units(ctx): Promise<Unit[]> {
    const boards = await sql<Array<{ id: string }>>`
      SELECT c.board_id AS id FROM football_grid_judge_versions v JOIN football_grid_board_certifications c ON c.judge_version_id = v.id AND c.status = 'certified'
       WHERE v.status = 'active' ORDER BY md5(c.board_id::text || ${ctx.today}) LIMIT ${ctx.sample}`;
    if (!boards.length) return [{ day: null, id: 'boards', play: async (sheet) => { sheet.check(false, 'missing', 'boards', 'no board can be dealt under the active answer list'); } }];
    return boards.map(({ id }) => ({ day: null, id: `board ${id.slice(0, 8)}`, play: async (sheet) => { await checkBoard(sheet, id, await versionFor(id), (cell) => `${id}:${cell}`, 'tic-tac-toe', ctx); } }));
  },
};
