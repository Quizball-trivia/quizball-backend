import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import '../setup.js';

/**
 * HQ's Auction runway on real Postgres counts what the dealer can deal, in every language Auction offers. Invented players.
 *   CONTENT_CARE_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/quizball_room_test_care
 */
const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres> }));
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; } }));
const url = process.env.CONTENT_CARE_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436)\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local room test database required');
// The repo builds its SQL pieces when it is imported: the client has to exist first.
if (url) db.sql = postgres(url, { max: 2, onnotice: () => undefined });
const { auctionContentRepo, AUCTION_CONTENT_LOCALES } = url
  ? await import('../../src/modules/auction/auction-content.repo.js')
  : { auctionContentRepo: null as never, AUCTION_CONTENT_LOCALES: [] as const };

const PLAYERS = { everywhere: 'aaaaaaaa-0000-4000-8000-0000000000a1', noArabic: 'aaaaaaaa-0000-4000-8000-0000000000a2', fewSeasons: 'aaaaaaaa-0000-4000-8000-0000000000a3' };
const ids = Object.values(PLAYERS);

describe.skipIf(!url)('the Auction runway on real Postgres', () => {
  const clean = async () => {
    await db.sql`DELETE FROM player_clue_cards WHERE football_player_id = ANY(${ids}::uuid[])`;
    await db.sql`DELETE FROM player_season_snapshots WHERE football_player_id = ANY(${ids}::uuid[])`;
    await db.sql`DELETE FROM football_players WHERE id = ANY(${ids}::uuid[])`;
  };
  beforeAll(async () => {
    await clean();
    for (const [i, id] of ids.entries()) {
      await db.sql`INSERT INTO football_players (id, name, active_status, image_url, current_value_eur, position_group)
        VALUES (${id}::uuid, ${`Invented Moon Player ${i}`}, 'active', 'https://example.org/p.png', 40000000, 'MID')`;
      // The dealer wants 3 valued seasons; the third player has 1.
      for (let y = 0; y < (id === PLAYERS.fewSeasons ? 1 : 3); y += 1) {
        await db.sql`INSERT INTO player_season_snapshots (football_player_id, transfermarkt_id, season_label, season_start_year, league_name, apps, value_eur)
          VALUES (${id}::uuid, ${`tm-${i}`}, ${`20${10 + y}/${11 + y}`}, ${2010 + y}, 'Moon League', 20, 1000000)`;
      }
      for (const locale of AUCTION_CONTENT_LOCALES) {
        if (id === PLAYERS.noArabic && locale === 'ar') continue;
        await db.sql`INSERT INTO player_clue_cards (football_player_id, locale, clue_1, clue_2, clue_3, difficulty, status, variant_key)
          VALUES (${id}::uuid, ${locale}, 'Plays on the Moon', 'Wears boots', 'Scores', 'medium', 'published', 'medium')`;
      }
    }
  });
  afterAll(async () => { await clean(); await db.sql?.end(); });

  it('counts only players the dealer can deal, and a language with fewer as fewer', async () => {
    const every = () => auctionContentRepo.dealablePlayersInEvery(AUCTION_CONTENT_LOCALES);
    const c = await auctionContentRepo.dealableCoverage();
    const all = await every();
    const mine = await db.sql<Array<{ locale: string; n: number }>>`
      SELECT locale, count(DISTINCT football_player_id)::int AS n FROM player_clue_cards WHERE football_player_id = ANY(${ids}::uuid[]) GROUP BY 1`;
    expect(mine.find((r) => r.locale === 'en')!.n).toBe(3);
    expect(c).toHaveLength(12);
    // Other players in the test database count as well: compare with and without ours.
    await db.sql`UPDATE player_clue_cards SET status = 'archived' WHERE football_player_id = ANY(${ids}::uuid[])`;
    const without = await auctionContentRepo.dealableCoverage();
    const allWithout = await every();
    await db.sql`UPDATE player_clue_cards SET status = 'published' WHERE football_player_id = ANY(${ids}::uuid[])`;
    const of = (x: typeof c, l: string) => x.find((r) => r.locale === l)!.players;
    expect(of(c, 'en') - of(without, 'en')).toBe(2);
    expect(of(c, 'ar') - of(without, 'ar')).toBe(1);
    expect(all - allWithout).toBe(1);
    expect(await auctionContentRepo.dealablePlayersInEvery([])).toBe(0);
  });

  it('lists a language with no dealable card as 0, not as missing', async () => {
    // Every other Arabic card in this test database is set aside for the moment, so the count is exactly ours.
    const others = await db.sql<Array<{ id: string }>>`UPDATE player_clue_cards SET status = 'archived' WHERE locale = 'ar' AND status = 'published' RETURNING id::text`;
    try {
      const c = await auctionContentRepo.dealableCoverage();
      expect(c.find((r) => r.locale === 'ar')).toEqual({ locale: 'ar', players: 0, cards: 0 });
      expect(await auctionContentRepo.dealablePlayersInEvery(AUCTION_CONTENT_LOCALES)).toBe(0);
    } finally {
      await db.sql`UPDATE player_clue_cards SET status = 'published' WHERE id = ANY(${others.map((o) => o.id)}::uuid[])`;
    }
  });

  it('shows Auction short in HQ when matchmaking would deal a language in English (under 95% of English cards)', async () => {
    const { rankedRunway } = await import('../../src/modules/harness/harness.ranked-runway.js');
    const auction = async () => (await rankedRunway.get()).games.find((g) => g.key === 'auction')!;
    // Only our three players' cards count for the moment: English 2 dealable cards, Arabic 1 (under 95%).
    const others = await db.sql<Array<{ id: string }>>`UPDATE player_clue_cards SET status = 'archived' WHERE status = 'published' AND NOT football_player_id = ANY(${ids}::uuid[]) RETURNING id::text`;
    try {
      let row = await auction();
      expect(row.state).toBe('short');
      expect(row.detail.join(' ')).toContain('Dealt in English for now: ar');
      await db.sql`UPDATE player_clue_cards SET status = 'archived' WHERE football_player_id = ${PLAYERS.noArabic}::uuid`;
      row = await auction();
      expect(row).toMatchObject({ state: 'healthy', live: 1 });
      expect(row.detail).toContain('Every language deals its own cards');
    } finally {
      await db.sql`UPDATE player_clue_cards SET status = 'published' WHERE id = ANY(${others.map((o) => o.id)}::uuid[]) OR football_player_id = ANY(${ids}::uuid[])`;
    }
  });

  describe('HQ, as matchmaking deals', () => {
    const auction = async () => (await (await import('../../src/modules/harness/harness.ranked-runway.js')).rankedRunway.get()).games.find((g) => g.key === 'auction')!;
    // Only our three players' cards count for the moment.
    let others: string[] = [];
    beforeAll(async () => {
      others = (await db.sql<Array<{ id: string }>>`UPDATE player_clue_cards SET status = 'archived' WHERE status = 'published' AND NOT football_player_id = ANY(${ids}::uuid[]) RETURNING id::text`).map((o) => o.id);
    });
    afterAll(async () => { await db.sql`UPDATE player_clue_cards SET status = 'published' WHERE id = ANY(${others}::uuid[])`; });
    const restore = () => db.sql`UPDATE player_clue_cards SET status = 'published' WHERE football_player_id = ANY(${ids}::uuid[])`;

    it('an optional language with no cards falls back to English and still counts the others', async () => {
      await db.sql`UPDATE player_clue_cards SET status = 'archived' WHERE football_player_id = ANY(${ids}::uuid[]) AND locale = 'ar'`;
      try {
        const row = await auction();
        expect(row).toMatchObject({ state: 'short', live: 2 });
        expect(row.detail.join(' ')).toContain('Dealt in English for now: ar');
      } finally { await restore(); }
    });

    it('a required language with no cards cannot be dealt: not English, and Auction is empty', async () => {
      await db.sql`UPDATE player_clue_cards SET status = 'archived' WHERE football_player_id = ANY(${ids}::uuid[]) AND locale = 'ka'`;
      try {
        const row = await auction();
        expect(row).toMatchObject({ state: 'empty', live: 0 });
        expect(row.detail).toContain('Cannot be dealt (no cards): ka');
        expect(row.detail.join(' ')).not.toMatch(/English for now: .*ka/);
      } finally { await restore(); }
    });

    it('with Auction 2.0 on, counts the ranked packs matchmaking deals from, not clue cards', async () => {
      const { config } = await import('../../src/core/config.js');
      const { auction2ContentService } = await import('../../src/modules/auction/v2/auction2-content.service.js');
      const was = config.AUCTION_V2_ENABLED;
      const spy = vi.spyOn(auction2ContentService, 'rankedRotation');
      (config as { AUCTION_V2_ENABLED: boolean }).AUCTION_V2_ENABLED = true;
      try {
        spy.mockResolvedValue({ from: 'packs', entries: [{ title: 'Moon Pack', players: 180, playable: true }, { title: 'Tiny Pack', players: 12, playable: false }] });
        let row = await auction();
        expect(row).toMatchObject({ state: 'short', live: 1, unit: 'ranked packs that can be played' });
        expect(row.thinnest[0]).toMatchObject({ name: 'Tiny Pack', have: 12 });
        spy.mockResolvedValue({ from: 'categories', entries: [] });
        row = await auction();
        expect(row).toMatchObject({ state: 'empty', live: 0 });
      } finally {
        (config as { AUCTION_V2_ENABLED: boolean }).AUCTION_V2_ENABLED = was;
        spy.mockRestore();
      }
    });
  });
});
