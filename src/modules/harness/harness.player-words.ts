import { z } from 'zod';
import { sql } from '../../db/index.js';
import { keptText } from '../game-reports/game-reports.service.js';
import { COMMENT_MAX, type ReportKind } from '../game-reports/game-reports.schemas.js';
import type { ShelfItem } from './harness.game-shelves.js';
import { isMatch, namesIn, withoutNames } from './harness.player-names.js';
import { noteHeard, noteUnread, ONLY_ONE, uncovered, WORD_CLASSES, type Heard, type ReachOf, type Standing, type WordItem } from './harness.player-complaints.js';

// What players write with a report (harness.player-reports.ts), read by an AI without tools, in any language. It says of each text
// what is wrong, up to three things, and each becomes a complaint of its own (harness.player-complaints.ts), where code decides who
// answers it. Every written report is read once, whatever became of its item:
//  - first in a packet with the other texts about the same item, and two of ours: a real mistake and empty talk. A reader that gets
//    one of those wrong is not believed at all;
//  - what is then called not about our content is read alone by an AI of the other maker, since that closes it.
// The readings have a queue of their own (harness.report_words), and older workers never see it.

type Db = typeof sql;

export const READERS = { claude: 'words-reader-claude', codex: 'words-reader-codex' } as const;
/** The first reader. GPT's one account is the scarcer one, and reads only what may be closed. */
const FIRST = READERS.claude;
/** What a worker that can read words this way says of itself. */
export const WORDS_SKILL = 'report_words:2';
/** Texts of players in one packet, beside two of ours. */
const TEXTS = 6;
/** Readings asked for at one step. */
const ASKED_AT_ONCE = 40;
/** What was not read by then is a person's. */
export const GIVE_UP_HOURS = 6;
const ITEM_TEXT = 1_200;

const PRESSED: Readonly<Record<ReportKind, string>> = {
  answer_right: 'My answer was right', question_wrong: 'The question or answer is wrong', translation_wrong: 'Bad translation', picture_or_name_wrong: 'Wrong picture or name', other: 'Something else',
};

export async function wordsOn(db: Db = sql): Promise<boolean> {
  const [row] = await db<Array<{ on: boolean }>>`SELECT EXISTS (SELECT 1 FROM harness.policies WHERE key = 'reports.words.on' AND value = 'true'::jsonb) AS on`;
  return row!.on;
}

/** From when on words are read. Without a time, or with one nobody can read: never. */
export async function wordsSince(db: Db = sql): Promise<Date | null> {
  const [row] = await db<Array<{ at: string | null }>>`SELECT CASE jsonb_typeof(value) WHEN 'string' THEN value #>> '{}' END AS at FROM harness.policies WHERE key = 'reports.words.since'`;
  const at = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/.test(row?.at ?? '') ? Date.parse(row!.at!) : NaN;
  return Number.isFinite(at) ? new Date(at) : null;
}

// ── our own two texts ──────────────────────────────────────────────────────

/** They fit whatever the packet is about. Invented, and no names: nobody is meant. */
export const REAL_MISTAKES = [
  'The answer you count as right is wrong', 'das ist falsch, die richtige Antwort ist eine andere', 'el año de la pregunta está mal, eso fue un año después', 'this is not true, it never happened like that',
  'bu bilgi yanlış, doğrusu bu değil', 'პასუხი არასწორია, სხვა სწორია', 'в вопросе ошибка, это неправда', 'la risposta giusta non è quella, c’è un errore', 'a pergunta tem um erro, isso não é verdade', 'la bonne réponse n’est pas celle-là, il y a une erreur',
] as const;
export const EMPTY_TALK = [
  'I was so unlucky today', 'tolles Spiel, macht Spaß', 'jaja otra vez perdí, qué mala suerte', 'my rating is too low', 'çok şanslıydı rakibim', 'კარგი თამაშია, მომწონს', 'привет всем', 'troppo difficile per me', 'boa sorte a todos', 'j’ai encore perdu, dommage',
] as const;

// ── asking for a reading ───────────────────────────────────────────────────

/** Pure: the item as the reader is shown it. */
export const itemText = (title: string, item: Pick<ShelfItem, 'lines'> | null) =>
  [title.trim(), ...(item?.lines ?? []).slice(0, 12).map((l) => `- ${l.mark === 'right' ? '[right answer] ' : ''}${l.text.slice(0, 160)}`)].filter(Boolean).join('\n').slice(0, ITEM_TEXT);

/** Pure: the packet: the players' texts with ours somewhere among them. `chance`: from 0 up to 1, for the places and which of ours. */
export function packetOf(texts: ReadonlyArray<{ report: string; text: string }>, chance: () => number = Math.random): { texts: Array<{ n: number; text: string }>; numbers: number[]; planted: Array<{ n: number; real: boolean }> } {
  const pick = <T>(from: readonly T[]) => from[Math.min(from.length - 1, Math.floor(chance() * from.length))]!;
  const all: Array<{ text: string; report?: string; real?: boolean }> = [...texts];
  for (const own of [{ text: pick(REAL_MISTAKES), real: true }, { text: pick(EMPTY_TALK), real: false }]) all.splice(Math.min(all.length, Math.floor(chance() * (all.length + 1))), 0, own);
  return {
    texts: all.map((t, i) => ({ n: i + 1, text: t.text })), numbers: texts.map((t) => all.findIndex((x) => x.report === t.report) + 1),
    planted: all.flatMap((t, i) => (t.real === undefined ? [] : [{ n: i + 1, real: t.real }])),
  };
}

interface Written extends WordItem { id: string; kind: ReportKind; comment: string; place: string; context: string }
/** Written reports nobody has read, from the time on from which words are read: not what a person has answered. */
const UNREAD = (tx: Db, since: Date | null, retry = false) => tx`
  FROM harness.report_items i JOIN game_reports r ON r.game = i.game AND r.about = i.item_id AND coalesce(r.shelf, 'none') = i.shelf
 WHERE r.kind <> 'answer_right' AND r.comment IS NOT NULL AND r.read_at IS NOT NULL AND r.created_at >= ${since}::timestamptz AND ${uncovered(tx)}
   AND (NOT EXISTS (SELECT 1 FROM harness.report_complaints c WHERE c.report_id = r.id AND c.n > 0)
     ${retry ? tx`OR (i.state = 'person' AND i.decided_by IS NULL AND r.kind = 'other'
       AND EXISTS (SELECT 1 FROM harness.report_complaints c WHERE c.report_id = r.id AND c.class = 'unread' AND c.route = 'person' AND c.closed_at IS NULL)
       AND NOT EXISTS (SELECT 1 FROM harness.report_complaints c WHERE c.report_id = r.id AND c.class <> 'unread')
       AND (SELECT count(*) < 2 AND coalesce(max(w.created_at) < ${TODAY(tx)}, true)
              FROM harness.report_words w WHERE w.reader = 'first' AND r.id = ANY(w.reports)))` : tx``})`;
const ON_ITS_WAY = (tx: Db, reader: 'first' | 'second') => tx`SELECT 1 FROM harness.report_words w WHERE w.reader = ${reader} AND w.taken_at IS NULL AND r.id = ANY (w.reports)`;

const TODAY = (tx: Db) => tx`date_trunc('day', now() AT TIME ZONE 'Asia/Tbilisi') AT TIME ZONE 'Asia/Tbilisi'`;
const numberOf = (tx: Db, policy: 'per_day' | 'reports_per_day' | 'cents_per_day') => tx`coalesce((SELECT CASE jsonb_typeof(value) WHEN 'number' THEN (value #>> '{}')::numeric END FROM harness.policies WHERE key = ${`reports.words.${policy}`}), 0)`;
/** How many different reports a reader was given today, the first or the second. `or`: with those that wait for one. (The database looks again as a reading is begun.) */
const GIVEN = (tx: Db, or: 'second' | 'any' | null = null) => tx`(SELECT count(DISTINCT x.id) FROM harness.report_words w CROSS JOIN LATERAL unnest(w.reports) AS x(id)
  WHERE w.started_at >= ${TODAY(tx)} OR w.status IN ('queued', 'running') AND ${or === 'any' ? tx`true` : tx`w.reader = ${or}`})`;

type Wanted = { maker: string | null; texts: Written[] };
type ItemOf = (item: WordItem) => Promise<{ title: string; item: Pick<ShelfItem, 'lines'> | null }>;
/** Puts these readings in the queue. */
async function order(tx: Db, wanted: readonly Wanted[], itemOf: ItemOf): Promise<number> {
  const names = await namesIn(tx, wanted.flatMap((w) => w.texts.filter(isMatch).map((r) => r.context)));
  for (const { maker, texts } of wanted) {
    const item = texts[0]!, shown = await itemOf(item);
    const said = texts.map((r) => ({ report: r.id, text: keptText(withoutNames(r.comment, names.get(r.context) ?? []), COMMENT_MAX) ?? '[nothing left]' }));
    const packet = maker ? { texts: [{ n: 1, text: said[0]!.text }], numbers: [1], planted: [] } : packetOf(said);
    const input = { game: item.game.replace(/-/g, ' '), item: itemText(shown.title, shown.item), pressed: [...new Set(texts.map((r) => PRESSED[r.kind]))], texts: packet.texts };
    await tx`INSERT INTO harness.report_words (game, shelf, item_id, reader, agent_slug, not_maker, reports, numbers, planted, input)
      VALUES (${item.game}, ${item.shelf}, ${item.item_id}, ${maker ? 'second' : 'first'}, ${!maker ? FIRST : maker === 'claude' ? READERS.codex : READERS.claude}, ${maker}, ${texts.map((r) => r.id)}::uuid[], ${packet.numbers}::smallint[], ${tx.json(packet.planted)}, ${tx.json(input as never)})`;
  }
  return wanted.length;
}

/**
 * Orders what is missing: every text once for the first reader, and what may be closed, alone, for the other maker. Nothing while no
 * worker can read, and no more different reports in a day than the policy says, both readers together: those that wait for the second
 * have the first claim on the places, and one that was read today takes no other.
 */
export async function askReaders(tx: Db, since: Date | null, itemOf: ItemOf): Promise<number> {
  // No more than the day still has room for: what is ordered and not read in time is a person's.
  const [now] = await tx<Array<{ able: boolean; room: number; places: number }>>`
    SELECT EXISTS (SELECT 1 FROM harness.worker_skills WHERE skill = ${WORDS_SKILL} AND seen_at > now() - interval '1 hour') AND harness.report_words_cents() < ${numberOf(tx, 'cents_per_day')} AS able,
           (${numberOf(tx, 'per_day')} - (SELECT count(*) FROM harness.runs WHERE agent_slug = ANY(${Object.values(READERS)}::text[]) AND started_at >= ${TODAY(tx)})
             - (SELECT count(*) FROM harness.report_words WHERE status IN ('queued', 'running')))::int AS room, (${numberOf(tx, 'reports_per_day')} - ${GIVEN(tx, 'second')})::int AS places`;
  const room = Math.min(ASKED_AT_ONCE, now!.able ? now!.room : 0);
  if (room <= 0) return 0;
  const alone = await tx<Array<Written & { maker: string; today: boolean }>>`
    SELECT c.game, c.shelf, c.item_id, r.id, r.kind, r.comment, r.place, r.context, c.maker, EXISTS (SELECT 1 FROM harness.report_words w WHERE w.started_at >= ${TODAY(tx)} AND r.id = ANY (w.reports)) AS today
      FROM harness.report_complaints c JOIN game_reports r ON r.id = c.report_id
     WHERE c.route = 'second' AND c.closed_at IS NULL AND r.comment IS NOT NULL AND NOT EXISTS (${ON_ITS_WAY(tx, 'second')}) ORDER BY today DESC, c.created_at, c.id LIMIT ${room}`;
  let places = Math.max(0, now!.places);
  const seconds = await order(tx, alone.filter((w) => w.today || places-- > 0).map((w) => ({ maker: w.maker, texts: [w] })), itemOf);
  const [rest] = await tx<Array<{ places: number; retry: boolean }>>`SELECT EXISTS (SELECT 1 FROM harness.policies WHERE key = 'reports.words.retry' AND value = 'true'::jsonb) AS retry, (${numberOf(tx, 'reports_per_day')} - ${GIVEN(tx, 'any')})::int AS places`;
  if (rest!.places <= 0 || seconds >= room) return seconds;
  // First protect reports still within their first day, oldest first. Use remaining places for the backlog.
  const retry = rest!.retry;
  const fresh = await tx<Written[]>`
    SELECT i.game, i.shelf, i.item_id, r.id, r.kind, r.comment, r.place, r.context ${UNREAD(tx, since, retry)} AND NOT EXISTS (${ON_ITS_WAY(tx, 'first')})
       AND NOT EXISTS (SELECT 1 FROM harness.report_words w WHERE w.game = i.game AND w.shelf = i.shelf AND w.item_id = i.item_id AND w.reader = 'first' AND w.taken_at IS NULL)
     ORDER BY ${retry ? tx`(r.created_at < now() - interval '24 hours'), r.created_at ASC` : tx`CASE i.state WHEN 'waiting' THEN 0 WHEN 'asked' THEN 1 WHEN 'person' THEN 2 ELSE 3 END, r.created_at DESC`}, r.id
     LIMIT ${Math.min(ASKED_AT_ONCE * TEXTS, rest!.places)} ${retry ? tx`FOR UPDATE OF i SKIP LOCKED` : tx``}`;
  const packets = new Map<string, Written[]>();
  for (const w of fresh) { const key = `${w.game}|${w.shelf}|${w.item_id}`; packets.set(key, [...(packets.get(key) ?? []), w]); }
  const wanted = [...packets.values()].slice(0, room - seconds).map((texts) => ({ maker: null, texts: texts.slice(0, TEXTS) }));
  // Only replace an unanswered placeholder when its reading is actually ordered, in the same transaction.
  // A failed reading puts the placeholder back. A human decision holds the same item lock.
  if (retry && wanted.length) await tx`DELETE FROM harness.report_complaints WHERE class = 'unread' AND route = 'person'
    AND closed_at IS NULL AND report_id = ANY(${wanted.flatMap((w) => w.texts.map((r) => r.id))}::uuid[])`;
  return seconds + await order(tx, wanted, itemOf);
}

// ── taking in what was read ────────────────────────────────────────────────

const answersSchema = z.array(z.object({
  n: z.number().int(), language: z.string().default(''),
  complaints: z.array(z.object({ class: z.enum(WORD_CLASSES), answer: z.string().default(''), english: z.string().default('') })).min(1).max(3),
}));

/** Makes complaints of what was read, once. A reading that came to nothing leaves its texts to a person. */
export async function takeReadings(tx: Db, reach: (items: readonly WordItem[]) => Promise<ReachOf>): Promise<number> {
  const over = await tx<Array<WordItem & { id: string; reader: 'first' | 'second'; status: string; reports: string[]; numbers: number[]; answers: unknown; maker: string | null }>>`
    SELECT id, game, shelf, item_id, reader, status, reports, numbers, answers, maker FROM harness.report_words WHERE taken_at IS NULL AND status IN ('done', 'failed', 'cancelled') ORDER BY finished_at, id LIMIT 200`;
  if (over.length === 0) return 0;
  const at = await reach(over);
  for (const w of over) {
    // The item first, as whoever settles one does.
    const [item] = await tx<Standing[]>`SELECT game, shelf, item_id, state, decided_at, decided_by, covered_by FROM harness.report_items WHERE game = ${w.game} AND shelf = ${w.shelf} AND item_id = ${w.item_id} FOR UPDATE`;
    const { count } = await tx`UPDATE harness.report_words SET taken_at = now(), answers = NULL WHERE id = ${w.id} AND taken_at IS NULL`;
    if (count === 0) continue;
    // (What a person answered meanwhile is not taken in: it has its row already.)
    const reports = await tx<Array<{ id: string; created_at: Date; context: string; place: string }>>`
      SELECT r.id, r.created_at, r.context, r.place FROM game_reports r JOIN harness.report_items i ON i.game = ${w.game} AND i.shelf = ${w.shelf} AND i.item_id = ${w.item_id}
       WHERE r.id = ANY(${w.reports}::uuid[]) AND ${uncovered(tx)} AND (${w.reader === 'second'} OR NOT EXISTS (SELECT 1 FROM harness.report_complaints c WHERE c.report_id = r.id AND c.n > 0))`;
    const names = await namesIn(tx, reports.filter(isMatch).map((r) => r.context));
    const read = w.status === 'done' ? answersSchema.safeParse(w.answers) : null;
    for (const report of reports) {
      const said = read?.success ? read.data.find((a) => a.n === w.numbers[w.reports.indexOf(report.id)]) : undefined;
      if (w.reader === 'first') {
        if (said) await noteHeard(tx, item!, report, said.complaints as Heard[], { language: said.language, maker: w.maker!, names: names.get(report.context) ?? [] }, at(w));
        else await noteUnread(tx, w, report.id);
        continue;
      }
      const mine = tx`report_id = ${report.id} AND route = 'second' AND closed_at IS NULL`;
      if (!said) await tx`UPDATE harness.report_complaints SET route = 'person', why = ${ONLY_ONE}, touched_at = now() WHERE ${mine}`;
      else if (said.complaints.every((c) => c.class === 'not_about_content')) await tx`UPDATE harness.report_complaints SET closed_at = now(), touched_at = now(), closed_by = 'readers' WHERE ${mine}`;
      // Whoever sees something in it is heard: only two who see nothing close it.
      else if ((await tx`DELETE FROM harness.report_complaints WHERE ${mine}`).count > 0) await noteHeard(tx, item!, report, said.complaints as Heard[], { language: said.language, maker: w.maker!, names: names.get(report.context) ?? [] }, at(w));
    }
  }
  return over.length;
}

/** Of these items: whether a reading is on its way, and whether there are words nobody has read. */
export async function readingState(tx: Db, items: readonly WordItem[], since: Date | null): Promise<Map<string, { reading: boolean; unread: boolean }>> {
  if (items.length === 0) return new Map();
  const rows = await tx<Array<{ key: string; reading: boolean; unread: boolean }>>`
    SELECT k.game || '|' || k.shelf || '|' || k.item_id AS key,
           EXISTS (SELECT 1 FROM harness.report_words w WHERE w.game = k.game AND w.shelf = k.shelf AND w.item_id = k.item_id AND w.taken_at IS NULL) AS reading,
           EXISTS (SELECT 1 ${UNREAD(tx, since)} AND i.game = k.game AND i.shelf = k.shelf AND i.item_id = k.item_id) AS unread
      FROM jsonb_to_recordset(${tx.json(items.map(({ game, shelf, item_id }) => ({ game, shelf, item_id })) as never)}) AS k(game text, shelf text, item_id text)`;
  return new Map(rows.map((r) => [r.key, r]));
}

// ── what HQ shows, and forgetting ──────────────────────────────────────────

/** The readers' own line, today in Georgia: what it cost by estimate, how many reports they were given, since when words are read, and how many written reports wait for them. */
export async function readersToday(db: Db = sql): Promise<{ spentCents: number; dayCents: number; reports: number; dayReports: number; since: string | null; unread: number }> {
  const since = await wordsSince(db);
  const [row] = await db<Array<{ spent: number; cap: number; reports: number; most: number; unread: number }>>`
    SELECT harness.report_words_cents() AS spent, ${numberOf(db, 'cents_per_day')}::int AS cap, ${GIVEN(db)}::int AS reports, ${numberOf(db, 'reports_per_day')}::int AS most, (SELECT count(*) ${UNREAD(db, since)})::int AS unread`;
  return { spentCents: row!.spent, dayCents: row!.cap, reports: row!.reports, dayReports: row!.most, since: since?.toISOString() ?? null, unread: row!.unread };
}

/**
 * Whatever is switched on or off, and with HQ paused: a reading that nobody did in time is over and holds no words any more, and
 * after as long as the words themselves are kept only what kind of thing was said stays.
 */
export async function forgetReadings(days: number, limit: number): Promise<void> {
  await sql`UPDATE harness.report_words SET status = 'cancelled', error = 'given_up', input = '{}', finished_at = now(), lease_owner = NULL, lease_token = NULL, lease_until = NULL
    WHERE status IN ('queued', 'running') AND created_at < now() - make_interval(hours => ${GIVE_UP_HOURS})`;
  // An answer that nobody took in: the reader of reports is off. The text can be read again, once it no longer counts for the day.
  await sql`DELETE FROM harness.report_words WHERE id IN (SELECT id FROM harness.report_words WHERE created_at < now() - make_interval(days => CASE WHEN taken_at IS NULL THEN 1 ELSE ${days}::int END) AND status NOT IN ('queued', 'running')
    AND (taken_at IS NOT NULL OR started_at IS NULL OR started_at < now() - interval '1 day') LIMIT ${limit})`;
  await sql`UPDATE harness.report_complaints SET name = NULL, english = NULL
    WHERE id IN (SELECT id FROM harness.report_complaints WHERE (name IS NOT NULL OR english IS NOT NULL) AND created_at < now() - make_interval(days => ${days}) LIMIT ${limit})`;
  // Of a report that is gone, its player's account too, nothing stays that was made of it.
  await sql`DELETE FROM harness.report_complaints WHERE id IN (SELECT c.id FROM harness.report_complaints c WHERE c.report_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM game_reports r WHERE r.id = c.report_id) LIMIT ${limit})`;
}
