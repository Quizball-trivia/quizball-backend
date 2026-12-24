import { z } from 'zod';
import { currentFootballerNames, namesPending, scriptOf, type FootballerNames } from '../footballers/footballers.names.js';
import { nameList, readName, withoutFirstNames, type Reading } from '../name-reader/name-reader.js';

// HQ → Content → Live map → Answer checks → Try an answer: a text as a player would type it, read by the rules the games
// share, against the right answer if one is given. Nothing is stored and no game is touched.

const text = z.string().trim().min(1).max(80);
export const tryAnswerBodySchema = z.object({ typed: text, answer: text.optional() }).strict();
export type TryAnswer = z.infer<typeof tryAnswerBodySchema>;

export interface TriedMan { name: string; fame: number; why: 'name' | 'surname' | 'sound' | 'slip'; slips: number }
export interface TriedAnswer {
  /** False while the server is still loading the footballers' names. */
  ready: boolean;
  alphabet: ReturnType<typeof scriptOf>;
  /** Against the right answer; null when none was given. */
  result: { accepted: boolean; why: Reading['kind'] | Extract<Reading, { kind: 'one' }>['how']; answer: string; /** The answer is a footballer we know. */ known: boolean } | null;
  /** The footballers the text may mean, the likeliest first. */
  men: TriedMan[];
}

const MOST = 6;

/** Pure. The answer is read with every name we have for him, as a game's list would hold them. */
export function tryAnswerWith(names: FootballerNames, { typed, answer }: TryAnswer): TriedAnswer {
  const men = new Map<string, TriedMan>();
  const add = (pid: string, why: TriedMan['why'], slips: number): void => {
    const man = names.player?.(pid);
    if (man && !men.has(pid)) men.set(pid, { name: man.name, fame: man.fame, why, slips });
  };
  for (const pid of names.holders(typed)) add(pid, 'name', 0);
  if (!typed.includes(' ')) for (const pid of names.surnamed?.(typed) ?? []) add(pid, 'surname', 0);
  for (const man of names.heard?.(typed) ?? []) add(man.pid, 'sound', man.cost);
  for (const man of names.near?.(typed) ?? []) add(man.pid, 'slip', man.distance);

  const place = (man: TriedMan): number => (man.why === 'name' ? -1 : man.slips);
  const likeliest = [...men.values()].sort((a, b) => place(a) - place(b) || b.fame - a.fame).slice(0, MOST);

  let result: TriedAnswer['result'] = null;
  if (answer) {
    const pid = [...names.holders(answer)].sort((a, b) => (names.player?.(b)?.fame ?? 0) - (names.player?.(a)?.fame ?? 0))[0];
    const man = pid ? names.player?.(pid) : undefined;
    const spelled = man ? [man.name, man.game] : [answer];
    const said = readName(nameList([{ names: spelled, aliases: man ? withoutFirstNames(spelled, man.aliases) : [], ...(man ? { pid: man.pid } : {}) }], { people: true }), typed, names);
    result = { accepted: said.kind === 'one', why: said.kind === 'one' ? said.how : said.kind, answer: man?.name ?? answer, known: Boolean(man) };
  }
  return { ready: !namesPending(names, typed), alphabet: scriptOf(typed), result, men: likeliest };
}

export function tryAnswer(body: TryAnswer): TriedAnswer {
  const names = currentFootballerNames();
  return names ? tryAnswerWith(names, body) : { ready: false, alphabet: scriptOf(body.typed), result: null, men: [] };
}
