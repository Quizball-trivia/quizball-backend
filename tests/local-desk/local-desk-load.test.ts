import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  assertExpectedTotals,
  assertLoadTarget,
  assertProductionReadTarget,
  formatTable,
  loadBundleFromDir,
  parseCsv,
  parseServerVersionNum,
  planLocalDeskLoad,
  resolveScriptConnection,
  supportsTransactionTimeout,
  validateUndoRecord,
  wrapReadOnlyPermissionError,
  type DbQuestionRow,
} from '../../scripts/local-desk-load.lib.js';
import { seenOf } from '../../src/modules/harness/harness.home-checks.rules.js';

const ALL_12 = {
  en: 'FC Tarnwick',
  es: 'FC Tarnwick',
  ka: 'ფკ ტარნვიკი',
  tr: 'FC Tarnwick',
  ru: 'ФК Тарнвик',
  pt: 'FC Tarnwick',
  de: 'FC Tarnwick',
  fr: 'FC Tarnwick',
  el: 'ΦΚ Τάρνβικ',
  it: 'FC Tarnwick',
  id: 'FC Tarnwick',
  ar: 'نادي تارنويك',
};

const PROMPT_12 = {
  en: 'Which club won the 1998 Tarnwick Shield?',
  es: '¿Qué club ganó el Escudo Tarnwick 1998?',
  ka: 'რომელმა კლუბმა მოიგო 1998 წლის ტარნვიკის ფარი?',
  tr: '1998 Tarnwick Kalkanını hangi kulüp kazandı?',
  ru: 'Какой клуб выиграл Щит Тарнвика 1998?',
  pt: 'Qual clube venceu o Escudo Tarnwick de 1998?',
  de: 'Welcher Klub gewann den Tarnwick-Schild 1998?',
  fr: 'Quel club a remporté le Bouclier Tarnwick 1998 ?',
  el: 'Ποιος σύλλογος κέρδισε την Ασπίδα Τάρνβικ το 1998;',
  it: 'Quale club ha vinto lo Scudo Tarnwick 1998?',
  id: 'Klub mana yang memenangi Perisai Tarnwick 1998?',
  ar: 'أي نادٍ فاز بدرع تارنويك عام 1998؟',
};

const OTHER_12 = {
  en: 'FC Orvel',
  es: 'FC Orvel',
  ka: 'ფკ ორველი',
  tr: 'FC Orvel',
  ru: 'ФК Орвель',
  pt: 'FC Orvel',
  de: 'FC Orvel',
  fr: 'FC Orvel',
  el: 'ΦΚ Όρβελ',
  it: 'FC Orvel',
  id: 'FC Orvel',
  ar: 'نادي أورفيل',
};

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('local-desk-load.lib', () => {
  it('validates local, staging, and production on port 5432 with exact Supabase project ref, refusing port 6543, mismatched ref, or PGOPTIONS', () => {
    expect(
      assertLoadTarget('postgresql://postgres:postgres@127.0.0.1:5432/quizball_room_test_localdesk_t', 'local', {}),
    ).toMatchObject({ kind: 'local' });

    expect(
      assertLoadTarget(
        'postgresql://postgres.nsdfiprfmhdqhbfxfwpv:pw@aws-1-eu-central-1.pooler.supabase.com:5432/postgres',
        'staging',
        {},
      ),
    ).toMatchObject({ kind: 'staging' });

    expect(
      assertLoadTarget(
        'postgresql://postgres.lfbwhxvwubzeqkztghok:pw@aws-1-eu-central-1.pooler.supabase.com:5432/postgres',
        'production',
        {},
      ),
    ).toMatchObject({ kind: 'production' });

    // Mismatched project ref (staging URL passed with --target production) must be refused
    expect(() =>
      assertLoadTarget(
        'postgresql://postgres.nsdfiprfmhdqhbfxfwpv:pw@aws-1-eu-central-1.pooler.supabase.com:5432/postgres',
        'production',
        {},
      ),
    ).toThrow(/lfbwhxvwubzeqkztghok/);

    // Port 6543 transaction pooler must be refused on both staging and production
    expect(() =>
      assertLoadTarget(
        'postgresql://postgres.nsdfiprfmhdqhbfxfwpv:pw@aws-1-eu-central-1.pooler.supabase.com:6543/postgres',
        'staging',
        {},
      ),
    ).toThrow(/6543/);

    expect(() =>
      assertLoadTarget(
        'postgresql://postgres.lfbwhxvwubzeqkztghok:pw@aws-1-eu-central-1.pooler.supabase.com:6543/postgres',
        'production',
        {},
      ),
    ).toThrow(/6543/);

    expect(() =>
      assertLoadTarget('postgresql://postgres:postgres@127.0.0.1:5432/quizball_room_test_localdesk_t', 'local', {
        PGOPTIONS: '-c default_transaction_read_only=on',
      }),
    ).toThrow(/PGOPTIONS/);
  });

  it('enforces approved PROD_READ_URL roles for production dry runs (no fallback, refuses postgres.<ref> and arbitrary roles)', () => {
    const prodMainUrl =
      'postgresql://postgres.lfbwhxvwubzeqkztghok:pw@aws-1-eu-central-1.pooler.supabase.com:5432/postgres';
    const prodReadUrl =
      'postgresql://qb_ai_readonly.lfbwhxvwubzeqkztghok:pw@aws-1-eu-central-1.pooler.supabase.com:5432/postgres';
    const prodReadUrl2 =
      'postgresql://qb_readonly.lfbwhxvwubzeqkztghok:pw@aws-1-eu-central-1.pooler.supabase.com:5432/postgres';
    const prodUnapprovedRoleUrl =
      'postgresql://service_role.lfbwhxvwubzeqkztghok:pw@aws-1-eu-central-1.pooler.supabase.com:5432/postgres';
    const stagingReadUrl =
      'postgresql://qb_ai_readonly.nsdfiprfmhdqhbfxfwpv:pw@aws-1-eu-central-1.pooler.supabase.com:5432/postgres';

    // Missing PROD_READ_URL on production dry run must refuse even when DATABASE_URL is set (no fallback!)
    expect(() =>
      resolveScriptConnection({ wantedTarget: 'production', write: false, env: { DATABASE_URL: prodMainUrl } }),
    ).toThrow(/PROD_READ_URL/);

    // Main login (postgres.<ref>) inside PROD_READ_URL must be refused
    expect(() => assertProductionReadTarget(prodMainUrl, {})).toThrow(/unapproved role/i);

    // Arbitrary unapproved role (e.g. service_role.<ref>) must also be refused
    expect(() => assertProductionReadTarget(prodUnapprovedRoleUrl, {})).toThrow(/unapproved role/i);

    // Wrong project ref inside PROD_READ_URL must be refused
    expect(() => assertProductionReadTarget(stagingReadUrl, {})).toThrow(/lfbwhxvwubzeqkztghok/);

    // Approved read-only roles on exact production project pass for dry run
    const dryConn = resolveScriptConnection({
      wantedTarget: 'production',
      write: false,
      env: { PROD_READ_URL: prodReadUrl },
    });
    expect(dryConn.envVar).toBe('PROD_READ_URL');
    expect(dryConn.target.kind).toBe('production');
    expect(assertProductionReadTarget(prodReadUrl2, {}).expectedRole).toBe('qb_readonly');

    // Production --write uses DATABASE_URL (main login, port 5432)
    const writeConn = resolveScriptConnection({
      wantedTarget: 'production',
      write: true,
      env: { DATABASE_URL: prodMainUrl },
    });
    expect(writeConn.envVar).toBe('DATABASE_URL');
    expect(writeConn.target.kind).toBe('production');
  });

  it('requires exact --expect-items, --expect-checks, and --expect-cards on production --write and validates whenever provided', () => {
    const base = { plannedItems: 1707, plannedChecks: 7669, plannedCards: 1707 };

    expect(() =>
      assertExpectedTotals({
        target: 'production',
        write: false,
        ...base,
        expectItemsRaw: undefined,
        expectChecksRaw: undefined,
        expectCardsRaw: undefined,
      }),
    ).not.toThrow();

    expect(() =>
      assertExpectedTotals({
        target: 'production',
        write: true,
        ...base,
        expectItemsRaw: undefined,
        expectChecksRaw: '7669',
        expectCardsRaw: '1707',
      }),
    ).toThrow(/--expect-items/);

    expect(() =>
      assertExpectedTotals({
        target: 'production',
        write: true,
        ...base,
        expectItemsRaw: '1707',
        expectChecksRaw: undefined,
        expectCardsRaw: '1707',
      }),
    ).toThrow(/--expect-checks/);

    expect(() =>
      assertExpectedTotals({
        target: 'production',
        write: true,
        ...base,
        expectItemsRaw: '1707',
        expectChecksRaw: '7669',
        expectCardsRaw: undefined,
      }),
    ).toThrow(/--expect-cards/);

    expect(() =>
      assertExpectedTotals({
        target: 'production',
        write: true,
        ...base,
        expectItemsRaw: '1707',
        expectChecksRaw: '7668',
        expectCardsRaw: '1707',
      }),
    ).toThrow(/planned 7669 checks.*7668/);

    expect(() =>
      assertExpectedTotals({
        target: 'production',
        write: true,
        ...base,
        expectItemsRaw: '1707',
        expectChecksRaw: '7669',
        expectCardsRaw: '1707',
      }),
    ).not.toThrow();

    expect(() =>
      assertExpectedTotals({
        target: 'local',
        write: true,
        ...base,
        expectItemsRaw: '1706',
        expectChecksRaw: undefined,
        expectCardsRaw: undefined,
      }),
    ).toThrow(/planned 1707 items.*1706/);
  });

  it('parses RFC-4180 CSV with quoted commas and escaped quotes', () => {
    const rows = parseCsv('a,b,c\n1,"hello, ""world""",ok\n');
    expect(rows).toEqual([{ a: '1', b: 'hello, "world"', c: 'ok' }]);
  });

  it('loads a private dir bundle and plans checks, code checks, table counts, and undo pre-images', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'local-desk-load-'));
    tempDirs.push(dir);
    const homeDir = path.join(dir, 'home');
    mkdirSync(path.join(homeDir, 'gpt'), { recursive: true });

    const q1Id = '11111111-1111-4111-8111-111111111111';
    const q2Id = '22222222-2222-4222-8222-222222222222';
    const q1Payload = {
      type: 'mcq_single',
      options: [
        { text: ALL_12, is_correct: true },
        { text: OTHER_12, is_correct: false },
      ],
    };
    const q2Payload = {
      type: 'mcq_single',
      options: [
        { text: OTHER_12, is_correct: true },
        { text: ALL_12, is_correct: false },
      ],
    };

    writeFileSync(
      path.join(dir, 'check-table.csv'),
      [
        'game,country,id,item,level,a,b,c,d,e,f,g,note',
        `moneyDrop,ge,${q1Id},"Invented Q1",easy,passed,passed,passed,passed,passed,passed,passed,`,
        `moneyDrop,ge,${q2Id},"Invented Q2",medium,not done,passed,passed,failed,not done,passed,passed,"almost the same question: invented"`,
      ].join('\n') + '\n',
    );
    writeFileSync(
      path.join(homeDir, 'home.json'),
      JSON.stringify([
        { type: 'moneyDrop', market: 'ge', id: q1Id, difficulty: 'easy', why: 'Tarnwick club' },
        { type: 'moneyDrop', market: 'ge', id: q2Id, difficulty: 'medium', why: 'Orvel club' },
      ]),
    );
    writeFileSync(
      path.join(homeDir, 'check.json'),
      JSON.stringify([
        { game: 'moneyDrop', country: 'ge', id: q1Id, why: {} },
        { game: 'moneyDrop', country: 'ge', id: q2Id, why: { d: 'almost the same question: invented' } },
      ]),
    );
    writeFileSync(
      path.join(homeDir, 'stamps.json'),
      JSON.stringify({ [q1Id]: { blind: [['claude']] }, [q2Id]: { blind: [] } }),
    );
    writeFileSync(path.join(homeDir, 'gpt', 'second.json'), JSON.stringify({ [q2Id]: 'ok' }));
    writeFileSync(
      path.join(homeDir, 'rows0.json'),
      JSON.stringify([
        { q: { id: q1Id, difficulty: 'easy', prompt: PROMPT_12 }, payload: q1Payload },
        { q: { id: q2Id, difficulty: 'medium', prompt: PROMPT_12 }, payload: q2Payload },
      ]),
    );

    const bundle = loadBundleFromDir(dir);
    expect(bundle.items).toHaveLength(2);
    // q1 has a,b,c,d,e (5); q2 has b,c,d (3)
    expect(bundle.checks).toHaveLength(8);
    expect(bundle.checks.find((c) => c.questionId === q1Id && c.point === 'a')?.seen).toBe(
      seenOf('a', { id: q1Id, difficulty: 'easy', prompt: PROMPT_12, payload: q1Payload }),
    );

    const dbQuestions = new Map<string, DbQuestionRow>([
      [q1Id, { id: q1Id, type: 'mcq_single', difficulty: 'easy', prompt: PROMPT_12, payload: q1Payload, eligible: true }],
      [q2Id, { id: q2Id, type: 'mcq_single', difficulty: 'medium', prompt: PROMPT_12, payload: q2Payload, eligible: true }],
    ]);

    const plan = planLocalDeskLoad({
      target: 'local',
      bundle,
      dbQuestions,
      existingItems: [],
      existingChecks: [],
    });

    expect(plan.itemsToInsert).toHaveLength(2);
    expect(plan.checksToUpsert).toHaveLength(8);
    expect(plan.checksSkippedOld).toBe(0);
    // Money Drop has point f checked by code (no point g)
    expect(plan.codeChecksToUpsert).toHaveLength(2);
    expect(plan.readyAfter).toBe(1);
    expect(plan.table).toEqual([
      { game: 'moneyDrop', market: 'ge', items: 2, allPassed: 1, open: 0, failed: 1 },
    ]);
    expect(plan.undo.addedItems).toHaveLength(2);
    expect(plan.undo.addedChecks).toHaveLength(10);
    expect(plan.undo.addedCards).toHaveLength(2);
    expect(plan.undo.loadedAt).toBeTruthy();
    expect(formatTable(plan.table)).toContain('| Money Drop | ge | 2 | 1 | 0 | 1 |');

    // Undo validation requires loadedAt, manifest counts, and unique keys across all 4 tables
    const withoutLoadedAt = { ...plan.undo, loadedAt: undefined };
    expect(() => validateUndoRecord(withoutLoadedAt)).toThrow();
    expect(() => validateUndoRecord(plan.undo)).not.toThrow();

    // Manifest count mismatch must be refused
    expect(() =>
      validateUndoRecord({ ...plan.undo, counts: { ...plan.undo.counts, cards: plan.undo.counts.cards + 1 } }),
    ).toThrow(/manifest count mismatch/i);

    // Duplicate key in undo file must be refused
    expect(() =>
      validateUndoRecord({
        ...plan.undo,
        counts: { ...plan.undo.counts, items: plan.undo.addedItems.length + 1 },
        addedItems: [...plan.undo.addedItems, plan.undo.addedItems[0]!],
      }),
    ).toThrow(/duplicate item key/i);
  });

  it('detects PostgreSQL 17+ transaction_timeout support and wraps 42501 row-security errors without suggesting BYPASSRLS', () => {
    expect(parseServerVersionNum('160014')).toBe(160014);
    expect(parseServerVersionNum('170002')).toBe(170002);
    expect(() => parseServerVersionNum('')).toThrow(/server_version_num/);
    expect(supportsTransactionTimeout(160014)).toBe(false);
    expect(supportsTransactionTimeout(169999)).toBe(false);
    expect(supportsTransactionTimeout(170000)).toBe(true);
    expect(supportsTransactionTimeout(180000)).toBe(true);

    const rlsDryErr = wrapReadOnlyPermissionError(
      { code: '42501', message: 'query would be affected by row-level security policy for table "local_desk_decisions"' },
      'production',
      false,
    );
    expect(rlsDryErr.message).toMatch(/row-level security/i);
    expect(rlsDryErr.message).toMatch(/do not grant BYPASSRLS/i);

    const rlsWriteErr = wrapReadOnlyPermissionError(
      { code: '42501', message: 'query would be affected by row-level security policy for table "daily_home_items"' },
      'production',
      true,
    );
    expect(rlsWriteErr.message).toMatch(/refusing to proceed with partial visibility/i);
  });
});
