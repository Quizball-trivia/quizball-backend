import { sql } from '../../../db/index.js';
import { ONLINE_GAMES, ONLINE_TABLES } from '../../online/online.registry.js';
import { ZONE_MATCH_DRAFT_VERSION } from '../../room/games/zone-match/zone-match.room.js';
import type { AnyRoomEngine, RoomPoolPick } from '../../room/room.engine.js';
import { SHARED_PLAYER_SCOPES } from '../../room/games/shared-player/shared-player.room.js';
import { currentRoomEngine } from '../../room/room.registry.js';
import type { RoomPoolItem } from '../../room/room.repo.js';
import { isOnlineOnlyRoomGame } from '../../room/room.types.js';
import type { RoomGameId } from '../../room/room.types.js';
import { pickSome, type GamePlayer, type PlayContext, type Sheet, type StockLine, type Unit } from '../daily-player.sheet.js';
import { refreshRussianText, refreshTranslatedText, textIn } from '../../tenable/tenable.text.js';
import { checkTexts, LOCALES } from '../daily-player.texts.js';
import { checkOptions } from './choice-daily.js';
import { inRange } from './classic-daily.js';
import { pickFor, ROOMS_LEFT_OUT } from './rooms.js';

// What an online game can really deal. Its own `deal` runs on the whole stock held in memory: once read, a thousand
// matches cost the database nothing. A piece `deal` passes over without a word (another label, a text it cannot read)
// is never seen by a player, and enough of them make matches that cannot start.

export type StockItem = RoomPoolItem & { tags: string[] };
export interface DealGame { game: RoomGameId; engine: AnyRoomEngine; seats: number; /** The ways people start it, one after another. */ options: readonly unknown[]; /** Its deals take longer than others'. */ ms?: number; /** Pieces the game's own rules leave out on purpose. */ leavesOut?: (payload: Record<string, unknown>) => boolean }

const TRIES = 1_000;
const MOST_MS = 15_000;
/** Handed over first this many times, among other pieces each time, and never used: the game passes it over. Fewer could be chance: Kick Off uses one of five questions of a World Cup part, and has thousands. */
const HANDED = 80;
/** Matches dealt to get one piece handed over that often. */
const OFFERS = 800;
const PAGE = 500;

const categoryOf = (item: StockItem): string => (item.payload as { category?: { id?: string } } | null)?.category?.id ?? '';
const groupBy = (items: readonly StockItem[], key: (i: StockItem) => string): Map<string, StockItem[]> => {
  const out = new Map<string, StockItem[]>();
  for (const item of items) { const k = key(item); const list = out.get(k); if (list) list.push(item); else out.set(k, [item]); }
  return out;
};

/** roomRepo.pickPool's rules on a stock in memory, for players who have met nothing yet. */
export function memoryStock(stock: readonly StockItem[], rand: () => number) {
  const handedFirst = new Map<StockItem, number>();
  // Sorted into drawers once: a match asks for the same few kinds again and again.
  const drawers = new Map<string, Map<string, StockItem[]>>();
  const drawer = (tag: string | undefined, audience: string[] | null | undefined, byCategory: boolean) => {
    const name = JSON.stringify([tag, audience, byCategory]);
    let found = drawers.get(name);
    if (!found) {
      const open = stock.filter((i) => (!tag || i.tags.includes(tag))
        && (!audience || i.tags.includes('aud:all') || !i.tags.some((t) => t.startsWith('aud:')) || audience.every((a) => i.tags.includes(a))));
      drawers.set(name, found = groupBy(open, (i) => `${i.difficulty}|${byCategory ? categoryOf(i) : ''}`));
    }
    return found;
  };
  /** `first`: this piece goes before the others of its kind. */
  const pick = (first: StockItem | null = null): RoomPoolPick => async (wanted, tag, opts) => {
    const categories = opts?.categories ?? null;
    const parts = drawer(tag, opts?.audience, categories !== null);
    const out: Array<{ item: StockItem; rn: number }> = [];
    for (const [difficulty, n] of Object.entries(wanted)) for (const category of categories ?? ['']) {
      const part = parts.get(`${difficulty}|${category}`);
      if (!part) continue;
      const at = first?.difficulty === difficulty ? part.indexOf(first) : -1;
      if (at > 0) [part[0], part[at]] = [part[at]!, part[0]!];
      for (let rn = 0; rn < Math.min(n, part.length); rn += 1) {
        if (rn > 0 || at < 0) { const j = rn + Math.floor(rand() * (part.length - rn)); [part[rn], part[j]] = [part[j]!, part[rn]!]; }
        const item = part[rn]!;
        if (item === first) handedFirst.set(item, (handedFirst.get(item) ?? 0) + 1);
        out.push({ item, rn });
      }
    }
    return out.sort((a, b) => a.item.difficulty.localeCompare(b.item.difficulty) || a.rn - b.rn).map((x) => ({ ...x.item, seen_at: null }));
  };
  return { pick, handedFirst };
}

export interface DealTrial extends StockLine { byLanguage: Record<string, number>; never: StockItem[] }

/** A thousand matches dealt, then every piece that never came up is offered first. */
export async function tryDeals(g: DealGame, stock: readonly StockItem[], rand: () => number, questions?: RoomPoolPick, limits: { tries?: number; ms?: number } = {}): Promise<DealTrial> {
  const rowOf = new Map(stock.flatMap((i) => { const own = (i.payload as { id?: unknown } | null)?.id; return [[i.item_id, i], ...(typeof own === 'string' ? [[own, i]] : [])] as Array<[string, StockItem]>; }));
  const { pick, handedFirst } = memoryStock(stock, rand);
  const dealt = new Set<StockItem>();
  const deal = async (n: number, first: StockItem | null, locale: string) => {
    const own = pick(first);
    const pack = await g.engine.deal((wanted, tag, opts) => (opts?.source === 'questions' && questions ? questions : own)(wanted, tag, opts), g.options[n % g.options.length] as never, g.seats,
      { locales: [locale], unknownLocale: false, ranked: true, maxVersion: ZONE_MATCH_DRAFT_VERSION });
    for (const id of pack?.itemIds ?? []) { const row = rowOf.get(id); if (row) dealt.add(row); }
    return pack !== null;
  };
  const ms = limits.ms ?? g.ms ?? MOST_MS;
  // The first deal loads name lists the game keeps from then on: it is not measured.
  await deal(0, null, 'en');
  const byLanguage: Record<string, number> = {};
  let tries = 0;
  let failed = 0;
  for (const started = Date.now(); tries < (limits.tries ?? TRIES) && Date.now() - started < ms; tries += 1) {
    const locale = LOCALES[tries % LOCALES.length]!;
    if (await deal(tries, null, locale)) continue;
    failed += 1;
    byLanguage[locale] = (byLanguage[locale] ?? 0) + 1;
  }
  const never: StockItem[] = [];
  let untried = 0;
  let onPurpose = 0;
  const started = Date.now();
  // In another order every day: what there was no time for today has its turn on another.
  for (const item of pickSome(stock, stock.length, rand)) {
    if (dealt.has(item)) continue;
    if (g.leavesOut?.(item.payload as Record<string, unknown>)) { onPurpose += 1; continue; }
    if (Date.now() - started > ms) { untried += 1; continue; }
    const own = item.tags.filter((t) => t.startsWith('aud:') && t !== 'aud:all').map((t) => t.slice(4));
    for (let n = 0; n < Math.max(OFFERS, g.options.length) && !dealt.has(item) && (handedFirst.get(item) ?? 0) < HANDED; n += 1) await deal(n, item, own[n % own.length] ?? LOCALES[n % LOCALES.length]!);
    if (dealt.has(item)) continue;
    // Asked for again and again and never handed over once: no match asks for its kind.
    const first = handedFirst.get(item) ?? 0;
    if (first === 0 || first >= HANDED) never.push(item); else untried += 1;
  }
  return { items: stock.length, dealable: stock.length - never.length - untried - onPurpose, onPurpose, untried, tries, failed, byLanguage, never };
}

const LABELS = ['easy', 'medium', 'hard'];
/** Games that ask the questions of the bank itself: they have no rows of their own in the stock. */
const FROM_THE_BANK: ReadonlySet<string> = new Set(['countdown', 'career_path']);

/** Everything in play, in small pages. Days of a daily game are left out, as the queue does. */
async function readStock(game: RoomGameId): Promise<StockItem[]> {
  if (game === 'tenable') await Promise.all([refreshRussianText(), refreshTranslatedText()]);
  if (FROM_THE_BANK.has(game)) {
    const out: StockItem[] = [];
    for (const label of LABELS) out.push(...(await pickFor(game)({ [label]: 100_000 })).map((i) => ({ ...i, tags: [] })));
    return out;
  }
  const out: StockItem[] = [];
  for (let after = ''; ;) {
    const page = isOnlineOnlyRoomGame(game)
      ? await sql<StockItem[]>`SELECT item_id, difficulty, payload, '{}'::text[] AS tags, NULL AS seen_at FROM duel_pool WHERE game = ${game} AND enabled AND day_part IS NULL AND item_id > ${after} ORDER BY item_id LIMIT ${PAGE}`
      : await sql<StockItem[]>`SELECT item_id, difficulty, payload, tags, NULL AS seen_at FROM room_pool WHERE game = ${game} AND enabled AND NOT EXISTS (SELECT 1 FROM unnest(tags) t WHERE t LIKE 'day:%') AND item_id > ${after} ORDER BY item_id LIMIT ${PAGE}`;
    out.push(...page);
    if (page.length < PAGE) return out;
    after = page[page.length - 1]!.item_id;
  }
}

/** Football Treble's cards come from the bank: some hundreds of each label, dealt again and again. */
function someQuestions(game: RoomGameId): RoomPoolPick {
  const held = new Map<string, StockItem[]>();
  return async (wanted, tag, opts) => {
    for (const label of Object.keys(wanted)) if (!held.has(label)) held.set(label, (await pickFor(game)({ [label]: 400 }, undefined, { source: 'questions' })).map((i) => ({ ...i, tags: [] })));
    return memoryStock([...held.values()].flat(), Math.random).pick()(wanted, tag, { ...opts, source: 'pool' });
  };
}

/** The texts a player reads, where the game fills in languages that are not in the row itself. */
function asShown(game: RoomGameId, payload: Record<string, unknown>): unknown {
  if (game !== 'tenable') return payload;
  const texts = LOCALES.map((l) => [l, textIn(payload as never, l)] as const);
  const english = textIn(payload as never, 'en');
  // The game shows English where it has nothing else: that is a missing text.
  const of = (key: 'title' | 'note') => (english[key] ? Object.fromEntries(texts.filter(([l, t]) => l === 'en' || t[key] !== english[key]).map(([l, t]) => [l, t[key]])) : null);
  return { title: of('title'), note: of('note') };
}

function checkPiece(sheet: Sheet, game: RoomGameId, item: StockItem): void {
  const payload = item.payload as Record<string, unknown>;
  const piece = `${item.item_id}`;
  checkTexts(sheet, piece, asShown(game, payload), { names: new Set(['name', 'names']) });
  if (game !== 'zone_match') return;
  if (Array.isArray(payload.options)) {
    const at = payload.correctIndex;
    sheet.check(payload.options.length === 4 && typeof at === 'number' && at >= 0 && at < 4, 'bad_numbers', `${piece}, options`, `${payload.options.length} options, the right one is number ${String(at)}`);
    checkOptions(sheet, piece, payload.options as never);
  } else if (typeof payload.min === 'number') inRange(sheet, piece, payload as never);
}

function stockUnit(g: DealGame, ctx: PlayContext, load: () => Promise<StockItem[]>): Unit {
  return {
    day: null, id: g.game,
    async play(sheet) {
      const stock = await load();
      for (const item of stock) checkPiece(sheet, g.game, item);
      const trial = await tryDeals(g, stock, ctx.rand(`stock ${g.game}`), someQuestions(g.game));
      const { byLanguage, never, ...line } = trial;
      sheet.stock = line;
      const where = Object.entries(byLanguage).map(([l, n]) => `${l} ${n}`).join(', ');
      sheet.check(trial.failed === 0, 'missing', 'matches that cannot start', `${trial.failed} of ${trial.tries} deals gave no match (${where})`);
      sheet.check(never.length === 0, 'missing', 'pieces that are never dealt', `${never.length} of ${stock.length}: ${never.slice(0, 12).map((i) => i.item_id).join(', ')}`);
    },
  };
}

/** Where friends or the rules make a difference to what is dealt. */
const SPECIAL: Partial<Record<RoomGameId, Partial<DealGame>>> = {
  zone_match: { ms: 45_000 },
  shared_player: { options: SHARED_PLAYER_SCOPES.map((scope) => ({ scope })) },
  countdown: { leavesOut: (p) => outside(p.answer_groups, 8, 30) },
  career_path: { leavesOut: (p) => outside(p.clubs, 3, 10) },
};
const outside = (list: unknown, min: number, max: number): boolean => Array.isArray(list) && (list.length < min || list.length > max);

const DEAL_GAMES: readonly DealGame[] = [
  { game: 'zone_match', engine: currentRoomEngine('zone_match'), seats: 2, options: [null] },
  { game: 'codenames', engine: currentRoomEngine('codenames'), seats: 4, options: [null, ...LOCALES.map((lang) => ({ board: 'words', lang }))] },
  ...Object.values(ONLINE_GAMES).filter((g) => !ROOMS_LEFT_OUT.has(g.game)).map((g) => ({ game: g.game, engine: g.engine, seats: 2, options: [g.options] })),
  ...Object.values(ONLINE_TABLES).map((t) => ({ game: t.game, engine: t.engine, seats: t.seats, options: [t.options] })),
].map((g): DealGame => ({ ...g, ...SPECIAL[g.game as RoomGameId] }) as DealGame);

const held = new Map<RoomGameId, Promise<StockItem[]>>();
export const roomStock: GamePlayer = {
  id: 'room-stock', name: 'Stock of the online games', covers: ['football-codenames', 'codenames'],
  refresh: () => held.clear(),
  units: async (ctx) => DEAL_GAMES.map((g) => stockUnit(g, ctx, async () => {
    // One game at a time in memory: the second try finds it here, the next game takes its place.
    if (!held.has(g.game)) { held.clear(); held.set(g.game, readStock(g.game)); }
    return held.get(g.game)!.catch((error: unknown) => { held.clear(); throw error; });
  })),
};
