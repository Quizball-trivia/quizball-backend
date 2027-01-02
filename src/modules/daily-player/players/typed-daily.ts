import { darts501Coverage } from '../../darts501/darts501.coverage.js';
import { createDarts501DailyService, darts501DailyContent, withBoards } from '../../darts501-daily/darts501-daily.service.js';
import { D501 } from '../../darts501/darts501.rules.js';
import { frozenUniverse, withUniverses } from '../../wordgame-daily/wordgame-daily.shared.js';
import { TRIAL_GAMES } from '../../harness/harness.answer-trial.games.js';
import type { TrialQuestion } from '../../harness/harness.answer-trial.js';
import { createNameChainDailyService, nameChainDailyContent } from '../../name-chain-daily/name-chain-daily.service.js';
import { createPistasService, pistasContent } from '../../pistas/pistas.service.js';
import { createSharedPlayerDailyService, sharedPlayerDailyContent } from '../../shared-player-daily/shared-player-daily.service.js';

import { isPeople } from '../../sky-shot/sky-shot.rules.js';
import { createSkyShotService, skyShotContent } from '../../sky-shot/sky-shot.service.js';
import { createTenableDailyService, tenableDailyContent, withDirectories } from '../../tenable-daily/tenable-daily.service.js';
import { tenableDirectories } from '../../tenable/tenable.directories.js';
import { SUGGEST_MAX, type Directory } from '../../tenable/tenable.identify.js';
import { shownName } from '../../tenable/tenable.names.js';
import { suggest } from '../../tenable/tenable.suggest.js';
import { famousFootballers, rightOf } from '../daily-player.names.js';
import type { MemoryRuns } from '../daily-player.runs.js';
import { pickSome, type GamePlayer } from '../daily-player.sheet.js';
import { checkTexts, LOCALES, type Locale } from '../daily-player.texts.js';
import { nameKey, typeRight, typeWrong, wrongFootballers, type Right } from '../daily-player.typing.js';
import { dailyPlayer, localesFor, ofCountries } from './daily-kit.js';
import { tenableCountries } from '../../tenable-daily/tenable-daily.countries.js';
import { sharedPlayerCountries } from '../../shared-player-daily/shared-player-daily.countries.js';

/** The game's own judge of one stored question, as HQ's Answer Tester asks it. */
export async function questionOf(game: string, id: string): Promise<TrialQuestion> {
  const question = await TRIAL_GAMES.find((g) => g.id === game)!.open(id);
  if (!question) throw new Error(`${game} cannot open ${id}`);
  return question;
}

export const reports = { file: async () => undefined } as never;
export const kitDeps = (runs: MemoryRuns) => ({ repo: runs.repo, contentStale: () => undefined, now: () => new Date(runs.now) });

const entityRight = (directory: Directory, eid: string): Right => ({
  en: directory.entity(eid)?.name ?? eid,
  names: Object.fromEntries(LOCALES.map((l) => [l, l === 'en' ? null : l === 'ka' ? directory.entity(eid)?.aliases.find((a) => /\p{Script=Georgian}/u.test(a) && (directory.kind !== 'player' || a.includes(' '))) ?? null : shownName(directory, eid, l)])),
});
/** Several men under one name: the player picks from the suggestions under the box, if the right one is there. */
const offers = (kind: string, release: string, eid: string, locale?: Locale) => async (typed: string): Promise<boolean> =>
  (await suggest(kind, release, typed.slice(0, SUGGEST_MAX), locale)).some((s) => s.eid === eid);
/** Best known and random ones: the famous name everybody types, and one nobody checked. */
export const someOf = <T>(best: readonly T[], n: number, rand: () => number): T[] => [...best.slice(0, n), ...pickSome(best.slice(n), n, rand)];

// ── Top 10 ──

const tenableDays = withDirectories(() => tenableDailyContent.get());
const tenableAbroad = ofCountries(tenableCountries);
export const tenable = dailyPlayer({
  id: 'tenable', name: 'Top 10', covers: ['tenable'], days: tenableDays, refresh: () => tenableDailyContent.invalidate(), stat: 'lives',
  countries: { ...tenableAbroad, of: (market) => withDirectories(tenableAbroad.from(market)) },
  async play(day, sheet, { runs, ctx, days }) {
    const { list, directory } = day;
    const rand = ctx.rand(`tenable ${day.day}`);
    const rights = list.slots.map((s) => entityRight(directory, s.eid));
    const people = list.kind === 'player';
    for (const locale of sheet.playing(localesFor(day.day, ctx))) {
      const memory = runs();
      const game = createTenableDailyService({ ...kitDeps(memory), content: days, reports });
      let run = await game.start(day.day, memory.member, undefined, locale);
      if (locale === 'en') checkTexts(sheet, 'list', { title: run.state.list.title, note: run.state.list.note });
      for (const [i, right] of rights.entries()) {
        if (run.state.done) break;
        const typed = right.names?.[locale] ?? right.en;
        run = await game.say(memory.member, run.run.id, run.run.version, typed, null);
        const { eid } = list.slots[i]!;
        if (run.state.last?.kind === 'ambiguous' && await offers(list.kind, list.release, eid, locale)(typed)) { sheet.note('picked from the suggestions'); run = await game.say(memory.member, run.run.id, run.run.version, typed, eid); }
        sheet.check(run.state.last?.kind === 'right', 'refused', `number ${i + 1}: ${right.en}, playing in ${locale}`, () => `typed "${typed}": ${run.state.last?.kind}`);
      }
      sheet.check(run.state.done && run.state.end === 'complete', 'cannot_finish', 'the whole list', () => `every right answer typed in ${locale}, and the list is not complete: ${run.state.slots.filter((s) => !s.name).map((s) => s.rank).join(', ')} still open`);
    }
    const values = list.slots.map((s) => s.figure).filter((f) => f.unit !== 'none' && f.unit !== 'year').map((f) => f.value);
    const falling = values.every((v, i) => i === 0 || v <= values[i - 1]!);
    const rising = values.every((v, i) => i === 0 || v >= values[i - 1]!);
    sheet.check(falling || rising, 'bad_numbers', 'order of the ten', () => `the numbers behind the list go up and down: ${values.join(', ')}`);

    const { judge } = await questionOf('tenable', `${day.day}:0`);
    for (const [i, right] of rights.entries()) await typeRight(sheet, 'list', judge, right, { people, offered: offers(list.kind, list.release, list.slots[i]!.eid) });
    const taken = new Set(rights.map((r) => nameKey(r.en)));
    const wrong = people ? wrongFootballers(rights, famousFootballers(), rand)
      : pickSome((directory.entities?.() ?? []).slice(0, 60).filter((e) => !taken.has(nameKey(e.name)) && !list.slots.some((s) => s.eid === e.eid || s.also?.includes(e.eid))), 4, rand).map((e) => ({ name: e.name, why: 'well known, and not on the list' }));
    await typeWrong(sheet, 'list', judge, wrong, taken);
  },
});

// ── Darts 501 ──

/** Ten darts or fewer that bring 501 down to between 0 and -10, each footballer once; null when no ten can. */
export function dartsToZero(values: readonly number[]): number[] | null {
  const scoring = values.map((v, i) => ({ v, i })).filter(({ v }) => v >= 1 && v <= D501.maxDart).sort((a, b) => b.v - a.v);
  const goal = D501.start - D501.floor;
  // best[total] = the shortest way there; footballers in one order, so nobody is thrown twice.
  const best: Array<number[] | undefined> = Array(goal + 1).fill(undefined);
  best[0] = [];
  for (const { v, i } of scoring) {
    for (let total = goal; total >= v; total -= 1) {
      const from = best[total - v];
      if (from && from.length < D501.darts && total - v < D501.start && (!best[total] || from.length + 1 < best[total]!.length)) best[total] = [...from, i];
    }
  }
  return best.slice(D501.start).filter((w): w is number[] => !!w).sort((a, b) => a.length - b.length)[0] ?? null;
}

/** Loads of one kind after another: thirty days asked for at once would each wait out the others' time. */
function inTurn<A extends unknown[], T>(load: (...args: A) => Promise<T>): (...args: A) => Promise<T> {
  let last: Promise<unknown> = Promise.resolve();
  return (...args) => { const next = last.then(() => load(...args)); last = next.catch(() => undefined); return next; };
}
const PATIENT_MS = 300_000;
const dartsDays = withBoards(() => darts501DailyContent.get(), inTurn(tenableDirectories.get), inTurn(darts501Coverage.get), PATIENT_MS);
export const darts = dailyPlayer({
  id: 'darts501', name: 'Darts 501', covers: ['football-darts-501', 'darts501'], days: dartsDays, refresh: () => darts501DailyContent.invalidate(), stat: 'darts',
  async play(day, sheet, { runs, ctx }) {
    const { category, directory } = day;
    const rand = ctx.rand(`darts ${day.day}`);
    checkTexts(sheet, 'category', { title: category.title, note: category.note });
    const coverage = await darts501Coverage.get(category.coverage);
    const lost = category.entries.filter((e) => !directory.entity(e.eid) || !coverage.has(e.eid));
    sheet.check(lost.length === 0, 'refused', 'footballers without a name or numbers', () => `${lost.length} of ${category.entries.length} on the list would not score`);
    const way = dartsToZero(category.entries.map((e) => e.value));
    if (!sheet.check(way !== null, 'cannot_finish', '501 to zero', 'no ten footballers of the category bring 501 down to zero')) return;
    for (const locale of sheet.playing(localesFor(day.day, ctx))) {
      const memory = runs();
      const game = createDarts501DailyService({ ...kitDeps(memory), content: dartsDays, reports });
      let run = await game.start(day.day, memory.member, undefined, locale);
      for (const at of way!) {
        if (run.state.done) break;
        const entry = category.entries[at]!;
        const name = shownName(directory, entry.eid, locale) ?? directory.entity(entry.eid)!.name;
        run = await game.say(memory.member, run.run.id, run.run.version, name, null);
        const last = run.state.last;
        if (last?.verdict === 'ambiguous' && await offers('player', category.release, entry.eid, locale)(name)) { sheet.note('picked from the suggestions'); run = await game.say(memory.member, run.run.id, run.run.version, name, entry.eid); }
        sheet.check(run.state.last?.value === entry.value, 'refused', `${directory.entity(entry.eid)!.name}, playing in ${locale}`, () => `typed "${name}": ${run.state.last?.verdict} ${run.state.last?.value ?? ''}, expected ${entry.value}`);
      }
      sheet.check(run.state.end === 'checkout', 'cannot_finish', 'checkout', () => `thrown ${run.state.darts.length} darts in ${locale}, still ${run.state.remaining} left`);
    }
    const { judge } = await questionOf('darts', `${day.day}:0`);
    const known = [...category.entries].sort((a, b) => (directory.entity(b.eid)?.fame ?? 0) - (directory.entity(a.eid)?.fame ?? 0)).map((e) => e.eid);
    for (const eid of someOf(known, 5, rand)) await typeRight(sheet, 'category', judge, entityRight(directory, eid), { people: true, offered: offers('player', category.release, eid) });
    const rights = new Set(category.entries.map((e) => nameKey(directory.entity(e.eid)?.name ?? '')));
    await typeWrong(sheet, 'category', judge, wrongFootballers(known.slice(0, 30).map((eid) => entityRight(directory, eid)), famousFootballers().filter((f) => !rights.has(nameKey(f))), rand).filter((w) => !rights.has(nameKey(w.name))), rights);
  },
});

// ── Played for Both ──

const pairDays = withUniverses(async () => {
  const days = await sharedPlayerDailyContent.get();
  return new Map([...days].map(([id, d]) => [id, { ...d, release: d.release ?? d.pairs[0]!.release }]));
});
const pairsAbroad = ofCountries(sharedPlayerCountries);
export const playedForBoth = dailyPlayer({
  id: 'shared-player', name: 'Played for Both', covers: ['shared-player'], days: pairDays, refresh: () => sharedPlayerDailyContent.invalidate(), stat: 'speed',
  countries: { ...pairsAbroad, of: (market) => withUniverses(pairsAbroad.from(market)) },
  async play(day, sheet, { runs, ctx, days }) {
    const rand = ctx.rand(`shared ${day.day}`);
    const best = (accepted: readonly string[]) => accepted.filter((pid) => day.universe.player(pid)).sort((a, b) => (day.universe.player(b)?.fame ?? 0) - (day.universe.player(a)?.fame ?? 0));
    checkTexts(sheet, 'pairs', day.pairs.map((p) => ({ a: p.a.label, b: p.b.label })));
    let open = false;
    for (const pair of day.pairs) {
      const [title, unknown] = [`${pair.a.label.en} and ${pair.b.label.en}`, pair.accepted.filter((pid) => !day.universe.player(pid))];
      sheet.check(!unknown.length, 'broken', `${title}: a footballer on the list the game does not know`, unknown.slice(0, 3).join(', '));
      sheet.check(best(pair.accepted).length > 0, 'unfillable', title, 'nobody on the list can be typed');
      open ||= best(pair.accepted).length === 0;
    }
    if (open) return;
    for (const locale of sheet.playing(localesFor(day.day, ctx))) {
      const memory = runs();
      const game = createSharedPlayerDailyService({ ...kitDeps(memory), content: days, reports } as never);
      let run = await game.start(day.day, memory.member, undefined, locale);
      for (const [i, pair] of day.pairs.entries()) {
        run = await game.next(memory.member, run.run.id, run.run.version);
        memory.wait(2_000);
        const right = rightOf(day.universe, best(pair.accepted)[0]!)!;
        const typed = right.names?.[locale] ?? right.en;
        const said = await game.answer(memory.member, run.run.id, run.run.version, typed);
        run = said;
        sheet.check(said.result === 'ok', 'refused', `${pair.a.label.en} and ${pair.b.label.en}: ${right.en}, playing in ${locale}`, () => `typed "${typed}": ${said.result}`);
        if (said.result !== 'ok') memory.wait(60_000);
        else if (i === day.pairs.length - 1) sheet.check(run.state.done, 'cannot_finish', 'the day', 'every pair answered and the run is not over');
      }
    }
    for (const [i, pair] of day.pairs.entries()) {
      const piece = `${pair.a.label.en} and ${pair.b.label.en}`;
      const { judge } = await questionOf('shared-player', `${day.day}:${i}`);
      const pids = best(pair.accepted);
      const rights = new Set(pids.map((pid) => nameKey(day.universe.player(pid)?.name ?? '')));
      for (const pid of someOf(pids, 2, rand)) await typeRight(sheet, piece, judge, rightOf(day.universe, pid)!, { people: true });
      await typeWrong(sheet, piece, judge, wrongFootballers(pids.slice(0, 6).flatMap((pid) => rightOf(day.universe, pid) ?? []), famousFootballers().filter((f) => !rights.has(nameKey(f))), rand, 2).filter((w) => !rights.has(nameKey(w.name))), rights);
    }
  },
});

// ── Name Chain ──

const chainDays = withUniverses(() => nameChainDailyContent.get());
const NAMES_PER_CHAIN = 6;
export const nameChain = dailyPlayer({
  id: 'name-chain', name: 'Name Chain', covers: ['name-chain'], days: chainDays, refresh: () => nameChainDailyContent.invalidate(), stat: 'longest',
  async play(day, sheet, { runs, ctx }) {
    for (const locale of sheet.playing(localesFor(day.day, ctx))) {
      const memory = runs();
      const game = createNameChainDailyService({ ...kitDeps(memory), content: chainDays, reports } as never);
      let run = await game.start(day.day, memory.member, undefined, locale);
      const row = await (memory.repo as unknown as { getRun(p: unknown, d: string): Promise<{ state: { ov?: string; oe?: string; oa?: string } }> }).getRun(memory.member, day.day);
      const universe = await frozenUniverse(day.universe, row.state, run.state.alphabet, true);
      const used = new Set<string>();
      for (let chain = 0; chain < run.state.totalChains && !run.state.done; chain += 1) {
        run = await game.next(memory.member, run.run.id, run.run.version);
        for (let n = 0; n < NAMES_PER_CHAIN && run.state.open; n += 1) {
          memory.wait(1_500);
          for (const link of run.state.links) used.add(nameKey(link.name));
          const letter = run.state.letter;
          const pid = universe.starting(letter).find((p) => !used.has(nameKey(universe.player(p)?.name ?? '')) && universe.player(p)!.name.includes(' '));
          if (!sheet.check(pid !== undefined, 'unfillable', `letter ${letter} in ${locale}`, `after ${run.state.links.at(-1)?.name}: nobody left who starts with it`)) break;
          const name = universe.player(pid!)!.name;
          used.add(nameKey(name));
          const said = await game.answer(memory.member, run.run.id, run.run.version, name);
          run = said;
          sheet.check(said.result === 'ok', 'refused', `letter ${letter}: ${name}, playing in ${locale}`, () => `${said.result}`);
        }
        if (run.state.open) run = await game.pass(memory.member, run.run.id, run.run.version);
      }
      sheet.check(run.state.done, 'cannot_finish', `the day in ${locale}`, 'all chains played and the run is not over');
    }
  },
});

// ── Who Am I ──

export const whoAmI = dailyPlayer({
  id: 'pistas', name: 'Who Am I', covers: ['pistas'], days: () => pistasContent.get(), refresh: () => pistasContent.invalidate(), stat: 'solved',
  async play(day, sheet, { runs, ctx }) {
    const rand = ctx.rand(`pistas ${day.day}`);
    for (const [i, round] of day.rounds.entries()) {
      checkTexts(sheet, `round ${i + 1}`, { clues: round.clues.map((c) => ({ text: c.text })) });
      checkTexts(sheet, `round ${i + 1}, answer`, round.display, { names: new Set(['']) });
      // A clue that says the answer.
      for (const locale of LOCALES) {
        const name = (round.display as Partial<Record<Locale, string>>)[locale];
        const surname = name?.split(' ').at(-1);
        const told = surname && surname.length > 4 ? round.clues.findIndex((c) => nameKey(String((c.text as Partial<Record<Locale, string>>)[locale] ?? '')).includes(nameKey(name!))) : -1;
        if (told >= 0) sheet.fault('bad_numbers', `round ${i + 1}, clue ${told + 1} says the answer`, `${round.display.en}`, locale);
      }
    }
    for (const locale of sheet.playing(localesFor(day.day, ctx))) {
      const memory = runs();
      const game = createPistasService({ ...kitDeps(memory), content: () => pistasContent.get() });
      let run = await game.start(day.day, memory.member as never);
      for (const [i, round] of day.rounds.entries()) {
        while (run.state.canReveal && i % 5 === 0) run = await game.reveal(memory.member as never, run.run.id, run.run.version);
        const typed = (round.display as Partial<Record<Locale, string>>)[locale] ?? round.display.en;
        const said = await game.guess(memory.member as never, run.run.id, run.run.version, typed, locale);
        run = said;
        sheet.check(said.correct === true, 'refused', `round ${i + 1}: ${round.display.en}, playing in ${locale}`, () => `typed "${typed}"`);
        if (!said.correct) run = await game.giveUp(memory.member as never, run.run.id, run.run.version);
        if (!run.state.done) run = await game.next(memory.member as never, run.run.id, run.run.version);
      }
      sheet.check(run.state.done, 'cannot_finish', `the day in ${locale}`, 'all rounds played and the run is not over');
    }
    for (const [i, round] of day.rounds.entries()) {
      const { judge } = await questionOf('who-am-i', `${day.day}:${i}`);
      const right: Right = { en: round.display.en, names: round.display as Right['names'] };
      // One stored list of ways to write him, compared letter by letter: a slip is not forgiven here.
      await typeRight(sheet, `round ${i + 1}`, judge, right, { people: true, exactOnly: true });
      await typeWrong(sheet, `round ${i + 1}`, judge, wrongFootballers([right], famousFootballers(), rand, 2), new Set([nameKey(right.en)]));
    }
  },
});

// ── Longshot (Sky Shot) ──

export const longshot = dailyPlayer({
  id: 'sky-shot', name: 'Longshot', covers: ['sky-shot'], days: () => skyShotContent.get(), refresh: () => skyShotContent.invalidate(), stat: 'speed',
  async play(day, sheet, { runs, ctx }) {
    const rand = ctx.rand(`sky ${day.day}`);
    const nameIn = (a: { name: Partial<Record<Locale, string>> & { en: string } }, locale: Locale) => a.name[locale] ?? a.name.en;
    for (const [i, prompt] of day.prompts.entries()) checkTexts(sheet, `question ${i + 1}`, prompt.question);
    for (const locale of sheet.playing(localesFor(day.day, ctx))) {
      const memory = runs();
      const game = createSkyShotService({ ...kitDeps(memory), content: () => skyShotContent.get(), finishedDays: async () => [], judgeWaitMs: () => 0, judge: async () => null, checking: () => false });
      let run = await game.start(day.day, memory.member, undefined, locale);
      for (const [i, prompt] of day.prompts.entries()) {
        run = await game.next(memory.member, run.run.id, run.run.version);
        memory.wait(2_000);
        const answer = prompt.answers[0]!;
        const typed = nameIn(answer, locale);
        const said = await game.answer(memory.member, run.run.id, run.run.version, typed);
        run = said;
        sheet.check(said.result === 'ok', 'refused', `question ${i + 1}: ${answer.name.en}, playing in ${locale}`, () => `"${prompt.question.en}", typed "${typed}": ${said.result}`);
        if (said.result !== 'ok') memory.wait(120_000);
      }
      if (day.prompts.length) sheet.check(run.state.done || run.state.settled !== null, 'cannot_finish', `the day in ${locale}`, 'all questions answered and the run is not over');
    }
    for (const [i, prompt] of day.prompts.entries()) {
      const { judge } = await questionOf('sky-shot', `${day.day}:${i}`);
      const people = isPeople(prompt.kind);
      for (const answer of someOf(prompt.answers, 2, rand)) await typeRight(sheet, `question ${i + 1}`, judge, { en: answer.name.en, names: answer.name }, { people });
      const rights = new Set(prompt.answers.map((a) => nameKey(a.name.en)));
      if (people) {
        await typeWrong(sheet, `question ${i + 1}`, judge, wrongFootballers(prompt.answers.slice(0, 6).map((a) => ({ en: a.name.en, names: a.name })), famousFootballers().filter((f) => !rights.has(nameKey(f))), rand, 2).filter((w) => !rights.has(nameKey(w.name))), rights);
      }
    }
  },
});

export const TYPED_DAILIES: readonly GamePlayer[] = [tenable, darts, playedForBoth, nameChain, whoAmI, longshot];
