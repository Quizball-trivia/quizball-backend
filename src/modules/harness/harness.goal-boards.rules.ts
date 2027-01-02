import { createHash } from 'node:crypto';
import { z } from 'zod';
import { choreographyContentSchema } from '../guess-the-goal/guess-the-goal.schemas.js';
import { STRIKES } from '../guess-the-goal/guess-the-goal.types.js';
import { brokenNote, brokenTexts } from '../questions/broken-words.js';
import { ROOM_LOCALES } from '../room/room.types.js';
import type { ShelfItem } from './harness.game-shelves.js';
import { bytesNamed, clipSha } from './harness.goal-clip.js';
import { gate, samePlay, troubleIn, type GateWord } from './harness.goal-gate.js';

// The Goal maker, without its database: what a goal goes through (drawn from its clip → compared with the clip → its
// texts checked → a person looks, or the gate when it is on), what each step is asked, and what an answer means.

type J = Record<string, unknown>;
const obj = (v: unknown): J => (v && typeof v === 'object' && !Array.isArray(v) ? (v as J) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
const en = (v: unknown): string => str(obj(v).en);

/** The last two only with the gate: a second reader of the clip, and a second look at the finished animation beside it. */
export const GOAL_STEPS = ['draw', 'check', 'facts', 'read', 'look'] as const;
export type GoalStep = (typeof GOAL_STEPS)[number];
export type GoalState = GoalStep | 'waiting' | 'live' | 'refused' | 'no_clip' | 'dropped' | 'undone';
export const GOAL_AGENT: Readonly<Record<GoalStep, string>> = { draw: 'goal-analyst', check: 'goal-checker', facts: 'fact-checker', read: 'goal-reader', look: 'goal-looker' };
/** Drawn this often at most before it is given up; a job that brought no answer is asked this often. */
const MOST = { rounds: 3, lost: 3 };
/** So often a drawing goes back to the one who drew it because others saw the clip differently. How many goals a day begin with it is in the database (harness.goal_calls_most). */
export const REPAIRS = 3;
/** Which gate this is. The database takes a goal from no other one (harness.goal_gate_version), by itself or by hand: an older server cannot put one in. */
export const GATE_VERSION = 3;
/** `said.hand` when it is only for what the clip shows that a person decides; true when a person had it in hand before. */
export const BY_CLIP = 'clip';
/** Whose name stands beside a goal that no person put in. */
export const GATE = 'Goal gate';

/** The goal as the game stores it. */
export interface Goal {
  id: string; slug: string; status: string; difficulty: string; title: unknown; options: unknown; fun_fact: unknown; bonus: unknown;
  players: unknown; steps: unknown; scorer: string; match_label: string; year: number; goal_ordinal: number; schema_version: number;
  video_url: string | null; mirrored_url: string | null; clip_start_s: number | null; clip_end_s: number | null;
  copied_from?: string | null;
}
/** A board may stand on a copy of the goal's clip, under a name of its own (`from`: the address it was copied from). Players get the copy only with the board. */
type OnClip = { clip: string; said: unknown };
const from = (row: OnClip): string => str(obj(row.said).from);
/** Pure: whether the goal still has the clip this board is about. */
export const sameClip = (goal: Pick<Goal, 'mirrored_url'>, row: OnClip): boolean => goal.mirrored_url !== null && (goal.mirrored_url === row.clip || goal.mirrored_url === from(row));
/** Pure: the goal as players would get it with this board. */
export const withClipOf = (goal: Goal, row: OnClip): Goal => (sameClip(goal, row) ? { ...goal, mirrored_url: row.clip, copied_from: bytesNamed(from(row)) ? from(row) : null } : goal);

const point = z.tuple([z.number(), z.number()]);
const player = z.object({ id: z.string().min(1).max(32), team: z.enum(['attack', 'defense', 'keeper']), at: point });
const step = z.object({ kind: z.enum(['pass', 'carry', 'run', 'shot']), player: z.string().min(1).max(32), to: point, via: point.optional(), loft: z.number().optional(), strike: z.enum(STRIKES).optional(), withPrev: z.boolean().optional(), duration: z.number().positive() });
/** The board at the pace of the game, and where in the clip it begins and ends. The worker makes both from one drawing. */
export const drawnSchema = z.object({
  players: z.array(player).min(2).max(22), steps: z.array(step).min(2).max(60),
  /** Seconds of the clip. */
  start: z.number().min(0), goal: z.number().positive(),
  /** How much slower than life the board plays. */
  pace: z.number().min(1).max(12),
}).refine((g) => g.goal > g.start, { message: 'the goal comes before the start' });
export type DrawnGoal = z.infer<typeof drawnSchema>;

/** Pure: the goal with this drawing in it, as the game would take it, and what is wrong with that. */
export function fitted(goal: Goal, drawn: DrawnGoal): { players: J[]; steps: J[]; faults: string[] } {
  const players = drawn.players as unknown as J[];
  const steps = drawn.steps as unknown as J[];
  const read = choreographyContentSchema.safeParse({
    slug: goal.slug, difficulty: goal.difficulty, title: goal.title, options: goal.options, fun_fact: goal.fun_fact ?? null, bonus: goal.bonus ?? null, players, steps,
    scorer: goal.scorer, match_label: goal.match_label, year: goal.year, goal_ordinal: goal.goal_ordinal, schema_version: goal.schema_version,
    video_url: goal.video_url, clip_start_s: goal.clip_start_s, clip_end_s: goal.clip_end_s,
  });
  return { players, steps, faults: read.success ? [] : read.error.issues.map((i) => i.message).slice(0, 6) };
}

/** A board the game takes, so that whatever it still says is about the goal itself. */
const PLAIN: DrawnGoal = {
  players: [{ id: 'a', team: 'attack', at: [34, 80] }, { id: 'k', team: 'keeper', at: [34, 104] }],
  steps: [{ kind: 'carry', player: 'a', to: [34, 90], duration: 2 }, { kind: 'shot', player: 'a', to: [34, 105], duration: 1.5 }], start: 0, goal: 2, pace: 1.6,
};
/** Pure: what the game would say against this goal whatever is drawn. Such a goal is not drawn: no drawing puts it right. */
export const ownFaults = (goal: Goal): string[] => fitted(goal, PLAIN).faults;

/** Pure: the languages in which something of this goal is missing. */
export function languagesMissing(goal: Pick<Goal, 'title' | 'options' | 'fun_fact' | 'bonus'>): string[] {
  const bonus = obj(goal.bonus);
  const texts = [goal.title, ...arr(goal.options).map((o) => obj(o).text), ...(goal.fun_fact ? [goal.fun_fact] : []), ...(goal.bonus ? [bonus.question, ...arr(bonus.options).map((o) => obj(o).text)] : [])];
  return ROOM_LOCALES.filter((l) => texts.some((t) => !str(obj(t)[l])));
}

/** Pure: the texts of this goal with a broken word in them. Not a fault of the drawing: drawing it again mends no text. */
export const brokenIn = (goal: Pick<Goal, 'title' | 'options' | 'fun_fact' | 'bonus'>): string[] =>
  brokenTexts({ title: goal.title, options: goal.options, fun_fact: goal.fun_fact, bonus: goal.bonus }).map((t) => `${t.path}: ${brokenNote(t.words)}`);

const rightOption = (options: unknown): string => en(obj(arr(options).map(obj).find((o) => o.is_correct === true)).text);
/** Pure: what has to be true for the goal's texts to be right. `about` says what goes when it is not: the whole goal, or only that line. */
export function goalClaims(goal: Goal): Array<{ about: 'goal' | 'fun_fact' | 'bonus'; text: string; must: string[][]; need: number }> {
  const surname = goal.scorer.split(/\s+/).pop()!;
  const must = [[goal.scorer, ...(surname.length >= 4 ? [surname] : [])]];
  const nth = goal.goal_ordinal > 1 ? ` This is his goal number ${goal.goal_ordinal} of that match.` : '';
  return [
    { about: 'goal', must, need: 1, text: `${goal.scorer} scored in ${goal.match_label} (${goal.year}).${nth} The game calls this goal: “${en(goal.title)}”.` },
    ...(en(goal.fun_fact) ? [{ about: 'fun_fact' as const, must, need: 1, text: `Every part of this is true: “${en(goal.fun_fact)}”` }] : []),
    ...(goal.bonus ? [{ about: 'bonus' as const, must, need: 1, text: `Asked “${en(obj(goal.bonus).question)}” about this goal, the one right answer is “${rightOption(obj(goal.bonus).options)}”, and none of these is right: ${arr(obj(goal.bonus).options).map(obj).filter((o) => o.is_correct !== true).map((o) => `“${en(o.text)}”`).join(', ')}.` }] : []),
  ];
}

/** Pure: the words the fact check stands on; other words are checked again. */
export const claimTexts = (goal: Goal): string[] => goalClaims(goal).map((c) => c.text);
export const sameWords = (goal: Goal, checked: unknown): boolean => JSON.stringify(claimTexts(goal)) === JSON.stringify(checked ?? null);

/** A goal on its way. */
export interface GoalRow { id: string; state: GoalStep; board: J | null; game: J | null; said: J; rounds: number; lost: number }
export interface GoalMove { state: GoalState; board: J | null; game: J | null; said: J; rounds: number; lost: number; reason: string }

/** Pure: what the agent of a step gets. */
export function goalInput(row: GoalRow, goal: Goal): J {
  // Goal number 1 is what a goal gets when nobody said which one it was, so only a higher number is told.
  const facts = {
    scorer: goal.scorer, match: goal.match_label, year: goal.year, title: en(goal.title), ...(goal.goal_ordinal > 1 ? { goal_number_of_the_scorer_in_the_match: goal.goal_ordinal } : {}),
    ...(en(goal.fun_fact) ? { our_text_about_it: en(goal.fun_fact) } : {}),
  };
  if (row.state === 'facts') return { board: row.id, items: [{ id: row.id, question: en(goal.title), claims: goalClaims(goal) }] };
  const clip = { board: row.id, clip: goal.mirrored_url, facts };
  // Not the goal and not the drawing: only which seconds to look at, and whose make may not answer.
  const drew = str(obj(row.said.draw).model);
  const other = drew ? { not_by: drew } : {};
  if (row.state === 'read') return { board: row.id, clip: goal.mirrored_url, start: obj(row.board).build_start_s ?? null, goal: obj(row.board).goal_s ?? null, ...other };
  // The goal is not named, and nobody says that all is thought to be well.
  if (row.state === 'look') return { board: row.id, clip: goal.mirrored_url, animation: row.game, of: stampOf('look', { clip: goal.mirrored_url, animation: row.game }), ...other };
  if (row.state === 'check') return { ...clip, drawn: row.board };
  const fixes = arr(row.said.fixes);
  return { ...clip, ...(fixes.length ? { fixes, ...(row.board ? { before: row.board } : {}) } : {}) };
}

const list = (v: unknown, most = 12): string[] => arr(v).map(str).filter(Boolean).map((t) => t.slice(0, 400)).slice(0, most);
const MAKES: Readonly<Record<string, string>> = { claude: 'claude', gpt: 'codex' };
/** Whose model gave this answer; null when nobody wrote it down, we do not know the name, or it did not run where that make runs (`provider`, from its run). */
const makeOf = (answer: unknown): string | null => {
  const { model, provider } = obj(answer);
  const make = Object.keys(MAKES).find((m) => str(model).startsWith(`${m}-`));
  return make && (provider === undefined || provider === MAKES[make]) ? make : null;
};
/** Pure: whether this step was done on the very file of the clip that players get. */
const sawClip = (step: GoalStep, said: J, clip: string | null): boolean => { const file = clipSha(clip); return file !== null && obj(said[step]).file === file; };
type Cut = Pick<Goal, 'clip_start_s' | 'clip_end_s'>;
/** Pure: whether the part of the clip that players get after their answer has the whole goal in it, from the first move until the ball is in. */
export function wholeGoalPlayed(goal: Cut, game: unknown): boolean {
  const drawn = drawnSchema.safeParse(game);
  return drawn.success && (goal.clip_start_s ?? 0) <= drawn.data.start && (goal.clip_end_s ?? Infinity) >= drawn.data.goal;
}
/** Pure: which part of the clip players get, and where in it the goal is. */
export function playedPart(goal: Cut, game: unknown): string {
  const drawn = drawnSchema.safeParse(game);
  if (!drawn.success) return '';
  const part = `Players see the video from ${goal.clip_start_s ?? 0} s to ${goal.clip_end_s == null ? 'its end' : `${goal.clip_end_s} s`}; the goal goes from ${drawn.data.start.toFixed(1)} s to ${drawn.data.goal.toFixed(1)} s`;
  return wholeGoalPlayed(goal, game) ? `${part}.` : `${part}, so they would not see all of it. Put its start and end right first.`;
}
/** Pure: whether players get to see what the reader saw: the same clip, with the whole stretch in it. */
const clipShown = (goal: Goal, game: unknown): boolean => clipSha(goal.mirrored_url) !== null && wholeGoalPlayed(goal, game);
const sorted = (v: unknown): unknown => (Array.isArray(v) ? v.map(sorted) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => [k, sorted(x)])) : v);
/** What an agent judged, out of what its job says; for a drawing, what it drew from which clip. */
const JUDGED: Readonly<Record<GoalStep, (input: J) => unknown>> = {
  draw: (i) => [i.clip, i.board, i.game], check: (i) => [i.clip, i.drawn, i.facts], facts: (i) => arr(obj(arr(i.items)[0]).claims).map((c) => obj(c).text),
  read: (i) => [i.clip, i.start, i.goal], look: (i) => [i.clip, i.animation],
};
/** Pure: stands for exactly what an answer is about. It is kept with the answer (`of`), and the gate works it out afresh from what players would get. */
export const stampOf = (step: GoalStep, input: J): string => createHash('sha256').update(JSON.stringify([step, sorted(JUDGED[step](input))])).digest('hex');
/** Pure: the stamp an answer of this step has to carry to be about the goal as it is now. */
const stampNow = (step: GoalStep, row: Pick<GoalRow, 'board' | 'game' | 'said'>, goal: Goal): string =>
  stampOf(step, step === 'draw' ? { clip: goal.mirrored_url, board: row.board, game: row.game } : goalInput({ ...row, id: '', state: step, rounds: 0, lost: 0 }, goal));
/** Pure: whether what this step said is about this very drawing, these texts and this clip. */
const stands = (step: GoalStep, row: Pick<GoalRow, 'board' | 'game' | 'said'>, goal: Goal): boolean => obj(row.said[step]).of === stampNow(step, row, goal);
/** Pure: whether the second reader said it of these seconds of this clip, and was asked for all we ask today. A reading from before is done again. */
const readStands = (row: Pick<GoalRow, 'board' | 'game' | 'said'>, goal: Goal): boolean => {
  const read = obj(row.said.read);
  return stands('read', row, goal) && sawClip('read', row.said, goal.mirrored_url) && (read.followed === false || (read.off_ball !== undefined && read.sides !== undefined));
};
/** What a checker says of the clip itself, when that is not only “nothing”. */
const clipFault = (check: unknown): string => troubleIn(str(obj(check).footage_problems));
/** What a checker wants changed, or the small things he only noted, in words. */
const fixesOf = (check: unknown, of: 'fixes' | 'notes' = 'fixes'): string[] => arr(obj(check)[of]).map(obj).map((f) => [f.row_s === undefined ? '' : `At ${String(f.row_s)} s:`, str(f.problem), str(f.fix)].filter(Boolean).join(' ')).filter(Boolean).slice(0, 12);
/** Pure: whether the drawing was compared with this file of the clip and nothing at all was found. Who says “it passes” and names something to change has not passed it. */
const compared = (row: Pick<GoalRow, 'board' | 'game' | 'said'>, goal: Goal): boolean =>
  obj(row.said.check).pass === true && JSON.stringify(obj(row.said.check).fixes) === '[]' && typeof obj(row.said.check).footage_problems === 'string' && !clipFault(row.said.check) && stands('check', row, goal) && sawClip('check', row.said, goal.mirrored_url);
/** Pure: the proof the gate still wants before anybody is asked for the last look. Whatever was said of another drawing, other words or another clip is asked again. Nobody is asked about a drawing the gate cannot take: whose it is and from which file has to be known. */
export function owed(row: Pick<GoalRow, 'board' | 'game' | 'said'>, goal: Goal): 'check' | 'read' | null {
  if (!makeOf(row.said.draw) || !sawClip('draw', row.said, goal.mirrored_url)) return null;
  return !compared(row, goal) ? 'check' : readStands(row, goal) ? null : 'read';
}
/** Pure: an older drawing without a stamp. It and the name of who drew it were always written together. */
export const drawStamp = (row: Pick<GoalRow, 'board' | 'game' | 'said'>, goal: Goal): J => (row.said.draw && !obj(row.said.draw).of ? { draw: { ...obj(row.said.draw), of: stampNow('draw', row, goal) } } : {});
/** Pure: whether nobody answered this step for exactly this before, as often as it is asked. */
export const askedInVain = (step: GoalStep, row: Pick<GoalRow, 'board' | 'game' | 'said'>, goal: Goal): boolean => obj(row.said.tried)[step] === stampNow(step, row, goal);
const differencesSchema = z.array(z.object({ s: z.number().nullish(), what: z.string().trim().min(1), noticed: z.boolean() })).max(40);
const lookSchema = z.object({ of: z.string(), seen: z.literal(true), differences: differencesSchema });
const told = (d: z.infer<typeof differencesSchema>[number]) => `${d.s == null ? '' : `at ${d.s.toFixed(1)} s, `}${d.what}`;
/** Pure: what the second look at the finished animation says against it. `need`: nobody has looked at this animation yet. */
function looked(row: Pick<GoalRow, 'game' | 'said'>, goal: Goal): { need: boolean; faults: string[] } {
  const look = obj(row.said.look);
  if (!stands('look', { board: null, ...row }, goal)) return { need: true, faults: ['Nobody has compared the finished animation with the clip a second time'] };
  if (look.silent === true) return { need: false, faults: ['The second look at the finished animation brought no answer'] };
  const read = lookSchema.safeParse(look);
  const trouble = troubleIn(look.problem);
  if (!read.success || trouble) return { need: false, faults: [look.seen === false || trouble ? `The animation could not be compared with the clip a second time: ${trouble || 'no reason given'}` : 'The second look at the finished animation cannot be read'] };
  const [drew, saw] = [makeOf(row.said.draw), makeOf(look)];
  return { need: false, faults: [...(!saw || drew === saw ? ['The second look at the finished animation is not by another make than the drawing'] : []), ...read.data.differences.filter((d) => d.noticed).map((d) => `${DIFFERS} ${told(d)}`)] };
}
/** Its texts were checked once, so it was ready for a person: from then on it is never thrown away, and all further work on it is the gate's. */
const ready = (said: J): boolean => said.claims !== undefined;
/** How often its drawing went back because others saw the clip differently. */
const repairs = (said: J): number => (typeof said.repairs === 'number' ? said.repairs : 0);
const leaveSchema = z.array(z.object({ about: z.enum(['fun_fact', 'bonus']), why: z.string() }));
const DIFFERS = 'The finished animation differs from the clip:';
/** What whoever drew it says is missing before its first second. Only a plain yes to the whole move is one: an older worker says nothing of it, and an odd answer may hide something. */
const beginsLate = (board: unknown): string[] => {
  const { begins, missing } = obj(board);
  if (begins === 'move' && missing === '') return [];
  return [`${begins === 'late' ? 'The board begins after the move did' : 'It is not said clearly that the board shows the whole move'}${missing ? `. Not drawn: ${(str(missing) || JSON.stringify(missing)).slice(0, 300)}` : ''}`];
};
/** Pure: what the gate says of a goal that has been read. */
export function gated(row: Pick<GoalRow, 'board' | 'game' | 'said'>, goal: Goal, facts: unknown): GateWord {
  const word = gate(goal, row.board, row.said.read, facts);
  const [drew, read] = [stands('draw', row, goal) ? makeOf(row.said.draw) : null, makeOf(row.said.read)];
  const [passed, seen] = [compared(row, goal), readStands(row, goal)];
  const look = looked(row, goal);
  const [fault, fixes] = [clipFault(row.said.check), fixesOf(row.said.check)];
  const other = (['draw', 'check', 'read', ...(look.need || obj(row.said.look).silent === true ? [] : ['look' as const])] as const).filter((step) => row.said[step] && !sawClip(step, row.said, goal.mirrored_url));
  const more = [
    ...(!drew || !read ? ['It is not known which AI drew it or which one read the clip, so they could be the same'] : drew === read ? ['The second reader is of the same make as the one who drew it'] : []),
    ...beginsLate(row.board),
    ...(passed ? [] : ['It is not known that the drawing was compared with the clip and nothing was found']),
    ...(fault ? [`Whoever compared it says of the clip: ${fault}`] : []),
    ...(fixes.length ? [`Whoever compared it wants something changed: ${fixes.join(' ')}`] : []),
    ...(seen ? [] : ['The second reader has not seen these seconds of this clip']),
    ...(other.length ? [`It is not known that this very file of the clip was looked at in: ${other.join(', ')}. It has to be drawn again before it can go in by itself`] : []),
    ...(samePlay(row.board, row.game) ? [] : ['The board of the game is not the one that was compared']),
    ...(clipShown(goal, row.game) ? [] : ['Players would see no clip of ours, another one, or a part of it without the goal']),
    ...(row.said.doubt === '' && leaveSchema.safeParse(row.said.leave).success ? [] : [str(row.said.doubt) || 'It is not known whether a page bears the goal out']),
    ...(sameWords(goal, row.said.claims) ? [] : ['Its texts are not the ones that were checked']),
  ];
  const kept = textsKept(goal, row.said);
  const leave = [...(kept.fun_fact ? [{ about: 'fun_fact' as const, why: 'nobody has read its words in every language' }] : []), ...(kept.bonus ? [{ about: 'bonus' as const, why: 'nobody has read its words in every language; a person can add it' }] : [])];
  const wrong = [...word.reasons, ...more];
  // Whatever else is against the goal: a drawing that the reader bears out is worth a second look, so that a person gets a good one.
  const need = look.need && word.same === true && passed && seen && !other.length;
  const reasons = look.need && !need ? wrong : [...wrong, ...look.faults];
  return { ...word, ok: reasons.length === 0, reasons, ...(leave.length ? { leave } : {}), ...(need ? { need: 'look' as const } : {}) };
}

/** Pure: where a goal goes with the answer of its step, or without one. Nothing in here says "live": that is a person's word, or the gate's when the goal goes in (harness.goal-boards.ts). `known`: what our football database has on it. `asked`: what the job said, when it is not what a job would say now. */
export function goalMoved(row: GoalRow, goal: Goal, answer: J | null, known: unknown = null, asked: J | null = null): GoalMove {
  const stay = { board: row.board, game: row.game, said: row.said, rounds: row.rounds, lost: row.lost };
  /** To a person, with what is against it. */
  const waits = (reasons: string[], more: J = {}): GoalMove => ({ ...stay, state: 'waiting', said: { ...row.said, ...more, gate: { ok: false, reasons, look: [], proof: [] } }, lost: 0, reason: '' });
  const now = row.state === 'draw' ? '' : stampNow(row.state, row, goal);
  // The goal changed while it was looked at: an answer is about the old one, and no answer counts against the new one.
  if (asked && row.state !== 'draw' && stampOf(row.state, asked) !== now) return { ...stay, state: row.state, lost: Number.isFinite(row.lost) ? row.lost : 0, reason: '' };
  if (!answer) {
    const lost = row.lost + 1;
    // Drawn and checked already: without a second reader it is a person's again.
    if (row.state === 'look' && lost >= MOST.lost) {
      const quiet = { ...row.said, look: { of: now, silent: true } };
      return { ...stay, state: 'waiting', said: { ...quiet, gate: gated({ ...row, said: quiet }, goal, known) }, lost: 0, reason: '' };
    }
    const tried = { tried: { ...obj(row.said.tried), [row.state]: now } };
    if (row.state === 'read' && lost >= MOST.lost) return waits(['No second reader answered'], tried);
    if (ready(row.said) && lost >= MOST.lost) return waits([repairs(row.said) ? `No answer came to its repair (${row.state})` : `No answer came in the step “${row.state}”`, ...list(row.said.fixes)], tried);
    return lost < MOST.lost ? { ...stay, state: row.state, lost, reason: '' } : { ...stay, state: 'dropped', said: { ...row.said, ended: row.state, silent: true }, lost, reason: `No answer came in the step “${row.state}”, ${MOST.lost} times` };
  }
  if (row.state === 'look' && answer.of !== now) return goalMoved(row, goal, null, known);
  const said: J = { ...row.said, [row.state]: { ...answer, board: undefined, game: undefined, ...(row.state === 'draw' ? {} : { of: now }) } };
  const no = (state: GoalState, reason: string): GoalMove => ({ ...stay, state, said: { ...said, ended: row.state }, reason: reason.slice(0, 600) });
  if (row.state === 'draw') {
    if (str(answer.no_footage)) return ready(said) ? waits([`Whoever should repair it does not find the goal in the clip: ${str(answer.no_footage)}`]) : no('no_clip', str(answer.no_footage));
    const drawn = drawnSchema.safeParse(answer.game);
    if (!drawn.success || !Object.keys(obj(answer.board)).length) return goalMoved(row, goal, null);
    const faults = [...list(answer.faults), ...fitted(goal, drawn.data).faults];
    const rounds = row.rounds + 1;
    // What was said of the old drawing does not count for this one.
    const { gate: _gate, read, look: _look, check: _check, ...fresh } = said;
    const next = { board: obj(answer.board), game: drawn.data as unknown as J, rounds, lost: 0 };
    // The game keeps what it knows of a drawing and nothing else.
    fresh.draw = { ...obj(fresh.draw), of: stampOf('draw', { clip: goal.mirrored_url, board: next.board, game: next.game }) };
    // The second reader never sees a drawing: what he said of the same seconds of the clip still stands.
    if (read && readStands({ ...next, said }, goal)) fresh.read = read;
    if (faults.length === 0) return { ...next, state: 'check', said: { ...fresh, fixes: [] }, reason: '' };
    if (rounds >= MOST.rounds && ready(said)) return waits(faults.map((f) => `Its repair could not be drawn by the rules of the board: ${f}`));
    return rounds < MOST.rounds ? { ...next, state: 'draw', said: { ...fresh, fixes: faults }, reason: '' } : { ...no('refused', `It could not be drawn by the rules of the board: ${faults.slice(0, 3).join('; ')}`), ...next };
  }
  if (row.state === 'check') {
    if (typeof answer.pass !== 'boolean') return goalMoved(row, goal, null);
    const [footage, fixes] = [clipFault(answer), fixesOf(answer)];
    // A goal on its first way goes on to a person with whatever was remarked; the gate takes no remark for a yes.
    if (answer.pass && !(ready(said) && (footage || arr(answer.fixes).length))) {
      if (!sameWords(goal, said.claims)) return askedInVain('facts', row, goal) ? waits(['No answer came in the step “facts”'], said) : { ...stay, state: 'facts', said, lost: 0, reason: '' };
      return !said.hand && readStands({ ...row, said }, goal) ? goalMoved({ ...row, state: 'read', said }, goal, obj(said.read), known) : { ...stay, state: 'waiting', said, lost: 0, reason: '' };
    }
    if (footage) return ready(said) ? waits([`The clip: ${footage}`], { check: said.check }) : no('no_clip', footage);
    // "Not right" without a word on what is wrong helps nobody.
    if (fixes.length === 0) return goalMoved(row, goal, null);
    if (row.rounds >= MOST.rounds && ready(said) && repairs(said)) return waits(fixes.map((f) => `${DIFFERS} ${f}`), { check: said.check });
    // A goal that was ready goes back as a repair, and is counted as one.
    if (ready(said) && !repairs(said)) return { ...stay, state: 'draw', said: { ...said, gate_work: true, repairs: 1, fixes }, rounds: Math.min(row.rounds, 1), lost: 0, reason: '' };
    return row.rounds < MOST.rounds ? { ...stay, state: 'draw', said: { ...said, fixes }, lost: 0, reason: '' } : no('refused', `After ${MOST.rounds} drawings it still does not match its clip: ${fixes.slice(0, 2).join(' ')}`);
  }
  if (row.state === 'read' || row.state === 'look') {
    const word = gated({ ...row, said }, goal, known);
    if (row.state === 'read' && word.need) return { ...stay, state: 'look', said, lost: 0, reason: '' };
    // The reader never saw the drawing, so his word says where to look and not what he saw; the looker had both, so his is told. The clip decides.
    const seen = row.state === 'look' && word.reasons.some((r) => r.startsWith(DIFFERS)) ? differencesSchema.catch([]).parse(obj(said.look).differences) : [];
    // The small ones go along: left alone, they are what the next look finds.
    const fixes = [...word.look.map((l) => `Somebody else sees this differently. Look at it once more, and keep yours when the clip shows it: ${l}`),
      ...seen.filter((d) => d.noticed).map((d) => `Somebody else put your animation next to the clip and sees this differently. Look at it once more, and keep yours when the clip shows it: ${told(d)}`),
      ...seen.filter((d) => !d.noticed).map((d) => `The same person, a small thing. Put it right only when the clip shows it clearly: ${told(d)}`)].slice(0, 20);
    const done = repairs(said);
    // Where the reader himself sees it differently, the clip is read afresh.
    if (fixes.length > 0 && done < REPAIRS) return { ...stay, state: 'draw', said: { ...said, ...(row.state === 'read' ? { read: null } : {}), gate_work: true, repairs: done + 1, fixes }, rounds: Math.min(row.rounds, 1), lost: 0, reason: '' };
    return { ...stay, state: 'waiting', said: { ...said, gate: word }, lost: 0, reason: '' };
  }
  const claims = goalClaims(goal);
  const checked = arr(obj(arr(answer.items)[0]).claims).map(obj);
  // Without the page that says so, a word is no proof.
  const wordOf = (i: number) => { const c = checked.find((x) => x.c === i + 1); return c && c.seen === true && (c.verdict === 'true' || c.verdict === 'false') && /^https?:\/\/\S+$/.test(str(c.url)) ? { word: c.verdict, is: str(c.is), url: str(c.url) } : { word: 'unsure', is: '', url: '' }; };
  if (checked.length === 0) return goalMoved(row, goal, null);
  if (wordOf(0).word === 'false') return no('refused', `The goal itself is told wrong: ${wordOf(0).is || 'a page says otherwise'}`);
  // Once more when no page settled the goal itself; after that a person decides, and is told.
  if (wordOf(0).word === 'unsure' && row.said.twice !== true) return { ...stay, state: 'facts', said: { ...said, twice: true }, lost: 0, reason: '' };
  // A line under the goal that no page bears out is left away; the goal is played all the same.
  const out = claims.flatMap((c, i) => (i > 0 && wordOf(i).word !== 'true' ? [{ about: c.about, why: wordOf(i).word === 'false' ? wordOf(i).is || 'a page says otherwise' : 'no page says so' }] : []));
  const doubt = wordOf(0).word === 'unsure' ? 'No page was found that settles who scored this and where.' : '';
  return { ...stay, state: 'waiting', lost: 0, reason: '', said: { ...said, leave: out, doubt, claims: claimTexts(goal), sources: [...new Set(claims.map((_, i) => wordOf(i).url).filter(Boolean))] } };
}

/** Pure: the texts of a goal without the lines nobody could prove. */
export function textsKept(goal: Goal, said: J): Pick<Goal, 'fun_fact' | 'bonus'> {
  const out = new Set(arr(said.leave).map((l) => str(obj(l).about)));
  return { fun_fact: out.has('fun_fact') ? null : goal.fun_fact ?? null, bonus: out.has('bonus') ? null : goal.bonus ?? null };
}

/** Which goal an extra question was written for. */
export type AskedOf = Pick<Goal, 'scorer' | 'match_label' | 'year' | 'goal_ordinal'>;
export const askedOf = (g: AskedOf): AskedOf => ({ scorer: g.scorer, match_label: g.match_label, year: g.year, goal_ordinal: g.goal_ordinal });
/** Pure: why the extra question a goal had when it went in may not be about the goal that players get now. */
export function otherGoal(goal: Goal, game: unknown, was: Partial<AskedOf> | undefined): string {
  if (!was) return 'nobody wrote down for which goal it was written';
  const now = askedOf(goal);
  const other: string[] = ([['scorer', 'scorer'], ['match_label', 'match'], ['year', 'year'], ['goal_ordinal', 'number of the goal']] as const).filter(([k]) => was[k] !== now[k]).map(([, name]) => name);
  const same = (key: 'players' | 'steps') => JSON.stringify(sorted(goal[key])) === JSON.stringify(sorted(obj(game)[key]));
  if (!same('players') || !same('steps')) other.push('drawing');
  return other.length ? `since it went in, somebody changed its ${other.join(', ')}` : goal.status !== 'published' ? 'players do not get this goal now' : '';
}

/** A row with its goal, as the page reads it. */
export interface GoalCardRow {
  id: string; goal_id: string; state: GoalState; clip: string; board?: unknown; game: unknown; said: unknown; rounds: number; reason: string; decided_by: string | null; updated_at: Date; job: string | null;
  scorer: string; match_label: string; year: number; difficulty: string; goal_status: string; title: unknown; options: unknown; fun_fact: unknown; bonus: unknown; goal_ordinal: number; mirrored_url: string | null; clip_start_s: number | null; clip_end_s: number | null;
}
export interface GoalCard {
  id: string; goalId: string; state: GoalState; /** An agent is on it this minute. */ busy: boolean;
  title: string; scorer: string; match: string; year: number; difficulty: string;
  clip: string;
  /** The board at the pace of the game, and the seconds of the clip it shows. */
  board: DrawnGoal | null;
  /** 0 to 10, as the one who drew it and the one who checked it put it. */
  close: { drawn: number | null; checked: number | null };
  /** What a person should know before deciding. */
  notes: string[];
  options: Array<{ text: string; right: boolean }>; funFact: string; bonus: string;
  /** Lines under the goal that nobody could prove: they are left out when it goes into the game. */
  leftOut: Array<{ about: string; why: string }>;
  sources: string[]; rounds: number; reason: string; by: string; at: string;
}
/** Pure: why no agent is asked about this goal any more, and how it goes on. */
export function usedUp(goal: Goal, said: unknown, calls: number): string {
  const s = obj(said), open = s.stood === 'draw' ? list(s.fixes) : [];
  const now = open.length ? `It was to be drawn again: ${open.join('; ')}. Look at that in the clip before you decide` : sameWords(goal, s.claims) ? 'You can put it in the game as it is, or turn it down' : 'Its texts are not checked, so it cannot go in the game';
  return `${calls} calls of an AI went into it, the most for one goal, so nobody is asked about it any more. ${now}.`;
}
/** A person's yes is about one file, as every look before it. */
export const NO_SHA = 'It is not known which file of the clip was looked at, so it cannot go in the game. Send it back to be drawn again; its clip gets a name of its own first.';
/** How often and until when a clip that could not be copied is tried again (`next`; with 'infinity' it is not). */
export interface NoCopy { times: number; next: string; why: string }
const noCopy = (said: J): NoCopy | null => (said.no_copy ? (said.no_copy as NoCopy) : null);
/** Pure: what is told of a clip that nobody tries to copy any more. */
export const notCopied = (c: NoCopy): string => `Could not copy the video, ${c.times} times (${c.why}). Send it back to be drawn again when the video can be read, or turn it down.`;
const NEW_FILE = 'Another video lies at the address of its clip than when it was drawn before, so it is drawn afresh from the new one.';
/** Whoever took it out saw something the gate did not. */
const HAND = 'A person sent it back or took it out before, so only a person puts it in the game.';
const HAND_CLIP = 'Its clip was put together by us or does not show the whole move, so only a person puts it in the game.';
const score = (v: unknown): number | null => (typeof v === 'number' && v >= 0 && v <= 10 ? v : null);
/** Pure: the gate's word on a goal that waits for a person, whether the gate is on or not: that all proofs hold, or what is missing. */
export function gateNotes(said: unknown, now: GateWord): string[] {
  if (now.ok) return [`The gate: all proofs hold. It is this goal: ${now.proof.join(', ')}.`];
  const before = obj(obj(said).gate);
  return [...new Set([...now.reasons, ...(before.ok === false ? list(before.reasons) : [])])].slice(0, 16).map((w) => `The gate misses: ${w}`);
}
/** Pure: a goal on its way as HQ shows it. `now`: what the gate says of a waiting one. */
export function goalCard(r: GoalCardRow, now?: GateWord): GoalCard {
  const said = obj(r.said);
  const [draw, check] = [obj(said.draw), obj(said.check)];
  const board = drawnSchema.safeParse(r.game);
  const bonus = obj(r.bonus);
  const copy = noCopy(said);
  const open = r.state === 'waiting' || r.state === 'live';
  // First of all: what is missing cannot be seen on the board itself.
  const start = r.state === 'waiting' && 'begins' in obj(r.board) ? beginsLate(r.board) : [];
  const alone = r.state === 'waiting' ? [
    ...(copy ? [copy.next === 'infinity' ? notCopied(copy) : 'Its video could not be copied yet. It is tried again by itself.'] : []),
    ...(said.held ? [`Its repair stopped because ${said.hand === BY_CLIP ? 'a person decides on this goal' : 'the gate is switched off'}. To be put right: ${list(said.fixes).join(' ') || 'nothing more was said'}`] : []),
    ...(typeof said.spent === 'number' ? [usedUp(r as unknown as Goal, said, said.spent)] : []),
    ...(clipSha(r.clip) ? [] : [NO_SHA]),
    ...(said.draw && !said.check ? ['Nobody has compared this drawing with the clip yet.'] : []),
  ] : [];
  return {
    // For who looks at the page the second read and the second look are more comparisons with the clip.
    id: r.id, goalId: r.goal_id, state: r.state === 'read' || r.state === 'look' ? 'check' : r.state, busy: r.job === 'running', title: en(r.title), scorer: r.scorer, match: r.match_label, year: r.year, difficulty: r.difficulty, clip: r.clip,
    board: board.success ? board.data : null, close: { drawn: score(draw.close), checked: score(check.close) },
    notes: [...start, ...alone, ...(now ? gateNotes(said, now).filter((n) => !start.some((l) => n.endsWith(l))) : obj(said.gate).ok === true ? [`The gate: all proofs held. It is this goal: ${list(obj(said.gate).proof).join(', ')}.`] : []), ...(repairs(said) ? [`Repaired ${repairs(said)} of at most ${REPAIRS} times after others saw the clip differently.`] : []), ...(said.hand ? [said.hand === BY_CLIP ? HAND_CLIP : HAND] : []), ...(said.new_file ? [NEW_FILE] : []), ...(open ? [playedPart(r, r.game)] : []), str(said.doubt), ...list(draw.unsure, 6),
      ...(str(check.why) ? [str(check.why)] : []), ...fixesOf(check, 'notes').map((n) => `A small thing, says whoever compared it: ${n}`)].filter(Boolean),
    options: arr(r.options).map(obj).map((o) => ({ text: en(o.text), right: o.is_correct === true })), funFact: en(r.fun_fact), bonus: r.bonus ? `${en(bonus.question)} ${rightOption(bonus.options)}` : '',
    leftOut: arr(said.leave).map(obj).map((l) => ({ about: str(l.about), why: str(l.why) })), sources: arr(said.sources).map(str).filter((u) => /^https?:/.test(u)),
    rounds: r.rounds, reason: r.reason, by: r.decided_by ?? '', at: cardAt(r.updated_at, shownMark(r)),
  };
}

/** Pure: stands for everything a person says yes to: the drawing, the clip, every text in every language and which answer is right. In digits, so that it can go along in `at`. */
export function shownMark(r: Pick<GoalCardRow, 'clip' | 'game' | 'title' | 'options' | 'fun_fact' | 'scorer' | 'match_label' | 'year'> & Pick<Goal, 'bonus' | 'goal_ordinal' | 'mirrored_url' | 'clip_start_s' | 'clip_end_s'>): string {
  const all = [r.clip, r.game, r.title, r.options, r.fun_fact, r.bonus, r.scorer, r.match_label, r.year, r.goal_ordinal, r.mirrored_url, r.clip_start_s, r.clip_end_s].map((v) => v ?? null);
  return (BigInt(`0x${createHash('sha256').update(JSON.stringify(sorted(all))).digest('hex')}`) % 10n ** 15n).toString().padStart(15, '0');
}
/** `at` of a card: when its board last changed, and behind the milliseconds the mark of what it shows. It is still a time, so HQ can print it. */
export const cardAt = (changed: Date, mark: string): string => changed.toISOString().replace('Z', `${mark}Z`);
/** The time in `at`. Without the mark: `Date` misreads so many digits when the first of them is a 0. */
export const timeIn = (at: string): string => new Date(at.replace(/(\.\d{3})\d+(?=Z$)/, '$1')).toISOString();
/** The mark in `at`; empty when it is from a page before there were any. */
export const markIn = (at: string): string => /\.\d{3}(\d{15})Z$/.exec(at)?.[1] ?? '';

/** What an agent or the day's list needs of a goal on its way. */
export type GoalLine = Pick<GoalCardRow, 'id' | 'goal_id' | 'state' | 'said' | 'reason' | 'rounds' | 'decided_by' | 'updated_at' | 'scorer' | 'match_label' | 'year' | 'difficulty' | 'goal_status' | 'title' | 'options'> & { job_id: string | null };
/** Pure: the goal as the lists of HQ show it. */
export const goalItem = (r: Pick<GoalLine, 'goal_id' | 'title' | 'options' | 'difficulty' | 'goal_status' | 'said'>): ShelfItem => ({
  id: r.goal_id, title: en(r.title), lines: arr(r.options).map(obj).map((o) => ({ text: en(o.text), mark: o.is_correct === true ? 'right' as const : 'wrong' as const })), tags: [r.difficulty].filter(Boolean),
  missing: [], madeBy: GOAL_MAKER, madeAt: null, live: r.goal_status === 'published', sources: arr(obj(r.said).sources).map(str).filter((u) => /^https?:/.test(u)), note: '',
});
export const GOAL_MAKER = 'Goal maker, from the clip';
const GOAL_OUT: readonly GoalState[] = ['refused', 'no_clip', 'dropped', 'undone'];
/** Pure: how far a goal came: 0 to 2 for its step, or the one that ended it; 3 when it is through all of them. */
export function goalPlace(r: Pick<GoalLine, 'state' | 'said'>): number {
  const said = obj(r.said);
  const at = GOAL_STEPS.indexOf((GOAL_OUT.includes(r.state) && !said.person ? said.ended : r.state) as GoalStep);
  return at >= 0 ? at : GOAL_STEPS.length;
}
/** Pure: what came of one step of a goal, from where it stands now. `soon`: the answer is in and the server has not read it. */
export function goalWord(step: GoalStep, r: Pick<GoalLine, 'state' | 'said' | 'job_id'>, job?: string): 'passed' | 'out' | 'clip' | 'again' | 'back' | 'soon' | 'none' {
  if (job && r.job_id === job) return 'soon';
  const [at, mine] = [goalPlace(r), GOAL_STEPS.indexOf(step)];
  if (at !== mine) return at > mine ? 'passed' : 'back';
  return !GOAL_OUT.includes(r.state) ? 'again' : r.state === 'no_clip' ? 'clip' : obj(r.said).silent ? 'none' : 'out';
}
