import { currentFootballerNames } from '../footballers/footballers.names.js';
import { pickSome, type Sheet } from './daily-player.sheet.js';
import type { Locale } from './daily-player.texts.js';

/** A right answer: how it is written in the languages that write it their own way. */
export interface Right { en: string; names?: Partial<Record<Locale, string | null>> }
export interface Said { verdict: string; means: string | null; note: string }
export type Judge = (typed: string) => Said | Promise<Said>;

const bare = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '');
export const same = (a: string | null | undefined, b: string | null | undefined): boolean => {
  const key = (s: string | null | undefined) => bare(s ?? '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  return key(a) !== '' && key(a) === key(b);
};
/** Letters NFD leaves alone, as people without that keyboard type them. */
const PLAIN: Record<string, string> = { ø: 'o', Ø: 'O', ł: 'l', Ł: 'L', đ: 'd', Đ: 'D', ı: 'i', ß: 'ss', æ: 'ae', Æ: 'Ae', œ: 'oe', þ: 'th', ð: 'd' };
export const withoutAccents = (s: string): string => bare(s).replace(/[øØłŁđĐıßæÆœþð]/g, (c) => PLAIN[c]!);

/** One letter left out in the middle of the longest word; null when the name is too short for a slip to be forgiven. */
export function oneLetterWrong(name: string): string | null {
  const words = name.split(' ');
  const at = words.reduce((best, w, i) => (w.length > words[best]!.length ? i : best), 0);
  const word = words[at]!;
  if (word.length < 7 || name.length < 10 || !/^\p{L}+$/u.test(word)) return null;
  const cut = Math.floor(word.length / 2);
  words[at] = word.slice(0, cut) + word.slice(cut + 1);
  return words.join(' ');
}

export interface TypingOptions {
  /** The answers are footballers: surnames and slips are judged against everybody the game knows. */
  people: boolean;
  /** A slip is not forgiven by this game's own rule. */
  exactOnly?: boolean;
  /** Whether the game's own suggestions show him for this text: a name two men share is settled by picking one. */
  offered?: (typed: string) => Promise<boolean>;
}

/** Types one right answer every way people type it. Stops at the first way when even the full name is refused. */
export async function typeRight(sheet: Sheet, piece: string, judge: Judge, right: Right, options: TypingOptions): Promise<void> {
  const names = options.people ? currentFootballerNames() : null;
  const say = async (how: string, text: string, softly = false, slipped = false): Promise<boolean> => {
    const said = await judge(text);
    if (said.verdict === 'accepted') { sheet.ok(); return true; }
    // With one letter less it is another man's name, or the game asks who is meant: no dart is lost, he types it again.
    if (softly || (slipped && (said.verdict === 'unclear' || (said.means && !same(said.means, right.en))))) { sheet.ok(); sheet.note(`${how}: ${said.verdict}`); return false; }
    if (said.verdict === 'unclear' && options.offered) {
      if (await options.offered(text)) { sheet.ok(); sheet.note('picked from the suggestions'); return true; }
      sheet.check(false, 'refused', `${piece}: ${right.en}, ${how}`, `typed "${text}": the game asks who is meant, and its suggestions do not show him`);
      return false;
    }
    sheet.check(false, 'refused', `${piece}: ${right.en}, ${how}`, `typed "${text}": ${said.verdict}${said.means ? `, read as ${said.means}` : ''}. ${said.note}`);
    return false;
  };
  if (!(await say('full name', right.en))) return;
  await say('small letters', right.en.toLowerCase());
  const plain = withoutAccents(right.en);
  if (plain !== right.en) await say('no accents', plain);
  const parts = right.en.split(' ');
  const surname = parts.at(-1)!;
  if (options.people && parts.length > 1 && surname.length > 2) {
    // A surname several people share may be asked back; one that is his alone must be enough.
    const holders = new Set([...(names?.surnamed?.(surname) ?? []), ...(names?.holders(surname) ?? [])]);
    const alone = holders.size === 1 && same(names?.player?.([...holders][0]!)?.name, right.en);
    await say('surname', surname, !alone);
  }
  const slip = options.exactOnly ? null : oneLetterWrong(plain);
  if (slip) {
    const somebodyElse = names ? names.holders(slip).length > 0 || (names.rivals?.(slip, 1).length ?? 0) > 1 : false;
    await say('one letter missing', slip, somebodyElse, true);
  }
  for (const [locale, name] of Object.entries(right.names ?? {})) {
    if (name && !same(name, right.en)) await say(`in ${locale}`, name);
  }
}

/** Two spellings of one footballer: the game reads the famous name as his other one. */
const sameMan = (typed: string, means: string | null): boolean => {
  const names = currentFootballerNames();
  const own = new Set(means ? names?.holders(means) ?? [] : []);
  return own.size === 1 && (names?.holders(typed) ?? []).some((pid) => own.has(pid));
};

/** Types answers that are wrong. `rights`: every right one, so nobody on the list is taken for a wrong man. */
export async function typeWrong(sheet: Sheet, piece: string, judge: Judge, wrong: ReadonlyArray<{ name: string; why: string }>, rights: ReadonlySet<string>): Promise<void> {
  for (const { name, why } of wrong) {
    const said = await judge(name);
    const bad = said.verdict === 'accepted' && !rights.has(nameKey(name)) && !sameMan(name, said.means);
    sheet.check(!bad, 'wrong_accepted', `${piece}: ${name}`, () => `${why}, accepted${said.means ? ` as ${said.means}` : ''}. ${said.note}`);
  }
}
export const nameKey = (s: string): string => withoutAccents(s).toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

/** Famous footballers and namesakes who are not among the right answers. */
export function wrongFootballers(rights: readonly Right[], famous: readonly string[], rand: () => number, n = 3): Array<{ name: string; why: string }> {
  const names = currentFootballerNames();
  const taken = new Set(rights.flatMap((r) => [r.en, ...Object.values(r.names ?? {})]).filter((x): x is string => !!x).map(nameKey));
  const out = pickSome(famous.filter((f) => !taken.has(nameKey(f))), n, rand).map((name) => ({ name, why: 'a famous footballer who is not on the list' }));
  // "Rob" and "Robert", "Nico" and "Nicolás" may be one name: only a first name that starts otherwise is surely another man.
  const firstLetters = (surname: string) => new Set(rights.filter((r) => nameKey(r.en.split(' ').at(-1)!) === nameKey(surname)).map((r) => nameKey(r.en).charAt(0)));
  for (const right of pickSome(rights, 4, rand)) {
    const own = new Set(names?.holders(right.en) ?? []);
    const letters = firstLetters(right.en.split(' ').at(-1)!);
    const namesake = (names?.surnamed?.(right.en.split(' ').at(-1)!) ?? []).filter((pid) => !own.has(pid)).map((pid) => names?.player?.(pid)?.name)
      .find((name) => name && name.includes(' ') && !letters.has(nameKey(name).charAt(0)) && !taken.has(nameKey(name)));
    if (namesake) out.push({ name: namesake, why: `another footballer with the surname of ${right.en}` });
  }
  return out;
}
