#!/usr/bin/env npx tsx

/**
 * Seed the goal_choreographies library with the hand-authored launch pool.
 * Every goal is validated against choreographyContentSchema (the same gate the
 * agent pipeline will use) before anything is written; one invalid goal aborts
 * the whole run. Upserts by slug so re-running is safe and edits propagate.
 *
 * The goals are quiz answers, so they live in the private store, never here:
 * --dir is the folder with goals.json and goal-videos.json.
 *
 * Dry-run by default. Pass --apply to write, --draft to seed as drafts.
 *
 *   npx tsx scripts/guess-the-goal/seed.ts --dir <folder>            # validate + preview
 *   npx tsx scripts/guess-the-goal/seed.ts --dir <folder> --apply    # publish to DATABASE_URL
 */

import { config as loadEnv } from 'dotenv';
import postgres from 'postgres';
import { choreographyContentSchema, type ChoreographyContent } from '../../src/modules/guess-the-goal/guess-the-goal.schemas.js';
import { buildTimings } from '../../src/modules/guess-the-goal/guess-the-goal.timing.js';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { contentDir } from './content-dir.js';
import { stopOnBrokenWords } from '../../src/modules/questions/check-words.js';

const dir = contentDir();
const GOALS = JSON.parse(readFileSync(join(dir, 'goals.json'), 'utf8')) as ChoreographyContent[];

// Researched YouTube links (slug -> url|null); a goal without an entry seeds with video_url NULL and the UI hides
// the watch button. The upsert overwrites stored links, so --apply refuses a folder without the file.
const VIDEO_LINKS: Record<string, string | null> = (() => {
  const path = join(dir, 'goal-videos.json');
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' && !process.argv.includes('--apply')) return {};
    console.error(`✗ ${path} could not be read/parsed: ${(error as Error).message}`);
    process.exit(1);
  }
})();

loadEnv({ path: '.env.local' });
loadEnv();

const shouldApply = process.argv.includes('--apply');
const asDraft = process.argv.includes('--draft');

// Merge the links BEFORE validation so a bad URL fails the dry run, not the
// row-by-row writes.
const ALL_GOALS = GOALS.map((goal) => ({
  ...goal,
  video_url: VIDEO_LINKS[goal.slug] ?? null,
}));

let failed = 0;
const validGoals: ChoreographyContent[] = [];
for (const slug of Object.keys(VIDEO_LINKS)) {
  if (!ALL_GOALS.some((g) => g.slug === slug)) {
    console.error(`✗ goal-videos.json entry '${slug}' matches no seed goal`);
    failed += 1;
  }
}
for (const goal of ALL_GOALS) {
  const parsed = choreographyContentSchema.safeParse(goal);
  if (!parsed.success) {
    failed += 1;
    console.error(`✗ ${goal.slug}`);
    for (const issue of parsed.error.issues) {
      console.error(`    ${issue.path.join('.')}: ${issue.message}`);
    }
    continue;
  }
  validGoals.push(parsed.data);
  const timings = buildTimings(goal.steps);
  console.log(
    `✓ ${goal.slug} — ${timings.mainStarts.length} moves, ${timings.duration.toFixed(1)}s, ${goal.difficulty}`
  );
}

const url = process.env.DATABASE_URL;
await stopOnBrokenWords(url ? { kind: ['localhost', '127.0.0.1'].includes(new URL(url).hostname) ? 'local' : 'remote' } : null, join(dir, 'goals.json'));

const slugs = new Set(ALL_GOALS.map((g) => g.slug));
if (slugs.size !== ALL_GOALS.length) {
  console.error('✗ duplicate slugs in seed data');
  failed += 1;
}

if (failed > 0) {
  console.error(`\n${failed} goal(s) failed validation — nothing written.`);
  process.exit(1);
}

console.log(`\n${ALL_GOALS.length} goals valid, ${ALL_GOALS.filter((g) => !g.video_url).length} without a video link.`);

if (!shouldApply) {
  console.log('Dry run (pass --apply to write).');
  process.exit(0);
}

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error('DATABASE_URL is required');
  process.exit(1);
}

const sql = postgres(databaseUrl, { max: 1, prepare: false });

try {
  const status = asDraft ? 'draft' : 'published';
  let inserted = 0;
  let updated = 0;
  let kept = 0;
  await sql.begin(async (sql) => {
    for (const goal of validGoals) {
      // HQ may be publishing this very goal: wait for it, so that the check below sees it.
      await sql`SELECT 1 FROM goal_choreographies WHERE slug = ${goal.slug} FOR UPDATE`;
      const rows = await sql`
        INSERT INTO goal_choreographies (
          slug, status, difficulty, title, options, fun_fact, bonus,
          players, steps, scorer, match_label, year, goal_ordinal,
          schema_version, video_url, source, clip_start_s, clip_end_s
        ) VALUES (
          ${goal.slug}, ${status}, ${goal.difficulty},
          ${sql.json(goal.title)}, ${sql.json(goal.options)},
          ${goal.fun_fact ? sql.json(goal.fun_fact) : null},
          ${goal.bonus ? sql.json(goal.bonus) : null},
          ${sql.json(goal.players)}, ${sql.json(goal.steps)},
          ${goal.scorer}, ${goal.match_label}, ${goal.year}, ${goal.goal_ordinal},
          ${goal.schema_version}, ${goal.video_url}, 'seed',
          ${goal.clip_start_s ?? null}, ${goal.clip_end_s ?? null}
        )
        ON CONFLICT (slug) DO UPDATE SET
          difficulty = EXCLUDED.difficulty,
          title = EXCLUDED.title,
          options = EXCLUDED.options,
          fun_fact = EXCLUDED.fun_fact,
          bonus = EXCLUDED.bonus,
          players = EXCLUDED.players,
          steps = EXCLUDED.steps,
          scorer = EXCLUDED.scorer,
          match_label = EXCLUDED.match_label,
          year = EXCLUDED.year,
          goal_ordinal = EXCLUDED.goal_ordinal,
          schema_version = EXCLUDED.schema_version,
          video_url = EXCLUDED.video_url,
          clip_start_s = EXCLUDED.clip_start_s,
          clip_end_s = EXCLUDED.clip_end_s
        -- One drawn from its clip in HQ is newer than the one in this file.
        WHERE NOT EXISTS (SELECT 1 FROM harness.goal_boards b WHERE b.goal_id = goal_choreographies.id AND b.state = 'live')
        RETURNING (xmax = 0) AS inserted
      `;
      if (!rows[0]) kept += 1;
      else if (rows[0].inserted) inserted += 1;
      else updated += 1;
    }
  });
  console.log(
    `Done: ${inserted} inserted (status='${status}'), ${updated} updated (existing status preserved), ${kept} left alone (drawn from their clip in HQ).`
  );
} finally {
  await sql.end();
}
