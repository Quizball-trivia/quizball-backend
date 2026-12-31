import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import '../setup.js';

/**
 * The pool loader (scripts/room-seed-pool.ts) run as it is, on real Postgres. Invented questions only.
 *   COPIES_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/quizball_room_test_copies
 */
const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres> }));
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; } }));
const url = process.env.COPIES_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436)\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local room test database required');
db.sql = postgres(url ?? 'postgresql://unused@127.0.0.1:1/unused', { max: 2, onnotice: () => undefined });
const { COPIES_ACTOR } = await import('../../src/modules/harness/harness.kick-off-copies.js');
const { contentHash, kickOffPoolId } = await import('../../src/modules/room/content-checks.js');
const { ZONE_DRAFT_MIN } = await import('../../src/modules/room/games/zone-match/zone-match.engine.js');
const { ZONE_PICKABLE_MIN, ZONE_PICKABLE_STATS_MIN } = await import('../../src/modules/room/games/zone-match/zone-match.categories.js');

type Text = Record<string, string>;
const LANGS = ['en', 'ka', 'es', 'tr', 'ru', 'pt', 'de', 'fr', 'el', 'it', 'id', 'ar'];
const OWN: Text = { ka: 'მთვარე', ru: 'Луна', el: 'Φεγγάρι', ar: 'القمر' };
const L = (en: string): Text => Object.fromEntries(LANGS.map((l) => [l, OWN[l] ? `${OWN[l]} “${en}”` : en]));
const OPTIONS = ['Crater City', 'Dust United', 'Orbit Town', 'Rover FC'];
const LEVELS = ['easy', 'medium', 'hard'];

describe.skipIf(!url)('a load of the Kick Off pool from a file that is older than a correction', { timeout: 120_000 }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'kick-off-load-'));
  const CATS = Array.from({ length: ZONE_DRAFT_MIN }, () => randomUUID());
  const bankIds = Array.from({ length: 3 }, () => randomUUID());
  afterAll(async () => { rmSync(dir, { recursive: true, force: true }); await db.sql?.end(); });

  const load = (items: object[]) => new Promise<string>((done, fail) => {
    const [file, manifest] = [join(dir, 'pool.json'), join(dir, 'manifest.json')];
    const bytes = JSON.stringify({ game: 'zone_match', items });
    writeFileSync(file, bytes);
    const mcq = items.filter((i) => (i as { tags: string[] }).tags.includes('mcq')).length;
    writeFileSync(manifest, JSON.stringify({ game: 'zone_match', sha256: createHash('sha256').update(bytes).digest('hex'), items: items.length, mcq, stat: items.length - mcq, categories: [...CATS].sort(), inputs: [`invented ${'0'.repeat(64)}`] }));
    execFile('npx', ['tsx', 'scripts/room-seed-pool.ts', '--game', 'zone_match', '--file', file, '--manifest', manifest, '--target', 'local', '--write'], { env: { ...process.env, DATABASE_URL: url }, maxBuffer: 10_000_000 },
      (error, out, err) => (error ? fail(new Error(`${err}\n${out}`)) : done(out)));
  });
  const row = async (id: string) => (await db.sql<Array<{ enabled: boolean; es: string }>>`SELECT enabled, payload->'prompt'->>'es' AS es FROM room_pool WHERE game = 'zone_match' AND item_id = ${id}`)[0]!;
  let ids: string[] = [];
  let items: Array<{ item_id: string; payload: Record<string, unknown>; tags: string[] }> = [];

  beforeAll(async () => {
    if (!url) return;
    for (const t of ['content_checks', 'content_changes', 'content_pending', 'content_quality', "room_pool WHERE game = 'zone_match'"]) await db.sql.unsafe(`DELETE FROM ${t}`);
    ids = (await db.sql<Array<{ zq: string }>>`SELECT ${kickOffPoolId(db.sql`x.id`)} AS zq FROM unnest(${bankIds}::uuid[]) WITH ORDINALITY AS x(id, n) ORDER BY x.n`).map((r) => r.zq);
    const item = (id: string, n: number, tags: string[], payload: object) => ({ item_id: id, difficulty: LEVELS[n % 3]!, fingerprint: `invented-${id}`, payload: { id, ...payload }, tags });
    items = CATS.flatMap((cat, c) => [
      ...Array.from({ length: ZONE_PICKABLE_MIN + 2 }, (_, i) => item(c === 0 && i < ids.length ? ids[i]! : `inv-${c}-${i}`, i, ['mcq'], { category: { id: cat, name: L(`Moon ${c}`), imageUrl: null, icon: null }, prompt: L(`Which moon club won cup ${c * 100 + i}?`), options: OPTIONS.map(L), correctIndex: 1 })),
      ...Array.from({ length: ZONE_PICKABLE_STATS_MIN }, (_, i) => item(`num-${c}-${i}`, i, ['stat'], { category: { id: cat }, kind: 'invented', source: 'invented', prompt: L(`How many cups were on moon ${c * 100 + i}?`), unit: L('cups'), value: 7, precision: 0 })),
    ]);
    await db.sql`INSERT INTO categories (id, slug, name) VALUES (${CATS[0]!}::uuid, 'moon-load', ${db.sql.json(L('Moon 0'))}) ON CONFLICT DO NOTHING`;
    for (const [i, id] of bankIds.entries()) {
      await db.sql`INSERT INTO questions (id, category_id, type, difficulty, status, prompt) VALUES (${id}::uuid, ${CATS[0]!}::uuid, 'mcq_single', 'easy', 'published', ${db.sql.json(L(`Which moon club won cup ${i}?`))})`;
      await db.sql`INSERT INTO question_payloads (question_id, payload) VALUES (${id}::uuid, ${db.sql.json({ type: 'mcq_single', options: OPTIONS.map((o, n) => ({ id: String(n), text: L(o), is_correct: n === 1 })) })})`;
    }
    const checks = items.flatMap((it) => (it.tags.includes('mcq') ? ['fable', 'gpt-pages'] : ['claude-number', 'gemini-number']).map((checker) => ({ game: 'zone_match', item_id: it.item_id, checker, model: 'm', content_hash: contentHash(it.payload), verdict: 'ok', how: 'known' })));
    for (let i = 0; i < checks.length; i += 500) await db.sql`INSERT INTO content_checks ${db.sql(checks.slice(i, i + 500))}`;
  });

  it('takes out what a show holds, keeps the corrected text, and leaves what waits for the daily check waiting', async () => {
    await load(items);
    expect(await Promise.all(ids.map(async (id) => (await row(id)).enabled))).toEqual([true, true, true]);
    // Then the English of all three is corrected in the bank and in Kick Off, while the file still has the old one.
    for (const [i, id] of ids.entries()) {
      const now = { ...L(`Which moon club won cup ${i} in 2041?`), es: `corregido ${i}` };
      await db.sql`UPDATE questions SET prompt = ${db.sql.json(now)} WHERE id = ${bankIds[i]!}::uuid`;
      await db.sql`UPDATE room_pool SET payload = jsonb_set(payload, '{prompt}', ${db.sql.json(now)}), enabled = ${i !== 2} WHERE item_id = ${id}`;
    }
    await db.sql`INSERT INTO content_pending (game, item_id, content_hash) VALUES ('zone_match', ${ids[2]!}, 'invented'), ('zone_match', ${ids[0]!}, 'invented')`;
    await db.sql`INSERT INTO wl_show_packs (slug, event_date, pack) VALUES ('orshabatoba', '2031-01-06', ${db.sql.json({ rounds: [{ source_question_id: bankIds[0]! }] })})`;
    // One the round of copies switched off (harness.kick-off-copies.ts): no file brings it back, nor puts it up for the daily check.
    await db.sql.begin(async (tx) => { await tx`SELECT set_config('quizball.content_actor', ${COPIES_ACTOR}, true)`; await tx`UPDATE room_pool SET enabled = false WHERE item_id = 'inv-1-0'`; });
    const said = await load(items);
    expect((await row('inv-1-0')).enabled).toBe(false);
    expect(said).toMatch(/3 question\(s\) of the file are older than a correction/);
    expect(said).toMatch(/Off because a show or a weekend holds them: 1\./);
    expect(await Promise.all(ids.map(row))).toEqual([{ enabled: false, es: 'corregido 0' }, { enabled: true, es: 'corregido 1' }, { enabled: false, es: 'corregido 2' }]);
    expect((await db.sql`SELECT item_id FROM content_pending WHERE game = 'zone_match'`).map((r) => r.item_id)).toEqual([ids[2]]);
    await db.sql`DELETE FROM wl_show_packs WHERE event_date = '2031-01-06'`;
  });
});
