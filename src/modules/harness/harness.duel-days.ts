import { logger } from '../../core/logger.js';
import { sql } from '../../db/index.js';
import { parsePoolFile, type PoolRow } from '../duel/duel.seed.js';
import { DUEL_GAMES, type DuelGameId } from '../duel/duel.types.js';
import { normalizeAnswer } from '../pistas/pistas.normalize.js';
import { releaseDay } from '../daily/daily.calendar.js';
import { scorerInLatin } from '../minuto/minuto.goal.js';
import type { UltimoCategory } from '../ultimo/ultimo.match.js';
import { keysOf, sameKeys, type CategoryKeys } from '../ultimo/ultimo.seed.js';
import { LANGS, pacer } from './harness.days.facts.js';
import { SHELF_PAGE, SHELVES, type PoolRow as StoredRow } from './harness.game-shelves.js';
import { alone, DAYS_AGO, daysToLookAt, forget, letIn, lookedAt, readOtherwise, withoutBad, wordsOf, type Came, type Db, type Moved, type Spellings } from './harness.past-days.js';
import { readWords } from './harness.quality.js';

// Friend duels play the rounds of the daily games. A person loaded a small set of their own, so people who play often
// met the same rounds again, while a new daily round was made every day and asked once. Here the rounds of days played
// more than a month ago come in too: they were checked before their day, and only those the Quality Reader calls good
// are asked. What was said of a day's round stands for its copy; the others are read first (harness.quality.ts).

/** Days looked at per game and round of the loop. */
const AT_ONCE = 30;
const PLACE = { game: 'duels', shelf: 'duel' } as const;

const DAYS: Readonly<Record<DuelGameId, { table: string; column: string; answers: boolean }>> = {
  pistas: { table: 'pistas_days', column: 'rounds', answers: false },
  buscaminas: { table: 'buscaminas_days', column: 'board', answers: true },
  minuto: { table: 'minuto_days', column: 'goals', answers: false },
  ultimo: { table: 'ultimo_days', column: 'categories', answers: false },
};

/** `lacks`: a language is missing, or a scorer stands in the wrong letters. `twins`: the rounds that ask the same, by their ids. */
export interface PastRound extends PoolRow { dayPart: string; /** The accepted spellings of the day itself. */ own: Record<string, string[]>; lacks: boolean; twins: string[] }

/** Pure: a day's rounds as duels keep them, in the day's order. Rounds a day only numbers get a name of their own. */
export function roundsOfDay(game: DuelGameId, day: string, content: unknown, answers: unknown): unknown[] {
  const list = (game === 'buscaminas' ? (content as { rounds?: unknown })?.rounds : content) as unknown;
  if (!Array.isArray(list)) return [];
  if (game === 'minuto' || game === 'ultimo') return list;
  const right = (answers ?? {}) as Record<string, unknown>;
  return list.map((raw, i) => {
    const round = raw as { id?: string } | null;
    return { ...round, id: `d${day.replaceAll('-', '')}-${i + 1}`, ...(game === 'buscaminas' ? { ok: right[round?.id ?? ''] ?? [] } : {}) };
  });
}

/** Pure: whether every text of a round is there in all languages. A text is whatever has an English and a Spanish side. */
export function inEveryLanguage(value: unknown): boolean {
  if (Array.isArray(value)) return value.every(inEveryLanguage);
  if (!value || typeof value !== 'object') return true;
  const o = value as Record<string, unknown>;
  if (typeof o.en === 'string' && typeof o.es === 'string') return LANGS.every((lang) => typeof o[lang] === 'string' && (o[lang] as string).trim() !== '');
  return Object.values(o).every(inEveryLanguage);
}

type Names = Record<string, string>;
const inLatin = (text: string | undefined) => text !== undefined && /\p{Script=Latin}/u.test(text);
const idIn = (photo: string | null | undefined) => /players\/([0-9a-f-]{36})\./.exec(photo ?? '')?.[1];
interface Goal { scorer: { name: Names; photo: string | null } }
interface List { answers: Array<{ id: string; display: Names; aliases: string[] }> }
/** A list is one of footballers or coaches when this share of its answers are names of footballers. Of clubs at most one in six is. */
const PEOPLE = 0.3;

/** What is known of names, by the English one or by the footballer's id. `ka`: the Georgian name. `people`: names of footballers. */
export interface KnownNames { ka: ReadonlyMap<string, string>; people: ReadonlySet<string> }
const NOBODY: KnownNames = { ka: new Map(), people: new Set() };

/**
 * Pure: a round with the footballers' Georgian names in Georgian letters, where they are known. What Minute had them in
 * Latin ones until January 2027, Last Answer Standing until December 2026, and a day that was played is not changed.
 * `here`: the copy there is already; a name mended there stays. Clubs keep their Latin names. Only what is shown changes:
 * whatever a list accepted it still accepts.
 */
export function inGeorgian(game: DuelGameId, round: unknown, known: KnownNames, here?: unknown): unknown {
  if (game === 'minuto') {
    const { scorer } = round as Goal;
    const there = (here as Goal | undefined)?.scorer.name;
    const ka = (there?.en === scorer.name.en && !inLatin(there?.ka) ? there?.ka : undefined) ?? known.ka.get(idIn(scorer.photo) ?? '') ?? known.ka.get(scorer.name.en!);
    return inLatin(scorer.name.ka) && ka ? { ...(round as Goal), scorer: { ...scorer, name: { ...scorer.name, ka } } } : round;
  }
  if (game !== 'ultimo') return round;
  const { answers } = round as List;
  const people = answers.filter((a) => known.people.has(a.display.en!)).length >= answers.length * PEOPLE;
  const mended = new Map(((here as List | undefined)?.answers ?? []).filter((a) => !inLatin(a.display.ka)).map((a) => [`${a.id}:${a.display.en}`, a.display.ka!]));
  const next = new Map<number, List['answers'][number]>();
  for (const [i, { id: answer, display, aliases }] of answers.entries()) {
    const ka = mended.get(`${answer}:${display.en}`) ?? (people ? known.ka.get(display.en!) : undefined);
    if (!inLatin(display.ka) || !ka) continue;
    const { ka: was, ...others } = display;
    next.set(i, { id: answer, display: { ...display, ka }, aliases: [...Object.values(others), ...aliases].includes(was!) ? aliases : [...aliases, was!] });
  }
  if (next.size === 0) return round;
  const withThese = (of: List, those: ReadonlyMap<number, List['answers'][number]>): List => ({ ...of, answers: of.answers.map((a, i) => those.get(i) ?? a) });
  const all = withThese(round as List, next);
  if (valid(game, all)) return all;
  // Two footballers may have one name in Georgian: the second of them stays as he is there.
  let out = round as List;
  for (const one of next) {
    const list = withThese(out, new Map([one]));
    if (valid(game, list)) out = list;
  }
  return out;
}

/**
 * Pure: the Georgian name per footballer's id, and per English name where there is no doubt whose it is: rounds elsewhere
 * all show one, or (`byName`) the footballers of that name all have the same one. Two men of one English name often are
 * written apart in Georgian, and nothing in a list says which of them it means: such a name is left for a person.
 */
export function georgianNames(ours: ReadonlyArray<{ id: string; en: string; ka: string | null }>, elsewhere: ReadonlyArray<{ en: string; ka: string }>, byName: boolean): Map<string, string> {
  const words = (name: string) => name.trim().split(/[\s-]+/).length;
  // The list has the full name of some men, and of others the surname alone: neither is the name the round shows.
  const fit = ours.filter((r): r is { id: string; en: string; ka: string } => r.ka !== null && !inLatin(r.ka) && words(r.ka) === words(r.en));
  const only = (rows: ReadonlyArray<{ en: string; ka: string }>) => {
    const all = new Map<string, Set<string>>();
    for (const r of rows) all.set(r.en, (all.get(r.en) ?? new Set()).add(r.ka));
    return [...all].flatMap(([en, kas]): Array<[string, string]> => (kas.size === 1 ? [[en, [...kas][0]!]] : []));
  };
  const same = byName ? only(ours.flatMap((r) => (r.ka ? [{ en: r.en, ka: r.ka }] : []))).filter(([en, ka]) => fit.some((r) => r.en === en && r.ka === ka)) : [];
  return new Map([...fit.map((r): [string, string] => [r.id, r.ka]), ...same, ...only(elsewhere.filter((r) => !inLatin(r.ka)))]);
}

/** What is known of the names these days still show in Latin letters: from other rounds, and from the names of Tic Tac Toe. */
async function knownNames(tx: Db, game: DuelGameId, days: readonly Day[]): Promise<KnownNames> {
  if (game !== 'minuto' && game !== 'ultimo') return NOBODY;
  const pace = pacer();
  const rounds: unknown[] = [];
  for (const round of days.flatMap(({ day, content, answers }) => roundsOfDay(game, day, content, answers))) {
    await pace();
    if (valid(game, round)) rounds.push(round);
  }
  const goals = game === 'minuto' ? (rounds as Goal[]).filter((g) => inLatin(g.scorer.name.ka)) : [];
  const lists = game === 'ultimo' ? (rounds as List[]).filter((l) => l.answers.some((a) => inLatin(a.display.ka))) : [];
  const names = [...new Set([...goals.map((g) => g.scorer.name.en!), ...lists.flatMap((l) => l.answers.map((a) => a.display.en!))])];
  if (names.length === 0) return NOBODY;
  const ids = [...new Set(goals.flatMap((g) => idIn(g.scorer.photo) ?? []))];
  const ours = await tx<Array<{ id: string; en: string; ka: string | null }>>`
    SELECT football_player_id::text AS id, name_en AS en, name_ka AS ka FROM football_grid_judge_players
     WHERE judge_version_id = (SELECT id FROM football_grid_judge_versions WHERE status = 'active') AND (name_en = ANY(${names}::text[]) OR football_player_id = ANY(${ids}::uuid[]))
`;
  const shown = game === 'minuto'
    ? tx`SELECT goal -> 'scorer' -> 'name' AS name FROM harness.minuto_candidates UNION ALL SELECT payload -> 'scorer' -> 'name' FROM duel_pool WHERE game = 'minuto'`
    : tx`SELECT a -> 'display' AS name FROM (SELECT payload AS list FROM duel_pool WHERE game = 'ultimo' UNION ALL SELECT c FROM ultimo_days, jsonb_array_elements(categories) c) l, jsonb_array_elements(l.list -> 'answers') a`;
  const elsewhere = await tx<Array<{ en: string; ka: string }>>`
    SELECT DISTINCT name ->> 'en' AS en, name ->> 'ka' AS ka FROM (${shown}) s WHERE name ->> 'en' = ANY(${names}::text[]) AND name ->> 'ka' ~ '[ა-ჰ]'`;
  return { ka: georgianNames(ours, elsewhere, game === 'ultimo'), people: new Set(ours.map((r) => r.en)) };
}

/** What tells one round from another; a whole round has it, and so has the light part of one the pool is asked for. */
export interface Asked { fingerprint: string; payload: unknown }
/** That light part, per game (SQL on duel_pool p). */
const LIGHT: Readonly<Record<DuelGameId, string>> = {
  pistas: `jsonb_build_object('answer', p.payload -> 'answer')`,
  buscaminas: `jsonb_build_object('prompt', jsonb_build_object('es', p.payload -> 'prompt' -> 'es'))`,
  minuto: `'{}'::jsonb`,
  ultimo: 'p.payload',
};

/** The rounds there are already. Two ask the same: the footballer (as samePlayer tells), the claim, the goal, or a list much like it. */
export class KnownRounds {
  /** Who goes by this name; for a footballer also under which spellings he is accepted. */
  private readonly names = new Map<string, string[]>();
  private readonly spellings = new Map<string, string[]>();
  private readonly lists: Array<{ id: string; keys: CategoryKeys }> = [];

  constructor(private readonly game: DuelGameId) {}

  private namesOf({ payload }: Asked): [string[], string[]] {
    const { answer } = payload as { answer: { display: Record<string, string>; accepted: string[] } };
    const norm = (values: readonly string[]) => values.map(normalizeAnswer).filter((v) => v.length > 2);
    const names = norm(Object.values(answer.display));
    return [names, [...names, ...norm(answer.accepted)]];
  }

  private keyOf({ payload, fingerprint }: Asked): string {
    return this.game === 'buscaminas' ? normalizeAnswer((payload as { prompt: { es: string } }).prompt.es) : fingerprint;
  }

  /** The rounds that ask the same as this one. */
  like(round: Asked): string[] {
    if (this.game === 'ultimo') {
      const keys = keysOf(round.payload as UltimoCategory);
      return this.lists.filter((l) => sameKeys(keys, l.keys)).map((l) => l.id);
    }
    if (this.game !== 'pistas') return [...(this.names.get(this.keyOf(round)) ?? [])];
    const [names, spellings] = this.namesOf(round);
    return [...new Set([...names.flatMap((n) => this.spellings.get(n) ?? []), ...spellings.flatMap((n) => this.names.get(n) ?? [])])];
  }

  add(id: string, round: Asked): void {
    const put = (to: Map<string, string[]>, key: string) => void (to.get(key) ?? to.set(key, []).get(key)!).push(id);
    if (this.game === 'ultimo') this.lists.push({ id, keys: keysOf(round.payload as UltimoCategory) });
    else if (this.game !== 'pistas') put(this.names, this.keyOf(round));
    else {
      const [names, spellings] = this.namesOf(round);
      for (const n of new Set(names)) put(this.names, n);
      for (const n of new Set(spellings)) put(this.spellings, n);
    }
  }
}

const valid = (game: DuelGameId, item: unknown): PoolRow | null => {
  try {
    return parsePoolFile(game, { game, items: [item] })[0] ?? null;
  } catch {
    return null;
  }
};

interface Day { day: string; content: unknown; answers: unknown; same?: boolean; spellings?: Spellings | null }

/** An answer keeps its id when another footballer takes its place, and the spellings that were added were the first one's. */
const nameById = (game: DuelGameId, payload: unknown) =>
  new Map(game === 'ultimo' ? ((payload as { answers?: Array<{ id: string; display?: { en?: string } }> }).answers ?? []).map((a) => [a.id, a.display?.en]) : []);
/** The lists of accepted spellings of a round, each by whose it is: another answer in its place takes nothing over. */
const spellings = (game: DuelGameId, payload: unknown): Array<[string, string[]]> => {
  const p = payload as { answers?: Array<{ id: string; aliases: string[] }>; answer?: { display?: { en?: string }; accepted: string[] } };
  if (game === 'ultimo') return (p.answers ?? []).map((a) => [a.id, a.aliases]);
  return game === 'pistas' && p.answer ? [[p.answer.display?.en ?? '', p.answer.accepted]] : [];
};
/**
 * The round with the spellings that were added to it here (harness.answer-adds.ts): no day knows them. `before`: what the
 * day had when it was copied last, so that a spelling somebody took out of the day since is not taken for an added one.
 * Not known (null), nothing is added: a wrong spelling that comes back is worse than a good one that has to be added again.
 * One that does not fit the round any more is left out.
 */
function withAdded(game: DuelGameId, fresh: PoolRow, here: unknown, before: Record<string, string[]> | null): PoolRow {
  if (!before) return fresh;
  const had = new Map(spellings(game, here));
  const [was, is] = [nameById(game, here), nameById(game, fresh.payload)];
  let row = fresh;
  for (const [whose] of spellings(game, fresh.payload)) {
    if (was.get(whose) !== is.get(whose)) continue;
    for (const text of (had.get(whose) ?? []).filter((t) => !(before[whose] ?? []).includes(t))) {
      const payload = structuredClone(row.payload);
      const list = new Map(spellings(game, payload)).get(whose)!;
      if (list.includes(text)) continue;
      list.push(text);
      row = valid(game, payload) ?? row;
    }
  }
  return row;
}
/** A round duels have. */
export interface There extends Asked { itemId: string }

/** The rounds of these days, each with those that ask the same: of them, and of the ones that are there already. */
export async function pastRounds(game: DuelGameId, days: readonly Day[], there: readonly There[], here: ReadonlyMap<string, unknown> = new Map(), names: KnownNames = NOBODY): Promise<PastRound[]> {
  const pace = pacer();
  const known = new KnownRounds(game);
  for (const row of there) {
    await pace();
    known.add(row.itemId, row);
  }
  const ids = new Set(there.map((r) => r.itemId));
  const out: PastRound[] = [];
  for (const { day, content, answers, same, spellings: before } of days) {
    for (const [i, raw] of roundsOfDay(game, day, content, answers).entries()) {
      await pace();
      const fresh = valid(game, raw);
      if (!fresh || ids.has(fresh.itemId)) continue;
      const dayPart = `${day}:${i}`;
      const was = here.get(fresh.itemId);
      const own = Object.fromEntries(spellings(game, fresh.payload));
      const mended = valid(game, inGeorgian(game, fresh.payload, names, was)) ?? fresh;
      const row = was ? withAdded(game, mended, was, before?.[fresh.itemId] ?? (same ? own : null)) : mended;
      out.push({ ...row, own, dayPart, lacks: !inEveryLanguage(row.payload) || (game === 'minuto' && scorerInLatin((row.payload as Goal).scorer.name).length > 0), twins: known.like(row) });
      ids.add(row.itemId);
      known.add(row.itemId, row);
    }
  }
  return out;
}

const id = (r: { game: string; item_id: string }) => `${r.game}:${r.item_id}`;
const asStored = (game: string, r: { itemId: string; difficulty: string; payload: unknown }): StoredRow => ({ game, item_id: r.itemId, difficulty: r.difficulty, enabled: false, payload: r.payload, tags: [], created_at: new Date(), total: 1 });

/** What the days themselves accept, to be written down beside them. */
function ownSpellings(rounds: readonly PastRound[]): Record<string, Spellings> {
  const out: Record<string, Spellings> = {};
  for (const { dayPart, itemId, own } of rounds) (out[dayPart.split(':')[0]!] ??= {})[itemId] = own;
  return out;
}

/** One game's rounds of days that became old enough, and again those of days changed since. */
async function bringInGame(tx: Db, game: DuelGameId, today: string): Promise<number> {
  const { table, column, answers } = DAYS[game];
  const days = await daysToLookAt<Day>(tx, {
    game, table, columns: `d.${column} AS content, ${answers ? 'd.answers' : 'NULL::jsonb'} AS answers`,
    loaded: { table: 'duel_pool', where: 'day_part IS NULL' },
  }, today, AT_ONCE);
  if (days.length === 0) return 0;
  const taken = days.map((d) => d.day);
  const there = await tx.unsafe<There[]>(`
    SELECT p.item_id AS "itemId", p.fingerprint, ${LIGHT[game]} AS payload FROM duel_pool p
     WHERE p.game = '${game}' AND (p.day_part IS NULL OR NOT (split_part(p.day_part, ':', 1) = ANY($1::text[])))`, [taken]);
  const had = await tx<StoredRow[]>`
    SELECT game, item_id, difficulty, enabled, payload, '{}'::text[] AS tags, created_at, 1 AS total FROM duel_pool WHERE game = ${game} AND split_part(day_part, ':', 1) = ANY(${taken}::text[])`;
  const stored = (lock: boolean) => tx<Array<{ at: string; payload: unknown }>>`
    SELECT item_id AS at, payload FROM duel_pool WHERE game = ${game} AND split_part(day_part, ':', 1) = ANY(${taken}::text[]) ORDER BY item_id ${lock ? tx`FOR UPDATE` : tx``}`;
  const added = (rows: Array<{ at: string; payload: unknown }>) => JSON.stringify(rows.map((r) => [r.at, spellings(game, r.payload)]));
  const here = await stored(false);
  const rounds = await pastRounds(game, days, there, new Map(here.map((r) => [r.at, r.payload])), await knownNames(tx, game, days));
  const [before, after] = [await wordsOf(had), await wordsOf(rounds.map((r) => asStored(game, r)))];
  // A change nobody reads, as one more accepted spelling, leaves a round where it is. With other words it is a new one.
  const gone = had.filter((r) => !after.has(r.item_id)).map((r) => r.item_id);
  const other = had.filter((r) => after.has(r.item_id) && after.get(r.item_id) !== before.get(r.item_id)).map((r) => r.item_id);
  // Locked only now, because the look above takes long: what somebody added or took out meanwhile must not be written over.
  if (added(await stored(true)) !== added(here)) throw new Error('a spelling was changed meanwhile: next time');
  await forget(tx, PLACE, [...gone, ...other].map((item_id) => id({ game, item_id })));
  if (gone.length > 0) await tx`DELETE FROM duel_pool WHERE game = ${game} AND day_part IS NOT NULL AND item_id = ANY(${gone}::text[])`;
  // Who asks the same as these is told anew, from their side.
  const again = had.map((r) => r.item_id);
  if (again.length > 0) await tx`UPDATE duel_pool SET twins = ARRAY(SELECT t FROM unnest(twins) t WHERE t <> ALL(${again}::text[])) WHERE game = ${game} AND twins && ${again}::text[]`;
  const written = await tx<Array<{ item_id: string }>>`
    INSERT INTO duel_pool AS p (game, item_id, difficulty, fingerprint, payload, enabled, day_part, held, twins)
    SELECT ${game}, s.item_id, s.difficulty, s.fingerprint, s.payload, false, s.day_part, CASE WHEN s.lacks THEN 'language' END, ARRAY(SELECT jsonb_array_elements_text(s.twins))
      FROM jsonb_to_recordset(${tx.json(rounds.map((r) => ({ item_id: r.itemId, difficulty: r.difficulty, fingerprint: r.fingerprint, payload: r.payload, day_part: r.dayPart, lacks: r.lacks, twins: r.twins })) as never)}::jsonb)
        AS s(item_id text, difficulty text, fingerprint text, payload jsonb, day_part text, lacks boolean, twins jsonb)
    ON CONFLICT (game, item_id) DO UPDATE SET difficulty = excluded.difficulty, fingerprint = excluded.fingerprint, payload = excluded.payload, day_part = excluded.day_part, held = excluded.held, twins = excluded.twins,
        enabled = p.enabled AND excluded.held IS NULL AND NOT (p.item_id = ANY(${other}::text[])), updated_at = now()
      WHERE p.day_part IS NOT NULL
    RETURNING p.item_id`;
  await lookedAt(tx, game, days, ownSpellings(rounds));
  const old = new Set(again);
  return written.filter((r) => !old.has(r.item_id)).length;
}

/** The rest goes on when one part fails: a round called bad must leave whatever else is wrong. */
async function orNone<T>(what: string, work: Promise<T | null>): Promise<T | null> {
  try {
    return await work;
  } catch (err) {
    logger.warn({ err }, `Friend duels: ${what}`);
    return null;
  }
}

/** The days of Minesweeper ask their claims again and again: one that a later day asks too rests until that day is old. (Of `duel_pool d`.) */
const rests = (db: Db, today: string) => db`(d.game = 'buscaminas' AND d.payload -> 'prompt' ->> 'es' = ANY(ARRAY(
          SELECT r -> 'prompt' ->> 'es' FROM buscaminas_days b, jsonb_array_elements(b.board -> 'rounds') r WHERE b.day >= ${today}::date - ${DAYS_AGO}::int)))`;

/** Who of a game's rounds of past days is asked. */
async function settleGame(tx: Db, game: DuelGameId, on: boolean, today: string): Promise<Moved> {
  const rowsOf = (ids: string[]) => tx<StoredRow[]>`
    SELECT game, item_id, difficulty, enabled, payload, '{}'::text[] AS tags, created_at, 1 AS total FROM duel_pool WHERE game = ${game} AND item_id = ANY(${ids}::text[])`;
  // Called bad on its day, or where the agents wrote it, which the day tells by the number or the name. (Here: marks.)
  const came = await tx<Came[]>`
    SELECT d.item_id AS id, d.enabled, d.held, d.twins, coalesce(q.verdict = 'good' AND q.doubt = '', false)
        AND NOT EXISTS (SELECT 1 FROM harness.content_marks m WHERE m.mark = 'bad' AND m.game = d.game AND m.shelf = 'days' AND m.item_id = d.day_part)
        AND NOT EXISTS (SELECT 1 FROM harness.content_marks m JOIN harness.day_rounds r ON r.id::text = m.item_id AND r.game = d.game AND r.used_on::text = split_part(d.day_part, ':', 1)
          WHERE m.mark = 'bad' AND m.game = d.game AND m.shelf = 'rounds' AND (d.item_id LIKE 'hq' || r.number || '-%' OR d.payload -> 'answer' -> 'display' ->> 'en' = r.subject))
        AND NOT ${rests(tx, today)} AS good,
        (SELECT array_agg(m.title) FROM harness.content_marks m WHERE m.mark = 'bad' AND m.game = d.game AND m.shelf = 'duel' AND m.item_id = d.game || ':' || d.item_id) AS marks
      FROM duel_pool d LEFT JOIN harness.quality_readings q ON q.game = 'duels' AND q.shelf = 'duel' AND q.item_id = d.game || ':' || d.item_id
     WHERE d.game = ${game} AND d.day_part IS NOT NULL ORDER BY d.day_part DESC`;
  const loaded = await tx<Array<{ item_id: string }>>`SELECT item_id FROM duel_pool WHERE game = ${game} AND day_part IS NULL AND enabled`;
  return letIn(on ? await withoutBad(came, rowsOf) : [...came], loaded.map((r) => r.item_id), on, async (ids) => readOtherwise(tx, PLACE, await rowsOf(ids)), (changed) => tx`
    UPDATE duel_pool p SET enabled = c.enabled, held = c.held FROM jsonb_to_recordset(${tx.json(changed as never)}::jsonb) AS c(id text, enabled boolean, held text)
     WHERE p.game = ${game} AND p.item_id = c.id AND p.day_part IS NOT NULL`);
}

export const duelDays = {
  /** The rounds of days that became old enough. They wait, switched off, until the reader has called them good. */
  async bringIn(today: string = releaseDay(new Date())): Promise<number> {
    let added = 0;
    for (const game of DUEL_GAMES) added += await orNone(`no rounds of past days of ${game}`, alone(game, (tx) => bringInGame(tx, game, today))) ?? 0;
    return added;
  },

  /** What the reader said of a round in its day stands for its copy here, as long as it reads the same. */
  async keepWord(): Promise<number> {
    const read = await sql<Array<{ game: string; item_id: string; title: string; lines: Array<{ text: string; mark: 'right' | 'wrong' | null }>; from: string }>>`
      SELECT p.game, p.item_id, r.title, r.lines, r.item_id AS "from" FROM duel_pool p
        JOIN harness.quality_readings r ON r.game = p.game AND r.shelf = 'days' AND r.item_id = p.day_part
       WHERE p.held IS NULL AND NOT EXISTS (SELECT 1 FROM harness.quality_readings q WHERE q.game = 'duels' AND q.shelf = 'duel' AND q.item_id = p.game || ':' || p.item_id)
       ORDER BY p.game, p.item_id`;
    let kept = 0;
    for (let i = 0; i < read.length; i += SHELF_PAGE) {
      const part = read.slice(i, i + SHELF_PAGE);
      const now = new Map((await SHELVES.duel.items('duels', { page: 0, ids: part.map(id) })).items.map((x) => [x.id, x]));
      const same = part.filter((r) => now.has(id(r)) && readWords(now.get(id(r))!) === readWords(r));
      if (same.length === 0) continue;
      kept += (await sql`
        INSERT INTO harness.quality_readings (game, shelf, item_id, item_group, title, lines, tags, made_by, verdict, reasons, right_share, doubt, why, model, read_at)
        SELECT 'duels', 'duel', s.item_id, s.item_group, r.title, r.lines, r.tags, r.made_by, r.verdict, r.reasons, r.right_share, r.doubt, r.why, r.model, r.read_at
          FROM jsonb_to_recordset(${sql.json(same.map((r) => ({ game: r.game, item_id: id(r), item_group: now.get(id(r))!.tags.at(-1) ?? '', from: r.from })) as never)}::jsonb) AS s(game text, item_id text, item_group text, "from" text)
          JOIN harness.quality_readings r ON r.game = s.game AND r.shelf = 'days' AND r.item_id = s."from"
        ON CONFLICT (game, shelf, item_id) DO NOTHING`).count;
    }
    return kept;
  },

  /** Asked are the good ones: called good, with no doubt whether they are true, called bad by nobody, and only one of those that ask the same. */
  async settle(on: boolean, today: string = releaseDay(new Date())): Promise<Moved> {
    const all = { asked: 0, out: 0 };
    for (const game of DUEL_GAMES) {
      const moved = await orNone(`${game} stays as it is`, alone(game, (tx) => settleGame(tx, game, on, today)));
      all.asked += moved?.asked ?? 0;
      all.out += moved?.out ?? 0;
    }
    return all;
  },

  /** The loop's round. With the switch off none of them is asked, and none comes in. */
  async runDue(): Promise<Moved & { added: number }> {
    const [rules] = await sql<Array<{ on: boolean }>>`SELECT coalesce((SELECT value = 'true'::jsonb FROM harness.policies WHERE key = 'duels.past_days'), false) AS on`;
    const on = rules?.on ?? false;
    const added = on ? await duelDays.bringIn() : 0;
    if (on) await orNone('what was said of a day’s rounds was not taken over', duelDays.keepWord());
    const moved = { added, ...(await duelDays.settle(on)) };
    if (moved.added + moved.asked + moved.out > 0) logger.info(moved, 'Friend duels took rounds of days played long ago');
    return moved;
  },

  /** Rounds that wait for the reader's word, the newest day first. None while they are not wanted. A claim of Minesweeper is read once, however many days asked it, and not while it rests. */
  async unread(game: string, limit: number, today: string = releaseDay(new Date())): Promise<string[]> {
    const rows = await sql<Array<{ id: string }>>`
      WITH d AS (
        SELECT game, item_id, day_part, held, enabled, payload, game || ':' || item_id AS id, CASE WHEN game = 'buscaminas' THEN payload -> 'prompt' ->> 'es' ELSE item_id END AS asks
          FROM duel_pool WHERE game = ${game} AND day_part IS NOT NULL),
      read AS (SELECT d.asks FROM d JOIN harness.quality_readings q ON q.game = 'duels' AND q.shelf = 'duel' AND q.item_id = d.id)
      SELECT (array_agg(d.id ORDER BY d.day_part DESC))[1] AS id FROM d
       WHERE d.held IS NULL AND NOT d.enabled AND NOT ${rests(sql, today)} AND NOT EXISTS (SELECT 1 FROM read r WHERE r.asks = d.asks)
         AND EXISTS (SELECT 1 FROM harness.policies WHERE key = 'duels.past_days' AND value = 'true'::jsonb)
       GROUP BY d.asks ORDER BY max(d.day_part) DESC LIMIT ${limit}`;
    return rows.map((r) => r.id);
  },
};
