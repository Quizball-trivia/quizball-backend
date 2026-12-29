import { sql } from '../../db/index.js';

export type RosterFactsRow = { nationality?: string | null; nationality_code?: string | null; position_group?: string | null; born?: number | string | null; image_url?: string | null; peak_value_eur?: number | string | null };
type RosterRow = { release_id: string; release_key: string; id: string; name_en: string; name_ka: string | null; name_ru: string | null; name_el: string | null; name_ar?: string | null } & RosterFactsRow;

// Pinned matches can use older published releases, so keep their players in
// the roster. Read the small canonical-name alias set rather than scanning
// every answer placement across all releases on each cache refresh.
const publishedPlayers = () => sql<RosterRow[]>`
    WITH published AS MATERIALIZED (
      SELECT id, version FROM football_grid_content_releases
      WHERE status = 'published'
    ), georgian_names AS MATERIALIZED (
      SELECT DISTINCT ON (a.football_player_id)
        a.football_player_id, a.alias AS name_ka
      FROM football_grid_player_aliases a
      JOIN published r ON r.id = a.release_id
      WHERE a.locale = 'ka' AND a.alias_type = 'georgian' AND a.acceptance_policy = 'exact'
      ORDER BY a.football_player_id, r.version DESC, a.reviewed_at DESC, a.alias
    ), fallback_names AS (
      SELECT DISTINCT ON (a.football_player_id)
        a.football_player_id, a.alias AS name_ka
      FROM football_grid_player_aliases a
      JOIN published r ON r.id = a.release_id
      WHERE a.locale = 'ka' AND a.acceptance_policy = 'exact'
        AND a.alias_type <> 'georgian'
        AND NOT EXISTS (SELECT 1 FROM georgian_names g WHERE g.football_player_id = a.football_player_id)
      ORDER BY a.football_player_id, r.version DESC, a.reviewed_at DESC, a.alias
    ), names AS (
      SELECT * FROM georgian_names UNION ALL SELECT * FROM fallback_names
    ), russian_names AS MATERIALIZED (
      SELECT DISTINCT ON (a.football_player_id)
        a.football_player_id, a.alias AS name_ru
      FROM football_grid_player_aliases a
      JOIN published r ON r.id = a.release_id
      WHERE a.locale = 'ru' AND a.alias_type = 'transliteration' AND a.acceptance_policy = 'exact'
      ORDER BY a.football_player_id, r.version DESC, a.reviewed_at DESC, a.alias
    ), greek_names AS MATERIALIZED (
      SELECT DISTINCT ON (a.football_player_id)
        a.football_player_id, a.alias AS name_el
      FROM football_grid_player_aliases a
      JOIN published r ON r.id = a.release_id
      WHERE a.locale = 'el' AND a.alias_type = 'transliteration' AND a.acceptance_policy = 'exact'
      ORDER BY a.football_player_id, r.version DESC, a.reviewed_at DESC, a.alias    ), arabic_names AS MATERIALIZED (
      SELECT DISTINCT ON (a.football_player_id)
        a.football_player_id, a.alias AS name_ar
      FROM football_grid_player_aliases a
      JOIN published r ON r.id = a.release_id
      WHERE a.locale = 'ar' AND a.alias_type = 'transliteration' AND a.acceptance_policy = 'exact'
      ORDER BY a.football_player_id, r.version DESC, a.reviewed_at DESC, a.alias
    )
    SELECT (SELECT id FROM published ORDER BY version DESC LIMIT 1) AS release_id,
      (SELECT string_agg(id::text, ',' ORDER BY id) FROM published)
        || ':' || coalesce((SELECT max(created_at)::text FROM football_grid_player_name_edits), '0') AS release_key,
      names.football_player_id AS id,
      coalesce(edits.name_en, players.name) AS name_en,
      coalesce(edits.name_ka, names.name_ka) AS name_ka,
      russian_names.name_ru,
      greek_names.name_el, arabic_names.name_ar,
      players.nationality, players.nationality_code, players.position_group,
      extract(year FROM players.date_of_birth)::int AS born, players.image_url, players.peak_value_eur
    FROM names
    JOIN football_players players ON players.id = names.football_player_id
    LEFT JOIN russian_names ON russian_names.football_player_id = names.football_player_id
    LEFT JOIN greek_names ON greek_names.football_player_id = names.football_player_id
    LEFT JOIN arabic_names ON arabic_names.football_player_id = names.football_player_id
    LEFT JOIN LATERAL (
      SELECT
        (SELECT name_en FROM football_grid_player_name_edits
          WHERE football_player_id = names.football_player_id AND name_en IS NOT NULL
          ORDER BY created_at DESC, id DESC LIMIT 1) AS name_en,
        (SELECT name_ka FROM football_grid_player_name_edits
          WHERE football_player_id = names.football_player_id AND name_ka IS NOT NULL
          ORDER BY created_at DESC, id DESC LIMIT 1) AS name_ka
    ) edits ON true
  `;

/** Footballers a shared judge version in use can credit, with what tells namesakes apart. */
const usablePlayers = () => sql<UsableRow[]>`
    SELECT usable.*, fp.nationality, fp.nationality_code, fp.position_group,
           extract(year FROM fp.date_of_birth)::int AS born, fp.image_url, fp.peak_value_eur
      FROM (
        SELECT DISTINCT ON (jp.football_player_id) jp.football_player_id, jp.name_en, jp.name_ka, jp.name_ru, jp.name_el, arabic.name_ar
          FROM football_grid_judge_players jp
          LEFT JOIN football_grid_ar_names arabic ON arabic.football_player_id = jp.football_player_id
          JOIN football_grid_judge_versions v ON v.id = jp.judge_version_id AND (v.status = 'active' OR (v.status = 'ready' AND v.activated_at IS NOT NULL))
         WHERE jp.rank_score >= 0
         ORDER BY jp.football_player_id, (v.status = 'active') DESC, v.ready_at DESC
      ) usable
      LEFT JOIN football_players fp ON fp.id = usable.football_player_id
  `;
type UsableRow = {
  football_player_id: string; name_en: string; name_ka: string | null; name_ru: string | null; name_el: string | null; name_ar?: string | null;
  nationality: string | null; nationality_code: string | null; position_group: string | null; born: number | null; image_url: string | null; peak_value_eur: number | string | null;
};

export const footballGridRosterRepo = {
  published: (): Promise<RosterRow[]> => publishedPlayers(),
  usable: (): Promise<UsableRow[]> => usablePlayers(),
  /**
   * One short text that changes with anything the two reads above return: they are tens of thousands of rows that
   * rarely change, and taking them in holds the games on this server up.
   */
  async fingerprint(): Promise<string> {
    const [row] = await sql<Array<{ fingerprint: string }>>`
      SELECT (SELECT md5(coalesce(string_agg(md5(p::text), '' ORDER BY p.id), '')) FROM (${publishedPlayers()}) p)
        || ':' || (SELECT md5(coalesce(string_agg(md5(u::text), '' ORDER BY u.football_player_id), '')) FROM (${usablePlayers()}) u) AS fingerprint`;
    return row.fingerprint;
  },
};
