import { sql } from '../../../db/index.js';
import { createBuscaminasService, buscaminasContent } from '../../buscaminas/buscaminas.service.js';
import { boardFor } from '../../codenames/codenames.word-days.js';
import * as codenames from '../../codenames/codenames.rules.js';
import { indexWordDay, publicWordState } from '../../codenames/codenames.word-daily.js';
import { WORDS_START } from '../../codenames/codenames.days.js';
import { conexionesContent, createConexionesService } from '../../conexiones/conexiones.service.js';
import { createDatoFalsoService, datoFalsoContent } from '../../dato-falso/dato-falso.service.js';
import { draftDayContent, draftPacks } from '../../draft/draft.content.js';
import { setupForDay } from '../../draft/draft-daily.service.js';
import { optionsFor } from '../../draft/draft.engine.js';
import * as draftRun from '../../draft/draft.run.js';
import type { Variant } from '../../draft/draft.rules.js';
import { createFootballRaceService, footballRaceContent } from '../../football-race/football-race.service.js';
import { GOALS_PER_DAY } from '../../minuto/minuto.constants.js';
import { goalSchema, minuteLeaks, minuteValue } from '../../minuto/minuto.goal.js';
import { createMinutoService, minutoContent } from '../../minuto/minuto.service.js';
import { compare, l10n } from '../../room/games/football-race/football-race.rules.js';
import { ROOM_LOCALES } from '../../room/room.types.js';
import type { GamePlayer, Sheet } from '../daily-player.sheet.js';
import { checkTexts, LOCALES, type Locale } from '../daily-player.texts.js';
import { footballRaceCountries } from '../../football-race/football-race.countries.js';
import { dailyPlayer, ofCountries } from './daily-kit.js';
import { kitDeps } from './typed-daily.js';

const NAMES = new Set(['name']);

/** Options a player chooses from: none empty, none twice in the language he reads. */
export function checkOptions(sheet: Sheet, piece: string, options: ReadonlyArray<Partial<Record<Locale, string | null>> & { en: string }>): void {
  for (const locale of LOCALES) {
    const shown = options.map((o) => (o[locale] ?? o.en).trim().toLocaleLowerCase(locale));
    const twice = shown.find((o, i) => shown.indexOf(o) !== i);
    if (twice !== undefined) sheet.fault('bad_numbers', `${piece}: two options read the same`, `"${twice}"`, locale);
  }
  sheet.ok();
}

export const minuto = dailyPlayer({
  id: 'minuto', name: 'Minuto', covers: ['minuto'], days: () => minutoContent.get(), refresh: () => minutoContent.invalidate(), stat: 'exact',
  async play(day, sheet, { runs }) {
    sheet.check(day.goals.length === GOALS_PER_DAY, 'bad_numbers', 'goals of the day', `${day.goals.length} goals, ${GOALS_PER_DAY} wanted`);
    for (const [i, goal] of day.goals.entries()) {
      const piece = `goal ${i + 1}`;
      checkTexts(sheet, piece, { home: goal.home.name, away: goal.away.name, scorer: goal.scorer.name }, { names: new Set(['home', 'away', 'scorer']) });
      const read = goalSchema.safeParse(goal);
      sheet.check(read.success, 'bad_numbers', piece, () => read.error?.issues.map((x) => x.message).join('; ') ?? '');
      const told = minuteLeaks(goal);
      sheet.check(told.length === 0, 'bad_numbers', `${piece} tells its minute`, () => told.join(', '));
    }
    const memory = runs();
    const game = createMinutoService({ ...kitDeps(memory), content: () => minutoContent.get() });
    let run = await game.start(day.day, memory.member as never);
    for (const [i, goal] of day.goals.entries()) {
      run = await game.guess(memory.member as never, run.run.id, run.run.version, minuteValue(goal.minute));
      sheet.check(run.state.settled?.diff === 0, 'refused', `goal ${i + 1}`, () => `the stored minute ${minuteValue(goal.minute)} was judged ${run.state.settled?.diff} minutes off`);
      if (!run.state.done) run = await game.next(memory.member as never, run.run.id, run.run.version);
    }
    sheet.check(run.state.done && run.state.exact === day.goals.length, 'cannot_finish', 'the day', () => `done: ${run.state.done}, exact ${run.state.exact}`);
  },
});

export const conexiones = dailyPlayer({
  id: 'conexiones', name: 'Conexiones', covers: ['conexiones-futboleras', 'conexiones'], days: () => conexionesContent.get(), refresh: () => conexionesContent.invalidate(), stat: 'secs',
  async play(day, sheet, { runs }) {
    const { board } = day;
    checkTexts(sheet, 'tiles', board.tiles.map((t) => ({ name: t.name })), { names: NAMES });
    checkTexts(sheet, 'groups', board.groups.map((g) => ({ link: g.link, note: g.note ?? undefined })));
    checkOptions(sheet, 'the sixteen tiles', board.tiles.map((t) => t.name as never));
    const memory = runs();
    const game = createConexionesService({ ...kitDeps(memory), content: () => conexionesContent.get() });
    let run = await game.start(day.day, memory.member);
    run = await game.open(memory.member, run.run.id, run.run.version);
    sheet.check(run.state.tiles.length === board.tiles.length, 'cannot_finish', 'the board', () => `${run.state.tiles.length} tiles shown`);
    // Three of one group and one of another: a mistake must be counted as one.
    const odd = [...board.groups[0]!.members.slice(0, 3), board.groups[1]!.members[0]!];
    run = await game.guess(memory.member, run.run.id, run.run.version, odd);
    sheet.check(run.state.mistakes === 1 && run.state.groups.length === 0, 'wrong_accepted', 'three of one group and one of another', 'counted as a group');
    for (const [i, group] of board.groups.entries()) {
      if (run.state.done) break;
      run = await game.guess(memory.member, run.run.id, run.run.version, group.members);
      sheet.check(run.state.groups.some((g) => g.id === group.id && !g.missed), 'refused', `group ${i + 1}: ${group.link.en}`, 'the four of the group were not taken for one');
    }
    sheet.check(run.state.done && run.state.won, 'cannot_finish', 'the day', 'every group named and the board is not won');
  },
});

export const datoFalso = dailyPlayer({
  id: 'dato-falso', name: 'Dato Falso', covers: ['dato-falso-futbolero', 'dato-falso'], days: () => datoFalsoContent.get(), refresh: () => datoFalsoContent.invalidate(), stat: 'rights',
  async play(day, sheet, { runs }) {
    for (const [i, card] of day.cards.entries()) {
      checkTexts(sheet, `card ${i + 1}`, { player: card.player.name, options: card.options.map((o) => o.label), explain: card.explain }, { names: new Set(['player']) });
      checkOptions(sheet, `card ${i + 1}`, card.options.map((o) => o.label));
    }
    const memory = runs();
    const game = createDatoFalsoService({ ...kitDeps(memory), content: () => datoFalsoContent.get() });
    let run = await game.start(day.day, memory.member);
    for (const [i, card] of day.cards.entries()) {
      run = await game.next(memory.member, run.run.id, run.run.version);
      memory.wait(3_000);
      // The third card is answered wrong on purpose.
      const option = i === 2 ? (card.fake + 1) % card.options.length : card.fake;
      run = await game.pick(memory.member, run.run.id, run.run.version, option);
      sheet.check(run.state.results.at(-1)?.right === (i !== 2), i === 2 ? 'wrong_accepted' : 'refused', `card ${i + 1}: ${card.player.name.en}`, () => `option "${card.options[option]!.label.en}" was judged the other way`);
    }
    sheet.check(run.state.done, 'cannot_finish', 'the day', 'every card answered and the run is not over');
  },
});

const raceAbroad = ofCountries(footballRaceCountries);
export const horserace = dailyPlayer({
  id: 'football-race', name: 'Horserace', covers: ['football-horserace', 'football-race'], days: () => footballRaceContent.get(), refresh: () => footballRaceContent.invalidate(), stat: 'picks',
  countries: { ...raceAbroad, of: raceAbroad.from },
  async play(day, sheet, { runs, days }) {
    const { data, racers } = day.race;
    const metricOf = new Map(data.metrics.map((m) => [m.id, m]));
    // Languages without a stored text are read from the game's own dictionary, as the screen does.
    const shown = (text: Parameters<typeof l10n>[0]) => Object.fromEntries(LOCALES.map((l) => [l, l10n(text, l)])) as { en: string };
    checkTexts(sheet, 'texts', {
      tournament: shown(data.tournament.label), eras: data.scopes.map((x) => shown(x.label)), families: data.families.map((x) => shown(x.label)),
      stats: data.metrics.filter((m) => data.stats.some((s) => s.metric === m.id)).map((x) => shown(x.label)), nations: racers.map((id) => shown(data.nations.find((n) => n.id === id)!.name)),
    });
    for (const nation of racers) {
      const memory = runs();
      const game = createFootballRaceService({ ...kitDeps(memory), content: days });
      let run = await game.start(day.day, memory.member as never);
      run = await game.choose(memory.member as never, run.run.id, run.run.version, nation);
      const order = [nation, ...racers.filter((r) => r !== nation)];
      const mine = data.stats.filter((s) => compare(s, metricOf.get(s.metric)!, order)?.leaders.includes(0));
      const others = data.stats.filter((s) => !mine.includes(s));
      for (const stat of [...mine, ...others]) {
        if (run.state.done) break;
        const before = run.state.positions[0]!;
        run = await game.pick(memory.member as never, run.run.id, run.run.version, stat.id);
        sheet.check((run.state.positions[0]! > before) === mine.includes(stat), 'refused', `${stat.id} for ${nation}`, 'the horse did not move as the numbers say');
      }
      sheet.check(run.state.done, 'cannot_finish', `the race as ${nation}`, 'every stat played and the race is not over');
      // A nation that leads nothing can never win: worth knowing, and part of the game.
      if (run.state.result !== 'won') sheet.note('a nation that cannot win the day');
    }
  },
});

export const buscaminas = dailyPlayer({
  id: 'buscaminas', name: 'Minesweeper', covers: ['buscaminas'], days: () => buscaminasContent.get(), refresh: () => buscaminasContent.invalidate(), stat: 'perfects',
  async play(day, sheet, { runs }) {
    for (const [i, round] of day.board.rounds.entries()) checkTexts(sheet, `round ${i + 1}`, round.prompt);
    const memory = runs();
    const game = createBuscaminasService({ ...kitDeps(memory), content: () => buscaminasContent.get() } as never);
    let run = await game.start(day.day, memory.member as never);
    for (const [i, round] of day.rounds.entries()) {
      sheet.check(round.ok.length > 0 && round.mines.length > 0, 'bad_numbers', `round ${i + 1}`, `${round.ok.length} right cards, ${round.mines.length} mines`);
      // The second round is lost on a mine, as people do.
      const cards = i === 1 && round.mines.length ? [round.ok[0]!, round.mines[0]!] : round.ok;
      for (const card of cards) {
        const said = await game.tap(memory.member as never, run.run.id, run.run.version, card);
        run = said;
        sheet.check(said.ok === round.okIds.has(card), round.okIds.has(card) ? 'refused' : 'wrong_accepted', `round ${i + 1}: ${card}`, () => `judged ${said.ok}`);
      }
      run = await game.next(memory.member as never, run.run.id, run.run.version);
    }
    sheet.check(run.state.done && run.state.dailyDone, 'cannot_finish', 'the day', 'every round played and the run is not over');
  },
});

// ── Codenames ──

type WordDay = NonNullable<ReturnType<typeof indexWordDay>>;
let wordDays: Promise<Map<string, WordDay>> | null = null;
/** The live store reads up to tomorrow only: the days further on are read here, by the same reader. */
const loadWordDays = async () => {
  const rows = await sql<Array<{ day: string; number: number; contentVersion: string; boards: unknown }>>`
    SELECT day::text AS day, number, content_version AS "contentVersion", boards FROM codenames_word_days WHERE day >= current_date - 1 AND day <= current_date + 45 ORDER BY day`;
  return new Map(rows.flatMap((r) => { const day = indexWordDay({ ...r, contentVersion: Number(r.contentVersion) }); return day ? [[r.day, day] as const] : []; }));
};
export const codenamesDaily = dailyPlayer<WordDay>({
  id: 'codenames', name: 'Codenames', covers: ['football-codenames', 'codenames'], days: () => (wordDays ??= loadWordDays()), refresh: () => { wordDays = null; }, stat: 'misses', startsOn: WORDS_START,
  async play(day, sheet) {
    for (const lang of sheet.playing(ROOM_LOCALES)) {
      const own = day.boards[lang];
      sheet.check(own !== undefined, 'text_missing', `the ${lang} board`, 'players of this language get the English words');
      const board = boardFor(day.boards, lang);
      if (own && lang !== 'en') {
        const english = new Set(day.boards.en.cards.map((c) => c.word.toLowerCase()));
        const left = own.cards.filter((c) => english.has(c.word.toLowerCase())).length;
        sheet.check(left < own.cards.length / 2, 'text_english', `the ${lang} board`, `${left} of 25 words are the English ones`);
      }
      checkOptions(sheet, `the ${lang} board`, board.cards.map((c) => ({ en: c.word })));
      const words = new Set(board.cards.map((c) => c.word.trim().toLocaleLowerCase(lang)));
      for (const [i, clue] of board.clues.entries()) sheet.check(!words.has(clue.word.trim().toLocaleLowerCase(lang)), 'bad_numbers', `the ${lang} board, clue ${i + 1}`, `the clue "${clue.word}" is a word on the board`);
      let state = { ...codenames.newState(), lang };
      for (const clue of board.clues) {
        for (const card of clue.cards) {
          if (state.done) break;
          state = { ...codenames.flip(state, board, board.cards.findIndex((c) => c.id === card.id)), lang };
        }
        if (!state.done && state.flips.at(-1)?.clue === state.clue) state = { ...codenames.stop(state, board), lang };
      }
      const shown = publicWordState(state, day.day, day.boards, { ranked: false });
      sheet.check(state.done && state.end === 'complete' && shown.misses === 0, 'cannot_finish', `the ${lang} board`, () => `every card of every clue flipped: ${shown.found} of ${shown.total} found, ended ${state.end}`);
    }
  },
});

// ── Draft ──

const VARIANTS: readonly Variant[] = ['budget', 'classic', 'knowledge'];
export const draft = dailyPlayer({
  id: 'draft', name: 'Football Draft', covers: ['football-draft', 'draft'], days: () => draftDayContent.get(), refresh: () => draftDayContent.invalidate(), stat: 'record',
  async play(day, sheet, { ctx }) {
    const u = await draftPacks.get(day.setup.release);
    sheet.check(u.leagues.some((l) => l.id === day.setup.leagueId), 'bad_numbers', 'the league', `${day.setup.leagueId} is not in the release`);
    for (const variant of VARIANTS) {
      const rand = ctx.rand(`draft ${day.day} ${variant}`);
      const run = { u, mode: 'daily' as const, setup: setupForDay({ ...day, universe: u } as never, variant) };
      let state = draftRun.newRunState();
      for (let i = 0; i < 40 && state.phase !== 'ready'; i += 1) {
        state = draftRun.spinMove(run, state);
        if (state.phase === 'ready') break;
        const thawed = draftRun.thaw(u, 'daily', run.setup, state);
        const options = optionsFor(thawed, 0);
        if (!sheet.check(options.length > 0, 'unfillable', `${variant}, squad ${i + 1}`, () => `nobody of ${thawed.spin.club} ${thawed.spin.season} can be signed`)) break;
        const signed = options[Math.floor(rand() * options.length)]!;
        state = draftRun.pickMove(run, state, variant === 'knowledge' ? draftRun.maskId(run.setup.seed, signed.id) : signed.id);
      }
      if (state.armed && state.phase === 'ready') state = draftRun.spinMove(run, state);
      const done = sheet.check(state.phase === 'ready', 'cannot_finish', `${variant}: the eleven`, () => `${state.picks.filter(Boolean).length} of 11 places filled`);
      if (!done) continue;
      const shown = draftRun.publicRun(run, draftRun.finishMove(run, state));
      sheet.check(shown.phase === 'result' && (shown.result?.season.matches.length ?? 0) > 0, 'cannot_finish', `${variant}: the season`, 'no season was played');
    }
  },
});

export const CHOICE_DAILIES: readonly GamePlayer[] = [minuto, conexiones, datoFalso, horserace, buscaminas, codenamesDaily, draft];
