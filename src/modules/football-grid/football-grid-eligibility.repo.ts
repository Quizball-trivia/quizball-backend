import { footballGridRosterRepo } from './football-grid-roster.repo.js';
import { sql, type TransactionSql } from '../../db/index.js';
import { sharedTexts } from '../../core/shared-texts.js';
import { LITTLE_KNOWN } from './football-grid.answer-resolver.js';
import { firstOfAnother } from './football-grid-nations.js';
import type { FootballGridAliasRecord } from './football-grid.types.js';

/** Once valued at this much, a footballer is well known whatever a version holds of him. */
const STAR_VALUE_EUR = 25_000_000;

export type FootballGridJudgeSurface = 'online' | 'solo' | 'daily';
export type FootballGridJudgeVersionStatus = 'building' | 'ready' | 'active' | 'revoked';

export interface FootballGridJudgeRollout {
  online: number;
  solo: number;
  daily: number;
  shadow: number;
}

export interface FootballGridJudgeCellRow {
  cellIndex: number;
  playerId: string;
  nameEn: string;
  nameKa: string | null;
  nameRu: string | null;
  nameEl: string | null; nameAr?: string | null;
  imageUrl: string | null;
  /** Right when typed, but never shown, offered or played by the computer (see firstOfAnother). */
  unshown?: boolean;
}

type Executor = TransactionSql | typeof sql;

/** The languages and reading rules of the spellings: some fifteen words, kept once for good. */
const listWord = sharedTexts();

/** Footballer ids from `from` up to and including `to`. */
export interface FootballGridListPart { from: string; to: string }

/** 64 ranges that together hold every footballer id once: about 14,000 spellings each of a list of 900,000. */
export const FOOTBALL_GRID_LIST_PARTS: readonly FootballGridListPart[] = Array.from({ length: 64 }, (_, i) => {
  const at = (n: number) => n.toString(16).padStart(2, '0');
  return { from: `${at(i * 4)}000000-0000-0000-0000-000000000000`, to: `${at(i * 4 + 3)}ffffff-ffff-ffff-ffff-ffffffffffff` };
});

const rolloutOf = (row: { online_percent: number; solo_percent: number; daily_percent: number; shadow_percent: number } | undefined): FootballGridJudgeRollout => ({
  online: row?.online_percent ?? 0,
  solo: row?.solo_percent ?? 0,
  daily: row?.daily_percent ?? 0,
  shadow: row?.shadow_percent ?? 0,
});

export const footballGridEligibilityRepo = {
  async getVersionStatus(versionId: string): Promise<FootballGridJudgeVersionStatus | null> {
    const rows = await sql<Array<{ status: FootballGridJudgeVersionStatus }>>`
      SELECT status FROM football_grid_judge_versions WHERE id = ${versionId}
    `;
    return rows[0]?.status ?? null;
  },

  async getRollout(executor: Executor = sql): Promise<FootballGridJudgeRollout> {
    const rows = await executor.unsafe<Array<{ online_percent: number; solo_percent: number; daily_percent: number; shadow_percent: number }>>(
      `SELECT online_percent, solo_percent, daily_percent, shadow_percent FROM football_grid_judge_rollout WHERE id = 1`,
    );
    return rolloutOf(rows[0]);
  },

  async getActiveVersion(): Promise<string | null> {
    const rows = await sql<Array<{ id: string }>>`SELECT id FROM football_grid_judge_versions WHERE status = 'active'`;
    return rows[0]?.id ?? null;
  },

  /**
   * The active version when it certified this board (and, for a pick-from-four game, certified that every cell can
   * offer four options); null otherwise: the board stays on its own answer list.
   */
  async getActiveVersionForBoard(executor: Executor, boardId: string, requireChoice: boolean): Promise<string | null> {
    const rows = await executor.unsafe<Array<{ id: string }>>(
      `SELECT v.id
         FROM football_grid_judge_versions v
         JOIN football_grid_board_certifications c
           ON c.judge_version_id = v.id AND c.board_id = $1 AND c.status = 'certified'
        WHERE v.status = 'active'
          AND (NOT $2::boolean OR (c.metrics->>'choiceOk')::boolean IS TRUE)`,
      [boardId, requireChoice],
    );
    return rows[0]?.id ?? null;
  },

  /**
   * In the transaction that commits a verdict: the pinned version is still servable, and it stays so until commit
   * (a revocation updates the row and waits). Every outcome is checked, so cache warmth never decides enforcement.
   */
  async assertServableInTx(tx: TransactionSql, versionId: string): Promise<boolean> {
    const rows = await tx.unsafe<Array<{ status: FootballGridJudgeVersionStatus }>>(
      `SELECT status FROM football_grid_judge_versions WHERE id = $1 FOR SHARE`,
      [versionId],
    );
    return rows[0]?.status === 'ready' || rows[0]?.status === 'active';
  },

  /** The version's definition for each of the board's six criteria; a criterion it does not bind is absent. */
  async getBoardBindings(boardId: string, versionId: string): Promise<{ rows: Array<string | null>; columns: Array<string | null> } | null> {
    const rows = await sql<Array<{ axis: 'row' | 'column'; position: number; definition_id: string | null }>>`
      WITH b AS (SELECT row_criteria, column_criteria FROM football_grid_boards WHERE id = ${boardId}),
      axes AS (
        SELECT 'row'::text AS axis, p.i AS position, b.row_criteria[p.i + 1] AS criterion_id FROM b CROSS JOIN generate_series(0, 2) AS p(i)
        UNION ALL
        SELECT 'column', p.i, b.column_criteria[p.i + 1] FROM b CROSS JOIN generate_series(0, 2) AS p(i)
      )
      SELECT axes.axis, axes.position, cb.definition_id
        FROM axes
        LEFT JOIN football_grid_criterion_bindings cb
          ON cb.judge_version_id = ${versionId} AND cb.criterion_id = axes.criterion_id AND cb.status = 'bound'
    `;
    if (rows.length !== 6) return null;
    const result = { rows: [null, null, null] as Array<string | null>, columns: [null, null, null] as Array<string | null> };
    for (const row of rows) (row.axis === 'row' ? result.rows : result.columns)[row.position] = row.definition_id;
    return result;
  },

  /**
   * Every footballer who meets both criteria of each cell under the version. Best known first: the board's own
   * published order for the footballers it lists (immutable), then the version's frozen rank, then id.
   */
  async getBoardCells(boardId: string, versionId: string, rowDefinitions: string[], columnDefinitions: string[]): Promise<FootballGridJudgeCellRow[]> {
    const rows = await sql<Array<{
      cell_index: number; football_player_id: string; name_en: string; name_ka: string | null;
      name_ru: string | null; name_el: string | null; name_ar?: string | null; image_url: string | null;
      nationality: string | null; row_country: string | null; col_country: string | null;
    }>>`
      WITH cells AS (
        SELECT r.i * 3 + c.i AS cell_index,
               (${rowDefinitions}::uuid[])[r.i + 1] AS row_def,
               (${columnDefinitions}::uuid[])[c.i + 1] AS col_def
          FROM generate_series(0, 2) AS r(i) CROSS JOIN generate_series(0, 2) AS c(i)
      )
      SELECT cells.cell_index, rp.football_player_id, jp.name_en, jp.name_ka, jp.name_ru, jp.name_el, arabic.name_ar, fp.image_url,
             fp.nationality, row_clue.entity_ref AS row_country, col_clue.entity_ref AS col_country
        FROM cells
        LEFT JOIN football_grid_criterion_definitions row_clue ON row_clue.id = cells.row_def AND row_clue.family = 'country'
        LEFT JOIN football_grid_criterion_definitions col_clue ON col_clue.id = cells.col_def AND col_clue.family = 'country'
        JOIN football_grid_criterion_players rp
          ON rp.judge_version_id = ${versionId} AND rp.definition_id = cells.row_def
        JOIN football_grid_criterion_players cp
          ON cp.judge_version_id = ${versionId} AND cp.definition_id = cells.col_def
         AND cp.football_player_id = rp.football_player_id
        JOIN football_grid_judge_players jp
          ON jp.judge_version_id = ${versionId} AND jp.football_player_id = rp.football_player_id
        LEFT JOIN football_grid_ar_names arabic ON arabic.football_player_id = jp.football_player_id
        JOIN football_players fp ON fp.id = rp.football_player_id
        -- The board's hints (its samples and ranked answers) as the version copied them while building lead; everyone
        -- else by the version's frozen rank. Never the live board rows: they still accept inserts.
        LEFT JOIN football_grid_judge_board_hints a
          ON a.judge_version_id = ${versionId} AND a.board_id = ${boardId}
         AND a.cell_index = cells.cell_index AND a.football_player_id = rp.football_player_id
       ORDER BY cells.cell_index, coalesce(a.is_sample, false) DESC,
                a.recognizable_rank ASC NULLS LAST, jp.rank_score DESC, rp.football_player_id
    `;
    return rows.map((row) => ({
      cellIndex: row.cell_index,
      playerId: row.football_player_id,
      nameEn: row.name_en,
      nameKa: row.name_ka,
      nameRu: row.name_ru,
      nameEl: row.name_el, nameAr: row.name_ar,
      imageUrl: row.image_url,
      ...(firstOfAnother(row.row_country, row.nationality) || firstOfAnother(row.col_country, row.nationality) ? { unshown: true } : {}),
    }));
  },

  /** Folded duplicate records of the version: stub id -> the canonical record the version judges. */
  async getPlayerIdentities(versionId: string): Promise<Map<string, string>> {
    const rows = await sql<Array<{ stub_player_id: string; canonical_player_id: string }>>`
      SELECT stub_player_id, canonical_player_id FROM football_grid_judge_player_identities WHERE judge_version_id = ${versionId}
    `;
    return new Map(rows.map((row) => [row.stub_player_id, row.canonical_player_id]));
  },

  /**
   * The version's spellings of the footballers whose ids are in one range (see FOOTBALL_GRID_LIST_PARTS): every
   * footballer whole, read through the version's own index. Plain statements, safe behind the pooler.
   */
  async getAliasesPart(versionId: string, part: FootballGridListPart): Promise<FootballGridAliasRecord[]> {
    const rows = await sql<Array<{
      id: string; football_player_id: string; alias: string; normalized_alias: string;
      locale: FootballGridAliasRecord['locale']; acceptance_policy: FootballGridAliasRecord['acceptancePolicy'];
    }>>`
      SELECT id, football_player_id, alias, normalized_alias, locale, acceptance_policy
        FROM football_grid_judge_aliases
       WHERE judge_version_id = ${versionId} AND football_player_id BETWEEN ${part.from}::uuid AND ${part.to}::uuid
    `;
    // All of them stay in memory: some ten spellings a footballer, a handful of languages and rules, and about half of
    // the spellings the same as their normalised form.
    const share = sharedTexts();
    return rows.map((row) => ({
      id: row.id,
      playerId: share(row.football_player_id),
      alias: row.alias === row.normalized_alias ? row.normalized_alias : row.alias,
      normalizedAlias: row.normalized_alias,
      locale: listWord(row.locale) as FootballGridAliasRecord['locale'],
      acceptancePolicy: listWord(row.acceptance_policy) as FootballGridAliasRecord['acceptancePolicy'],
    }));
  },

  /** Every footballer's names of one range, as the version froze them. */
  async getNamesakesPart(versionId: string, part: FootballGridListPart): Promise<Array<{ playerId: string; normalized: string }>> {
    const rows = await sql<Array<{ football_player_id: string; normalized_name: string }>>`
      SELECT football_player_id, normalized_name
        FROM football_grid_judge_namesakes
       WHERE judge_version_id = ${versionId} AND football_player_id BETWEEN ${part.from}::uuid AND ${part.to}::uuid
    `;
    return rows.map((row) => ({ playerId: row.football_player_id, normalized: row.normalized_name }));
  },

  /**
   * How well known each footballer of a version is: how many facts (clubs, trophies, teammates…) it holds of him, never
   * more than little known when the version says he is, and never little known when he was once valued as a star (a young
   * one has few facts yet).
   */
  async getRenown(versionId: string): Promise<Map<string, number>> {
    const rows = await sql<Array<{ id: string; renown: number }>>`
      SELECT coalesce(facts.id, star.id) AS id, greatest(coalesce(facts.n, 0), CASE WHEN star.id IS NULL THEN 0 ELSE ${LITTLE_KNOWN + 1}::int END) AS renown
        FROM (SELECT held.id, CASE WHEN jp.rank_score < 0 THEN least(held.n, ${LITTLE_KNOWN}::int) ELSE held.n END AS n
                FROM (SELECT football_player_id AS id, count(*)::int AS n FROM football_grid_criterion_players
                       WHERE judge_version_id = ${versionId} GROUP BY football_player_id) held
                LEFT JOIN football_grid_judge_players jp ON jp.judge_version_id = ${versionId} AND jp.football_player_id = held.id) facts
        FULL JOIN (SELECT DISTINCT coalesce(i.canonical_player_id, p.id) AS id FROM football_players p
                     LEFT JOIN football_grid_judge_player_identities i ON i.judge_version_id = ${versionId} AND i.stub_player_id = p.id
                    WHERE p.peak_value_eur >= ${STAR_VALUE_EUR}) star ON star.id = facts.id
    `;
    return new Map(rows.map((row) => [row.id, row.renown]));
  },

  /**
   * The footballers a version in use can credit, with the active version's names first: added to the typeahead roster,
   * which stays general (never cell-filtered). Older versions that were in use are included because a match or solo
   * ticket may still be pinned to them. Every client downloads this list, so a version waiting to go live and
   * little-known footballers (rank_score below 0: accepted when typed, never suggested) stay out of it.
   */
  /** `facts`: what the name suggestions show beside each of them, read from the players table by its key. */
  async getUsableRosterPlayers(): Promise<Array<{
    id: string; nameEn: string; nameKa: string | null; nameRu: string | null; nameEl: string | null; nameAr?: string | null;
    facts: { nationality: string | null; nationality_code: string | null; position_group: string | null; born: number | null; image_url: string | null; peak_value_eur: number | string | null };
  }>> {
    const rows = await footballGridRosterRepo.usable();
    return rows.map((row) => ({
      id: row.football_player_id, nameEn: row.name_en, nameKa: row.name_ka, nameRu: row.name_ru, nameEl: row.name_el, nameAr: row.name_ar,
      facts: { nationality: row.nationality, nationality_code: row.nationality_code, position_group: row.position_group, born: row.born, image_url: row.image_url, peak_value_eur: row.peak_value_eur },
    }));
  },

  /**
   * The little-known footballers of one answer list (rank_score below 0), a page at a time: accepted when typed, and
   * offered while typing only where the well-known ones leave room. Never part of the list every client downloads.
   */
  async getLittleKnownPage(versionId: string, after: string | null, limit: number): Promise<Array<{ id: string; nameEn: string; nameKa: string | null; nameRu: string | null; nameEl: string | null; nameAr: string | null }>> {
    const rows = await sql<Array<{ football_player_id: string; name_en: string; name_ka: string | null; name_ru: string | null; name_el: string | null; name_ar: string | null }>>`
      SELECT jp.football_player_id, jp.name_en, jp.name_ka, jp.name_ru, jp.name_el, arabic.name_ar
        FROM football_grid_judge_players jp
        LEFT JOIN football_grid_ar_names arabic ON arabic.football_player_id = jp.football_player_id
       WHERE jp.judge_version_id = ${versionId} AND jp.rank_score < 0
         AND (${after}::uuid IS NULL OR jp.football_player_id > ${after}::uuid)
       ORDER BY jp.football_player_id LIMIT ${limit}
    `;
    return rows.map((row) => ({ id: row.football_player_id, nameEn: row.name_en, nameKa: row.name_ka, nameRu: row.name_ru, nameEl: row.name_el, nameAr: row.name_ar }));
  },

  async insertShadowVerdict(input: {
    commandInboxId: string;
    matchId: string;
    judgeVersionId: string;
    boardId: string;
    cellIndex: number;
    answerKind: 'typed' | 'picked';
    certified: boolean;
    legacy: { outcome: string; playerId: string | null; reason: string; checksum: string };
    shadow: { outcome: string; playerId: string | null; reason: string; checksum: string };
    usedPlayerIds: readonly string[];
    latencyMs: number;
  }): Promise<void> {
    await sql`
      INSERT INTO football_grid_shadow_verdicts (
        command_inbox_id, match_id, judge_version_id, board_id, cell_index, answer_kind, certified,
        legacy_outcome, legacy_player_id, legacy_reason, shadow_outcome, shadow_player_id, shadow_reason,
        legacy_checksum, shadow_checksum, used_player_ids, latency_ms
      ) VALUES (
        ${input.commandInboxId}, ${input.matchId}, ${input.judgeVersionId}, ${input.boardId}, ${input.cellIndex},
        ${input.answerKind}, ${input.certified}, ${input.legacy.outcome}, ${input.legacy.playerId}, ${input.legacy.reason},
        ${input.shadow.outcome}, ${input.shadow.playerId}, ${input.shadow.reason}, ${input.legacy.checksum},
        ${input.shadow.checksum}, ${[...input.usedPlayerIds]}::uuid[], ${input.latencyMs}
      ) ON CONFLICT (command_inbox_id) DO NOTHING
    `;
  },

  async isBoardCertified(boardId: string, versionId: string): Promise<boolean> {
    const rows = await sql<Array<{ ok: boolean }>>`
      SELECT true AS ok FROM football_grid_board_certifications
       WHERE judge_version_id = ${versionId} AND board_id = ${boardId} AND status = 'certified'
    `;
    return rows.length > 0;
  },
};
