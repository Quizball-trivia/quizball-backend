import type { sql } from '../../db/index.js';
import { MATCHMAKING_CATEGORY_EXCLUSIONS } from '../../db/sql-fragments.js';
import { ROOM_LOCALES } from '../room/room.types.js';
import type { Alarm } from './harness.output.js';

type Db = typeof sql;

/** Check the selectable pool, even when there are no drafts and other kinds are still coming out. */
export async function shortGames(tx: Db): Promise<Alarm[]> {
  const rows = await tx<Array<{ game: string; name: string; have: number; need: number }>>`
    WITH games(game, name, kind, field) AS (VALUES
      ('moneyDrop', 'Money Drop', 'mcq_single', 'questionCount'),
      ('countdown', 'Countdown', 'countdown_list', 'roundCount'),
      ('careerPath', 'Career Path', 'career_path', 'questionCount'),
      ('statSniper', 'Closest Wins daily', 'stat_sniper', 'questionCount')
    ), eligible AS (
      SELECT q.id, q.type, c.id AS category_id FROM questions q JOIN categories c ON c.id = q.category_id
       WHERE q.status = 'published' AND q.visibility = 'public' AND q.ranked_eligible AND c.is_active AND NOT c.market_only
         AND q.type IN ('mcq_single', 'countdown_list', 'career_path', 'stat_sniper')
         AND NOT EXISTS (SELECT 1 FROM featured_categories f WHERE f.category_id = c.id)
    )
    SELECT game, name, count(p.question_id)::int AS have, (d.settings ->> field)::int AS need
      FROM games JOIN daily_challenge_configs d ON d.challenge_type = game AND d.is_active
      LEFT JOIN eligible e ON e.type = kind AND (coalesce(d.settings->'categoryIds', '[]') = '[]' OR d.settings->'categoryIds' ? e.category_id::text)
      LEFT JOIN question_payloads p ON p.question_id = e.id AND (game <> 'moneyDrop' OR NOT (p.payload ? 'image'))
     GROUP BY game, name, field, d.settings
    UNION ALL
    SELECT 'party-quiz', 'Party Quiz (largest category)', coalesce(max(n), 0)::int, 10 FROM (
      SELECT count(*) AS n FROM eligible e JOIN categories c ON c.id = e.category_id
       WHERE e.type = 'mcq_single' ${MATCHMAKING_CATEGORY_EXCLUSIONS} GROUP BY c.id
    ) party`;
  return rows.filter((r) => r.need > 0 && r.have < 2 * r.need).map(({ game, name, have, need }) => {
    const text = `${name} has ${have} questions. One game needs ${need}.`;
    return { key: `short:${game}`, name, level: have < need ? 'red' : 'orange', text, plain: text };
  });
}

/** Look at stored translations before gameplay falls back to English. Only counts leave Postgres. */
export async function missingGameLanguages(tx: Db, today: string): Promise<Alarm[]> {
  const rows = await tx<Array<{ game: string; lang: string; n: number }>>`
    WITH darts AS (
      SELECT category AS body FROM darts501_days WHERE day >= ${today}::date
      UNION ALL SELECT payload FROM room_pool WHERE game = 'darts501' AND enabled
    ), closest AS (
      SELECT payload AS body FROM room_pool WHERE game = 'aproximado' AND enabled
      UNION ALL SELECT p.payload FROM questions q JOIN question_payloads p ON p.question_id = q.id
        WHERE q.type = 'stat_sniper' AND q.status = 'published' AND q.visibility = 'public' AND q.ranked_eligible
    ), labels(game, words) AS (
      SELECT 'Auction', title FROM auction_packs WHERE status = 'active'
      UNION ALL SELECT 'Auction', title FROM auction_categories WHERE status = 'active'
      UNION ALL SELECT 'Darts 501', body->'title' FROM darts
      UNION ALL SELECT 'Darts 501', body->'note' FROM darts WHERE body->'note' <> 'null'::jsonb
      UNION ALL SELECT 'Closest Wins', body->'prompt' FROM closest
      UNION ALL SELECT 'Closest Wins', body->'unit' FROM closest WHERE btrim(body->'unit'->>'en') <> ''
    ), locales AS (SELECT unnest(${[...ROOM_LOCALES]}::text[]) AS lang)
    SELECT game, lang, count(*)::int AS n FROM labels CROSS JOIN locales
      WHERE jsonb_typeof(words->lang) IS DISTINCT FROM 'string' OR btrim(words->>lang) = '' GROUP BY game, lang
    UNION ALL
    SELECT 'Codenames', lang, count(*)::int FROM codenames_word_days CROSS JOIN locales
      WHERE day >= ${today}::date AND jsonb_typeof(boards->lang) IS DISTINCT FROM 'object' GROUP BY lang
    ORDER BY 1, 2`;
  return [...new Set(rows.map((r) => r.game))].map((name) => {
    const gaps = rows.filter((r) => r.game === name).map((r) => `${r.lang} (${r.n})`).join(', ');
    const text = `${name} is missing ${name === 'Codenames' ? 'boards' : 'translations'} in ${gaps}.`;
    return { key: `languages:${name}`, name, level: 'orange', text, plain: text };
  });
}
