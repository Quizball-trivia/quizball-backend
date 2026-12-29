import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import postgres from 'postgres';
import '../setup.js';
import { dailyPoolAlarms, evaluatePoolPage, missingLocales, missingXiLacks, passChainLacks, passChainRequiredTmIds, readDailyPoolHealth } from '../../src/modules/harness/harness.daily-pool-health.js';
import { ROOM_LOCALES } from '../../src/modules/room/room.types.js';

// Invented club/match names only: this repository is public.
const all = (s: string) => Object.fromEntries(ROOM_LOCALES.map((l) => [l, `${s} (${l})`]));

const validXiPayload = (overrides: Record<string, unknown> = {}) => ({
  type: 'missing_xi',
  team: all('Mossford FC'),
  opponent: all('Velmar United'),
  match_label: all('Moon Cup Final 2027'),
  formation: '4-3-3',
  slots: Array.from({ length: 11 }, (_, i) => ({
    id: `s${i + 1}`,
    position: i === 0 ? 'GK' : 'MF',
    number: i + 1,
    x: 50,
    y: 50,
    name: all(`Vento ${i + 1}`),
    accepted_answers: [`Vento ${i + 1}`],
  })),
  verified: { source: 'test', checkedAt: '2026-12-29' },
  ...overrides,
});

describe('Missing XI and Pass Chain 12-language checks and stock alarms', () => {
  it('checks all twelve languages on Missing XI displayed fields only (team, opponent, match_label — never undisplayed prompt)', () => {
    const valid = validXiPayload();
    expect(missingXiLacks(valid)).toEqual([]);
    const { ka: _ka, de: _de, ...shortLabel } = all('Moon Cup Final 2027');
    expect(missingXiLacks({ ...valid, match_label: shortLabel })).toEqual(['ka', 'de']);
    // Missing team translation is caught
    expect(missingXiLacks({ ...valid, team: { ...all('Mossford FC'), ar: '   ' } })).toEqual(['ar']);
    // Empty required field flags all 12 languages
    expect(missingXiLacks({ ...valid, opponent: {} })).toHaveLength(12);
    // Undisplayed prompt is not checked and never raises a false alarm
    expect(missingXiLacks({ ...valid, prompt: { en: 'Internal prompt only' } })).toEqual([]);
  });

  it('checks all twelve languages on Pass Chain displayed fields only (solution[].via — never undisplayed prompt)', () => {
    const valid = { solution: [{ tm_id: 1, kind: 'club', via: all('Mossford FC') }, { tm_id: 2, kind: 'manager', via: all('Coach Orro') }] };
    expect(passChainLacks(valid)).toEqual([]);
    const { el: _el, ...shortVia } = all('Mossford FC');
    expect(passChainLacks({ solution: [{ tm_id: 1, kind: 'club', via: shortVia }] })).toEqual(['el']);
    expect(passChainLacks({ ...valid, prompt: { en: 'Internal prompt only' } })).toEqual([]);
    expect(missingLocales({}, true)).toEqual([]);
    expect(missingLocales({}, false)).toHaveLength(12);
  });

  it('raises low-stock alarms (orange below target, red below half or empty) and orange 12-language alarms', () => {
    const healthy = [
      { key: 'missing-xi' as const, name: 'Missing XI', unit: ['squad', 'squads'] as [string, string], live: 40, want: 30, lastAt: null, lacks: [] },
      { key: 'pass-chain' as const, name: 'Pass Chain', unit: ['puzzle', 'puzzles'] as [string, string], live: 35, want: 30, lastAt: null, lacks: [] },
    ];
    expect(dailyPoolAlarms(healthy)).toEqual([]);

    const alarms = dailyPoolAlarms([
      { ...healthy[0]!, live: 10, lacks: [{ item: 'q-1', languages: ['ka', 'el'] }] },
      { ...healthy[1]!, live: 22, lacks: [{ item: 'q-2', languages: ['ar', 'de', 'fr', 'it'] }] },
    ]);
    expect(alarms).toEqual([
      { key: 'pool:missing-xi', name: 'Missing XI', level: 'red', text: 'Missing XI: only 10 squads ready in pool (want at least 30)', plain: 'Missing XI: only 10 squads ready in pool (want at least 30)' },
      { key: 'language:missing-xi', name: 'Missing XI', level: 'orange', text: 'Missing XI: 1 squad without Georgian, Greek, the first q-1. Players see English there', plain: 'Missing XI: 1 squad without Georgian, Greek, the first q-1. Players see English there' },
      { key: 'pool:pass-chain', name: 'Pass Chain', level: 'orange', text: 'Pass Chain: only 22 puzzles ready in pool (want at least 30)', plain: 'Pass Chain: only 22 puzzles ready in pool (want at least 30)' },
      { key: 'language:pass-chain', name: 'Pass Chain', level: 'orange', text: 'Pass Chain: 1 puzzle without 4 of the 12 languages, the first q-2. Players see English there', plain: 'Pass Chain: 1 puzzle without 4 of the 12 languages, the first q-2. Players see English there' },
    ]);
  });

  it('requires start, target, and every solution player to exist for Pass Chain and slices large Missing XI pools with pacer()', async () => {
    const pcPayload = { type: 'pass_chain', start_tm_id: 101, target_tm_id: 102, par: 2, solution: [{ tm_id: 103, kind: 'club', via: all('Mossford') }] };
    expect(passChainRequiredTmIds(pcPayload)).toEqual([101, 102, 103]);
    const row = { id: 'pc-1', payload: pcPayload, created_at: new Date('2026-12-29T00:00:00Z') };
    // Missing start, target, or solution player -> NOT ready
    expect((await evaluatePoolPage('pass-chain', [row], new Set([102, 103]))).live).toBe(0);
    expect((await evaluatePoolPage('pass-chain', [row], new Set([101, 103]))).live).toBe(0);
    expect((await evaluatePoolPage('pass-chain', [row], new Set([101, 102]))).live).toBe(0);
    // All three exist -> ready
    expect((await evaluatePoolPage('pass-chain', [row], new Set([101, 102, 103]))).live).toBe(1);

    // Pacing check over 1,000 Missing XI squads: yields cooperatively so no single slice exceeds 10 ms
    const batch = Array.from({ length: 1_000 }, (_, i) => ({
      id: `xi-${i}`,
      payload: validXiPayload(),
      created_at: new Date('2026-12-29T00:00:00Z'),
    }));
    let yields = 0;
    let sliceStart = performance.now();
    let maxSliceMs = 0;
    const measuredPace = async () => {
      const elapsed = performance.now() - sliceStart;
      if (elapsed >= 6) {
        if (elapsed > maxSliceMs) maxSliceMs = elapsed;
        yields += 1;
        await new Promise<void>((r) => setImmediate(r));
        sliceStart = performance.now();
      }
    };
    const res = await evaluatePoolPage('missing-xi', batch, new Set(), measuredPace);
    const tail = performance.now() - sliceStart;
    if (tail > maxSliceMs) maxSliceMs = tail;
    expect(res.live).toBe(1_000);
    expect(res.lacks).toEqual([]);
    expect(yields).toBeGreaterThan(0);
    expect(maxSliceMs).toBeLessThan(15);
  });
});

const url = process.env.AGENT_WORK_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:5432\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local test database required');

describe.skipIf(!url)('Missing XI and Pass Chain pool health on real Postgres', () => {
  let sql: ReturnType<typeof postgres>;
  const createdQuestions: string[] = [];
  const createdCategories: string[] = [];
  const createdTmIds: number[] = [];
  let savedConfigs: Array<{ challenge_type: string; settings: unknown }> = [];

  beforeAll(async () => {
    sql = postgres(url!, { max: 2, onnotice: () => undefined });
    savedConfigs = await sql<Array<{ challenge_type: string; settings: unknown }>>`
      SELECT challenge_type, settings FROM public.daily_challenge_configs WHERE challenge_type IN ('missingXi', 'passChain')`;
  });
  afterAll(async () => {
    if (createdQuestions.length) await sql`DELETE FROM questions WHERE id = ANY(${createdQuestions}::uuid[])`;
    if (createdTmIds.length) await sql`DELETE FROM pass_chain_players WHERE tm_id = ANY(${createdTmIds}::int[])`;
    if (createdCategories.length) {
      await sql`DELETE FROM featured_categories WHERE category_id = ANY(${createdCategories}::uuid[])`;
      await sql`DELETE FROM categories WHERE id = ANY(${createdCategories}::uuid[])`;
    }
    for (const c of savedConfigs) {
      await sql`UPDATE public.daily_challenge_configs SET settings = ${sql.json(c.settings as never)} WHERE challenge_type = ${c.challenge_type}`;
    }
    await sql.end();
  });

  it('matches gameplay eligibility strictly (ranked_eligible, active/non-market/non-featured categories, valid schema, non-null verified) and ignores undisplayed prompt', async () => {
    const [goodCat] = await sql<Array<{ id: string }>>`INSERT INTO categories (slug, name, is_active, market_only) VALUES (${`it-dph-good-${randomUUID().slice(0, 6)}`}, '{"en":"Good"}'::jsonb, true, false) RETURNING id`;
    const [outCat] = await sql<Array<{ id: string }>>`INSERT INTO categories (slug, name, is_active, market_only) VALUES (${`it-dph-out-${randomUUID().slice(0, 6)}`}, '{"en":"Out"}'::jsonb, true, false) RETURNING id`;
    const [inactiveCat] = await sql<Array<{ id: string }>>`INSERT INTO categories (slug, name, is_active, market_only) VALUES (${`it-dph-off-${randomUUID().slice(0, 6)}`}, '{"en":"Off"}'::jsonb, false, false) RETURNING id`;
    const [marketCat] = await sql<Array<{ id: string }>>`INSERT INTO categories (slug, name, is_active, market_only, market) VALUES (${`it-dph-mkt-${randomUUID().slice(0, 6)}`}, '{"en":"Mkt"}'::jsonb, true, true, 'ar') RETURNING id`;
    const [featuredCat] = await sql<Array<{ id: string }>>`INSERT INTO categories (slug, name, is_active, market_only) VALUES (${`it-dph-feat-${randomUUID().slice(0, 6)}`}, '{"en":"Feat"}'::jsonb, true, false) RETURNING id`;
    createdCategories.push(goodCat!.id, outCat!.id, inactiveCat!.id, marketCat!.id, featuredCat!.id);
    await sql`INSERT INTO featured_categories (category_id) VALUES (${featuredCat!.id})`;

    // Include goodCat + inactiveCat + marketCat + featuredCat in config (leaving outCat unconfigured) so each filter is proven independently.
    const cfgCats = [goodCat!.id, inactiveCat!.id, marketCat!.id, featuredCat!.id];
    await sql`
      INSERT INTO daily_challenge_configs (challenge_type, is_active, settings)
      VALUES
        ('missingXi', true, ${sql.json({ categoryIds: cfgCats } as never)}),
        ('passChain', true, ${sql.json({ categoryIds: cfgCats } as never)})
      ON CONFLICT (challenge_type) DO UPDATE SET settings = EXCLUDED.settings`;

    const { tr: _tr, ...eleven } = all('Moon Final 2027');
    const xiPlayableOk = randomUUID();
    const xiPlayableLacks = randomUUID();
    const xiNullVerified = randomUUID();
    const xiUnranked = randomUUID();
    const xiInactiveCat = randomUUID();
    const xiMarketCat = randomUUID();
    const xiFeaturedCat = randomUUID();
    const xiOutCat = randomUUID();
    const xiInvalidSchema = randomUUID();
    const pcPlayableOk = randomUUID();
    const pcPlayableLacks = randomUUID();
    const pcUnranked = randomUUID();
    const pcMissingStart = randomUUID();
    const pcMissingTarget = randomUUID();
    const pcMissingStep = randomUUID();
    createdQuestions.push(
      xiPlayableOk, xiPlayableLacks, xiNullVerified, xiUnranked, xiInactiveCat, xiMarketCat, xiFeaturedCat, xiOutCat, xiInvalidSchema,
      pcPlayableOk, pcPlayableLacks, pcUnranked, pcMissingStart, pcMissingTarget, pcMissingStep,
    );

    // Insert Pass Chain players for playable puzzles only (900001, 900002, 900003 exist; 900099 does not)
    createdTmIds.push(900001, 900002, 900003);
    for (const tmId of createdTmIds) {
      await sql`
        INSERT INTO pass_chain_players (id, tm_id, name, aliases, normalized_aliases, clubs, managers)
        VALUES (${randomUUID()}, ${tmId}, ${sql.json(all(`Player ${tmId}`) as never)}, ARRAY['p'], ARRAY['p'], '[]'::jsonb, '[]'::jsonb)
        ON CONFLICT (tm_id) DO NOTHING`;
    }

    const addQ = async (id: string, catId: string, type: 'missing_xi' | 'pass_chain', ranked: boolean, prompt: object, payload: object) => {
      await sql`
        INSERT INTO questions (id, category_id, type, difficulty, status, visibility, ranked_eligible, prompt)
        VALUES (${id}, ${catId}, ${type}, 'medium', 'published', 'public', ${ranked}, ${sql.json(prompt as never)})`;
      await sql`INSERT INTO question_payloads (question_id, payload) VALUES (${id}, ${sql.json(payload as never)})`;
    };

    // Valid Missing XI with English-only internal prompt -> MUST count as live AND cause ZERO language alarms!
    await addQ(xiPlayableOk, goodCat!.id, 'missing_xi', true, { en: 'Internal prompt only' }, validXiPayload());
    // Valid Missing XI lacking Turkish in match_label -> counts as live AND flags ['tr']
    await addQ(xiPlayableLacks, goodCat!.id, 'missing_xi', true, { en: 'Internal prompt only' }, validXiPayload({ match_label: eleven }));
    // Explicit JSON null verified -> MUST NOT count!
    await addQ(xiNullVerified, goodCat!.id, 'missing_xi', true, {}, validXiPayload({ verified: null }));
    // Unranked -> MUST NOT count!
    await addQ(xiUnranked, goodCat!.id, 'missing_xi', false, {}, validXiPayload());
    // Inactive / market-only / featured / out-of-config categories -> MUST NOT count!
    await addQ(xiInactiveCat, inactiveCat!.id, 'missing_xi', true, {}, validXiPayload());
    await addQ(xiMarketCat, marketCat!.id, 'missing_xi', true, {}, validXiPayload());
    await addQ(xiFeaturedCat, featuredCat!.id, 'missing_xi', true, {}, validXiPayload());
    await addQ(xiOutCat, outCat!.id, 'missing_xi', true, {}, validXiPayload());
    // Invalid schema (only 1 slot instead of 11) -> MUST NOT count!
    await addQ(xiInvalidSchema, goodCat!.id, 'missing_xi', true, {}, { ...validXiPayload(), slots: [] });

    // Valid Pass Chain with English-only internal prompt and all players present -> counts as live, ZERO language alarms
    await addQ(pcPlayableOk, goodCat!.id, 'pass_chain', true, { en: 'Internal prompt only' }, { type: 'pass_chain', start_tm_id: 900001, target_tm_id: 900002, par: 2, solution: [{ tm_id: 900003, kind: 'club', via: all('Mossford') }] });
    // Valid Pass Chain missing Turkish in solution[].via and all players present -> counts as live, flags ['tr']
    await addQ(pcPlayableLacks, goodCat!.id, 'pass_chain', true, { en: 'Internal prompt only' }, { type: 'pass_chain', start_tm_id: 900001, target_tm_id: 900002, par: 2, solution: [{ tm_id: 900003, kind: 'club', via: eleven }] });
    // Unranked Pass Chain -> MUST NOT count!
    await addQ(pcUnranked, goodCat!.id, 'pass_chain', false, {}, { type: 'pass_chain', start_tm_id: 900001, target_tm_id: 900002, par: 2, solution: [{ tm_id: 900003, kind: 'club', via: all('Mossford') }] });
    // Pass Chain missing start, target, or solution player in pass_chain_players -> MUST NOT count!
    await addQ(pcMissingStart, goodCat!.id, 'pass_chain', true, {}, { type: 'pass_chain', start_tm_id: 900099, target_tm_id: 900002, par: 2, solution: [{ tm_id: 900003, kind: 'club', via: all('Mossford') }] });
    await addQ(pcMissingTarget, goodCat!.id, 'pass_chain', true, {}, { type: 'pass_chain', start_tm_id: 900001, target_tm_id: 900099, par: 2, solution: [{ tm_id: 900003, kind: 'club', via: all('Mossford') }] });
    await addQ(pcMissingStep, goodCat!.id, 'pass_chain', true, {}, { type: 'pass_chain', start_tm_id: 900001, target_tm_id: 900002, par: 2, solution: [{ tm_id: 900099, kind: 'club', via: all('Mossford') }] });

    // Exercise multi-page pagination with pageSize = 2
    const pools = await readDailyPoolHealth(sql as never, 2);
    const xi = pools.find((p) => p.key === 'missing-xi')!;
    const pc = pools.find((p) => p.key === 'pass-chain')!;

    expect(xi.live).toBe(2);
    expect(xi.lacks).toEqual([{ item: xiPlayableLacks, languages: ['tr'] }]);
    expect(pc.live).toBe(2);
    expect(pc.lacks).toEqual([{ item: pcPlayableLacks, languages: ['tr'] }]);
  });
});
