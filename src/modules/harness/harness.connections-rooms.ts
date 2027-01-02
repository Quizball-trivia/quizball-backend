import { randomUUID } from 'node:crypto';
import { sql } from '../../db/index.js';
import { boardHash, refuseOverlap, writeLedger } from '../conexiones/conexiones.seed.js';
import { dayBoardSchema } from '../conexiones/conexiones.rules.js';
import { CX_MATCH_ORDER } from '../room/games/conexiones/conexiones.engine.js';
import { CONEXIONES_CONTENT_LOCK, CX_DIFFICULTIES, CX_LOCALES, cxBoardSchema, nameIn, type CxBoard, type CxDifficulty } from '../room/games/conexiones/conexiones.rules.js';
import { CHECKERS, checkReady, judgeWithEvidence, optionOrder, pairTrouble, shown, standsIn, type Answer, type Asked } from './harness.content-care.js';
import { CONEXIONES, conexionesRows } from './harness.days.connections.js';

type Db = typeof sql;
type Task = Asked & { board?: CxBoard };
type Reply = { checker: string; model: string | null; items: Answer[] };
const GAME = 'conexiones_rooms';
const KEY = 'rooms.conexiones.refill';

// Twenty full matches, using the same proportions as the room draw.
async function needed(tx: Db): Promise<CxDifficulty[]> {
  const rows = await tx`SELECT difficulty, count(*)::int AS n FROM room_pool WHERE game = 'conexiones' AND enabled GROUP BY difficulty`;
  return CX_DIFFICULTIES.filter((d) => (rows.find((r) => r.difficulty === d)?.n ?? 0) < 20 * CX_MATCH_ORDER.filter((x) => x === d).length);
}

function packet(board: CxBoard) {
  const hash = boardHash(board), salt = randomUUID();
  const tiles = new Map(board.tiles.map((t) => [t.id, t.name]));
  const asked: Task[] = [];
  const questions = board.groups.map((g) => {
    const task = { id: g.id, hash, order: optionOrder(g.id, salt), correctIndex: 0 };
    asked.push(task);
    const prompt = Object.fromEntries(CX_LOCALES.map((l) => [l, g.members.map((m) => nameIn(tiles.get(m)!, l)).join(', ')]));
    return shown(task, { prompt, options: [g.link, ...g.decoys] }, 'Connections — which single link fits all four?');
  });
  // Do not reveal the four correct options in the difficulty check.
  const order = optionOrder(board.id, salt).filter((i) => i < 2);
  const level = { id: board.id, hash, order, correctIndex: 0, board };
  asked.push(level);
  questions.push(shown(level, {
    prompt: { en: 'Taking the four questions together, is this a fair ' + board.difficulty + ' board for football fans finding the four groups from shuffled names?' },
    options: [{ en: 'Yes' }, { en: 'No' }],
  }, 'Connections'));
  return { asked, questions };
}

function approvedRoom(asked: Task[], replies: Reply[]): CxBoard | null {
  if (replies.length !== 2 || standsIn(replies) || pairTrouble(replies)) return null;
  const parsed = cxBoardSchema.safeParse(asked.at(-1)?.board);
  if (!parsed.success) return null;
  const board = parsed.data, hash = boardHash(board);
  const ids = [...board.groups.map((g) => g.id), board.id];
  if (asked.length !== ids.length || asked.some((a, i) => a.id !== ids[i] || a.hash !== hash)) return null;
  return replies.every((r) => r.items.length === asked.length && asked.every((a) =>
    judgeWithEvidence(a, r.items.find((i) => i.id === a.id)).verdict === 'ok')) ? board : null;
}

async function publish(tx: Db, board: CxBoard, today: string): Promise<boolean> {
  const facts = await CONEXIONES.wrongNow!(tx, [{ day: today, content: { board } }], today);
  if (facts.unseen || facts.wrong.size) return false;
  await tx`SELECT pg_advisory_xact_lock(hashtext(${CONEXIONES_CONTENT_LOCK}))`;
  if (!(await needed(tx)).includes(board.difficulty)) return false;
  try {
    await refuseOverlap(tx, 'room', [board]);
  } catch (err) {
    if (err instanceof Error && err.message.endsWith('; refused')) return false;
    throw err;
  }
  const added = await tx`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, enabled)
    VALUES ('conexiones', ${board.id}, ${board.difficulty}, ${boardHash(board)}, ${tx.json(board)}, true)
    ON CONFLICT DO NOTHING RETURNING item_id`;
  if (!added.length) return false;
  await writeLedger(tx, 'room', [{ board }]);
  return true;
}

export async function refillConnections(now = new Date()): Promise<void> {
  const local = new Date(now.getTime() + 4 * 3600000);
  if (local.getUTCHours() < 4 || local.getUTCHours() >= 10) return;
  const today = local.toISOString().slice(0, 10);
  await sql.begin(async (t) => {
    const tx = t as unknown as Db;
    const [on] = await tx`SELECT 1 FROM harness.policies WHERE key = ${KEY} AND value = 'true'::jsonb FOR SHARE`;
    if (!on) return;
    const [lock] = await tx`SELECT pg_try_advisory_xact_lock(hashtext(${GAME})) AS got`;
    if (!lock?.got || !(await checkReady(tx as never)).ready) return;
    await tx`SET LOCAL statement_timeout = '10s'`;
    const [open] = await tx<Array<{ id: string; asked: Task[]; old: boolean }>>`
      SELECT id, asked, created_at < now() - interval '24 hours' AS old FROM harness.content_rounds
       WHERE game = ${GAME} AND status = 'checking' FOR UPDATE`;
    if (open) {
      const replies = await tx<Reply[]>`SELECT checker, model, items FROM harness.content_round_answers WHERE round_id = ${open.id}`;
      if (replies.length < 2) {
        const [dead] = await tx`SELECT 1 FROM harness.jobs WHERE content_round_id = ${open.id} AND status IN ('failed','cancelled') LIMIT 1`;
        if (!open.old && !dead) return;
        await tx`UPDATE harness.jobs SET status = 'cancelled', finished_at = now(), error = 'Connections check ended',
          lease_owner = NULL, lease_token = NULL, lease_until = NULL WHERE content_round_id = ${open.id} AND status IN ('queued','running')`;
      }
      const board = !open.old && approvedRoom(open.asked, replies);
      const added = !!board && await publish(tx, board, today);
      await tx`UPDATE harness.content_rounds SET status = ${added ? 'done' : 'held'}, finished_at = now(),
        result = ${tx.json({ added: Number(added), turnedDown: Number(!added) })},
        error = ${added ? null : open.old ? 'Expired' : !board ? 'Two independent approvals missing' : 'Facts, overlap or pool changed'}
        WHERE id = ${open.id}`;
      return;
    }
    const gaps = await needed(tx);
    if (!gaps.length) return;
    // At most one attempt per hour, including an empty draw. Rotate among missing levels.
    const [attempt] = await tx`INSERT INTO harness.policies (key, value, note) VALUES
      (${KEY + '.last'}, to_jsonb(now()), 'Last Connections room draw')
      ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = now()
      WHERE harness.policies.updated_at < now() - interval '1 hour' RETURNING key`;
    if (!attempt) return;
    const difficulty = gaps[(local.getUTCHours() - 4) % gaps.length]!;
    const future = new Date(local.getTime() + 30 * 86400000).toISOString().slice(0, 10);
    const [made] = await conexionesRows(tx, [future], today, undefined, undefined, difficulty);
    if (!made) return;
    const board = dayBoardSchema.parse(made.content).board;
    const { asked, questions } = packet({ ...board, difficulty });
    const [round] = await tx`INSERT INTO harness.content_rounds (game, asked) VALUES (${GAME}, ${tx.json(asked as never)}) RETURNING id`;
    // Under 5 GPT takes it also when stored questions wait for its week: a Claude in its place cannot let a board in, and the draw would be for nothing.
    for (const c of CHECKERS) await tx`INSERT INTO harness.jobs (kind, agent_slug, content_round_id, priority, max_attempts, input)
      VALUES ('content_check', ${c.slug}, ${round!.id}, 4, 1, ${tx.json({ line: 'bank', checker: c.checker, today, questions } as never)})`;
  });
}
