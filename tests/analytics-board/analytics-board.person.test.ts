import { describe, expect, it } from 'vitest';
import { personEventsQuerySchema, personParamsSchema, personRepo } from '../../src/modules/analytics-board/analytics-board.person.js';

// A tagged-template fake: answers every query with the rows the test gives it, and records the SQL.
function fakeTx(answer: (text: string) => unknown[]) {
  const queries: string[] = [];
  const tx = ((strings: TemplateStringsArray, ..._values: unknown[]) => {
    const text = strings.join('?').replace(/\s+/g, ' ').trim();
    queries.push(text);
    return Promise.resolve(answer(text));
  }) as unknown as Parameters<typeof personRepo.detail>[0];
  (tx as unknown as { unsafe: (s: string) => string }).unsafe = (s: string) => s;
  return { tx, queries };
}

describe('person page inputs', () => {
  it('accepts registered and guest uuids only', () => {
    expect(personParamsSchema.safeParse({ kind: 'registered', id: '00000000-0000-4000-8000-000000000001' }).success).toBe(true);
    expect(personParamsSchema.safeParse({ kind: 'guest', id: '00000000-0000-4000-8000-000000000001' }).success).toBe(true);
    expect(personParamsSchema.safeParse({ kind: 'member', id: '00000000-0000-4000-8000-000000000001' }).success).toBe(false);
    expect(personParamsSchema.safeParse({ kind: 'registered', id: "x' OR 1=1" }).success).toBe(false);
    // Rollup keys are built from the id, and stored ids are lowercase.
    expect(personParamsSchema.parse({ kind: 'registered', id: '00000000-0000-4000-8000-0000000000AA' }).id).toBe(MEMBER);
  });
});

const MEMBER = '00000000-0000-4000-8000-0000000000aa';
const GUEST = '00000000-0000-4000-8000-0000000000bb';

describe('personRepo', () => {
  it('reads a guest\'s events only through their guest accounts', async () => {
    const none = fakeTx((t) => (t.includes('to_regclass') ? [{ ok: true }]
      : t.includes('FROM guest_journeys WHERE guest_id') ? [{ guest_id: GUEST, guest_user_id: null }] : []));
    expect(await personRepo.events(none.tx, { kind: 'guest', id: GUEST }, { limit: 10 })).toEqual({ events: [], nextBefore: null, tracked: true });
    expect(none.queries.some((q) => q.includes('FROM analytics.events e'))).toBe(false);

    // A friend-lobby guest has a users row through the guest identity before any member link.
    const lobby = fakeTx((t) => (t.includes('to_regclass') ? [{ ok: true }]
      : t.includes('FROM guest_journeys WHERE guest_id') ? [{ guest_id: GUEST, guest_user_id: null }]
      : t.includes("provider = 'guest'") ? [{ user_id: MEMBER }] : []));
    await personRepo.events(lobby.tx, { kind: 'guest', id: GUEST }, { limit: 10 });
    expect(lobby.queries.filter((q) => q.includes('FROM analytics.events e'))).toHaveLength(1);
    expect(lobby.queries).toContain('e.user_id = ?::uuid ?');
    expect(lobby.queries).toContain("AND e.source = 'server'");
    // A retired guest (identity cleaned up after 45 idle days) is still found through audience.guest_accounts.
    expect(lobby.queries.some((q) => q.includes('FROM audience.guest_accounts WHERE guest_id = ANY'))).toBe(true);
    expect(lobby.queries.some((q) => q.includes('e.distinct_id = ?'))).toBe(false);
  });

  it('keeps browsers another account also signed in from out of the history', async () => {
    const { tx, queries } = fakeTx((t) => (t.includes('to_regclass') ? [{ ok: true }]
      : t.includes('FROM users WHERE id') ? [{ id: MEMBER }] : []));
    await personRepo.events(tx, { kind: 'registered', id: MEMBER }, { limit: 10 });
    const browsers = queries.find((q) => q.includes("event = '$identify'"))!;
    expect(browsers).toContain('o.user_id IS DISTINCT FROM');
    expect(browsers).toContain('FROM users u WHERE u.id');
    // Bots, guests, seeds, partners and deleted accounts are not members.
    expect(queries.find((q) => q.includes('FROM users WHERE id'))).toContain('NOT is_guest AND NOT is_ai');
  });

  it('pages by (timestamp, id, source) and returns a cursor only when more rows exist', async () => {
    const row = (n: number, source: 'web' | 'server' = 'web') => ({ id: `00000000-0000-4000-8000-00000000000${n}`,
      ts: new Date(Date.UTC(2026, 10, 30, 12, 0, 0)), ts_text: '2026-11-30 12:00:00.123456+00', event: '$pageview', source,
      path: '/en', host: 'quizball.io', country: 'GE', browser: 'Chrome', os: 'iOS', device_type: 'Mobile', props: {} });
    // The database answers the merged page: first call the newest rows, the continuation only rows after the cursor,
    // including a web and a server row that share the timestamp and the id.
    let merged = 0;
    const { tx, queries } = fakeTx((t) => {
      if (t.includes('to_regclass')) return [{ ok: true }];
      if (t.includes('FROM users WHERE id')) return [{ id: MEMBER }];
      if (!t.includes('ORDER BY ts DESC, id DESC, source DESC')) return [];
      merged += 1;
      return merged === 1 ? [row(3), row(2), row(1)] : [row(1, 'web'), row(1, 'server')];
    });
    const page = await personRepo.events(tx, { kind: 'registered', id: MEMBER }, { limit: 2 });
    expect(page!.events.map((e) => e.id.slice(-1))).toEqual(['3', '2']);
    expect(page!.nextBefore).toBe('2026-11-30 12:00:00.123456+00|00000000-0000-4000-8000-000000000002|web');
    expect(personEventsQuerySchema.safeParse({ before: page!.nextBefore }).success).toBe(true);

    const next = await personRepo.events(tx, { kind: 'registered', id: MEMBER }, { limit: 2, before: page!.nextBefore! });
    expect(queries.some((q) => q.includes('(e.ts, e.id, e.source) < (?::timestamptz, ?::uuid, ?::text)'))).toBe(true);
    expect(next!.events.map((e) => `${e.id.slice(-1)}:${e.source}`)).toEqual(['1:web', '1:server']);
    expect(next!.nextBefore).toBeNull();
    // Each identity is its own indexed scan; never an OR across user_id and distinct_id.
    expect(queries.some((q) => /user_id = \? OR distinct_id/.test(q))).toBe(false);
  });
});
