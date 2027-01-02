import { ConflictError, NotFoundError, ValidationError } from '../../core/errors.js';
import { noteWeak } from './harness.days.weak.js';
import { BROKEN_NOTE } from '../questions/broken-words.js';
import { logger } from '../../core/logger.js';
import { sql } from '../../db/index.js';
import { addDays, dayNumber } from '../pistas/pistas.days.js';
import { normalizeAnswer, playersKnown } from '../pistas/pistas.normalize.js';
import { parseDayFile, seedDaysWithin, toDayRow } from '../pistas/pistas.seed.js';
import type { Clue, LocalizedText, PistasDifficulty } from '../pistas/pistas.types.js';
import { brokenNote, brokenTexts } from '../questions/broken-words.js';
import { ultimoCategory, ultimoDay, ultimoTaken, ULTIMO_PER_DAY, type ListRow } from './harness.days.ultimo.js';
import {
  capToRoom, daysNeed, goalLine, minutoBlock, minutoBlockState, minutoDay, planMinutoDay, minutoInventory, minuteText, MINUTO_PER_DAY, planCandidates, possibleDays, RELEASED, usableGoals, type Difficulty, type GoalRow,
  heldForWord,
  withoutHeld,
} from './harness.days.minuto.js';
import { allText, chipKey, chipTexts, sendBack, type ChipTexts, type DayLocale } from './harness.days.languages.js';
import { forPlayersIn } from './harness.wishes.days.js';
import { dailyRunway } from './harness.runway.js';
import { MINUTO_CONTENT_LOCK } from '../minuto/minuto.seed.js';

// The Day Builder (table harness.day_rounds): agents write the next days of a
// daily game before its calendar runs out. First game: Who Am I?, where a
// day is ten rounds and a round is one footballer told in ten clues.
//
// Agents name footballers, write the clues, check every clue against the web,
// translate them and check the translations (the harness worker). This file is the part that is code:
// it orders rounds when a game is running short, and puts finished rounds
// together into the next day, stored through the game's own seed checks. A
// day those checks refuse is never stored.

type Db = typeof sql;

export type DayGame = 'pistas' | 'ultimo' | 'minuto';
type RoundStatus = 'planned' | 'written' | 'checked' | 'localized' | 'ready' | 'used' | 'dropped';

type AllText = Record<DayLocale, string>;

/** The difficulty of each of a day's ten rounds, in order: every stored day follows it. */
export const PISTAS_PATTERN: readonly PistasDifficulty[] = ['easy', 'medium', 'hard', 'medium', 'easy', 'medium', 'hard', 'medium', 'easy', 'hard'];
const PER_DAY: Record<PistasDifficulty, number> = { easy: 3, medium: 4, hard: 3 };
const DIFFICULTIES: readonly PistasDifficulty[] = ['easy', 'medium', 'hard'];
const FACTS_PER_ROUND = 7;
/** Rounds ordered beyond what the missing days need: some are dropped by the checker. */
const SPARE = 1.3;
/** One planning job names at most this many footballers. */
const PLAN_AT_ONCE = 30;
export const WRITER = 'day-builder';

/** The games the builder builds. `unit`: what one round of the game is about, as it is named to people. */
export const DAY_GAMES: Record<DayGame, { label: string; runwayKey: string; unit: string; perDay: Record<PistasDifficulty, number>; maxOpen: number }> = {
  pistas: { label: 'Who Am I?', runwayKey: 'pistas', unit: 'footballer', perDay: PER_DAY, maxOpen: 60 },
  // A day is five lists (two easy, two medium, one hard); a round is one list.
  ultimo: { label: 'Último', runwayKey: 'ultimo', unit: 'list', perDay: ULTIMO_PER_DAY, maxOpen: 30 },
  // A day is ten goals (four easy, four medium, two hard); a round is one goal, picked from the candidate table.
  minuto: { label: 'Minuto', runwayKey: 'minuto', unit: 'goal', perDay: MINUTO_PER_DAY, maxOpen: 40 },
};

/** What stands of a round after the fact check (English). */
export interface CheckedRound {
  name: string;
  accepted: string[];
  confed: string;
  position: string;
  foot: string | null;
  born: number;
  /** Hardest first, easiest last. */
  facts: string[];
}

/** The same round in every language. */
export interface LocalizedRound {
  display: Partial<AllText>;
  accepted?: string[];
  facts: Array<Partial<AllText>>;
}

/**
 * Pure: how many rounds of each difficulty to order, given the days missing and what is already on its way.
 * `maxOpen` is the most rounds that may be on their way at once; each difficulty has its own share of it, by the
 * mix of a day. A day needs every difficulty, so no difficulty may fill the room another one needs: if the hard
 * rounds keep being dropped, there is always room to order hard ones again, however many easy ones are waiting.
 */
export function roundsToOrder(daysMissing: number, open: Record<PistasDifficulty, number>, maxOpen: number, perDay: Record<PistasDifficulty, number> = PER_DAY): Record<PistasDifficulty, number> {
  const want = { easy: 0, medium: 0, hard: 0 };
  const perDayTotal = perDay.easy + perDay.medium + perDay.hard;
  if (maxOpen <= 0 || perDayTotal <= 0) return want;
  for (const d of DIFFICULTIES) {
    const share = Math.ceil((maxOpen * perDay[d]) / perDayTotal);
    const need = Math.max(0, Math.ceil(daysMissing * perDay[d] * SPARE) - open[d]);
    want[d] = Math.max(0, Math.min(need, share - open[d]));
  }
  // One order names a limited number: cut to it in the same proportions.
  let left = PLAN_AT_ONCE;
  const total = want.easy + want.medium + want.hard;
  if (total <= left) return want;
  const need = { ...want };
  const scale = left / total;
  for (const d of DIFFICULTIES) {
    want[d] = Math.floor(need[d] * scale);
    left -= want[d];
  }
  // Rounding down can leave places unused: hand them out one by one to whoever is furthest short.
  while (left > 0) {
    const d = [...DIFFICULTIES].sort((a, b) => (need[b] - want[b]) - (need[a] - want[a]))[0]!;
    if (need[d] - want[d] <= 0) break;
    want[d]++;
    left--;
  }
  return want;
}

/**
 * Pure: a finished round as the game stores it (without its id), or the reason it cannot be one. The three profile
 * chips come first and the facts after them, hardest to easiest: the game itself puts them in serving order.
 */
export function storedRound(checked: CheckedRound, localized: LocalizedRound, chips: ChipTexts, difficulty: PistasDifficulty) {
  const fail = (why: string) => ({ ok: false as const, why });
  // What the agents saved is only known to be JSON: every part is looked at before it is read.
  if (!checked || typeof checked !== 'object' || !Array.isArray(checked.facts) || !Array.isArray(checked.accepted)) return fail('its checked clues are not in the shape expected');
  if (!localized || typeof localized !== 'object') return fail('its translations are not in the shape expected');
  const display = allText(localized.display);
  if (!display) return fail('the name is missing in a language');
  if (!Array.isArray(localized.facts) || localized.facts.length !== FACTS_PER_ROUND || checked.facts.length !== FACTS_PER_ROUND) return fail(`a round needs ${FACTS_PER_ROUND} facts`);
  const facts: AllText[] = [];
  for (const [i, f] of localized.facts.entries()) {
    const text = allText(f);
    if (!text) return fail(`fact ${i + 1} is missing in a language`);
    facts.push(text);
  }
  const chip = (kind: Clue['kind'], icon: string): Clue | null => {
    const text = chips.get(chipKey(kind, icon));
    return text ? { kind, icon, text: { ...text } } : null;
  };
  const confed = chip('confed', checked.confed);
  const position = chip('position', checked.position);
  if (!confed) return fail('no wording for that confederation');
  if (!position) return fail('no wording for that position');
  const decade = Number.isInteger(checked.born) ? chip('decade', String(Math.floor(checked.born / 10) * 10)) : null;
  // The stored days tell a recent player by their foot and an older one by the decade they were born in.
  const foot = (checked.foot === 'left' || checked.foot === 'right') && checked.born >= 1990 ? chip('foot', checked.foot) : null;
  const third = foot ?? decade ?? ((checked.foot === 'left' || checked.foot === 'right') ? chip('foot', checked.foot) : null);
  if (!third) return fail('no wording for the foot or the decade');
  const profile = third.kind === 'foot' ? [third, confed, position] : [confed, position, third];
  // The chips come from older days: they are read with the rest.
  const broken = brokenTexts({ display, facts, profile })[0];
  if (broken) return fail(`${broken.path} is ${brokenNote(broken.words)}`);
  const accepted = [...new Set([...checked.accepted, ...(Array.isArray(localized.accepted) ? localized.accepted : []), ...Object.values(display)].map((a) => (typeof a === 'string' ? a.trim() : '')).filter((a) => normalizeAnswer(a).length > 0))];
  return {
    ok: true as const,
    round: {
      difficulty,
      clues: [...profile, ...facts.map((text): Clue => ({ kind: 'fact', icon: null, text }))],
      answer: { display: display as LocalizedText, accepted },
    },
  };
}

interface RoundRow {
  id: string;
  number: number;
  game: DayGame;
  status: RoundStatus;
  difficulty: PistasDifficulty;
  subject: string;
  checked: CheckedRound | null;
  localized: LocalizedRound | null;
  note: string | null;
  used_on: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

/** `db`: the caller's transaction (never a second connection while one is held); `held`: share-locked to its end. */
async function policyNumber(key: string, fallback: number, db: Db = sql, held = false): Promise<number> {
  const [row] = held
    ? await db<Array<{ value: unknown }>>`SELECT value FROM harness.policies WHERE key = ${key} FOR SHARE`
    : await db<Array<{ value: unknown }>>`SELECT value FROM harness.policies WHERE key = ${key}`;
  const n = Number(row?.value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/**
 * Whether the game's days are stored. `held`: read under a share lock on the switch's row, kept to the end of the
 * caller's transaction: an owner who turns storing off waits for at most the day being stored, and once the switch
 * reads "off" to them, nothing is stored after it.
 */
async function storing(game: DayGame, db: Db = sql, held = false): Promise<boolean> {
  const key = `days.${game}.store`;
  const [row] = held
    ? await db<Array<{ value: unknown }>>`SELECT value FROM harness.policies WHERE key = ${key} FOR SHARE`
    : await db<Array<{ value: unknown }>>`SELECT value FROM harness.policies WHERE key = ${key}`;
  return row?.value === true;
}

type Answer = { display: string[]; accepted: string[] };

/** Every footballer a daily answer may not be: the ones in stored days, and the ones in the duel pool. */
export async function takenPlayers(db: Db): Promise<Answer[]> {
  const stored = await db<Array<{ answer: { display?: Record<string, string>; accepted?: string[] } }>>`
    SELECT r->'answer' AS answer FROM public.pistas_days d, jsonb_array_elements(d.rounds) AS r`;
  const [pool] = await db<Array<{ present: boolean }>>`SELECT to_regclass('public.duel_pool') IS NOT NULL AS present`;
  const duel = pool?.present
    ? await db<Array<{ answer: { display?: Record<string, string>; accepted?: string[] } }>>`SELECT payload->'answer' AS answer FROM public.duel_pool WHERE game = 'pistas' AND enabled AND day_part IS NULL`
    : [];
  return [...stored, ...duel].map((r) => ({ display: Object.values(r.answer?.display ?? {}), accepted: r.answer?.accepted ?? [] }));
}

const lastStoredDay = async (db: Db) => (await db<Array<{ day: string | null }>>`SELECT max(day)::text AS day FROM public.pistas_days`)[0]?.day ?? null;

async function daysLeft(game: DayGame, db: Db = sql): Promise<number> {
  const row = (await dailyRunway(new Date(), db, { library: false })).find((r) => r.key === DAY_GAMES[game].runwayKey);
  return row?.daysLeft ?? 0;
}

async function event(db: Db, level: 'info' | 'warn', message: string): Promise<void> {
  await db`INSERT INTO harness.events (type, level, message) VALUES ('day_build', ${level}, ${message.slice(0, 1000)})`;
}

/** The same message is said once a day, however often it is true. */
async function onceADay(db: Db, level: 'info' | 'warn', message: string): Promise<void> {
  const [seen] = await db`SELECT 1 FROM harness.events WHERE type = 'day_build' AND message = ${message.slice(0, 1000)} AND created_at > now() - interval '1 day' LIMIT 1`;
  if (!seen) await event(db, level, message);
}

/**
 * Puts ready rounds together into the next day and stores it, as long as days are missing and there are rounds
 * for one. Returns the days stored. One instance at a time, across every server.
 */
async function assemble(game: DayGame): Promise<string[]> {
  await sql.begin(async (t) => {
    const tx = t as unknown as Db;
    await tx`SELECT pg_advisory_xact_lock(hashtext('harness_day_build'), hashtext(${game}))`;
    await sendBack(tx, game, (level, message) => onceADay(tx, level, message));
  });
  // The switch: while it is off, rounds are made and wait; nothing is stored for players.
  if (!(await storing(game))) return [];
  const ahead = await policyNumber(`days.${game}.ahead`, DAYS_AHEAD);
  const built: string[] = [];
  // At most a few days per call: each one is a locked write on the game's days table.
  for (let i = 0; i < 5; i++) {
    if ((await daysLeft(game)) >= ahead) break;
    // Minuto: the day is worked out first, outside the write's transaction (the search is the slow part); under the
    // lock the build stores it only if nothing it was worked out from has changed.
    const plan = game === 'minuto' ? await planMinutoDay(sql, await easyRanOut(sql)) : null;
    const day: string | null | 'replan' = await sql.begin(async (t) => {
      const tx = t as unknown as Db;
      await tx`SELECT pg_advisory_xact_lock(hashtext('harness_day_build'), hashtext(${game}))`;
      // Read again under the lock, for each day: the switch (held until this day commits) and the days still missing
      // (another builder may have stored one while this one waited for the lock).
      if (!(await storing(game, tx, true))) return null;
      // Minuto: the seed's content lock first, so a seed run cannot fill the runway between this check and the store.
      if (game === 'minuto') await tx`SELECT pg_advisory_xact_lock(hashtext(${MINUTO_CONTENT_LOCK}))`;
      if ((await daysLeft(game, tx)) >= (await policyNumber(`days.${game}.ahead`, 21, tx))) return null;
      // Minuto: whether easy has run out, read before the ready rounds (a round that becomes ready in between still
      // counts as on its way, so easy is never taken for run out while an easy goal is about to be ready).
      const inv = game === 'minuto' ? await minutoInventory(tx) : null;
      const substitute = inv ? await easyRanOut(tx, inv) : false;
      const ready = await tx<RoundRow[]>`
        SELECT id, number, game, status, difficulty, subject, checked, localized, note, used_on, created_at, updated_at
          FROM harness.day_rounds WHERE game = ${game} AND status = 'ready' ORDER BY updated_at, number FOR UPDATE`;
      const drop = async (row: { id: string }, why: string) => {
        // A word that looks broken can be a false stop: the round stays, with the reason, until the word is allowed (words.allowed) or corrected.
        if (why.includes(BROKEN_NOTE)) await tx`UPDATE harness.day_rounds SET note = ${why.slice(0, 1000)} WHERE id = ${row.id} AND note IS DISTINCT FROM ${why.slice(0, 1000)}`;
        else await tx`UPDATE harness.day_rounds SET status = 'dropped', note = ${why.slice(0, 1000)}, updated_at = now() WHERE id = ${row.id}`;
      };
      // Minuto: a round is one goal, stored through Minuto's own seed.
      if (game === 'minuto') {
        const goals = await tx<Array<GoalRow & { version: string }>>`
          SELECT id, number, difficulty, subject_key, checked, localized,
                 md5(id::text || '|' || coalesce(plan_job_id::text, '') || '|' || updated_at::text) AS version
            FROM harness.day_rounds WHERE game = 'minuto' AND status = 'ready' ORDER BY updated_at, number FOR UPDATE`;
        return minutoDay(tx, goals, drop, async (built, number, rows, substituted) => {
          await tx`UPDATE harness.day_rounds SET status = 'used', used_on = ${built}, updated_at = now() WHERE id = ANY(${rows.map((r) => r.id)}::uuid[])`;
          const note = substituted ? `; easy ran out, so ${substituted} easy place${substituted === 1 ? '' : 's'} took a medium goal` : '';
          await event(tx, 'info', `${DAY_GAMES[game].label}: day ${number} (${built}) built from rounds ${rows.map((r) => r.number).join(', ')}${note}`);
          if (substituted) {
            const [day] = await tx<Array<{ version: string }>>`SELECT content_version::text AS version FROM public.minuto_days WHERE day = ${built}::date`;
            if (day) await noteWeak(tx, game, built, day.version, `easy goals ran out, ${substituted} medium stand in easy places`);
          }
        }, {
          substitute,
          plan: plan!,
          // Blocked by clashes: said once a day in the events (the CMS shows it live, with the goals to choose from).
          // Undecided (the search's deadline passed): the build waits, and says so once a day.
          onUndecided: async () => {
            const message = 'Minuto: whether the ready goals can make a day could not be decided in time; waiting for the queue to change';
            const [seen] = await tx<Array<{ n: number }>>`
              SELECT count(*)::int AS n FROM harness.events WHERE type = 'day_build' AND message = ${message} AND created_at > now() - interval '1 day'`;
            if (!seen?.n) await event(tx, 'warn', message);
          },
          onBlocked: async (goals) => {
            const message = `Minuto: no day can be built from the ready goals, they clash (rounds ${goals.map((g) => g.row.number).join(', ')}); release one in the Day Builder`;
            const [seen] = await tx<Array<{ n: number }>>`
              SELECT count(*)::int AS n FROM harness.events WHERE type = 'day_build' AND message = ${message.slice(0, 1000)} AND created_at > now() - interval '1 day'`;
            if (!seen?.n) await event(tx, 'warn', message);
          },
        });
      }
      // Último has its own shape of round (a whole list) and its own seed.
      if (game === 'ultimo') {
        return ultimoDay(tx, ready as unknown as ListRow[], drop, async (built, number, rows) => {
          await tx`UPDATE harness.day_rounds SET status = 'used', used_on = ${built}, updated_at = now() WHERE id = ANY(${rows.map((r) => r.id)}::uuid[])`;
          await event(tx, 'info', `${DAY_GAMES[game].label}: day ${number} (${built}) built from rounds ${rows.map((r) => r.number).join(', ')}`);
        });
      }
      const last = await lastStoredDay(tx);
      if (!last) return null;
      const next = addDays(last, 1);
      const chips = await chipTexts(tx);
      const taken = playersKnown(await takenPlayers(tx));
      // Each ready round as the game would store it; one that cannot be stored is dropped here, with the reason.
      const usable = new Map<PistasDifficulty, Array<{ row: RoundRow; round: Extract<ReturnType<typeof storedRound>, { ok: true }> }>>(DIFFICULTIES.map((d) => [d, []]));
      for (const row of ready) {
        if (!row.checked || !row.localized) {
          await drop(row, 'ready without its clues');
          continue;
        }
        // Anything unexpected in a round ends that round, not the whole build (which would then meet it again every time).
        let made: ReturnType<typeof storedRound>;
        try {
          made = storedRound(row.checked, row.localized, chips, row.difficulty);
        } catch (err) {
          logger.warn({ err, round: row.number }, 'Day round could not be read');
          made = { ok: false, why: 'it could not be read' };
        }
        if (!made.ok) {
          await drop(row, `could not be stored: ${made.why}`);
          continue;
        }
        const answer = { display: Object.values(made.round.answer.display) as string[], accepted: made.round.answer.accepted };
        if (taken.has(answer)) {
          await drop(row, 'this footballer already has a round');
          continue;
        }
        taken.add(answer);
        usable.get(row.difficulty)!.push({ row, round: made });
      }
      // The game's own checks decide. A round they refuse is dropped and the next one of its difficulty takes its place.
      for (let attempt = 0; attempt < 12; attempt++) {
        if (DIFFICULTIES.some((d) => usable.get(d)!.length < PER_DAY[d])) return null;
        const taking = { easy: 0, medium: 0, hard: 0 };
        const picks = PISTAS_PATTERN.map((d) => usable.get(d)![taking[d]++]!);
        const file = { day: next, number: dayNumber(next), rounds: picks.map((p, i) => ({ id: `${next}-r${i + 1}`, ...p.round.round })) };
        let parsed;
        try {
          parsed = parseDayFile(next, file);
        } catch (err) {
          // The seed's messages name positions and languages only, never an answer or a clue.
          const message = err instanceof Error ? err.message : 'refused';
          const at = /round (\d+)/.exec(message);
          if (!at) throw err;
          const bad = picks[Number(at[1]) - 1]!;
          await drop(bad.row, `the game's checks refused it: ${message.replace(/^[^:]*: /, '').replace(/^round \d+:? ?/, '')}`);
          const list = usable.get(bad.row.difficulty)!;
          list.splice(list.indexOf(bad), 1);
          continue;
        }
        // Stored inside this transaction, on this connection: the day and the rounds it was built from are saved
        // together or not at all, and no second connection is needed while this one is held.
        try {
          await seedDaysWithin(tx as never, [toDayRow(parsed)], { dryRun: false, allowCorrection: false, append: true });
        } catch (err) {
          // The seed compares names more strictly than the check above ("N'Golo" is "Ngolo"): it names the rounds
          // that repeat a footballer, as "<day> r<n>". Those are dropped and the day is tried again without them.
          const message = err instanceof Error ? err.message : '';
          const repeats = [...message.matchAll(/ r(\d+)/g)].map((m) => picks[Number(m[1]) - 1]).filter((p): p is (typeof picks)[number] => Boolean(p));
          if (!message.includes('repeat a player already used') || repeats.length === 0) throw err;
          for (const bad of repeats) {
            await drop(bad.row, 'this footballer already has a round');
            const list = usable.get(bad.row.difficulty)!;
            list.splice(list.indexOf(bad), 1);
          }
          continue;
        }
        await tx`UPDATE harness.day_rounds SET status = 'used', used_on = ${next}, updated_at = now() WHERE id = ANY(${picks.map((p) => p.row.id)}::uuid[])`;
        await event(tx, 'info', `${DAY_GAMES[game].label}: day ${file.number} (${next}) built from rounds ${picks.map((p) => p.row.number).join(', ')}`);
        return next;
      }
      return null;
    });
    // A round was dropped under the lock: committed; the next pass plans again (still at most five passes a call).
    if (day === 'replan') continue;
    if (!day) break;
    built.push(day);
  }
  return built;
}

/**
 * Minuto: whether easy goals have run out: no easy candidate is left to plan and none is on its way before "ready".
 * Then medium goals may take easy places in a day (owner, 2026-11-30), and each such day says so in its event.
 */
export async function easyRanOut(db: Db, inventory?: Awaited<ReturnType<typeof minutoInventory>>): Promise<boolean> {
  const inv = inventory ?? (await minutoInventory(db));
  return inv.left.easy === 0 && inv.easyInProgress === 0;
}



/**
 * Pure: how many Minuto goals of each difficulty to order. `missing`: the days to order for (only the ones the goals can
 * still make); `open`: goals on their way (planned to ready); `left`: candidates still to choose from; `beingMade`: the
 * goals not ready yet, which the open-round limit counts.
 *
 * The next day comes first: what it needs beyond the goals on their way is ordered before the room is shared out over
 * the rest of the runway. Otherwise the room could fill with goals that never make a day (medium and hard waiting on
 * easy goals that are never ordered while easy candidates remain), and every later order would be empty.
 */
export function minutoOrder(
  missing: number, open: Record<Difficulty, number>, left: Record<Difficulty, number>, maxOpen: number, beingMade?: number,
): Record<Difficulty, number> {
  const total = (r: Record<Difficulty, number>) => r.easy + r.medium + r.hard;
  // The limit counts the goals being made (planned, not ready yet): ready goals waiting for a day never block ordering
  // the goals a day still needs (new easy candidates after easy had run out, say). How many are ordered at all is
  // bounded by what the missing days need, counting the ready ones.
  const room = Math.min(Math.max(0, maxOpen - (beingMade ?? total(open))), PLAN_AT_ONCE);
  if (missing <= 0) return { easy: 0, medium: 0, hard: 0 };
  const easyAvailable = open.easy + left.easy;
  const nextDay = daysNeed(1, easyAvailable);
  const first = capToRoom({
    easy: Math.min(left.easy, Math.max(0, nextDay.easy - open.easy)),
    medium: Math.min(left.medium, Math.max(0, nextDay.medium - open.medium)),
    hard: Math.min(left.hard, Math.max(0, nextDay.hard - open.hard)),
  }, room);
  const after = { easy: open.easy + first.easy, medium: open.medium + first.medium, hard: open.hard + first.hard };
  // One "day" of exactly what the days need, so the room each difficulty gets follows the real mix (with medium in
  // easy places).
  const rest = capToRoom(roundsToOrder(1, after, maxOpen, daysNeed(missing, easyAvailable)), room - total(first));
  return { easy: first.easy + rest.easy, medium: first.medium + rest.medium, hard: first.hard + rest.hard };
}

/** Orders for a stored day that has to change a footballer, in any seven days, when hurt.pistas_orders does not say otherwise. Rounds that fail or are dropped count like the others: this is what bounds the AI calls. */
const REPLACING_A_WEEK = 3;

/** The finished rounds of Who Am I? and Último that no day can take now, because of a word. */
async function heldRounds(game: Exclude<DayGame, 'minuto'>): Promise<Record<PistasDifficulty, number>> {
  const held = { easy: 0, medium: 0, hard: 0 };
  const rows = await sql<Array<Pick<RoundRow, 'number' | 'difficulty' | 'note' | 'checked' | 'localized'>>>`
    SELECT number, difficulty, note, checked, localized FROM harness.day_rounds WHERE game = ${game} AND status = 'ready' AND note LIKE ${`%${BROKEN_NOTE}%`}`;
  const chips = rows.length && game === 'pistas' ? await chipTexts(sql) : new Map();
  for (const r of rows) if (heldForWord(r.note, () => (game === 'pistas' ? storedRound(r.checked!, r.localized!, chips, r.difficulty) : ultimoCategory(r.number, r.difficulty, r.checked as never, r.localized as never)))) held[r.difficulty]++;
  return held;
}

/** Orders more rounds when days are missing and too few rounds are on their way. Returns how many were asked for. */
async function order(game: DayGame, by: string): Promise<number> {
  const ahead = await policyNumber(`days.${game}.ahead`, DAYS_AHEAD);
  const maxOpen = await policyNumber(`days.${game}.max_open_rounds`, DAY_GAMES[game].maxOpen);
  const short = Math.max(0, ahead - (await daysLeft(game)));
  // A stored day with an old mistake waits for another footballer (harness.days.clues.ts): then one day's worth is kept coming.
  const waits = game === 'pistas' && short === 0 && (await storing(game)) && (await sql`SELECT 1 FROM harness.hurt_days WHERE game = 'pistas' AND state = 'asked' LIMIT 1`).length > 0;
  let missing = waits ? 1 : short;
  // Minuto: only the days its candidates can still make are ordered for, counting medium goals that take easy places
  // once easy runs out (the last easy candidates are still ordered first).
  let left: Record<PistasDifficulty, number> | null = null;
  // Finished and held for a word, so no day can take them: as if they were not there, others are asked for.
  const held = game === 'minuto' ? { easy: 0, medium: 0, hard: 0 } : await heldRounds(game);
  if (game === 'minuto') {
    const inv = await minutoInventory(sql);
    left = inv.left;
    Object.assign(held, inv.held);
    missing = Math.min(missing, possibleDays(inv.open, left, MINUTO_PER_DAY, true));
  }
  if (missing === 0) return 0;
  return sql.begin(async (t) => {
    const tx = t as unknown as Db;
    await tx`SELECT pg_advisory_xact_lock(hashtext('harness_day_order'), hashtext(${game}))`;
    const [live] = await tx<Array<{ id: string }>>`SELECT id FROM harness.jobs WHERE kind = 'round_plan' AND input->>'game' = ${game} AND status IN ('queued', 'running') LIMIT 1`;
    if (live) return 0;
    const [agent] = await tx<Array<{ status: string }>>`SELECT status FROM harness.agents WHERE slug = ${WRITER}`;
    if (!agent || agent.status !== 'active') return 0;
    const counts = await tx<Array<{ difficulty: PistasDifficulty; n: number }>>`
      SELECT difficulty, count(*)::int AS n FROM harness.day_rounds WHERE game = ${game} AND status IN ('planned', 'written', 'checked', 'localized', 'ready') GROUP BY 1`;
    const coming = { easy: 0, medium: 0, hard: 0 };
    for (const c of counts) coming[c.difficulty] = c.n;
    const open = withoutHeld(coming, held, DAY_GAMES[game].perDay);
    const kept = held.easy + held.medium + held.hard;
    if (kept > 0) await onceADay(tx, 'warn', `${DAY_GAMES[game].label}: ${kept} finished ${DAY_GAMES[game].unit}${kept === 1 ? ' waits' : 's wait'} for a word to be allowed or corrected, so no day can take ${kept === 1 ? 'it' : 'them'}`);
    // Minuto: the next day first, then the rest of the runway, all within the room left under the open-round limit as
    // it is now (read again under the order lock and held: a lowered limit applies to this order too).
    if (game === 'minuto') {
      const cap = await policyNumber('days.minuto.max_open_rounds', DAY_GAMES.minuto.maxOpen, tx, true);
      const [made] = await tx<Array<{ n: number }>>`
        SELECT count(*)::int AS n FROM harness.day_rounds WHERE game = 'minuto' AND status IN ('planned', 'written', 'checked', 'localized')`;
      return orderGoals(tx, minutoOrder(missing, open, left!, cap, made?.n ?? 0), short, ahead, by);
    }
    const want = roundsToOrder(missing, open, maxOpen, DAY_GAMES[game].perDay);
    const total = want.easy + want.medium + want.hard;
    if (total <= 0) return 0;
    if (waits) {
      const most = await policyNumber('hurt.pistas_orders', REPLACING_A_WEEK, tx, true);
      const [had] = await tx<[{ n: number }]>`SELECT count(*)::int AS n FROM harness.jobs WHERE kind = 'round_plan' AND input->>'game' = ${game} AND input->'replaces' = 'true'::jsonb AND created_at > now() - interval '7 days'`;
      if (had.n >= most) {
        await onceADay(tx, 'warn', `${DAY_GAMES[game].label}: a stored day has to change a footballer and none is ready, but no more are asked for: ${had.n} of ${most} such orders in the last 7 days`);
        return 0;
      }
    }
    await tx`
      INSERT INTO harness.jobs (kind, agent_slug, priority, input)
      VALUES ('round_plan', ${WRITER}, 3, ${sql.json({ game, want, taken: await takenNames(tx, game), today: new Date().toISOString().slice(0, 10), ...(waits && { replaces: true }) } as never)})`;
    await event(tx, 'info', `${DAY_GAMES[game].label}: ${waits ? 'a stored day has to change a footballer' : `${missing} day${missing === 1 ? '' : 's'} short of ${ahead} ahead`}, asked for ${total} ${DAY_GAMES[game].unit}${total === 1 ? '' : 's'} (${want.easy} easy, ${want.medium} medium, ${want.hard} hard), by ${by}`);
    return total;
  });
}

/** Days kept ready when no setting says otherwise. */
export const DAYS_AHEAD = 21;
/** The planner names people once more for a wish it could not fill, at most this often. */
export const WISH_PLANS = 3;

/** Footballers of a kind the team asked for (harness.wishes.ts), beside what the days need: one plan at a time, the oldest wish first. */
async function orderWishes(): Promise<number> {
  return sql.begin(async (t) => {
    const tx = t as unknown as Db;
    await tx`SELECT pg_advisory_xact_lock(hashtext('harness_day_order'), hashtext('pistas'))`;
    const [busy] = await tx`SELECT 1 FROM harness.jobs WHERE kind = 'round_plan' AND input->>'game' = 'pistas' AND status IN ('queued', 'running') LIMIT 1`;
    const [agent] = await tx<Array<{ status: string }>>`SELECT status FROM harness.agents WHERE slug = ${WRITER}`;
    if (busy || agent?.status !== 'active' || !(await storing('pistas', tx))) return 0;
    const [wish] = await tx<Array<{ id: string; market: string | null; about: string; needs: number }>>`
      SELECT w.id, m.name AS market, w.about, (w.amount - h.kept)::int AS needs
        FROM harness.day_wishes w LEFT JOIN public.markets m ON m.code = w.market
        CROSS JOIN LATERAL (SELECT count(DISTINCT j.id) AS plans, count(d.id) FILTER (WHERE d.status <> 'dropped') AS kept
                              FROM harness.jobs j LEFT JOIN harness.day_rounds d ON d.plan_job_id = j.id WHERE j.kind = 'round_plan' AND j.input->>'wish' = w.id::text) h
       WHERE w.game = 'pistas' AND w.state = 'open' AND h.kept < w.amount AND h.plans < ${WISH_PLANS} ORDER BY w.created_at, w.id LIMIT 1`;
    if (!wish) return 0;
    const want = wantOf(wish.needs);
    await tx`
      INSERT INTO harness.jobs (kind, agent_slug, priority, input)
      VALUES ('round_plan', ${WRITER}, 1, ${sql.json({ game: 'pistas', want, focus: wish.market ? forPlayersIn(wish.market, wish.about) : wish.about, wish: wish.id, taken: await takenNames(tx, 'pistas'), today: new Date().toISOString().slice(0, 10) } as never)})`;
    await event(tx, 'info', `${DAY_GAMES.pistas.label}: ${wish.needs} footballer${wish.needs === 1 ? '' : 's'} asked for: ${wish.about}`);
    return wish.needs;
  });
}

/** Pure: a number of footballers split like a day is. */
export function wantOf(count: number): Record<PistasDifficulty, number> {
  const easy = Math.round((count * PER_DAY.easy) / 10);
  const hard = Math.min(count - easy, Math.round((count * PER_DAY.hard) / 10));
  return { easy, medium: count - easy - hard, hard };
}

/** Everyone a new round may not be about: stored answers, duel pool players, and every round planned before (a round dropped only because a job gave up may be named again). */
async function takenNames(tx: Db, game: DayGame): Promise<string[]> {
  const names = new Set<string>();
  if (game === 'ultimo') for (const title of await ultimoTaken(tx)) names.add(title);
  else for (const p of await takenPlayers(tx)) for (const n of p.display) if (/^[\p{Script=Latin}\p{N}\s.'’-]+$/u.test(n)) names.add(n);
  const planned = await tx<Array<{ subject: string }>>`
    SELECT subject FROM harness.day_rounds WHERE game = ${game} AND NOT (status = 'dropped' AND note LIKE '% gave up: %')`;
  for (const p of planned) names.add(p.subject);
  return [...names].sort();
}

/**
 * Minuto: the planner chooses among candidates (goals two sources already agree on), never names a goal itself. What
 * is asked for is cut to what is on offer; with no candidates left of a difficulty, none of it is asked for.
 */
async function orderGoals(tx: Db, asked: Record<PistasDifficulty, number>, missing: number, ahead: number, by: string): Promise<number> {
  const offer = await planCandidates(tx, asked);
  const want = { easy: 0, medium: 0, hard: 0 };
  for (const d of DIFFICULTIES) want[d] = Math.min(asked[d], offer[d].length);
  const total = want.easy + want.medium + want.hard;
  if (total <= 0) return 0;
  const candidates = DIFFICULTIES.flatMap((d) => (want[d] > 0 ? offer[d] : []));
  await tx`
    INSERT INTO harness.jobs (kind, agent_slug, priority, input)
    VALUES ('round_plan', ${WRITER}, 3, ${sql.json({ game: 'minuto', want, candidates, today: new Date().toISOString().slice(0, 10) } as never)})`;
  await event(tx, 'info', `Minuto: ${missing} day${missing === 1 ? '' : 's'} short of ${ahead} ahead, asked for ${total} goal${total === 1 ? '' : 's'} (${want.easy} easy, ${want.medium} medium, ${want.hard} hard) from ${candidates.length} candidates, by ${by}`);
  return total;
}

/** A Minuto round as a person reads it: the match, the scorer, the minute and the official page that confirmed it. */
function goalRound(r: RoundRow & { draft: unknown }) {
  type Goal = { date?: string; comp?: string; year?: number; stage?: string; home?: { name?: { en?: string } }; away?: { name?: { en?: string } }; score?: number[]; aet?: boolean; pens?: number[] | null; scorer?: { name?: { en?: string } }; scoreAfter?: number[]; penalty?: boolean; minute?: { base: number; added: number } };
  const draft = (r.draft ?? {}) as { goal?: Goal; sources?: unknown };
  const checked = (r.checked ?? {}) as unknown as { goal?: Goal; official?: { minute?: { base: number; added: number }; source?: string; scorer?: string } };
  const goal = checked.goal ?? draft.goal ?? null;
  const ok = (m: unknown): m is { base: number; added: number } => Boolean(m) && Number.isInteger((m as { base: unknown }).base) && Number.isInteger((m as { added: unknown }).added);
  const official = checked.official && ok(checked.official.minute) ? { minute: minuteText(checked.official.minute), source: typeof checked.official.source === 'string' ? checked.official.source : '', scorer: checked.official.scorer ?? '' } : null;
  // The official record first: the list is cut at twelve pages, and the page that confirmed the minute is never cut.
  const pages = [...(official?.source ? [official.source] : []), ...(Array.isArray(draft.sources) ? draft.sources : [])].filter((s): s is string => typeof s === 'string' && /^https:\/\//.test(s));
  let line: string | null = null;
  try {
    if (goal) line = goalLine(goal as never);
  } catch {
    line = null;
  }
  return {
    id: r.id,
    number: r.number,
    status: r.status,
    difficulty: r.difficulty,
    subject: r.subject,
    note: r.note,
    profile: null,
    facts: [],
    sources: [...new Set(pages)].slice(0, 12),
    names: null,
    georgian: [],
    goal: goal
      ? {
          line,
          date: goal.date ?? null,
          match: `${goal.home?.name?.en ?? '?'} ${goal.score?.[0] ?? '?'}–${goal.score?.[1] ?? '?'} ${goal.away?.name?.en ?? '?'}`,
          competition: [goal.comp, goal.year, goal.stage].filter(Boolean).join(' '),
          scorer: goal.scorer?.name?.en ?? '',
          scoreAfter: goal.scoreAfter ? `${goal.scoreAfter[0]}–${goal.scoreAfter[1]}` : null,
          penalty: goal.penalty === true,
          minute: ok(goal.minute) ? minuteText(goal.minute) : null,
          official,
        }
      : null,
    updatedAt: new Date(r.updated_at).toISOString(),
  };
}

/** The notes of a person's release and of its undoing (a released goal can be planned again: RELEASED). */
const MANUAL_RELEASE = `${RELEASED}by `;
const MANUAL_RESTORE = 'put back by ';

/**
 * Minuto: holds the queue still for a person's release or undo, so every read after it sees one state: the builder's
 * lock (no day is built and no goal planned meanwhile), the content lock (nothing published), and every round on its way
 * locked against the workers' steps. Returns the round asked about, with its version.
 */
async function freezeMinutoQueue(tx: Db, id: string) {
  // The lease sweep's lock first: the sweep drops rounds of jobs whose worker stopped, several in one go, and would
  // otherwise lock rounds in another order than this (a deadlock).
  await tx`SELECT pg_advisory_xact_lock(hashtext('harness.release_expired_leases'))`;
  await tx`SELECT pg_advisory_xact_lock(hashtext('harness_day_build'), hashtext('minuto'))`;
  await tx`SELECT pg_advisory_xact_lock(hashtext(${MINUTO_CONTENT_LOCK}))`;
  const [row] = await tx<Array<{ id: string; number: number; status: RoundStatus; note: string | null; version: string }>>`
    SELECT r.id, r.number, r.status, r.note, md5(r.id::text || '|' || coalesce(r.plan_job_id::text, '') || '|' || r.updated_at::text) AS version
      FROM harness.day_rounds r WHERE r.id = ${id} AND r.game = 'minuto' FOR UPDATE`;
  if (!row) throw new NotFoundError('There is no such Minuto round.');
  await tx`SELECT id FROM harness.day_rounds WHERE game = 'minuto' AND status IN ('planned', 'written', 'checked', 'localized', 'ready') FOR SHARE`;
  return row;
}

export const dayBuilder = {
  /** Where each game the Day Builder builds stands: days ahead, rounds on their way, what was built and dropped lately. */
  async status() {
    const runway = await dailyRunway();
    const games = [];
    for (const game of Object.keys(DAY_GAMES) as DayGame[]) {
      const r = runway.find((x) => x.key === DAY_GAMES[game].runwayKey);
      const counts = await sql<Array<{ status: RoundStatus; difficulty: PistasDifficulty; n: number }>>`
        SELECT status, difficulty, count(*)::int AS n FROM harness.day_rounds
         WHERE game = ${game} AND (status NOT IN ('used', 'dropped') OR updated_at > now() - interval '7 days') GROUP BY 1, 2`;
      const by = (status: RoundStatus) => counts.filter((c) => c.status === status).reduce((n, c) => n + c.n, 0);
      const ready = { easy: 0, medium: 0, hard: 0 };
      for (const c of counts) if (c.status === 'ready') ready[c.difficulty] = c.n;
      const built = await sql<Array<{ day: string; at: Date }>>`
        SELECT used_on::text AS day, max(updated_at) AS at FROM harness.day_rounds WHERE game = ${game} AND status = 'used' GROUP BY 1 ORDER BY 1 DESC LIMIT 5`;
      const dropped = await sql<Array<{ number: number; note: string | null; at: Date }>>`
        SELECT number, note, updated_at AS at FROM harness.day_rounds WHERE game = ${game} AND status = 'dropped' ORDER BY updated_at DESC LIMIT 8`;
      const [planning] = await sql<Array<{ id: string }>>`SELECT id FROM harness.jobs WHERE kind = 'round_plan' AND input->>'game' = ${game} AND status IN ('queued', 'running') LIMIT 1`;
      const [agent] = await sql<Array<{ status: string }>>`SELECT status FROM harness.agents WHERE slug = ${WRITER}`;
      // Minuto: the candidates it still has to choose from.
      const inv = game === 'minuto' ? await minutoInventory(sql) : null;
      // Minuto: blocked by clashes (enough ready goals, no day): the goals to choose from, for a person to release one.
      const blockState = inv ? await minutoBlock(sql, await easyRanOut(sql, inv)) : null;
      const block = blockState?.block ?? null;
      games.push({
        game,
        label: DAY_GAMES[game].label,
        ahead: await policyNumber(`days.${game}.ahead`, DAYS_AHEAD),
        // Off: rounds are made and wait, and no day is stored from them.
        storing: await storing(game),
        daysLeft: r?.daysLeft ?? 0,
        storedThrough: r?.storedThrough ?? null,
        // On their way, step by step.
        rounds: { planned: by('planned'), written: by('written'), checked: by('checked'), localized: by('localized'), ready: by('ready') },
        readyByDifficulty: ready,
        perDay: DAY_GAMES[game].perDay,
        // What one round of this game is about: a footballer, a list.
        unit: DAY_GAMES[game].unit,
        // The last seven days.
        builtLately: built.map((b) => ({ day: b.day, at: new Date(b.at).toISOString() })),
        droppedLately: { count: by('dropped'), examples: dropped.map((d) => ({ number: d.number, note: d.note ?? '', at: new Date(d.at).toISOString() })) },
        planning: Boolean(planning),
        agent: agent ? (agent.status as 'active' | 'paused') : 'missing',
        ...(inv
          ? {
              candidatesLeft: inv!.left,
              blocked: block
                ? block.map((g) => ({
                    id: g.row.id, number: g.row.number, difficulty: g.row.difficulty, clashesWith: g.clashesWith, version: g.version,
                    subject: `${g.goal.scorer.name.en}: ${g.goal.home.name.en} v ${g.goal.away.name.en}, ${g.goal.date}`,
                  }))
                : null,
              // The status decides a block itself only within a small bound: past it, the next build decides.
              blockUndecided: blockState?.undecided ?? false,
              // Released by a person in the last 7 days and not planned again since, all of them: each can be put back.
              released: await sql<Array<{ id: string; number: number; difficulty: PistasDifficulty; subject: string; note: string; version: string }>>`
                SELECT r.id, r.number, r.difficulty, r.subject, r.note,
                       md5(r.id::text || '|' || coalesce(r.plan_job_id::text, '') || '|' || r.updated_at::text) AS version
                  FROM harness.day_rounds r
                 WHERE r.game = 'minuto' AND r.status = 'dropped' AND r.note LIKE ${`${MANUAL_RELEASE}%`} AND r.updated_at > now() - interval '7 days'
                 ORDER BY r.updated_at DESC`,
              // Easy has run out: medium goals take easy places, so ready medium goals count for those days too.
              substitute: await easyRanOut(sql, inv!),
            }
          : {}),
      });
    }
    return { games };
  },

  /**
   * The rounds that are not in a day yet, newest first, as a person reads them before trusting the builder: who, the
   * clues in English, what the checker changed, why a round was dropped. Admin-only, like the rest of HQ: these hold answers.
   */
  async rounds(game: string) {
    if (!Object.hasOwn(DAY_GAMES, game)) throw new ValidationError('The Day Builder does not build that game yet.');
    const rows = await sql<Array<RoundRow & { draft: { facts?: Array<{ text?: string; source?: string }> } | null }>>`
      SELECT id, number, game, status, difficulty, subject, draft, checked, localized, note, used_on, created_at, updated_at
        FROM harness.day_rounds WHERE game = ${game} AND status <> 'used' ORDER BY (status = 'ready') DESC, updated_at DESC LIMIT 120`;
    // A round is a footballer's clues in one game and a whole list in another: read either shape.
    type Loose = { facts?: unknown; answers?: unknown; sources?: unknown; display?: unknown; title?: unknown; confed?: string; position?: string; foot?: string | null; born?: number } | null;
    const texts = (value: unknown, pick: (x: Record<string, unknown>) => unknown): string[] =>
      (Array.isArray(value) ? value : []).map((x) => (typeof x === 'string' ? x : x && typeof x === 'object' ? pick(x as Record<string, unknown>) : '')).filter((t): t is string => typeof t === 'string' && t.length > 0);
    if (game === 'minuto') return { items: rows.map(goalRound) };
    return {
      items: rows.map((r) => {
        const draft = r.draft as Loose;
        const checked = r.checked as unknown as Loose;
        const localized = r.localized as unknown as Loose;
        const english = (from: Loose) => [...texts(from?.facts, (x) => x.text), ...texts(from?.answers, (x) => x.name)];
        const pages = [...texts(draft?.facts, (x) => x.source), ...texts(draft?.sources, () => '')];
        return {
          id: r.id,
          number: r.number,
          status: r.status,
          difficulty: r.difficulty,
          subject: r.subject,
          note: r.note,
          profile: checked?.confed && checked.position && checked.born ? { confed: checked.confed, position: checked.position, foot: checked.foot ?? null, born: checked.born } : null,
          // What stands after the check; before it, what the writer wrote. Clues for a footballer, members for a list.
          facts: checked ? english(checked) : english(draft),
          // The pages the writer read, for a person who wants to check one.
          sources: [...new Set(pages.filter((s) => /^https:\/\//.test(s)))].slice(0, 12),
          names: ((localized?.display ?? localized?.title) as Record<string, string> | undefined) ?? null,
          // One language as a sample of the translation.
          georgian: [...texts(localized?.facts, (x) => x.ka), ...texts(localized?.answers, (x) => (x.display as Record<string, unknown> | undefined)?.ka)],
          updatedAt: new Date(r.updated_at).toISOString(),
        };
      }),
    };
  },

  /**
   * Minuto, blocked by clashes: a person releases one ready goal of the ones that block (owner, 2026-12-01: never done
   * automatically). The round ends without a verdict on its goal (RELEASED), so the goal can be planned again once
   * nothing it clashes with is waiting. `version`: the round as the person saw it (status `blocked[].version`); a request
   * for an older version is refused. Asked again after it was done: nothing changes.
   */
  async releaseRound(game: string, id: string, version: string, by: string) {
    if (game !== 'minuto') throw new ValidationError('Only a Minuto goal is released by hand.');
    // The proof that no day exists is worked out first, outside the write's transaction (it is the slow part); under
    // the locks only its inputs are read again, cheaply, and the release goes ahead only if they are the same.
    const proof = await minutoBlock(sql, await easyRanOut(sql));
    return sql.begin(async (t) => {
      const tx = t as unknown as Db;
      const row = await freezeMinutoQueue(tx, id);
      // Done already (a retried request): said so, whatever the proof is now.
      if (row.status === 'dropped' && row.note?.startsWith(MANUAL_RELEASE)) return { released: false, number: row.number };
      if (proof.undecided) throw new ConflictError('Whether the ready goals can make a day could not be decided yet. Try again after the next build.');
      if (row.version !== version) throw new ConflictError('This round has changed since you saw it. Reload and choose again.');
      if (row.status !== 'ready') throw new ConflictError('Only a ready goal can be released.');
      const now = await minutoBlockState(tx, await easyRanOut(tx));
      if (now.key !== proof.key) throw new ConflictError('The goals waiting changed while this was being checked. Try again.');
      if (!proof.block?.some((g) => g.row.id === id)) throw new ConflictError('This goal does not block a day: there is nothing to release.');
      await tx`UPDATE harness.day_rounds SET status = 'dropped', updated_at = clock_timestamp(),
        note = ${`${MANUAL_RELEASE}${by}, because it shared a match or a scorer with other goals waiting; the goal may be offered again`.slice(0, 1000)}
        WHERE id = ${id}`;
      await event(tx, 'info', `Minuto: round ${row.number} released by ${by} (the ready goals were blocked by clashes)`);
      return { released: true, number: row.number };
    });
  },

  /**
   * Minuto: undoes a person's release: the round is ready again, with its checks and names as they were, if its goal can
   * still be used (still a candidate, not published anywhere, still valid). `version`: as for releaseRound (status
   * `released[].version`). Asked again after it was done: nothing changes.
   */
  async restoreRound(game: string, id: string, version: string, by: string) {
    if (game !== 'minuto') throw new ValidationError('Only a Minuto goal is released by hand.');
    return sql.begin(async (t) => {
      const tx = t as unknown as Db;
      const row = await freezeMinutoQueue(tx, id);
      if (row.status === 'ready' && row.note?.startsWith(MANUAL_RESTORE)) return { restored: false, number: row.number };
      if (row.version !== version) throw new ConflictError('This round has changed since you saw it. Reload and choose again.');
      if (row.status !== 'dropped' || !row.note?.startsWith(MANUAL_RELEASE)) throw new ConflictError('Only a goal a person released can be put back.');
      const [goal] = await tx<GoalRow[]>`SELECT id, number, difficulty, subject_key, checked, localized FROM harness.day_rounds WHERE id = ${id}`;
      let why: string | null = null;
      const usable = await usableGoals(tx, [goal!], async (_r, reason) => { why = reason; });
      if (why || ![...usable.values()].some((l) => l.length > 0)) throw new ConflictError(`This goal cannot be used any more: ${why ?? 'it is not a valid goal'}.`);
      await tx`UPDATE harness.day_rounds SET status = 'ready', updated_at = clock_timestamp(),
        note = ${`${MANUAL_RESTORE}${by}`.slice(0, 1000)} WHERE id = ${id}`;
      await event(tx, 'info', `Minuto: round ${row.number} put back by ${by} (its release was undone)`);
      return { restored: true, number: row.number };
    });
  },

  /** A person asks for it now: store what can be stored, then order what is missing. */
  async build(game: string, by: string) {
    if (!Object.hasOwn(DAY_GAMES, game)) throw new ValidationError('The Day Builder does not build that game yet.');
    const [agent] = await sql<Array<{ status: string }>>`SELECT status FROM harness.agents WHERE slug = ${WRITER}`;
    if (!agent) throw new NotFoundError('The Day Builder is not set up.');
    if (agent.status !== 'active') throw new ConflictError('The Day Builder is paused.');
    const built = await assemble(game as DayGame);
    // Minuto: a person asked, so the block is worked out now (and kept for the status) even with storing off or the
    // runway full, when the status could not decide it within its deadline.
    if (game === 'minuto') await planMinutoDay(sql, await easyRanOut(sql));
    const ordered = await order(game as DayGame, by);
    return { built, ordered };
  },

  orderWishes,

  /** The loop's round: every game, store then order. One game failing does not stop the others. */
  async runDue(): Promise<void> {
    for (const game of Object.keys(DAY_GAMES) as DayGame[]) {
      try {
        const built = await assemble(game);
        // What a person asked for goes first: the round allows one plan at a time.
        const wished = game === 'pistas' ? await orderWishes() : 0;
        const ordered = wished || (await order(game, 'schedule'));
        if (built.length || ordered) logger.info({ game, built, ordered }, 'Day Builder round');
      } catch (err) {
        logger.warn({ err, game }, 'Day Builder round skipped');
      }
    }
  },
};
