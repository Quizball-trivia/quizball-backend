import { logger } from '../../core/logger.js';
import { sql } from '../../db/index.js';
import { dailyChallengesRepo } from './daily-challenges.repo.js';
import { dailyChallengesService } from './daily-challenges.service.js';
import { utcDay } from './guest-days.js';
import { guestSet, type GuestSet } from './guest-reserve.js';
import { countriesOn, guestsOn, LOCAL_DAILIES, localQuestionsOn, openIn, type LocalDaily } from './local-questions.js';

// Writes down the guests' sets of the countries, two days before they are played: the world's questions of each game once for
// all countries, and out of them each country's set with its own questions, those its guests had longest ago or never. Every
// server does it when it sees one missing; what is written down first is the set, and it is never changed. While guests are
// switched off none of this runs.

const AHEAD_DAYS = 2;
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

type Made = Pick<GuestSet, 'questions' | 'own' | 'instead' | 'spares'>;
const ids = (list: readonly string[]) => sql`${sql.array([...list])}::uuid[]`;
/** The questions of a game's earlier sets and when they were in one last: the world's, or a country's own. */
const before = async (day: string, game: string, country: string): Promise<Map<string, string>> => new Map((await sql<Array<{ id: string; day: string }>>`
  SELECT q.id, max(s.day)::text AS day FROM harness.guest_days s CROSS JOIN LATERAL unnest(CASE WHEN s.country = '' THEN s.questions || s.spares ELSE s.own END) AS q (id)
   WHERE s.game = ${game} AND s.country = ${country} AND s.day > ${day}::date - ${REST_DAYS}::integer AND s.day < ${day}::date GROUP BY q.id`).map((r) => [r.id, r.day]));

/**
 * One lock for all games and countries, held for the count of what is left and the writing alone: two servers that write at the
 * same moment, each for a country of its own, would both find enough left. Whoever does not get it tries again a minute later.
 */
async function store(day: string, game: LocalDaily, country: string, made: Made): Promise<'written' | 'busy' | 'no'> {
  return await sql.begin(async (t) => {
    const tx = t as unknown as typeof sql;
    const [lock] = await tx<Array<{ got: boolean }>>`SELECT pg_try_advisory_xact_lock(hashtext('guest-days.store')) AS got`;
    if (!lock!.got) return 'busy';
    const held = (await tx<Array<{ id: string }>>`SELECT id FROM harness.guest_held(${game}) AS id`).map((r) => r.id);
    // Of a country's set only its own are new: the world's part is held already.
    if (!(await dailyChallengesService.leavesEnough(game, made.questions.length, country ? made.own : [...made.questions, ...made.spares], held))) return 'no';
    return (await tx`INSERT INTO harness.guest_days (day, game, country, questions, own, instead, spares) VALUES (${day}, ${game}, ${country}, ${ids(made.questions)}, ${ids(made.own)}, ${ids(made.instead)}, ${ids(made.spares)}) ON CONFLICT DO NOTHING`).count > 0 ? 'written' : 'no';
  }) as 'written' | 'busy' | 'no';
}

export async function makeGuestDays(now = new Date()): Promise<void> {
  if (!guestsOn()) return;
  const day = utcDay(now, AHEAD_DAYS);
  let wrote = false;
  const missing = async (game: LocalDaily, country: string, make: () => Promise<Made | null>) => {
    const key = `${day}|${game}|${country}`;
    if (guestSet(day, game, country) || (tried.get(key) ?? 0) > Date.now() - AGAIN_MS) return;
    if (tried.size > 500) tried.clear();
    tried.set(key, Date.now());
    try {
      const made = await make();
      if (!made) return;
      const put = await store(day, game, country, made);
      if (put === 'busy') tried.delete(key);
      if (put === 'written') wrote = true;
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
      return { ...world, own: [], instead: [] };
    });
    const [world] = await sql<Array<{ questions: string[]; spares: string[] }>>`SELECT questions, spares FROM harness.guest_days WHERE day = ${day} AND game = ${game} AND country = ''`;
    if (!world) continue;
    for (const country of countriesOn()) {
      await missing(game, country, async () => {
        const open = (await openIn(country))[game];
        if (!open) return null;
        const had = await before(day, game, country);
        // What a campaign has for today stays with the members: a set holds its questions from now on, and it would take them away on their day.
        // A hard one every third day, as for the members (harness.local_draw).
        const may = [...open.soft, ...(Math.round((Date.parse(day) - Date.parse('2026-01-01')) / 86_400_000) % 3 === 0 ? open.hard : [])].filter((id) => !world.questions.includes(id) && !world.spares.includes(id) && !open.due?.includes(id));
        const order = may.map((id) => ({ id, last: had.get(id) ?? '', by: Math.random() })).sort((a, b) => a.last.localeCompare(b.last) || a.by - b.by).map((x) => x.id);
        const made = await dailyChallengesService.guestCountrySet(game, country, world, order.slice(0, open.places + MORE), open.places);
        return made && { ...made, spares: world.spares };
      });
    }
  }
  if (wrote) await sql`DELETE FROM harness.guest_days WHERE day < ${day}::date - ${KEEP_DAYS}::integer`;
}

export const forgetTried = (): void => tried.clear();
export function startGuestDaysTimer(): void {
  if (timer) return;
  let working = false;
  timer = setInterval(() => {
    if (working) return;
    working = true;
    void makeGuestDays().catch((error) => logger.warn({ err: error }, 'The guests\' sets of the countries could not be looked after')).finally(() => { working = false; });
  }, EVERY_MS);
  timer.unref();
}
export function stopGuestDaysTimer(): void { if (timer) clearInterval(timer); timer = null; }
