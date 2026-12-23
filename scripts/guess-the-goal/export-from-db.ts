#!/usr/bin/env npx tsx

/**
 * Regenerate the private seed files (--dir <folder>) from the live goal_choreographies table.
 * Run this after editorial edits land in the DB so a future `seed.ts --apply`
 * reproduces exactly what players see instead of resurrecting stale content.
 *
 *   npx tsx scripts/guess-the-goal/export-from-db.ts --dir <folder>
 */

import { config as loadEnv } from 'dotenv';
import postgres from 'postgres';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { contentDir } from './content-dir.js';

loadEnv({ path: '.env.local' });
loadEnv();

const dir = contentDir();

type Row = {
  slug: string;
  difficulty: string;
  title: unknown;
  options: unknown;
  fun_fact: unknown;
  bonus: unknown;
  players: unknown;
  steps: unknown;
  scorer: string;
  match_label: string;
  year: number;
  goal_ordinal: number;
  schema_version: number;
  video_url: string | null;
  clip_start_s: number | null;
  clip_end_s: number | null;
};

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error('DATABASE_URL is required');
  process.exit(1);
}
const sql = postgres(databaseUrl, { max: 1, prepare: false });

const rows = await sql<Row[]>`
  SELECT slug, difficulty, title, options, fun_fact, bonus,
         players, steps, scorer, match_label, year, goal_ordinal,
         schema_version, video_url, clip_start_s, clip_end_s
    FROM goal_choreographies
   WHERE status = 'published'
   ORDER BY year, slug
`;
if (rows.length === 0) {
  console.error('no published goals found — refusing to overwrite seed files');
  process.exit(1);
}

const goals = rows.map(({ video_url: _video, clip_start_s, clip_end_s, ...goal }) => ({
  ...goal,
  ...(clip_start_s != null && clip_end_s != null ? { clip_start_s, clip_end_s } : {}),
}));
writeFileSync(join(dir, 'goals.json'), JSON.stringify(goals, null, 1) + '\n');

const videos = Object.fromEntries(rows.filter((r) => r.video_url).map((r) => [r.slug, r.video_url]));
writeFileSync(join(dir, 'goal-videos.json'), JSON.stringify(videos, null, 2) + '\n');

console.log(
  `exported ${rows.length} goals; ` +
  `${Object.keys(videos).length} video links; ` +
  `${rows.filter((r) => r.clip_start_s != null).length} clip windows`
);
await sql.end();
