import type { Sql } from 'postgres';
import { z } from 'zod';
import { logger } from '../../../../core/logger.js';
import { joined, SAME_MAN_VERSION } from '../../../footballers/footballers.same-man.js';
import type { SharedPlayerItem } from './shared-player.engine.js';

// Played for Both with official matches of the men's first team only (owner, 2 January 2027). Two lists, both checked outside
// and kept in the database (shared-player.appearances):
//   out    a man at one club: only youth, reserves or friendlies there. A missing league match proves nothing about the cups,
//          so only what the career audit checked man by man is in it.
//   women  refused at every club. Nobody whom a match record shows in an official men's match is refused by it: these are in `men`.

const SWITCH = 'days.shared-player.official';
const EVIDENCE = 'shared-player.appearances';
const evidence = z.object({
  out: z.array(z.object({ club: z.string(), ids: z.array(z.string()).min(1), reason: z.enum(['youth-or-reserve', 'friendly', 'zero-official']) })),
  women: z.array(z.string()),
  men: z.array(z.string()).default([]),
});
type Evidence = z.infer<typeof evidence>;
type Pair = Pick<SharedPlayerItem, 'a' | 'b' | 'accepted'>;
type Ids = ReadonlyArray<readonly string[]>;

/** Pure. `same`: the ids of one man, for everyone who has several. `records`: a footballer's own record and Wikidata id. */
export function officialRule(input: z.input<typeof evidence>, same: Ids = [], records: Ids = []) {
  const spread = (groups: Ids) => {
    const idsOf = new Map(joined(groups).flatMap((ids) => ids.map((id) => [id, ids] as const)));
    return (ids: readonly string[]) => ids.flatMap((id) => idsOf.get(id) ?? [id]);
  };
  const [all, own] = [spread([...same, ...records]), spread(records)];
  const men = new Set(all(input.men ?? []));
  // By her own record only: a wrong link to a namesake would cost a man his answer.
  const women = new Set(own(input.women).filter((id) => !men.has(id)));
  const excluded = new Set(input.out.flatMap((x) => all(x.ids).map((id) => `${x.club}|${id}`)));
  const refuses = (club: string, id: string) => women.has(id) || excluded.has(`${club}|${id}`);
  const refused = (p: Pair) => p.accepted.flatMap((id) => [p.a, p.b].filter((c) => refuses(c.key, id)).map((club) => ({ id, club, woman: women.has(id) })));
  return { refuses, refused, wrong: (p: Pair) => refused(p).length > 0 };
}

const readEvidence = async (tx: Sql): Promise<Evidence | null> => {
  const [row] = await tx`SELECT value FROM harness.policies WHERE key = ${EVIDENCE}`;
  return evidence.safeParse(row?.value).data ?? null;
};
/** Whether the switch may go on: without what was checked it would do nothing. */
export const officialReady = async (tx: Sql): Promise<boolean> => (await readEvidence(tx)) !== null;

/** Null: switched off, or nothing was checked that could be used. Then everybody counts as before. */
export async function officialPairs(tx: Sql) {
  // Standalone word-game installations can predate HQ.
  const [hq] = await tx`SELECT to_regclass('harness.policies') IS NOT NULL AS present`;
  if (!hq?.present) return null;
  const [on] = await tx`SELECT FROM harness.policies WHERE key = ${SWITCH} AND value = 'true'::jsonb`;
  if (!on) return null;
  const input = await readEvidence(tx);
  if (!input) {
    logger.warn(`${SWITCH} is on, but ${EVIDENCE} is missing or cannot be read: nobody is left out`);
    return null;
  }
  const same = await tx<Array<{ pid: string; same_as: string }>>`SELECT pid, same_as FROM footballer_same_man WHERE version = ${SAME_MAN_VERSION}`;
  const groups = [...input.out.map((x) => x.ids), ...same.map((s) => [s.pid, s.same_as])];
  const ids = [...new Set([...groups.flat(), ...input.women, ...input.men])];
  const records = await tx<Array<{ id: string; wd: string }>>`
    SELECT id::text AS id, 'wd:' || wikidata_id AS wd FROM football_players
     WHERE wikidata_id IS NOT NULL AND (wikidata_id = ANY(${tx.array(ids.filter((id) => id.startsWith('wd:')).map((id) => id.slice(3)))}::text[])
        OR id = ANY(${tx.array(ids.filter((id) => /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)))}::uuid[]))`;
  return officialRule(input, groups, records.map((r) => [r.id, r.wd]));
}

/** What may be added to the list of a pair; who does not count there is said and left out. */
export async function officialAdds(tx: Sql, pair: Pick<Pair, 'a' | 'b'>, added: readonly string[]): Promise<string[]> {
  const rule = await officialPairs(tx);
  const out = new Set(rule?.refused({ ...pair, accepted: [...added] }).map((x) => x.id));
  if (out.size) logger.info({ ids: [...out], clubs: [pair.a.key, pair.b.key] }, 'Played for Both: not added, no official match for the men’s first team is known at one of the clubs');
  return added.filter((id) => !out.has(id));
}

/** For the scripts that load pairs. */
export async function checkPairs(tx: Sql, pairs: readonly Pair[]): Promise<void> {
  const rule = await officialPairs(tx);
  if (rule && pairs.some(rule.wrong)) throw new Error('Played for Both needs an official match for the men’s first team at each club');
}
