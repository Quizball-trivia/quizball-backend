import { NotFoundError } from '../../core/errors.js';
import type { sql } from '../../db/index.js';
import { footballGridHqService } from '../football-grid/football-grid-hq.service.js';
import { lackingRaceText } from '../room/games/football-race/football-race.russian.js';
import { ROOM_LOCALES } from '../room/room.types.js';
import type { TenableList } from '../tenable/tenable.content.js';
import { refreshTranslatedText, withTranslatedText } from '../tenable/tenable.text.js';
import { DAILY_GAMES } from './harness.runway.js';

// Whether everything players will be shown is there in all twelve languages. What a game stores is looked at as it stands,
// whoever put it there: a maker's own check says nothing of a day that was loaded by a script or changed by hand. A text
// that lacks a language is shown in English, so nobody would ever hear of it.

type Db = typeof sql;
type Texts = Readonly<Record<string, unknown>>;

/** One day, question or pack, and the languages in which something of it is not there. Never what it says: that can be an answer. */
export interface Lack { item: string; languages: string[] }
export interface LanguageCheck { key: string; name: string; unit: [one: string, many: string]; lacks: Lack[] }

const isThere = (v: unknown): boolean => typeof v === 'string' && v.trim() !== '';
/** Pure: which languages one text lacks. A text that is empty in all of them is none. */
export const lackingIn = (text: Texts, wanted: readonly string[] = ROOM_LOCALES): string[] =>
  Object.values(text).some(isThere) ? wanted.filter((l) => !isThere(text[l])) : [];

/** A name is the same in every language with Latin letters, so one that is stored without any of these lacks none of them. */
const LATIN = ['es', 'tr', 'pt', 'de', 'fr', 'it', 'id'] as const;
const list = (locales: readonly string[]): string => `ARRAY[${locales.map((l) => `'${l}'`).join(', ')}]`;

/** Where a daily game keeps its texts. A game that is not here keeps them in `content`, as every new one does. */
const COLUMNS: Readonly<Record<string, string>> = {
  buscaminas: "jsonb_build_array(board, answers)", conexiones: "board -> 'groups'", darts501: 'category', 'dato-falso': 'cards', minuto: 'goals', pistas: 'rounds', 'shared-player': 'pairs', 'sky-shot': 'prompts',
};
/** What they store has no text of their own, with the reason. A daily game is in one of these lists or is read. */
export const NO_TEXTS: Readonly<Record<string, string>> = {
  draft: 'a league, a formation and a draw', 'grid-daily': 'only which board it is: its headings are read with those of Tic Tac Toe', 'name-chain': 'a list of footballers and a draw', ultimo: 'off the Play page',
};
/** Read in their own way, below. */
export const OWN_READ: ReadonlySet<string> = new Set(['card-detective', 'codenames', 'football-race', 'tenable']);
/** Where a day keeps names of footballers, apart from its texts. */
const NAMES_IN: Readonly<Record<string, string>> = { conexiones: "board -> 'tiles'" };

const plainDays = DAILY_GAMES.filter((g) => !(g.key in NO_TEXTS) && !OWN_READ.has(g.key));
/** Everything with an English or a Georgian version in it, at any depth, compared inside the database: a day can hold thousands of texts. */
const lacksOf = (from: string, item: string, content: string, where: string, names = false): string => `
  SELECT ${item} AS item, array_agg(DISTINCT l.l) AS languages FROM ${from}, LATERAL jsonb_path_query(${content}, 'strict $.** ? (@.type() == "object" && (exists(@.en) || exists(@.ka)))', silent => true) AS t(x),
         LATERAL unnest(${list(ROOM_LOCALES)}) AS l(l)
   WHERE ${where} AND coalesce(btrim(t.x ->> l.l), '') = '' AND EXISTS (SELECT 1 FROM jsonb_each_text(t.x) e WHERE btrim(e.value) <> '')${names ? ` AND (l.l <> ALL (${list(LATIN)}) OR t.x ?| ${list(LATIN)})` : ''} GROUP BY 1`;

interface Row { key: string; item: string; languages: string[] }
const SHELVES = [
  { key: 'closest-wins', name: 'Closest Wins', unit: ['question', 'questions'], sql: lacksOf('public.room_pool', 'item_id', 'payload', "game = 'aproximado' AND enabled") },
  // Its cards are footballers, who have their own list of names.
  { key: 'auction', name: 'Auction', unit: ['title', 'titles'], sql: `${lacksOf('public.auction_packs', 'slug', 'title', "status = 'active'")} UNION ALL ${lacksOf('public.auction_categories', 'slug', 'title', "status = 'active'")}` },
] as const;

/** Pure: a Card Detective day says of each card in which languages it can be shown. */
export const cardsLack = (day: { cards?: Array<{ languages?: readonly string[] }> }): string[] => ROOM_LOCALES.filter((l) => (day.cards ?? []).some((c) => !c.languages?.includes(l)));

/** Pure: a Codenames day is a whole board for every language. */
export const boardsLack = (boards: unknown): string[] => ROOM_LOCALES.filter((l) => { const b = (boards as Texts | null)?.[l]; return !b || (typeof b === 'object' && Object.keys(b).length === 0); });

/** Pure: a Horserace day has four languages with it and gets the others from the list in the code. */
export function raceLacks(race: { data?: { source?: Texts; tournament?: { label?: Texts }; nations?: Array<{ name?: Texts }>; scopes?: Array<{ label?: Texts }>; families?: Array<{ label?: Texts }>; metrics?: Array<{ label?: Texts }>; stats?: Array<{ details?: Record<string, Texts> }> } }): string[] {
  const d = race.data ?? {};
  const words = [d.source, d.tournament?.label, ...(d.nations ?? []).map((n) => n.name), ...[...(d.scopes ?? []), ...(d.families ?? []), ...(d.metrics ?? [])].map((x) => x.label)];
  const figures = (d.stats ?? []).flatMap((s) => Object.values(s.details ?? {}));
  const lacking = new Set<string>();
  const look = (text: Texts | undefined, figure: boolean) => {
    if (typeof text?.en !== 'string') return;
    for (const l of [...lackingIn(text, ['en', 'ka', 'es', 'tr']), ...lackingRaceText(text as { en: string }, figure)]) lacking.add(l);
  };
  for (const w of words) look(w, false);
  for (const f of figures) look(f, true);
  return ROOM_LOCALES.filter((l) => lacking.has(l));
}

/** Pure: a Top 10 list with the translations that are kept beside it. */
export const listLacks = (list: Pick<TenableList, 'id' | 'title' | 'note'>): string[] => {
  const { title, note } = withTranslatedText(list);
  return ROOM_LOCALES.filter((l) => lackingIn(title).includes(l) || (!!note && lackingIn(note).includes(l)));
};

/** Every game with a text players are shown, from today on, with what lacks a language. */
export async function checkLanguages(tx: Db, today: string, names: Readonly<Record<string, string>> = {}): Promise<LanguageCheck[]> {
  // Read before the days: without them every list would look untranslated.
  await refreshTranslatedText();
  const day = 'day >= $1::date';
  const rows = await tx.unsafe<Row[]>([
    ...plainDays.map((g) => `SELECT '${g.key}' AS key, item, languages FROM (${lacksOf(`public.${g.table}`, 'day::text', COLUMNS[g.key] ?? 'content', day)}) d`),
    ...Object.entries(NAMES_IN).map(([key, at]) => `SELECT '${key}' AS key, item, languages FROM (${lacksOf(`public.${DAILY_GAMES.find((g) => g.key === key)!.table}`, 'day::text', at, day, true)}) d`),
    ...SHELVES.map((s) => `SELECT '${s.key}' AS key, item, languages FROM (${s.sql}) d`),
  ].join(' UNION ALL '), [today]);
  const words = await tx<Array<{ day: string; boards: unknown }>>`SELECT day::text AS day, (SELECT jsonb_object_agg(k, 'there'::text) FROM jsonb_object_keys(boards) k WHERE boards -> k NOT IN ('null', '{}')) AS boards FROM codenames_word_days WHERE day >= ${today}::date`;
  const cards = await tx<Array<{ day: string; cards: unknown }>>`SELECT day::text AS day, cards FROM card_detective_days WHERE day >= ${today}::date`;
  const races = await tx<Array<{ day: string; race: unknown }>>`SELECT day::text AS day, race FROM football_race_days WHERE day >= ${today}::date`;
  const lists = await tx<Array<{ day: string; list: Pick<TenableList, 'id' | 'title' | 'note'> }>>`SELECT day::text AS day, jsonb_build_object('id', list -> 'id', 'title', list -> 'title', 'note', list -> 'note') AS list FROM tenable_days WHERE day >= ${today}::date`;
  const own: Row[] = [
    ...words.map((w) => ({ key: 'codenames', item: w.day, languages: boardsLack(w.boards) })),
    ...cards.map((c) => ({ key: 'card-detective', item: c.day, languages: cardsLack(c.cards as never) })),
    ...races.map((r) => ({ key: 'football-race', item: r.day, languages: raceLacks(r.race as never) })),
    ...lists.map((l) => ({ key: 'tenable', item: l.day, languages: listLacks(l.list) })),
  ].filter((r) => r.languages.length > 0);
  // Without answers in use there is no board, so no heading either.
  const headings = await footballGridHqService.headingGaps().catch((err: unknown) => { if (err instanceof NotFoundError) return []; throw err; });
  own.push(...headings.map((h) => ({ key: 'football-grid', item: h.key, languages: h.missing })));
  const found = new Map<string, Row>();
  for (const r of [...rows, ...own]) {
    const at = `${r.key} ${r.item}`;
    found.set(at, { ...r, languages: [...(found.get(at)?.languages ?? []), ...r.languages] });
  }
  const of = (key: string): Lack[] => [...found.values()].filter((r) => r.key === key).map(({ item, languages }) => ({ item, languages: ROOM_LOCALES.filter((l) => languages.includes(l)) })).sort((a, b) => a.item.localeCompare(b.item));
  return [
    ...DAILY_GAMES.filter((g) => !(g.key in NO_TEXTS)).map((g): LanguageCheck => ({ key: g.key, name: names[g.key] ?? g.label, unit: ['coming day', 'coming days'], lacks: of(g.key) })),
    { key: 'football-grid', name: 'Tic Tac Toe', unit: ['heading', 'headings'], lacks: of('football-grid') },
    ...SHELVES.map((s): LanguageCheck => ({ key: s.key, name: s.name, unit: [...s.unit], lacks: of(s.key) })),
  ];
}
