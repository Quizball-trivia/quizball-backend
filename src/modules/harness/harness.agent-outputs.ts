import { judge, type Answer, type Asked } from './harness.content-care.js';
import { draftItem, wordOn, type DraftRow, type Step } from './harness.daily-types.rules.js';
import { goalItem, goalWord, type GoalLine, type GoalStep } from './harness.goal-boards.rules.js';
import { dayText, issueText, kickoffItem, questionLines, questionTitle, roundItem, whyFailed, type ShelfItem, type ShelfKey } from './harness.game-shelves.js';
import { SAME_AS } from './harness.games.js';
import { IMPORTED_MAKER, isImported } from './harness.import-origin.js';
import { BEAT_NAMES, type Beat } from './harness.transfer-scout.rules.js';

// What an agent's job is in plain words: what it made, how many, what it is on now, and each thing it made as a person
// reads it (HQ → Content → Agents). Pure; harness.agent-work.ts reads the database.
//
// A new kind of job needs one line in WORK, a sentence in `doing` and, when its work can be shown, a case in `outputsOf`.

type J = Record<string, unknown>;
const obj = (v: unknown): J => (v && typeof v === 'object' && !Array.isArray(v) ? (v as J) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '');
const en = (v: unknown): string => (typeof v === 'string' ? v : str(obj(v).en) || str(Object.values(obj(v))[0]));
const count = (n: number, one: string, more = `${one}s`) => `${n} ${n === 1 ? one : more}`;

export type WorkSort = 'plan' | 'write' | 'check' | 'translate';
interface Work {
  sort: WorkSort;
  /** What is counted, one and many. */
  unit: [string, string];
  /** Where the job says how many; left out: a job is one. */
  field?: string;
}
/** The jobs of content agents. Others (investors, players' messages, HQ's own reports) are not content and never shown here. */
export const WORK: Readonly<Record<string, Work>> = {
  plan: { sort: 'plan', unit: ['plan made', 'plans made'] },
  idea_plan: { sort: 'plan', unit: ['idea worked out', 'ideas worked out'] },
  idea_scout: { sort: 'plan', unit: ['idea found', 'ideas found'], field: 'saved' },
  ask: { sort: 'plan', unit: ['request answered', 'requests answered'] },
  round_plan: { sort: 'plan', unit: ['puzzle planned', 'puzzles planned'], field: 'saved' },
  make: { sort: 'write', unit: ['question written', 'questions written'], field: 'accepted' },
  content_write: { sort: 'write', unit: ['question written', 'questions written'], field: 'kept' },
  round_write: { sort: 'write', unit: ['puzzle written', 'puzzles written'] },
  content_repair: { sort: 'write', unit: ['question fixed', 'questions fixed'], field: 'fixed' },
  fact_check: { sort: 'check', unit: ['question checked', 'questions checked'] },
  quality_judge: { sort: 'check', unit: ['question judged', 'questions judged'] },
  content_check: { sort: 'check', unit: ['question checked', 'questions checked'], field: 'checked' },
  show_check: { sort: 'check', unit: ['show question checked', 'show questions checked'], field: 'checked' },
  round_check: { sort: 'check', unit: ['puzzle checked', 'puzzles checked'] },
  day_judge: { sort: 'check', unit: ['puzzle read', 'puzzles read'], field: 'read' },
  quality_read: { sort: 'check', unit: ['question read', 'questions read'], field: 'read' },
  locale_check: { sort: 'check', unit: ['translation checked', 'translations checked'] },
  round_locale_check: { sort: 'check', unit: ['translated puzzle checked', 'translated puzzles checked'] },
  localize: { sort: 'translate', unit: ['question translated', 'questions translated'] },
  types_judge: { sort: 'check', unit: ['question read', 'questions read'], field: 'answered' },
  types_answer: { sort: 'check', unit: ['question checked', 'questions checked'], field: 'answered' },
  types_facts: { sort: 'check', unit: ['question checked', 'questions checked'], field: 'answered' },
  types_write: { sort: 'translate', unit: ['question translated', 'questions translated'], field: 'answered' },
  types_read: { sort: 'check', unit: ['translation checked', 'translations checked'], field: 'answered' },
  goal_draw: { sort: 'write', unit: ['goal drawn', 'goals drawn'], field: 'done' },
  goal_check: { sort: 'check', unit: ['drawn goal checked', 'drawn goals checked'], field: 'done' },
  goal_facts: { sort: 'check', unit: ['goal looked up', 'goals looked up'], field: 'done' },
  refusal_read: { sort: 'check', unit: ['refused answer read', 'refused answers read'], field: 'read' },
  job_cause: { sort: 'check', unit: ['broken job looked into', 'broken jobs looked into'] },
  doubt_check: { sort: 'check', unit: ['doubt looked up', 'doubts looked up'] },
  goal_read: { sort: 'check', unit: ['goal read without the drawing', 'goals read without the drawing'], field: 'done' },
  goal_look: { sort: 'check', unit: ['animation put next to its clip', 'animations put next to their clips'], field: 'done' },
  transfer_news: { sort: 'check', unit: ['transfer read', 'transfers read'], field: 'found' },
  transfer_played: { sort: 'check', unit: ['footballer looked up', 'footballers looked up'], field: 'answered' },
  round_localize: { sort: 'translate', unit: ['puzzle translated', 'puzzles translated'] },
  // Not kinds of their own (`workKind`): a make job for a question that exists fixes it, and the Answer Tester's work has two steps.
  rewrite: { sort: 'write', unit: ['question fixed', 'questions fixed'] },
  hunt: { sort: 'check', unit: ['answer tried', 'answers tried'], field: 'answers' },
  hunt_check: { sort: 'check', unit: ['refused answer checked', 'refused answers checked'], field: 'answers' },
};
/** The kinds of job this page reads. */
export const WORK_KINDS = [...Object.keys(WORK), 'answer_hunt'];
/** kind → the field of its result that says how many (a number, or a list to count), for the database to add up. */
export const COUNTED: Readonly<Record<string, string>> = Object.fromEntries(Object.entries(WORK).flatMap(([kind, w]) => (w.field ? [[kind, w.field]] : [])));

export interface MadeCount { sort: WorkSort; n: number; word: string }
/** Pure: what an agent made, the most first; two kinds of job that make the same thing are one number. */
export function madeOf(rows: ReadonlyArray<{ kind: string; n: number }>): MadeCount[] {
  const by = new Map<string, { sort: WorkSort; n: number; unit: [string, string] }>();
  for (const { kind, n } of rows) {
    const w = WORK[kind];
    if (!w) continue;
    const had = by.get(w.unit[0]);
    by.set(w.unit[0], { sort: w.sort, unit: w.unit, n: (had?.n ?? 0) + n });
  }
  return [...by.values()].filter((m) => m.n > 0).sort((a, b) => b.n - a.n).map(({ sort, n, unit }) => ({ sort, n, word: unit[n === 1 ? 0 : 1] }));
}

/** HQ's key of a game, from what a job calls it. */
export const gameKey = (game: string | null | undefined): string | null => (game ? SAME_AS[game] ?? game.replace(/_/g, '-') : null);

export interface OpenJob { kind: string; game: string | null; /** A category, a player, the name of a list. */ about: string | null; level: string | null; n: number | null; again: boolean; line: string | null }
/** Pure: what a running job is doing, as one short sentence. */
export function doing({ kind, about, level, n, again, line }: OpenJob): string {
  const on = about ? ` about ${about}` : '';
  const many = (one: string, more?: string) => (n ? count(n, one, more) : more ?? `${one}s`);
  switch (kind) {
    case 'plan': return `Planning new questions${on}`;
    case 'idea_plan': return 'Working out an idea from the team';
    case 'idea_scout': return 'Looking for new ideas on the web';
    case 'ask': return 'Answering a request from the team';
    case 'make': return again ? `Fixing a question${on}` : `Writing ${n ? count(n, `${level ? `${level} ` : ''}question`) : 'questions'}${on}`;
    case 'fact_check': return `Checking the facts of a question${on}`;
    case 'quality_judge': return `Judging how good a question is${on}`;
    case 'localize': return `Translating a question${on}`;
    case 'locale_check': return `Reading the translations of a question${on}`;
    case 'content_write': return `Writing Kick Off questions${on}`;
    case 'content_check': return `Answering ${many('question')} from ${line === 'bank' ? 'the question bank' : 'Kick Off'}, without seeing our answers`;
    case 'content_repair': return `Fixing ${many('question')} that the checkers took off`;
    case 'show_check': return `Checking ${many('question')} for the Monday show`;
    case 'day_judge': return `Reading ${many('new puzzle')} before players get them`;
    case 'quality_read': return `Reading ${n ? `${n} things` : 'things'} players are asked${about ? ` in ${about}` : ''}`;
    case 'round_plan': return 'Choosing what the next days are about';
    case 'round_write': return `Writing a puzzle${on}`;
    case 'round_check': return `Checking the facts of a puzzle${on}`;
    case 'round_localize': return `Translating a puzzle${on}`;
    case 'round_locale_check': return `Reading the translations of a puzzle${on}`;
    case 'types_judge': return `Reading ${many('waiting question')} for the Daily Challenges`;
    case 'types_answer': return `Answering ${many('question')} for the Daily Challenges, without seeing our answers`;
    case 'types_facts': return `Checking the facts of ${many('question')} for the Daily Challenges`;
    case 'types_write': return `Translating ${many('question')} for the Daily Challenges`;
    case 'types_read': return `Reading the translations of ${many('question')} for the Daily Challenges`;
    case 'goal_draw': return 'Drawing a famous goal from its clip';
    case 'goal_check': return 'Comparing a drawn goal with its clip';
    case 'goal_facts': return 'Checking who scored a goal, and where';
    case 'refusal_read': return 'Reading answers our games refused, to see which were right';
    case 'job_cause': return 'Reading the log of a job that gave up, to say what broke';
    case 'repeat_sample': return `Reading ${many('new question')} beside the bank, to see which repeat an older one`;
    case 'doubt_check': return `Looking up something that may be untrue${about ? ` in ${about}` : ''}`;
    case 'goal_read': return 'Watching the clip of a goal without seeing our drawing';
    case 'goal_look': return 'Putting a finished goal animation next to its clip';
    case 'transfer_news': return `Reading transfer news${line && BEAT_NAMES[line as Beat] ? `: ${BEAT_NAMES[line as Beat]}` : ''}`;
    case 'transfer_played': return `Looking whether ${many('footballer')} played for the new club`;
    case 'answer_hunt': return line === 'check' ? 'Checking the answers a game refused' : `Answering ${many('question')} to see which right answers a game refuses`;
    default: return 'Working';
  }
}

export type OutputTone = 'good' | 'warn' | 'bad' | 'plain';
export interface AgentOutput {
  id: string;
  at: string;
  game: string | null;
  /** Where Good and Bad are kept for it; null: it is in no list of a game (yet). */
  shelf: ShelfKey | null;
  verdict: string;
  tone: OutputTone;
  why: string;
  item: ShelfItem;
}
type Said = Pick<AgentOutput, 'verdict' | 'tone'> & { why?: string };
const said = (verdict: string, tone: OutputTone, why = ''): Said => ({ verdict, tone, why });

const DECISION: Readonly<Record<string, Said>> = { pass: said('Passed', 'good'), revise: said('Sent back to be fixed', 'warn'), reject: said('Thrown out', 'bad') };
/** Where a written question is by now. */
const STAGE: Readonly<Record<string, Said>> = {
  live: said('In the game now', 'good'), resting: said('In the game now', 'good'), retired: said('Taken out later', 'plain'),
  rejected: said('Thrown out by a checker', 'bad'), escalated: said('Waits for a person', 'warn'),
};
/** What a blind answer means next to ours. */
const ANSWERED: Readonly<Record<string, Said>> = {
  ok: said('Same answer as ours', 'good'), unsure: said('Not sure', 'plain'), other_answer: said('Gave another answer', 'bad'), wrong: said('Says it is wrong', 'bad'),
  ambiguous: said('Sees two right answers', 'bad'), stale: said('Says it is out of date', 'bad'), off_category: said('Says it is in the wrong category', 'bad'),
  weak: said('Says it gives itself away', 'bad'), translation: said('Found a wrong translation', 'bad'),
};
const WRITTEN: Readonly<Record<string, Said>> = { added: said('In the game now', 'good'), turned_down: said('Turned down by a checker', 'bad') };
const REPAIRED: Readonly<Record<string, Said>> = { back: said('Fixed, back in the game', 'good'), proposed: said('Fixed, checkers read it again', 'plain'), failed: said('Could not be fixed', 'bad') };
const READ: Readonly<Record<string, Said>> = { good: said('Good', 'good'), medium: said('So-so', 'plain'), ok: said('Fine', 'plain'), bad: said('Weak', 'bad'), weak: said('Weak', 'bad') };
const CHECKED: Readonly<Record<string, Said>> = { yes: said('Right', 'good'), no: said('Not right', 'bad') };
/** `none`: a person called it bad there, or its agent never answered. `soon`: the server reads finished work every half hour. */
const NOTHING_YET = { none: said('Nothing came of it here', 'plain'), soon: said('Answered, not taken in yet', 'plain') };
/** What came of each step of the Daily questions maker; why it went out stands beside it. */
const TYPED: Readonly<Record<Step, Record<ReturnType<typeof wordOn>, Said>>> = {
  judge: { passed: said('Good', 'good'), out: said('Not good enough', 'bad'), again: said('Read again', 'plain'), back: said('Read again', 'plain'), ...NOTHING_YET },
  answer: { passed: said('Same answer as ours', 'good'), out: said('Turned down', 'bad'), again: said('Not sure, asked again', 'plain'), back: said('Asked again', 'plain'), ...NOTHING_YET },
  facts: { passed: said('Passed', 'good'), out: said('Thrown out', 'bad'), again: said('Not proven yet, looked up again', 'plain'), back: said('Looked up again', 'plain'), ...NOTHING_YET },
  write: { passed: said('Translated', 'plain'), out: said('Could not be translated', 'bad'), again: said('Some texts are written again', 'warn'), back: said('Written again', 'plain'), ...NOTHING_YET },
  read: { passed: said('Passed', 'good'), out: said('Thrown out', 'bad'), again: said('Corrected, another AI reads it', 'warn'), back: said('Sent back to the translator', 'warn'), ...NOTHING_YET },
};
/** What came of each step of the Goal maker. */
const DRAWN: Readonly<Record<GoalStep, Record<ReturnType<typeof goalWord>, Said>>> = {
  draw: { passed: said('Drawn', 'good'), out: said('Could not be drawn', 'bad'), clip: said('The clip does not show the goal', 'warn'), again: said('Drawn again', 'plain'), back: said('Drawn again', 'plain'), ...NOTHING_YET },
  check: { passed: said('Matches the clip', 'good'), out: said('Does not match the clip', 'bad'), clip: said('The clip does not show the goal', 'warn'), again: said('Compared again', 'plain'), back: said('Sent back to be drawn again', 'warn'), ...NOTHING_YET },
  facts: { passed: said('Passed', 'good'), out: said('Told wrong', 'bad'), clip: said('The clip does not show the goal', 'warn'), again: said('Not proven yet, looked up again', 'plain'), back: said('Looked up again', 'plain'), ...NOTHING_YET },
  read: { passed: said('Compared with the drawing', 'good'), out: said('Turned down', 'bad'), clip: said('The clip does not show the goal', 'warn'), again: said('Read again', 'plain'), back: said('Sent back to be drawn again', 'warn'), ...NOTHING_YET },
  look: { passed: said('Compared with the clip', 'good'), out: said('Turned down', 'bad'), clip: said('The clip does not show the goal', 'warn'), again: said('Compared again', 'plain'), back: said('Sent back to be drawn again', 'warn'), ...NOTHING_YET },
};
const PLAYED: Readonly<Record<string, Said>> = { yes: said('Has played for the new club', 'good'), no: said('Has not played yet', 'plain'), unsure: said('Not sure', 'plain') };
const IDEA: Readonly<Record<string, Said>> = { open: said('Waits for a person', 'warn'), accepted: said('Accepted', 'good'), refused: said('Refused', 'bad'), failed: said('Could not be worked out', 'bad') };

const plainItem = (id: string, title: string, lines: string[] = [], tags: string[] = []): ShelfItem =>
  ({ id, title, lines: lines.filter(Boolean).slice(0, 20).map((text) => ({ text, mark: null })), tags: tags.filter(Boolean), missing: [], madeBy: '', madeAt: null, live: false, sources: [], note: '' });

export interface DoneJob {
  id: string;
  kind: string;
  result: unknown;
  /** Only for the kinds whose work is told by what they were given. */
  input: unknown;
  item_id: string | null;
  brief_id: string | null;
  day_round_id: string | null;
  content_round_id: string | null;
  write_request_id: string | null;
  show_pack_id: string | null;
  idea_id: string | null;
  ask_id: string | null;
  at: Date;
}
export interface QuestionRow { id: string; brief_id: string | null; stage: string; difficulty: string; category: string | null; payload: unknown; question_id: string | null; created_at: Date; /** How often it was rewritten. */ revise_count: number; scope?: unknown }
/** What the database knows about the things those jobs worked on. */
export interface Found {
  items: QuestionRow[];
  verdicts: Array<{ job_id: string | null; decision: string; score: string | number | null; issues: unknown }>;
  briefs: Array<{ id: string; difficulty: string; count: number; plan: unknown; category: string | null }>;
  rounds: Array<Parameters<typeof roundItem>[0] & { game: string; plan_job_id: string | null }>;
  answers: Array<{ round_id: string; checker: string; asked: Array<Asked & { test?: boolean }>; items: Answer[] }>;
  written: Array<{ request_id: string; item_id: string; status: string; note: string | null; difficulty: string; payload: unknown; created_at: Date; enabled: boolean | null }>;
  repairs: Array<{ round_id: string | null; question_id: string; state: string; before: unknown; after: unknown; note: string | null }>;
  packs: Array<{ id: string; day: string; questions: unknown }>;
  ideas: Array<{ id: string; job_id: string | null; title: string; detail: string; status: string }>;
  asks: Array<{ id: string; message: string; reply: string | null }>;
  readings: Array<{ id: string; answer: unknown }>;
  hunts: Array<{ id: string; answers: unknown; refused: unknown; checked: unknown }>;
  drafts: Array<DraftRow & { job_id: string | null }>;
  goals: GoalLine[];
  doubts: Array<{ id: string; game: string; shelf: string; item_id: string; title: string; doubt: string; opinions: Array<{ round: number; agent: string; verdict: string; why: string; right: string }> }>;
  /** What a round of the Transfer Scout brought, by its job. */
  transfers: Array<{ job_id: string; moves: unknown; men: unknown }>;
  read: Array<{ game: string; shelf: string; item_id: string; title: string; lines: ShelfItem['lines']; tags: string[]; made_by: string; verdict: string; reasons: string[]; doubt: string; why: string }>;
}
export const NOTHING: Found = { items: [], verdicts: [], briefs: [], rounds: [], answers: [], written: [], repairs: [], packs: [], ideas: [], asks: [], readings: [], hunts: [], drafts: [], goals: [], doubts: [], transfers: [], read: [] };

export function questionItem(r: QuestionRow): Pick<AgentOutput, 'shelf' | 'item'> {
  const live = r.stage === 'live' && r.question_id !== null;
  const item: ShelfItem = {
    ...plainItem(live ? r.question_id! : r.id, questionTitle('mcq_single', obj(r.payload).prompt, r.payload), [], [r.difficulty, r.category ?? '']),
    lines: questionLines('mcq_single', r.payload), madeBy: isImported(r.scope) ? IMPORTED_MAKER : 'HQ agents', madeAt: r.created_at.toISOString(), live,
  };
  return { shelf: live ? 'bank' : ['rejected', 'escalated'].includes(r.stage) ? 'refused' : null, item };
}

const LETTERS = 'ABCD';
/** A question as a checker got it, with our answer marked beside it. */
function asked(q: J, a: Asked): ShelfItem {
  const options = obj(q.options);
  const lines = a.order ? a.order.map((o, i) => ({ text: str(options[LETTERS[i]!]), mark: o === a.correctIndex ? 'right' as const : 'wrong' as const })) : [{ text: `${a.value ?? ''} ${str(q.unit)}`.trim(), mark: 'right' as const }];
  return { ...plainItem(a.id, (str(q.question) || str(q.numberQuestion)).slice(0, 400), [], [str(q.category)]), lines: lines.filter((l) => l.text), live: !a.candidate };
}

const wording = (id: string, w: J): ShelfItem => ({
  ...plainItem(id, en(w.prompt).slice(0, 400)), lines: arr(w.options).map((o, i) => ({ text: en(o), mark: i === Number(w.correctIndex) ? 'right' as const : 'wrong' as const })), madeBy: 'HQ agents',
});

/** Pure: a puzzle as the Day Judge got it ("[hard] The claim | fit: … | mines: …", a board as "A: … || B: …"), as a title and lines. */
export function puzzle(id: string, text: string): ShelfItem {
  const plain = text.replace(/^\[[^\]]*\]\s*/, '');
  const groups = plain.split(' || ');
  const [title = '', ...lines] = groups.length > 1 ? [`A board of ${groups.length} groups`, ...groups] : plain.split(' | ');
  return plainItem(id, title.trim().slice(0, 400), lines.map((l) => l.trim()), [`day of ${dayText(id.slice(0, 10))}`]);
}

/** Reasons and what looks untrue, for a reader's word. What looks untrue matters more than how good it is. */
const reader = (v: { verdict: string; reasons: unknown; doubt: string; why: string }): Said => {
  const why = [v.doubt, v.why || arr(v.reasons).map(str).join(', ')].filter(Boolean).join(' ');
  return v.doubt ? said('Something looks untrue', 'bad', why) : { ...(READ[v.verdict] ?? said(v.verdict, 'plain')), why };
};

/** Pure: everything one finished job made. */
export function outputsOf(job: DoneJob, found: Found): AgentOutput[] {
  const at = job.at.toISOString();
  const result = obj(job.result);
  const input = obj(job.input);
  const out = (item: ShelfItem, s: Said, game: string | null, shelf: ShelfKey | null = null): AgentOutput => ({ id: `${job.id}:${item.id}`, at, game, shelf, verdict: s.verdict, tone: s.tone, why: (s.why ?? '').trim().slice(0, 600), item });
  const round = found.rounds.find((r) => r.id === job.day_round_id);
  const onRound = (s: Said) => (round ? [out(roundItem(round), s, round.game, round.game === 'minuto' ? null : 'rounds')] : []);
  const dropped = str(result.dropped);
  const about = (s: Said) => found.items.filter((i) => i.id === job.item_id).map((i) => { const q = questionItem(i); return out(q.item, s, 'ranked', q.shelf); });

  switch (job.kind) {
    case 'plan':
      return found.briefs.filter((b) => b.id === job.brief_id).map((b) => {
        const plan = obj(b.plan); const [repeats, obvious] = [Number(plan.repeats) || 0, Number(plan.obvious) || 0];
        // Facts since 25 December 2026, topics before.
        const lines = arr(plan.facts).length ? arr(plan.facts).map(obj).map((f) => `${str(f.ask)} → ${str(f.answer)}`) : arr(plan.angles).map(obj).map((a) => str(a.subtopic));
        const left = [repeats && `${repeats} asked already`, obvious && `${obvious} too obvious`].filter(Boolean).join(', ');
        return out(plainItem(b.id, `${count(b.count, `${b.difficulty} question`)}${b.category ? ` about ${b.category}` : ''}`, lines),
          { ...(plan.nothing_new === true ? said('Nothing new found, nothing written', 'warn') : said('Planned', 'plain')), why: left && `Dropped before writing: ${left}.` }, 'ranked');
      });
    case 'make':
      if (job.item_id) return about(said('Fixed and sent back to the checkers', 'plain'));
      return found.items.filter((i) => i.brief_id && i.brief_id === job.brief_id).map((i) => { const q = questionItem(i); return out(q.item, STAGE[i.stage] ?? said('The checkers are on it', 'plain'), 'ranked', q.shelf); });
    case 'fact_check': case 'quality_judge': case 'locale_check': {
      const v = found.verdicts.find((x) => x.job_id === job.id);
      const score = job.kind === 'quality_judge' && v?.score != null ? `${Number(v.score)} of 10.` : '';
      // The question stands here as it is now, the word is about how it was.
      const since = v?.decision === 'revise' && found.items.some((i) => i.id === job.item_id && i.revise_count > 0) ? 'It was rewritten since.' : '';
      return about(v ? { ...(DECISION[v.decision] ?? said(v.decision, 'plain')), why: [score, issueText(v.issues), since].filter(Boolean).join(' ') } : said('Checked', 'plain'));
    }
    case 'localize': return about(said('Translated', 'plain'));
    case 'content_check': {
      const a = found.answers.find((x) => x.round_id === job.content_round_id && x.checker === str(input.checker));
      const given = new Map(arr(input.questions).map(obj).map((q) => [str(q.id), q]));
      const bank = input.line === 'bank';
      // The planted ones are wrong on purpose: shown here they would look like questions of ours.
      return (a?.asked ?? []).filter((x) => !x.test && given.has(x.id)).map((x) => {
        const j = judge(x, a!.items.find((i) => i.id === x.id));
        return out(asked(given.get(x.id)!, x), { ...(ANSWERED[j.verdict] ?? said(j.verdict, 'plain')), why: j.verdict === 'ok' ? '' : j.note ?? '' }, bank ? 'ranked' : 'zone-match', x.candidate ? null : bank ? 'bank' : 'kickoff');
      });
    }
    case 'content_write':
      return found.written.filter((w) => w.request_id === job.write_request_id).map((w) => {
        const on = w.status === 'added' && w.enabled === true;
        const s = w.status === 'added' && !on ? said('Switched off later', 'plain') : WRITTEN[w.status] ?? said('Waits for the two checkers', 'plain');
        return out(kickoffItem({ ...w, enabled: on }), { ...s, why: w.status === 'turned_down' ? w.note ?? '' : '' }, 'zone-match', w.enabled === null ? null : 'kickoff');
      });
    case 'content_repair':
      return found.repairs.filter((r) => r.round_id === job.content_round_id && REPAIRED[r.state]).map((r) => out(wording(r.question_id, obj(r.after ?? r.before)), { ...REPAIRED[r.state]!, why: r.note ?? '' }, 'ranked', r.state === 'back' ? 'bank' : null));
    case 'round_plan':
      return found.rounds.filter((r) => r.plan_job_id === job.id).map((r) => out(roundItem(r), said('Planned', 'plain'), r.game));
    case 'round_write': return onRound(dropped ? said('Could not be written', 'bad', whyFailed(dropped)) : said('Written', 'plain'));
    case 'round_check': {
      const fixed = [Number(result.changed) > 0 && `${Number(result.changed)} corrected`, Number(result.removed) > 0 && `${Number(result.removed)} taken out`, Number(result.added) > 0 && `${Number(result.added)} added`].filter(Boolean).join(', ');
      return onRound(dropped ? said('Thrown out', 'bad', whyFailed(dropped)) : fixed ? said('Passed after changes', 'good', `Facts: ${fixed}.`) : said('Passed', 'good'));
    }
    case 'round_localize': return onRound(dropped ? said('Could not be translated', 'bad', whyFailed(dropped)) : said('Translated', 'plain'));
    case 'round_locale_check': return onRound(Number(result.fixed) > 0 ? said('Passed after changes', 'good', `${count(Number(result.fixed), 'translation')} corrected.`) : said('Passed', 'good'));
    case 'show_check': {
      const pack = found.packs.find((p) => p.id === job.show_pack_id);
      const which = arr(input.indexes).map(Number);
      return arr(pack?.questions).map(obj).flatMap((q, i) => {
        if (!which.includes(i) || q.check === 'unchecked') return [];
        const view = obj(q.view);
        const lines = arr(view.options).map(obj).map((o) => ({ text: en(o.text), mark: o.correct === true ? 'right' as const : 'wrong' as const }));
        const item = { ...plainItem(`${pack!.day}:${i}`, en(view.prompt) || arr(view.lines).map(en).join(' → ').slice(0, 400), [], [`show of ${dayText(pack!.day)}`]), lines: lines.length ? lines : [{ text: en(view.answer), mark: 'right' as const }].filter((l) => l.text) };
        return [out(item, q.check === 'ok' ? said('Passed', 'good') : q.check === 'flagged' ? said('A person has to look', 'bad', str(q.note)) : said('Not checked', 'warn', str(q.note)), 'orshabatoba')];
      });
    }
    case 'idea_plan': case 'idea_scout':
      return found.ideas.filter((i) => i.id === job.idea_id || i.job_id === job.id).map((i) => out(plainItem(i.id, i.title, [i.detail]), IDEA[i.status] ?? said('Being worked out', 'plain'), null));
    case 'ask':
      return found.asks.filter((a) => a.id === job.ask_id).map((a) => out(plainItem(a.id, a.message.slice(0, 400), [a.reply ?? '']), said('Answered', 'plain'), null));
    case 'day_judge': {
      const game = str(input.game);
      const answer = arr(found.readings.find((r) => r.id === str(input.reading))?.answer).map(obj);
      return arr(input.items).map(obj).flatMap((i) => {
        const v = answer.find((a) => a.id === i.id);
        if (!v) return [];
        return [out(puzzle(str(i.id), str(i.text)), reader({ verdict: str(v.verdict), reasons: v.reasons, doubt: str(v.doubt), why: str(v.why) }), gameKey(game))];
      });
    }
    case 'quality_read': {
      const ids = new Set(arr(input.items).map((i) => str(obj(i).id)));
      return found.read.filter((r) => r.game === input.game && r.shelf === input.shelf && ids.has(r.item_id)).map((r) =>
        out({ ...plainItem(r.item_id, r.title, [], r.tags), lines: r.lines, madeBy: r.made_by, live: true }, reader(r), gameKey(r.game), r.shelf as ShelfKey));
    }
    case 'doubt_check':
      return found.doubts.filter((d) => d.id === str(input.check)).flatMap((d) => {
        const o = d.opinions.find((x) => x.agent === input.agent && x.round === Number(input.round));
        if (!o) return [];
        const s = ({ fine: said('Fine', 'good'), wrong: said('Wrong', 'bad') } as Record<string, Said>)[o.verdict] ?? said('Could not find out', 'plain');
        return [out(plainItem(d.item_id, d.title, [d.doubt]), { ...s, why: [o.why, o.right && `Right would be: ${o.right}`].filter(Boolean).join(' ') }, gameKey(d.game), d.shelf as ShelfKey)];
      });
    case 'types_judge': case 'types_answer': case 'types_facts': case 'types_write': case 'types_read': {
      const step = job.kind.slice('types_'.length) as Step;
      const ids = new Set(arr(input.items).map((i) => str(obj(i).id)));
      return found.drafts.filter((d) => ids.has(d.id)).map((d) => {
        const { shelf, item } = draftItem(d);
        const word = wordOn(step, d, job.id);
        const spoke = obj(d.said);
        const changes = step === 'facts' && word === 'passed' ? arr(spoke.changes).map(str).filter(Boolean) : [];
        const s = changes.length ? said('Passed after changes', 'good', `Put right: ${changes.join('; ')}`) : TYPED[step][word];
        return out(item, { ...s, why: word === 'out' || word === 'none' ? d.reason : step === 'judge' ? str(obj(spoke.judge).why) : s.why }, 'daily-challenges', shelf);
      });
    }
    case 'goal_draw': case 'goal_check': case 'goal_facts': case 'goal_read': case 'goal_look': {
      const step = job.kind.slice('goal_'.length) as GoalStep;
      return found.goals.filter((g) => g.id === str(input.board)).map((g) => {
        const word = goalWord(step, g, job.id);
        const why = str(obj(obj(g.said)[step]).why);
        return out(goalItem(g), { ...DRAWN[step][word], why: ['out', 'clip', 'none'].includes(word) ? g.reason : why }, 'guess-the-goal', 'goals');
      });
    }
    case 'transfer_news':
      return arr(found.transfers.find((t) => t.job_id === job.id)?.moves).map(obj).map((m, i) =>
        out({ ...plainItem(String(i), `${str(m.name)}: ${str(m.from) || '?'} → ${str(m.to)}`, [arr(m.sites).map(str).join(', ')]), sources: arr(m.pages).map(str) }, m.confirmed === true ? said('Confirmed', 'good') : said('One site so far', 'warn'), null));
    case 'transfer_played':
      return arr(found.transfers.find((t) => t.job_id === job.id)?.men).map(obj).map((m, i) =>
        out({ ...plainItem(String(i), `${str(m.name)}: has he played for ${str(m.to)}?`, [str(m.match)]), sources: str(m.url) ? [str(m.url)] : [] }, PLAYED[str(m.played)] ?? said('Not sure', 'plain'), null));
    case 'answer_hunt': {
      const hunt = found.hunts.find((h) => h.id === str(input.hunt));
      const refused = arr(hunt?.refused).map(obj);
      const asked = arr(input.questions).map(obj);
      if (input.step === 'check') {
        const checked = new Map(arr(hunt?.checked).map(obj).map((c) => [str(c.n), c]));
        return arr(input.claims).map(obj).flatMap((claim) => {
          const c = checked.get(str(claim.n));
          if (!c) return [];
          const item = { ...plainItem(str(claim.n), `${str(claim.answer)}: ${str(asked.find((q) => str(q.n) === str(claim.question))?.ask).slice(0, 400)}`), sources: str(c.page) ? [str(c.page)] : [] };
          return [out(item, { ...(CHECKED[str(c.fits)] ?? said('Not sure', 'plain')), why: str(c.why) }, null)];
        });
      }
      const tried = arr(hunt?.answers).map(obj);
      return asked.flatMap((q) => {
        const names = tried.filter((a) => str(a.n) === str(q.n)).map((a) => str(a.answer));
        if (!names.length) return [];
        const no = refused.filter((r) => Number(r.question) === Number(q.n) - 1).map((r) => str(r.answer));
        return [out(plainItem(str(q.n), str(q.ask).slice(0, 400), [names.join(', ')], [`${count(names.length, 'answer')} tried`]),
          no.length ? { ...said(`The game refuses ${no.length}`, 'warn'), why: no.join(', ') } : said('The game takes them all', 'good'), null)];
      });
    }
    default: return [];
  }
}
