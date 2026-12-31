import { logger } from '../../core/logger.js';
import { sql } from '../../db/index.js';
import { serverId, servingServers } from '../../realtime/serving-servers.js';
import { dailyChallengesRepo } from './daily-challenges.repo.js';
import { dailyChallengesService } from './daily-challenges.service.js';
import { everyServerKnows, utcDay } from './guest-days.js';
import { guestSet, guestSets, type GuestSet } from './guest-reserve.js';
import { countriesOn, guestsOn, LOCAL_DAILIES, localQuestionsOn, openIn, readLocalSwitch, type LocalDaily } from './local-questions.js';

// Writes down tomorrow's guests' sets of the countries, today: the world's questions of each game once for all countries, and out
// of them each country's set with its own questions, those its guests had longest ago or never. Every server does it when it sees
// one missing; what is written down first is the set. One whose own question is taken out before its day is made again.
// While guests are switched off none of this runs.

const EVERY_MS = 60_000;
const FIRST_MS = 5_000;
/** A country without a question for a game is asked again after this long. */
const AGAIN_MS = 10 * 60_000;
/** A question comes back to the guests after this many days at the earliest, while there are others. */
const REST_DAYS = 30;
const KEEP_DAYS = 60;
/** More than the places: one may have the same answer as another question of the set. */
const MORE = 10;
/** Nothing is changed any more this short before the day: the hour in which every server hears of it, and a little. */
const LAST_MS = 65 * 60_000;
/** How long ago a server may have said that it knows the sets. */
const SEEN = '3 minutes';
const tried = new Map<string, number>();
let timer: NodeJS.Timeout | null = null;

type Made = Pick<GuestSet, 'questions' | 'own' | 'instead' | 'spares'>;
const ids = (list: readonly string[]) => sql`${sql.array([...list])}::uuid[]`;
/** `old`: only in the place of this one. */
async function put(day: string, game: string, country: string, m: Made, old?: GuestSet): Promise<void> {
  if (old) await sql`UPDATE harness.guest_days SET questions = ${ids(m.questions)}, own = ${ids(m.own)}, instead = ${ids(m.instead)}, spares = ${ids(m.spares)}, made_at = clock_timestamp()
    WHERE day = ${day} AND game = ${game} AND country = ${country} AND questions = ${ids(old.questions)}`;
  else await sql`INSERT INTO harness.guest_days (day, game, country, questions, own, instead, spares) VALUES (${day}, ${game}, ${country}, ${ids(m.questions)}, ${ids(m.own)}, ${ids(m.instead)}, ${ids(m.spares)}) ON CONFLICT DO NOTHING`;
}
/** The questions of a game's earlier sets and when they were in one last: the world's, or a country's own. */
const before = async (day: string, game: string, country: string): Promise<Map<string, string>> => new Map((await sql<Array<{ id: string; day: string }>>`
  SELECT q.id, max(s.day)::text AS day FROM harness.guest_days s CROSS JOIN LATERAL unnest(CASE WHEN s.country = '' THEN s.questions || s.spares ELSE s.own END) AS q (id)
   WHERE s.game = ${game} AND s.country = ${country} AND s.day > ${day}::date - ${REST_DAYS}::integer AND s.day < ${day}::date GROUP BY q.id`).map((r) => [r.id, r.day]));

/** Whether anything was written down. */
export async function makeGuestDays(now = new Date()): Promise<boolean> {
  if (!guestsOn()) return false;
  const day = utcDay(now, 1);
  const late = Date.parse(day) - now.getTime() < LAST_MS;
  let wrote = false;
  const missing = async (game: LocalDaily, country: string, make: () => Promise<Made | null>) => {
    const key = `${day}|${game}|${country}`;
    const old = guestSet(day, game, country);
    if ((old && (late || old.open >= old.own.length)) || (tried.get(key) ?? 0) > Date.now() - AGAIN_MS) return;
    if (tried.size > 500) tried.clear();
    tried.set(key, Date.now());
    try {
      const made = await make();
      // Made again only when that gives the country more than what is left of it.
      if (!made || (old && made.own.length <= old.open)) return;
      await put(day, game, country, made, old);
      wrote = true;
    } catch (error) {
      logger.warn({ err: error, game, country, day }, 'A guests\' set of the countries could not be written down');
    }
  };
  for (const game of (Object.keys(LOCAL_DAILIES) as LocalDaily[]).filter((g) => localQuestionsOn(g))) {
    if (!(await dailyChallengesRepo.getConfig(game))?.is_active) continue;
    await missing(game, '', async () => {
      const had = new Set((await before(day, game, '')).keys());
      // Rather one of the last month again than none.
      const world = await dailyChallengesService.guestWorld(game, had).catch(() => dailyChallengesService.guestWorld(game, new Set()));
      return world && { ...world, own: [], instead: [] };
    });
    const [world] = await sql<Array<{ questions: string[]; spares: string[] }>>`SELECT questions, spares FROM harness.guest_days WHERE day = ${day} AND game = ${game} AND country = ''`;
    if (!world) continue;
    for (const country of countriesOn()) {
      await missing(game, country, async () => {
        const open = (await openIn(country))[game];
        if (!open) return null;
        const had = await before(day, game, country);
        // A hard one every third day, as for the members (harness.local_draw).
        const may = [...open.soft, ...(Math.round((Date.parse(day) - Date.parse('2026-01-01')) / 86_400_000) % 3 === 0 ? open.hard : [])].filter((id) => !world.questions.includes(id) && !world.spares.includes(id));
        const order = may.map((id) => ({ id, last: had.get(id) ?? '', by: Math.random() })).sort((a, b) => a.last.localeCompare(b.last) || a.by - b.by).map((x) => x.id);
        const made = await dailyChallengesService.guestCountrySet(game, country, world, order.slice(0, open.places + MORE), open.places);
        return made && { ...made, spares: world.spares };
      });
    }
  }
  if (wrote) await sql`DELETE FROM harness.guest_days WHERE day < ${day}::date - ${KEEP_DAYS}::integer`;
  return wrote;
}

/** Says that this server knows the sets, and asks whether every server that takes players has said so. */
export async function agreeOnGuestDays(now = new Date()): Promise<void> {
  const today = utcDay(now);
  const knows = guestSets().map((s) => s.day).sort().at(-1);
  if (!knows) { everyServerKnows(null); return; }
  const said = new Set((await sql<Array<{ server: string }>>`
    WITH me AS (INSERT INTO harness.guest_day_servers (server, knows) VALUES (${serverId}, ${knows}) ON CONFLICT (server) DO UPDATE SET knows = EXCLUDED.knows, seen_at = now()),
         gone AS (DELETE FROM harness.guest_day_servers WHERE seen_at < now() - interval '1 day' AND server <> ${serverId})
    SELECT server FROM harness.guest_day_servers WHERE knows >= ${today}::date AND seen_at > now() - ${SEEN}::interval`).map((r) => r.server));
  if (knows >= today) said.add(serverId);
  const serving = await servingServers();
  everyServerKnows(serving && serving.length > 0 && serving.every((id) => said.has(id)) ? today : null);
}

/** What the timer does. The sets themselves are read with the switches (local-questions.ts). */
export async function guestDaysRound(): Promise<void> {
  if (!guestsOn()) { everyServerKnows(null); return; }
  try {
    if (await makeGuestDays()) await readLocalSwitch();
    await agreeOnGuestDays();
  } catch (error) {
    // What was agreed on holds for three minutes more.
    logger.warn({ err: error }, 'The guests\' sets of the countries could not be looked after');
  }
}
export const forgetTried = (): void => tried.clear();
export function startGuestDaysTimer(): void {
  if (timer) return;
  let working = false;
  const round = () => {
    if (working) return;
    working = true;
    void guestDaysRound().finally(() => { working = false; });
  };
  timer = setInterval(round, EVERY_MS);
  timer.unref();
  // Soon after the switches were read: until a new server has said that it knows the sets, all are closed.
  setTimeout(round, FIRST_MS).unref();
}
export function stopGuestDaysTimer(): void { if (timer) clearInterval(timer); timer = null; }
