import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import postgres from 'postgres';
import '../setup.js';
import { dailyPoolAlarms, missingLocales, missingXiLacks, passChainLacks, readDailyPoolHealth } from '../../src/modules/harness/harness.daily-pool-health.js';
import { ROOM_LOCALES } from '../../src/modules/room/room.types.js';

// Invented club/match names only: this repository is public.
const all = (s: string) => Object.fromEntries(ROOM_LOCALES.map((l) => [l, `${s} (${l})`]));

describe('Missing XI and Pass Chain 12-language checks and stock alarms', () => {
  it('checks all twelve languages on Missing XI player-facing texts (team, opponent, match_label, optional prompt)', () => {
    const valid = { team: all('Mossford FC'), opponent: all('Velmar United'), match_label: all('Moon Cup Final 2027') };
    expect(missingXiLacks({}, valid)).toEqual([]);
    expect(missingXiLacks(all('Name the starting eleven'), valid)).toEqual([]);
    const { ka: _ka, de: _de, ...shortLabel } = all('Moon Cup Final 2027');
    expect(missingXiLacks({}, { ...valid, match_label: shortLabel })).toEqual(['ka', 'de']);
    // Missing team translation is caught
    expect(missingXiLacks({}, { ...valid, team: { ...all('Mossford FC'), ar: '   ' } })).toEqual(['ar']);
    // Empty required field flags all 12 languages
    expect(missingXiLacks({}, { ...valid, opponent: {} })).toHaveLength(12);
    // Optional prompt is skipped when empty, checked when populated
    expect(missingXiLacks({ en: 'Fill the eleven' }, valid)).toEqual(ROOM_LOCALES.filter((l) => l !== 'en'));
  });

  it('checks all twelve languages on Pass Chain player-facing texts (optional prompt and solution[].via bridges)', () => {
    const valid = { solution: [{ tm_id: 1, kind: 'club', via: all('Mossford FC') }, { tm_id: 2, kind: 'manager', via: all('Coach Orro') }] };
    expect(passChainLacks({}, valid)).toEqual([]);
    expect(passChainLacks(all('Connect both players'), valid)).toEqual([]);
    const { el: _el, ...shortVia } = all('Mossford FC');
    expect(passChainLacks({}, { solution: [{ tm_id: 1, kind: 'club', via: shortVia }] })).toEqual(['el']);
    expect(passChainLacks({ en: 'Find the shortest chain' }, valid)).toEqual(ROOM_LOCALES.filter((l) => l !== 'en'));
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
});

const url = process.env.AGENT_WORK_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:5432\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local test database required');

describe.skipIf(!url)('Missing XI and Pass Chain pool health on real Postgres', () => {
  let sql: ReturnType<typeof postgres>;
  const createdIds: string[] = [];

  beforeAll(() => { sql = postgres(url!, { max: 2, onnotice: () => undefined }); });
  afterAll(async () => {
    if (createdIds.length) await sql`DELETE FROM questions WHERE id = ANY(${createdIds}::uuid[])`;
    await sql.end();
  });

  it('counts only verified published Missing XI squads and published Pass Chain puzzles and detects missing languages', async () => {
    const [cat] = await sql<Array<{ id: string }>>`SELECT id FROM categories LIMIT 1`;
    const xiVerifiedId = randomUUID();
    const xiUnverifiedId = randomUUID();
    const pcId = randomUUID();
    createdIds.push(xiVerifiedId, xiUnverifiedId, pcId);

    const { tr: _tr, ...eleven } = all('Moon Final 2027');
    await sql`
      INSERT INTO questions (id, category_id, type, difficulty, status, visibility, prompt) VALUES
        (${xiVerifiedId}, ${cat!.id}, 'missing_xi', 'medium', 'published', 'public', '{}'::jsonb),
        (${xiUnverifiedId}, ${cat!.id}, 'missing_xi', 'medium', 'published', 'public', '{}'::jsonb),
        (${pcId}, ${cat!.id}, 'pass_chain', 'medium', 'published', 'public', '{}'::jsonb)`;
    await sql`
      INSERT INTO question_payloads (question_id, payload) VALUES
        (${xiVerifiedId}, ${sql.json({ type: 'missing_xi', team: all('Mossford'), opponent: all('Velmar'), match_label: eleven, verified: { source: 'test', checkedAt: '2026-12-29' } } as never)}),
        (${xiUnverifiedId}, ${sql.json({ type: 'missing_xi', team: { en: 'Unverified' }, opponent: { en: 'Club' }, match_label: { en: 'Ignored' } } as never)}),
        (${pcId}, ${sql.json({ type: 'pass_chain', start_tm_id: 1, target_tm_id: 2, par: 2, solution: [{ tm_id: 3, kind: 'club', via: eleven }] } as never)})`;

    const pools = await readDailyPoolHealth(sql as never);
    const xi = pools.find((p) => p.key === 'missing-xi')!;
    const pc = pools.find((p) => p.key === 'pass-chain')!;
    expect(xi.lacks.find((l) => l.item === xiVerifiedId)).toEqual({ item: xiVerifiedId, languages: ['tr'] });
    expect(xi.lacks.find((l) => l.item === xiUnverifiedId)).toBeUndefined();
    expect(pc.lacks.find((l) => l.item === pcId)).toEqual({ item: pcId, languages: ['tr'] });
  });
});
