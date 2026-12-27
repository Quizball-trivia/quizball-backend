import { sql } from '../../db/index.js';
import { releaseDay } from '../buscaminas/buscaminas.days.js';
import { DAILY_GAMES } from './harness.runway.js';
import { DAY_READERS, directoryOf, entityNames } from './harness.content-map.js';
import { questionLines, questionTitle, readingOf, SHELVES, sourceLinks, type ShelfItem, type ShelfKey } from './harness.game-shelves.js';
import { asOne } from './harness.quality.js';
import { READ_PLACES } from './harness.quality-rules.js';

// What the Doubt Checker's readers get: the whole item as the game has it now, nothing cut, with all that the player sees
// beside it and how the game decides whether an answer is right. Most doubts were about something the Quality Reader
// was not shown.

type J = Record<string, unknown>;
const obj = (v: unknown): J => (v && typeof v === 'object' && !Array.isArray(v) ? (v as J) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '');
const en = (v: unknown): string => (typeof v === 'string' ? v : str(obj(v).en) || str(Object.values(obj(v))[0]));

export interface Whole {
  title: string;
  lines: string[];
  /** How the game decides, and what the player is told beside the question. */
  rules: string[];
  sources: string[];
}
/** The longest list of answers has some three thousand names. */
const MOST = 120_000;

/** Pure: the item as one text. */
export function wholeText({ title, lines, rules, sources }: Whole): string {
  const text = [title, ...lines.map((l) => `   ${l}`), ...(rules.length ? ['How the game takes it:', ...rules.map((r) => `   ${r}`)] : []), ...(sources.length ? ['Where it was taken from:', ...sources.map((s) => `   ${s}`)] : [])].join('\n');
  return text.length > MOST ? `${text.slice(0, MOST)}\n(cut here: it goes on)` : text;
}

const CLOSED = 'The list is closed: a right answer that is not on it is refused.';
/** What a kind of question does with an answer, where its text does not say so. */
const KIND_RULES: Readonly<Record<string, string>> = {
  countdown_list: CLOSED,
  missing_xi: 'The player names the man in each place. A position is only where he stands on the picture.',
  pass_chain: 'Two footballers are linked when both played for the same club, or under the same coach, at any time of their careers. They need not have been there together. The way shown is one of several.',
  career_path: 'The clubs of his senior career in order, for the player to recognise him. The answer is his name.',
  stat_sniper: 'The player gives a number, and close is worth points.',
  football_logic: 'Two pictures stand for the country and the club in the question.',
  high_low: 'Of each two, the player says who has more.',
  put_in_order: 'The player puts them in this order.',
  clue_chain: 'The clues are opened one by one. The answer is the name.',
  imposter_multi_select: 'The player picks those that fit and leaves the others.',
};
const marked = (lines: ShelfItem['lines']): string[] => lines.map((l) => `${l.mark === 'right' ? '[right] ' : l.mark === 'wrong' ? '[not right] ' : ''}${l.text}`);

export interface BankRow { type: string; prompt: unknown; payload: unknown; explanation?: unknown; category?: string | null; sources?: unknown }
/** Pure: a question of the bank, of a daily or of the partner games. */
export function bankWhole(r: BankRow): Whole {
  const p = obj(r.payload);
  const lines = marked(questionLines(r.type, r.payload, Infinity));
  if (r.type === 'missing_xi') lines.unshift(`The player also sees: ${[en(p.team), en(p.opponent) && `against ${en(p.opponent)}`, en(p.formation)].filter(Boolean).join(', ')}${str(p.score) ? `. The match ended ${str(p.score)}` : ''}`);
  const from = obj(p.source);
  return {
    title: questionTitle(r.type, r.prompt, r.payload), lines: [...lines, ...(en(r.explanation) ? [`Said after the answer: ${en(r.explanation)}`] : [])],
    rules: [KIND_RULES[r.type] ?? ''].filter(Boolean),
    sources: [...sourceLinks(r.sources), ...(str(from.dataset) ? [`${str(from.dataset)}${str(from.season) ? `, ${str(from.season)}` : ''}`] : [])],
  };
}

const answersOf = (list: unknown): string[] => arr(list).map(obj).map((a) => en(a.name ?? a.n ?? a.display)).filter(Boolean);
/** Pure: a question of the Sky Shot library. */
export function skyWhole(content: unknown): Whole {
  const c = obj(content);
  const answers = answersOf(c.answers);
  return {
    title: en(c.question), lines: [...(str(c.rule) ? [`What counts: ${str(c.rule)}`] : []), `${answers.length} right answers: ${answers.join(', ')}`],
    rules: [c.open === true ? 'The list is not complete. A right answer that is not on it is refused unless somebody has added it.' : CLOSED], sources: [],
  };
}

/** How the lists of Squad Spin are made (squad-spin.constants.ts). */
const SPIN_RULES = [
  'A footballer is right when he fits every reel at some time of his career; the times need not overlap.',
  'Club: a league match for its first team. Country: senior caps for it, or his main nationality, or a second nationality when he was born there or played for its youth teams.',
  'Position: his main one, or one he started in at least half of his known matches. League, coach and trophy may each come from another club of his.',
  CLOSED,
];
const POSITION: Readonly<Record<string, string>> = { GK: 'goalkeeper', DEF: 'defender', MID: 'midfielder', FWD: 'forward' };
/** Pure: a spin with all its answers. */
export const spinWhole = (r: { criteria: string[]; position: string; answers: string[] }): Whole =>
  ({ title: [...r.criteria, POSITION[r.position] ?? r.position].join(' + '), lines: [`${r.answers.length} right answers: ${r.answers.join(', ')}`], rules: SPIN_RULES, sources: [] });

/** Pure: one question of a show. */
export function showWhole(pack: unknown, round: number, index: number): Whole | null {
  const r = obj(arr(obj(pack).rounds)[round]);
  const q = obj(arr(r.questions)[index]);
  if (Object.keys(q).length === 0) return null;
  const answers = answersOf(obj(q.sky).answers);
  const rule = str(obj(q.sky).rule) || en(obj(q.sky).rule);
  const options = arr(q.options).map((o, n) => `${obj(o).is_correct === true || obj(o).isCorrect === true || n === Number(q.correctIndex ?? q.correct_index ?? NaN) ? '[right] ' : '[not right] '}${en(obj(o).text ?? o)}`);
  return {
    title: en(q.prompt) || en(r.title), sources: [], rules: answers.length ? [CLOSED] : [],
    lines: [...(rule ? [`What counts: ${rule}`] : []), ...(answers.length ? [`${answers.length} right answers: ${answers.join(', ')}`] : options.length ? options : [`[right] ${en(q.answer ?? q.display_answer)}`])],
  };
}

const DAY_RULES: Readonly<Record<string, string[]>> = {
  buscaminas: ['The player opens the footballers who fit. Opening a mine, one who does not fit, ends the round.'],
  'shared-player': ['The player names one footballer who played for both clubs, at any time (first team, official matches).', CLOSED],
  'dato-falso': ['The player taps the one claim that is false. Clubs, leagues and countries are where he played league football.'],
  conexiones: ['The player finds the four groups of four. A footballer who fits two groups is wanted, as long as only one way fills all four groups.'],
  tenable: ['The player names the ten.', CLOSED],
  darts501: ['The player names footballers, and the number of each comes off 501. More than 180 scores nothing, so it does no harm.', 'A footballer without a number here: when the game holds his numbers, naming him wastes a dart. When it does not, he is told so and the dart is free.'],
  minuto: ['The player says in which minute the goal was scored. Close is worth points.'],
  pistas: ['The clues are opened one by one. The answer is the name.'],
};

/** Pure: a day, or one part of it, with the lists a page only counts. `names`: by id. */
export function dayWhole(game: string, payload: unknown, extra: unknown, index: number, names: ReadonlyMap<string, string>): Whole | null {
  const p = Array.isArray(payload) ? { value: payload } : obj(payload);
  const name = (id: string) => names.get(id) ?? id;
  const reader = DAY_READERS[game];
  if (!reader) return null;
  const { sections } = reader.read(p, name, obj(extra));
  const whole = READ_PLACES.some((r) => r.whole && r.game === game);
  const [only] = whole ? asOne(sections.map((s, i): ShelfItem => ({ id: String(i), title: s.title, lines: s.lines.map((text) => ({ text, mark: null })), tags: [], missing: [], madeBy: '', madeAt: null, live: true, sources: [], note: '' }))) : [];
  const section = whole ? only && { title: only.title, lines: only.lines.map((l) => l.text) } : sections[index];
  if (!section) return null;
  const rules = DAY_RULES[game] ?? [];
  if (game === 'darts501') {
    const all = arr(p.entries).map(obj).sort((a, b) => Number(b.value) - Number(a.value)).map((e) => `${name(str(e.eid))} ${str(e.value)}`);
    return { title: section.title, lines: [en(p.note), `All ${all.length} footballers with their numbers${p.unit ? ` (${str(p.unit)})` : ''}: ${all.join(', ')}`].filter(Boolean), rules, sources: [] };
  }
  if (game === 'shared-player') {
    const men = arr(obj(arr(p.pairs)[index]).accepted).map((id) => name(str(id)));
    return { title: section.title, lines: [`${men.length} right answers: ${men.join(', ')}`], rules, sources: [] };
  }
  return { ...section, rules, sources: [] };
}
/** Pure: the ids whose names a day's whole text needs. */
export function idsIn(game: string, payload: unknown, index: number): string[] {
  const p = Array.isArray(payload) ? { value: payload } : obj(payload);
  if (game === 'darts501') return arr(p.entries).map((e) => str(obj(e).eid));
  if (game === 'shared-player') return arr(obj(arr(p.pairs)[index]).accepted).map(str);
  return DAY_READERS[game]?.entities?.(p) ?? [];
}

/** Pure: which day an item belongs to, by its id; empty for one of a pool. */
export const dayOfItem = (shelf: string, itemId: string): string => (shelf === 'days' || shelf === 'show' ? itemId.slice(0, 10) : '');
/** Pure: whether a day has begun or is over, by Georgia's clock and by the clock furthest ahead. */
export const hasBegun = (day: string, now: Date): boolean => day <= [releaseDay(now), new Date(now.getTime() + 4 * 3_600_000).toISOString().slice(0, 10)].sort()[1]!;

type Db = typeof sql;
/** The names of ids in the directory of an item, however many. */
export async function namesOf(payload: unknown, ids: readonly string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (let i = 0; i < ids.length; i += 1000) for (const [id, name] of await entityNames(directoryOf(obj(payload)), ids.slice(i, i + 1000))) out.set(id, name);
  return out;
}

const FROM_BANK: readonly string[] = ['bank', 'types', 'partner'];
const [ID, DAY] = [/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/, /^\d{4}-\d\d-\d\d/];
/** The item as the game has it now; null when it is not there any more or cannot be read whole. */
export async function readWhole(db: Db, game: string, shelf: string, itemId: string): Promise<Whole | null> {
  // An id of another kind is of nothing that is stored here.
  if (shelf === 'days' || shelf === 'show' ? !DAY.test(itemId) : (FROM_BANK.includes(shelf) || shelf === 'spins') && !ID.test(itemId)) return null;
  if (FROM_BANK.includes(shelf)) {
    const [r] = await db<BankRow[]>`
      SELECT q.type, q.prompt, q.explanation, p.payload, c.name ->> 'en' AS category,
             coalesce((SELECT d.said -> 'sources' FROM harness.type_drafts d WHERE d.question_id = q.id AND d.state = 'published' LIMIT 1), (SELECT i.sources FROM harness.items i WHERE i.question_id = q.id LIMIT 1)) AS sources
        FROM questions q JOIN question_payloads p ON p.question_id = q.id LEFT JOIN categories c ON c.id = q.category_id WHERE q.id = ${itemId}::uuid`;
    return r ? bankWhole(r) : null;
  }
  if (shelf === 'sky') {
    const [r] = await db<Array<{ content: unknown }>>`SELECT content FROM sky_shot_questions WHERE id = ${itemId}`;
    return r ? skyWhole(r.content) : null;
  }
  if (shelf === 'spins') {
    const [r] = await db<Array<{ position: string; criteria: string[]; answers: string[] }>>`
      SELECT c.position_group AS position, ARRAY(SELECT k.label_en FROM unnest(ARRAY[c.club_id, c.nation_id] || c.extra_ids) WITH ORDINALITY u(id, o) JOIN squad_spin_criteria k ON k.id = u.id ORDER BY u.o) AS criteria,
             ARRAY(SELECT p.name_en FROM squad_spin_players p WHERE p.id = ANY(c.answer_ids) ORDER BY p.peak_value_eur DESC NULLS LAST, p.id) AS answers
        FROM squad_spin_combos c WHERE c.id = ${itemId}::uuid`;
    return r ? spinWhole(r) : null;
  }
  if (shelf === 'show') {
    const [day, round, index] = itemId.split(':');
    const [r] = await db<Array<{ pack: unknown }>>`SELECT pack FROM wl_show_packs WHERE slug = 'orshabatoba' AND event_date = ${day!}::date`;
    return r ? showWhole(r.pack, Number(round), Number(index)) : null;
  }
  if (shelf === 'days') {
    const daily = DAILY_GAMES.find((d) => d.key === game);
    const reader = DAY_READERS[game];
    if (!daily || !reader) return null;
    const [r] = await db.unsafe<Array<{ payload: unknown; extra: unknown }>>(
      `SELECT ${reader.column} AS payload, ${game === 'buscaminas' ? `jsonb_build_object('answers', answers)` : 'NULL::jsonb'} AS extra FROM public.${daily.table} WHERE day = $1::date`, [itemId.slice(0, 10)]);
    const index = Number(itemId.slice(11)) || 0;
    return r ? dayWhole(game, r.payload, r.extra, index, await namesOf(r.payload, idsIn(game, r.payload, index))) : null;
  }
  if (shelf === 'room' || shelf === 'duel') {
    const at = itemId.indexOf(':');
    const [pool, id] = [itemId.slice(0, at), itemId.slice(at + 1)];
    const [r] = shelf === 'room' ? await db<Array<{ payload: unknown }>>`SELECT payload FROM room_pool WHERE game = ${pool} AND item_id = ${id}` : await db<Array<{ payload: unknown }>>`SELECT payload FROM duel_pool WHERE game = ${pool} AND item_id = ${id}`;
    if (!r) return null;
    if (pool === 'ultimo') { const p = obj(r.payload); const all = answersOf(p.answers); return { title: en(p.title), lines: [en(p.hint), `${all.length} right answers: ${all.join(', ')}`].filter(Boolean), rules: [CLOSED], sources: [] }; }
    const reading = readingOf({ game: pool, payload: r.payload });
    const key = pool.replaceAll('_', '-');
    if (reading) return dayWhole(key, reading.payload, reading.extra, 0, await namesOf(reading.payload, idsIn(key, reading.payload, 0)));
  }
  // Nothing of it is ever cut on a page.
  const [item] = shelf in SHELVES ? (await SHELVES[shelf as ShelfKey].items(game, { page: 0, ids: [itemId] })).items.filter((i) => i.id === itemId) : [];
  return item ? { title: item.title, lines: marked(item.lines), rules: [], sources: item.sources } : null;
}
