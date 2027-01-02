import { activeArabicVersion, arabicIndex } from '../footballers/footballers.arabic.js';
import { activeGreekVersion, greekIndex } from '../footballers/footballers.greek.js';
import { startFootballerNamesLoader } from '../footballers/footballers.names.loader.js';
import { currentFootballerNames, namesPending } from '../footballers/footballers.names.js';
import { footballersRepo } from '../footballers/footballers.repo.js';
import { activeRussianVersion, russianIndex } from '../footballers/footballers.russian.js';
import { footballersService } from '../footballers/footballers.service.js';
import { MATCHER_VERSION, type Universe } from '../footballers/footballers.universe.js';
import { refreshDisplayNames } from '../tenable/tenable.names.js';
import { refreshRussianText, refreshTranslatedText } from '../tenable/tenable.text.js';
import type { Right } from './daily-player.typing.js';

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(what: string, ready: () => boolean, seconds = 120): Promise<void> {
  for (let i = 0; i < seconds * 4; i += 1) {
    if (ready()) return;
    await wait(250);
  }
  throw new Error(`The daily player cannot start: ${what} did not load`);
}

/** The famous men of the newest release, best known first: who a player types when he does not know. */
let famous: string[] = [];
export const famousFootballers = (): readonly string[] => famous;
export const setFamousFootballers = (names: string[]): void => { famous = names; };

let foreign: Partial<Record<'ru' | 'el' | 'ar', Universe>> = {};
/** How a footballer is written by people who do not use Latin letters. */
export function rightOf(universe: Universe, pid: string): Right | null {
  const player = universe.player(pid);
  if (!player) return null;
  return {
    en: player.name,
    names: {
      ka: player.aliases.find((a) => /\p{Script=Georgian}/u.test(a) && a.trim().includes(' ')) ?? null,
      ru: foreign.ru?.player(pid)?.name ?? null, el: foreign.el?.player(pid)?.name ?? null, ar: foreign.ar?.player(pid)?.name ?? null,
    },
  };
}

/**
 * Everything the live servers read answers with, loaded before the first one is typed: judged before the spelling list
 * or the Arabic names are there, a right answer would look refused.
 */
export async function loadNames(): Promise<void> {
  startFootballerNamesLoader();
  await until('the names of the footballers', () => currentFootballerNames() !== null && !namesPending(currentFootballerNames(), 'x'));
  await until('the spelling list', () => currentFootballerNames()?.spellingsOf !== undefined);
  const read = async (version: Promise<string | null>, index: (v: string) => Promise<Universe>) => { const v = await version; return v ? index(v) : undefined; };
  foreign = {
    ru: await read(activeRussianVersion(), russianIndex), el: await read(activeGreekVersion(), greekIndex), ar: await read(activeArabicVersion(), arabicIndex),
  };
  // The live servers load these two on the first text in their letters: ask once, so they are there.
  await until('the Arabic names', () => { currentFootballerNames()!.holders('محمد'); currentFootballerNames()!.holders('Иван'); return !foreign.ar || currentFootballerNames()!.arabic?.() !== false; });
  await Promise.all([refreshDisplayNames(), refreshRussianText(), refreshTranslatedText()]);
  const release = await footballersRepo.newestRelease(MATCHER_VERSION);
  if (!release) throw new Error('The daily player cannot start: there is no footballer release');
  const universe = await footballersService.universe(release);
  const pids = new Set(universe.alphabet.flatMap((letter) => universe.starting(letter).slice(0, 40)));
  famous = [...pids].map((pid) => universe.player(pid)!).sort((a, b) => b.fame - a.fame).slice(0, 250).map((p) => p.name);
}
