import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';
import '../setup.js';
const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres> }));
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; } }));
const url = process.env.CONNECTIONS_ROOMS_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:(5432|5436)\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local test database required');
db.sql = postgres(url ?? 'postgresql://unused@127.0.0.1:1/unused', { max: 4, onnotice: () => undefined });
const fake = vi.hoisted(() => ({ rows: vi.fn(), facts: vi.fn() }));
vi.mock('../../src/modules/harness/harness.days.connections.js', () => ({
  conexionesRows: fake.rows, CONEXIONES: { wrongNow: fake.facts },
}));
const { refillConnections } = await import('../../src/modules/harness/harness.connections-rooms.js');
const night = new Date('2027-01-05T00:30Z');
const text = (en: string) => ({ en, ka: en, ru: en, tr: en, es: en });
const tiles = Array.from({ length: 16 }, (_, i) => {
  const name = 'Lumo ' + i;
  return { id: String(i).padStart(8, '0'), player: 'moon' + i, name: { en: name, ka: name, ru: name }, portrait: null };
});
const board = { id: 'moon-board', difficulty: 'medium', tiles,
  groups: [1,2,3,4].map((tier, i) => ({
    id: 'group-' + i, key: 'club:moon' + i, tier, link: text('Moon ' + i),
    decoys: [1,2,3].map((x) => text('Star ' + x)), members: tiles.slice(4*i, 4*i+4).map((t) => t.id),
  })),
};

describe.skipIf(!url)('Connections rooms', () => {
  const s = db.sql;
  beforeEach(async () => {
    vi.clearAllMocks();
    fake.rows.mockResolvedValue([{ content: { board } }]);
    fake.facts.mockResolvedValue({ unseen: 0, wrong: new Map() });
    await s`UPDATE harness.settings SET paused = false`;
    await s`UPDATE harness.agents SET status = 'active' WHERE slug IN ('answer-checker-codex','answer-checker-claude')`;
    await s`UPDATE harness.policies SET value = 'true' WHERE key = 'content_check.zone_match.on'`;
    await s`DELETE FROM harness.content_rounds WHERE game = 'conexiones_rooms'`;
    await s`DELETE FROM harness.policies WHERE key = 'rooms.conexiones.refill.last'`;
    await s`DELETE FROM room_pool WHERE game = 'conexiones'`;
    await s`DELETE FROM conexiones_ledger`;
  });
  afterAll(async () => { await s.end(); });

  async function start() {
    await s`UPDATE harness.policies SET value = 'true' WHERE key = 'rooms.conexiones.refill'`;
    await refillConnections(night);
    const [round] = await s`SELECT id, asked FROM harness.content_rounds WHERE game = 'conexiones_rooms'`;
    expect(round?.asked).toHaveLength(5);
    expect(await s`SELECT id FROM harness.jobs WHERE content_round_id = ${round!.id}`).toHaveLength(2);
    return round!;
  }

  it('defaults off and stays out of busy hours', async () => {
    await refillConnections(night);
    await s`UPDATE harness.policies SET value = 'true' WHERE key = 'rooms.conexiones.refill'`;
    await refillConnections(new Date('2027-01-05T17:00Z'));
    expect(fake.rows).not.toHaveBeenCalled();
  });

  it('closes a failed pair without publishing or starting more work in the same hour', async () => {
    const round = await start();
    await s`UPDATE harness.jobs SET status = 'failed', finished_at = now() WHERE content_round_id = ${round.id} AND agent_slug = 'answer-checker-codex'`;
    await refillConnections(night);
    await refillConnections(night);
    expect(fake.rows).toHaveBeenCalledTimes(1);
    expect(await s`SELECT status FROM harness.content_rounds WHERE id = ${round.id}`).toMatchObject([{ status: 'held' }]);
    expect(await s`SELECT id FROM harness.jobs WHERE content_round_id = ${round.id} AND status = 'queued'`).toHaveLength(0);
  });

  it.each(['ok', 'stand-in', 'wrong', 'unseen', 'overlap', 'off', 'changed', 'withdrawn'])('checks %s before publishing and recording all seats', async (mode) => {
    const round = await start();
    const answers = round.asked.map((a: { id: string; order: number[] }) => ({
      id: a.id, answer: 'ABCD'[a.order.indexOf(0)], verdict: 'ok', how: 'known', translations: [],
    }));
    await s`INSERT INTO harness.content_round_answers (round_id, checker, model, items)
      VALUES (${round.id}, 'codex', ${mode === 'stand-in' ? 'claude-opus-4' : 'gpt-test'}, ${s.json(answers)})`;
    await refillConnections(night);
    expect(fake.facts).not.toHaveBeenCalled();
    if (mode === 'wrong') answers[0].answer = answers[0].answer === 'A' ? 'B' : 'A';
    if (mode === 'unseen') fake.facts.mockResolvedValue({ unseen: 1, wrong: new Map() });
    if (mode === 'off') await s`UPDATE harness.policies SET value = 'false' WHERE key = 'rooms.conexiones.refill'`;
    if (mode === 'changed') await s`UPDATE harness.content_rounds SET asked = jsonb_set(asked,'{4,board,difficulty}','"hard"') WHERE id = ${round.id}`;
    if (mode === 'overlap') await s`INSERT INTO conexiones_ledger (side,board_id,group_id,link_key,player_id,player_name,day)
      SELECT 'daily','moon','moon','club:moon0','moon'||i,'lumo '||i,current_date FROM generate_series(0,3) i`;
    if (mode === 'withdrawn') await s`INSERT INTO room_pool (game,item_id,difficulty,fingerprint,payload,enabled)
      VALUES ('conexiones','moon-board','easy','original','{}',false)`;
    await s`INSERT INTO harness.content_round_answers (round_id, checker, model, items)
      VALUES (${round.id}, 'claude', 'claude-sonnet-4', ${s.json(answers)})`;
    await refillConnections(night);
    await refillConnections(night);
    expect(fake.rows).toHaveBeenCalledTimes(1);
    expect(await s`SELECT difficulty FROM room_pool WHERE game = 'conexiones' AND enabled`).toMatchObject(mode === 'ok' ? [{ difficulty: 'easy' }] : []);
    expect(await s`SELECT player_id FROM conexiones_ledger WHERE side = 'room'`).toHaveLength(mode === 'ok' ? 16 : 0);
  });
});
