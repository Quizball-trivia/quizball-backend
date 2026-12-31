import { logger } from '../../core/logger.js';
import { sql } from '../../db/index.js';
import { dailyChallengesRepo } from './daily-challenges.repo.js';
import { dailyChallengesService } from './daily-challenges.service.js';
import { guestSet, readGuestDays, utcDay } from './guest-days.js';
import { countriesOn, guestsOn, LOCAL_DAILIES, localQuestionsOn, openIn, type LocalDaily } from './local-questions.js';

// Writes down tomorrow's guests' sets of the countries, today: the world's part of each game once for all countries, and beside
// it each country's own questions, those its guests had longest ago or never. Every server does it when it sees one missing;
// what is written down first is the set.

const EVERY_MS = 60_000;
/** A country without a question for a game is asked again after this long. */
const AGAIN_MS = 10 * 60_000;
/** A question comes back to the guests after this many days at the earliest, while there are others. */
const REST_DAYS = 30;
const KEEP_DAYS = 60;
/** More than the places: one may have the same answer as another question of the set. */
const MORE = 10;
const tried = new Map<string, number>();
let timer: NodeJS.Timeout | null = null;

const put = (day: string, game: string, country: string, questions: string[]) => sql`
  INSERT INTO harness.guest_days (day, game, country, questions) VALUES (${day}, ${game}, ${country}, ${sql.array(questions)}::uuid[]) ON CONFLICT DO NOTHING`;
/** The questions of a game's earlier sets and when they were in one last, the world's or a country's. */
const before = async (day: string, game: string, country: string): Promise<Map<string, string>> => new Map((await sql<Array<{ id: string; day: string }>>`
  SELECT q.id, max(s.day)::text AS day FROM harness.guest_days s CROSS JOIN LATERAL unnest(s.questions) AS q (id)
   WHERE s.game = ${game} AND s.country = ${country} AND s.day > ${day}::date - ${REST_DAYS}::integer AND s.day < ${day}::date GROUP BY q.id`).map((r) => [r.id, r.day]));

/** Whether anything was written down. */
export async function makeGuestDays(now = new Date()): Promise<boolean> {
  if (!guestsOn()) return false;
  const day = utcDay(now, 1);
  let wrote = false;
  const missing = async (game: LocalDaily, country: string, make: () => Promise<string[]>) => {
    const key = `${day}|${game}|${country}`;
    if (guestSet(day, game, country) || (tried.get(key) ?? 0) > Date.now() - AGAIN_MS) return;
    if (tried.size > 500) tried.clear();
    tried.set(key, Date.now());
    try {
      const questions = await make();
      if (questions.length === 0) return;
      await put(day, game, country, questions);
      wrote = true;
    } catch (error) {
      logger.warn({ err: error, game, country, day }, 'A guests\' set of the countries could not be written down');
    }
  };
  for (const game of (Object.keys(LOCAL_DAILIES) as LocalDaily[]).filter((g) => localQuestionsOn(g))) {
    if (!(await dailyChallengesRepo.getConfig(game))?.is_active) continue;
    await missing(game, '', async () => dailyChallengesService.guestWorld(game, new Set((await before(day, game, '')).keys())));
    const [world] = await sql<Array<{ questions: string[] }>>`SELECT questions FROM harness.guest_days WHERE day = ${day} AND game = ${game} AND country = ''`;
    if (!world) continue;
    for (const country of countriesOn()) {
      await missing(game, country, async () => {
        const open = (await openIn(country))[game];
        if (!open) return [];
        const had = await before(day, game, country);
        // A hard one every third day, as for the members (harness.local_draw).
        const may = [...open.soft, ...(Math.round((Date.parse(day) - Date.parse('2026-01-01')) / 86_400_000) % 3 === 0 ? open.hard : [])].filter((id) => !world.questions.includes(id));
        const order = may.map((id) => ({ id, last: had.get(id) ?? '', by: Math.random() })).sort((a, b) => a.last.localeCompare(b.last) || a.by - b.by).map((x) => x.id);
        return (await dailyChallengesService.guestSession(game, country, world.questions, order.slice(0, open.places + MORE), open.places, 'en')).local;
      });
    }
  }
  if (wrote) await sql`DELETE FROM harness.guest_days WHERE day < ${day}::date - ${KEEP_DAYS}::integer`;
  return wrote;
}

/** What the timer does: reads the sets, writes down what is missing of tomorrow's, and knows it at once. */
export async function guestDaysRound(): Promise<void> {
  await readGuestDays();
  try {
    if (await makeGuestDays()) await readGuestDays();
  } catch (error) {
    logger.warn({ err: error }, 'Tomorrow\'s guests\' sets of the countries could not be looked after');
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
  round();
}
export function stopGuestDaysTimer(): void { if (timer) clearInterval(timer); timer = null; }
