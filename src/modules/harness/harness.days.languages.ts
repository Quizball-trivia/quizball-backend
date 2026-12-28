import type { sql } from '../../db/index.js';
import * as minuto from '../minuto/minuto.seed.js';
import { normalizeAnswer } from '../pistas/pistas.normalize.js';
import * as pistas from '../pistas/pistas.seed.js';
import { brokenNote, brokenWords } from '../questions/broken-words.js';
import * as ultimo from '../ultimo/ultimo.seed.js';

// Every text of a daily game is stored in all twelve languages. A round that waits for a day and lacks some goes back
// to the Localizer, who adds only those (sendBack, before every build). A day that is stored already is filled by
// scripts/day-languages.ts: the same agents translate and check its rounds, and the texts are put into the day here.

type Db = typeof sql;
export type LanguageGame = 'pistas' | 'ultimo' | 'minuto';
type Text = Record<string, string>;
type Json = Record<string, any>;

export const DAY_LOCALES = ['es', 'en', 'ka', 'tr', 'ru', 'pt', 'de', 'fr', 'el', 'it', 'id', 'ar'] as const;
export type DayLocale = (typeof DAY_LOCALES)[number];
type AllText = Record<DayLocale, string>;
/** How often a round is sent back before a person has to look. */
export const FILL_TRIES = 3;

/** Every text inside a value: an object with an English string is one. */
function textsIn(value: unknown, found: Text[] = []): Text[] {
  if (Array.isArray(value)) for (const v of value) textsIn(v, found);
  else if (value && typeof value === 'object') {
    if (typeof (value as Json).en === 'string') found.push(value as Text);
    else for (const v of Object.values(value)) textsIn(v, found);
  }
  return found;
}
const lacks = (t: Text, l: DayLocale) => typeof t[l] !== 'string' || !t[l]!.trim();

/** Pure: the languages at least one text of a round or a day lacks. */
export function missingLanguages(value: unknown): DayLocale[] {
  const texts = textsIn(value);
  return DAY_LOCALES.filter((l) => texts.some((t) => lacks(t, l)));
}

/** The profile chips ("I'm European.") as the stored days word them, by kind and icon. */
export type ChipTexts = ReadonlyMap<string, AllText>;
export const chipKey = (kind: string, icon: string) => `${kind}:${icon}`;

export const allText = (value: unknown): AllText | null => {
  const v = (value ?? {}) as Record<string, unknown>;
  const out = {} as AllText;
  for (const locale of DAY_LOCALES) {
    const text = typeof v[locale] === 'string' ? (v[locale] as string).trim() : '';
    if (!text) return null;
    out[locale] = text;
  }
  return out;
};

/** The wording of every profile chip, taken from the stored days: the most used text per kind and icon. */
export async function chipTexts(db: Db): Promise<ChipTexts> {
  const rows = await db<Array<{ kind: string; icon: string; text: unknown }>>`
    SELECT kind, icon, text FROM (
      SELECT c->>'kind' AS kind, c->>'icon' AS icon, c->'text' AS text,
             row_number() OVER (PARTITION BY c->>'kind', c->>'icon' ORDER BY count(*) DESC) AS rn
        FROM public.pistas_days d, jsonb_array_elements(d.rounds) AS r, jsonb_array_elements(r->'clues') AS c
       WHERE c->>'kind' <> 'fact' AND c->>'icon' IS NOT NULL
         AND c->'text' ?& ${[...DAY_LOCALES]}::text[]
       GROUP BY 1, 2, 3
    ) q WHERE rn = 1`;
  const out = new Map<string, AllText>();
  for (const r of rows) {
    const text = allText(r.text);
    if (text) out.set(chipKey(r.kind, r.icon), text);
  }
  return out;
}

/**
 * Sends the ready rounds that lack a language back one step: the Localizer adds what is missing, the Locale Checker
 * reads it, and the round is ready again. Inside the caller's transaction, under the builder's lock.
 */
export async function sendBack(tx: Db, game: LanguageGame, say: (level: 'info' | 'warn', message: string) => Promise<void>): Promise<number> {
  const ready = await tx<Array<{ id: string; number: number; localized: unknown; tries: number }>>`
    SELECT r.id, r.number, r.localized,
           (SELECT count(*)::int FROM harness.jobs j WHERE j.day_round_id = r.id AND j.kind = 'round_localize' AND j.input ? 'fill') AS tries
      FROM harness.day_rounds r WHERE r.game = ${game} AND r.status = 'ready' ORDER BY r.number FOR UPDATE OF r`;
  const back: string[] = [];
  const stuck: string[] = [];
  for (const r of ready) {
    const fill = missingLanguages(r.localized);
    if (fill.length === 0) continue;
    if (r.tries >= FILL_TRIES) { stuck.push(`${r.number} (${fill.join(', ')})`); continue; }
    await tx`UPDATE harness.day_rounds SET status = 'checked', updated_at = now() WHERE id = ${r.id}`;
    await tx`INSERT INTO harness.jobs (kind, agent_slug, day_round_id, priority, input) VALUES ('round_localize', 'localizer', ${r.id}, 1, ${tx.json({ fill } as never)})`;
    back.push(`${r.number} (${fill.join(', ')})`);
  }
  if (back.length) await say('warn', `${game}: not every language is there, sent back to the Localizer: rounds ${back.join('; ')}`);
  if (stuck.length) await say('warn', `${game}: still not in every language after ${FILL_TRIES} tries, no day is stored with them: rounds ${stuck.join('; ')}`);
  return back.length;
}

// ── days that are stored already ───────────────────────────────────────────

const PLACES = {
  pistas: { table: 'pistas_days', column: 'rounds' },
  ultimo: { table: 'ultimo_days', column: 'categories' },
  minuto: { table: 'minuto_days', column: 'goals' },
} as const;
export const LANGUAGE_GAMES = Object.keys(PLACES) as LanguageGame[];

export interface StoredDay { game: LanguageGame; day: string; number: number; contentVersion: number; parts: Json[] }

/** The first day a change may touch, by the clock of this moment: not today's or tomorrow's in Georgia, players are in them. */
export const firstOpenDay = () => new Date(Date.now() + 4 * 3_600_000 + 2 * 86_400_000).toISOString().slice(0, 10);

/** Stored days from `from` on, oldest first, that lack a language. */
export async function daysWithGaps(db: Db, from: string): Promise<StoredDay[]> {
  const found: StoredDay[] = [];
  for (const game of LANGUAGE_GAMES) {
    const { table, column } = PLACES[game];
    const rows = await db<Array<{ day: string; number: number; version: string; parts: Json[] }>>`
      SELECT day::text AS day, number, content_version::text AS version, ${db(column)} AS parts FROM ${db(`public.${table}`)} WHERE day >= ${from}::date ORDER BY day`;
    for (const r of rows) if (missingLanguages(r.parts).length > 0) found.push({ game, day: r.day, number: r.number, contentVersion: Number(r.version), parts: r.parts });
  }
  return found;
}

const plain = (value: unknown) => (typeof value === 'string' ? normalizeAnswer(value) : '');

/** The spellings added to a list's answers. A name shown for one answer is never another one's spelling, and one given for two is nobody's. */
function withSpellings(answers: Json[], given: Json[]): Json[] {
  const shown = new Map<string, number>();
  answers.forEach((a, i) => Object.values(a.display as Text).forEach((n) => shown.set(plain(n), i)));
  const kept = answers.map((a, i) => (a.aliases as string[]).filter((x) => !shown.has(plain(x)) || shown.get(plain(x)) === i));
  const old = new Set(kept.flat().map(plain));
  const times = new Map<string, Set<number>>();
  given.forEach((g, i) => ((g?.aliases ?? []) as unknown[]).forEach((x) => times.set(plain(x), (times.get(plain(x)) ?? new Set()).add(i))));
  return answers.map((a, i) => {
    const aliases = [...kept[i]!];
    for (const x of (given[i]?.aliases ?? []) as unknown[]) {
      const key = plain(x);
      if (typeof x !== 'string' || !key || x.trim().length > 60 || aliases.length >= 40 || shown.has(key) || old.has(key) || times.get(key)!.size > 1 || aliases.some((y) => plain(y) === key)) continue;
      aliases.push(x.trim());
    }
    return { ...a, aliases };
  });
}

/**
 * Pure: one part of a stored day (a round, a list, a goal) with the languages it lacks taken from its translated round,
 * text by text, found by the English. Null when a text of the part is not in the round, or is a broken word (named in
 * `broken`). Nothing that is there changes, and a broken word in it does not stop the languages it lacks.
 */
export function filled(game: LanguageGame, part: Json, localized: Json, broken: string[] = []): Json | null {
  const byEnglish = new Map(textsIn(localized).map((t) => [t.en!, t]));
  let whole = true;
  const fill = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(fill);
    if (!value || typeof value !== 'object') return value;
    const v = value as Json;
    if (typeof v.en !== 'string') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fill(x)]));
    const missing = DAY_LOCALES.filter((l) => lacks(v as Text, l));
    if (missing.length === 0) return v;
    const from = byEnglish.get(v.en);
    if (!from || missing.some((l) => lacks(from, l))) { whole = false; return v; }
    const wrong = missing.flatMap((l) => brokenWords(from[l]!, l, v.en).map((w) => `${l} ${w}`));
    if (wrong.length) { broken.push(...wrong); whole = false; return v; }
    return { ...v, ...Object.fromEntries(missing.map((l) => [l, from[l]!.trim()])) };
  };
  const next = fill(part) as Json;
  if (!whole) return null;
  if (game === 'pistas') {
    const accepted = next.answer.accepted as string[];
    const have = new Set(accepted.map(plain));
    const add = [...((localized.accepted ?? []) as unknown[]), ...Object.values(next.answer.display as Text)].filter((x): x is string => typeof x === 'string' && plain(x).length > 0);
    for (const x of add) if (!have.has(plain(x))) { have.add(plain(x)); accepted.push(x.trim()); }
  }
  if (game === 'ultimo') {
    const same = new Map<string, Json>(((localized.answers ?? []) as Json[]).map((a) => [a?.display?.en as string, a]));
    next.answers = withSpellings(next.answers, (next.answers as Json[]).map((a) => same.get(a.display.en) ?? {}));
  }
  return next;
}

/** A Football Clues round with its profile chips in every language: their texts come from the other stored days, never from its own round. */
const withChips = (part: Json, chips: ChipTexts): Json => ({
  ...part,
  clues: (part.clues as Json[]).map((c) => {
    const known = c.kind === 'fact' ? undefined : chips.get(chipKey(c.kind, c.icon));
    return known && known.en === c.text?.en ? { ...c, text: { ...c.text, ...Object.fromEntries(DAY_LOCALES.filter((l) => lacks(c.text, l)).map((l) => [l, known[l]])) } } : c;
  }),
});

export interface FillState { day: StoredDay; missing: DayLocale[]; waiting: number; toOrder: Array<{ id: string; fill: DayLocale[] }>; problems: string[]; parts: Json[] | null }

/** A day nothing can be done for until a person has looked at it. */
export const isStuck = (s: FillState) => !s.parts && s.toOrder.length === 0 && s.waiting === 0;

/**
 * Where each day with a gap stands: what its rounds' jobs have brought, what is still to order, and the filled day once
 * all is there. At most `most` days that can go on; those that are stuck are told too, and take nobody's place.
 */
export async function fillStates(db: Db, days: StoredDay[], most = Infinity): Promise<FillState[]> {
  const states: FillState[] = [];
  const chips: ChipTexts = days.some((d) => d.game === 'pistas') ? await chipTexts(db) : new Map();
  let going = 0;
  for (const day of days) {
    if (going >= most) break;
    const rounds = await db<Array<{ id: string; number: number; localized: Json; result: Json | null; live: number; tries: number }>>`
      SELECT r.id, r.number, r.localized,
             (SELECT j.result->'localized' FROM harness.jobs j WHERE j.day_round_id = r.id AND j.kind = 'round_locale_check' AND j.status = 'done'
                 AND j.input->>'stored' = 'true' AND j.result ? 'localized' ORDER BY j.finished_at DESC LIMIT 1) AS result,
             (SELECT count(*)::int FROM harness.jobs j WHERE j.day_round_id = r.id AND j.input->>'stored' = 'true' AND j.status IN ('queued', 'running')) AS live,
             -- Every order starts with one translating job, whatever came of it or of its check.
             (SELECT count(*)::int FROM harness.jobs j WHERE j.day_round_id = r.id AND j.kind = 'round_localize' AND j.input->>'stored' = 'true') AS tries
        FROM harness.day_rounds r WHERE r.game = ${day.game} AND r.status = 'used' AND r.used_on = ${day.day}::date ORDER BY r.number`;
    const state: FillState = { day, missing: missingLanguages(day.parts), waiting: 0, toOrder: [], problems: [], parts: null };
    const parts = day.parts.map((stored, i): Json | null => {
      const part = day.game === 'pistas' ? withChips(stored, chips) : stored;
      const fill = missingLanguages(part);
      if (fill.length === 0) return part;
      const chip = day.game === 'pistas' ? (part.clues as Json[]).find((c) => c.kind !== 'fact' && missingLanguages(c).length > 0) : undefined;
      if (chip) { state.problems.push(`part ${i + 1}: no stored day has its profile chip ${chipKey(chip.kind, chip.icon)} in every language`); return null; }
      const lacking = new Set(textsIn(part).filter((t) => fill.some((l) => lacks(t, l))).map((t) => t.en!));
      const round = rounds.find((r) => { const has = new Set(textsIn(r.localized).map((t) => t.en!)); return [...lacking].every((en) => has.has(en)); });
      if (!round) { state.problems.push(`part ${i + 1} has no round with the same English`); return null; }
      const broken: string[] = [];
      const done = round.result ? filled(day.game, part, round.result, broken) : null;
      if (done) return done;
      if (broken.length) state.problems.push(`part ${i + 1} (round ${round.number}): ${brokenNote(broken)}`);
      if (round.live > 0) state.waiting++;
      else if (round.tries >= FILL_TRIES) state.problems.push(`part ${i + 1} (round ${round.number}): ordered ${round.tries} times and still not whole`);
      else state.toOrder.push({ id: round.id, fill });
      return null;
    });
    if (parts.every((p): p is Json => p !== null)) state.parts = parts;
    states.push(state);
    if (!isStuck(state)) going++;
  }
  return states;
}

/** Queues the translation of the rounds that need one: normal jobs of the Localizer, behind the day's other work. */
export async function orderFills(db: Db, states: FillState[]): Promise<number> {
  const rows = states.flatMap((s) => s.toOrder);
  let ordered = 0;
  for (const r of rows) {
    const made = await db`
      INSERT INTO harness.jobs (kind, agent_slug, day_round_id, priority, input) VALUES ('round_localize', 'localizer', ${r.id}, 4, ${db.json({ fill: r.fill, stored: true } as never)})
      ON CONFLICT DO NOTHING RETURNING id`;
    ordered += made.length;
  }
  return ordered;
}

/**
 * Puts a day in place of the stored one through the game's own seed (its checks; a day somebody has played is refused).
 * `was`: the version the caller read; a day changed since is refused, and one that has become tomorrow's while the
 * caller was at work. Returns the new version.
 */
export async function putDay(tx: Db, day: StoredDay, was: number): Promise<number> {
  const { table, column } = PLACES[day.game];
  const [now] = await tx<Array<{ version: string }>>`SELECT content_version::text AS version FROM ${tx(`public.${table}`)} WHERE day = ${day.day}::date FOR UPDATE`;
  if (!now || Number(now.version) !== was) throw new Error(`${day.game} ${day.day}: the stored day changed meanwhile`);
  if (day.day < firstOpenDay()) throw new Error(`${day.game} ${day.day}: players may be in it`);
  const raw = { day: day.day, number: day.number, [column]: day.parts };
  // The same day in more languages: a list or goal the duels took up since is not this change's business.
  const opts = { dryRun: false, allowCorrection: false, allowPoolOverlap: true };
  if (day.game === 'pistas') {
    const parsed = pistas.parseDayFile(day.day, raw);
    await pistas.seedDaysWithin(tx as never, [pistas.toDayRow(parsed)], opts);
    return parsed.contentVersion;
  }
  if (day.game === 'ultimo') {
    const parsed = ultimo.parseDayFile(day.day, raw);
    await ultimo.seedDaysWithin(tx as never, [parsed], opts);
    return parsed.contentVersion;
  }
  const parsed = minuto.parseDayFile(day.day, raw);
  await minuto.seedDaysWithin(tx as never, [parsed], opts);
  return parsed.contentVersion;
}
