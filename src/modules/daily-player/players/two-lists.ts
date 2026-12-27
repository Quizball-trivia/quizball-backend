import { sql } from '../../../db/index.js';
import type { SharedPlayerItem } from '../../room/games/shared-player/shared-player.engine.js';
import type { GamePlayer, PlayContext, Sheet, Unit } from '../daily-player.sheet.js';

// One footballer, two games: Played for Both and Tic Tac Toe keep their own lists of who played for a club. A right man
// taken off one of them, or a wrong one put on, cannot be seen inside that game: its judge reads the same list.

/** Below this fame the two lists may differ for a while: new footballers reach one of them first. */
const KNOWN_TO_MANY = 60;

/** Club names as the two games key them: "club:inter-milan", "club-santos", "inter-milan". */
export const clubKey = (ref: string): string => ref.replace(/^club[:-]/, '');

export interface PairLists { id: string; a: string; b: string; accepted: readonly string[] }
export interface Disagreement { pid: string; pair: string; how: 'only here' | 'only there' }

/** `clubs`: the well-known footballers of each club in Tic Tac Toe; `known`: the footballers worth comparing. */
export function disagreements(pair: PairLists, clubs: ReadonlyMap<string, ReadonlySet<string>>, known: ReadonlySet<string>): Disagreement[] | null {
  const a = clubs.get(pair.a);
  const b = clubs.get(pair.b);
  if (!a || !b) return null;
  const here = new Set(pair.accepted.filter((pid) => known.has(pid)));
  const there = new Set([...a].filter((pid) => b.has(pid) && known.has(pid)));
  return [
    ...[...here].filter((pid) => !there.has(pid)).map((pid) => ({ pid, pair: pair.id, how: 'only here' as const })),
    ...[...there].filter((pid) => !here.has(pid)).map((pid) => ({ pid, pair: pair.id, how: 'only there' as const })),
  ];
}

interface Lists { clubs: Map<string, Set<string>>; names: Map<string, string> }
async function readLists(release: string): Promise<Lists> {
  const rows = await sql<Array<{ ref: string; pid: string; name: string }>>`
    SELECT d.entity_ref AS ref, p.pid, p.name FROM football_grid_judge_versions v
      JOIN football_grid_criterion_players cp ON cp.judge_version_id = v.id
      JOIN football_grid_criterion_definitions d ON d.id = cp.definition_id AND d.family = 'club'
      JOIN wordgame_players p ON p.release_id = ${release} AND p.pid = cp.football_player_id::text AND p.fame >= ${KNOWN_TO_MANY}
     WHERE v.status = 'active'`;
  const clubs = new Map<string, Set<string>>();
  for (const { ref, pid } of rows) { const key = clubKey(ref); const list = clubs.get(key); if (list) list.add(pid); else clubs.set(key, new Set([pid])); }
  const known = await sql<Array<{ pid: string; name: string }>>`SELECT pid, name FROM wordgame_players WHERE release_id = ${release} AND fame >= ${KNOWN_TO_MANY}`;
  return { clubs, names: new Map(known.map((r) => [r.pid, r.name])) };
}

export function twoLists(): GamePlayer {
  const lists = new Map<string, Promise<Lists>>();
  const listsOf = (release: string) => { let found = lists.get(release); if (!found) lists.set(release, found = readLists(release)); return found; };
  const compare = async (sheet: Sheet, pair: SharedPlayerItem) => {
    const { clubs, names } = await listsOf(pair.release);
    const found = disagreements({ id: pair.id, a: pair.a.key, b: pair.b.key, accepted: pair.accepted }, clubs, new Set(names.keys()));
    if (!found) { sheet.note('pairs with a club Tic Tac Toe does not have'); return; }
    sheet.ok();
    const title = `${pair.a.label.en} and ${pair.b.label.en}`;
    for (const d of found) sheet.check(false, 'lists_disagree', `${title}: ${names.get(d.pid)}`, d.how === 'only here' ? 'right in Played for Both, not on both club lists of Tic Tac Toe' : 'on both club lists of Tic Tac Toe, refused in Played for Both');
  };
  return {
    id: 'two-lists', name: 'Played for Both against Tic Tac Toe', covers: [],
    refresh: () => lists.clear(),
    async units(ctx: PlayContext): Promise<Unit[]> {
      const days = await sql<Array<{ day: string; pairs: SharedPlayerItem[] | { pairs: SharedPlayerItem[] } }>>`SELECT day::text AS day, pairs FROM shared_player_days WHERE day BETWEEN ${ctx.today} AND ${ctx.until} ORDER BY day`;
      const stock = await sql<Array<{ payload: SharedPlayerItem }>>`SELECT payload FROM room_pool WHERE game = 'shared_player' AND enabled ORDER BY md5(item_id || ${ctx.today}) LIMIT ${ctx.sample * 5}`;
      return [
        ...days.map((d): Unit => ({ day: d.day, id: 'pairs', async play(sheet) { for (const pair of Array.isArray(d.pairs) ? d.pairs : d.pairs.pairs) await compare(sheet, pair); } })),
        { day: null, id: 'friends and online', async play(sheet) { for (const { payload } of stock) await compare(sheet, payload); } },
      ];
    },
  };
}
