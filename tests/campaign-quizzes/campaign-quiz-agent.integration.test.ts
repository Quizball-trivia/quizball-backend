import { readFile, readdir } from 'node:fs/promises';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CAMPAIGN_QUIZ_LOCALES, EDITION_LOCALES, EDITION_TEXT_FIELDS } from '../../src/modules/campaign-quizzes/campaign-quizzes.editions.js';
import { campaignQuizzesRepo, type CampaignQuizAgentCommitInput } from '../../src/modules/campaign-quizzes/campaign-quizzes.repo.js';
import { campaignQuizRouteParamsSchema } from '../../src/modules/campaign-quizzes/campaign-quizzes.schemas.js';
import { campaignQuizzesService } from '../../src/modules/campaign-quizzes/campaign-quizzes.service.js';

const target = process.env.CAMPAIGN_AGENT_TEST_DATABASE_URL;
const suite = target ? describe : describe.skip;

const USER = '00000000-0000-0000-0000-00000000a6e1';
const id = (n: number) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
const DIFFICULTIES = ['easy', 'easy', 'easy', 'easy', 'medium', 'medium', 'medium', 'hard', 'hard', 'hard'] as const;
const questions = (from: number) => DIFFICULTIES.map((difficulty, index) => ({ id: id(from + index), difficulty }));
/** An invented Arabic-script slug: each Latin letter as an Arabic one. */
const arabicSlug = (base: string) => `اختبار-${base.replace(/[a-z]/g, (letter) => 'ابتثجحخدذرزسشصضطظعغفقكلمنه'[letter.charCodeAt(0) - 97]!)}`;
const slugs = (base: string) => Object.fromEntries(CAMPAIGN_QUIZ_LOCALES.map((locale) => [locale, locale === 'en' || locale === 'ka' ? base : locale === 'ar' ? arabicSlug(base) : `${locale}-${base}`])) as Record<(typeof CAMPAIGN_QUIZ_LOCALES)[number], string>;

const localeColumns = EDITION_LOCALES.flatMap((locale) => [
  ...EDITION_TEXT_FIELDS.map((field) => `${locale}_${field} text`),
  `${locale}_about_blocks jsonb`,
]).join(',\n  ');

const BASE_SCHEMA = `
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
END $$;
CREATE TABLE users (id uuid PRIMARY KEY, nickname text);
CREATE FUNCTION trigger_set_updated_at() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN NEW.updated_at = now(); RETURN NEW; END $f$;
CREATE TABLE categories (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), slug text UNIQUE, name jsonb, is_active boolean DEFAULT true,
  campaign_only boolean DEFAULT false, updated_at timestamptz DEFAULT now());
CREATE TABLE questions (id uuid PRIMARY KEY, category_id uuid, type text, difficulty text, status text, prompt jsonb, explanation jsonb,
  ranked_eligible boolean NOT NULL DEFAULT true, visibility text NOT NULL DEFAULT 'public', created_by uuid, updated_at timestamptz DEFAULT now());
CREATE TABLE question_payloads (question_id uuid PRIMARY KEY REFERENCES questions(id), payload jsonb, updated_at timestamptz DEFAULT now());
CREATE TABLE campaign_quizzes (
  slug text PRIMARY KEY, title text NOT NULL, status text NOT NULL DEFAULT 'draft', created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(), internal_name text NOT NULL, page_category text NOT NULL DEFAULT 'team',
  question_set_slug text NOT NULL, h1 text NOT NULL, lede text, about_heading text, about_blocks jsonb NOT NULL DEFAULT '[]',
  score_cta text, footer_banner_text text, footer_button_label text NOT NULL DEFAULT 'Play Ranked', hero_image_url text,
  hero_image_alt text, seo_title text NOT NULL, meta_description text, og_image_url text, og_image_alt text,
  breadcrumb_label text NOT NULL, locale_mode text NOT NULL DEFAULT 'en_only', scheduled_publish_at timestamptz,
  published_at timestamptz, unpublished_at timestamptz, preview_token uuid NOT NULL DEFAULT gen_random_uuid(),
  hub_order integer NOT NULL DEFAULT 0, created_by uuid, updated_by uuid, question_source text NOT NULL DEFAULT 'existing',
  is_hub_pinned boolean NOT NULL DEFAULT false,
  ${localeColumns}
);
CREATE TRIGGER trg_campaign_quizzes_set_updated_at BEFORE UPDATE ON campaign_quizzes FOR EACH ROW EXECUTE FUNCTION trigger_set_updated_at();
CREATE TABLE campaign_quiz_questions (quiz_slug text NOT NULL REFERENCES campaign_quizzes(slug) ON UPDATE CASCADE ON DELETE CASCADE,
  question_id uuid NOT NULL REFERENCES questions(id), difficulty text NOT NULL, display_order smallint NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (quiz_slug, question_id), UNIQUE (quiz_slug, display_order), UNIQUE (question_id));
CREATE FUNCTION reserve_campaign_quiz_question() RETURNS trigger LANGUAGE plpgsql AS $f$
BEGIN UPDATE questions SET ranked_eligible = false WHERE id = NEW.question_id; RETURN NEW; END $f$;
CREATE TRIGGER trg_reserve_campaign_quiz_question AFTER INSERT OR UPDATE OF question_id ON campaign_quiz_questions
  FOR EACH ROW EXECUTE FUNCTION reserve_campaign_quiz_question();
CREATE TABLE campaign_quiz_revisions (id bigserial PRIMARY KEY, quiz_slug text NOT NULL REFERENCES campaign_quizzes(slug) ON UPDATE CASCADE ON DELETE CASCADE, revision_number integer NOT NULL,
  action text NOT NULL, snapshot jsonb NOT NULL, created_by uuid, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE campaign_quiz_routes (old_slug text PRIMARY KEY CONSTRAINT chk_campaign_quiz_route_slug CHECK (old_slug ~ '^[a-z0-9]+(?:-[a-z0-9]+)*$'), status_code smallint NOT NULL, target_slug text, created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE campaign_quiz_related_pages (quiz_slug text NOT NULL REFERENCES campaign_quizzes(slug) ON UPDATE CASCADE ON DELETE CASCADE,
  related_slug text NOT NULL REFERENCES campaign_quizzes(slug) ON UPDATE CASCADE ON DELETE CASCADE, display_order smallint NOT NULL);
CREATE TABLE campaign_quiz_manual_questions (question_id uuid PRIMARY KEY, quiz_slug text NOT NULL);
`;

// The public tables the hq migrations' DDL needs (as in tests/hq/hq.sql.integration.test.ts).
const HQ_STUBS = `
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN; END IF;
END $$;
-- as on Supabase: the service role bypasses row-level security
ALTER ROLE service_role BYPASSRLS;
ALTER TABLE users ADD COLUMN role text DEFAULT 'user', ADD COLUMN is_deleted boolean DEFAULT false, ADD COLUMN email text,
  ADD COLUMN is_ai boolean DEFAULT false, ADD COLUMN is_seed boolean DEFAULT false, ADD COLUMN is_guest boolean DEFAULT false,
  ADD COLUMN created_at timestamptz DEFAULT now(), ADD COLUMN country text;
CREATE TABLE matches (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), mode text, status text, started_at timestamptz,
  ended_at timestamptz, is_dev boolean DEFAULT false, created_at timestamptz DEFAULT now());
CREATE TABLE match_players (match_id uuid, user_id uuid, seat int);
CREATE TABLE game_feedback (id uuid DEFAULT gen_random_uuid(), user_id uuid, game text, mode text, rating int, comment text,
  locale text, created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now());
CREATE TABLE daily_challenge_completions (user_id uuid, challenge_type text, completed_at timestamptz, score int);
CREATE TABLE guest_daily_completions (guest_id text, challenge_type text, completed_at timestamptz, created_at timestamptz);
CREATE TABLE wl_tournaments (id uuid, config jsonb, is_test boolean DEFAULT false, starts_at timestamptz);
CREATE TABLE wl_answers (tournament_id uuid, user_id uuid, answered_at timestamptz, created_at timestamptz);
CREATE TABLE duel_matches (id uuid, started_at timestamptz, created_at timestamptz);
CREATE TABLE duel_participants (match_id uuid, user_id uuid);
CREATE TABLE room_matches (id uuid, started_at timestamptz, created_at timestamptz, room_id uuid);
CREATE TABLE room_seats (match_id uuid, user_id uuid, room_id uuid, admitted boolean DEFAULT true);
-- as on Supabase: the service role reads and writes public tables
GRANT USAGE ON SCHEMA public TO service_role;
GRANT SELECT ON campaign_quizzes TO service_role;
`;

function commitInput(overrides: Partial<CampaignQuizAgentCommitInput> = {}): CampaignQuizAgentCommitInput {
  const english = Object.fromEntries(EDITION_TEXT_FIELDS.map((field) => [field, `en ${field}`])) as CampaignQuizAgentCommitInput['english'];
  english.about_blocks = [{ id: 'intro', type: 'paragraph', text: 'en body' }];
  const editions: Record<string, unknown> = {};
  for (const locale of EDITION_LOCALES) {
    for (const field of EDITION_TEXT_FIELDS) editions[`${locale}_${field}`] = `${locale} ${field}`;
    editions[`${locale}_about_blocks`] = [{ id: 'intro', type: 'paragraph', text: `${locale} body` }];
  }
  return {
    idempotencyKey: `test:${Math.random().toString(36).slice(2)}-0000000000`,
    action: 'create',
    slug: 'northwick',
    expectedVersion: null,
    internalName: 'Northwick Rovers',
    category: 'team',
    english,
    editions: editions as CampaignQuizAgentCommitInput['editions'],
    heroImageUrl: 'campaign-quizzes/northwick.webp',
    ogImageUrl: null,
    publicSlugs: slugs('northwick'),
    questions: questions(1),
    relatedSlugs: null,
    nextRefreshAt: '2099-01-01T00:00:00.000Z',
    userId: USER,
    revisionSnapshot: () => ({ questions: [] }),
    requestHash: 'a'.repeat(64),
    verify: () => [],
    ...overrides,
  };
}

suite('quiz-page agent writes (isolated local Postgres)', () => {
  let db: ReturnType<typeof postgres>;

  async function claimFor(input: CampaignQuizAgentCommitInput) {
    if (input.action !== 'create' || input.claim) return input.claim;
    const [item] = await db`
      INSERT INTO campaign_quiz_backlog (page_slug, name, kind, status, lease_owner, lease_token, lease_expires_at)
      VALUES (${input.slug}, ${input.internalName}, 'team', 'building', 'test', gen_random_uuid(), now() + interval '10 minutes')
      ON CONFLICT (page_slug) DO UPDATE SET status = 'building', lease_owner = 'test', lease_token = gen_random_uuid(),
        lease_expires_at = now() + interval '10 minutes'
      RETURNING id, lease_token
    `;
    return { backlogId: item.id, leaseToken: item.lease_token };
  }

  /** As the agent does it: a create runs under a work-list claim, and every write is journaled before it is sent. */
  async function commit(input: CampaignQuizAgentCommitInput) {
    const claim = await claimFor(input);
    // The runner settles a refused request before it sends the next one for the same item.
    if (claim) {
      await db`UPDATE campaign_quiz_agent_ops SET status = 'failed'
        WHERE backlog_id = ${claim.backlogId} AND status = 'pending' AND idempotency_key <> ${input.idempotencyKey}`;
    }
    await db`
      INSERT INTO campaign_quiz_agent_ops (backlog_id, quiz_slug, kind, idempotency_key, request_text, request_hash)
      VALUES (${claim?.backlogId ?? null}, ${input.slug}, ${input.action}, ${input.idempotencyKey}, '{}', ${'e'.repeat(64)})
      ON CONFLICT (idempotency_key) DO NOTHING
    `;
    return campaignQuizzesRepo.agentCommit({ ...input, claim });
  }

  async function review(input: Parameters<typeof campaignQuizzesRepo.agentReview>[0]) {
    await db`
      INSERT INTO campaign_quiz_agent_ops (quiz_slug, kind, idempotency_key, request_text, request_hash)
      VALUES (${input.slug}, 'review', ${input.idempotencyKey}, '{}', ${'e'.repeat(64)})
      ON CONFLICT (idempotency_key) DO NOTHING
    `;
    return campaignQuizzesRepo.agentReview(input);
  }

  beforeAll(async () => {
    const url = new URL(target!);
    if (url.hostname !== '127.0.0.1' || !url.pathname.startsWith('/rehearsal_')) {
      throw new Error('These tests need an isolated local rehearsal database');
    }
    if (process.env.DATABASE_URL !== target) throw new Error('Repository and fixture must use the same database');
    db = postgres(target!, { max: 2, onnotice: () => {} });
    await db.unsafe('DROP SCHEMA IF EXISTS hq CASCADE; DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    await db.unsafe(BASE_SCHEMA);
    await db.unsafe(HQ_STUBS);
    // HQ (every hq migration) and the quiz-page migrations, in release order. HQ functions that read tables these
    // tests don't have are only compiled when called.
    const dir = new URL('../../supabase/migrations/', import.meta.url);
    const files = (await readdir(dir))
      .filter((name) => /^\d+_hq_.*\.sql$/.test(name) || /^202611101[238]\d{4}_campaign_quiz_.*\.sql$/.test(name)
        || /^\d+_(?:\w+_locale_check_campaign_quiz_slugs|campaign_quiz_(?:slugs|routes)_ar(?:_validate)?)\.sql$/.test(name))
      .sort();
    await db.begin(async (tx) => {
      await tx.unsafe('SET LOCAL check_function_bodies = off');
      for (const file of files) await tx.unsafe(await readFile(new URL(file, dir), 'utf8'));
    });
  });

  beforeEach(async () => {
    await db.unsafe(`DELETE FROM hq.events; DELETE FROM hq.messages; UPDATE campaign_quiz_backlog SET hq_task_id = NULL; DELETE FROM hq.tasks;
      UPDATE hq.members SET status = 'active' WHERE slug = 'quiz-pages';
      DELETE FROM hq.members WHERE runtime = 'quiz_pages' AND slug <> 'quiz-pages';`);
    await db.unsafe(`TRUNCATE campaign_quiz_agent_ops, campaign_quiz_backlog, campaign_quiz_agent_commits, campaign_quiz_revisions, campaign_quiz_routes, campaign_quiz_related_pages,
      campaign_quiz_set_versions, campaign_quiz_slugs, campaign_quiz_questions, campaign_quizzes, question_payloads, questions CASCADE`);
    for (let n = 1; n <= 30; n += 1) {
      const text = (en: string) => Object.fromEntries(CAMPAIGN_QUIZ_LOCALES.map((locale) => [locale, `${locale} ${en}`]));
      await db`INSERT INTO questions (id, type, difficulty, status, prompt, explanation)
        VALUES (${id(n)}, 'mcq_single', 'easy', 'published', ${db.json(text(`q${n}`))}, ${db.json(text(`e${n}`))})`;
      await db`INSERT INTO question_payloads (question_id, payload) VALUES (${id(n)}, ${db.json({ type: 'mcq_single', options: [] })})`;
    }
  });

  afterAll(async () => {
    await db?.end();
  });

  it('sends hub details only on changes, including direct translation writes, eligibility and scheduled pages', async () => {
    const load = campaignQuizzesRepo.listPublishedPageQuestions;
    await db`INSERT INTO campaign_quizzes (slug, title, status, internal_name, question_set_slug, h1, seo_title, breadcrumb_label)
      VALUES ('northwick', 'Club', 'published', 'Club', 'northwick', 'Club', 'Club', 'Club')`;
    await db`UPDATE questions SET ranked_eligible = false`;
    await db`INSERT INTO campaign_quiz_questions (quiz_slug, question_id, difficulty, display_order)
      SELECT 'northwick', id, 'easy', row_number() OVER (ORDER BY id) FROM questions ORDER BY id LIMIT 10`;
    const first = await load();
    expect(first.rows).toHaveLength(10);
    expect(await load(first.revision)).toEqual({ revision: first.revision, rows: null });
    const questionId = first.rows![0].id;
    await db`UPDATE question_payloads SET payload = payload || '{"updated":true}'::jsonb WHERE question_id = ${questionId}`;
    const edited = await load(first.revision);
    expect(edited.rows?.[0].payload).toMatchObject({ updated: true });
    await db`UPDATE questions SET prompt = '{"en":"Edited"}'::jsonb WHERE id = ${questionId}`;
    const changed = await load(edited.revision);
    expect(changed.rows?.[0].prompt).toEqual({ en: 'Edited' });
    await db`UPDATE questions SET ranked_eligible = true WHERE id = ${questionId}`;
    const reduced = await load(changed.revision);
    expect(reduced.rows).toHaveLength(9);
    await db`UPDATE campaign_quizzes SET scheduled_publish_at = now() + interval '1 day'`;
    const hidden = await load(reduced.revision);
    expect(hidden.rows).toEqual([]);
    expect((await load(hidden.revision)).rows).toBeNull();
  });

  it('creates a page with every language, URL, question, version, revision and ledger entry in one go', async () => {
    expect(await commit(commitInput())).toMatchObject({ kind: 'committed' });
    const [page] = await db`SELECT status, managed_by, version, fr_lede, locale_mode, next_refresh_at, content_modified_at FROM campaign_quizzes`;
    expect(page).toMatchObject({ status: 'published', managed_by: 'agent', fr_lede: 'fr lede', locale_mode: 'en_ka' });
    expect(page.content_modified_at).not.toBeNull();
    expect(await db`SELECT locale, public_slug FROM campaign_quiz_slugs ORDER BY locale`).toHaveLength(CAMPAIGN_QUIZ_LOCALES.length);
    const [set] = await db`SELECT version, jsonb_array_length(questions) AS count FROM campaign_quiz_set_versions`;
    expect(set).toMatchObject({ version: 1, count: 10 });
    expect((await db`SELECT count(*)::int AS n FROM questions WHERE ranked_eligible = false`)[0].n).toBe(10);
    expect((await db`SELECT action FROM campaign_quiz_revisions`).map((row) => row.action)).toEqual(['published']);
    expect((await db`SELECT action FROM campaign_quiz_agent_commits`).map((row) => row.action)).toEqual(['create']);
  });

  it('replays a retried key without writing again, and refuses a second create of the same slug', async () => {
    const input = commitInput();
    await commit(input);
    expect(await commit(input)).toMatchObject({ kind: 'replayed', slug: 'northwick', action: 'create' });
    await expect(commit({ ...input, requestHash: 'b'.repeat(64) })).rejects.toMatchObject({ statusCode: 409 });
    await expect(commit(commitInput())).rejects.toMatchObject({ statusCode: 409 });
    expect((await db`SELECT count(*)::int AS n FROM campaign_quiz_revisions`)[0].n).toBe(1);
  });

  it('rotates questions as a new set version and moves the content date; a stale or locked refresh writes nothing', async () => {
    await commit(commitInput());
    const [{ version, content_modified_at: before }] = await db`SELECT version, content_modified_at FROM campaign_quizzes`;
    await new Promise((resolve) => setTimeout(resolve, 20));

    const rotated = [...questions(1).slice(0, 6), ...questions(11).slice(6)];
    await expect(commit(commitInput({ action: 'refresh', expectedVersion: version - 1, questions: rotated })))
      .rejects.toMatchObject({ statusCode: 409 });
    expect((await db`SELECT count(*)::int AS n FROM campaign_quiz_set_versions`)[0].n).toBe(1);

    await commit(commitInput({ action: 'refresh', expectedVersion: version, questions: rotated }));
    const versions = await db`SELECT version, questions->9->>'question_id' AS last FROM campaign_quiz_set_versions ORDER BY version`;
    expect(versions.map((row) => row.last)).toEqual([id(10), id(20)]);
    const [after] = await db`SELECT version, content_modified_at FROM campaign_quizzes`;
    expect(after.content_modified_at.getTime()).toBeGreaterThan(before.getTime());

    await db`UPDATE campaign_quizzes SET agent_locked = true`;
    const [{ version: locked }] = await db`SELECT version FROM campaign_quizzes`;
    await expect(commit(commitInput({ action: 'refresh', expectedVersion: locked, questions: questions(1) })))
      .rejects.toMatchObject({ statusCode: 409, details: { reason: 'locked' } });
  });

  it('a recheck that fails inside the transaction writes nothing; two identical requests at once write once', async () => {
    await expect(commit(commitInput({ verify: () => ['fr question changed'] })))
      .rejects.toMatchObject({ statusCode: 422 });
    expect((await db`SELECT count(*)::int AS n FROM campaign_quizzes`)[0].n).toBe(0);

    const created = commitInput();
    const input = { ...created, claim: await claimFor(created) };
    const results = await Promise.all([commit(input), commit(input)]);
    expect(results.map((result) => result.kind).sort()).toEqual(['committed', 'replayed']);
    const [{ version }] = await db`SELECT version FROM campaign_quizzes`;
    expect(results.find((result) => result.kind === 'committed')).toMatchObject({ version });
    expect((await db`SELECT count(*)::int AS n FROM campaign_quiz_revisions`)[0].n).toBe(1);
  });

  it('a review with no change moves only the review dates, never the content date', async () => {
    await commit(commitInput());
    const [page] = await db`SELECT version, content_modified_at FROM campaign_quizzes`;
    await review({ idempotencyKey: 'test:review-000000000001', requestHash: 'c'.repeat(64), slug: 'northwick', expectedVersion: page.version, nextRefreshAt: '2099-02-01T00:00:00.000Z' });
    const [after] = await db`SELECT content_modified_at, next_refresh_at FROM campaign_quizzes`;
    expect(after.content_modified_at.getTime()).toBe(page.content_modified_at.getTime());
    expect(after.next_refresh_at.toISOString()).toBe('2099-02-01T00:00:00.000Z');
  });

  it('refuses questions another page holds and URLs another page answers to, leaving nothing behind', async () => {
    await commit(commitInput());
    await expect(commit(commitInput({ slug: 'southby', publicSlugs: slugs('southby') })))
      .rejects.toMatchObject({ statusCode: 409 });
    await expect(commit(commitInput({
      slug: 'southby',
      publicSlugs: { ...slugs('southby'), fr: 'fr-northwick' },
      questions: questions(11),
    }))).rejects.toMatchObject({ statusCode: 409 });
    expect((await db`SELECT count(*)::int AS n FROM campaign_quizzes WHERE slug = 'southby'`)[0].n).toBe(0);
    expect((await db`SELECT count(*)::int AS n FROM campaign_quiz_slugs WHERE quiz_slug = 'southby'`)[0].n).toBe(0);
  });

  it('a CMS save over a newer version is refused; a save writes the languages it carries and keeps published URLs', async () => {
    await commit(commitInput());
    const [{ version }] = await db`SELECT version FROM campaign_quizzes`;
    const form = {
      internal_name: 'Northwick Rovers', slug: 'northwick', category: 'team' as const, h1: 'en h1', lede: 'en lede',
      question_source: 'existing' as const, question_set_slug: 'northwick', manual_questions: [], about_heading: 'en about',
      about_blocks: [{ id: 'intro', type: 'paragraph' as const, text: 'en body' }], score_cta: 'en {score}',
      footer_banner_text: 'en banner', footer_button_label: 'en play', related_slugs: [], hero_image_url: 'campaign-quizzes/northwick.webp',
      hero_image_alt: 'en alt', seo_title: 'en seo', meta_description: 'en meta', og_image_url: null, og_image_alt: null,
      breadcrumb_label: 'en label', locale_mode: 'en_ka' as const,
    };
    await expect(campaignQuizzesRepo.updateAdminPage('northwick', form, USER, { expectedVersion: version - 1 }))
      .rejects.toMatchObject({ statusCode: 409 });

    await campaignQuizzesRepo.updateAdminPage('northwick', form, USER, {
      expectedVersion: version,
      editions: { fr_h1: 'Quiz Northwick', fr_lede: 'Nouveau chapeau' },
    });
    const [page] = await db`SELECT fr_h1, fr_lede, fr_seo_title, de_h1 FROM campaign_quizzes`;
    expect(page).toEqual({ fr_h1: 'Quiz Northwick', fr_lede: 'Nouveau chapeau', fr_seo_title: 'fr seo_title', de_h1: 'de h1' });

    const [{ version: next }] = await db`SELECT version FROM campaign_quizzes`;
    await expect(campaignQuizzesRepo.updateAdminPage('northwick', form, USER, { expectedVersion: next, publicSlugs: { fr: 'quiz-northwick' } }))
      .rejects.toMatchObject({ statusCode: 409 });
    expect((await db`SELECT public_slug FROM campaign_quiz_slugs WHERE locale = 'fr'`)[0].public_slug).toBe('fr-northwick');
  });

  it('refuses an old CMS save at the row lock, keeps a deleted page\'s localized URLs answering, dates related-link changes', async () => {
    await commit(commitInput());
    const form = {
      internal_name: 'Northwick Rovers', slug: 'northwick', category: 'team' as const, h1: 'en h1', lede: 'en lede',
      question_source: 'existing' as const, question_set_slug: 'northwick', manual_questions: [], about_heading: 'en about',
      about_blocks: [{ id: 'intro', type: 'paragraph' as const, text: 'en body' }], score_cta: 'en {score}',
      footer_banner_text: 'en banner', footer_button_label: 'en play', related_slugs: [], hero_image_url: 'campaign-quizzes/northwick.webp',
      hero_image_alt: 'en alt', seo_title: 'en seo', meta_description: 'en meta', og_image_url: null, og_image_alt: null,
      breadcrumb_label: 'en label', locale_mode: 'en_ka' as const,
    };
    await expect(campaignQuizzesRepo.updateAdminPage('northwick', form, USER)).rejects.toMatchObject({ statusCode: 409 });

    await commit(commitInput({ slug: 'southby', publicSlugs: slugs('southby'), questions: questions(11) }));
    const [{ content_modified_at: before }] = await db`SELECT content_modified_at FROM campaign_quizzes WHERE slug = 'northwick'`;
    await new Promise((resolve) => setTimeout(resolve, 20));
    const [{ version }] = await db`SELECT version FROM campaign_quizzes WHERE slug = 'northwick'`;
    await commit(commitInput({ action: 'refresh', expectedVersion: version, relatedSlugs: ['southby'] }));
    const [{ content_modified_at: after }] = await db`SELECT content_modified_at FROM campaign_quizzes WHERE slug = 'northwick'`;
    expect(after.getTime()).toBeGreaterThan(before.getTime());

    await db`DELETE FROM campaign_quiz_related_pages`;
    await campaignQuizzesRepo.retire('southby', { route_mode: 'gone' } as never, USER, true);
    const routes = await db`SELECT old_slug, status_code FROM campaign_quiz_routes ORDER BY old_slug`;
    expect(routes.map((route) => route.old_slug)).toEqual(expect.arrayContaining(['southby', 'fr-southby', 'tr-southby', arabicSlug('southby')]));
    expect(routes.every((route) => route.status_code === 410)).toBe(true);
    const old = campaignQuizRouteParamsSchema.parse({ slug: arabicSlug('southby') }).slug;
    expect(await campaignQuizzesService.resolveRoute(old, 'ar', old)).toMatchObject({ kind: 'gone' });
  });

  it('a CMS rename carries the set, its versions and its default URLs; localized URLs stay', async () => {
    await commit(commitInput());
    const [{ version }] = await db`SELECT version FROM campaign_quizzes`;
    const form = {
      internal_name: 'Northwick Rovers', slug: 'northwick-fc', category: 'team' as const, h1: 'en h1', lede: 'en lede',
      question_source: 'existing' as const, question_set_slug: 'northwick', manual_questions: [], about_heading: 'en about',
      about_blocks: [{ id: 'intro', type: 'paragraph' as const, text: 'en body' }], score_cta: 'en {score}',
      footer_banner_text: 'en banner', footer_button_label: 'en play', related_slugs: [], hero_image_url: 'campaign-quizzes/northwick.webp',
      hero_image_alt: 'en alt', seo_title: 'en seo', meta_description: 'en meta', og_image_url: null, og_image_alt: null,
      breadcrumb_label: 'en label', locale_mode: 'en_ka' as const,
    };
    await campaignQuizzesRepo.updateAdminPage('northwick', form, USER, { expectedVersion: version, publicSlugs: { en: 'northwick' } });
    const [page] = await db`SELECT slug, question_set_slug FROM campaign_quizzes`;
    expect(page).toEqual({ slug: 'northwick-fc', question_set_slug: 'northwick-fc' });
    expect((await db`SELECT count(*)::int AS n FROM campaign_quiz_questions WHERE quiz_slug = 'northwick-fc'`)[0].n).toBe(10);
    expect((await db`SELECT set_slug, count(*)::int AS n FROM campaign_quiz_set_versions GROUP BY 1`)).toEqual([{ set_slug: 'northwick-fc', n: 1 }]);
    const urls = Object.fromEntries((await db`SELECT locale, public_slug FROM campaign_quiz_slugs`).map((row) => [row.locale, row.public_slug]));
    expect(urls).toMatchObject({ en: 'northwick-fc', ka: 'northwick-fc', fr: 'fr-northwick' });
    expect((await db`SELECT target_slug FROM campaign_quiz_routes WHERE old_slug = 'northwick'`)[0].target_slug).toBe('northwick-fc');
  });

  it('hands out backlog items in priority order, once each, with a fresh token; takeovers count; the cap holds', async () => {
    await db`INSERT INTO campaign_quiz_backlog (page_slug, name, kind, priority) VALUES ('southby', 'Southby', 'team', 2), ('northwick', 'Northwick', 'team', 1)`;
    const claim = async (owner: string, max = 3) =>
      (await db`SELECT id, page_slug, attempts, lease_token FROM claim_campaign_quiz_backlog(${owner}, 600, ${max})`)[0] ?? null;
    const first = await claim('a');
    expect(first?.page_slug).toBe('northwick');
    const [second, none] = await Promise.all([claim('b'), claim('c')]);
    expect([second?.page_slug, none?.page_slug].filter(Boolean)).toEqual(['southby']);

    await db`UPDATE campaign_quiz_backlog SET lease_expires_at = now() - interval '1 second' WHERE page_slug = 'northwick'`;
    const takeover = await claim('d');
    expect(takeover).toMatchObject({ page_slug: 'northwick', attempts: 2 });
    expect(takeover!.lease_token).not.toBe(first!.lease_token);
    const beat = async (id: string, token: string) =>
      (await db`SELECT heartbeat_campaign_quiz_backlog(${id}::uuid, ${token}::uuid, 600, 'copy', '{"step":2}'::jsonb) AS ok`)[0].ok;
    expect(await beat(first!.id, first!.lease_token)).toBe(false);
    expect(await beat(takeover!.id, takeover!.lease_token)).toBe(true);

    expect((await db`SELECT fail_campaign_quiz_backlog(${takeover!.id}::uuid, ${takeover!.lease_token}::uuid, 'copy failed', 0, 2) AS ok`)[0].ok).toBe(true);
    expect((await db`SELECT status, last_error FROM campaign_quiz_backlog WHERE page_slug = 'northwick'`)[0]).toMatchObject({ status: 'held', last_error: 'copy failed' });
    await expect(db`SELECT claim_campaign_quiz_backlog(' ', 600, 3)`).rejects.toThrow(/owner is required/);
    await expect(db`SELECT claim_campaign_quiz_backlog('x', 5, 3)`).rejects.toThrow(/lease must be/);
  });

  it('publishes a create only under a live claim, finishing the item in the same transaction; operations are write-once', async () => {
    const [item] = await db`INSERT INTO campaign_quiz_backlog (page_slug, name, kind) VALUES ('northwick', 'Northwick', 'team') RETURNING id`;
    const [claimed] = await db`SELECT lease_token FROM claim_campaign_quiz_backlog('runner', 600, 3)`;
    await expect(commit(commitInput({ claim: { backlogId: item.id, leaseToken: '00000000-0000-0000-0000-0000000000ff' } })))
      .rejects.toMatchObject({ statusCode: 409, details: { reason: 'claim_lost' } });
    expect((await db`SELECT count(*)::int AS n FROM campaign_quizzes`)[0].n).toBe(0);
    await commit(commitInput({ claim: { backlogId: item.id, leaseToken: claimed.lease_token } }));
    const [done] = await db`SELECT status, lease_token, result FROM campaign_quiz_backlog WHERE id = ${item.id}`;
    expect(done).toMatchObject({ status: 'published', lease_token: null });
    expect(done.result.version).toBeGreaterThan(0);

    const [op] = await db`INSERT INTO campaign_quiz_agent_ops (backlog_id, quiz_slug, kind, idempotency_key, request_text, request_hash)
      VALUES (${item.id}, 'northwick', 'create', 'test:op-0000000000001', '{}', ${'a'.repeat(64)}) RETURNING id`;
    await expect(db`INSERT INTO campaign_quiz_agent_ops (backlog_id, quiz_slug, kind, idempotency_key, request_text, request_hash)
      VALUES (${item.id}, 'northwick', 'create', 'test:op-0000000000002', '{}', ${'b'.repeat(64)})`).rejects.toThrow();
    await expect(db`UPDATE campaign_quiz_agent_ops SET request_text = '{"x":1}' WHERE id = ${op.id}`).rejects.toThrow(/never change/);
    await db`UPDATE campaign_quiz_agent_ops SET status = 'committed', response = '{"version":3}' WHERE id = ${op.id}`;
    await expect(db`UPDATE campaign_quiz_agent_ops SET status = 'failed' WHERE id = ${op.id}`).rejects.toThrow(/stays settled/);
    await expect(db`UPDATE campaign_quiz_agent_ops SET backlog_id = NULL WHERE id = ${op.id}`).rejects.toThrow(/never change/);
  });

  it('settles the agent\'s journal entry in the publish transaction, refuses a request settled as failed, and checks dates first-time only', async () => {
    const [item] = await db`INSERT INTO campaign_quiz_backlog (page_slug, name, kind) VALUES ('northwick', 'Northwick', 'team') RETURNING id`;
    const [claimed] = await db`SELECT lease_token FROM claim_campaign_quiz_backlog('runner', 600, 3)`;
    const input = commitInput({ idempotencyKey: 'test:journal-00000001', claim: { backlogId: item.id, leaseToken: claimed.lease_token } });
    await db`INSERT INTO campaign_quiz_agent_ops (backlog_id, quiz_slug, kind, idempotency_key, request_text, request_hash)
      VALUES (${item.id}, 'northwick', 'create', ${input.idempotencyKey}, '{}', ${'a'.repeat(64)})`;
    await expect(commit({ ...input, nextRefreshAt: '2020-01-01T00:00:00.000Z' })).rejects.toMatchObject({ statusCode: 422 });
    await commit(input);
    expect((await db`SELECT status, response FROM campaign_quiz_agent_ops WHERE idempotency_key = ${input.idempotencyKey}`)[0])
      .toMatchObject({ status: 'committed', response: { action: 'create', replayed: false } });
    expect(await commit({ ...input, nextRefreshAt: '2020-01-01T00:00:00.000Z', requestHash: input.requestHash }))
      .toMatchObject({ kind: 'replayed' });

    const [other] = await db`INSERT INTO campaign_quiz_backlog (page_slug, name, kind) VALUES ('southby', 'Southby', 'team') RETURNING id`;
    const [claim2] = await db`SELECT lease_token FROM claim_campaign_quiz_backlog('runner', 600, 3)`;
    await db`INSERT INTO campaign_quiz_agent_ops (backlog_id, quiz_slug, kind, idempotency_key, request_text, request_hash, status)
      VALUES (${other.id}, 'southby', 'create', 'test:journal-00000002', '{}', ${'b'.repeat(64)}, 'failed')`;
    await expect(commit(commitInput({
      slug: 'southby', publicSlugs: slugs('southby'), questions: questions(11), idempotencyKey: 'test:journal-00000002',
      claim: { backlogId: other.id, leaseToken: claim2.lease_token },
    }))).rejects.toMatchObject({ statusCode: 409, details: { reason: 'op_failed' } });
  });

  it('a paused build hands its claim back without spending an attempt; the agent can lock itself out of a page', async () => {
    await db`INSERT INTO campaign_quiz_backlog (page_slug, name, kind) VALUES ('northwick', 'Northwick', 'team')`;
    const [claimed] = await db`SELECT id, lease_token, attempts FROM claim_campaign_quiz_backlog('runner', 600, 3)`;
    expect(claimed.attempts).toBe(1);
    expect((await db`SELECT release_campaign_quiz_backlog(${claimed.id}::uuid, ${claimed.lease_token}::uuid) AS ok`)[0].ok).toBe(true);
    expect((await db`SELECT status, attempts, not_before IS NOT NULL AS later FROM campaign_quiz_backlog`)[0]).toEqual({ status: 'queued', attempts: 0, later: true });

    await commit(commitInput());
    expect(await campaignQuizzesRepo.agentLock('northwick', 'a question failed the fact-check and has no replacement', USER)).toBe(true);
    expect((await db`SELECT agent_locked FROM campaign_quizzes`)[0].agent_locked).toBe(true);
    expect(await campaignQuizzesRepo.agentLock('nowhere', 'x', USER)).toBe(false);
  });

  it('refuses a write the agent did not journal, or whose journal entry describes another write', async () => {
    const [item] = await db`INSERT INTO campaign_quiz_backlog (page_slug, name, kind, status, lease_owner, lease_token, lease_expires_at)
      VALUES ('northwick', 'Northwick', 'team', 'building', 'x', gen_random_uuid(), now() + interval '10 minutes') RETURNING id, lease_token`;
    const claim = { backlogId: item.id, leaseToken: item.lease_token };
    await expect(campaignQuizzesRepo.agentCommit(commitInput({ idempotencyKey: 'test:unjournaled-0001', claim })))
      .rejects.toMatchObject({ statusCode: 409, details: { reason: 'op_missing' } });
    await db`INSERT INTO campaign_quiz_agent_ops (backlog_id, quiz_slug, kind, idempotency_key, request_text, request_hash)
      VALUES (${item.id}, 'southby', 'create', 'test:mismatched-00001', '{}', ${'f'.repeat(64)})`;
    await expect(campaignQuizzesRepo.agentCommit(commitInput({ idempotencyKey: 'test:mismatched-00001', claim })))
      .rejects.toMatchObject({ statusCode: 409, details: { reason: 'op_mismatch' } });
    await expect(campaignQuizzesRepo.agentCommit(commitInput({ idempotencyKey: 'test:noclaim-0000001', claim: undefined })))
      .rejects.toMatchObject({ statusCode: 409, details: { reason: 'claim_missing' } });
    expect((await db`SELECT count(*)::int AS n FROM campaign_quizzes`)[0].n).toBe(0);
  });

  it('keeps a version per real set change only, and a deleted page takes its versions and URLs with it', async () => {
    await commit(commitInput());
    await db.begin(async (tx) => {
      await tx`DELETE FROM campaign_quiz_questions WHERE quiz_slug = 'northwick'`;
      for (const [index, question] of questions(1).entries()) {
        await tx`INSERT INTO campaign_quiz_questions (quiz_slug, question_id, difficulty, display_order)
          VALUES ('northwick', ${question.id}, ${question.difficulty}, ${index + 1})`;
      }
    });
    expect((await db`SELECT count(*)::int AS n FROM campaign_quiz_set_versions`)[0].n).toBe(1);
    await db`DELETE FROM campaign_quizzes WHERE slug = 'northwick'`;
    expect((await db`SELECT count(*)::int AS n FROM campaign_quiz_set_versions`)[0].n).toBe(0);
    expect((await db`SELECT count(*)::int AS n FROM campaign_quiz_slugs`)[0].n).toBe(0);
  });
  describe('the HQ report (quiz-page agent under the Director)', () => {
    const member = async () => (await db`SELECT id FROM hq.members WHERE slug = 'quiz-pages'`)[0].id as string;
    const tasks = () => db`SELECT id, number, title, status, review_state, ref, result, claim_token FROM hq.tasks WHERE kind = 'task' ORDER BY number`;
    const refreshOf = (version: number, overrides: Partial<CampaignQuizAgentCommitInput> = {}) =>
      commitInput({ action: 'refresh', expectedVersion: version, questions: questions(11), ...overrides });
    const requested = async (title = 'Build a page for Northwick Rovers') => {
      const [t] = await db`INSERT INTO hq.tasks (title, status, kind, assignee_id, founder_approved_at)
        VALUES (${title}, 'todo', 'task', ${await member()}, now()) RETURNING id`;
      return t.id as string;
    };
    const intake = async () => (await db`SELECT * FROM hq.quiz_pages_intake('test-runner')`)[0];

    it('files every published page as finished work for the Director, once', async () => {
      const input = commitInput();
      await commit(input);
      await commit(input);
      const [report] = await tasks();
      const [{ version }] = await db`SELECT version FROM campaign_quizzes`;
      expect(await tasks()).toHaveLength(1);
      expect(report).toMatchObject({ status: 'done', review_state: null, title: `Published quiz page: Northwick Rovers (v${version})` });
      expect(report.ref).toMatchObject({ quiz_page: 'northwick', version, action: 'create', op_key: input.idempotencyKey });
      expect((await db`SELECT number FROM hq.director_unreviewed_work(10)`).map((row) => row.number)).toEqual([report.number]);
    });

    it('a newer version supersedes the unreviewed report of the older one', async () => {
      await commit(commitInput());
      const [{ version }] = await db`SELECT version FROM campaign_quizzes`;
      await commit(refreshOf(version, { hq: { action: 'refresh', title: 'Refreshed quiz page: Northwick Rovers', result: 'Rotated 4 questions.' } }));
      const [older, newer] = await tasks();
      expect(older.review_state).toBe('superseded');
      expect(newer).toMatchObject({ review_state: null, result: 'Rotated 4 questions.' });
      expect((await db`SELECT id FROM hq.director_unreviewed_work(10)`).map((row) => row.id)).toEqual([newer.id]);
    });

    it('publishes nothing while the agent is paused in HQ', async () => {
      await db`UPDATE hq.members SET status = 'paused' WHERE slug = 'quiz-pages'`;
      await expect(commit(commitInput())).rejects.toMatchObject({ details: { reason: 'agent_paused' } });
      expect(await db`SELECT slug FROM campaign_quizzes`).toHaveLength(0);
      expect(await tasks()).toHaveLength(0);
    });

    it('a requested page waits on the build list and finishes its own task', async () => {
      const taskId = await requested();
      const claimed = await intake();
      expect(claimed.id).toBe(taskId);
      const [{ backlog }] = await db`SELECT hq.quiz_pages_enqueue(${taskId}, ${claimed.claim_token}, 'northwick', 'Northwick Rovers', 'team', '{}') AS backlog`;
      const [item] = await db`SELECT priority, hq_task_id FROM campaign_quiz_backlog WHERE id = ${backlog}`;
      expect(item).toMatchObject({ priority: 1, hq_task_id: taskId });
      expect((await tasks())[0]).toMatchObject({ status: 'in_progress', claim_token: null });

      const [lease] = await db`UPDATE campaign_quiz_backlog SET status = 'building', lease_owner = 'test', lease_token = gen_random_uuid(),
        lease_expires_at = now() + interval '10 minutes' WHERE id = ${backlog} RETURNING lease_token`;
      await commit(commitInput({ claim: { backlogId: backlog, leaseToken: lease.lease_token },
        hq: { action: 'create', title: 'Published quiz page: Northwick Rovers', result: '8 languages live.' } }));
      const all = await tasks();
      expect(all).toHaveLength(1);
      expect(all[0]).toMatchObject({ id: taskId, status: 'done', result: '8 languages live.', title: 'Build a page for Northwick Rovers' });
    });

    it('a cancelled request stops the page from publishing', async () => {
      const taskId = await requested();
      const claimed = await intake();
      const [{ backlog }] = await db`SELECT hq.quiz_pages_enqueue(${taskId}, ${claimed.claim_token}, 'northwick', 'Northwick Rovers', 'team', '{}') AS backlog`;
      const [lease] = await db`UPDATE campaign_quiz_backlog SET status = 'building', lease_owner = 'test', lease_token = gen_random_uuid(),
        lease_expires_at = now() + interval '10 minutes' WHERE id = ${backlog} RETURNING lease_token`;
      await db`UPDATE hq.tasks SET status = 'cancelled' WHERE id = ${taskId}`;
      await expect(commit(commitInput({ claim: { backlogId: backlog, leaseToken: lease.lease_token } })))
        .rejects.toMatchObject({ details: { reason: 'hq_task_lost' } });
      expect(await db`SELECT slug FROM campaign_quizzes`).toHaveLength(0);
    });

    it('takes only approved work or its own reports sent back, and reworks them under its claim', async () => {
      const id = await member();
      await db`INSERT INTO hq.tasks (title, status, kind, assignee_id) VALUES ('Unapproved idea', 'todo', 'task', ${id})`;
      expect(await intake()).toBeUndefined();

      await commit(commitInput());
      const [report] = await tasks();
      await db`UPDATE hq.tasks SET status = 'todo', completed_at = NULL, review_state = 'reopened', review_note = 'Fix the German lede'
        WHERE id = ${report.id}`;
      const claimed = await intake();
      expect(claimed.id).toBe(report.id);
      expect(await intake()).toBeUndefined();

      const [{ version }] = await db`SELECT version FROM campaign_quizzes`;
      const rework = (claimToken: string) => refreshOf(version, {
        hq: { action: 'repair', title: 'Reworked quiz page: Northwick Rovers', result: 'Rewrote the German lede.', task: { id: report.id, claimToken } },
      });
      await expect(commit(rework('00000000-0000-0000-0000-000000000bad'))).rejects.toMatchObject({ details: { reason: 'hq_task_lost' } });
      await commit(rework(claimed.claim_token));
      const [after] = await db`SELECT status, review_state, result, ref FROM hq.tasks WHERE id = ${report.id}`;
      expect(after).toMatchObject({ status: 'done', review_state: null, result: 'Rewrote the German lede.' });
      expect(after.ref.action).toBe('repair');
      expect(after.ref.version).toBeGreaterThan(version);
    });

    it('runs every pipeline call as the service role the runner uses', async () => {
      const taskId = await requested();
      await db.begin(async (tx) => {
        await tx.unsafe('SET LOCAL ROLE service_role');
        const [claimed] = await tx`SELECT * FROM hq.quiz_pages_intake('test-runner')`;
        expect(claimed.id).toBe(taskId);
        expect((await tx`SELECT hq.quiz_pages_heartbeat(${taskId}, ${claimed.claim_token}) AS ok`)[0].ok).toBe(true);
        await tx`SELECT hq.quiz_pages_enqueue(${taskId}, ${claimed.claim_token}, 'northwick', 'Northwick Rovers', 'team', '{}')`;
      });
      const [again] = await db`INSERT INTO hq.tasks (title, status, kind, assignee_id, founder_approved_at)
        VALUES ('Something else', 'todo', 'task', ${await member()}, now()) RETURNING id`;
      await db.begin(async (tx) => {
        await tx.unsafe('SET LOCAL ROLE service_role');
        const [claimed] = await tx`SELECT * FROM hq.quiz_pages_intake('test-runner')`;
        expect(claimed.id).toBe(again.id);
        expect((await tx`SELECT hq.quiz_pages_release(${again.id}, ${claimed.claim_token}, 'blocked', 'Not quiz-page work.') AS ok`)[0].ok).toBe(true);
      });
    });

    it('an archived agent publishes nothing, and a founder-approved idea for it is taken like a task', async () => {
      await db`UPDATE hq.members SET status = 'archived' WHERE slug = 'quiz-pages'`;
      await expect(commit(commitInput())).rejects.toMatchObject({ details: { reason: 'agent_paused' } });
      await db`UPDATE hq.members SET status = 'active' WHERE slug = 'quiz-pages'`;
      const [idea] = await db`INSERT INTO hq.tasks (title, status, kind, assignee_id, founder_approved_at, proposal)
        VALUES ('Page for Southby Albion', 'todo', 'proposal', ${await member()}, now(), ${db.json({ plan: 'build it' })}) RETURNING id`;
      expect((await intake()).id).toBe(idea.id);
    });

    it('a pause committed while a page is being published waits for it, never lets a later commit through', async () => {
      const input = commitInput();
      const pauser = postgres(target!, { max: 1, onnotice: () => {} });
      try {
        const publishing = db.begin(async (tx) => {
          await tx`SELECT * FROM hq.members WHERE slug = 'quiz-pages' FOR SHARE`;
          await new Promise((resolve) => setTimeout(resolve, 300));
        });
        const pause = pauser`UPDATE hq.members SET status = 'paused' WHERE slug = 'quiz-pages'`;
        await publishing;
        await pause;
        await expect(commit(input)).rejects.toMatchObject({ details: { reason: 'agent_paused' } });
      } finally {
        await pauser.end();
      }
    });

    it('the Director cannot judge a report whose page content changed since (bookkeeping writes do not count)', async () => {
      await commit(commitInput());
      const [report] = await tasks();
      const [director] = await db`UPDATE hq.members SET status = 'active' WHERE role = 'director' RETURNING id`;
      const [run] = await db`INSERT INTO hq.tasks (title, status, kind, assignee_id, claim_token, claimed_by, claimed_at)
        VALUES ('review', 'in_progress', 'task', ${director.id}, gen_random_uuid(), 'w1', now()) RETURNING id, claim_token`;
      await db`UPDATE campaign_quizzes SET hub_order = 5, next_refresh_at = now() + interval '3 days' WHERE slug = 'northwick'`;
      expect((await db`SELECT review_state FROM hq.tasks WHERE id = ${report.id}`)[0].review_state).toBeNull();
      const [{ v }] = await db`SELECT updated_at::text AS v FROM hq.tasks WHERE id = ${report.id}`;
      await db`UPDATE campaign_quizzes SET h1 = 'Edited in the CMS' WHERE slug = 'northwick'`;
      expect((await db`SELECT review_state FROM hq.tasks WHERE id = ${report.id}`)[0].review_state).toBe('superseded');
      expect(await db`SELECT id FROM hq.director_unreviewed_work(10)`).toHaveLength(0);
      await expect(db`SELECT hq.director_review_work(${director.id}, ${run.id}, ${run.claim_token}, ${report.id}, ${v}::text::timestamptz, 'accept', NULL)`)
        .rejects.toThrow(/not finished work waiting for review/);
      await db`UPDATE hq.members SET status = 'paused' WHERE role = 'director'`;
    });

    it('a review waits for a publish of its page (never the other way round) and then finds the report superseded', async () => {
      await commit(commitInput());
      const [report] = await tasks();
      const [director] = await db`UPDATE hq.members SET status = 'active' WHERE role = 'director' RETURNING id`;
      const [run] = await db`INSERT INTO hq.tasks (title, status, kind, assignee_id, claim_token, claimed_by, claimed_at)
        VALUES ('review', 'in_progress', 'task', ${director.id}, gen_random_uuid(), 'w1', now()) RETURNING id, claim_token`;
      const [{ v }] = await db`SELECT updated_at::text AS v FROM hq.tasks WHERE id = ${report.id}`;
      const other = postgres(target!, { max: 1, onnotice: () => {} });
      const watcher = postgres(target!, { max: 1, onnotice: () => {} });
      try {
        let releasePublish!: () => void;
        const held = new Promise<void>((resolve) => { releasePublish = resolve; });
        let locked!: () => void;
        const pageLocked = new Promise<void>((resolve) => { locked = resolve; });
        // As a publish does it: the page first (its version moves, the trigger takes its reports), then the rest.
        const publishing = other.begin(async (tx) => {
          await tx`UPDATE campaign_quizzes SET h1 = 'Refreshed' WHERE slug = 'northwick'`;
          locked();
          await held;
        });
        await pageLocked;
        // postgres.js queries are lazy: start the review now, and wait until it is blocked on a lock.
        const reviewing = db`SELECT hq.director_review_work(${director.id}, ${run.id}, ${run.claim_token}, ${report.id}, ${v}::text::timestamptz, 'accept', NULL) AS s`.execute();
        reviewing.catch(() => {});
        let waiting = false;
        for (let i = 0; i < 50 && !waiting; i += 1) {
          await new Promise((resolve) => setTimeout(resolve, 50));
          waiting = (await watcher`SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%director_review_work%'`).length > 0;
        }
        expect(waiting).toBe(true);
        releasePublish();
        await publishing;
        await expect(reviewing).rejects.toThrow(/not finished work waiting for review/);
        expect((await db`SELECT review_state FROM hq.tasks WHERE id = ${report.id}`)[0].review_state).toBe('superseded');
      } finally {
        await other.end();
        await watcher.end();
        await db`UPDATE hq.members SET status = 'paused' WHERE role = 'director'`;
      }
    });

    it('the full round: published → Director sends it back → the agent reworks it → handed in again → accepted', async () => {
      await commit(commitInput());
      const [report] = await tasks();
      const [director] = await db`UPDATE hq.members SET status = 'active' WHERE role = 'director' RETURNING id`;
      const [run] = await db`INSERT INTO hq.tasks (title, status, kind, assignee_id, claim_token, claimed_by, claimed_at)
        VALUES ('review', 'in_progress', 'task', ${director.id}, gen_random_uuid(), 'w1', now()) RETURNING id, claim_token`;
      const review = async (verdict: string, note: string | null) => {
        const [{ v }] = await db`SELECT updated_at::text AS v FROM hq.tasks WHERE id = ${report.id}`;
        return (await db`SELECT hq.director_review_work(${director.id}, ${run.id}, ${run.claim_token}, ${report.id}, ${v}::text::timestamptz, ${verdict}, ${note}) AS s`)[0].s;
      };
      try {
        expect(await review('reopen', 'The German lede is formal; use du')).toBe('reopened');
        const [note] = await db`SELECT body FROM hq.messages WHERE task_id = ${report.id} AND author_id = ${director.id}`;
        expect(note.body).toContain('use du');

        const claimed = await intake();
        expect(claimed).toMatchObject({ id: report.id, review_state: 'reopened' });
        const [{ version }] = await db`SELECT version FROM campaign_quizzes`;
        await commit(commitInput({ action: 'refresh', expectedVersion: version, questions: questions(1),
          hq: { action: 'repair', title: 'Reworked quiz page: Northwick Rovers', result: 'de lede now uses du.', task: { id: report.id, claimToken: claimed.claim_token } } }));

        const [back] = await db`SELECT status, review_state, reopen_count, result, ref FROM hq.tasks WHERE id = ${report.id}`;
        expect(back).toMatchObject({ status: 'done', review_state: null, reopen_count: 1, result: 'de lede now uses du.' });
        expect(back.ref.action).toBe('repair');
        expect((await db`SELECT id FROM hq.director_unreviewed_work(10)`).map((row) => row.id)).toEqual([report.id]);
        expect(await review('accept', null)).toBe('accepted');
        expect(await tasks()).toHaveLength(2);
      } finally {
        await db`UPDATE hq.members SET status = 'paused' WHERE role = 'director'`;
      }
    });

    it('recovers quiet reworks and blocks requests the build list gave up on', async () => {
      const id = await member();
      const [quiet] = await db`INSERT INTO hq.tasks (title, status, kind, assignee_id, founder_approved_at, claim_token, claimed_by, claimed_at, attempts)
        VALUES ('Fix PSG', 'in_progress', 'task', ${id}, now(), gen_random_uuid(), 'gone', now() - interval '1 hour', 1) RETURNING id`;
      const [waiting] = await db`INSERT INTO hq.tasks (title, status, kind, assignee_id, founder_approved_at)
        VALUES ('Build Ajax', 'in_progress', 'task', ${id}, now()) RETURNING id`;
      await db`INSERT INTO campaign_quiz_backlog (page_slug, name, kind, status, last_error, hq_task_id)
        VALUES ('ajax', 'Ajax', 'team', 'held', 'no usable JSON', ${waiting.id})`;
      const claimed = await intake();
      expect(claimed.id).toBe(quiet.id);
      const [blocked] = await db`SELECT status, result FROM hq.tasks WHERE id = ${waiting.id}`;
      expect(blocked).toMatchObject({ status: 'blocked', result: 'The page could not be built (held): no usable JSON' });
    });
  });
});
