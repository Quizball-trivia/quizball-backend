import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * Opt-in, real PostgreSQL (a clone of `test` with every migration applied, incl. 20261206160000_season3_stickers):
 *   STICKERS_TEST_DATABASE_URL=postgresql://test:test@127.0.0.1:5432/quizball_room_test_stickers
 * Buying (coins, replay, country rule), opening, the Swap Desk, the first-win card and drops after finishes, Road and
 * rank-tier packs, under retries and concurrency. An invented 21-card album only.
 */
const db = await vi.hoisted(async () => {
  const { default: pg } = await import('postgres');
  const sql = pg(process.env.STICKERS_TEST_DATABASE_URL ?? 'postgresql://unused@127.0.0.1:1/unused', { max: 10, onnotice: () => undefined });
  return { sql };
});
vi.mock('../../src/db/index.js', () => ({
  get sql() {
    return db.sql;
  },
  withStatementTimeout: (run: (tx: unknown) => Promise<unknown>) => run(db.sql),
}));

const url = process.env.STICKERS_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@(127\.0\.0\.1|localhost):(5432|5436)\/quizball_room_test_stickers[a-z0-9_]*$/.test(url)) throw new Error('Isolated local stickers test database required');

const { stickersService, stickersAfterFinishInTx, setStickersEnabledForTests, STICKER_ALBUM } = await import('../../src/modules/stickers/stickers.service.js');
const { SWAP_COST, PACK_OFFERS, DROP_PITY, FIRST_WIN_REF } = await import('../../src/modules/stickers/stickers.rules.js');

const PAGES = ['TSA', 'TSB'];
const BASE = PAGES.flatMap((p) => Array.from({ length: 9 }, (_, i) => `${p.toLowerCase()}-${String(i + 1).padStart(2, '0')}`));
const SHINY = ['tsa-s1', 'tsb-s1'];
const EXTRA = 'tsx-01';

const newUser = async (opts: { coins?: number; country?: string | null } = {}) => {
  const id = randomUUID();
  await db.sql`INSERT INTO users (id, nickname, coins, country) VALUES (${id}, ${`st-${id.slice(0, 8)}`}, ${opts.coins ?? 0}, ${opts.country === undefined ? 'GE' : opts.country})`;
  return id;
};
const coinsOf = async (id: string) => (await db.sql<Array<{ coins: number }>>`SELECT coins FROM users WHERE id = ${id}`)[0]!.coins;
const copies = async (id: string) => new Map((await db.sql<Array<{ sticker_id: string; copies: number }>>`SELECT sticker_id, copies FROM user_stickers WHERE user_id = ${id}`).map((r) => [r.sticker_id, r.copies]));
const give = async (id: string, held: Record<string, number>) => {
  for (const [sticker, n] of Object.entries(held)) {
    await db.sql`INSERT INTO user_stickers (user_id, sticker_id, copies) VALUES (${id}, ${sticker}, ${n}) ON CONFLICT (user_id, sticker_id) DO UPDATE SET copies = EXCLUDED.copies`;
  }
};
const grants = (id: string, source?: string) =>
  source
    ? db.sql<Array<{ id: string; kind: string; source_ref: string; opened_at: Date | null; coins_spent: number }>>`SELECT id, kind, source_ref, opened_at, coins_spent FROM sticker_grants WHERE user_id = ${id} AND source = ${source} ORDER BY source_ref`
    : db.sql<Array<{ id: string; kind: string; source_ref: string; opened_at: Date | null; coins_spent: number }>>`SELECT id, kind, source_ref, opened_at, coins_spent FROM sticker_grants WHERE user_id = ${id} ORDER BY source_ref`;
const failure = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (error) {
    const e = error as { statusCode?: number; code?: string; details?: { reason?: string } };
    return { status: e.statusCode, code: e.code, reason: e.details?.reason };
  }
  throw new Error('expected a failure');
};
const finish = (userId: string, ref: string, good: boolean, localDay = '2026-12-07') =>
  db.sql.begin((tx) => stickersAfterFinishInTx(tx as never, userId, { source: 'test', ref, good, localDay }));
const buy = (userId: string, offer: 'one' | 'three', requestId = randomUUID(), country: string | null = 'GE') =>
  stickersService.buy(userId, offer, { requestId, requestCountry: async () => country });

describe.skipIf(!url)('Season 3 stickers on real Postgres', { timeout: 60_000 }, () => {
  let seasonId = 0;

  beforeAll(async () => {
    setStickersEnabledForTests(true);
    await db.sql`DELETE FROM sticker_defs WHERE album = ${STICKER_ALBUM} AND id NOT IN (SELECT sticker_id FROM user_stickers)`;
    const def = (id: string, page: string, slot: number, finish: string) => ({
      id, album: STICKER_ALBUM, code: `${page} ${slot}`, page_key: page, page_order: PAGES.indexOf(page) + 1, slot, finish,
      page_name: db.sql.json({ en: `Page ${page}` }), name: db.sql.json({ en: `Card ${id}` }), art: null, accent: null,
    });
    const rows = [
      ...BASE.map((id) => def(id, id.slice(0, 3).toUpperCase(), Number(id.slice(4)), 'base')),
      ...SHINY.map((id, i) => def(id, PAGES[i]!, 10, 'shiny')),
      def(EXTRA, 'TSX', 1, 'extra'),
    ];
    for (const r of rows) {
      await db.sql`
        INSERT INTO sticker_defs (id, album, code, page_key, page_order, slot, finish, page_name, name, art, accent)
        VALUES (${r.id}, ${r.album}, ${r.code}, ${r.page_key}, ${r.page_order}, ${r.slot}, ${r.finish}, ${r.page_name}, ${r.name}, ${r.art}, ${r.accent})
        ON CONFLICT (id) DO NOTHING`;
    }
    const [open] = await db.sql<Array<{ id: number; number: number }>>`SELECT id, number FROM seasons WHERE status = 'open'`;
    if (open && open.number !== STICKER_ALBUM) throw new Error(`This suite needs Season ${STICKER_ALBUM} open (found ${open.number})`);
    seasonId = open?.id ?? (await db.sql<Array<{ id: number }>>`INSERT INTO seasons (number, status, starts_at) VALUES (${STICKER_ALBUM}, 'open', now() - interval '1 day') RETURNING id`)[0]!.id;
  });

  afterAll(async () => {
    setStickersEnabledForTests(null);
    await db.sql.end();
  });

  describe('buying packs', () => {
    it('takes the coins once, gives unopened packs and logs the purchase; the same requestId replays', async () => {
      const u = await newUser({ coins: 1000 });
      const requestId = randomUUID();
      const first = await buy(u, 'one', requestId);
      expect(first.replayed).toBe(false);
      expect(first.packs).toHaveLength(1);
      expect(first.packs[0]).toMatchObject({ kind: 'pack', source: 'buy', opened: false });
      expect(await coinsOf(u)).toBe(1000 - PACK_OFFERS.one.coins);
      const again = await buy(u, 'one', requestId.toUpperCase());
      expect(again.replayed).toBe(true);
      expect(again.packs.map((p) => p.id)).toEqual(first.packs.map((p) => p.id));
      expect(await coinsOf(u)).toBe(1000 - PACK_OFFERS.one.coins);
      const [log] = await db.sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM store_transaction_logs WHERE user_id = ${u} AND reason = 'sticker_packs'`;
      expect(log!.n).toBe(1);
    });

    it('three packs for the bundle price; the album lists them as unopened', async () => {
      const u = await newUser({ coins: 1000 });
      await buy(u, 'three');
      expect(await coinsOf(u)).toBe(1000 - PACK_OFFERS.three.coins);
      const album = await stickersService.album(u);
      expect(album.unopened.filter((g) => g.source === 'buy')).toHaveLength(3);
      expect((await grants(u, 'buy')).reduce((sum, g) => sum + g.coins_spent, 0)).toBe(PACK_OFFERS.three.coins);
    });

    it('refuses without enough coins and charges nothing', async () => {
      const u = await newUser({ coins: PACK_OFFERS.one.coins - 1 });
      expect(await failure(buy(u, 'one'))).toMatchObject({ status: 400, code: 'not_enough_coins' });
      expect(await coinsOf(u)).toBe(PACK_OFFERS.one.coins - 1);
      expect(await grants(u)).toHaveLength(0);
    });

    it("follows Cup Draw's country rule: blocked account or request country, unknown country", async () => {
      const be = await newUser({ coins: 1000, country: 'BE' });
      expect(await failure(buy(be, 'one'))).toMatchObject({ status: 403, reason: 'country_blocked' });
      const viaNl = await newUser({ coins: 1000, country: 'GE' });
      expect(await failure(buy(viaNl, 'one', randomUUID(), 'NL'))).toMatchObject({ status: 403, reason: 'country_blocked' });
      const nowhere = await newUser({ coins: 1000, country: null });
      expect(await failure(buy(nowhere, 'one', randomUUID(), null))).toMatchObject({ status: 403, reason: 'country_unknown' });
      for (const u of [be, viaNl, nowhere]) expect(await coinsOf(u)).toBe(1000);
    });

    it('never takes coins while the album has fewer cards than a pack', async () => {
      const u = await newUser({ coins: 1000 });
      await db.sql`UPDATE sticker_defs SET is_active = false WHERE album = ${STICKER_ALBUM} AND id = ANY(${BASE.slice(3)}::text[] || ${SHINY}::text[])`;
      try {
        expect(await failure(buy(u, 'one'))).toMatchObject({ status: 409, code: 'item_unavailable' });
      } finally {
        await db.sql`UPDATE sticker_defs SET is_active = true WHERE album = ${STICKER_ALBUM}`;
      }
      expect(await coinsOf(u)).toBe(1000);
      expect(await grants(u)).toHaveLength(0);
    });

    it('a requestId used for one offer is refused for the other (409), with no second charge', async () => {
      const u = await newUser({ coins: 2000 });
      const requestId = randomUUID();
      await buy(u, 'one', requestId);
      expect(await failure(buy(u, 'three', requestId))).toMatchObject({ status: 409, code: 'request_id_reused' });
      expect(await coinsOf(u)).toBe(2000 - PACK_OFFERS.one.coins);
    });

    it('two taps at once with one requestId charge once', async () => {
      const u = await newUser({ coins: 1000 });
      const requestId = randomUUID();
      const results = await Promise.all([buy(u, 'one', requestId), buy(u, 'one', requestId)]);
      expect(results.filter((r) => !r.replayed)).toHaveLength(1);
      expect(await coinsOf(u)).toBe(1000 - PACK_OFFERS.one.coins);
      expect(await grants(u, 'buy')).toHaveLength(1);
    });
  });

  describe('opening a pack', () => {
    it('puts 5 different cards into the collection; opening again answers the same cards', async () => {
      const u = await newUser({ coins: 1000 });
      const [pack] = (await buy(u, 'one')).packs;
      const opened = await stickersService.openPack(u, pack!.id);
      const album = opened.stickers.filter((s) => s.finish !== 'extra');
      expect(album).toHaveLength(5);
      expect(new Set(album.map((s) => s.id)).size).toBe(5);
      expect(opened.grant.contents!.every((c) => c.isNew)).toBe(true);
      const held = await copies(u);
      expect([...held.values()].reduce((a, b) => a + b, 0)).toBe(opened.stickers.length);
      const view = await stickersService.album(u);
      expect(view.have).toBe(5);
      expect(view.unopened).toHaveLength(0);

      const again = await stickersService.openPack(u, pack!.id);
      expect(again.stickers.map((s) => s.id)).toEqual(opened.stickers.map((s) => s.id));
      expect(await copies(u)).toEqual(held);
    });

    it('a paid pack stays unopened (409) while the album has fewer than 5 cards, then opens in full', async () => {
      const u = await newUser({ coins: 1000 });
      const [pack] = (await buy(u, 'one')).packs;
      await db.sql`UPDATE sticker_defs SET is_active = false WHERE album = ${STICKER_ALBUM} AND id = ANY(${BASE.slice(3)}::text[] || ${SHINY}::text[])`;
      try {
        expect(await failure(stickersService.openPack(u, pack!.id))).toMatchObject({ status: 409, code: 'item_unavailable' });
      } finally {
        await db.sql`UPDATE sticker_defs SET is_active = true WHERE album = ${STICKER_ALBUM}`;
      }
      expect((await grants(u, 'buy'))[0]!.opened_at).toBeNull();
      expect((await stickersService.openPack(u, pack!.id)).stickers.filter((s) => s.finish !== 'extra')).toHaveLength(5);
    });

    it("another member's pack is not found", async () => {
      const owner = await newUser({ coins: 1000 });
      const other = await newUser();
      const [pack] = (await buy(owner, 'one')).packs;
      expect(await failure(stickersService.openPack(other, pack!.id))).toMatchObject({ status: 404 });
    });

    it('two opens at once add the cards once', async () => {
      const u = await newUser({ coins: 1000 });
      const [pack] = (await buy(u, 'one')).packs;
      const [a, b] = await Promise.all([stickersService.openPack(u, pack!.id), stickersService.openPack(u, pack!.id)]);
      expect(a.stickers.map((s) => s.id)).toEqual(b.stickers.map((s) => s.id));
      expect([...(await copies(u)).values()].reduce((x, y) => x + y, 0)).toBe(a.stickers.length);
    });

    it('only a pack opens: a loose card or a swap is not found', async () => {
      const u = await newUser();
      await finish(u, 'win', true);
      const [single] = await grants(u, 'drop');
      expect(await failure(stickersService.openPack(u, single!.id))).toMatchObject({ status: 404 });
    });

    it('two different packs opened at once: every card lands once, no Extra twice', async () => {
      const u = await newUser({ coins: 2000 });
      const { packs } = await buy(u, 'three');
      const opened = await Promise.all(packs.map((p) => stickersService.openPack(u, p.id)));
      const all = opened.flatMap((o) => o.stickers.map((s) => s.id));
      expect([...(await copies(u)).values()].reduce((a, b) => a + b, 0)).toBe(all.length);
      expect(all.filter((id) => id === EXTRA).length).toBeLessThanOrEqual(1);
      const isNew = opened.flatMap((o) => o.grant.contents!).filter((c) => c.isNew).map((c) => c.id);
      expect(new Set(isNew).size).toBe(isNew.length);
    });

    it('a duplicate is marked as not new and counts as a spare', async () => {
      const u = await newUser({ coins: 1000 });
      await give(u, Object.fromEntries(BASE.map((id) => [id, 1])));
      const [pack] = (await buy(u, 'one')).packs;
      const opened = await stickersService.openPack(u, pack!.id);
      const dupes = opened.grant.contents!.filter((c) => BASE.includes(c.id));
      expect(dupes.every((c) => !c.isNew)).toBe(true);
      expect((await stickersService.album(u)).spares).toBe(dupes.length);
    });
  });

  describe('Swap Desk', () => {
    it(`hands in ${SWAP_COST.base} spares, most-copied first, for any missing card; the same requestId does nothing twice`, async () => {
      const u = await newUser();
      await give(u, { 'tsa-01': 5, 'tsa-02': 4, 'tsa-03': 1 });
      const requestId = randomUUID();
      const out = await stickersService.swap(u, 'tsb-05', requestId);
      expect(out.sticker.id).toBe('tsb-05');
      expect(out.spent).toEqual({ 'tsa-01': 4, 'tsa-02': 3 });
      expect(Object.fromEntries(await copies(u))).toEqual({ 'tsa-01': 1, 'tsa-02': 1, 'tsa-03': 1, 'tsb-05': 1 });
      const again = await stickersService.swap(u, 'tsb-05', requestId);
      expect(again.spent).toEqual({ 'tsa-01': 4, 'tsa-02': 3 });
      expect((await copies(u)).get('tsb-05')).toBe(1);
      expect((await stickersService.album(u)).spares).toBe(0);
    });

    it(`a shiny costs ${SWAP_COST.shiny}; owned, Extra and short swaps are refused without a change`, async () => {
      const u = await newUser();
      await give(u, { 'tsa-01': SWAP_COST.base + 1, 'tsa-02': 1 });
      expect(await failure(stickersService.swap(u, 'tsa-s1', randomUUID()))).toMatchObject({ status: 400 });
      expect(await failure(stickersService.swap(u, 'tsa-02', randomUUID()))).toMatchObject({ status: 409 });
      expect(await failure(stickersService.swap(u, EXTRA, randomUUID()))).toMatchObject({ status: 400 });
      expect(await failure(stickersService.swap(u, 'nope', randomUUID()))).toMatchObject({ status: 400 });
      expect((await copies(u)).get('tsa-01')).toBe(SWAP_COST.base + 1);
      await give(u, { 'tsa-01': SWAP_COST.shiny + 1 });
      await stickersService.swap(u, 'tsa-s1', randomUUID());
      expect((await copies(u)).get('tsa-01')).toBe(1);
      expect((await copies(u)).get('tsa-s1')).toBe(1);
    });

    it('a requestId used for one swap is refused for another card (409); its own replay still answers', async () => {
      const u = await newUser();
      await give(u, { 'tsa-01': SWAP_COST.base * 2 + 1 });
      const requestId = randomUUID();
      await stickersService.swap(u, 'tsb-01', requestId);
      expect(await failure(stickersService.swap(u, 'tsb-02', requestId))).toMatchObject({ status: 409, code: 'request_id_reused' });
      expect((await stickersService.swap(u, 'tsb-01', requestId)).sticker.id).toBe('tsb-01');
      expect((await copies(u)).get('tsa-01')).toBe(SWAP_COST.base + 1);
      expect((await copies(u)).has('tsb-02')).toBe(false);
    });

    it('two swaps at once with spares for one: one goes through', async () => {
      const u = await newUser();
      await give(u, { 'tsa-01': SWAP_COST.base + 1 });
      const results = await Promise.allSettled([stickersService.swap(u, 'tsb-01', randomUUID()), stickersService.swap(u, 'tsb-02', randomUUID())]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect((await copies(u)).get('tsa-01')).toBe(1);
    });
  });

  describe('after a finish', () => {
    it('the first win brings one free card, once; a loss brings nothing', async () => {
      const u = await newUser();
      await finish(u, 'loss-1', false);
      expect(await grants(u)).toHaveLength(0);
      await finish(u, 'win-1', true);
      const [first] = await grants(u, 'drop');
      expect(first).toMatchObject({ kind: 'single', source_ref: FIRST_WIN_REF });
      expect(first!.opened_at).not.toBeNull();
      expect([...(await copies(u)).values()]).toEqual([1]);
      const unseen = await stickersService.recentUnseen(u);
      expect(unseen.grants.map((g) => g.detail)).toEqual([{ firstWin: 1 }]);
      await stickersService.markSeen(u, unseen.grants.map((g) => g.id));
      expect((await stickersService.recentUnseen(u)).grants).toHaveLength(0);
      const [state] = await db.sql<Array<{ dry: number; run: number; drops_today: number }>>`SELECT dry, run, drops_today FROM sticker_drop_state WHERE user_id = ${u}`;
      expect(state).toMatchObject({ dry: 0, run: 1, drops_today: 0 });
      await finish(u, 'win-2', true);
      expect((await grants(u, 'drop')).filter((g) => g.source_ref === FIRST_WIN_REF)).toHaveLength(1);
    });

    it(`a dry run of ${DROP_PITY} good results ends with a card; two a day at most`, async () => {
      const u = await newUser();
      await db.sql`INSERT INTO sticker_grants (user_id, album, kind, source, source_ref, contents, opened_at) VALUES (${u}, ${STICKER_ALBUM}, 'single', 'drop', ${FIRST_WIN_REF}, '[]'::jsonb, now())`;
      await db.sql`INSERT INTO sticker_drop_state (user_id, dry, run, local_day, drops_today) VALUES (${u}, ${DROP_PITY - 1}, 0, '2026-12-07', 0)`;
      await finish(u, 'pity', true);
      expect((await grants(u, 'drop')).map((g) => g.source_ref)).toContain('test:pity');
      const [state] = await db.sql<Array<{ dry: number; drops_today: number }>>`SELECT dry, drops_today FROM sticker_drop_state WHERE user_id = ${u}`;
      expect(state).toMatchObject({ dry: 0, drops_today: 1 });

      await db.sql`UPDATE sticker_drop_state SET dry = ${DROP_PITY - 1}, drops_today = 2 WHERE user_id = ${u}`;
      await finish(u, 'capped', true);
      expect((await grants(u, 'drop')).map((g) => g.source_ref)).not.toContain('test:capped');
      await db.sql`UPDATE sticker_drop_state SET dry = ${DROP_PITY - 1} WHERE user_id = ${u}`;
      await finish(u, 'next-day', true, '2026-12-08');
      expect((await grants(u, 'drop')).map((g) => g.source_ref)).toContain('test:next-day');
    });

    it("a finish settled late for an earlier day neither drops nor reopens today's quota", async () => {
      const u = await newUser();
      await db.sql`INSERT INTO sticker_grants (user_id, album, kind, source, source_ref, contents, opened_at) VALUES (${u}, ${STICKER_ALBUM}, 'single', 'drop', ${FIRST_WIN_REF}, '[]'::jsonb, now())`;
      await db.sql`INSERT INTO sticker_drop_state (user_id, dry, run, local_day, drops_today) VALUES (${u}, ${DROP_PITY - 1}, 2, '2026-12-08', 2)`;
      await finish(u, 'late', true, '2026-12-07');
      expect((await grants(u, 'drop')).map((g) => g.source_ref)).not.toContain('test:late');
      const [state] = await db.sql<Array<{ local_day: string; drops_today: number; dry: number }>>`SELECT to_char(local_day, 'YYYY-MM-DD') AS local_day, drops_today, dry FROM sticker_drop_state WHERE user_id = ${u}`;
      expect(state).toEqual({ local_day: '2026-12-08', drops_today: 2, dry: DROP_PITY - 1 });
    });

    it('a finish holding the wallet lock (Draft) and an album read at once both finish: no deadlock', async () => {
      const u = await newUser();
      await db.sql`INSERT INTO season_road_progress (user_id, season_id, xp, level) VALUES (${u}, ${seasonId}, 0, 8)`;
      const held = db.sql.begin(async (tx) => {
        await tx`SELECT id FROM users WHERE id = ${u} FOR UPDATE`;
        await new Promise((r) => setTimeout(r, 150));
        await stickersAfterFinishInTx(tx as never, u, { source: 'test', ref: 'draft', good: true, localDay: '2026-12-07' });
      });
      await new Promise((r) => setTimeout(r, 40));
      const reads = Promise.all([stickersService.album(u), stickersService.recentUnseen(u)]);
      await Promise.all([held, reads]);
      expect(await grants(u, 'road')).toHaveLength(4);
      expect((await grants(u, 'drop')).map((g) => g.source_ref)).toContain(FIRST_WIN_REF);
    });

    it('does nothing while stickers are off', async () => {
      const u = await newUser();
      setStickersEnabledForTests(false);
      try {
        await finish(u, 'off', true);
        expect(await failure(stickersService.album(u))).toMatchObject({ status: 404 });
        expect(await failure(buy(u, 'one'))).toMatchObject({ status: 404 });
      } finally {
        setStickersEnabledForTests(true);
      }
      expect(await grants(u)).toHaveLength(0);
    });
  });

  describe('packs earned from progress', () => {
    it('a Road pack every 2 levels, once each', async () => {
      const u = await newUser();
      await db.sql`INSERT INTO season_road_progress (user_id, season_id, xp, level) VALUES (${u}, ${seasonId}, 0, 6)`;
      await stickersService.album(u);
      await stickersService.album(u);
      const road = await grants(u, 'road');
      expect(road.map((g) => g.source_ref.replace(/^S\d+:/, ''))).toEqual(['L2', 'L4', 'L6']);
      expect((await stickersService.album(u)).unopened.map((g) => g.detail.level)).toEqual([2, 4, 6]);
    });

    it('rank-tier packs stop at 12 a season, even with syncs at once', async () => {
      const u = await newUser();
      for (const game of ['test_game_a', 'test_game_b']) {
        await db.sql`
          INSERT INTO game_ratings (subject_kind, subject_id, game_key, season_id, rp, placement_played, games, peak_rp)
          VALUES ('user', ${u}, ${game}, ${seasonId}, 2400, 3, 3, 2400)`;
        await db.sql`
          INSERT INTO rating_changes (source, match_id, seat_user_id, rated_user_id, subject_kind, game_key, season_id, result, old_mmr, new_mmr,
                                      old_rp, new_rp, delta_rp, opponent_kind, opponent_mmr, formula_version, event_at, placement_game_no)
          VALUES ('test', ${randomUUID()}, ${u}, ${u}, 'user', ${game}, ${seasonId}, 'win', 1000, 1000, 0, 0, 0, 'bot', 1000, 1, now(), 3)`;
      }
      await Promise.all([stickersService.album(u), stickersService.album(u), stickersService.recentUnseen(u), stickersService.album(u)]);
      expect(await grants(u, 'tier')).toHaveLength(12);
    });
  });
});
