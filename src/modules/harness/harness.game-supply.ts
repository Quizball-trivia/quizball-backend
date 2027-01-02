import type { sql } from '../../db/index.js';
import { MATCHMAKING_CATEGORY_EXCLUSIONS } from '../../db/sql-fragments.js';
import { ROOM_LOCALES } from '../room/room.types.js';
import { raceDictionaryKeys } from '../room/games/football-race/football-race.russian.js';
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
    SELECT game, name, stock.have, (d.settings ->> field)::int AS need
      FROM games JOIN daily_challenge_configs d ON d.challenge_type = game AND d.is_active
      CROSS JOIN LATERAL (
        SELECT count(*)::int AS have FROM (
          SELECT 1 FROM eligible e JOIN question_payloads p ON p.question_id = e.id
           WHERE e.type = kind AND (coalesce(d.settings->'categoryIds', '[]') = '[]' OR d.settings->'categoryIds' ? e.category_id::text)
             AND (game <> 'moneyDrop' OR NOT (p.payload ? 'image'))
           LIMIT 30 * (d.settings ->> field)::int
        ) enough
      ) stock
    UNION ALL
    SELECT 'party-quiz', 'Party Quiz (largest category)', coalesce(max(n), 0)::int, 10 FROM (
      SELECT count(*) AS n FROM eligible e JOIN categories c ON c.id = e.category_id
       WHERE e.type = 'mcq_single' ${MATCHMAKING_CATEGORY_EXCLUSIONS} GROUP BY c.id
    ) party
    UNION ALL SELECT 'aproximado', 'Closest Wins rooms', count(*)::int, 10 FROM room_pool WHERE game = 'aproximado' AND enabled`;
  return supplyWarnings(rows);
}

export function supplyWarnings(rows: readonly { game: string; name: string; have: number; need: number }[]): Alarm[] {
  return rows.filter((r) => r.need > 0 && r.have < 30 * r.need).map(({ game, name, have, need }) => {
    const days = Math.floor(have / need);
    const text = `${name} has ${have} questions for ${days} ${days === 1 ? 'day' : 'days'} at one game a day (${need} per game) without repeats.`;
    return { key: `short:${game}`, name, level: days < 14 ? 'red' : 'orange', text, plain: text };
  });
}

/** Look at stored translations before gameplay falls back to English. Horserace also supplies translations from dictionaries at play time. */
export async function missingGameLanguages(tx: Db, today: string): Promise<Alarm[]> {
  const rows = await tx<Array<{ game: string; lang: string; n: number }>>`
    WITH darts AS (
      SELECT category AS body FROM darts501_days WHERE day >= ${today}::date
      UNION ALL SELECT payload FROM room_pool WHERE game = 'darts501' AND enabled
    ), closest AS (
      SELECT payload AS body FROM room_pool WHERE game = 'aproximado' AND enabled
      UNION ALL SELECT p.payload FROM questions q JOIN question_payloads p ON p.question_id = q.id
        WHERE q.type = 'stat_sniper' AND q.status = 'published' AND q.visibility = 'public' AND q.ranked_eligible
    ), races(body) AS MATERIALIZED (
      SELECT payload FROM football_race_tournaments t JOIN football_race_releases r USING (release) WHERE r.enabled
      UNION ALL SELECT race->'data' FROM football_race_days WHERE day >= ${today}::date
      UNION ALL SELECT content->'data' FROM daily_country_days WHERE game = 'football-race' AND out_at IS NULL AND day >= ${today}::date
    ), race_labels AS MATERIALIZED (
      SELECT DISTINCT words FROM races CROSS JOIN LATERAL (
        SELECT body->'source' AS words UNION ALL SELECT body#>'{tournament,label}'
        UNION ALL SELECT jsonb_path_query(body, '$.nations[*].name')
        UNION ALL SELECT jsonb_path_query(body, '$.scopes[*].label')
        UNION ALL SELECT jsonb_path_query(body, '$.families[*].label')
        UNION ALL SELECT jsonb_path_query(body, '$.metrics[*].label')
        UNION ALL SELECT jsonb_path_query(body, '$.stats[*] ? (@.metric != "award_winners" && @.metric != "defender_goals" && @.metric != "oldest_player" && @.metric != "top_scorer_goals" && @.metric != "youngest_player").details.*')
      ) fields
    ), dictionary AS (
      SELECT key AS lang, jsonb_array_elements_text(value) AS label FROM jsonb_each(${tx.json(raceDictionaryKeys())}::jsonb)
    ), race_words AS MATERIALIZED (
      -- The five numbers left out above have only names of footballers beside them, which stay as they are written in every language.
      -- As in dictionaryText, a score line needs just the opponent's name. Bare scores and years need no translation.
      SELECT words, coalesce(substring(words->>'en' FROM '^-?[0-9]+–-?[0-9]+ vs (.+) · [0-9]{4}$'), words->>'en') AS label
        FROM race_labels WHERE coalesce(words->>'en', '') !~ '^[0-9 .,:/–−+-]+$'
    ), labels(game, words) AS MATERIALIZED (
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
    UNION ALL
    SELECT 'Horserace', lang, count(*)::int FROM race_words CROSS JOIN locales
      CROSS JOIN LATERAL (SELECT substring(words->>lang FROM '^-?[0-9]+–-?[0-9]+ vs (.+) · [0-9]{4}$') AS opponent) stored
      WHERE (jsonb_typeof(words->lang) IS DISTINCT FROM 'string' OR btrim(words->>lang) = '' OR (lang <> 'en' AND stored.opponent IS NOT NULL))
        AND NOT EXISTS (SELECT 1 FROM dictionary d WHERE d.lang = locales.lang AND d.label = coalesce(stored.opponent, race_words.label))
      GROUP BY lang
    ORDER BY 1, 2`;
  return [...new Set(rows.map((r) => r.game))].map((name) => {
    const gaps = rows.filter((r) => r.game === name).map((r) => `${r.lang} (${r.n})`).join(', ');
    const text = `${name} is missing ${name === 'Codenames' ? 'boards' : 'translations'} in ${gaps}.`;
    return { key: `languages:${name}`, name, level: 'orange', text, plain: text };
  });
}
