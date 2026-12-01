import { z } from 'zod';
import type { Tx } from './analytics-board.db.js';
import { eligible, type Ctx } from './analytics-board.sql.js';

export const personsQuerySchema = z.object({
  kind: z.enum(['member', 'guest', 'freecroco']).default('member'),
  search: z.string().trim().min(1).max(120).optional(),
  hideInternal: z.enum(['true', 'false']).default('true').transform((v) => v === 'true'),
  sort: z.enum(['newest', 'oldest']).default('newest'),
  limit: z.coerce.number().int().min(1).max(500).default(100),
  offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
});
export type PersonsQuery = z.infer<typeof personsQuerySchema>;

export const personsPageSchema = z.object({
  total: z.number(),
  persons: z.array(z.object({
    kind: z.enum(['member', 'guest', 'freecroco']),
    id: z.string(),
    name: z.string().nullable(),
    email: z.string().nullable(),
    country: z.string().nullable(),
    firstSeen: z.string(),
    /** Members and guests: the last Georgia day they started a game (YYYY-MM-DD). Freecroco: last launch time. */
    lastSeen: z.string().nullable(),
    lastSeenIsDay: z.boolean(),
  })),
});
export type PersonsPage = z.infer<typeof personsPageSchema>;

interface Row {
  id: string; name: string | null; email: string | null; country: string | null;
  first_seen: Date; last_seen: Date | string | null; total: number;
}

const like = (s: string) => `%${s.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

export const personsRepo = {
  async list(tx: Tx, q: PersonsQuery, ctx: Ctx): Promise<PersonsPage> {
    const dir = tx.unsafe(q.sort === 'oldest' ? 'ASC' : 'DESC');
    let rows: Row[];
    if (q.kind === 'member') {
      rows = await tx<Row[]>`
        SELECT u.id::text AS id, u.nickname AS name, u.email, u.country, u.created_at AS first_seen,
               -- includes days played as a guest before signing up (those rows may still carry the guest id)
               to_char(greatest(
                 (SELECT max(pd.day) FROM audience.player_days pd WHERE pd.ident = 'u:' || u.id::text),
                 (SELECT max(pd.day) FROM guest_journeys gj JOIN audience.player_days pd ON pd.ident = 'g:' || gj.guest_id::text
                   WHERE gj.linked_user_id = u.id)
               ), 'YYYY-MM-DD') AS last_seen,
               count(*) OVER ()::int AS total
          FROM users u
         WHERE NOT u.is_guest AND NOT u.is_ai AND NOT u.is_seed AND NOT u.is_deleted AND u.deleted_at IS NULL
           AND u.partner_slug IS NULL
           ${q.hideInternal ? tx`AND ${eligible(tx, 'u', ctx)}` : tx``}
           ${q.search ? tx`AND (u.email ILIKE ${like(q.search)} OR u.nickname ILIKE ${like(q.search)} OR u.id::text = ${q.search})` : tx``}
         ORDER BY u.created_at ${dir}, u.id
         LIMIT ${q.limit} OFFSET ${q.offset}`;
    } else if (q.kind === 'guest') {
      rows = await tx<Row[]>`
        SELECT gj.guest_id::text AS id, NULL AS name, NULL AS email, gj.country, gj.created_at AS first_seen,
               (SELECT to_char(max(pd.day), 'YYYY-MM-DD') FROM audience.player_days pd WHERE pd.ident = 'g:' || gj.guest_id::text) AS last_seen,
               count(*) OVER ()::int AS total
          FROM guest_journeys gj
         WHERE gj.linked_user_id IS NULL AND gj.first_play_at IS NOT NULL
           ${q.search ? tx`AND gj.guest_id::text ILIKE ${like(q.search)}` : tx``}
         ORDER BY gj.created_at ${dir}, gj.guest_id
         LIMIT ${q.limit} OFFSET ${q.offset}`;
    } else {
      rows = await tx<Row[]>`
        SELECT pp.id::text AS id, pp.display_name AS name, NULL AS email, u.country, pp.created_at AS first_seen,
               pp.last_seen_at AS last_seen, count(*) OVER ()::int AS total
          FROM partner_players pp
          LEFT JOIN users u ON u.id = pp.user_id
         WHERE pp.partner_slug = 'freecroco' AND pp.environment = 'production'
           ${q.search ? tx`AND (pp.display_name ILIKE ${like(q.search)} OR pp.id::text = ${q.search} OR pp.external_player_id = ${q.search})` : tx``}
         ORDER BY pp.created_at ${dir}, pp.id
         LIMIT ${q.limit} OFFSET ${q.offset}`;
    }
    const total = rows[0]?.total ?? (q.offset > 0 ? await this.count(tx, q, ctx) : 0);
    return {
      total,
      persons: rows.map((r) => ({
        kind: q.kind,
        id: r.id,
        name: r.name,
        email: r.email,
        country: r.country,
        firstSeen: new Date(r.first_seen).toISOString(),
        lastSeen: r.last_seen == null ? null : r.last_seen instanceof Date ? r.last_seen.toISOString() : String(r.last_seen),
        lastSeenIsDay: q.kind !== 'freecroco',
      })),
    };
  },

  /** Total when the page is past the end (the window count needs at least one row). */
  async count(tx: Tx, q: PersonsQuery, ctx: Ctx): Promise<number> {
    const page = await this.list(tx, { ...q, offset: 0, limit: 1 }, ctx);
    return page.total;
  },
};
