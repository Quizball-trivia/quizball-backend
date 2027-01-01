import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import '../setup.js';

/** Opt-in, real PostgreSQL with every migration applied: AGENT_WORK_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/quizball_room_test_<name> */
const db = await vi.hoisted(async () => {
  const { default: connect } = await import('postgres');
  return { sql: connect(process.env.AGENT_WORK_TEST_DATABASE_URL ?? 'postgresql://localhost:1/unused', { max: 2, onnotice: () => undefined }) };
});
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; }, withStatementTimeout: (read: (tx: unknown) => Promise<unknown>) => db.sql.begin(read as never) }));
const url = process.env.AGENT_WORK_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:5432\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local test database required');
const { config } = await import('../../src/core/config.js');
const { gameLines } = await import('../../src/modules/harness/harness.game-lines.js');
const { SHELVES } = await import('../../src/modules/harness/harness.game-shelves.js');

describe.skipIf(!url)('the list of all games, from the database', { timeout: 60_000 }, () => {
  afterEach(() => { vi.restoreAllMocks(); });
  afterAll(() => db.sql.end());
  const line = async (key: string) => { gameLines.clearCache(); return (await gameLines.list()).games.find((g) => g.key === key)!; };

  it('says how many boards of Tic Tac Toe players can get, so that HQ knows how it stands with the game', async () => {
    Object.assign(config, { FOOTBALL_GRID_CONTENT_ENABLED: true, FOOTBALL_GRID_QUEUE_ENABLED: true });
    // Without a board there are none; that is known too.
    expect((await line('football-grid')).playable).toBe(0);
    vi.spyOn(SHELVES.boards, 'groups').mockResolvedValue([{ live: 5 }, { live: 2 }] as never);
    expect((await line('football-grid')).playable).toBe(7);
    expect((await line('zone-match')).playable).toBeNull();
    vi.mocked(SHELVES.boards.groups).mockRejectedValue(new Error('too slow'));
    expect((await line('football-grid')).playable).toBeNull();
  });
});
