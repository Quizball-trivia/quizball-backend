/**
 * Kick Off release smoke test, with the game still paused (ROOM_GAMES_DISABLED): deals matches from the live pool the
 * way a room does (drafted and random), without creating one, and checks each pack (zone-match.pack-check.ts) and that
 * every dealt question is live in the pool under the category it was dealt for. Reads only. Prints counts only.
 *
 *   npx tsx scripts/zone-match-deal-check.ts [--deals 20]
 *
 * Exits 1 when any deal fails or any pack is wrong.
 */
import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { sql } from '../src/db/index.js';
import { roomRepo } from '../src/modules/room/room.repo.js';
import { ROOM_LOCALES } from '../src/modules/room/room.types.js';
import { zoneCategoryCatalog } from '../src/modules/room/games/zone-match/zone-match.categories.js';
import { ZONE_MATCH_DRAFT_VERSION, zoneMatchRoomEngine } from '../src/modules/room/games/zone-match/zone-match.room.js';
import { packFaults } from '../src/modules/room/games/zone-match/zone-match.pack-check.js';
import type { ZoneMatchContent } from '../src/modules/room/games/zone-match/zone-match.engine.js';

type I18n = Record<string, string | undefined>;
/** A text in every language we play in, for comparing: the same words in the same languages. */
const words = (t: unknown) => JSON.stringify(ROOM_LOCALES.map((l) => ((t ?? {}) as I18n)[l] ?? ''));

/**
 * Dealt questions that are not live in the pool, live under another kind or category than they were dealt as, or
 * dealt with other words or another answer than the pool holds (the right option, the number, its unit and decimals).
 */
async function poolFaults(pack: ZoneMatchContent, merged: { into: string; ids: string[] } | null): Promise<string[]> {
  const dealt = new Map<string, { tag: 'mcq' | 'stat'; categoryId: string | undefined; score: string }>([
    ...pack.mcqs.map((q) => [q.id, { tag: 'mcq' as const, categoryId: q.categoryId,
      score: JSON.stringify([words(q.prompt), words(q.options[q.correctIndex]), q.options.map(words).sort()]) }] as const),
    ...pack.numerics.map((q) => [q.id, { tag: 'stat' as const, categoryId: q.categoryId,
      score: JSON.stringify([words(q.prompt), q.value, words(q.unit), q.precision]) }] as const),
  ]);
  const rows = await sql<Array<{ item_id: string; enabled: boolean; tags: string[]; category: string | null; payload: Record<string, unknown> }>>`
    SELECT item_id, enabled, tags, payload->'category'->>'id' AS category, payload
    FROM room_pool WHERE game = 'zone_match' AND item_id = ANY(${[...dealt.keys()]})`;
  const found = new Map(rows.map((r) => [r.item_id, r]));
  const scoreOf = (tag: 'mcq' | 'stat', p: Record<string, unknown>) => {
    if (tag === 'stat') return JSON.stringify([words(p.prompt), p.value, words(p.unit), p.precision ?? 0]);
    const options = Array.isArray(p.options) ? p.options : [];
    return JSON.stringify([words(p.prompt), words(options[Number(p.correctIndex)]), options.map(words).sort()]);
  };
  const faults: string[] = [];
  for (const [id, want] of dealt) {
    const row = found.get(id);
    if (!row) faults.push('a dealt question not in the pool');
    else if (!row.enabled) faults.push('a dealt question that is switched off');
    else if (!row.tags.includes(want.tag)) faults.push('a dealt question of the wrong kind');
    // The World Cup's parts are asked under the one category they are shown as.
    else if ((row.category && merged?.ids.includes(row.category) ? merged.into : row.category) !== want.categoryId) faults.push('a dealt question under another category');
    else if (scoreOf(want.tag, row.payload) !== want.score) faults.push('a dealt question with other words or another answer than the pool');
  }
  return faults;
}

const i = process.argv.indexOf('--deals');
const deals = Math.max(1, Math.min(200, Number(i > 0 ? process.argv[i + 1] : 20) || 20));
const catalog = await zoneCategoryCatalog.get();
console.log({ draftable: catalog.categories.length, dealable: catalog.dealable?.length ?? 0, ready: catalog.ready, choosable: catalog.choosable });
let failed = 0;
for (const [mode, maxVersion] of [['draft', ZONE_MATCH_DRAFT_VERSION], ['random', ZONE_MATCH_DRAFT_VERSION - 1]] as const) {
  const faults = new Map<string, number>();
  const fault = (why: string) => faults.set(why, (faults.get(why) ?? 0) + 1);
  for (let n = 0; n < deals; n += 1) {
    const players = [randomUUID(), randomUUID()];
    const dealt = await zoneMatchRoomEngine.deal(
      (wanted, tag, opts) => roomRepo.pickPool('zone_match', opts?.history === false ? [] : players, wanted, tag ?? null, opts?.audience ?? null, opts?.categories ?? null, opts?.source ?? 'pool'),
      zoneMatchRoomEngine.parseOptions(null)!, 2,
      { locales: [...ROOM_LOCALES], unknownLocale: false, players: players.map((userId) => ({ userId, isGuest: false, isBot: false })), maxVersion },
    );
    if (!dealt) { fault('no deal (pool short)'); continue; }
    const pack = zoneMatchRoomEngine.parseContent(dealt.content);
    if (!pack) { fault('pack does not parse'); continue; }
    for (const why of [...packFaults(pack, mode), ...new Set(await poolFaults(pack, mode === 'draft' ? catalog.merged ?? null : null))]) fault(why);
  }
  console.log({ mode, deals, faults: Object.fromEntries(faults) });
  if (faults.size) failed += 1;
}
await sql.end({ timeout: 5 });
process.exit(failed ? 1 : 0);
