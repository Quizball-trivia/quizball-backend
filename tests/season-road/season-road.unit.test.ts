import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { BADGE_BY_KEY } from '../../src/modules/badges/badges.definitions.js';
import { canonicalGame } from '../../src/modules/badges/badges.games.js';
import { TITLE_DEFS } from '../../src/modules/badges/badges.titles.js';
import { parseGameItemMetadata } from '../../src/modules/store/game-items.js';
import { manifestEntry, manifestPairs } from '../../src/modules/season-road/game-manifest.js';
import {
  ROAD_BADGE, ROAD_LAST_LEVEL, ROAD_TITLE_BADGE, SEASON3_ROAD, allRewards, levelCost, levelForXp, roadForSeason, roadSkins, xpForLevel,
} from '../../src/modules/season-road/road.definitions.js';
import { bandXp, finishXp, peakTierXp, streakXp } from '../../src/modules/season-road/season-road.rules.js';
import { ROAD_LAUNCH_SLUGS } from '../../src/modules/season-road/road.definitions.js';

describe('game manifest', () => {
  it('maps every producer to the canonical game the badges module counts', () => {
    const pairs = manifestPairs();
    expect(pairs.length).toBeGreaterThan(60);
    for (const { source, gameKey } of pairs) {
      const entry = manifestEntry(source, gameKey);
      expect(entry, `${source}|${gameKey}`).not.toBeNull();
      expect(entry!.game, `${source}|${gameKey}`).toBe(canonicalGame(gameKey));
    }
  });

  it('classifies modes, lengths and participation rules', () => {
    expect(manifestEntry('rank:zone', 'ranked:zone_match')).toEqual({ game: 'zone_match', mode: 'ranked', length: 'long', participation: 'rank_verdict' });
    expect(manifestEntry('ggt', 'guess_the_goal')).toMatchObject({ length: 'short', mode: 'free' });
    expect(manifestEntry('draft_free', 'draft')).toMatchObject({ game: 'draft', length: 'short' });
    expect(manifestEntry('draft_budget', 'draft')).toMatchObject({ game: 'draft', mode: 'daily', length: 'standard' });
    expect(manifestEntry('daily_challenge', 'dc:moneyDrop')).toMatchObject({ game: 'daily_challenges', mode: 'daily' });
    expect(manifestEntry('ttt', 'tic_tac_toe')).toMatchObject({ game: 'football_grid', mode: 'online' });
    expect(manifestEntry('tenable_daily', 'tenable_daily')).toMatchObject({ game: 'tenable' });
  });

  it('gives no entry to unknown producers, unknown ranked games, unverified dailies or mismatched pairs', () => {
    expect(manifestEntry('stake', 'stake_game')).toBeNull();
    expect(manifestEntry('rank:room', 'ranked:unknown')).toBeNull();
    expect(manifestEntry('daily_challenge', 'dc:notAType')).toBeNull();
    expect(manifestEntry('ggt', 'draft')).toBeNull();
    expect(manifestEntry('auction', 'ranked:auction')).toBeNull();
  });
});

describe('XP amounts', () => {
  const base = { length: 'standard' as const, good: false, firstOfGame: false, gamesBefore: 0, matchdayOpened: false, debut: false };

  it('diminishes finish XP by the day count and never reaches 0', () => {
    expect([1, 10, 11, 30, 31, 500].map(bandXp)).toEqual([20, 20, 10, 10, 5, 5]);
    expect(finishXp({ ...base, n: 11 }).total).toBe(10);
    expect(finishXp({ ...base, n: 99 }).total).toBe(5);
  });

  it('halves (rounding up) a short game', () => {
    expect(finishXp({ ...base, n: 1, length: 'short' }).finish).toBe(10);
    expect(finishXp({ ...base, n: 31, length: 'short' }).finish).toBe(3);
  });

  it('pays a good result within the first 10 finishes only', () => {
    expect(finishXp({ ...base, n: 10, good: true }).good).toBe(10);
    expect(finishXp({ ...base, n: 11, good: true }).good).toBe(0);
  });

  it('pays the first finish of a game for 6 games a day', () => {
    expect(finishXp({ ...base, n: 3, firstOfGame: true, gamesBefore: 5 }).firstGame).toBe(20);
    expect(finishXp({ ...base, n: 7, firstOfGame: true, gamesBefore: 6 }).firstGame).toBe(0);
  });

  it('adds the Matchday opener and Debut', () => {
    const all = finishXp({ ...base, n: 1, good: true, firstOfGame: true, matchdayOpened: true, debut: true });
    expect(all).toEqual({ finish: 20, good: 10, firstGame: 20, matchday: 50, debut: 100, total: 200 });
  });

  it('halves the match XP of a ranked repeat pair (finish and good result), not the day bonuses', () => {
    expect(finishXp({ ...base, n: 1, good: true, repeat: true, firstOfGame: true, matchdayOpened: true })).toMatchObject({ finish: 10, good: 5, firstGame: 20, matchday: 50 });
    expect(finishXp({ ...base, n: 31, repeat: true }).finish).toBe(3);
  });

  it('pays each peak tier 150 + 50 per tier, 600 at the top, nothing for the bottom tier', () => {
    expect([1, 2, 3, 10, 11, 12].map(peakTierXp)).toEqual([0, 150, 200, 550, 600, 0]);
  });

  it('pays streak milestones 3/7/14 and every 30', () => {
    expect([1, 2, 3, 7, 14, 15, 30, 60, 61].map(streakXp)).toEqual([0, 0, 100, 250, 500, 0, 1000, 1000, 0]);
  });
});

describe('level curve', () => {
  it('matches PROGRESSION-SYSTEM.md §3.4', () => {
    expect([2, 6, 7, 10, 11, 30, 31, 50, 51].map(levelCost)).toEqual([150, 150, 250, 250, 600, 600, 1025, 1025, 0]);
    expect(xpForLevel(1)).toBe(0);
    expect(xpForLevel(6)).toBe(750);
    expect(xpForLevel(10)).toBe(1750);
    expect(xpForLevel(30)).toBe(13750);
    expect(xpForLevel(50)).toBe(34250);
  });

  it('reads levels at and just below every threshold', () => {
    for (let level = 2; level <= ROAD_LAST_LEVEL; level++) {
      expect(levelForXp(xpForLevel(level))).toBe(level);
      expect(levelForXp(xpForLevel(level) - 1)).toBe(level - 1);
    }
    expect(levelForXp(0)).toBe(1);
    expect(levelForXp(10_000_000)).toBe(ROAD_LAST_LEVEL);
  });
});

const MIGRATIONS = join(__dirname, '../../supabase/migrations');
const migrationText = readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).map((f) => readFileSync(join(MIGRATIONS, f), 'utf8'));

function seededMetadata(slug: string): Record<string, unknown> | null {
  for (const text of migrationText) {
    const at = text.indexOf(`'${slug}'`);
    if (at < 0) continue;
    const match = /'(\{"game":[^']+\})'/.exec(text.slice(at));
    if (match) return JSON.parse(match[1]!) as Record<string, unknown>;
  }
  return null;
}

describe('Road definitions', () => {
  it('has a reward at every level 2–50 and 13 skins with distinct slugs and item ids', () => {
    for (let level = 2; level <= ROAD_LAST_LEVEL; level++) expect(SEASON3_ROAD.rewardsAt(level).length, `level ${level}`).toBeGreaterThan(0);
    const skins = roadSkins(SEASON3_ROAD);
    expect(skins).toHaveLength(13);
    expect(new Set(skins.map((s) => s.reward.slug)).size).toBe(13);
    expect(new Set(skins.map((s) => s.reward.itemId)).size).toBe(13);
    expect(roadForSeason(3)).toBe(SEASON3_ROAD);
    expect(roadForSeason(4)).toBeNull();
  });

  it('the launch items are the 11 skins the Road added (the Road ball and stadium were in the pass before)', () => {
    const skins = roadSkins(SEASON3_ROAD).map((s) => s.reward.slug);
    expect(ROAD_LAUNCH_SLUGS.size).toBe(11);
    for (const slug of ROAD_LAUNCH_SLUGS) expect(skins).toContain(slug);
    expect(skins.filter((slug) => !ROAD_LAUNCH_SLUGS.has(slug)).sort()).toEqual(['profile_stadium_road', 'zm_ball_season3_road']);
  });

  it('every skin is seeded as an earn-only road product of its level, slot and item id', () => {
    for (const { level, reward } of roadSkins(SEASON3_ROAD)) {
      const meta = seededMetadata(reward.slug);
      expect(meta, reward.slug).not.toBeNull();
      expect(meta).toMatchObject({ game: reward.game, slot: reward.slot, itemId: reward.itemId, acquire: 'earn', earn: { source: 'road', level, season: 3 } });
      expect(parseGameItemMetadata('cosmetic', meta), reward.slug).not.toBeNull();
      const idPattern = reward.slot === 'frame' ? /^[a-z][a-z0-9_]*$/ : /^[A-Za-z0-9_-]+$/;
      expect(reward.itemId).toMatch(idPattern);
    }
  });

  it('titles and the badge are defined with grades at their levels', () => {
    const titleBadge = BADGE_BY_KEY.get(ROAD_TITLE_BADGE)!;
    const roadBadge = BADGE_BY_KEY.get(ROAD_BADGE)!;
    expect(titleBadge).toMatchObject({ scope: 'season', titleOnly: true, meta: true });
    expect(roadBadge.scope).toBe('season');
    for (const { level, reward } of allRewards(SEASON3_ROAD)) {
      if (reward.kind === 'title') {
        const def = TITLE_DEFS.find((t) => t.id === reward.titleId);
        expect(def, reward.titleId).toBeDefined();
        expect(def!.source).toEqual({ kind: 'grant', badge: ROAD_TITLE_BADGE, minGrade: reward.grade });
        expect(titleBadge.thresholds[reward.grade - 1]).toBe(level);
      }
      if (reward.kind === 'badge') expect(roadBadge.thresholds[reward.grade - 1]).toBe(level);
    }
    expect(roadBadge.thresholds).toEqual([6, 25, 45]);
    expect(titleBadge.thresholds).toEqual([6, 25, 50]);
  });

  it('pays 250 coins at the old helpline levels 12/22/32/42 (same receipt keys) and 50 on every other plain level', () => {
    expect(SEASON3_ROAD.rewardsAt(12)).toEqual([{ key: 'helpline-fifty', kind: 'coins', coins: 250 }]);
    expect(SEASON3_ROAD.rewardsAt(42)).toEqual([{ key: 'helpline-second', kind: 'coins', coins: 250 }]);
    expect(SEASON3_ROAD.rewardsAt(3)).toEqual([{ key: 'coins', kind: 'coins', coins: 50 }]);
    expect(allRewards(SEASON3_ROAD).filter((r) => r.reward.kind === 'helpline')).toHaveLength(0);
    expect(allRewards(SEASON3_ROAD).filter((r) => r.reward.kind === 'coins')).toHaveLength(36);
  });
});
