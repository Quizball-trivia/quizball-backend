import { afterEach, describe, expect, it } from 'vitest';
import { config } from '../../src/core/config.js';
import { draftPacks, setActiveReleaseForTests } from '../../src/modules/draft/draft.content.js';
import { checkOnlineTables } from '../../src/modules/online/online-boot.js';
import { isRankedAdmissionOn, reopenRankedGame } from '../../src/modules/rank/rank.games.js';
import { inventedUniverse } from '../draft/draft.fixture.js';

// Invented leagues only (tests/draft/draft.fixture.ts).
draftPacks.set('boot', inventedUniverse());
const cfg = config as { SEASON3_RANKED_ENABLED: boolean; SEASON3_RANKED_GAMES: string[]; ONLINE_DRAFT_LEAGUE: string };
const before = { on: cfg.SEASON3_RANKED_ENABLED, games: cfg.SEASON3_RANKED_GAMES, league: cfg.ONLINE_DRAFT_LEAGUE };
afterEach(() => { cfg.SEASON3_RANKED_ENABLED = before.on; cfg.SEASON3_RANKED_GAMES = before.games; cfg.ONLINE_DRAFT_LEAGUE = before.league; reopenRankedGame('draft'); setActiveReleaseForTests(null); });

describe('one switch for ranked Elo', () => {
  it('on: every ranked game is rated, Kick Off, Tic Tac Toe and Auction included, with no list; off: none', () => {
    cfg.SEASON3_RANKED_GAMES = [];
    cfg.SEASON3_RANKED_ENABLED = true;
    for (const key of ['zone_match', 'football_grid', 'auction', 'tenable', 'draft']) expect(isRankedAdmissionOn(key)).toBe(true);
    expect(isRankedAdmissionOn('not_a_game')).toBe(false);
    cfg.SEASON3_RANKED_ENABLED = false;
    for (const key of ['zone_match', 'football_grid', 'auction']) expect(isRankedAdmissionOn(key)).toBe(false);
  });
});

describe('ranked queue tables at boot', () => {
  it('a Draft league the active pack does not have closes the ranked Draft queue; a league it has (re)opens it', async () => {
    setActiveReleaseForTests('boot');
    cfg.SEASON3_RANKED_GAMES = ['draft', 'tenable'];
    cfg.ONLINE_DRAFT_LEAGUE = 'no-such-league';
    expect(await checkOnlineTables()).toBe('closed');
    expect(isRankedAdmissionOn('draft')).toBe(false);
    expect(isRankedAdmissionOn('tenable')).toBe(true);
    cfg.ONLINE_DRAFT_LEAGUE = 'sol';
    expect(await checkOnlineTables()).toBe('ok');
    expect(isRankedAdmissionOn('draft')).toBe(true);
  });

  it('with Draft not switched on nothing is checked', async () => {
    cfg.SEASON3_RANKED_GAMES = ['tenable'];
    cfg.ONLINE_DRAFT_LEAGUE = 'no-such-league';
    expect(await checkOnlineTables()).toBe('ok');
  });
});
