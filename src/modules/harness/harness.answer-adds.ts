import { officialAdds } from '../room/games/shared-player/official.js';
import { sql } from '../../db/index.js';
import { currentFootballerNames } from '../footballers/footballers.names.js';
import { contentHash as pistasHash, parseDayFile } from '../pistas/pistas.seed.js';
import { pistasContent } from '../pistas/pistas.service.js';
import { sharedPlayerItemSchema, sharedPlayerPackSchema } from '../room/games/shared-player/shared-player.engine.js';
import { sharedPlayerDailyContent } from '../shared-player-daily/shared-player-daily.service.js';
import { answerKey } from '../sky-shot/sky-shot.match.js';
import { skyShotHq } from '../sky-shot/sky-shot.questions.js';
import { lockContent } from '../sky-shot/sky-shot.seed.js';
import { skyShotContent } from '../sky-shot/sky-shot.service.js';
import { ultimoCategorySchema } from '../ultimo/ultimo.match.js';
import { contentHash as wordgameHash } from '../wordgame-daily/wordgame-daily.seed.js';

// Where a right answer a game refused is written, game by game, and how it is taken out again. An answer goes into a
// list of the question itself; undoing removes exactly what was added, whatever changed since. A day that has begun is
// never touched. The games not named here work their answers out from facts (Tic Tac Toe, Darts 501, Football Top 10,
// Squad Spin, the chains): there a list is not where an answer belongs, so a find waits for a person.

type Db = typeof sql;
type Rec = Record<string, unknown>;
/** `at`: the list inside the row (a slot, a group, a pair). */
export interface Change { table: 'question_payloads' | 'fifa_cards' | 'pistas_days' | 'shared_player_days' | 'room_pool' | 'duel_pool' | 'sky_shot_judgements' | 'sky_shot_questions'; key: string; at: string; added: string[]; /** Sky Shot: whose spelling it is and who said so. */ as?: { name: string; answerId: string | null; source: string | null; model: string } }
/** An answer to add: `forms` are the spellings refused, or the answer itself when nobody could give it. */
export interface ToAdd { game: string; questionId: string; answer: string; forms: string[]; means: string | null; source: string | null; model: string }

const list = (v: unknown): string[] | null => (Array.isArray(v) && v.every((x) => typeof x === 'string') ? (v as string[]) : null);
const byId = (v: unknown, id: string): Rec | undefined => (Array.isArray(v) ? (v as Rec[]).find((x) => String(x?.id) === id) : undefined);

/** Pure: puts texts into a list, or takes them out. The texts that really changed it. */
export function edit(items: string[], texts: readonly string[], how: 'add' | 'remove'): string[] {
  const changed: string[] = [];
  for (const text of texts) {
    const at = items.indexOf(text);
    if (how === 'add' ? at >= 0 : at < 0) continue;
    if (how === 'add') items.push(text); else items.splice(at, 1);
    changed.push(text);
  }
  return changed;
}

/** Pure: the list of a bank question that `at` names. */
export function bankList(payload: Rec, at: string): string[] | null {
  const [what, ...rest] = at.split(':');
  const id = rest.join(':');
  if (what === 'answer') return list(payload.accepted_answers);
  if (what === 'slot') return list(byId(payload.slots, id)?.accepted_answers);
  return what === 'group' ? list(byId(payload.answer_groups, id)?.accepted_answers) : null;
}

/** One row, read for writing, changed and written back. Null: it may not be changed, or has nothing to add; an empty list: what was to be taken out is gone already. */
async function write(tx: Db, change: Change, how: 'add' | 'remove'): Promise<string[] | null> {
  const { table, key, at, added } = change;
  const done = (changed: string[], rows: { count: number }) => (rows.count > 0 ? changed : null);
  const none = how === 'remove' ? [] : null;
  if (table === 'question_payloads') {
    const [row] = await tx<Array<{ payload: Rec }>>`SELECT payload FROM question_payloads WHERE question_id = ${key} FOR UPDATE`;
    const items = row && bankList(row.payload, at);
    const changed = items ? edit(items, added, how) : [];
    return changed.length ? done(changed, await tx`UPDATE question_payloads SET payload = ${tx.json(row!.payload as never)} WHERE question_id = ${key}`) : none;
  }
  if (table === 'fifa_cards') {
    const [row] = await tx<Array<{ accepted: string[] }>>`SELECT accepted FROM fifa_cards WHERE id = ${key} FOR UPDATE`;
    const changed = row ? edit(row.accepted, added, how) : [];
    return changed.length ? done(changed, await tx`UPDATE fifa_cards SET accepted = ${row!.accepted} WHERE id = ${key}`) : none;
  }
  if (table === 'pistas_days') {
    const [row] = await tx<Array<{ number: number; rounds: Array<{ answer: { accepted: string[] } }> }>>`SELECT number, rounds FROM pistas_days WHERE day = ${key} FOR UPDATE`;
    const items = list(row?.rounds[Number(at)]?.answer.accepted);
    const changed = items ? edit(items, added, how) : [];
    if (!changed.length) return none;
    // By the loader's own rules: no clue may say a name that is accepted, for one.
    parseDayFile(key, { day: key, number: row!.number, rounds: row!.rounds });
    return done(changed, await tx`
      UPDATE pistas_days d SET rounds = ${tx.json(row!.rounds as never)}, content_version = ${pistasHash(row!.rounds as never)}, updated_at = now()
       WHERE d.day = ${key} AND (d.day::timestamp AT TIME ZONE 'America/Argentina/Buenos_Aires') > clock_timestamp() AND NOT EXISTS (SELECT 1 FROM pistas_runs r WHERE r.day = d.day)`);
  }
  if (table === 'shared_player_days') {
    // Found by the pair, not by the day: days change places when the team asks for one (harness.wishes.days.ts).
    const [row] = await tx<Array<{ day: string; pairs: Rec }>>`SELECT day::text AS day, pairs FROM shared_player_days WHERE pairs->'pairs' @> ${tx.json([{ id: at }])} ORDER BY day DESC LIMIT 1 FOR UPDATE`;
    const pair = byId(row?.pairs.pairs, at);
    const items = list(pair?.accepted);
    if (!items) return null;
    const changed = edit(items, how === 'add' ? await officialAdds(tx, pair as never, added) : added, how);
    if (!changed.length) return none;
    sharedPlayerPackSchema.parse(row!.pairs);
    return done(changed, await tx`
      UPDATE shared_player_days d SET pairs = ${tx.json(row!.pairs as never)}, content_version = ${wordgameHash(row!.pairs)}, updated_at = now()
       WHERE d.day = ${row!.day} AND (d.day::timestamp AT TIME ZONE 'America/Argentina/Buenos_Aires') > clock_timestamp() AND NOT EXISTS (SELECT 1 FROM shared_player_runs r WHERE r.day = d.day)`);
  }
  if (table === 'room_pool') {
    const [row] = await tx<Array<{ payload: Rec }>>`SELECT payload FROM room_pool WHERE game = ${at} AND item_id = ${key} FOR UPDATE`;
    const items = list(row?.payload.accepted);
    const changed = items ? edit(items, how === 'add' ? await officialAdds(tx, row!.payload as never, added) : added, how) : [];
    if (!changed.length) return none;
    sharedPlayerItemSchema.parse(row!.payload);
    return done(changed, await tx`UPDATE room_pool SET payload = ${tx.json(row!.payload as never)} WHERE game = ${at} AND item_id = ${key}`);
  }
  if (table === 'duel_pool') {
    const [row] = await tx<Array<{ payload: Rec }>>`SELECT payload FROM duel_pool WHERE game = 'ultimo' AND item_id = ${key} FOR UPDATE`;
    const items = list(byId(row?.payload.answers, at)?.aliases);
    const changed = items ? edit(items, added, how) : [];
    if (!changed.length) return none;
    // One name of two answers is refused here.
    ultimoCategorySchema.parse(row!.payload);
    return done(changed, await tx`UPDATE duel_pool SET payload = ${tx.json(row!.payload as never)} WHERE game = 'ultimo' AND item_id = ${key}`);
  }
  // A new answer that went into the list itself (harness.answer-tester.ts addFacts).
  if (table === 'sky_shot_questions') return how === 'remove' && await skyShotHq.dropProved(tx as never, key, at) ? added : null;
  return skyShot(tx, change, how);
}

/** Sky Shot keeps verdicts on typed answers beside its lists. Only rows of our own are written and taken back, none that is there is changed. */
async function skyShot(tx: Db, { key: promptId, at: day, added, as }: Change, how: 'add' | 'remove'): Promise<string[] | null> {
  // As the Sky Shot page does: its own lock first, then the day's row, alone, which whoever starts the day holds until his run is in.
  await lockContent(tx);
  await tx`SELECT 1 FROM sky_shot_days WHERE day = ${day} FOR UPDATE`;
  const [coming] = await tx`
    SELECT 1 FROM sky_shot_days d WHERE d.day = ${day} AND (d.day::timestamp AT TIME ZONE 'America/Argentina/Buenos_Aires') > clock_timestamp() AND NOT EXISTS (SELECT 1 FROM sky_shot_runs r WHERE r.day = d.day)`;
  if (!coming) return null;
  await tx`SELECT pg_advisory_xact_lock(hashtext(${`sky-shot-accepted|${promptId}`}))`;
  if (how === 'remove') {
    // A verdict a person has decided since, or that is in the question's list by now, is theirs: then all of it stays.
    const [theirs] = await tx`SELECT 1 FROM sky_shot_judgements WHERE question_id = ${promptId} AND key = ANY(${added.map(answerKey)}) AND NOT (review = 'pending' AND model LIKE ${`${SKY_MODEL}%`})`;
    if (theirs) return null;
    const gone = await tx`DELETE FROM sky_shot_judgements WHERE question_id = ${promptId} AND key = ANY(${added.map(answerKey)})`;
    return gone.count > 0 ? added : [];
  }
  if (!as) return null;
  const same = (await tx<Array<{ fits: boolean; tier: number | null; review: string; name: string }>>`SELECT fits, tier, review, name FROM sky_shot_judgements WHERE question_id = ${promptId} AND name IS NOT NULL AND NOT unsure`).filter((r) => answerKey(r.name) === answerKey(as.name));
  // A person has said no to it, or a check has under another spelling. On our own list it stands, whatever a check said of one spelling.
  if (same.some((r) => !r.fits && (r.review !== 'pending' || !as.answerId))) return null;
  const tier = as.answerId ? null : same.find((r) => r.fits && r.tier !== null)?.tier ?? 2;
  const written: string[] = [];
  for (const typed of added) {
    const row = await tx`
      INSERT INTO sky_shot_judgements (question_id, key, typed, fits, name, tier, answer_id, unsure, searched, source_url, model)
      VALUES (${promptId}, ${answerKey(typed)}, ${typed}, true, ${as.name}, ${tier}, ${as.answerId}, false, true, ${as.source}, ${`${SKY_MODEL}: ${as.model}`.slice(0, 80)})
      ON CONFLICT (question_id, key) DO NOTHING`;
    if (row.count > 0) written.push(typed);
  }
  return written.length ? written : null;
}

/** What a program may add in a game: another spelling of an answer it has, a new answer, or both. A game not here works its answers out from facts. */
export const ADDS: Readonly<Record<string, ReadonlyArray<'spelling' | 'answer'>>> = {
  'career-path': ['spelling'], 'missing-xi': ['spelling'], 'card-detective': ['spelling'], 'who-am-i': ['spelling'],
  countdown: ['spelling'], 'last-answer': ['spelling'], 'shared-player': ['answer'], 'sky-shot': ['spelling', 'answer'],
};
const SKY_MODEL = 'Answer Tester';
const DAY = /^(\d{4}-\d{2}-\d{2}):(\d+)$/;
const own = (questionId: string) => { const [id, ...at] = questionId.split(':'); return { id: id!, at: at.join(':') }; };

/** Which list the answer belongs in; null: not one a program may add to. `means`: whose spelling it is, as the game names him. */
async function target(add: ToAdd): Promise<Change | null> {
  const { game, questionId, answer, forms, means } = add;
  if (!ADDS[game]?.includes(forms.length ? 'spelling' : 'answer')) return null;
  const { id, at } = own(questionId);
  const day = DAY.exec(questionId);
  if (game === 'career-path') return { table: 'question_payloads', key: id, at: 'answer', added: forms };
  if (game === 'missing-xi') return { table: 'question_payloads', key: id, at: `slot:${at}`, added: forms };
  if (game === 'card-detective') return { table: 'fifa_cards', key: id, at: '', added: forms };
  if (game === 'who-am-i') return day ? { table: 'pistas_days', key: day[1]!, at: day[2]!, added: forms } : null;
  if (game === 'countdown' && means) {
    const [row] = await sql<Array<{ payload: Rec }>>`SELECT payload FROM question_payloads WHERE question_id = ${id}`;
    const group = (Array.isArray(row?.payload.answer_groups) ? (row!.payload.answer_groups as Rec[]) : []).filter((g) => (g.display as Rec | undefined)?.en === means);
    return group.length === 1 ? { table: 'question_payloads', key: id, at: `group:${String(group[0]!.id)}`, added: forms } : null;
  }
  if (game === 'last-answer' && means) {
    const [row] = await sql<Array<{ payload: Rec }>>`SELECT payload FROM duel_pool WHERE game = 'ultimo' AND item_id = ${questionId}`;
    const held = (Array.isArray(row?.payload.answers) ? (row!.payload.answers as Rec[]) : []).filter((a) => (a.display as Rec | undefined)?.en === means);
    return held.length === 1 ? { table: 'duel_pool', key: questionId, at: String(held[0]!.id), added: forms } : null;
  }
  if (game === 'shared-player') {
    // Only a footballer the game knows, and only when one man has this name: a namesake must not be taken for him.
    const holders = currentFootballerNames()?.holders(answer) ?? [];
    if (holders.length !== 1) return null;
    if (id === 'room') return { table: 'room_pool', key: at, at: 'shared_player', added: [...holders] };
    const pair = day && (await sharedPlayerDailyContent.get()).get(day[1]!)?.pairs[Number(day[2])];
    return pair ? { table: 'shared_player_days', key: day[1]!, at: pair.id, added: [...holders] } : null;
  }
  return null;
}

async function skyTarget(add: ToAdd): Promise<Change | null> {
  const day = DAY.exec(add.questionId);
  const stored = day && (await skyShotContent.get()).get(day[1]!);
  const prompt = stored?.prompts[Number(day![2])];
  if (!prompt) return null;
  const name = add.forms.length ? add.means ?? add.answer : add.answer;
  const index = stored.matchers[Number(day![2])]!.identify(name);
  // A question with a full list takes no name that is not on it, whatever a verdict says.
  if (index === null && !prompt.open) return null;
  return { table: 'sky_shot_judgements', key: prompt.id, at: day![1]!, added: add.forms.length ? add.forms : [add.answer], as: { name, answerId: index === null ? null : prompt.answers[index]!.id, source: add.source, model: add.model } };
}

/** The caller writes the change in one transaction with his record of it: a game never holds an answer nobody knows of. */
export const answerAdds = {
  /** Which list the answer belongs in. Null: this game has none a program may add to. */
  plan: (add: ToAdd): Promise<Change | null> => (add.game === 'sky-shot' ? skyTarget(add) : target(add)),
  /** Writes it, or takes it out again: the texts that really changed; null when there are none, or the day has begun. */
  async write(tx: Db, change: Change, how: 'add' | 'remove'): Promise<string[] | null> {
    await tx`SET LOCAL lock_timeout = '3s'`;
    return write(tx, change, how);
  },
  /** This server reads the changed days anew. */
  forget: (): void => { skyShotContent.invalidate(); pistasContent.invalidate(); sharedPlayerDailyContent.invalidate(); },
};
