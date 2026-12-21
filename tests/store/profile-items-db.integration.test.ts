import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';
import '../setup.js';

/**
 * Opt-in, real PostgreSQL with the full schema and the card animation catalogue active (migration
 * 20261128150001_card_animations.sql applied), e.g.
 *   ZONE_ITEMS_TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/quizball_room_test_items
 */
const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres> }));
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; } }));

const url = process.env.ZONE_ITEMS_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436)\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local room test database required');

const { config } = await import('../../src/core/config.js');
const { storeService } = await import('../../src/modules/store/store.service.js');
const { profileItemsService } = await import('../../src/modules/profile-items/profile-items.service.js');
const { zoneItemsService } = await import('../../src/modules/zone-items/zone-items.service.js');

describe.skipIf(!url)('card animations on real Postgres', () => {
  beforeAll(() => {
    db.sql = postgres(url!, { max: 8, onnotice: () => undefined });
    config.SEASON3_ITEMS_ENABLED = true;
  });
  afterEach(() => { config.SEASON3_ITEMS_ENABLED = true; });
  afterAll(async () => {
    config.SEASON3_ITEMS_ENABLED = false;
    await db.sql?.end();
  });

  const user = async (coins = 20_000) => {
    const [row] = await db.sql<Array<{ id: string }>>`
      INSERT INTO users (id, nickname, coins) VALUES (${randomUUID()}, ${`ca-${randomUUID().slice(0, 8)}`}, ${coins}) RETURNING id`;
    return row.id;
  };
  const coins = async (userId: string) => (await db.sql<Array<{ coins: number }>>`SELECT coins FROM users WHERE id = ${userId}`)[0].coins;
  const purchases = async (userId: string) =>
    Number((await db.sql<Array<{ n: string }>>`SELECT count(*)::text AS n FROM store_purchases WHERE user_id = ${userId}`)[0].n);
  const buy = (userId: string, slug: string, requestId: string = randomUUID()) => storeService.purchaseWithCoins(userId, slug, { requestId });

  it('lists the Season 3 card animations and bundle separately from frames and stadiums', async () => {
    const { items } = await storeService.listProducts();
    const mine = items.filter((p) => {
      const meta = p.metadata as { game?: string; slot?: string };
      return meta.game === 'profile' && meta.slot === 'card_animation';
    });
    const slugs = mine.filter((p) => p.type === 'cosmetic').map((p) => p.slug).sort();
    expect(slugs).toEqual([
      'big_wave', 'chest_trap', 'finger_spin', 'flex', 'groove', 'header_juggle', 'headphones',
      'keepy_ups', 'knee_juggle', 'laces_stall', 'nod', 'rabona_lift', 'rainbow_flick',
      'scorpion_kick', 'shoulder_roll', 'somersault',
    ].map((suffix) => 'card_anim_' + suffix));
    expect(mine.filter((p) => p.type === 'cosmetic_bundle').map((p) => p.slug)).toEqual(['card_anim_bundle_ball_skills']);
  });

  it('buys an animation once: coins drop by its price; a double click (same intent, concurrent) charges once', async () => {
    const me = await user(5000);
    const requestId = randomUUID();
    const results = await Promise.all([buy(me, 'card_anim_keepy_ups', requestId), buy(me, 'card_anim_keepy_ups', requestId)]);
    expect(results.filter((r) => !r.receipt!.replayed)).toHaveLength(1);
    expect(await coins(me)).toBe(3500);
    expect(await purchases(me)).toBe(1);
    expect((await profileItemsService.getCardAnimations(me)).owned).toEqual(['keepy-ups']);
  });

  it('a second buy with a new intent is refused as already owned, nothing charged', async () => {
    const me = await user(5000);
    await buy(me, 'card_anim_nod');
    await expect(buy(me, 'card_anim_nod')).rejects.toMatchObject({ statusCode: 409, code: 'already_owned' });
    expect(await coins(me)).toBe(3500);
  });

  it('bundle: 25 % off only the animations not owned yet', async () => {
    const me = await user(20_000);
    await buy(me, 'card_anim_keepy_ups'); // 1,500
    const quote = await storeService.quoteGameItem(me, 'card_anim_bundle_ball_skills');
    expect(quote).toMatchObject({ worth: 16_000, price: 12_000, owned: false });
    const result = await buy(me, 'card_anim_bundle_ball_skills');
    expect(result.receipt!.coinsSpent).toBe(12_000);
    expect(await coins(me)).toBe(20_000 - 1500 - 12_000);
    expect((await profileItemsService.getCardAnimations(me)).owned).toEqual(['finger-spin', 'header-juggle', 'keepy-ups', 'rainbow-flick']);
  });

  it('equip + switch on are saved, validated as owned, and shown to viewers', async () => {
    const me = await user(5000);
    expect(await profileItemsService.publicCardAnimation(me)).toBeNull();
    await expect(profileItemsService.setCardAnimation(me, { animation: 'somersault' })).rejects.toMatchObject({ code: 'not_owned' });
    await buy(me, 'card_anim_groove');
    expect(await profileItemsService.setCardAnimation(me, { animation: 'groove' })).toMatchObject({ equipped: 'groove', on: false });
    expect(await profileItemsService.publicCardAnimation(me)).toBeNull();
    expect(await profileItemsService.setCardAnimation(me, { on: true })).toMatchObject({ equipped: 'groove', on: true });
    expect(await profileItemsService.publicCardAnimation(me)).toBe('groove');
    await profileItemsService.setCardAnimation(me, { on: false });
    expect(await profileItemsService.publicCardAnimation(me)).toBeNull();
  });

  it('switching on with nothing picked plays the free default', async () => {
    const me = await user();
    expect(await profileItemsService.setCardAnimation(me, { on: true })).toMatchObject({ equipped: 'idle-bounce', on: true });
    expect(await profileItemsService.publicCardAnimation(me)).toBe('idle-bounce');
  });

  it('a pick that is no longer owned falls back to the free default', async () => {
    const me = await user();
    await buy(me, 'card_anim_flex');
    await profileItemsService.setCardAnimation(me, { animation: 'flex', on: true });
    await db.sql`DELETE FROM user_inventory WHERE user_id = ${me}`;
    expect(await profileItemsService.publicCardAnimation(me)).toBe('idle-bounce');
    expect((await profileItemsService.getCardAnimations(me)).equipped).toBe('idle-bounce');
  });

  it('concurrent pick and switch both stick', async () => {
    const me = await user();
    await buy(me, 'card_anim_big_wave');
    await Promise.all([
      profileItemsService.setCardAnimation(me, { animation: 'big-wave' }),
      profileItemsService.setCardAnimation(me, { on: true }),
    ]);
    expect(await profileItemsService.getCardAnimations(me)).toMatchObject({ equipped: 'big-wave', on: true });
  });

  it('profile items never show up in the Quiz Match locker', async () => {
    const me = await user();
    await buy(me, 'card_anim_somersault');
    const locker = await zoneItemsService.getLocker(me);
    expect([...locker.owned.celebration, ...locker.owned.ball, ...locker.owned.tifo]).not.toContain('somersault');
  });

  it('switch off: not for sale, writes refused, nothing shown', async () => {
    const me = await user();
    await profileItemsService.setCardAnimation(me, { on: true });
    config.SEASON3_ITEMS_ENABLED = false;
    await expect(buy(me, 'card_anim_nod')).rejects.toMatchObject({ statusCode: 404 });
    await expect(profileItemsService.setCardAnimation(me, { on: false })).rejects.toMatchObject({ statusCode: 403 });
    expect(await profileItemsService.publicCardAnimation(me)).toBeNull();
  });
});
