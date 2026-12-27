import { sql } from '../../../db/index.js';
import { decideAuction2Bot } from '../../auction/v2/auction2.bot.js';
import { auction2ContentService } from '../../auction/v2/auction2-content.service.js';
import { applyBid, applyClockExpiry, applyOut, beginTournament, createAuction2Match, finishAuction2Match, openNextLotOrFinish } from '../../auction/v2/auction2.engine.js';
import type { Auction2CardPool, Auction2MatchState } from '../../auction/v2/auction2.types.js';
import { GGT_DAILY_GOAL_LIMIT } from '../../guess-the-goal/guess-the-goal.constants.js';
import { buildSnapshot, stripOptions } from '../../guess-the-goal/guess-the-goal.service.js';
import { buildTimings } from '../../guess-the-goal/guess-the-goal.timing.js';
import type { GoalChoreographyRow } from '../../guess-the-goal/guess-the-goal.types.js';
import { hostedGoalClip } from '../../guess-the-goal/guess-the-goal.video.js';
import { TRIAL_GAMES } from '../../harness/harness.answer-trial.games.js';
import { payloadFullyBilingual } from '../../weekend-league/wl-seeder.js';
import { famousFootballers } from '../daily-player.names.js';
import { pickSome, type GamePlayer, type Unit } from '../daily-player.sheet.js';
import { checkTexts } from '../daily-player.texts.js';
import { nameKey, typeRight, typeWrong, wrongFootballers } from '../daily-player.typing.js';
import { checkOptions } from './choice-daily.js';
import { checkMcq } from './classic-daily.js';
import { questionOf } from './typed-daily.js';

// ── Auction ──

const SEATS = 4;
/** One table of a person who never bids and three computer managers, until the cup is lifted. */
async function playAuction(packId: string, rand: () => number): Promise<{ state: Auction2MatchState; steps: number; cards: Auction2CardPool }> {
  let now = Date.parse('2026-01-01T12:00:00Z');
  let id = 0;
  const context = { now: () => new Date(now), random: rand, createId: (kind: string) => `${kind}-${id++}` };
  const matchId = `daily-player-${packId}`;
  const cards = await auction2ContentService.getPoolByCategoryId(packId, new Date(), matchId, SEATS);
  const managers = (cards.managers?.length ?? 0) >= SEATS;
  let state = createAuction2Match({
    matchId, humans: [{ userId: 'daily-player', displayName: 'Daily player' }], managers, silentAuction: true,
    bots: [0, 1, 2].map((i) => ({ displayName: `Manager ${i + 1}`, botProfile: { baseSkill: 0.5, consistency: 0.5, personalitySeed: i } as never })), context,
  });
  let steps = 0;
  for (; steps < 5_000 && state.phase !== 'finished'; steps += 1) {
    if (state.phase === 'tactics') { now += 1_000; state = beginTournament(state, context); continue; }
    if (state.phase === 'tournament') { now += 600_000; state = finishAuction2Match(state, context); continue; }
    if (state.phase !== 'bidding') { now += 5_000; state = openNextLotOrFinish(state, cards, context); continue; }
    const lot = state.currentLot!;
    const next = state.seats.map((seat) => ({ seat, said: decideAuction2Bot(state, seat.seatId) })).filter((x) => x.said.action !== 'wait')
      .sort((a, b) => (a.said as { delayMs: number }).delayMs - (b.said as { delayMs: number }).delayMs)[0];
    if (!next) { now = Math.max(now, lot.clockEndsAt ? Date.parse(lot.clockEndsAt) : now) + 1; state = applyClockExpiry(state, context); continue; }
    now += 200;
    state = next.said.action === 'bid' ? applyBid(state, next.seat.seatId, next.said.amount, context) : applyOut(state, next.seat.seatId, context);
  }
  return { state, steps, cards };
}

export const auction: GamePlayer = {
  id: 'auction', name: 'Auction', covers: ['auction'],
  async units(ctx): Promise<Unit[]> {
    const units: Unit[] = [{ day: null, id: 'rotation', async play(sheet) {
      const { from, entries } = await auction2ContentService.rankedRotation();
      sheet.check(entries.some((e) => e.playable), 'missing', 'the ranked packs', 'no pack can fill a table');
      sheet.check(from === 'packs', 'missing', 'the ranked packs', 'none can be played, so the old categories are dealt');
      for (const entry of entries) sheet.check(entry.playable, 'cannot_finish', `pack ${entry.title}`, `${entry.players} footballers do not fill a table`);
    } }];
    for (const { pack } of await auction2ContentService.listFriendlyPacks()) units.push({ day: null, id: `pack ${pack.slug}`, async play(sheet) {
      checkTexts(sheet, 'pack', { title: pack.title }, { names: new Set(['title']) });
      const { state, steps, cards } = await playAuction(pack.id, ctx.rand(`auction ${pack.slug}`));
      const footballers = (['GK', 'DEF', 'MID', 'FWD'] as const).flatMap((line) => cards[line] ?? []);
      for (const f of footballers) sheet.check(Boolean(f.name?.trim()) && typeof f.rating === 'number' && f.rating >= 40 && f.rating <= 99, 'bad_numbers', `footballer ${f.name || f.id}`, `rating ${String(f.rating)}`);
      const faceless = footballers.filter((f) => !f.imageUrl).length;
      if (faceless) sheet.note(`${faceless} footballers without a photo`);
      sheet.check(state.phase === 'finished', 'cannot_finish', 'the match', `it stopped in "${state.phase}" after ${steps} moves`);
      sheet.check(state.rankings?.length === SEATS, 'cannot_finish', 'the table', `${state.rankings?.length ?? 0} of ${SEATS} managers ranked`);
    } });
    return units;
  },
};

// ── Guess the Goal ──

export const guessTheGoal: GamePlayer = {
  id: 'guess-the-goal', name: 'Guess the Goal', covers: ['mini-guess-the-goal', 'guess-the-goal'],
  async units(ctx) {
    const goals = await sql<GoalChoreographyRow[]>`SELECT * FROM goal_choreographies WHERE status = 'published' ORDER BY created_at > now() - interval '3 days' DESC, md5(id::text || ${ctx.today}) LIMIT ${ctx.sample * 2}`;
    return [
      { day: null, id: 'stock', play: async (sheet) => { sheet.check(goals.length >= GGT_DAILY_GOAL_LIMIT, 'missing', 'goals', `${goals.length} published, ${GGT_DAILY_GOAL_LIMIT} are played a day`); } },
      ...goals.map((goal): Unit => ({ day: null, id: `goal ${goal.slug}`, async play(sheet) {
        const shown = buildSnapshot(goal);
        checkTexts(sheet, 'after the goal', { title: shown.title, fact: shown.fun_fact ?? undefined }, { names: new Set(['title']) });
        checkTexts(sheet, 'which goal', shown.options.map((o) => o.text));
        checkOptions(sheet, 'which goal', shown.options.map((o) => o.text));
        const right = shown.options.filter((o) => o.is_correct).length;
        sheet.check(right === 1, 'bad_numbers', 'which goal', `${right} options are marked right`);
        if (shown.bonus) checkMcq(sheet, 'bonus', shown.bonus.question as never, shown.bonus.options as never);
        const told = stripOptions(shown.options).some((o) => 'is_correct' in o);
        sheet.check(!told, 'bad_numbers', 'the options', 'they tell which one is right');
        const timings = buildTimings(shown.steps);
        sheet.check(shown.steps.some((s) => s.kind === 'shot') && timings.duration > 0, 'cannot_finish', 'the drawing', 'no shot in it');
        const out = [...shown.players.map((p) => p.at), ...shown.steps.map((s) => s.to)].filter(([x, y]) => !Number.isFinite(x) || !Number.isFinite(y));
        sheet.check(out.length === 0, 'bad_numbers', 'the drawing', `${out.length} places that are no place on the pitch`);
        const clip = hostedGoalClip(goal);
        if (!sheet.check(clip.video_url !== null, 'missing', 'the video', 'no video of ours to show after the goal')) return;
        sheet.check(clip.clip_start_s === null || clip.clip_end_s === null || clip.clip_start_s < clip.clip_end_s, 'bad_numbers', 'the video', `it ends (${clip.clip_end_s}) before it starts (${clip.clip_start_s})`);
      } })),
    ];
  },
};

// ── Monday show ──

type ShowPart = Record<string, unknown>;
const listOf = (value: unknown): Array<{ id?: unknown }> => (Array.isArray(value) ? value : []);
/** A question of the show that is not typed: what is wrong with it as it is stored for the players, or null. */
export function showQuestionFault(kind: string, payload: ShowPart, evaluation: ShowPart): string | null {
  if (!payloadFullyBilingual(payload.prompt ?? payload.stat_label, payload)) return 'a text is missing in English or Georgian';
  const right = evaluation.correct_id;
  if (kind === 'mcq' || kind === 'money_drop') {
    const ids = listOf(payload.options).map((o) => o.id);
    if (ids.length < 2 || new Set(ids).size !== ids.length) return `${ids.length} options, or two with one id`;
    return ids.includes(right) ? null : 'none of the options is the right one';
  }
  if (kind === 'true_false') return right === 'true' || right === 'false' ? null : 'neither true nor false is right';
  if (kind === 'put_in_order') {
    const order = Array.isArray(evaluation.order) ? evaluation.order : [];
    const ids = listOf(payload.items).map((i) => i.id);
    return ids.length > 1 && new Set(order).size === ids.length && order.length === ids.length && ids.every((id) => order.includes(id)) ? null : 'the right order is not an order of its items';
  }
  if (kind === 'higher_lower') return [evaluation.left_value, evaluation.right_value].every((v) => v !== null && v !== '' && Number.isFinite(Number(v))) ? null : 'a side has no number';
  return `the daily player does not know a question of the kind "${kind}"`;
}

export const mondayShow: GamePlayer = {
  id: 'monday-show', name: 'Monday show', covers: ['orshabatoba', 'weekend-league', 'monday-show'],
  async units(ctx) {
    const shows = await sql<Array<{ id: string; day: string; typed: number; questions: number }>>`
      SELECT t.id, (t.qualifier_starts_at AT TIME ZONE 'Asia/Tbilisi')::date::text AS day, count(q.question_id)::int AS questions, count(q.question_id) FILTER (WHERE q.kind IN ('career_path', 'who_am_i', 'sky_shot'))::int AS typed
        FROM wl_tournaments t LEFT JOIN wl_questions q ON q.tournament_id = t.id
       WHERE NOT t.is_test AND t.status NOT IN ('cancelled', 'voided', 'completed') AND t.qualifier_starts_at BETWEEN now() - interval '6 hours' AND now() + interval '3 days' GROUP BY t.id ORDER BY 1`;
    const game = TRIAL_GAMES.find((g) => g.id === 'monday-show')!;
    const coming = (await game.list({ from: ctx.today, limit: 300 })).filter((t) => shows.some((s) => s.day === t.day));
    const units: Unit[] = shows.map((s) => ({ day: s.day, id: 'show', play: async (sheet) => {
      if (!sheet.check(s.questions > 0, 'missing', 'the show', 'it starts within three days and has no questions')) return;
      const typed = coming.filter((c) => c.day === s.day).length;
      sheet.check(typed === s.typed, 'missing', 'the typed questions', `${s.typed} stored, ${typed} found to play`);
      const others = await sql<Array<{ id: string; kind: string; payload: ShowPart; evaluation: ShowPart }>>`
        SELECT question_id AS id, kind, payload, evaluation FROM wl_questions WHERE tournament_id = ${s.id} AND kind NOT IN ('career_path', 'who_am_i', 'sky_shot')`;
      for (const q of others) {
        const wrong = showQuestionFault(q.kind, q.payload, q.evaluation);
        sheet.check(wrong === null, 'bad_numbers', `${q.kind} ${q.id.slice(0, 8)}`, wrong ?? '');
      }
    } }));
    for (const item of coming) units.push({ day: item.day, id: `question ${item.id.slice(0, 8)}`, async play(sheet) {
      const { judge, answers } = await questionOf('monday-show', item.id);
      const rand = ctx.rand(item.id);
      const people = item.title.trim().split(' ').length < 5;
      for (const name of [...answers.slice(0, 1), ...pickSome(answers.slice(1), 2, rand)]) await typeRight(sheet, item.title, judge, { en: name }, { people: false });
      const rights = new Set(answers.map(nameKey));
      if (people) await typeWrong(sheet, item.title, judge, wrongFootballers([], famousFootballers().filter((f) => !rights.has(nameKey(f))), rand, 2), rights);
    } });
    return units;
  },
};

export const SOLO_AND_LIVE: readonly GamePlayer[] = [auction, guessTheGoal, mondayShow];
