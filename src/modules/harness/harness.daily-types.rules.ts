import { createHash } from 'node:crypto';
import { DAILY_CHALLENGE_DEFINITIONS } from '../daily-challenges/daily-challenges.definitions.js';
import type { DailyChallengeType } from '../daily-challenges/daily-challenges.types.js';
import { normalizeAnswer } from '../pistas/pistas.normalize.js';
import { brokenNote, brokenWords } from '../questions/broken-words.js';
import { questionPayloadSchema } from '../questions/questions.schemas.js';
import { fuzzyMatchesAnswerV2 } from '../../realtime/possession-answer-matching.js';
import { evidenceUrl } from '../room/content-checks.js';
import { sameText } from '../room/room.languages.js';
import { ROOM_LOCALES } from '../room/room.types.js';
import { needsPicture } from './harness.content-care.js';
import { pacer } from './harness.days.facts.js';
import { DAILY_MAKER, questionLines, questionTitle, type ShelfItem } from './harness.game-shelves.js';
import { IMPORTED_MAKER, isImported } from './harness.import-origin.js';
import { readText } from './harness.quality.js';
import { READ_PLACES } from './harness.quality-rules.js';

// What a Daily Challenges question must be before a player sees it, in code: its shape, whether it repeats one in the
// game, whether the checker who answered blind gave our answer, whether every claim stands on a page, and whether it
// reads right in all twelve languages. Pure; harness.daily-types.ts asks the agents and keeps the books.

type J = Record<string, unknown>;
export type Text = Partial<Record<string, string>>;
const obj = (v: unknown): J => (v && typeof v === 'object' && !Array.isArray(v) ? (v as J) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const list = (v: unknown): string[] => arr(v).filter((x): x is string => typeof x === 'string' && x.trim() !== '');
const textOf = (v: unknown): Text => (typeof v === 'string' ? { en: v.trim() } : Object.fromEntries(Object.entries(obj(v)).flatMap(([l, t]) => (typeof t === 'string' && t.trim() ? [[l, t.replace(/\s+/g, ' ').trim()]] : []))));
const en = (v: unknown): string => textOf(v).en ?? '';
const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** What each kind is called where agents and people read it, which daily asks it, and how many of them a play takes. */
export const TYPE_KINDS = {
  career_path: { name: 'Career Path', game: 'career path', daily: 'careerPath', perPlay: 3 },
  true_false: { name: 'True or False', game: 'true or false', daily: 'trueFalse', perPlay: 4 },
  countdown_list: { name: 'Countdown', game: 'name them all', daily: 'countdown', perPlay: 2 },
  high_low: { name: 'High Low', game: 'higher or lower', daily: 'highLow', perPlay: 2 },
  imposter_multi_select: { name: 'Pick’em', game: 'pick them', daily: 'imposter', perPlay: 2 },
  clue_chain: { name: 'Who Am I?', game: 'who am I', daily: 'clues', perPlay: 2 },
  put_in_order: { name: 'Put in Order', game: 'put in order', daily: 'putInOrder', perPlay: 3 },
  missing_xi: { name: 'Missing XI', game: 'line-up', daily: 'missingXi', perPlay: 3 },
  pass_chain: { name: 'Pass Chain', game: 'pass chain', daily: 'passChain', perPlay: 2 },
} as const satisfies Record<string, { name: string; game: string; daily: DailyChallengeType; perPlay: number }>;
export type TypeKind = keyof typeof TYPE_KINDS;
export const KINDS = Object.keys(TYPE_KINDS) as TypeKind[];
/** Kinds that came to the line after it went live: each is taken only once its own switch is on, too. */
export const OWN_SWITCH: Readonly<Partial<Record<TypeKind, string>>> = { missing_xi: 'types.missing_xi', pass_chain: 'types.pass_chain' };
/** Kinds the dailies ask that never wait as drafts, and why. A test holds this and the list above to what HQ shows. */
export const NO_DRAFTS: Readonly<Record<string, string>> = {
  stat_sniper: 'Counted by a script from match data and loaded when it is ready',
  football_logic: 'Retired',
};

export interface TypeDraft { kind: TypeKind; difficulty: string; prompt: unknown; payload: unknown }

// ── its texts ──────────────────────────────────────────────────────────────

/** Texts every question of a kind shares; never translated again. */
const GUESS_THE_PLAYER: Text = {
  en: 'Guess the player', ka: 'გამოიცანი ფეხბურთელი', es: 'Adivina el jugador', tr: 'Oyuncuyu tahmin et', ru: 'Угадай игрока', pt: 'Adivinhe o jogador',
  de: 'Rate den Spieler', fr: 'Devine le joueur', el: 'Μάντεψε τον παίκτη', it: 'Indovina il calciatore', id: 'Tebak pemain', ar: 'خمن اللاعب',
};
const TRUE: Text = { en: 'True', ka: 'სწორია', es: 'Verdadero', tr: 'Doğru', ru: 'Правда', pt: 'Verdadeiro', de: 'Richtig', fr: 'Vrai', el: 'Σωστό', it: 'Vero', id: 'Benar', ar: 'صحيح' };
const FALSE: Text = { en: 'False', ka: 'მცდარია', es: 'Falso', tr: 'Yanlış', ru: 'Ложь', pt: 'Falso', de: 'Falsch', fr: 'Faux', el: 'Λάθος', it: 'Falso', id: 'Salah', ar: 'خطأ' };
const WHO_AM_I: Text = { ...DAILY_CHALLENGE_DEFINITIONS.clues.title };

/** `sentence`: written anew in every language. `name`: a person, club or country; `option`: a name or a few words. */
type Role = 'sentence' | 'name' | 'option';
interface Slot { key: string; role: Role; max: number; text: Text; /** Texts of one group must differ from each other in every language. */ group: string; put(to: J, text: Text): void }
/** English characters at most, per place on a phone's screen; other languages may run longer (LONGER). */
const MAX = { question: 130, countdown: 180, clue: 150, name: 40, option: 60, stat: 70 };
const LONGER = 1.4;
const roomFor = (role: Role, max: number) => Math.round(max * (role === 'sentence' ? LONGER : 1.6));

/** Pure: every text of a question that is its own, in the order a player meets them. The same name twice is one text. */
export function slotsOf({ kind, prompt, payload }: Pick<TypeDraft, 'kind' | 'prompt' | 'payload'>): Slot[] {
  const p = obj(payload);
  const slot = (key: string, role: Role, max: number, text: unknown, put: Slot['put'], group = ''): Slot => ({ key, role, max, text: textOf(text), group, put });
  const at = (field: string, i: number, inner: string) => (to: J, text: Text) => { obj(arr(to[field])[i])[inner] = text; };
  const question = (max: number) => slot('q', 'sentence', max, en(prompt) ? prompt : p.prompt, (to, text) => { if ('prompt' in to) to.prompt = text; });
  switch (kind) {
    case 'career_path':
      return [slot('name', 'name', MAX.name, p.display_answer, (to, text) => { to.display_answer = text; }),
        ...arr(p.clubs).map((c, i) => slot(`k${i + 1}`, 'name', MAX.name, c, (to, text) => { arr(to.clubs)[i] = text; }))];
    case 'clue_chain':
      return [slot('name', 'name', MAX.name, p.display_answer, (to, text) => { to.display_answer = text; }),
        ...arr(p.clues).map((c, i) => slot(`c${i + 1}`, 'sentence', MAX.clue, obj(c).content, at('clues', i, 'content'), 'clues'))];
    case 'true_false': return [question(MAX.question)];
    case 'put_in_order': return [question(MAX.question), ...arr(p.items).map((x, i) => slot(`i${i + 1}`, 'option', MAX.name, obj(x).label, at('items', i, 'label'), 'items'))];
    case 'imposter_multi_select': return [question(MAX.question), ...arr(p.options).map((o, i) => slot(`o${i + 1}`, 'option', MAX.option, obj(o).text, at('options', i, 'text'), 'options'))];
    case 'countdown_list': return [question(MAX.countdown), ...arr(p.answer_groups).map((g, i) => slot(`a${i + 1}`, 'name', MAX.name, obj(g).display, at('answer_groups', i, 'display'), 'answers'))];
    case 'high_low':
      return [slot('s', 'sentence', MAX.stat, p.stat_label, (to, text) => { to.stat_label = text; }),
        ...arr(p.matchups).flatMap((m, i) => [slot(`l${i + 1}`, 'name', MAX.name, obj(m).left_name, at('matchups', i, 'left_name')), slot(`r${i + 1}`, 'name', MAX.name, obj(m).right_name, at('matchups', i, 'right_name'))])];
    case 'missing_xi':
      return [slot('match', 'option', MAX.option, p.match_label, (to, text) => { to.match_label = text; }),
        slot('team', 'name', MAX.name, p.team, (to, text) => { to.team = text; }, 'sides'), slot('against', 'name', MAX.name, p.opponent, (to, text) => { to.opponent = text; }, 'sides'),
        ...arr(p.slots).map((m, i) => slot(`p${i + 1}`, 'name', MAX.name, obj(m).name, at('slots', i, 'name'), 'men'))];
    case 'pass_chain': {
      const ends = Object.entries(textOf(prompt)).map(([l, t]) => [l, t!.split(ARROW)] as const).filter(([, two]) => two.length === 2);
      const end = (i: number) => Object.fromEntries(ends.map(([l, two]) => [l, two[i]!]));
      const ways = arr(p.solution).map(obj);
      const last = (to: J, text: Text) => { const s = arr(to.solution); if (s.length) obj(s.at(-1)).name = text; };
      return [slot('from', 'name', MAX.name, end(0), () => {}, 'men'), slot('to', 'name', MAX.name, end(1), last, 'men'),
        ...ways.slice(0, -1).map((s, i) => slot(`m${i + 1}`, 'name', MAX.name, s.name, at('solution', i, 'name'), 'men')),
        ...ways.map((s, i) => slot(`v${i + 1}`, 'name', MAX.name, s.via, at('solution', i, 'via'), 'clubs'))];
    }
  }
}
/** Between the two footballers of a Pass Chain puzzle. */
const ARROW = ' → ';
/** "Zed Quill → Orin Vale", in every language that has both. */
const fromTo = (from: Text, to: Text): Text => Object.fromEntries(ROOM_LOCALES.flatMap((l) => (from[l] && to[l] ? [[l, `${from[l]}${ARROW}${to[l]}`]] : [])));
/** Pure: each different text once: a club a man came back to, a player in two pairs. */
const ownTexts = (d: Pick<TypeDraft, 'kind' | 'prompt' | 'payload'>): Slot[] => {
  const seen = new Set<string>();
  return slotsOf(d).filter((s) => { const key = `${s.role}|${s.text.en}`; if (seen.has(key)) return false; seen.add(key); return true; });
};

/** Pure: the question as it is stored, with these texts (by key) in it, and the fixed ones. */
export function withTexts(d: TypeDraft, texts: Readonly<Record<string, Text>>): { prompt: Text; payload: J } {
  const payload = structuredClone(obj(d.payload));
  const slots = slotsOf(d);
  // The same name twice is checked, translated and read once, so its other places say exactly what that one says.
  const first = new Map(ownTexts(d).map((s) => [`${s.role}|${s.text.en}`, s]));
  const full = new Map(slots.map((s) => {
    const read = first.get(`${s.role}|${s.text.en}`)!;
    return [s.key, { ...s.text, ...read.text, ...texts[read.key], ...(s.text.en ? { en: s.text.en } : {}) }];
  }));
  for (const s of slots) s.put(payload, full.get(s.key)!);
  if (d.kind === 'true_false') payload.options = arr(payload.options).map((o, i) => ({ ...obj(o), text: i === 0 ? TRUE : FALSE }));
  // The surname alone is how most people answer. Where English takes it, every language does.
  if (d.kind === 'career_path' || d.kind === 'clue_chain') payload.accepted_answers = withSurnames(list(payload.accepted_answers), textOf(payload.display_answer));
  if (d.kind === 'countdown_list') payload.answer_groups = arr(payload.answer_groups).map((g) => ({ ...obj(g), accepted_answers: withSurnames(list(obj(g).accepted_answers), textOf(obj(g).display)) }));
  if (d.kind === 'missing_xi') payload.slots = arr(payload.slots).map((m) => ({ ...obj(m), accepted_answers: withSurnames(list(obj(m).accepted_answers), textOf(obj(m).name)) }));
  const prompt = d.kind === 'career_path' ? GUESS_THE_PLAYER : d.kind === 'clue_chain' ? WHO_AM_I : d.kind === 'missing_xi' ? lineUpTitle(full.get('team')!, full.get('match')!) : d.kind === 'pass_chain' ? fromTo(full.get('from')!, full.get('to')!) : full.get(d.kind === 'high_low' ? 's' : 'q')!;
  return { prompt: { ...prompt }, payload };
}
/** "Orbit Town – Moon Cup 2041 Final", in every language that has both. */
const lineUpTitle = (team: Text, match: Text): Text => Object.fromEntries(ROOM_LOCALES.flatMap((l) => (team[l] && match[l] ? [[l, `${team[l]} – ${match[l]}`]] : [])));
/**
 * Pure: a draft as the line works on it: without the empty texts its writer left for a translator ("ka": ""), which no
 * game accepts, without a club that stands twice in a row, and without the second line and the picture sign of a thing to put in order, which no step checks.
 */
export function cleaned(d: TypeDraft): TypeDraft {
  const { prompt, payload } = withTexts(d, {});
  // A loan that became a move stands there twice; for a player it is one stay.
  if (d.kind === 'career_path') payload.clubs = oneStay(arr(payload.clubs));
  if (d.kind === 'put_in_order') payload.items = arr(payload.items).map((x) => ({ ...obj(x), details: null, emoji: null }));
  return { ...d, prompt, payload };
}
const oneStay = (clubs: unknown[]) => clubs.filter((c, i) => i === 0 || normalizeAnswer(en(c)) !== normalizeAnswer(en(clubs[i - 1])));
const lastWord = (s: string) => s.trim().split(/\s+/).pop() ?? '';
function withSurnames(accepted: string[], display: Text): string[] {
  const surname = normalizeAnswer(lastWord(display.en ?? ''));
  const alone = (display.en ?? '').trim().includes(' ') && accepted.some((a) => normalizeAnswer(a) === surname);
  const more = ROOM_LOCALES.flatMap((l) => (display[l] ? [display[l]!, ...(alone && display[l]!.trim().includes(' ') ? [lastWord(display[l]!)] : [])] : []));
  const seen = new Set<string>();
  return [...accepted, ...more].filter((a) => { const key = a.trim().toLowerCase(); if (!key || seen.has(key)) return false; seen.add(key); return true; });
}

/** Pure: what a question says and what is right in it, in English: with other words it is another question. */
export function wordsOf(d: Pick<TypeDraft, 'kind' | 'prompt' | 'payload'>): string {
  const p = obj(d.payload);
  const facts = d.kind === 'true_false' || d.kind === 'imposter_multi_select' ? arr(p.options).map((o) => obj(o).is_correct === true)
    : d.kind === 'put_in_order' ? arr(p.items).map((i) => obj(i).sort_value)
    : d.kind === 'high_low' ? arr(p.matchups).map((m) => [obj(m).left_value, obj(m).right_value])
    : d.kind === 'missing_xi' ? [p.date, p.score, p.formation, ...arr(p.slots).map(obj).map((m) => [m.number, m.position, m.x, m.y, m.id])]
    : d.kind === 'pass_chain' ? [p.start_tm_id, p.par, ...arr(p.solution).map((s) => obj(s).tm_id)] : [];
  return createHash('sha256').update(JSON.stringify([d.kind, slotsOf(d).map((s) => s.text.en ?? ''), facts])).digest('hex').slice(0, 32);
}

const sorted = (v: unknown): unknown => (Array.isArray(v) ? v.map(sorted) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => [k, sorted(x)])) : v);
/** Pure: all that is stored of a question, in every language and with every answer it takes: whether a person touched it. */
export const wholeOf = (d: { prompt?: unknown; payload?: unknown }): string => createHash('sha256').update(JSON.stringify(sorted([d.prompt ?? null, d.payload ?? null]))).digest('hex').slice(0, 32);

// ── its shape ──────────────────────────────────────────────────────────────

/** Wording that stops being true by itself. */
const RUNNING = /\b(current|currently|still|to date|so far|as of|holds? the ([\w-]+ ){0,3}record|all[- ]time|today|most successful|youngest ever|oldest ever|the only(?! goal\b(?!.*\b(history|ever|career)\b))|is the (youngest|oldest|most|fastest|last)|(has|have) ((won|lost|scored|played|made|hosted|produced) )?the most)\b/i;
/** The same for a clue, where a man speaks of himself ("I play for…", "I am the captain"). */
const NOW_IN_CLUE = /\b(currently|current|(?<!what is )today|nowadays|to date|so far|at the moment|right now|this season|as of|holds? the record|still (hold|have|play|wear|work|live|am|stands?)|am still|(i am|i['’]m) (still|the (captain|manager|coach)|the all[- ]time|([\p{L}'’-]+ ){1,3}all[- ]time)|i (now )?(play|wear|captain|coach|manage))\b/iu;
const BARE = /[—–(]/;
const COUNTS: Record<TypeKind, { what: string; field: string; least: number; most: number }> = {
  career_path: { what: 'clubs', field: 'clubs', least: 3, most: 14 },
  clue_chain: { what: 'clues', field: 'clues', least: 5, most: 5 },
  true_false: { what: 'options', field: 'options', least: 2, most: 2 },
  put_in_order: { what: 'items', field: 'items', least: 4, most: 4 },
  countdown_list: { what: 'answers', field: 'answer_groups', least: 5, most: 20 },
  imposter_multi_select: { what: 'options', field: 'options', least: 8, most: 10 },
  high_low: { what: 'pairs', field: 'matchups', least: 3, most: 6 },
  missing_xi: { what: 'men', field: 'slots', least: 11, most: 11 },
  pass_chain: { what: 'passes', field: 'solution', least: 2, most: 3 },
};
const ARTICLE = /^(the|el|la|il|lo|le|der|die|das|o|a)\s+/i;
/** As written, without its accents: capitals tell "the best player" from a player called Best. */
const letters = (s: string) => ` ${s.normalize('NFKD').replace(/\p{M}+/gu, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `;
/** What Georgian puts behind a name, which loses its own "ი" for it. */
const GEORGIAN = '(ი|მა|მ|ს|ის|ით|ად|ო|სა|ისა|თან|სთან|ისთან|სთვის|ისთვის|დან|იდან|სგან|ისგან|ზე|ში|იმ|იც|მაც|საც)?';
/** Pure: the name a clue gives away, or null. `names`: every spelling the game accepts. */
export function namedInClue(clue: string, names: readonly string[]): string | null {
  const text = letters(clue);
  return names.find((name) => {
    const n = letters(name.trim().replace(ARTICLE, '')).trim();
    if (!/[\u10a0-\u10ff]/.test(n)) return n !== '' && text.includes(` ${n} `);
    const stem = n.replace(/ი$/, '');
    return stem.length < 3 ? text.includes(` ${n} `) : new RegExp(` ${stem}${GEORGIAN} `, 'u').test(text);
  }) ?? null;
}
const numbersIn = (s: string) => new Set(s.replace(/[٠-٩]/g, (c) => String(c.charCodeAt(0) - 0x660)).match(/\d+/g) ?? []);
/** Pure: a year of the English that a translation does not have, or null. */
export const yearLost = (english: string, translated: string): string | null => (english.match(/\b(1[89]|20)\d\d\b/g) ?? []).find((y) => !numbersIn(translated).has(y)) ?? null;
/** The right answers of a pick-them question, the places in an order, the winners of pairs: what must hold by itself. */
const rightOptions = (p: J) => arr(p.options).map((o, i) => (obj(o).is_correct === true ? i : -1)).filter((i) => i >= 0);
/** Pure: the items of an order, first to last. The place is in sort_value, whichever way the values run. */
const inOrder = (p: J) => arr(p.items).map((x, i) => ({ i, at: Number(obj(x).sort_value) })).sort((a, b) => a.at - b.at);
const winner = (left: number, right: number) => (left > right ? 'left' : right > left ? 'right' : 'none');

/** Pure: what is wrong with a question as it was written, before anybody is asked about it. Empty: nothing code can see. */
export function shapeFaults(d: TypeDraft): string[] {
  const p = obj(d.payload);
  const texts = slotsOf(d);
  const faults: string[] = [];
  if (!questionPayloadSchema.safeParse(d.payload).success) return ['It is not stored the way its game reads it'];
  const { what, field, least, most } = COUNTS[d.kind];
  const n = arr(p[field]).length;
  if (n < least || n > most) faults.push(`It has ${n} ${what}; the game takes ${least === most ? least : `${least} to ${most}`}`);
  if (texts.some((s) => !s.text.en)) faults.push('A text is missing in English');
  for (const s of texts) {
    const t = s.text.en ?? '';
    const broken = brokenWords(t, 'en');
    if (broken.length > 0) faults.push(`In English ${brokenNote(broken)}`);
    if (t.length > s.max) faults.push(`Too long for a phone (${t.length} characters, at most ${s.max}): “${cut(t, 60)}”`);
    if (s.role === 'name' && BARE.test(t)) faults.push(`A name with an explanation behind it: “${cut(t, 60)}”`);
    if (s.role === 'sentence' && needsPicture(t)) faults.push('It needs a picture');
    if (s.role === 'sentence' && (d.kind === 'clue_chain' ? NOW_IN_CLUE : RUNNING).test(t)) faults.push(`True only for now: “${cut(t, 80)}”`);
  }
  for (const group of new Set(texts.map((s) => s.group).filter(Boolean))) {
    const mine = texts.filter((s) => s.group === group).map((s) => normalizeAnswer(s.text.en ?? ''));
    if (new Set(mine).size < mine.length) faults.push(`Two of its ${what} are the same`);
  }
  if (d.kind === 'clue_chain') {
    const names = [en(p.display_answer), ...list(p.accepted_answers)];
    const told = texts.find((s) => s.key.startsWith('c') && namedInClue(s.text.en ?? '', names));
    if (told) faults.push(`A clue says the name: “${cut(told.text.en!, 80)}”`);
  }
  if (d.kind === 'career_path' && arr(p.clubs).some((c, i, all) => i > 0 && normalizeAnswer(en(c)) === normalizeAnswer(en(all[i - 1])))) faults.push('The same club twice in a row');
  if ((d.kind === 'career_path' || d.kind === 'clue_chain') && !fuzzyMatchesAnswerV2(en(p.display_answer), list(p.accepted_answers))) faults.push('The name it shows is not an answer it takes');
  if (d.kind === 'true_false' && rightOptions(p).length !== 1) faults.push('It does not say whether the statement is true');
  if (d.kind === 'true_false' && namesIn(texts[0]?.text.en ?? '').length === 0) faults.push('It names nobody and nothing, so no page can be found to prove it');
  if (d.kind === 'imposter_multi_select' && rightOptions(p).length !== 6) faults.push(`${rightOptions(p).length} right options; the game asks for six`);
  if (d.kind === 'put_in_order' && new Set(inOrder(p).map((x) => x.at)).size < n) faults.push('Two items have the same place');
  if (d.kind === 'missing_xi') faults.push(...lineUpFaults(p));
  if (d.kind === 'pass_chain') faults.push(...chainFaults(p));
  return [...new Set(faults)];
}

/** Pure: what is wrong with a line-up beside its texts. Its own team's goals come first, and a shoot-out stands in brackets. */
function lineUpFaults(p: J): string[] {
  const men = arr(p.slots).map(obj);
  const faults: string[] = [];
  const day = String(p.date ?? '');
  const lines = String(p.formation ?? '').split('-').map(Number);
  const seen = obj(p.verified);
  if (!/^\d{4}-\d\d-\d\d$/.test(day)) faults.push('It does not say on which day the match was');
  if (!/^\d{1,2}-\d{1,2}( \(\d{1,2}-\d{1,2}\))?$/.test(String(p.score ?? '')) || typeof p.score_checked !== 'string') faults.push('Its score was not checked');
  if (!seen.source || list(seen.also).length === 0) faults.push('Only one source has this eleven');
  if (men.filter((m) => m.position === 'GK').length !== 1) faults.push('It does not have one goalkeeper');
  const field = men.filter((m) => m.position !== 'GK').map((m) => Number(m.y));
  const rows = [...new Set(field)].sort((x, y) => y - x).map((y) => field.filter((v) => v === y).length);
  if (rows.join() !== lines.join()) faults.push('Its formation is not the one on the picture');
  if (new Set(men.map((m) => `${m.x}:${m.y}`)).size < men.length || men.some((m) => [m.x, m.y].some((v) => !(Number(v) >= 0 && Number(v) <= 100)))) faults.push('Two men stand in one place, or one outside the pitch');
  const shirts = men.map((m) => m.number).filter((x) => x !== null);
  if (new Set(shirts).size < shirts.length) faults.push('Two men wear one number');
  const ids = men.map((m) => String(m.id ?? ''));
  if (new Set(ids).size < ids.length || ids.some((x) => !x || x.length > 100)) faults.push('Two places have one id, or one has none a player can send');
  const unnamed = men.find((m) => !fuzzyMatchesAnswerV2(en(m.name), list(m.accepted_answers)));
  if (unnamed) faults.push(`The name it shows is not an answer it takes: ${en(unnamed.name)}`);
  return faults;
}

// ── a chain of footballers ─────────────────────────────────────────────────

/** A puzzle with one man between has to have this many who fit there, or only a scholar finds one. */
const LEAST_BRIDGES = 3;
/** Pure: what is wrong with a chain beside its texts. */
function chainFaults(p: J): string[] {
  const way = arr(p.solution).map(obj);
  const men = [p.start_tm_id, ...way.map((s) => s.tm_id)];
  const faults: string[] = [];
  if (p.par !== way.length) faults.push('Its way is not as long as it says');
  if (men.at(-1) !== p.target_tm_id) faults.push('Its way ends at somebody else');
  if (new Set(men).size < men.length) faults.push('One man stands in it twice');
  if (way.some((s) => s.kind === 'manager')) faults.push('Its way goes through a coach; only a club can be proven');
  if (p.par === 2 && !(Number(p.bridges) >= LEAST_BRIDGES)) faults.push('Too few footballers fit between the two');
  return faults;
}

/** A footballer as the game shows and links him: by the clubs and the coaches of every record it has of him. */
export interface ChainMan { tm_id: number; name: unknown; clubs: ReadonlyArray<{ key: string; en: string }>; coaches: readonly string[] }
/**
 * Pure: why a chain that passed every step cannot be played as the game knows its footballers now: careers go on while it is
 * checked. `between`: somebody fits right between the two. It may stand again later when a name or a man is only missing.
 */
export function chainNow(d: Pick<TypeDraft, 'kind' | 'prompt' | 'payload'>, men: readonly ChainMan[], between: boolean): { state: 'refused' | 'dropped'; reason: string } | null {
  const p = obj(d.payload);
  const way = arr(p.solution).map(obj);
  const [first, ...rest] = [p.start_tm_id, ...way.map((s) => s.tm_id)].map((id) => men.find((m) => m.tm_id === id));
  if (!first || rest.some((m) => !m)) return { state: 'dropped', reason: 'The game does not know a footballer of it' };
  const all = [first, ...(rest as ChainMan[])];
  // The game shows them under its own names, and those were read in no language if they are others.
  const read = [slotsOf(d)[0]!.text, ...way.map((s) => textOf(s.name))];
  const other = all.findIndex((m, i) => ROOM_LOCALES.some((l) => textOf(m.name)[l] !== read[i]![l]));
  if (other >= 0) return { state: 'dropped', reason: `The game writes ${read[other]!.en} in another way now` };
  const lost = way.findIndex((s, i) => !all[i]!.clubs.some((c) => c.en === en(s.via) && all[i + 1]!.clubs.some((o) => o.key === c.key)));
  if (lost >= 0) return { state: 'dropped', reason: `The game does not link ${en(way[lost]!.via)} to both of its men` };
  const keys = (m: ChainMan) => [...m.clubs.map((c) => c.key), ...m.coaches];
  const theirs = keys(all.at(-1)!);
  if (keys(first).some((k) => theirs.includes(k))) return { state: 'refused', reason: 'Its two footballers share a club or a coach now' };
  return between && way.length > 2 ? { state: 'refused', reason: 'There is a shorter way now than the one it shows' } : null;
}

// ── repeats ────────────────────────────────────────────────────────────────

export interface Before { id: string; kind: TypeKind; title: string; /** Names in it: the footballer, the items, the pairs. */ names: string[]; accepted: string[]; /** Whose line-up it is, and the day of its match where it has one. */ side?: string; day?: string; /** Who its two footballers are, whichever comes first and however they are written. */ ends?: string }
const STOP = new Set('the a an of in at to was were is are did do how many which who what for by with and on his their that has have had fifa uefa these those order by from first last most team teams club clubs player players name'.split(' '));
const wordSet = (s: string) => new Set(normalizeAnswer(s).split(' ').filter((w) => w && !STOP.has(w)));
const YEARS = /\b(1[89]|20)\d\d\b/g;
/** Pure: of all the words of two texts, the share both have. */
function likeness(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  let both = 0;
  for (const w of a) if (b.has(w)) both += 1;
  return both / Math.max(1, a.size + b.size - both);
}
/** Only what is surely the same is refused here; the judge sees the closest live ones and catches the rest (JUDGE_REASONS). */
const SAME = 0.75;
/** Names in a question ("joined Vexor" is not "joined Morn"). The first word has a capital because it is first. */
const properOf = (s: string) => new Set((s.replace(/^\P{L}*\p{L}+/u, '').match(/\p{Lu}[\p{L}\p{M}'’-]+/gu) ?? []).map(normalizeAnswer));

/** Pure: a question as the search for repeats sees it. */
export function asBefore(id: string, d: Pick<TypeDraft, 'kind' | 'prompt' | 'payload'>): Before {
  const texts = slotsOf(d);
  const p = obj(d.payload);
  if (d.kind === 'missing_xi') return { id, kind: d.kind, title: `${en(p.team)} v ${en(p.opponent)}, ${en(p.match_label)}`, names: texts.slice(3).map((s) => s.text.en ?? '').filter(Boolean), accepted: [], side: normalizeAnswer(en(p.team)), ...(typeof p.date === 'string' ? { day: p.date } : {}) };
  if (d.kind === 'pass_chain') return { id, kind: d.kind, title: en(d.prompt), names: en(d.prompt).split(ARROW), accepted: [], ...(p.start_tm_id && p.target_tm_id ? { ends: [p.start_tm_id, p.target_tm_id].map(String).sort().join() } : {}) };
  return {
    id, kind: d.kind, title: d.kind === 'career_path' || d.kind === 'clue_chain' ? en(p.display_answer) : texts[0]?.text.en ?? '', accepted: list(p.accepted_answers),
    names: (d.kind === 'imposter_multi_select' ? rightOptions(p).map((i) => texts[i + 1]?.text.en ?? '') : d.kind === 'career_path' ? [] : texts.slice(1).map((s) => s.text.en ?? '')).filter(Boolean),
  };
}
/** A question's words made ready to compare, once: a day's drafts are held against thousands of live ones. */
interface Keys { years: string[]; proper: Set<string>; names: Set<string>; words: Set<string>; all: Set<string>; who: string; called: Set<string> }
const keysOf = new WeakMap<Before, Keys>();
function keys(b: Before): Keys {
  let k = keysOf.get(b);
  if (!k) {
    const person = b.kind === 'career_path' || b.kind === 'clue_chain';
    k = {
      years: b.title.match(YEARS) ?? [], proper: person ? new Set() : properOf(b.title), names: new Set(b.names.map(normalizeAnswer)), words: person ? new Set() : wordSet(b.title),
      all: person ? new Set() : wordSet(`${b.title} ${b.names.join(' ')}`), who: normalizeAnswer(b.title), called: person ? new Set([b.title, ...b.accepted].map(normalizeAnswer).filter((v) => v.length > 2)) : new Set(),
    };
    keysOf.set(b, k);
  }
  return k;
}
/** Makes questions ready to compare in pacer slices: thousands in one go would hold up every player on the server. */
export async function ready(all: readonly Before[], pace: () => Promise<void> = pacer(8)): Promise<readonly Before[]> {
  for (let i = 0; i < all.length; i += 1) {
    keys(all[i]!);
    if ((i & 31) === 31) await pace();
  }
  return all;
}
/** Sliced repeat scan over thousands of live questions so no stretch blocks a game server. */
export async function findTwin(me: Before, before: readonly Before[], pace: () => Promise<void> = pacer(8)): Promise<Before | undefined> {
  for (let i = 0; i < before.length; i += 1) {
    const b = before[i]!;
    if (b.id !== me.id && sameQuestion(b, me)) return b;
    if ((i & 63) === 63) await pace();
  }
  return undefined;
}
const DAY = 86_400_000;
/** Pure: whether two questions of a kind ask the same thing, the second one perhaps in other words. */
export function sameQuestion(a: Before, b: Before): boolean {
  if (a.kind !== b.kind) return false;
  const [x, y] = [keys(a), keys(b)];
  // One question per footballer: with his name found, the clues hardly matter. As samePlayer: the shown name of one is a name of the other.
  if (a.kind === 'career_path' || a.kind === 'clue_chain') return y.called.has(x.who) || x.called.has(y.who);
  // A team plays once a day, and its evening is the next day elsewhere. The oldest line-ups do not say the day: there the match and its men do.
  if (a.kind === 'missing_xi') return a.side === b.side && (a.day && b.day ? Math.abs(Date.parse(a.day) - Date.parse(b.day)) <= DAY : x.who === y.who && [...x.names].filter((v) => y.names.has(v)).length >= 9);
  // The same two footballers, whichever of them it starts from.
  if (a.kind === 'pass_chain') return (!!a.ends && a.ends === b.ends) || x.names.size === 2 && [...x.names].every((v) => y.names.has(v));
  if (x.years.length > 0 && y.years.length > 0 && !x.years.some((v) => y.years.includes(v))) return false;
  if (x.proper.size > 0 && y.proper.size > 0 && ![...x.proper].some((v) => y.proper.has(v))) return false;
  const shared = [...x.names].filter((v) => y.names.has(v)).length;
  const words = likeness(x.words, y.words);
  // The same task about other people is another question; about mostly the same ones it is not.
  const sameNames = shared >= Math.max(3, Math.ceil(Math.max(x.names.size, y.names.size) * 0.75));
  if (a.kind === 'put_in_order' || a.kind === 'high_low') return sameNames && words >= 0.6;
  return words >= SAME || (a.kind !== 'true_false' && sameNames && words >= 0.35);
}
/** Pure: the ones of the game that come closest, for the judge, who sees the same thing said in quite other words. */
export function nearest(d: Before, before: readonly Before[], most = 3): Before[] {
  if (d.kind === 'career_path' || d.kind === 'clue_chain' || d.kind === 'missing_xi' || d.kind === 'pass_chain') return [];
  return before.filter((b) => b.kind === d.kind && b.id !== d.id).map((b) => ({ b, like: likeness(keys(d).all, keys(b).all) }))
    .filter((x) => x.like >= 0.25).sort((x, y) => y.like - x.like).slice(0, most).map((x) => x.b);
}
/** Sliced version of `nearest` for server loops over thousands of live questions. */
export async function nearestSliced(d: Before, before: readonly Before[], most = 3, pace: () => Promise<void> = pacer(8)): Promise<Before[]> {
  if (d.kind === 'career_path' || d.kind === 'clue_chain' || d.kind === 'missing_xi' || d.kind === 'pass_chain') return [];
  const mine = keys(d).all;
  const hits: Array<{ b: Before; like: number }> = [];
  for (let i = 0; i < before.length; i += 1) {
    const b = before[i]!;
    if (b.kind === d.kind && b.id !== d.id) {
      const like = likeness(mine, keys(b).all);
      if (like >= 0.25) hits.push({ b, like });
    }
    if ((i & 63) === 63) await pace();
  }
  return hits.sort((x, y) => y.like - x.like).slice(0, most).map((x) => x.b);
}

// ── is it worth asking ─────────────────────────────────────────────────────

/** Pure: a question as HQ shows it and the judge reads it, with its answer. */
export const asItem = (d: TypeDraft): Pick<ShelfItem, 'title' | 'lines' | 'tags'> => ({ title: questionTitle(d.kind, d.prompt, d.payload), lines: questionLines(d.kind, d.payload), tags: [d.difficulty, TYPE_KINDS[d.kind].name] });
/** The same with all a player sees beside it: a line-up says whose it is and against whom. */
function asShown(d: TypeDraft): ReturnType<typeof asItem> {
  const p = obj(d.payload);
  return d.kind === 'missing_xi' ? { ...asItem(d), title: `${en(p.team)} v ${en(p.opponent)}, ${en(p.match_label)}, ${String(p.score)}, ${String(p.formation)}` } : asItem(d);
}
/** What a new question can do wrong next to the ones in the game. Added to the judge's own reasons. */
export const JUDGE_REASONS = { repeat: 'it asks the same thing as one listed under it as ALREADY IN THE GAME, only in other words; the same subject with another fact is no repeat' };
/** A question of one country is never shown to anybody else, so whether the world knows the man does not matter. */
const AT_HOME = 'An entry marked ONLY FOR PLAYERS IN a country is shown in that country and nowhere else. Read it as a football fan who grew up there: somebody every fan there remembers is known, also when nobody abroad has heard of him, and "right" is of 100 fans there. It has to mean something to them: one whom hardly any fan in that very country would know is "too obscure" as ever.';
/** Markets that are more than one country: the standard has no name for them. */
const WIDER: Readonly<Record<string, string>> = { latam: 'Latin America', arab: 'the Arab countries', nord: 'the Nordic countries' };
/** "br" is Brazil; the game says "uk" where the standard says "gb". */
const countryName = (market: string): string => WIDER[market] ?? (market.length === 2 ? new Intl.DisplayNames(['en'], { type: 'region' }).of(market === 'uk' ? 'GB' : market.toUpperCase()) : undefined) ?? market;
/** Pure: the country a question is made for, or null: it is for everybody. */
export const homeOf = (said: J): string | null => (typeof said.home === 'string' && /^[a-z]{2,8}$/.test(said.home) ? said.home : null);

/** Pure: the judge's job: the rules of each kind as the Quality Reader has them, and each question with the live ones closest to it. */
export function judgeInput(rows: ReadonlyArray<{ id: string; draft: TypeDraft; near: readonly Before[]; home?: string | null }>): J {
  const kinds = [...new Set(rows.map((r) => r.draft.kind))];
  const atHome = rows.some((r) => r.home);
  return {
    game: 'daily-challenges', name: 'the Daily Challenges (several small games; the word in [brackets] says which one a question is for)', reasons: JUDGE_REASONS,
    about: kinds.map((k) => `[${TYPE_KINDS[k].name}] ${READ_PLACES.find((p) => p.game === 'daily-challenges' && p.group === k)!.about}`).join('\n') + (atHome ? `\n${AT_HOME}` : ''),
    items: rows.map(({ id, draft, near, home }) => ({
      id, text: [readText(asShown(draft), `${TYPE_KINDS[draft.kind].name}, ${draft.difficulty}${home ? `, ONLY FOR PLAYERS IN ${countryName(home).toUpperCase()}` : ''}`), ...near.map((b) => `   ALREADY IN THE GAME: ${cut(b.title, 200)}${draft.kind === 'true_false' ? '' : ` (${cut(b.names.join(', '), 200)})`}`)].join('\n'),
    })),
  };
}
export interface JudgeAnswer { verdict?: unknown; reasons?: unknown; doubt?: unknown; why?: unknown }
/** Pure: only what the judge calls good goes on. What it finds hard to believe goes to the fact check with it. */
export function readJudge(a: JudgeAnswer | null | undefined): Said<{ doubt: string }> {
  if (!a || !['good', 'medium', 'bad'].includes(String(a.verdict))) return { say: 'again', why: 'The judge gave no answer' };
  if (a.verdict === 'good') return { say: 'go', with: { doubt: typeof a.doubt === 'string' ? a.doubt.slice(0, 300) : '' } };
  return { say: 'no', why: `Not good enough${a.verdict === 'medium' ? ' (medium)' : ''}: ${[list(a.reasons).join(', '), typeof a.why === 'string' ? a.why : ''].filter(Boolean).join('. ') || 'no reason was given'}`.slice(0, 400) };
}

// ── answered blind ─────────────────────────────────────────────────────────

const LETTERS = 'ABCDEFGHIJKL';
const hex = (s: string) => createHash('sha256').update(s).digest('hex');
/** Pure: the order things are shown in, its own for every question and try, so nobody learns from a place. */
export const shuffled = (n: number, salt: string): number[] => Array.from({ length: n }, (_, i) => i).sort((a, b) => (hex(`${salt}:${a}`) < hex(`${salt}:${b}`) ? -1 : 1));

/** Pure: the question without its answer. `mended`: its way was put right by another checker, so memory is not enough. */
export function blindAsk(d: TypeDraft, salt: string, mended = false): J {
  const p = obj(d.payload);
  const texts = slotsOf(d);
  const game = TYPE_KINDS[d.kind].game;
  const lettered = (items: string[]) => Object.fromEntries(shuffled(items.length, salt).map((at, i) => [LETTERS[i], items[at]!]));
  switch (d.kind) {
    case 'career_path': return { game, clubs: arr(p.clubs).map(en), question: 'Who is he? And is this every club of his senior career, loans included, in the order he played for them? It is "wrong" when one is missing, does not belong or stands in another place; still give his name then.' + (mended ? ' Open a page with his whole career and hold every club against it, also when you know him well: here only "web" with that page counts.' : '') };
    case 'clue_chain': return { game, clues: arr(p.clues).map((c) => en(obj(c).content)) };
    case 'true_false': return { game, statement: texts[0]!.text.en };
    case 'put_in_order': return { game, task: texts[0]!.text.en, items: lettered(texts.slice(1).map((s) => s.text.en!)) };
    case 'imposter_multi_select': return { game, question: texts[0]!.text.en, options: lettered(texts.slice(1).map((s) => s.text.en!)) };
    case 'countdown_list': return { game, question: texts[0]!.text.en };
    case 'high_low': return { game, number: texts[0]!.text.en, pairs: arr(p.matchups).map((m) => [en(obj(m).left_name), en(obj(m).right_name)]) };
    case 'missing_xi': return { game, match: en(p.match_label), date: p.date, team: en(p.team), opponent: en(p.opponent), formation: p.formation, places: arr(p.slots).map((m) => obj(m).position) };
    case 'pass_chain': return { game, players: texts.slice(0, 2).map((s) => s.text.en) };
  }
}

export interface BlindAnswer { answer?: unknown; also?: unknown; verdict?: unknown; how?: unknown; url?: unknown; note?: unknown }
/** go: it is ours. no: refused, with why. again: nothing can be said, so somebody is asked once more. */
export type Said<T = unknown> = { say: 'go'; with: T } | { say: 'no'; why: string } | { say: 'again'; why: string };
/** What the blind checker found that ours does not have, for the fact check. */
export interface Differs { /** The name fans know him by, where ours is another one it takes too ("Vexo" for "Vexandro da Silva Neto"). */ known?: string; /** Right answers we do not list. */ more: string[]; /** Ours the checker did not name. */ less: string[]; /** What the blind checker has against the way of a footballer he knew all the same. */ path?: string; /** Numbers of the pairs, as the checker has them. */ numbers: Array<[number | null, number | null]> }
const NOTHING: Differs = { more: [], less: [], numbers: [] };
/** Pure: whether two names are one man's or one club's: by the game's own reader, or all words of the shorter in the longer. */
export function sameName(theirs: string, accepted: readonly string[], display: string): boolean {
  if (fuzzyMatchesAnswerV2(theirs, [display, ...accepted])) return true;
  const [a, b] = [normalizeAnswer(theirs).split(' ').filter(Boolean), normalizeAnswer(display).split(' ').filter(Boolean)];
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  // One word alone may be somebody else's first name or surname.
  return short.length >= 2 && short.every((w) => long.includes(w));
}
/** Pure: whether two first names can be one man's: the same, an initial, or the short form of the other. */
const firstNames = (a: string, b: string) => {
  const [short, long] = [a, b].map((x) => x.replace(/[jy]/g, 'i')).sort((x, y) => x.length - y.length) as [string, string];
  return short.length === 1 || short.length >= 3 ? long.startsWith(short) : short === long;
};
/** Pure: whether a name the checker gave is this man of a line-up. A surname alone is enough, one with another first name before it is not. */
function thisMan(m: J, theirs: string): boolean {
  const shown = en(m.name);
  const words = (s: string) => normalizeAnswer(s).split(' ').filter(Boolean);
  const [x, y] = [words(theirs), words(shown)];
  const names = list(m.accepted_answers);
  if (x.length < 2 || y.length < 2) return sameName(theirs, names, shown) || x.at(-1) === y.at(-1) || (y.length === 1 && x.includes(y[0]!));
  return [shown, ...names].some((name) => {
    const his = words(name);
    if (his.length < 2) return false;
    if (his.at(-1) !== x.at(-1)) return sameName(theirs, [], name);
    // A slip in a first name is not forgiven here: brothers and namesakes are one letter apart.
    return firstNames(x[0]!, his[0]!) || (his.length <= x.length ? his.every((w) => x.includes(w)) : x.every((w) => his.includes(w)));
  });
}
/** Pure: every man with a name of the checker's that is his alone, and who is left over on both sides. */
function eachHisOwn(men: readonly J[], theirs: readonly string[]): { less: string[]; more: string[] } {
  const of = new Map<number, number>();
  const place = (i: number, tried: Set<number>): boolean => theirs.some((x, j) => {
    if (tried.has(j) || !thisMan(men[i]!, x)) return false;
    tried.add(j);
    if (of.has(j) && !place(of.get(j)!, tried)) return false;
    of.set(j, i);
    return true;
  });
  const less = men.filter((_, i) => !place(i, new Set())).map((m) => en(m.name));
  return { less, more: theirs.filter((_, j) => !of.has(j)) };
}
const lettersOf = (v: unknown) => (typeof v === 'string' ? v : list(v).join('')).toUpperCase().replace(/[^A-L]/g, '');
const say = (note: unknown, or: string) => (typeof note === 'string' && note.trim() ? note.trim().slice(0, 300) : or);

/** Pure: what a blind answer means next to ours. No answer, no evidence or doubt is "again", never "fine". `mended`: the way of this career was put right once already. */
export function readBlind(d: TypeDraft, salt: string, a: BlindAnswer | null | undefined, mended = false): Said<Differs> {
  if (!a) return { say: 'again', why: 'The checker gave no answer' };
  const p = obj(d.payload);
  // He knew the man, only the way is not right: the fact checker looks up the whole of it, once.
  if (d.kind === 'career_path' && !mended && (a.verdict === 'wrong' || a.verdict === 'stale') && typeof a.answer === 'string' && sameName(a.answer, list(p.accepted_answers), en(p.display_answer)))
    return { say: 'go', with: { ...NOTHING, path: say(a.note, 'The way is not right') } };
  const no = (why: string): Said<Differs> => ({ say: 'no', why });
  if (a.verdict === 'ambiguous') return no(`More than one answer is right: ${say(a.note, 'the checker did not say which')}`);
  if (a.verdict === 'stale') return no(`It is about something that keeps changing: ${say(a.note, 'no day or season is named')}`);
  if (a.verdict === 'wrong') return no(`Something in it is untrue: ${say(a.note, 'the checker found no right answer')}`);
  // "Looked it up" without the page is not evidence.
  if (a.verdict !== 'ok' || !(a.how === 'known' || (a.how === 'web' && evidenceUrl(a.url)))) return { say: 'again', why: say(a.note, 'The checker could not settle it') };
  const other = (theirs: string, ours: string) => no(`Answered without seeing ours, the checker says ${theirs}; ours is ${ours}${a.note ? `. ${say(a.note, '')}` : ''}`);
  switch (d.kind) {
    case 'career_path': case 'clue_chain': {
      const ours = en(p.display_answer);
      if (typeof a.answer !== 'string' || !a.answer.trim()) return { say: 'again', why: 'The checker could not find him' };
      if (!sameName(a.answer, list(p.accepted_answers), ours)) return other(a.answer, ours);
      const also = list(a.also).filter((x) => !sameName(x, list(p.accepted_answers), ours));
      if (also.length) return no(`It fits somebody else too: ${also.slice(0, 3).join(', ')}`);
      const known = a.answer.trim();
      const taken = normalizeAnswer(known) !== normalizeAnswer(ours) && list(p.accepted_answers).some((x) => normalizeAnswer(x) === normalizeAnswer(known));
      return { say: 'go', with: taken && known.length <= MAX.name ? { ...NOTHING, known } : NOTHING };
    }
    case 'true_false': {
      const theirs = String(a.answer ?? '').trim().toLowerCase();
      const ours = rightOptions(p)[0] === 0 ? 'true' : 'false';
      return theirs !== 'true' && theirs !== 'false' ? { say: 'again', why: 'No true or false was given' } : theirs === ours ? { say: 'go', with: NOTHING } : other(theirs, ours);
    }
    case 'put_in_order': case 'imposter_multi_select': {
      const names = slotsOf(d).slice(1).map((s) => s.text.en!);
      const shown = shuffled(names.length, salt);
      const theirs = [...new Set(lettersOf(a.answer))].map((l) => shown[LETTERS.indexOf(l)]).filter((i): i is number => i !== undefined);
      const ours = d.kind === 'put_in_order' ? inOrder(p).map((x) => x.i) : rightOptions(p);
      if (theirs.length === 0 || (d.kind === 'put_in_order' && theirs.length !== ours.length)) return { say: 'again', why: 'The answer could not be read' };
      const key = (at: number[]) => (d.kind === 'put_in_order' ? at : [...at].sort((x, y) => x - y)).map((i) => names[i]).join(', ');
      return key(theirs) === key(ours) ? { say: 'go', with: NOTHING } : other(key(theirs), key(ours));
    }
    case 'high_low': {
      const pairs = arr(p.matchups).map(obj);
      const theirs = arr(a.answer).map((x) => [Number.isFinite(arr(x)[0]) ? Number(arr(x)[0]) : null, Number.isFinite(arr(x)[1]) ? Number(arr(x)[1]) : null] as [number | null, number | null]);
      if (theirs.length !== pairs.length || theirs.some(([l, r]) => l === null || r === null)) return { say: 'again', why: 'A number is missing in the answer' };
      const at = pairs.findIndex((m, i) => winner(theirs[i]![0]!, theirs[i]![1]!) !== winner(Number(m.left_value), Number(m.right_value)));
      if (at >= 0) return other(`${en(pairs[at]!.left_name)} ${theirs[at]![0]}, ${en(pairs[at]!.right_name)} ${theirs[at]![1]}`, `${pairs[at]!.left_value} and ${pairs[at]!.right_value}`);
      return { say: 'go', with: { ...NOTHING, numbers: theirs } };
    }
    case 'countdown_list': {
      const groups = arr(p.answer_groups).map(obj);
      const theirs = [...new Set(list(a.answer))];
      if (theirs.length === 0) return { say: 'again', why: 'No list was given' };
      const mine = (g: J, x: string) => sameName(x, list(g.accepted_answers), en(g.display));
      const less = groups.filter((g) => !theirs.some((x) => mine(g, x))).map((g) => en(g.display));
      const more = theirs.filter((x) => !groups.some((g) => mine(g, x)));
      if (less.length > groups.length * 0.3 || more.length > groups.length * 0.5) return no(`The checker's list is another one: ${[less.length && `without ${less.slice(0, 5).join(', ')}`, more.length && `with ${more.slice(0, 5).join(', ')}`].filter(Boolean).join('; ')}`);
      return { say: 'go', with: { ...NOTHING, more, less } };
    }
    case 'missing_xi': {
      const men = arr(p.slots).map(obj);
      const theirs = [...new Set(list(a.answer))];
      if (theirs.length !== 11) return { say: 'again', why: `The checker named ${theirs.length} men, not eleven` };
      const { less, more } = eachHisOwn(men, theirs);
      const why = `The checker's eleven is another one: without ${less.slice(0, 5).join(', ')}; with ${more.slice(0, 5).join(', ')}`;
      // One man may be a slip of the checker, so somebody is asked once more; two different elevens never go on.
      return less.length === 0 ? { say: 'go', with: NOTHING } : less.length > 2 ? no(why) : { say: 'again', why };
    }
    case 'pass_chain': {
      // Only a list with nothing in it says "none"; one that cannot be read does not.
      const read = (v: unknown) => (Array.isArray(v) && v.every((x) => typeof x === 'string' && x.trim()) ? (v as string[]) : null);
      const [clubs, coaches] = [read(a.answer), read(a.also)];
      if (!clubs || !coaches) return { say: 'again', why: 'The checker did not say which clubs and coaches both had' };
      if (clubs.length) return no(`Nobody has to look for a way: both played for ${clubs.slice(0, 3).join(' and ')}`);
      return coaches.length ? no(`Nobody has to look for a way: both played under ${coaches.slice(0, 3).join(' and ')}`) : { say: 'go', with: NOTHING };
    }
  }
}

/** Pure: the footballer under the name fans know him by; the one it had still counts as right. */
export function underKnownName(d: TypeDraft, known: string | undefined): TypeDraft {
  if (!known) return d;
  const p = obj(d.payload);
  const accepted = list(p.accepted_answers);
  return { ...d, payload: { ...p, display_answer: { en: known }, accepted_answers: [...accepted, ...[en(p.display_answer)].filter((x) => x && !accepted.includes(x))] } };
}

// ── every claim on a page ──────────────────────────────────────────────────

/**
 * `must`: the names the cited page has to speak of, each with the ways to write it; `need`: how many of them (one).
 * None: no page can prove it, and a "true" does not count. `about`: which thing of the question it is. `changes`: a
 * "false" does not turn the question down but changes it. `loose`: a "true" changes nothing and needs no page.
 * `follows`: it comes out of the claims above it, so it needs no page of its own.
 */
export interface Claim { text: string; must: string[][]; need?: number; about: string; changes?: true; loose?: true; follows?: true }
/** Words that stand on almost any page about football: alone they say nothing about whose page it is. */
const ANYWHERE = new Set('united city town county club clubs football soccer futbol calcio fussball league cup world final finals super champions championship national nations team international european europa sport sports sporting sportiva athletic atletico athletico association real saint santa young boys stars star rovers wanderers north south east west central states kingdom republic island islands coast junior senior'.split(' '));
/** One name with its spellings: whole, and each longer word or the last one where that word is its own. */
const spelled = (...names: string[]) => [...new Set(names.flatMap((n) => [n, ...[lastWord(n), ...n.split(/\s+/).filter((w) => w.length >= 5)].filter((w) => !ANYWHERE.has(normalizeAnswer(w)))]).filter((w) => w.trim().length >= 3))];
const namesOn = (...names: string[]): string[][] => { const one = spelled(...names); return one.length ? [one] : []; };

/** How a sentence may begin without naming anybody. */
const OPENERS = new Set('the a an in at on of for by with from to as after before during since until when while where who which that this these those there it he she they his her their its only no not both each every all most more many few one two three four five six seven eight nine ten neither either despite although unlike across between under over first last penalties goalkeepers players teams clubs referees substitutes'.split(' '));
const DATES = new Set('january february march april may june july august september october november december monday tuesday wednesday thursday friday saturday sunday'.split(' '));
const INSIDE = new Set('de da do dos di del della van von der den ten ter bin al of'.split(' '));
/** Pure: the names in a sentence: capitals that stand together, without the word that has one only because it is first. */
export function namesIn(sentence: string): string[] {
  const names: string[] = [];
  let run: string[] = [];
  let first = true;
  const end = () => {
    while (run.length && INSIDE.has(run.at(-1)!)) run.pop();
    if (run.join(' ').length >= 3 && !run.every((w) => DATES.has(w.toLowerCase()))) names.push(run.join(' '));
    run = [];
  };
  for (const token of sentence.split(/\s+/).filter(Boolean)) {
    const word = token.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '').replace(/['’]s$/u, '');
    if (/^[^\p{L}\p{N}]/u.test(token)) end();
    if (/^\p{Lu}/u.test(word) && !(first && OPENERS.has(word.toLowerCase()))) run.push(word);
    else if (run.length && INSIDE.has(word)) run.push(word);
    else end();
    if (/[^\p{L}\p{N}'’]$/u.test(token) || /['’]s$/u.test(token)) end();
    first = /[.!?]["”’)]*$/u.test(token);
  }
  end();
  const wordsOfName = names.map((n) => normalizeAnswer(n).split(' '));
  // "Vexor" next to "Vexor City" is one name, not two.
  return names.filter((_, i) => !wordsOfName.some((other, j) => j !== i && wordsOfName[i]!.every((w) => other.includes(w)) && (other.length > wordsOfName[i]!.length || j < i)));
}

/** What a career is put right with. */
const WHOLE_WAY = '"is", when it is false: the WHOLE right way, every club he played a senior match for from the first to the last, separated by " → ", our spelling for the clubs we have, and nothing else.';
/**
 * Pure: the clubs of a career as a checker gives them, or null when it is no whole way or hardly the same man's. A club we
 * have keeps its texts in every language.
 */
export function wayOf(is: string, ours: readonly unknown[]): Text[] | null {
  const had = new Map(ours.map((c) => [normalizeAnswer(en(c)), textOf(c)]));
  const names = is.replace(/\.\s*$/, '').split(/\s*(?:→|->)\s*/).map((x) => x.replace(/\s*\([^)]*\)\s*$/, '').trim());
  if (names.length < 2 || names.some((x) => !/^[\p{L}\p{N}]/u.test(x) || x.length > MAX.name || /[:;,]/.test(x))) return null;
  const way = oneStay(names.map((x) => had.get(normalizeAnswer(x)) ?? { en: x })) as Text[];
  const found = new Set(names.map(normalizeAnswer));
  return [...had.keys()].filter((x) => found.has(x)).length * 2 >= had.size ? way : null;
}

/** Pure: what has to be true for the question to be right, one claim at a time. `mended`: a way a checker gave, which the page has to show club by club. */
export function claimsOf(d: TypeDraft, differs: Differs = NOTHING, mended = false): { question: string; claims: Claim[] } {
  const p = obj(d.payload);
  const texts = slotsOf(d);
  const title = texts[0]?.text.en ?? '';
  const who = en(p.display_answer);
  const him = namesOn(who, ...list(p.accepted_answers));
  /** A number or two letters stand on every page: there the page has to speak of what the question is about. */
  const subject = (name: string) => { const own = namesOn(name); return own.length ? own : namesIn(title).map((n) => spelled(n)).filter((n) => n.length > 0).slice(0, 1); };
  const others = list(p.accepted_answers).filter((x) => normalizeAnswer(x) !== normalizeAnswer(who));
  // A player types a name; one that is somebody else's would let a wrong guess through.
  const called: Claim[] = others.length ? [{ about: 'names', must: him, changes: true, loose: true, text: `Each of these may be taken as an answer for ${who}, because fans who say it mean him: ${others.join(' | ')}. (A spelling mistake is fine. "false" when one of them alone is another person\'s name for most fans, or never his; "is": those, separated by " | ".)` }] : [];
  switch (d.kind) {
    case 'career_path': {
      const clubs = arr(p.clubs).map(en);
      // He and every club, each once: a page that lacks one of them proves nothing.
      const each = [...new Map(clubs.map((c) => [normalizeAnswer(c), [c, ...spelled(c)]])).values()];
      return { question: `Career path of ${who}: ${clubs.join(' → ')}`, claims: [
        { about: 'order', ...(mended ? { must: [...him, ...each], need: him.length + each.length } : { must: him }), text: `${who} played senior football for these clubs in this order: ${clubs.join(' → ')}. (A return from a loan is a stay of its own only when he played for the club again. ${WHOLE_WAY})` },
        { about: 'whole', must: him, text: `No other club of his senior career is missing there, loans included. (Youth teams, reserve teams, clubs he never played a match for and what he did after his last season do not count. ${WHOLE_WAY})` },
        ...called,
      ] };
    }
    case 'clue_chain':
      return { question: `Who am I? The answer is ${who}`, claims: arr(p.clues).map((c, i) => ({ about: `c${i + 1}`, must: him, text: `True of ${who}: “${en(obj(c).content)}”` })).concat(called) };
    case 'true_false': {
      // One name is on thousands of pages; two of the statement's names together are on those about it.
      const all = namesIn(title);
      const own = all.filter((n) => !n.split(' ').every((w) => ANYWHERE.has(normalizeAnswer(w))));
      const names = (own.length >= 2 ? own : all).map((n) => spelled(n));
      return { question: 'True or false', claims: [{ about: 'q', must: names, need: Math.min(2, names.length), text: rightOptions(p)[0] === 0 ? `Every part of this is true: “${title}”` : `This statement is untrue, as our answer says (the claim is "true" when a page shows that it is; "is": what is really so): “${title}”` }] };
    }
    case 'put_in_order': {
      const order = inOrder(p).map((x) => texts[x.i + 1]!.text.en!);
      return { question: title, claims: [
        ...order.map((name, i) => ({ about: `i${i + 1}`, must: namesOn(name), text: `${name}: give in "is" the date or number the order goes by, as exactly as the page has it.` })),
        { about: 'order', must: [], follows: true, text: `The right order, first to last, is: ${order.join(', ')}.` },
      ] };
    }
    case 'high_low':
      return { question: `Who has more? ${title}`, claims: arr(p.matchups).map(obj).flatMap((m, i) => (['left', 'right'] as const).map((side) => ({
        about: `${side}${i}`, must: namesOn(en(m[`${side}_name`])), changes: true as const, text: `${en(m[`${side}_name`])}: ${String(m[`${side}_value`])} (${title}). "is": the right number when it is another.` }))) };
    case 'imposter_multi_select':
      return { question: title, claims: arr(p.options).map((o, i) => ({ about: `o${i + 1}`, must: subject(en(obj(o).text)), text: `“${en(obj(o).text)}” is ${obj(o).is_correct === true ? 'a right answer' : 'NOT a right answer'}.` })) };
    case 'countdown_list': {
      const ours = arr(p.answer_groups).map((g) => en(obj(g).display));
      return { question: title, claims: [
        ...ours.map((x, i) => ({ about: `a${i + 1}`, must: namesOn(x), changes: true as const, text: `“${x}” belongs to the list.` })),
        ...differs.more.map((x) => ({ about: 'more', must: namesOn(x), changes: true as const, text: `“${x}” belongs to the list too. (When it does not: name a page that speaks of it and shows why.)` })),
        { about: 'whole', must: [], follows: true, text: `Nobody and nothing else belongs to the list than: ${[...ours, ...differs.more].join(', ')}. ("is": who or what is missing there, and nothing else.)` },
      ] };
    }
    case 'missing_xi': return { question: `Name the eleven: ${asShown(d).title}, ${String(p.date)}`, claims: lineUpClaims(p) };
    case 'pass_chain': {
      const way = arr(p.solution).map(obj);
      const men = [en(slotsOf(d)[0]?.text), ...way.map((s) => en(s.name))];
      return { question: `Pass Chain: ${title} to ${men.at(-1)}, over ${way.map((s) => en(s.via)).join(' and ')}`, claims: way.flatMap((s, i) => [men[i]!, men[i + 1]!].map((man) => ({
        about: `${man} at ${en(s.via)}`, must: [...namesOn(man), ...namesOn(en(s.via)).map((ways) => ways.filter((w) => /\p{L}/u.test(w)))], need: 2,
        text: `${man}, the footballer, played at least one competitive match for the first team of ${en(s.via)}. (A loan counts. Youth, reserve and B teams, friendlies, a coach's job, and a signing without a match do not.)` }))) };
    }
  }
}

/** The page has to name this many of the eleven: one man may be written another way there. */
const MEN_ON_THE_PAGE = 10;
/** Pure: what has to be true of a line-up. */
function lineUpClaims(p: J): Claim[] {
  const men = arr(p.slots).map(obj);
  const [team, against] = [en(p.team), en(p.opponent)];
  const latin = (m: J) => list(m.accepted_answers).filter((x) => /\p{Script=Latin}/u.test(x));
  const all = { must: men.map((m) => spelled(en(m.name), ...latin(m))), need: MEN_ON_THE_PAGE };
  const line = (y: unknown) => men.filter((m) => m.y === y).sort((a, b) => Number(a.x) - Number(b.x)).map((m) => `${en(m.name)} (${String(m.position)})`).join(', ');
  const heights = [...new Set(men.filter((m) => m.position !== 'GK').map((m) => Number(m.y)))].sort((a, b) => b - a);
  // A nickname or another man's name is worth a look; a part of his own name is not.
  const words = (s: string) => normalizeAnswer(s).split(' ');
  const strange = men.map((m) => ({ who: en(m.name), names: latin(m).filter((x) => !words(x).every((w) => words(en(m.name)).includes(w))) })).filter((x) => x.names.length > 0);
  return [
    { about: 'match', must: [...namesOn(team), ...namesOn(against)], need: 2, text: `${team} played ${against} on ${String(p.date)} (${en(p.match_label)}; a day earlier or later is fine where the clock differs). The result, ${team} first, was ${String(p.score)}${String(p.score).includes('(') ? ', the penalty shoot-out in brackets' : ''}.` },
    { about: 'eleven', ...all, text: `These eleven started for ${team}, and nobody else: ${men.map((m) => en(m.name)).join(', ')}. ("is": who did not start, and who did.)` },
    { about: 'shirts', ...all, text: `They wore these numbers: ${men.map((m) => `${en(m.name)} ${m.number === null ? '(we do not say)' : String(m.number)}`).join(', ')}. ("is": the right ones.)` },
    { about: 'places', ...all, text: `They stood like this, each line from the team's left to its right. Goalkeeper: ${en(men.find((m) => m.position === 'GK')?.name)}. From the back: ${heights.map(line).join('; ')}. ("false" only when somebody stands in quite another part of the pitch, such as a defender among the forwards or a man on the wrong side; pages draw the same team a little differently.)` },
    ...(strange.length ? [{ about: 'names', must: all.must, changes: true as const, loose: true as const, text: `Each of these may be taken as an answer for the man before it, because fans who say it mean him: ${strange.map((x) => `${x.who}: ${x.names.join(', ')}`).join('; ')}. (A spelling mistake is fine. "is": those that are another person's name for most fans, or never his, separated by " | ".)` }] : []),
  ];
}

export interface FactAnswer { claims?: unknown; pages?: unknown; problem?: unknown }
interface Checked { verdict: 'true' | 'false' | 'unsure'; is: string; url: string | null; seen: boolean | null }
/** Why the page of a claim does not count; the same words tell the next checker to find another one. */
const unseen = (c: Checked) => (!c.url ? 'no page was named' : c.seen === false ? 'the page it names does not speak of it' : 'the page it names could not be opened');

/**
 * Pure: one checked claim per claim asked, in their order. A word counts only with a page our own code has opened and
 * found the names on; a page that is not there, does not open or was not looked at is no proof. Left are a "false" that
 * only turns the question down, and what follows from other claims.
 */
function checkedClaims(claims: readonly Claim[], a: FactAnswer): Checked[] {
  const said = arr(a.claims).map(obj);
  return claims.map((claim, i) => {
    const mine = said.filter((c) => c.c === i + 1);
    const c = mine.length === 1 ? mine[0]! : {};
    const url = evidenceUrl(c.url);
    const seen = typeof c.seen === 'boolean' ? c.seen : null;
    const word = c.verdict === 'true' || c.verdict === 'false' ? c.verdict : 'unsure';
    const proof = url !== null && seen === true;
    const free = claim.follows || (word === 'true' ? claim.loose : !claim.changes);
    return { verdict: proof || free ? word : 'unsure', is: typeof c.is === 'string' ? c.is.trim().slice(0, 400) : '', url, seen };
  });
}
/** Pure: "2008-08-27", "2008" or a number, comparable to the precision both have; null when it is neither. */
function compared(a: string, b: string): number | null {
  const [x, y] = [a, b].map((s) => /^\s*(\d{4})(?:-(\d{1,2}))?(?:-(\d{1,2}))?\s*$/.exec(s));
  if (x && y) {
    for (let i = 1; i <= 3; i += 1) {
      if (x[i] === undefined || y[i] === undefined) return i === 1 ? null : 0;
      if (Number(x[i]) !== Number(y[i])) return Number(x[i]) - Number(y[i]);
    }
    return 0;
  }
  const [n, m] = [a, b].map((s) => (/^\s*-?[\d., ]*\d/.test(s) ? Number(s.replace(/[, ]/g, '').match(/-?\d+(\.\d+)?/)?.[0]) : NaN));
  return Number.isFinite(n) && Number.isFinite(m) ? n! - m! : null;
}

const settledClaim = (c: Checked) => c.verdict !== 'unsure';
/** Pure: what the fact checker is asked: all claims, or after a first check only the ones no page has settled. `at`: which of all claims each one is. */
export function factsAsk(d: TypeDraft, differs: Differs, before?: FactAnswer | null, mended = false): { question: string; claims: Claim[]; at: number[] } {
  const { question, claims } = claimsOf(d, differs, mended);
  const checked = before ? checkedClaims(claims, before) : [];
  // What follows from the others is asked with them again.
  const at = claims.flatMap((c, i) => (checked[i] && settledClaim(checked[i]!) && !c.follows ? [] : [i]));
  // Told which page did not count, the next checker does not come back with the same one.
  const told = (i: number) => (checked[i]?.url && checked[i]!.seen !== true && !claims[i]!.follows ? `${claims[i]!.text} (Find another page than ${checked[i]!.url}: ${unseen(checked[i]!)}.)` : claims[i]!.text);
  return { question, claims: at.map((i) => ({ ...claims[i]!, text: told(i) })), at };
}
/** Pure: the second answer put together with what the first one had settled. */
export function factsTogether(d: TypeDraft, differs: Differs, before: FactAnswer | null | undefined, a: FactAnswer | null | undefined, mended = false): FactAnswer | null {
  if (!a) return before ?? null;
  const { at } = factsAsk(d, differs, before, mended);
  const fresh = arr(a.claims).map(obj).flatMap((c) => { const i = at[Number(c.c) - 1]; return i === undefined ? [] : [{ ...c, c: i + 1 }]; });
  return { claims: [...arr(before?.claims).map(obj).filter((c) => !at.includes(Number(c.c) - 1)), ...fresh], problem: a.problem };
}

export interface Proven { /** The question put right where both checkers found the same, or as it was. */ payload: J; changes: string[]; sources: string[]; /** The way of a career is another one now: every step looks at it from the start. */ mended?: true }
/** Pure: what the pages said of a question. It goes on only when every claim is true on a page our own code has seen, or when both checkers put the same thing right and a page shows it. */
export function readFacts(d: TypeDraft, differs: Differs, a: FactAnswer | null | undefined, mended = false): Said<Proven> {
  if (!a) return { say: 'again', why: 'The fact check gave no answer' };
  const { claims } = claimsOf(d, differs, mended);
  const checked = checkedClaims(claims, a);
  const payload = structuredClone(obj(d.payload));
  const changes: string[] = [];
  const problem = typeof a.problem === 'string' ? a.problem.trim() : '';
  if (problem) return { say: 'no', why: `Unfair as it is: ${problem.slice(0, 300)}` };
  const by = (about: string) => checked[claims.findIndex((c) => c.about === about)];
  const untrue = (i: number): Said<Proven> => ({ say: 'no', why: `Untrue: ${cut(claims[i]!.text, 160)}${checked[i]!.is ? ` Right is: ${checked[i]!.is}` : ''}${checked[i]!.url ? ` (${checked[i]!.url})` : ''}` });
  const settled = new Set<number>();

  if (d.kind === 'high_low') {
    // A number is put right only when both checkers, who do not know of each other, have the same one and the winner stays.
    for (const [i, m] of arr(payload.matchups).map(obj).entries()) for (const [side, name] of (['left', 'right'] as const).entries()) {
      const at = i * 2 + side;
      if (checked[at]?.verdict !== 'false') continue;
      const theirs = Number(checked[at]!.is.match(/-?\d+(\.\d+)?/)?.[0] ?? NaN);
      if (!Number.isFinite(theirs) || differs.numbers[i]?.[side] !== theirs) return untrue(at);
      changes.push(`${en(m[`${name}_name`])}: ${String(m[`${name}_value`])} is now ${theirs}`);
      m[`${name}_value`] = theirs;
      settled.add(at);
    }
    const before = arr(obj(d.payload).matchups).map(obj);
    const turned = arr(payload.matchups).map(obj).findIndex((m, i) => winner(Number(m.left_value), Number(m.right_value)) !== winner(Number(before[i]!.left_value), Number(before[i]!.right_value)));
    if (turned >= 0) return { say: 'no', why: `With the right numbers the winner is another one: ${changes.join('; ')}` };
  }
  if (d.kind === 'countdown_list') {
    const groups = arr(payload.answer_groups).map(obj);
    const out = new Set<number>();
    for (const [i, g] of groups.entries()) if (checked[i]!.verdict === 'false') {
      // One of them still lists it, so nobody can say.
      if (!differs.less.includes(en(g.display))) return untrue(i);
      out.add(i); settled.add(i); changes.push(`${en(g.display)} taken out`);
    }
    const more = differs.more.filter((_, j) => { const at = groups.length + j; settled.add(at); return checked[at]!.verdict === 'true'; });
    const unsure = differs.more.find((_, j) => checked[groups.length + j]!.verdict === 'unsure');
    if (unsure) return { say: 'again', why: `Nobody could settle whether ${unsure} belongs to the list` };
    payload.answer_groups = [...groups.filter((_, i) => !out.has(i)), ...more.map((x) => ({ id: hex(`${en(d.prompt)}:${x}`).slice(0, 32), display: { en: x }, accepted_answers: [x, ...(x.includes(' ') ? [lastWord(x)] : [])] }))];
    changes.push(...more.map((x) => `${x} added`));
    if (by('whole')?.verdict === 'false' && by('whole')!.is) return { say: 'no', why: `The list is not whole: ${by('whole')!.is}` };
    if (changes.length > 3) return { say: 'no', why: `Too much of the list had to be changed: ${changes.join('; ')}` };
  }
  if (d.kind === 'career_path') {
    const [order, whole] = [by('order')!, by('whole')!];
    const off = [order, whole].filter((c) => c.verdict === 'false');
    if (off.length && !mended) {
      const ways = off.map((c) => wayOf(c.is, arr(payload.clubs)));
      const shown = off.filter((c) => c.seen === true && c.url);
      const way = ways.find((w, i) => w && shown.includes(off[i]!));
      // Two ways that differ: nobody knows which is right, whether their pages were seen or not.
      if (way && ways.every((w) => !w || w.map(en).join() === way.map(en).join())) {
        const next = { ...payload, clubs: way };
        const fault = shapeFaults({ ...d, payload: next })[0];
        if (fault) return { say: 'no', why: `Put right it does not fit the game: ${fault}` };
        if (way.map(en).join() !== arr(payload.clubs).map(en).join()) return { say: 'go', with: { payload: next, mended: true, sources: [...new Set(shown.map((c) => c.url!))], changes: [`The way was ${arr(payload.clubs).map(en).join(' → ')}`] } };
      }
    }
    if (!off.length && differs.path) return { say: 'no', why: `The checkers do not agree on his way: ${differs.path}` };
  }
  const names = claims.findIndex((c) => c.about === 'names');
  if (names >= 0 && checked[names]!.verdict === 'false' && d.kind === 'missing_xi') {
    const out = new Set(checked[names]!.is.split('|').map(normalizeAnswer).filter(Boolean));
    const gone: string[] = [];
    payload.slots = arr(payload.slots).map(obj).map((m) => {
      const kept = list(m.accepted_answers).filter((x) => !out.has(normalizeAnswer(x)) || normalizeAnswer(x) === normalizeAnswer(en(m.name)));
      gone.push(...list(m.accepted_answers).filter((x) => !kept.includes(x)));
      return { ...m, accepted_answers: kept };
    });
    if (gone.length) { changes.push(`No longer taken as an answer: ${gone.join(', ')}`); settled.add(names); }
  } else if (names >= 0 && checked[names]!.verdict === 'false') {
    const shown = textOf(payload.display_answer);
    const out = new Set(checked[names]!.is.split('|').map(normalizeAnswer).filter(Boolean));
    const accepted = list(payload.accepted_answers);
    if (accepted.some((x) => out.has(normalizeAnswer(x)))) {
      // A surname that is somebody else's is so in every alphabet. Names in other letters come back with the translated name.
      if (out.has(normalizeAnswer(lastWord(shown.en ?? '')))) for (const name of Object.values(shown)) if (name!.includes(' ')) out.add(normalizeAnswer(lastWord(name!)));
      for (const x of accepted) if (!/\p{Script=Latin}/u.test(x)) out.add(normalizeAnswer(x));
    }
    const kept = accepted.filter((x) => !out.has(normalizeAnswer(x)) || normalizeAnswer(x) === normalizeAnswer(shown.en ?? ''));
    if (kept.length < accepted.length) { payload.accepted_answers = kept; changes.push(`No longer taken as an answer: ${accepted.filter((x) => !kept.includes(x)).join(', ')}`); settled.add(names); }
  }
  const wrong = checked.findIndex((c, i) => c.verdict === 'false' && !settled.has(i));
  if (wrong >= 0) return untrue(wrong);
  const open = checked.findIndex((c, i) => c.verdict !== 'true' && !settled.has(i));
  if (open >= 0) return { say: 'again', why: `No page settles it: ${cut(claims[open]!.text, 160)}${checked[open]!.seen === true ? '' : ` (${unseen(checked[open]!)})`}` };
  if (d.kind === 'put_in_order') {
    const values = checked.slice(0, -1).map((c) => c.is);
    const steps = values.slice(1).map((v, i) => compared(values[i]!, v));
    if (steps.some((s) => s === null)) return { say: 'again', why: 'The dates or numbers behind the order were not given' };
    if (steps.some((s) => s === 0)) return { say: 'no', why: `Two of them are level: ${values.join(', ')}` };
    if (!steps.every((s) => s! > 0) && !steps.every((s) => s! < 0)) return { say: 'no', why: `The dates or numbers run another way: ${values.join(', ')}` };
    // Players see the stored number once they answered. A place from 1 on is always right; a year or a count must be the one found.
    const stored = inOrder(payload).map((x) => x.at);
    const off = stored.every((v, i) => v === i + 1) ? -1 : stored.findIndex((v, i) => compared(String(v), values[i]!) !== 0);
    if (off >= 0) return { say: 'no', why: `It shows ${stored[off]} beside ${en(obj(arr(payload.items)[inOrder(payload)[off]!.i]).label)}; right is ${values[off]}` };
  }
  const now = shapeFaults({ ...d, payload });
  if (now.length) return { say: 'no', why: `Put right it does not fit the game: ${now[0]}` };
  return { say: 'go', with: { payload, changes, sources: [...new Set(checked.flatMap((c) => (c.url && c.seen ? [c.url] : [])))].slice(0, 8) } };
}

// ── every language ─────────────────────────────────────────────────────────

const OTHERS: readonly string[] = ROOM_LOCALES.filter((l) => l !== 'en');
/** The languages not written in Latin letters: there a text left in English can be told. */
const OWN_LETTERS: Readonly<Record<string, RegExp>> = { ka: /[\u10a0-\u10ff]/, ru: /[\u0400-\u04ff]/, el: /[\u0370-\u03ff]/, ar: /[\u0600-\u06ff]/ };
const latinWord = (s: string) => /[A-Za-z]{3}/.test(s);
/** "PSG", "FC 24": written so everywhere. */
const SHORT_MARK = /^[A-Z0-9 .&'-]{2,6}$/;
const wordsIn = (s: string) => s.split(/\s+/).filter((w) => /\p{L}{2}/u.test(w)).length;

/** Pure: what is wrong with a question's texts in the languages the game is played in, by text and language. Empty: every one can be shown. */
export function languageFaults(d: TypeDraft): Array<{ key: string; lang: string; why: string }> {
  const slots = ownTexts(d);
  const p = obj(d.payload);
  const faults: Array<{ key: string; lang: string; why: string }> = [];
  const add = (key: string, lang: string, why: string) => { if (!faults.some((f) => f.key === key && f.lang === lang)) faults.push({ key, lang, why }); };
  const names = [...list(p.accepted_answers), ...Object.values(textOf(p.display_answer))].filter((x): x is string => typeof x === 'string');
  for (const lang of OTHERS) for (const s of slots) {
    const [english, here] = [s.text.en ?? '', s.text[lang] ?? ''];
    if (!here) { add(s.key, lang, 'missing'); continue; }
    // "World Cup 2010 Final" is a name with common words in it, so it is written anew like a sentence.
    if (s.role === 'sentence' || s.key === 'match') {
      if (OWN_LETTERS[lang] ? latinWord(english) && !OWN_LETTERS[lang]!.test(here) : wordsIn(english) >= 3 && sameText(here, lang) === sameText(english, lang)) add(s.key, lang, 'left in English');
    }
    const year = s.role === 'sentence' || s.key === 'match' ? yearLost(english, here) : null;
    if (year) add(s.key, lang, `the year ${year} is missing`);
    const broken = brokenWords(here, lang, english);
    if (broken.length > 0) add(s.key, lang, brokenNote(broken));
    if (here.length > roomFor(s.role, s.max)) add(s.key, lang, `too long: ${here.length} characters, at most ${roomFor(s.role, s.max)}`);
    if (d.kind === 'clue_chain' && s.key.startsWith('c')) {
      const told = namedInClue(here, names);
      if (told) add(s.key, lang, `it says the hidden name (${told})`);
    }
  }
  for (const lang of OTHERS) {
    // A name in Latin letters among translated ones reads as a mistake and can give the answer away. Things to choose from may all be brands.
    const named = OWN_LETTERS[lang] ? slots.filter((s) => s.role !== 'sentence' && s.text[lang] && latinWord(s.text.en ?? '') && !SHORT_MARK.test(s.text.en!)) : [];
    const latin = named.filter((s) => !OWN_LETTERS[lang]!.test(s.text[lang]!));
    for (const s of latin) if (s.role === 'name' || latin.length < named.length) add(s.key, lang, 'left in Latin letters');
    for (const group of new Set(slots.map((s) => s.group).filter(Boolean))) {
      const seen = new Map<string, string>();
      for (const s of slots.filter((x) => x.group === group && x.text[lang])) {
        const same = sameText(s.text[lang]!, lang);
        if (seen.has(same)) add(s.key, lang, `the same as ${seen.get(same)}`);
        else seen.set(same, s.key);
      }
    }
  }
  return faults;
}

/** Pure: what the translator is asked for: all that is missing or wrong, with what was wrong. Null: nothing is. */
export function toWrite(d: TypeDraft): J | null {
  const slots = ownTexts(d);
  const wanted = languageFaults(d);
  if (wanted.length === 0) return null;
  const keys = new Set(wanted.map((f) => f.key));
  const mine = slots.filter((s) => keys.has(s.key) || s.key === 'name');
  const faults = wanted.filter((f) => f.why !== 'missing').map((f) => `${f.key} ${f.lang}: ${f.why}`);
  return {
    game: TYPE_KINDS[d.kind].game, languages: OTHERS.filter((l) => wanted.some((f) => f.lang === l)),
    texts: Object.fromEntries(mine.map((s) => [s.key, s.text.en])), max: Object.fromEntries(mine.map((s) => [s.key, roomFor(s.role, s.max)])),
    names: mine.filter((s) => (s.role === 'name' || s.role === 'option') && s.key !== 'match').map((s) => s.key), ...(faults.length ? { faults } : {}),
  };
}

/** Pure: the question with what the translator wrote. English is never touched; a name left out in Latin letters is the English one. */
export function written(d: TypeDraft, asked: J, texts: unknown): TypeDraft {
  const given = obj(texts);
  const languages = list(asked.languages);
  const out: Record<string, Text> = {};
  const wrong: Array<{ lang: string; text: string }> = [];
  for (const s of ownTexts(d)) {
    const here = textOf(given[s.key]);
    const wanted = s.key in obj(asked.texts);
    const latin = wanted && s.role !== 'sentence' && list(asked.names).includes(s.key) ? Object.fromEntries(languages.filter((l) => !OWN_LETTERS[l] && !s.text[l]).map((l) => [l, s.text.en!])) : {};
    out[s.key] = { ...latin, ...Object.fromEntries(languages.flatMap((l) => (here[l] ? [[l, here[l]!]] : []))) };
    for (const [lang, text] of Object.entries(s.text)) if (out[s.key]![lang] && out[s.key]![lang] !== text) wrong.push({ lang, text: text! });
  }
  // The other kinds may have the replaced spelling from whoever wrote the question, as an answer of its own.
  return { ...d, ...withTexts(d.kind === 'missing_xi' ? withoutNames(d, wrong) : d, out) };
}
/** Pure: all texts as the last reader gets them. */
export const allTexts = (d: TypeDraft): Record<string, Text> => Object.fromEntries(ownTexts(d).map((s) => [s.key, Object.fromEntries(ROOM_LOCALES.map((l) => [l, s.text[l] ?? '']))]));

/**
 * Pure: the question with the reader's corrections. `unread`: one names a text or a language the question does not have,
 * or brings no words, so what the reader found is not known. One for what he was not shown is left out; were there only
 * such ones, he read something else than he was asked to.
 */
export function corrected(d: TypeDraft, fixes: unknown, asked?: Fixed['texts'] | null): { draft: TypeDraft; fixed: Fixed['texts']; unread: boolean } {
  const known = new Map(ownTexts(d).map((s) => [s.key, s]));
  const out: Record<string, Text> = {};
  const fixed = new Map<string, [string, string]>();
  const wrong: Array<{ lang: string; text: string }> = [];
  let [unread, beside] = [false, false];
  for (const f of arr(fixes).map(obj)) {
    const s = known.get(String(f.key).trim().toLowerCase());
    const lang = String(f.lang).trim().toLowerCase().split(/[-_]/)[0]!;
    const words = typeof f.text === 'string' ? f.text.replace(/\s+/g, ' ').trim() : '';
    if (!s || !OTHERS.includes(lang) || !words) { unread = true; continue; }
    if (s.text[lang] === words) continue;
    if (asked && !asked.some(([k, l]) => k === s.key && l === lang)) { beside = true; continue; }
    if (s.text[lang]) wrong.push({ lang, text: s.text[lang]! });
    out[s.key] = { ...out[s.key], [lang]: words };
    fixed.set(`${s.key} ${lang}`, [s.key, lang]);
  }
  return { draft: { ...d, ...withTexts(withoutNames(d, wrong), out) }, fixed: [...fixed.values()], unread: unread || (beside && fixed.size === 0) };
}
/** Pure: a name that was put right is no answer any more, unless another language writes it just so. */
function withoutNames(d: TypeDraft, wrong: ReadonlyArray<{ lang: string; text: string }>): TypeDraft {
  if (wrong.length === 0) return d;
  const left = (accepted: unknown, display: unknown): string[] => {
    const shown = Object.entries(textOf(display)).map(([lang, text]) => ({ text: text!, out: wrong.some((w) => w.lang === lang && w.text === text) }));
    const names = (out: boolean) => new Set(shown.filter((x) => x.out === out).flatMap((x) => [x.text, lastWord(x.text)]).map((x) => x.toLowerCase()));
    const [gone, kept] = [names(true), names(false)];
    return list(accepted).filter((a) => !gone.has(a.trim().toLowerCase()) || kept.has(a.trim().toLowerCase()));
  };
  const p = obj(d.payload);
  if (d.kind === 'career_path' || d.kind === 'clue_chain') return { ...d, payload: { ...p, accepted_answers: left(p.accepted_answers, p.display_answer) } };
  if (d.kind === 'countdown_list') return { ...d, payload: { ...p, answer_groups: arr(p.answer_groups).map((g) => ({ ...obj(g), accepted_answers: left(obj(g).accepted_answers, obj(g).display) })) } };
  if (d.kind === 'missing_xi') return { ...d, payload: { ...p, slots: arr(p.slots).map((m) => ({ ...obj(m), accepted_answers: left(obj(m).accepted_answers, obj(m).name) })) } };
  return d;
}

// ── one step to the next ───────────────────────────────────────────────────

/** The steps in their order, each one job of an agent. A question that passes the last one is ready for the game. */
export const STEPS = ['judge', 'answer', 'facts', 'write', 'read'] as const;
export type Step = (typeof STEPS)[number];
/** A question on its way: the draft as it reads now, and what each step said of it. */
export interface OnItsWay { id: string; step: Step; draft: TypeDraft; said: J; /** Answers of this step that settled nothing. */ tries: number; /** Jobs of this step that came to nothing. */ lost: number }
export interface Move extends Omit<OnItsWay, 'id' | 'step'> { state: Step | 'ready' | 'refused' | 'dropped'; reason: string }
/** Asked this often at most: a fact twice, a translation three times, a job that brought no answer three times, readers three times. */
const ASKED = { facts: 2, write: 3, lost: 3, back: 2, read: 3 };
/** What a reader put right, and with which model: another one reads just that before it goes live. */
interface Fixed { by: string; texts: Array<[key: string, lang: string]> }
const fixedOf = (said: J): Fixed | null => { const f = obj(said.fixed); return arr(f.texts).length ? (f as unknown as Fixed) : null; };
/**
 * Pure: the models that wrote what the next reader is given; it must be none of them. Empty: it was all in the draft, or
 * (`anyone`) no other model was free for so long that a new reading by the same one is better than none.
 */
export const writersOf = (said: J): string[] => { const f = fixedOf(said); return said.anyone ? [] : f ? [f.by] : list(said.wrote); };
const plus = (models: unknown, model: unknown) => [...new Set([...list(models), ...list([model])])];

/** Whose step each is. */
export const STEP_AGENT: Readonly<Record<Step, string>> = { judge: 'quality-reader', answer: 'answer-checker-claude', facts: 'fact-checker', write: 'localizer', read: 'locale-checker' };
/** A row of harness.type_drafts as HQ shows it. */
export interface DraftRow { id: string; question_id: string; kind: TypeKind; state: string; before: unknown; after: unknown; said: unknown; reason: string; undone_by: string | null }
const OUT = ['refused', 'dropped', 'undone'];
/** Pure: how far a question came: 0 to 4 for its step, or the one that ended it; 5 when it is through all of them. */
export function placeOf(r: Pick<DraftRow, 'state' | 'said'>): number {
  const at = STEPS.indexOf((OUT.includes(r.state) ? obj(r.said).ended : r.state) as Step);
  return at >= 0 ? at : STEPS.length;
}
/** Pure: it ended at a step whose agent did not end it: a person called it bad there, or no answer ever came. */
export const endedBy = (r: Pick<DraftRow, 'said'>): 'person' | 'nobody' | 'agent' => (obj(r.said).person ? 'person' : obj(r.said).silent ? 'nobody' : 'agent');
/**
 * Pure: what came of one step of a question, from where it stands now. `back`: a later step sent it here again. `soon`:
 * the answer of this very `job` is in, and the server has not read it yet. `none`: nothing came of it there.
 */
export function wordOn(step: Step, r: Pick<DraftRow, 'state' | 'said'> & { job_id?: string | null }, job?: string): 'passed' | 'out' | 'again' | 'back' | 'soon' | 'none' {
  if (job && r.job_id === job) return 'soon';
  const [at, mine] = [placeOf(r), STEPS.indexOf(step)];
  return at > mine ? 'passed' : at < mine ? 'back' : !OUT.includes(r.state) ? 'again' : endedBy(r) === 'agent' ? 'out' : 'none';
}
/** Pure: the question as HQ lists it, as it reads now, and the list where the team can mark it. */
export function draftItem(r: DraftRow): { shelf: 'types' | 'stopped' | null; item: ShelfItem } {
  const text = obj(r.after ?? r.before);
  const live = r.state === 'published';
  return {
    shelf: live ? 'types' : OUT.includes(r.state) ? 'stopped' : null,
    item: { id: r.question_id, ...asItem({ kind: r.kind, difficulty: String(obj(r.before).difficulty ?? ''), prompt: text.prompt, payload: text.payload }), missing: [], madeBy: isImported(r.said) ? IMPORTED_MAKER : DAILY_MAKER, madeAt: null, live, sources: list(obj(r.said).sources), note: '' },
  };
}

/** Pure: the order a blind checker saw a question in, the same when it is asked as when its answer is read. */
export const saltOf = (q: Pick<OnItsWay, 'id' | 'tries'>) => `${q.id}:${q.tries}`;
/** Pure: what this step asks its agent about one question. (The judge is asked about all of them together: judgeInput.) */
export function askFor(q: OnItsWay): J {
  const { draft, said } = q;
  switch (q.step) {
    case 'judge': return {};
    case 'answer': return { ask: blindAsk(draft, saltOf(q), mendedBy(said) !== null) };
    case 'facts': {
      const { question, claims } = factsAsk(draft, differsOf(said), said.facts as FactAnswer | undefined, mendedBy(said) !== null);
      const doubts = [obj(said.judge).doubt, differsOf(said).path].filter((x) => typeof x === 'string' && x);
      return { question, claims, ...(doubts.length ? { asked: doubts.join(' / ') } : {}) };
    }
    case 'write': return toWrite(draft) ?? {};
    case 'read': {
      const texts = allTexts(draft);
      const fixed = fixedOf(said)?.texts;
      const only = (key: string) => Object.fromEntries(['en', ...fixed!.filter(([k]) => k === key).map(([, l]) => l)].map((l) => [l, texts[key]![l]!]));
      return { game: TYPE_KINDS[draft.kind].game, texts: fixed ? Object.fromEntries([...new Set(fixed.map(([k]) => k))].filter((k) => texts[k]).map((k) => [k, only(k)])) : texts };
    }
  }
}
/** The way of a career that was put right, by whom. */
const mendedBy = (said: J): string | null => { const by = obj(said.mended).by; return typeof by === 'string' ? by : null; };
/** Claude or GPT, or nobody we know. */
const makerOf = (model: unknown) => /^(claude|gpt)-/.exec(String(model ?? ''))?.[1] ?? null;
const differsOf = (said: J): Differs => ({ ...NOTHING, ...(obj(said.differs) as Partial<Differs>) });

/** Pure: where a question goes with the answer of its step, or without one. Everything that lets a question on is in here. */
export function moved(q: OnItsWay, answer: J | null, why = 'No answer came'): Move {
  const { draft } = q;
  const mended = mendedBy(q.said);
  const stay = { draft, said: q.said, tries: q.tries, lost: q.lost };
  if (!answer) {
    const lost = q.lost + 1;
    return lost < ASKED.lost ? { ...stay, state: q.step, lost, reason: '' } : { ...stay, state: 'dropped', said: { ...q.said, ended: q.step, silent: true }, lost, reason: `${why} in the step “${q.step}”, ${ASKED.lost} times` };
  }
  const { anyone: _, ...before } = q.said;
  const said: J = { ...before, [q.step]: answer };
  const ended = { ended: q.step };
  const on = (state: Move['state'], more: J = {}, next = draft): Move => ({ state, draft: next, said: { ...said, ...more }, tries: 0, lost: 0, reason: '' });
  const no = (reason: string, more: J = {}): Move => ({ ...stay, state: 'refused', said: { ...said, ...more, ...ended }, reason });
  const again = (reason: string, more: J = {}): Move => (q.tries + 1 < ASKED.facts ? { ...stay, state: q.step, said: { ...said, ...more }, tries: q.tries + 1, reason: '' } : no(reason, more));
  // A question in every language already goes straight to its reader.
  const languages = (next: TypeDraft, more: J = {}) => on(toWrite(next) ? 'write' : 'read', more, next);
  switch (q.step) {
    case 'judge': {
      const v = readJudge(answer);
      return v.say === 'go' ? on('answer') : v.say === 'no' ? no(v.why) : moved(q, null);
    }
    case 'answer': {
      const v = readBlind(draft, saltOf(q), answer, mended !== null);
      // A way one checker wrote has to be looked up by a checker of another maker.
      if (v.say === 'go' && mended !== null && (answer.how !== 'web' || !makerOf(mended) || !makerOf(answer.model) || makerOf(mended) === makerOf(answer.model))) return again('Nobody of another maker looked up the way that was put right');
      if (v.say === 'go') return on('facts', { differs: v.with }, underKnownName(draft, v.with.known));
      return v.say === 'no' ? no(v.why) : again(`Nobody could answer it for sure: ${v.why}`);
    }
    case 'facts': {
      const facts = { ...factsTogether(draft, differsOf(q.said), q.said.facts as FactAnswer | undefined, answer, mended !== null), model: answer.model } as J;
      const v = readFacts(draft, differsOf(q.said), facts, mended !== null);
      // The blind checker looks the new way up next, so it must not come from his own maker. Another week may bring the other one.
      if (v.say === 'go' && v.with.mended && (!makerOf(answer.model) || makerOf(answer.model) === makerOf(obj(q.said.answer).model))) return { ...stay, state: 'dropped', said: { ...said, facts, ...ended }, reason: `Its way is not right, and no other maker was free to look the right one up: ${v.with.changes[0]}`.slice(0, 400) };
      if (v.say === 'go' && v.with.mended) return on('judge', { facts: null, differs: null, mended: { by: answer.model ?? '', was: v.with.changes[0], pages: v.with.sources } }, { ...draft, payload: v.with.payload });
      if (v.say === 'go') return languages({ ...draft, payload: v.with.payload }, { facts, changes: v.with.changes, sources: v.with.sources });
      return v.say === 'no' ? no(v.why, { facts }) : again(v.why, { facts });
    }
    case 'write': {
      const next = written(draft, toWrite(draft) ?? {}, answer.texts);
      const faults = languageFaults(next);
      // What a reader put right before stands among these texts too, so all of them are read once more.
      const wrote = { write: { model: answer.model }, wrote: plus(q.said.wrote, answer.model), fixed: null };
      if (faults.length === 0) return on('read', wrote, next);
      const tries = q.tries + 1;
      const move = { ...stay, draft: next, said: { ...said, ...wrote }, tries };
      return tries < ASKED.write ? { ...move, state: 'write', reason: '' }
        : { ...move, state: 'dropped', said: { ...move.said, ...ended }, reason: `Its translations could not be put right: ${faults.slice(0, 4).map((f) => `${f.lang}: ${f.why}`).join('; ')}`.slice(0, 400) };
    }
    case 'read': {
      const cannot = typeof answer.cannot === 'string' ? answer.cannot.trim() : '';
      if (cannot) return no(`It does not work in every language: ${cannot.slice(0, 300)}`);
      const { draft: next, fixed, unread } = corrected(draft, answer.fixes, fixedOf(q.said)?.texts);
      // A correction nobody can place is no "all is well": it is read again.
      if (unread) return moved(q, null, 'What the reader put right could not be read');
      // The game shows its footballers under its own names, so a name put right here would still be wrong there.
      const named = draft.kind === 'pass_chain' ? fixed.filter(([key]) => !key.startsWith('v')) : [];
      if (named.length) return no(`The game calls a footballer by a wrong name: ${named.map(([key, lang]) => { const of = (d: TypeDraft) => slotsOf(d).find((x) => x.key === key)?.text[lang]; return `${of(draft)} (${lang}), right is ${of(next)}`; }).join('; ')}`.slice(0, 400));
      const wrote = fixed.length ? { wrote: plus(q.said.wrote, answer.model) } : {};
      if (languageFaults(next).length === 0) {
        if (fixed.length === 0) return on('ready', { fixed: null });
        // Its own words went live unread once: one correction turned "won" into "lost".
        const reads = Number(q.said.reads ?? 0) + 1;
        const more = { ...wrote, reads, fixed: { by: String(answer.model ?? ''), texts: fixed } };
        return reads < ASKED.read ? on('read', more, next) : { ...stay, state: 'dropped', said: { ...said, ...more, ...ended }, reason: `The readers do not agree on its words: ${fixed.slice(0, 4).map(([k, l]) => `${k} ${l}`).join(', ')}` };
      }
      const back = Number(q.said.back ?? 0) + 1;
      return back < ASKED.back ? on('write', { ...wrote, back, fixed: null }, next) : { ...stay, state: 'dropped', said: { ...said, back, ...ended }, reason: 'The language check and the translator did not come to an end' };
    }
  }
}

/** So much of a kind fits in one call: questions, and what has to be looked up for them. */
export interface CallSize { size: number; claims?: number }
/** Pure: what waits for a step, cut into calls. Only what the same models wrote is read together, or no model would be left to read it. `full`: nothing more fits in. */
export function calls<T extends OnItsWay>(step: Step, rows: readonly T[], { size, claims = Infinity }: CallSize): Array<{ rows: T[]; full: boolean }> {
  const out: Array<{ rows: T[]; full: boolean; load: number; by: string }> = [];
  for (const q of rows) {
    const load = step === 'facts' ? arr(askFor(q).claims).length : 0;
    const by = step === 'read' ? [...writersOf(q.said)].sort().join() : '';
    let last = out.find((c) => !c.full && c.by === by);
    if (last && last.load + load > claims) { last.full = true; last = undefined; }
    if (last) { last.rows.push(q); last.load += load; } else { last = { rows: [q], full: false, load, by }; out.push(last); }
    if (last.rows.length >= size || last.load >= claims) last.full = true;
  }
  return out.map(({ rows: mine, full }) => ({ rows: mine, full }));
}

// ── how many of each a day ─────────────────────────────────────────────────

export interface Need { kind: TypeKind; /** Plays of its daily in two weeks. */ plays: number; /** Live ones the daily can draw. */ live: number; waiting: number }
/** No kind takes more of a day than this, however short it is: a day has some of everything. */
const MOST_OF_A_DAY = 0.4;
/** Pure: a day's questions by kind: the ones used most for what there is come first, every kind that has any gets at least one. */
export function dayShares(perDay: number, needs: readonly Need[]): Record<TypeKind, number> {
  const out = Object.fromEntries(KINDS.map((k) => [k, 0])) as Record<TypeKind, number>;
  const open = needs.filter((n) => n.waiting > 0);
  const weight = (n: Need) => ((n.plays + 1) * TYPE_KINDS[n.kind].perPlay) / Math.max(1, n.live);
  const byNeed = [...open].sort((a, b) => weight(b) - weight(a));
  const most = Math.max(1, Math.ceil(perDay * MOST_OF_A_DAY));
  let left = Math.max(0, Math.floor(perDay));
  for (const n of byNeed) if (left > 0) { out[n.kind] = 1; left -= 1; }
  for (let round = 0; left > 0 && round < 2; round += 1) {
    // The second time round nobody is held back: better more of one kind than fewer questions.
    while (left > 0) {
      const next = byNeed.filter((n) => out[n.kind] < Math.min(n.waiting, round === 0 ? most : Infinity)).sort((a, b) => weight(b) / (out[b.kind] + 1) - weight(a) / (out[a.kind] + 1))[0];
      if (!next) break;
      out[next.kind] += 1;
      left -= 1;
    }
  }
  return out;
}
