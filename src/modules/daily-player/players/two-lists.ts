import { sql } from '../../../db/index.js';
import type { SharedPlayerItem } from '../../room/games/shared-player/shared-player.engine.js';
import type { GamePlayer, PlayContext, Sheet, Unit } from '../daily-player.sheet.js';

// One footballer, two games: Played for Both and Tic Tac Toe keep their own lists of who played for a club. A right man
// taken off one of them, or a wrong one put on, cannot be seen inside that game: its judge reads the same list.

/**
 * Below this fame the lists may differ for a while. A man Tic Tac Toe has at both clubs is proven there match by match, so
 * his absence here counts early; the other way round Tic Tac Toe may only be waiting for its proof.
 */
const ONLY_THERE_FROM = 15;
const ONLY_HERE_FROM = 40;

/** Club names as the two games key them: "club:inter-milan", "club-santos", "inter-milan". */
export const clubKey = (ref: string): string => ref.replace(/^club[:-]/, '');

export interface PairLists { id: string; a: string; b: string; accepted: readonly string[] }
export interface Disagreement { pid: string; pair: string; how: 'only here' | 'only there' }

/** `clubs`: the footballers of each club in Tic Tac Toe; `fame`: how well known the footballers worth comparing are. */
export function disagreements(pair: PairLists, clubs: ReadonlyMap<string, ReadonlySet<string>>, fame: ReadonlyMap<string, number>): Disagreement[] | null {
  const a = clubs.get(pair.a);
  const b = clubs.get(pair.b);
  if (!a || !b) return null;
  // A man without any club there stands in Tic Tac Toe under another record: nothing to compare.
  const knownThere = (pid: string) => [...clubs.values()].some((men) => men.has(pid));
  const here = new Set(pair.accepted);
  return [
    ...pair.accepted.filter((pid) => (fame.get(pid) ?? 0) >= ONLY_HERE_FROM && !(a.has(pid) && b.has(pid)) && knownThere(pid)).map((pid) => ({ pid, pair: pair.id, how: 'only here' as const })),
    ...[...a].filter((pid) => b.has(pid) && (fame.get(pid) ?? 0) >= ONLY_THERE_FROM && !here.has(pid)).map((pid) => ({ pid, pair: pair.id, how: 'only there' as const })),
  ];
}

interface Lists { clubs: Map<string, Set<string>>; names: Map<string, string>; fame: Map<string, number> }
async function readLists(release: string, womensSide: ReadonlySet<string>): Promise<Lists> {
  const rows = await sql<Array<{ ref: string; pid: string }>>`
    SELECT d.entity_ref AS ref, p.pid FROM football_grid_judge_versions v
      JOIN football_grid_criterion_players cp ON cp.judge_version_id = v.id
      JOIN football_grid_criterion_definitions d ON d.id = cp.definition_id AND d.family = 'club'
      JOIN wordgame_players p ON p.release_id = ${release} AND p.pid = cp.football_player_id::text AND p.fame >= ${ONLY_THERE_FROM}
     WHERE v.status = 'active'`;
  const clubs = new Map<string, Set<string>>();
  for (const { ref, pid } of rows) { const key = clubKey(ref); const list = clubs.get(key); if (list) list.add(pid); else clubs.set(key, new Set([pid])); }
  const known = await sql<Array<{ pid: string; name: string; fame: number }>>`SELECT pid, name, fame FROM wordgame_players WHERE release_id = ${release} AND (fame >= ${ONLY_THERE_FROM} OR pid = ANY(${[...womensSide]}))`;
  return { clubs, names: new Map(known.map((r) => [r.pid, r.name])), fame: new Map(known.map((r) => [r.pid, r.fame])) };
}

/** Every footballer of a women's side whom a pair accepts, as the page names her. */
export const fromWomensSide = (pair: SharedPlayerItem, womensSide: ReadonlySet<string>, names: ReadonlyMap<string, string>): string[] =>
  pair.accepted.filter((pid) => womensSide.has(pid)).map((pid) => `${pair.a.label.en} and ${pair.b.label.en}: ${names.get(pid) ?? pid}`);

export function twoLists(): GamePlayer {
  const lists = new Map<string, Promise<Lists>>();
  const listsOf = (release: string, ctx: PlayContext) => { let found = lists.get(release); if (!found) lists.set(release, found = readLists(release, ctx.womensSide)); return found; };
  const compare = async (sheet: Sheet, pair: SharedPlayerItem, ctx: PlayContext): Promise<boolean> => {
    const { clubs, names, fame } = await listsOf(pair.release, ctx);
    const found = disagreements({ id: pair.id, a: pair.a.key, b: pair.b.key, accepted: pair.accepted }, clubs, fame);
    if (!found) { sheet.note('pairs with a club Tic Tac Toe does not have'); return false; }
    sheet.ok();
    const title = `${pair.a.label.en} and ${pair.b.label.en}`;
    for (const d of found) if (!ctx.womensSide.has(d.pid)) sheet.check(false, 'lists_disagree', `${title}: ${names.get(d.pid)}`, d.how === 'only here' ? 'right in Played for Both, not on both club lists of Tic Tac Toe' : 'on both club lists of Tic Tac Toe, refused in Played for Both');
    return true;
  };
  const tellWomensSide = async (sheet: Sheet, pairs: readonly SharedPlayerItem[], ctx: PlayContext) => {
    for (const pair of pairs) for (const told of fromWomensSide(pair, ctx.womensSide, (await listsOf(pair.release, ctx)).names)) sheet.undecided.add(told);
  };
  const compareAll = async (sheet: Sheet, pairs: readonly SharedPlayerItem[], ctx: PlayContext) => {
    let compared = 0;
    for (const pair of pairs) if (await compare(sheet, pair, ctx)) compared += 1;
    sheet.check(compared > 0, 'missing', 'the two lists', `none of ${pairs.length} pairs could be compared`);
  };
  return {
    id: 'two-lists', name: 'Played for Both against Tic Tac Toe', covers: [],
    refresh: () => lists.clear(),
    async units(ctx: PlayContext): Promise<Unit[]> {
      const days = await sql<Array<{ day: string; pairs: SharedPlayerItem[] | { pairs: SharedPlayerItem[] } }>>`SELECT day::text AS day, pairs FROM shared_player_days WHERE day BETWEEN ${ctx.today} AND ${ctx.until} ORDER BY day`;
      const stock = await sql<Array<{ payload: SharedPlayerItem }>>`SELECT payload FROM room_pool WHERE game = 'shared_player' AND enabled ORDER BY md5(item_id || ${ctx.today}) LIMIT ${ctx.sample * 5}`;
      // All of them, not only today's picks: their number says how much hangs on the decision.
      const womens = await sql<Array<{ payload: SharedPlayerItem }>>`SELECT payload FROM room_pool WHERE game = 'shared_player' AND enabled AND payload->'accepted' ?| ${[...ctx.womensSide]}::text[] ORDER BY item_id`;
      const play = async (sheet: Sheet, compared: readonly SharedPlayerItem[], told: readonly SharedPlayerItem[]) => { await tellWomensSide(sheet, told, ctx); await compareAll(sheet, compared, ctx); };
      return [
        ...days.map((d): Unit => { const pairs = Array.isArray(d.pairs) ? d.pairs : d.pairs.pairs; return { day: d.day, id: 'pairs', play: (sheet) => play(sheet, pairs, pairs) }; }),
        { day: null, id: 'friends and online', play: (sheet) => play(sheet, stock.map((s) => s.payload), womens.map((s) => s.payload)) },
      ];
    },
  };
}
