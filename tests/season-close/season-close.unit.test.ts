import { describe, expect, it } from 'vitest';
import { badgeEarns, seasonTierKey } from '../../src/modules/items/items.grants.js';
import { itemMetaOf } from '../../src/modules/items/items.meta.js';
import { TIER_NAMES } from '../../src/modules/rank/rank.formula.js';
import { CLOSE_COIN_BANDS, GOAT_GRADE, bestPlacement, coinBandOf, frameSlugOf, gradeOfPeak, tierScope } from '../../src/modules/season-close/season-close.rules.js';

const unusedDb = {} as never;

describe('season close rules', () => {
  it('ECONOMY-V2 §3 amounts: placed 500 · 1,000 · 2,000 · 3,500 · top band 5,000', () => {
    expect(CLOSE_COIN_BANDS.map((b) => b.coins)).toEqual([500, 1_000, 2_000, 3_500, 5_000]);
    expect(TIER_NAMES.map((_, i) => coinBandOf(i + 1).coins)).toEqual([500, 500, 500, 500, 1_000, 1_000, 2_000, 2_000, 3_500, 3_500, 5_000]);
    expect(coinBandOf(GOAT_GRADE)).toEqual({ band: 'top', coins: 5_000 });
  });

  it('a peak maps to its tier grade (1 = Academy … 11 = GOAT) on the game bands', () => {
    expect(gradeOfPeak('tenable', 0)).toBe(1);
    expect(gradeOfPeak('tenable', 1449)).toBe(7);
    expect(gradeOfPeak('tenable', 1450)).toBe(8);
    expect(gradeOfPeak('tenable', 2399)).toBe(10);
    expect(gradeOfPeak('tenable', 2400)).toBe(11);
    expect(GOAT_GRADE).toBe(11);
  });

  it('every grade names one of the 11 season frame rows', () => {
    expect(TIER_NAMES.map((_, i) => frameSlugOf(i + 1))).toEqual([
      'avatar_frame_season_academy', 'avatar_frame_season_youth_prospect', 'avatar_frame_season_reserve', 'avatar_frame_season_bench',
      'avatar_frame_season_rotation', 'avatar_frame_season_starting11', 'avatar_frame_season_key_player', 'avatar_frame_season_captain',
      'avatar_frame_season_world_class', 'avatar_frame_season_legend', 'avatar_frame_season_goat',
    ]);
    expect(frameSlugOf(12)).toBeNull();
    expect(tierScope(3, 'darts501')).toBe('S3:darts501');
  });

  it('the best placement: highest tier, then peak RP, then game key', () => {
    const p = (gameKey: string, grade: number, peakRp: number) => ({ gameKey, grade, peakRp, finalRp: 0 });
    expect(bestPlacement([p('tenable', 8, 1460), p('darts501', 9, 1700)])!.gameKey).toBe('darts501');
    expect(bestPlacement([p('tenable', 8, 1500), p('darts501', 8, 1460)])!.gameKey).toBe('tenable');
    expect(bestPlacement([p('tenable', 8, 1460), p('darts501', 8, 1460)])!.gameKey).toBe('darts501');
    expect(bestPlacement([])).toBeNull();
  });
});

describe('the earn predicate accepts season_tier sources', () => {
  const frame = (tier: string) => itemMetaOf({ rewardOnly: true, earn: { source: 'season_tier', tier, store: false } }).earn!;

  it('a season_tier grant earns exactly its own tier frame', async () => {
    expect(seasonTierKey(11)).toBe('goat');
    expect(await badgeEarns(unusedDb, frame('captain'), 'season_tier', 'S3:tenable', 8)).toBe(true);
    expect(await badgeEarns(unusedDb, frame('goat'), 'season_tier', 'S3:tenable', 11)).toBe(true);
    expect(await badgeEarns(unusedDb, frame('captain'), 'season_tier', 'S3:tenable', 9)).toBe(false);
    expect(await badgeEarns(unusedDb, frame('captain'), 'title_contender', 'S3', 8)).toBe(false);
  });

  it('badge earn paths are unchanged (a season_tier grant never earns them)', async () => {
    const badgePath = itemMetaOf({ earn: { source: 'badge', badge: 'perfect_match', grade: 2 } }).earn!;
    expect(await badgeEarns(unusedDb, badgePath, 'perfect_match', '', 2)).toBe(true);
    expect(await badgeEarns(unusedDb, badgePath, 'perfect_match', '', 3)).toBe(true);
    expect(await badgeEarns(unusedDb, badgePath, 'perfect_match', '', 1)).toBe(false);
    expect(await badgeEarns(unusedDb, badgePath, 'season_tier', 'S3:tenable', 11)).toBe(false);
  });
});
