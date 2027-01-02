import { sql } from '../../../db/index.js';
import { dailyChallengesRepo } from '../../daily-challenges/daily-challenges.repo.js';
import type { DailyChallengeType } from '../../daily-challenges/daily-challenges.types.js';
import { dailyChallengesService, passChainTrial } from '../../daily-challenges/daily-challenges.service.js';
import { questionPayloadSchema } from '../../questions/questions.schemas.js';
import { famousFootballers } from '../daily-player.names.js';
import type { GamePlayer, PlayContext, Sheet, Unit } from '../daily-player.sheet.js';
import { pickSome } from '../daily-player.sheet.js';
import { checkTexts, LOCALES, type Locale } from '../daily-player.texts.js';
import { nameKey, typeRight, typeWrong, wrongFootballers, type Right } from '../daily-player.typing.js';
import { utcDay } from '../../daily-challenges/guest-days.js';
import { guestSet } from '../../daily-challenges/guest-reserve.js';
import { countriesOn, guestsOn, isLocalDaily, readLocalSwitch, type LocalDaily } from '../../daily-challenges/local-questions.js';
import { checkOptions } from './choice-daily.js';
import { questionOf } from './typed-daily.js';

/**
 * The classic dailies draw their questions from the bank when a player opens them, another set for everybody. So two
 * things are played: whole sessions as the server deals them today, and questions of the bank picked by the day.
 */
const GUEST = '00000000-0000-4000-8000-000000000000';
type Localized = Partial<Record<Locale, string>> & { en: string };
type Rec = Record<string, unknown>;
interface Row { id: string; prompt: unknown; category: unknown; payload: Rec }

async function settingsOf(type: DailyChallengeType): Promise<{ categoryIds: string[] } | null> {
  const config = await dailyChallengesRepo.getConfig(type);
  return config?.is_active ? { categoryIds: ((config.settings as Rec | null)?.categoryIds as string[] | undefined) ?? [] } : null;
}

const bankRows = (type: string, categoryIds: string[], ctx: PlayContext) => sql<Row[]>`
  SELECT q.id, q.prompt, c.name AS category, qp.payload FROM questions q JOIN question_payloads qp ON qp.question_id = q.id JOIN categories c ON c.id = q.category_id
   WHERE q.type = ${type} AND q.status = 'published' AND q.visibility = 'public' AND c.is_active
     AND (${categoryIds.length === 0} OR q.category_id = ANY(${categoryIds}::uuid[]))
     AND (${type} <> 'missing_xi' OR qp.payload->'verified' IS NOT NULL)
     AND (${type} <> 'mcq_single' OR qp.payload->'image' IS NULL OR qp.payload->'image' = 'null'::jsonb)
   ORDER BY md5(q.id::text || ${ctx.today}) LIMIT ${ctx.sample}`;

interface Classic {
  id: string;
  name: string;
  covers: readonly string[];
  type: DailyChallengeType;
  /** The bank's own name of the question type; null when the game keeps its pieces elsewhere. */
  bank: string | null;
  /** Plays one whole session the server dealt in one language. */
  session(sheet: Sheet, session: Rec, locale: Locale): Promise<void> | void;
  /** Plays one question of the bank in every language. */
  question?(sheet: Sheet, row: Row, ctx: PlayContext): Promise<void> | void;
  more?(ctx: PlayContext): Promise<Unit[]>;
}

function classic(game: Classic): GamePlayer {
  return {
    id: game.id, name: game.name, covers: game.covers,
    async units(ctx): Promise<Unit[]> {
      const settings = await settingsOf(game.type);
      if (!settings) return [{ day: utcDay(new Date()), id: 'session', play: async (sheet) => { sheet.check(false, 'missing', 'the game', 'it is switched off in the settings'); } }];
      const others = pickSome(LOCALES.slice(1), 3, ctx.rand(`${game.id} languages`));
      const units: Unit[] = (['en', ...others] as Locale[]).map((locale) => {
        let dealt: Promise<Rec> | null = null;
        return {
          day: utcDay(new Date()), id: `session in ${locale}`,
          async play(sheet) {
            // The same session again on a second try: a new one would hide the fault.
            dealt ??= dailyChallengesService.getChallengeSession(GUEST, game.type, locale, { guest: true }) as Promise<unknown> as Promise<Rec>;
            const session = await dealt.catch((error: unknown) => { dealt = null; throw error; });
            await game.session(sheet, session, locale);
            sheet.playedIn.add(locale);
          },
        };
      });
      // Guests of a country have one set a day, the same for all of them. Who are on is asked as the server asks it.
      if (isLocalDaily(game.type)) {
        // The reader of the switches says nothing when it fails; here that would look like "no guests anywhere".
        const guests = await sql<Array<{ on: boolean }>>`SELECT value = 'true'::jsonb AS on FROM harness.policies WHERE key = 'local-content.guests'`.then(([row]) => row, (error: { code?: string }) => {
          // A login that may not look into HQ's tables: said in the report, and the game itself is played.
          if (error.code !== '42501') throw error;
          units.push({ day: utcDay(new Date()), id: 'guests', play: async (sheet) => { sheet.note("guests' sets not looked at: this login may not read HQ's switches"); } });
          return undefined;
        });
        if (guests?.on) await readLocalSwitch();
        if (guests?.on && !guestsOn()) units.push({ day: utcDay(new Date()), id: 'guests', play: async (sheet) => { sheet.check(false, 'broken', "the guests' sets", 'guests are switched on, and their sets cannot be read with this login'); } });
        for (const country of guests?.on && guestsOn() ? countriesOn() : []) {
          if ((guestSet(utcDay(new Date()), game.type, country)?.open ?? 0) === 0) continue;
          const locale = pickSome(LOCALES, 1, ctx.rand(`${game.id} guests of ${country}`))[0]!;
          units.push({ day: utcDay(new Date()), id: `guests of ${country}`, async play(sheet) {
            const session = await dailyChallengesService.getGuestCountrySession(country, game.type as LocalDaily, locale) as unknown as Rec;
            await game.session(sheet, session, locale);
            sheet.playedIn.add(locale);
          } });
        }
      }
      if (game.bank && game.question) {
        const rows = await bankRows(game.bank, settings.categoryIds, ctx);
        if (!rows.length) units.push({ day: null, id: 'bank', play: async (sheet) => { sheet.check(false, 'missing', 'the bank', 'no published question of this kind'); } });
        for (const row of rows) units.push({ day: null, id: `question ${row.id.slice(0, 8)}`, async play(sheet) {
          const read = questionPayloadSchema.safeParse(row.payload);
          if (!sheet.check(read.success, 'broken', 'the question', () => `the game cannot read it: ${read.error?.issues[0]?.message}`)) return;
          checkTexts(sheet, 'category', localized(row.category), { names: new Set(['']) });
          await game.question!(sheet, { ...row, payload: read.data as unknown as Rec }, ctx);
        } });
      }
      return [...units, ...await (game.more?.(ctx) ?? [])];
    },
  };
}

/** A stored prompt may be a text of its own, or JSON written as a text. */
export function localized(value: unknown): Localized | null {
  let v = value;
  if (typeof v === 'string' && v.trim().startsWith('{')) { try { v = JSON.parse(v); } catch { /* a text that starts with a brace */ } }
  if (typeof v === 'string') return { en: v };
  return typeof v === 'object' && v !== null && typeof (v as Rec).en === 'string' ? (v as Localized) : null;
}
const list = (v: unknown): Rec[] => (Array.isArray(v) ? (v as Rec[]) : []);
/** The answer of a question with one answer, and two who are not it. */
async function playAnswer(sheet: Sheet, piece: string, game: string, id: string, display: Localized, ctx: PlayContext, people = true): Promise<void> {
  const { judge, answers } = await questionOf(game, id);
  const right: Right = { en: display.en, names: display };
  await typeRight(sheet, piece, judge, right, { people });
  if (!people) return;
  const rights = new Set(answers.map(nameKey));
  await typeWrong(sheet, piece, judge, wrongFootballers([right], famousFootballers().filter((f) => !rights.has(nameKey(f))), ctx.rand(id), 1), rights);
}
const enough = (sheet: Sheet, items: unknown[], wanted: unknown, what: string) => sheet.check(items.length > 0 && (typeof wanted !== 'number' || items.length === wanted), 'cannot_finish', what, `${items.length} dealt, ${String(wanted)} wanted`);
const filled = (sheet: Sheet, piece: string, ...texts: unknown[]) => sheet.check(texts.every((t) => typeof t === 'string' && t.trim() !== '' && !/^(Question|Option|Answer|Club|Player|Team|Match|Countdown|Stat)$/.test(t)), 'text_missing', piece, () => JSON.stringify(texts));

export const inRange = (sheet: Sheet, piece: string, q: { value: number; min: number; max: number; step: number }) =>
  sheet.check(q.min <= q.value && q.value <= q.max && q.min < q.max && q.step > 0 && q.step <= q.max - q.min, 'bad_numbers', piece, `the answer ${q.value} on a line from ${q.min} to ${q.max}, step ${q.step}`);

const moneyDrop = classic({
  id: 'money-drop', name: 'Money Drop', covers: ['daily-moneyDrop', 'money-drop', 'moneyDrop'], type: 'moneyDrop', bank: 'mcq_single',
  session(sheet, session, locale) {
    const questions = list(session.questions);
    enough(sheet, questions, session.questionCount, `the session in ${locale}`);
    for (const [i, q] of questions.entries()) {
      const options = q.options as string[];
      filled(sheet, `question ${i + 1} (${String(q.id).slice(0, 8)}) in ${locale}`, q.prompt, ...options);
      sheet.check(typeof options[q.correctAnswerIndex as number] === 'string', 'cannot_finish', `question ${i + 1} (${String(q.id).slice(0, 8)})`, 'no option is the right one');
      sheet.check(new Set(options.map((o) => o.trim().toLowerCase())).size === 4, 'bad_numbers', `question ${i + 1} (${String(q.id).slice(0, 8)}) in ${locale}: two options read the same`, () => options.join(' / '));
    }
  },
  question(sheet, row) {
    checkMcq(sheet, 'question', localized(row.prompt), list(row.payload.options) as unknown as McqOption[]);
  },
  // Two answers translated with the same words cannot be told apart, and only one of them is right. A sample misses it, so
  // every question is looked at: in the database, a sixteenth of them at a time.
  more: async () => [{
    day: null, id: 'every question',
    async play(sheet) {
      for (const page of '0123456789abcdef') {
        const rows = await sql<Array<{ id: string; locale: Locale; text: string; answers: string[] }>>`
          SELECT q.id, l.key AS locale, btrim(l.value #>> '{}') AS text, array_agg(o->'text'->>'en' ORDER BY o->'text'->>'en') AS answers
            FROM questions q JOIN question_payloads p ON p.question_id = q.id
            CROSS JOIN LATERAL jsonb_array_elements(CASE jsonb_typeof(p.payload->'options') WHEN 'array' THEN p.payload->'options' ELSE '[]'::jsonb END) o
            CROSS JOIN LATERAL jsonb_each(CASE jsonb_typeof(o->'text') WHEN 'object' THEN o->'text' ELSE '{}'::jsonb END) l
           WHERE q.type = 'mcq_single' AND q.status = 'published' AND q.id >= ${`${page}0000000-0000-0000-0000-000000000000`}::uuid AND q.id <= ${`${page}fffffff-ffff-ffff-ffff-ffffffffffff`}::uuid
             AND btrim(l.value #>> '{}') <> ''
           GROUP BY q.id, l.key, btrim(l.value #>> '{}') HAVING count(*) > 1 ORDER BY q.id, l.key`;
        sheet.ok();
        for (const r of rows) sheet.check(false, 'bad_numbers', `question ${r.id.slice(0, 8)}: "${r.answers.join('" and "')}" read the same`, `"${r.text}" in ${r.locale}`);
      }
    },
  }],
});

export interface McqOption { text: Localized; is_correct: boolean }
export function checkMcq(sheet: Sheet, piece: string, prompt: Localized | null, options: readonly McqOption[]): void {
  sheet.check(prompt !== null, 'text_missing', piece, 'there is no question text');
  if (prompt) checkTexts(sheet, piece, { question: prompt, options: options.map((o) => o.text) });
  sheet.check(options.filter((o) => o.is_correct).length === 1, 'bad_numbers', `${piece}: "${prompt?.en ?? ''}"`, `${options.filter((o) => o.is_correct).length} options are marked right`);
  checkOptions(sheet, `${piece}: "${prompt?.en ?? ''}"`, options.map((o) => o.text));
}

const statSniper = classic({
  id: 'stat-sniper', name: 'Aproximado', covers: ['daily-statSniper', 'aproximado', 'stat-sniper', 'statSniper'], type: 'statSniper', bank: 'stat_sniper',
  session(sheet, session, locale) {
    const questions = list(session.questions);
    enough(sheet, questions, session.questionCount, `the session in ${locale}`);
    for (const [i, q] of questions.entries()) {
      filled(sheet, `question ${i + 1} (${String(q.id).slice(0, 8)}) in ${locale}`, q.prompt);
      inRange(sheet, `question ${i + 1} (${String(q.id).slice(0, 8)}): ${String(q.prompt)}`, q as never);
    }
  },
  question(sheet, row) {
    checkTexts(sheet, 'question', { prompt: row.payload.prompt, unit: row.payload.unit }, { names: new Set(['unit']) });
    inRange(sheet, `the numbers of "${localized(row.payload.prompt)?.en}"`, row.payload as never);
  },
});

const countdown = classic({
  id: 'countdown', name: 'Countdown', covers: ['daily-countdown', 'countdown'], type: 'countdown', bank: 'countdown_list',
  session(sheet, session, locale) {
    const rounds = list(session.rounds);
    enough(sheet, rounds, session.roundCount, `the session in ${locale}`);
    for (const [i, r] of rounds.entries()) {
      const groups = list(r.answerGroups);
      filled(sheet, `round ${i + 1} (${String(r.id).slice(0, 8)}) in ${locale}`, r.prompt, ...groups.map((g) => g.display));
      sheet.check(groups.length > 0, 'cannot_finish', `round ${i + 1} (${String(r.id).slice(0, 8)})`, 'no answers');
    }
  },
  async question(sheet, row, ctx) {
    const groups = list(row.payload.answer_groups) as unknown as Array<{ id: string; display: Localized }>;
    checkTexts(sheet, 'list', { prompt: row.payload.prompt, answers: groups.map((g) => g.display) }, { names: new Set(['answers']) });
    const title = localized(row.payload.prompt)?.en ?? '';
    const { judge } = await questionOf('countdown', `${row.id}:list`);
    for (const g of pickSome(groups, 4, ctx.rand(row.id))) {
      const said = await judge(g.display.en);
      // The list must read its own answer as that very answer, not as a neighbour with a similar name.
      sheet.check(said.verdict === 'accepted' && nameKey(said.means ?? '') === nameKey(g.display.en), 'refused', `"${title}": ${g.display.en}`, () => `${said.verdict}, read as ${said.means}`);
      for (const locale of LOCALES) {
        const name = g.display[locale];
        if (!name || name === g.display.en) continue;
        const there = await judge(name);
        sheet.check(there.verdict === 'accepted' && nameKey(there.means ?? '') === nameKey(g.display.en), 'refused', `"${title}": ${g.display.en} in ${locale}`, () => `typed "${name}": ${there.verdict}, read as ${there.means}`);
      }
    }
  },
});

const careerPath = classic({
  id: 'career-path', name: 'Career Path', covers: ['daily-careerPath', 'career-path', 'careerPath'], type: 'careerPath', bank: 'career_path',
  session(sheet, session, locale) {
    const questions = list(session.questions);
    enough(sheet, questions, session.questionCount, `the session in ${locale}`);
    for (const [i, q] of questions.entries()) filled(sheet, `question ${i + 1} (${String(q.id).slice(0, 8)}) in ${locale}`, q.prompt, q.displayAnswer, ...(q.clubs as string[]));
  },
  async question(sheet, row, ctx) {
    const answer = localized(row.payload.display_answer)!;
    checkTexts(sheet, `career of ${answer.en}`, { clubs: row.payload.clubs, answer }, { names: new Set(['clubs', 'answer']) });
    await playAnswer(sheet, 'career', 'career-path', `${row.id}:answer`, answer, ctx);
  },
});

const missingXi = classic({
  id: 'missing-xi', name: 'Missing XI', covers: ['lab-missing-xi', 'missing-xi', 'missingXi'], type: 'missingXi', bank: 'missing_xi',
  session(sheet, session, locale) {
    const squads = list(session.squads);
    enough(sheet, squads, session.squadCount, `the session in ${locale}`);
    for (const [i, s] of squads.entries()) {
      const slots = list(s.slots);
      filled(sheet, `line-up ${i + 1} (${String(s.id).slice(0, 8)}) in ${locale}`, s.team, s.opponent, s.matchLabel, ...slots.map((x) => x.name));
      sheet.check(slots.length === 11 && slots.filter((x) => x.position === 'GK').length === 1, 'bad_numbers', `line-up ${i + 1} (${String(s.id).slice(0, 8)})`, `${slots.length} men, ${slots.filter((x) => x.position === 'GK').length} goalkeepers`);
    }
  },
  async question(sheet, row, ctx) {
    const slots = list(row.payload.slots) as unknown as Array<{ id: string; name: Localized }>;
    checkTexts(sheet, `${localized(row.payload.team)?.en} against ${localized(row.payload.opponent)?.en}`, { match: row.payload.match_label, team: row.payload.team, opponent: row.payload.opponent, name: slots.map((s) => s.name) }, { names: new Set(['team', 'opponent', 'name', 'match']) });
    for (const slot of pickSome(slots, 3, ctx.rand(row.id))) await playAnswer(sheet, 'line-up', 'missing-xi', `${row.id}:${slot.id}`, slot.name, ctx);
  },
});

const passChain = classic({
  id: 'pass-chain', name: 'Pass Chain', covers: ['daily-passChain', 'pass-chain', 'passChain'], type: 'passChain', bank: null,
  async session(sheet, session, locale) {
    interface P { id: string; name: string; clubs: string[] }
    const puzzles = list(session.puzzles) as unknown as Array<{ id: string; par: number; start: P; target: P; solution: Array<{ player: P; via: string }> }>;
    enough(sheet, puzzles, session.puzzleCount, `the session in ${locale}`);
    for (const p of puzzles) {
      const piece = `${p.start.name} to ${p.target.name}`;
      filled(sheet, `${piece} in ${locale}`, p.start.name, p.target.name, ...p.start.clubs, ...p.target.clubs);
      let from = p.start.id;
      const chain: string[] = [];
      let reached = false;
      for (const step of p.solution) {
        if (step.player.id === p.target.id) break;
        const said = await dailyChallengesService.judgePassChainLink({ puzzleId: p.id, fromPlayerId: from, targetPlayerId: p.target.id, chain, text: step.player.name }, locale);
        sheet.check(said.status === 'linked' && said.player?.id === step.player.id, 'refused', `${piece}: ${step.player.name}, playing in ${locale}`, () => `${said.status}${said.player ? `, read as ${said.player.name}` : ''}`);
        chain.push(step.player.id);
        from = step.player.id;
        reached = said.reachesTarget;
      }
      sheet.check(reached, 'cannot_finish', `${piece} in ${locale}`, `the stored way (${p.solution.map((s) => s.player.name).join(', ')}) does not reach the end`);
      sheet.check(p.par === p.solution.length || p.par === p.solution.length + 1, 'bad_numbers', `${piece}: length`, `par ${p.par}, the stored way has ${p.solution.length} steps`);
      // Somebody without a link to him must be refused.
      const [wrong] = wrongFootballers([], famousFootballers(), () => 0.5, 1);
      if (wrong) {
        const said = await dailyChallengesService.judgePassChainLink({ puzzleId: p.id, fromPlayerId: p.start.id, targetPlayerId: p.target.id, chain: [], text: wrong.name }, locale);
        sheet.check(said.status !== 'linked' || (await linkedNames(p.start.id)).has(nameKey(wrong.name)), 'wrong_accepted', `${piece}: ${wrong.name}`, `linked through ${said.viaClub}, though they share nothing`);
      }
    }
  },
});
const linkedNames = async (playerId: string): Promise<Set<string>> => new Set((await passChainTrial.linked(playerId)).map(nameKey));

const cardDetective: GamePlayer = {
  id: 'card-detective', name: 'Card Detective', covers: ['daily-cardDetective', 'card-detective', 'cardDetective'],
  async units(ctx) {
    const day = new Date().toISOString().slice(0, 10);
    const set = await dailyChallengesRepo.getDailyCardDetectiveSet(day);
    const rows = await sql<Array<{ id: string; name: string; name_ka: string | null; accepted: string[]; overall: number; position: string; nation: string; league: string; club: string; today: boolean }>>`
      SELECT id, name, name_ka, accepted, overall, position, nation, league, club, id = ANY(${set?.card_ids ?? []}::uuid[]) AS today FROM fifa_cards WHERE is_active
       ORDER BY id = ANY(${set?.card_ids ?? []}::uuid[]) DESC, md5(id::text || ${ctx.today}) LIMIT ${ctx.sample + (set?.card_ids.length ?? 0)}`;
    // The set of a day is drawn when its first player comes: before that there is nothing to look at but the cards.
    const units: Unit[] = [{ day, id: 'day', play: async (sheet) => {
      if (!set) { sheet.note('the cards of the day are not drawn yet'); sheet.check(rows.length > 0, 'missing', 'cards', 'there is no card to draw'); return; }
      sheet.check(rows.filter((r) => r.today).length === set.card_ids.length, 'missing', 'the cards of the day', () => `${set.card_ids.length} drawn, ${rows.filter((r) => r.today).length} of them can be shown`);
    } }];
    for (const card of rows) units.push({ day: card.today ? day : null, id: `card ${card.id.slice(0, 8)}`, async play(sheet) {
      const own = (script: RegExp) => card.accepted.find((a) => script.test(a) && a.includes(' ')) ?? null;
      filled(sheet, card.name, card.name, card.position, card.nation, card.league, card.club);
      sheet.check(card.overall >= 40 && card.overall <= 99, 'bad_numbers', `${card.name}: rating`, String(card.overall));
      await playAnswer(sheet, 'card', 'card-detective', card.id, { en: card.name, ...(card.name_ka ? { ka: card.name_ka } : {}), ...(own(/\p{Script=Cyrillic}/u) ? { ru: own(/\p{Script=Cyrillic}/u)! } : {}), ...(own(/\p{Script=Greek}/u) ? { el: own(/\p{Script=Greek}/u)! } : {}) }, ctx);
    } });
    return units;
  },
};

export const CLASSIC_DAILIES: readonly GamePlayer[] = [moneyDrop, statSniper, countdown, careerPath, missingXi, passChain, cardDetective];
