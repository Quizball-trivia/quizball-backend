import { z } from 'zod';
import { cut, languageFaults, sidesOf, simple, yearsIn } from './harness.goal-texts.js';

// What stands in for a person's look at a drawn goal. A reader of another make than the one who drew it gets the pictures
// of the clip, not the board and not the goal's name, and says what he sees; what our football database knows of the goal
// comes from the data server. No model compares them: this file does, and any difference keeps the goal out of the game.

type Spot = [number, number];
const spot = z.tuple([z.number(), z.number()]);

/** The drawing as it was measured, in seconds of the clip. */
export const measuredSchema = z.object({
  build_start_s: z.number(), goal_s: z.number(),
  orientation: z.object({ attack_on_screen: z.string() }).partial().nullish().catch(null),
  players: z.array(z.object({ id: z.string(), team: z.enum(['attack', 'defense', 'keeper']), at: spot })).min(2),
  steps: z.array(z.object({ kind: z.enum(['pass', 'carry', 'run', 'shot']), player: z.string(), to: spot, duration: z.number(), withPrev: z.boolean().nullish() })).min(2),
});
export type Measured = z.infer<typeof measuredSchema>;

const orNull = <T extends z.ZodTypeAny>(t: T) => t.nullish().catch(null);
/** What the blind reader says he sees; what he could not see is null, and a move he could not follow has no `ball`. */
export const readSchema = z.object({
  followed: z.boolean(), problem: z.string().catch(''), attack_on_screen: orNull(z.string()), start: orNull(z.string()),
  ball: z.array(z.object({ s: orNull(z.number()), do: z.enum(['pass', 'carry', 'shot', 'touch']), man: z.string(), from: orNull(spot), to: orNull(spot) })).max(40),
  men: z.record(z.string(), z.number().nullable()).catch({}), goal_s: orNull(z.number()), finish: z.object({ side: orNull(z.enum(['left', 'middle', 'right'])) }),
  clock: orNull(z.string()), clock_s: orNull(z.number()), score_before: orNull(z.string()), score_after: orNull(z.string()), caption: orNull(z.string()),
});
export type BlindRead = z.infer<typeof readSchema>;

/** One goal in our football database (harness.goal_facts). */
export const goalFactsSchema = z.object({
  scorer: z.string().min(1), assist: z.string().nullable(), played: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), minute: z.number().int().min(1).max(130), added: z.number().int().min(0).max(30).nullable(),
  /** The score with this goal, home side first; and which side scored it. */
  score: z.tuple([z.number().int(), z.number().int()]), side: z.enum(['home', 'away']), home: z.string(), away: z.string(),
  /** Every name our database has for each side, the full one too. */
  home_names: z.array(z.string().min(1)).min(1).max(40), away_names: z.array(z.string().min(1)).min(1).max(40),
  shirt: z.number().int().nullable(), assist_shirt: z.number().int().nullable(),
  /** Who wore which number on his side that day; empty when nobody wrote it down. */
  team: z.array(z.tuple([z.number().int(), z.string()])).max(40),
  /** Which of his goals in this match it is, and how many he scored in it. */
  nth: z.number().int().min(1), of: z.number().int().min(1), source: z.string(),
});
export type GoalFacts = z.infer<typeof goalFactsSchema>;

/** How far two honest readers of the same pictures may be apart, in metres and seconds. On the first 15 goals the right ones were within 6.2 m and 0.1 s; a mirrored board, or a pass from another man, is farther. */
export const APART = { pass: 7, shot: 4, end: 2, pass_s: 0.4, goal_s: 0.5, middle: 1.9 };
const HALF = 34;

/** One man's time on the ball: where it came to him, and where and when it left him. */
interface Spell { man: string; got: Spot; left: Spot; at: number; shot: boolean }
/** What the reader could not see. No distance to it is small enough. */
const UNSEEN: Spot = [Number.NaN, Number.NaN];
const OTHER = '#';

/** Pure: who has the ball, one after another, on the board, at the seconds at which the game plays it. `over`: when the ball arrives at the end. */
export function spellsOfBoard(b: Measured): { spells: Spell[]; end: Spot; over: number } {
  const team = new Map(b.players.map((p) => [p.id, p.team]));
  const spells: Spell[] = [];
  let [next, last, over] = [b.build_start_s, b.build_start_s, Number.NaN];
  let ball = b.players.find((p) => p.id === b.steps.find((s) => s.kind !== 'run')?.player)?.at ?? [0, 0];
  for (const s of b.steps) {
    const t = s.withPrev ? last : next;
    if (!s.withPrev) last = t;
    next = Math.max(next, t + s.duration);
    if (s.kind === 'run') continue;
    const man = team.get(s.player) === 'attack' ? s.player : OTHER;
    const mine = spells.at(-1);
    // Who passes to himself keeps it.
    const open = mine?.man === man ? mine : undefined;
    const now = open ?? { man, got: ball, left: ball, at: Number.NaN, shot: false };
    if (!open) spells.push(now);
    if (s.kind === 'carry') { now.left = s.to; now.shot = false; }
    else { now.left = ball; now.at = t; now.shot = s.kind === 'shot'; }
    ball = s.to;
    over = t + s.duration;
  }
  return { spells, end: ball, over };
}

/** Pure: the same from what the reader wrote. */
export function spellsOfRead(r: BlindRead): Spell[] {
  const spells: Spell[] = [];
  let arrived: Spot | null = null;
  for (const e of r.ball) {
    const man = e.do === 'touch' || /^opp/i.test(e.man) ? OTHER : e.man;
    const mine = spells.at(-1);
    const open = mine?.man === man ? mine : undefined;
    const from = e.from ?? UNSEEN;
    const now = open ?? { man, got: arrived ?? from, left: from, at: Number.NaN, shot: false };
    if (!open) spells.push(now);
    if (e.do === 'carry') { now.left = e.to ?? UNSEEN; now.shot = false; }
    else { now.left = from; now.at = e.s ?? Number.NaN; now.shot = e.do === 'shot'; }
    arrived = e.to ?? null;
  }
  return spells;
}

/** The men as they come on the ball: A, B, A. */
const pattern = (spells: readonly Spell[]): string => {
  const seen: string[] = [];
  return spells.map((s) => { if (s.man === OTHER) return OTHER; if (!seen.includes(s.man)) seen.push(s.man); return String.fromCharCode(65 + seen.indexOf(s.man)); }).join(' ');
};
const far = (a: Spot, b: Spot, metres: number) => !(Math.hypot(a[0] - b[0], a[1] - b[1]) <= metres);
const at = (p: Spot) => (Number.isNaN(p[0]) ? 'a place nobody can see' : `${Math.round(p[0])} m from their left touchline and ${Math.round(105 - p[1])} m from the goal line`);
const second = (s: number) => (Number.isNaN(s) ? 'at a second nobody can see' : `at ${s.toFixed(1)} s`);
const plain = (s: string) => simple(s.replace(/&/g, ' and ')).replace(/[^a-z0-9]+/g, ' ').trim();
const within = (a: string, b: string) => plain(a) !== '' && plain(a).split(' ').every((w) => plain(b).split(' ').includes(w));
/** Also where one list puts the family name first or leaves a name out. Two brothers are two men. */
const sameMan = (a: string, b: string) => within(a, b) || within(b, a);

/** `say`: for a person. `look`: for the one who draws it again, without what the reader saw: two who told each other prove nothing. */
interface Difference { say: string; look: string }
/** Pure: where the drawing and the reader do not agree. */
export function apart(b: Measured, r: BlindRead): Difference[] {
  const out: Difference[] = [];
  const not = (say: string, look: string) => { out.push({ say, look }); };
  const [mine, theirs] = [spellsOfBoard(b), spellsOfRead(r)];
  const [a, c] = [pattern(mine.spells), pattern(theirs)];
  const opposite = (x: string, y: string) => (x === 'left' && y === 'right') || (x === 'right' && y === 'left');
  if (r.attack_on_screen == null) not('The second reader could not tell which way they attack', 'which way they attack on the screen, and so what is left and right');
  else if (opposite(b.orientation?.attack_on_screen ?? '', r.attack_on_screen)) not(`The board says they attack to the ${b.orientation!.attack_on_screen} of the screen, the second reader says to the ${r.attack_on_screen}`, 'which way they attack on the screen, and so what is left and right');
  if (a !== c) not(`The ball goes ${a} on the board and ${c} for the second reader (each letter is a man, # an opponent)`, 'who has the ball one after another: every pass, every touch of an opponent, and whether one man is drawn as two');
  else {
    mine.spells.forEach((m, i) => {
      const o = theirs[i]!;
      const who = `Man ${i + 1} on the ball`;
      const verb = m.shot ? 'shoots' : 'passes';
      if (m.shot !== o.shot) not(`${who} ${verb} on the board; for the second reader he ${o.shot ? 'shoots' : 'does not shoot'}`, `whether man ${i + 1} on the ball passes or shoots`);
      if (i > 0 && far(m.got, o.got, APART.pass)) not(`${who} gets it ${at(m.got)} on the board, ${at(o.got)} for the second reader`, `where man ${i + 1} on the ball gets it`);
      if (far(m.left, o.left, m.shot ? APART.shot : APART.pass)) not(`${who} ${verb} ${at(m.left)} on the board, ${at(o.left)} for the second reader`, `where man ${i + 1} on the ball ${verb}`);
      if (!(Math.abs(m.at - o.at) <= APART.pass_s)) not(`${who} ${verb} at ${m.at.toFixed(1)} s on the board, ${second(o.at)} for the second reader`, `at which second man ${i + 1} on the ball ${verb}`);
    });
  }
  if (!(Math.abs(b.goal_s - (r.goal_s ?? Number.NaN)) <= APART.goal_s)) not(`The ball is in at ${b.goal_s.toFixed(1)} s on the board, ${second(r.goal_s ?? Number.NaN)} for the second reader`, 'at which second the ball is in the goal');
  else if (!(Math.abs(mine.over - r.goal_s!) <= APART.goal_s)) not(`The ball arrives at ${mine.over.toFixed(1)} s on the board, ${second(r.goal_s!)} for the second reader`, 'how long the shot flies');
  // Seen by the man who shoots, a small x is his left.
  const off = mine.end[0] - HALF;
  const { side } = r.finish;
  const where = r.ball.at(-1)?.to?.[0] ?? Number.NaN;
  const corner = 'on which side of the goal the ball goes in';
  if (side == null || Number.isNaN(where)) not('The second reader could not see where the ball goes in', corner);
  else if ((side === 'left' && off > 0.8) || (side === 'right' && off < -0.8) || (side === 'middle' && Math.abs(off) > APART.middle)) not(`The ball goes in ${Math.abs(off).toFixed(1)} m to the ${off < 0 ? 'left' : 'right'} of the middle on the board; the second reader says ${side}`, corner);
  else if (Math.abs(where - mine.end[0]) > APART.end) not(`The ball goes in ${Math.abs(where - mine.end[0]).toFixed(1)} m from where the second reader saw it`, corner);
  return out;
}

const scoreOf = (s: string | null | undefined): [number, number] | null => { const m = /(\d{1,2})\s*[-–:]\s*(\d{1,2})/.exec(s ?? ''); return m ? [Number(m[1]), Number(m[2])] : null; };
type Score = readonly [number, number];
/** Pure: whether the score on the screen goes to the one with this goal; null when it says nothing. The graphic may name the away side first, before and after alike; that is no fault, but no proof either. */
function scoreFits(r: BlindRead, f: GoalFacts): boolean | null {
  const [before, after] = [scoreOf(r.score_before), scoreOf(r.score_after)];
  if (!before && !after) return null;
  const was = scoreBefore(f);
  const same = (x: Score | null, y: Score) => !x || (x[0] === y[0] && x[1] === y[1]);
  const turned = ([h, a]: Score): Score => [a, h];
  if (same(before, was) && same(after, f.score)) return true;
  return same(before, turned(was)) && same(after, turned(f.score)) ? null : false;
}
const scoreBefore = (f: GoalFacts): Score => (f.side === 'home' ? [f.score[0] - 1, f.score[1]] : [f.score[0], f.score[1] - 1]);

/** Pure: whether the clock on the screen can stand there when this goal is scored. Some clocks start again after half-time, and some stop at 45 or 90. */
function clockFits(r: BlindRead, f: GoalFacts): boolean | null {
  const m = /^\s*(\d{1,3})\s*[:.']\s*(\d{2})?/.exec(r.clock ?? '');
  if (!m) return null;
  const shown = Number(m[1]) + (Number(m[2] ?? 0) + (r.clock_s == null || r.goal_s == null ? 0 : r.goal_s - r.clock_s)) / 60 + 1;
  const bases = f.minute > 105 ? [0, 45, 90, 105] : f.minute > 90 ? [0, 45, 90] : f.minute > 45 ? [0, 45] : [0];
  return bases.some((from) => shown >= f.minute - from - 0.5 && shown <= f.minute - from + (f.added ?? 0) + 2);
}

export interface GoalSeen { slug?: string; scorer: string; match_label: string; year: number; goal_ordinal: number; title: unknown; options: unknown }
/** Whether “A vs B” are these two sides, each by a whole name our database has for it. */
function playedBy(match: string, facts: GoalFacts): boolean {
  const two = sidesOf(match);
  const is = (name: string, all: readonly string[]) => all.some((n) => plain(n) === plain(name));
  return two !== null && ((is(two[0], facts.home_names) && is(two[1], facts.away_names)) || (is(two[1], facts.home_names) && is(two[0], facts.away_names)));
}
/** One long word the same: enough to doubt a wrong answer, never to believe the right one. */
const touches = (name: string, text: string) => plain(name).split(' ').some((w) => w.length > 2 && plain(text).split(' ').includes(w));
const couldBe = (match: string, facts: GoalFacts) => sidesOf(match) === null || playedBy(match, facts) || [facts.home_names, facts.away_names].every((all) => all.some((n) => touches(n, match)));
const optionsSchema = z.array(z.object({ text: z.object({ en: z.string().min(1) }).passthrough(), is_correct: z.boolean() })).min(2);
/** Pure: whether the one answer that counts as right is this goal, and none of the others is, in every language. An answer reads “scorer — match, year”, and so does the title. */
export function answerFaults(goal: GoalSeen, facts: GoalFacts): string[] {
  const read = optionsSchema.safeParse(goal.options);
  if (!read.success) return ['The answers cannot be read'];
  const right = read.data.filter((o) => o.is_correct);
  if (right.length !== 1) return [`${right.length} answers count as right; it has to be one`];
  const him = (name: string) => within(name, facts.scorer) || (sameMan(goal.scorer, facts.scorer) && within(name, goal.scorer));
  const year = Number(facts.played.slice(0, 4));
  const out: string[] = [];
  const title = z.object({ en: z.string() }).safeParse(goal.title);
  for (const [what, said] of [['answer that counts as right', right[0]!.text.en], ['title', title.success ? title.data.en : '']] as const) {
    const { name, match } = cut(said);
    if (!him(name)) out.push(`The ${what} is “${said}”; our football database says ${facts.scorer} scored it`);
    if (!playedBy(match, facts)) out.push(`The ${what} is “${said}”; our football database says it was ${facts.home} against ${facts.away}`);
    if (!yearsIn(match).length || yearsIn(match).some((y) => y !== year)) out.push(`The ${what} is “${said}”; our football database says it was in ${year}`);
  }
  for (const o of read.data) {
    const { name, match } = cut(o.text.en);
    const years = yearsIn(match);
    if (!o.is_correct && (him(name) || touches(facts.scorer, name)) && couldBe(match, facts) && (!years.length || years.includes(year))) out.push(`“${o.text.en}” counts as wrong, and it is the same goal`);
  }
  // The other languages are read against the English ones, so those have to be right first.
  return out.length ? out : languageFaults(goal.title, read.data, { scorer: [facts.scorer, goal.scorer], home: facts.home_names, away: facts.away_names, year });
}

/** Pure: whether the goal, the board and what is on the screen fit what our football database knows. `proof`: what on the screen shows that it is this goal. */
export function againstFacts(goal: GoalSeen, b: Measured, r: BlindRead, facts: GoalFacts | null): { wrong: string[]; proof: string[] } {
  if (!facts) return { wrong: ['Our football database does not know this goal, so its scorer, minute and score could not be checked'], proof: [] };
  const [wrong, proof]: [string[], string[]] = [[], []];
  if (!sameMan(goal.scorer, facts.scorer)) wrong.push(`Our football database says ${facts.scorer} scored it, not ${goal.scorer}`);
  if (Number(facts.played.slice(0, 4)) !== goal.year) wrong.push(`Our football database says it was in ${facts.played.slice(0, 4)}, not ${goal.year}`);
  if (!playedBy(goal.match_label, facts)) wrong.push(`Our football database says it was ${facts.home} against ${facts.away}; the goal says ${goal.match_label}`);
  wrong.push(...answerFaults(goal, facts));
  const spells = spellsOfBoard(b).spells;
  const [last, before] = [spells.at(-1), spells.at(-2)];
  // Lists spell a name with one letter or two of the same.
  const once = (s: string) => s.replace(/(.)\1/g, '$1');
  const isHim = (id: string, name: string) => plain(name).split(' ').filter((w) => w.length > 2).map(once).some((w) => once(id).includes(w) || (id.length > 3 && w.includes(once(id))));
  const unnamed = (id: string) => /^[a-z]{0,2}\d+$/.test(id);
  if (!last?.shot || last.man === OTHER || !isHim(last.man, facts.scorer)) wrong.push(`${last?.man ?? 'Nobody'} shoots on the board; our football database says ${facts.scorer} scored`);
  if (facts.assist && before && before.man !== OTHER && !unnamed(before.man) && !isHim(before.man, facts.assist)) wrong.push(`${before.man} gives the last pass on the board; our football database says ${facts.assist} did`);

  const shirtOf = (man: string | undefined) => (man === undefined || man === OTHER ? null : r.men[man] ?? null);
  const seen = spellsOfRead(r);
  const shirt = shirtOf(seen.at(-1)?.man);
  if (shirt !== null && facts.shirt !== null) { if (shirt === facts.shirt) proof.push(`number ${shirt} shoots`); else wrong.push(`Number ${shirt} shoots in the clip; ${facts.scorer} wore ${facts.shirt}`); }
  const helper = seen.length > 1 ? shirtOf(seen.at(-2)!.man) : null;
  if (helper !== null && facts.assist && facts.assist_shirt !== null && helper !== facts.assist_shirt) wrong.push(`Number ${helper} gives the last pass in the clip; ${facts.assist} wore ${facts.assist_shirt}`);
  // The numbers of the others too: the man on the board has to be the one who wore it.
  const wore = new Map(facts.team);
  let others = 0;
  if (seen.length === spells.length) seen.slice(0, -1).forEach((o, i) => {
    const [n, id] = [shirtOf(o.man), spells[i]!.man];
    const name = n === null ? undefined : wore.get(n);
    if (n === null || !wore.size || id === OTHER || id === last?.man) return;
    if (!name) wrong.push(`Number ${n} has the ball in the clip; nobody of his side wore it in this match`);
    else if (unnamed(id)) return;
    else if (isHim(id, name)) others += seen.findIndex((x) => x.man === o.man) === i ? 1 : 0;
    else wrong.push(`Number ${n} has the ball in the clip, that is ${name}; the board has ${id}`);
  });
  if (others > 1) proof.push(`${others} shirt numbers are those of the men on the board`);
  if (r.caption && plain(facts.scorer).split(' ').some((w) => w.length > 3 && plain(r.caption!).split(' ').includes(w))) proof.push('his name is on the screen');
  const clock = clockFits(r, facts);
  if (clock === false) wrong.push(`The clock on the screen says ${r.clock}; our football database says minute ${facts.minute}`);
  const score = scoreFits(r, facts);
  if (score === false) wrong.push(`The score on the screen goes from ${r.score_before ?? '?'} to ${r.score_after ?? '?'}; our football database says from ${scoreBefore(facts).join('-')} to ${facts.score.join('-')}`);
  if (clock === true) proof.push(`the clock says ${r.clock}`);
  if (score === true) proof.push(`the score goes to ${facts.score.join('-')}`);
  // A name or a number shows who, but not which of his goals; a clock alone, or a score alone, could be another match.
  const who = proof.some((p) => /^number|^his name|shirt numbers/.test(p));
  if (!((clock === true && score === true) || (who && (facts.of === 1 || clock === true || score === true)))) wrong.push('Nothing on the screen (name, shirt number, clock and score) shows that it is this goal');
  return { wrong, proof };
}

/** What the game shows of a drawing: the same men and steps, only slower. */
const stepsSchema = z.array(z.object({ kind: z.string(), player: z.string(), to: spot, via: spot.nullish(), loft: z.number().nullish(), withPrev: z.boolean().nullish(), delay: z.number().nullish(), duration: z.number() }));
const playersSchema = z.array(z.object({ id: z.string(), team: z.string(), at: spot }));
const drawingSchema = z.object({ players: playersSchema, steps: stepsSchema, build_start_s: z.number(), goal_s: z.number() });
const playedSchema = z.object({ players: playersSchema, steps: stepsSchema, start: z.number(), goal: z.number(), pace: z.number().min(1) });
/** The game draws nobody behind the goal line or far beside the pitch, and rounds. */
const onPitch = ([x, y]: Spot): Spot => [Math.min(71, Math.max(-3, x)), Math.min(105, Math.max(0, y))];
const near = (drawn: Spot, played: Spot) => !far(onPitch(drawn), played, 0.1);
/** Pure: the read is about the measured board; players get the other one. */
export function samePlay(board: unknown, game: unknown): boolean {
  const [b, g] = [drawingSchema.safeParse(board), playedSchema.safeParse(game)];
  if (!b.success || !g.success || b.data.players.length !== g.data.players.length || b.data.steps.length !== g.data.steps.length) return false;
  if (b.data.build_start_s !== g.data.start || b.data.goal_s !== g.data.goal) return false;
  const player = (p: z.infer<typeof playersSchema>[number], q: z.infer<typeof playersSchema>[number]) => p.id === q.id && p.team === q.team && near(p.at, q.at);
  return b.data.players.every((p, i) => player(p, g.data.players[i]!)) && b.data.steps.every((s, i) => {
    const t = g.data.steps[i]!;
    return s.kind === t.kind && s.player === t.player && near(s.to, t.to) && (s.via && t.via ? near(s.via, t.via) : !s.via && !t.via) && (s.loft ?? null) === (t.loft ?? null)
      // The game knows no pause before a step.
      && Boolean(s.withPrev) === Boolean(t.withPrev) && !s.delay && !t.delay && Math.abs(Math.max(0.3, s.duration * g.data.pace) - t.duration) <= 0.03;
  });
}

/** `look`: what a new drawing could put right; empty when it could not, or when there is nothing. `leave`: lines under the goal that nobody can vouch for, so they do not go in with it. */
export interface GateWord { ok: boolean; reasons: string[]; look: string[]; proof: string[]; leave?: Array<{ about: 'bonus'; why: string }> }
/** Pure: the whole gate. Only a drawing without a single difference is let through. */
export function gate(goal: GoalSeen, board: unknown, read: unknown, facts: unknown): GateWord {
  const [b, r, f] = [measuredSchema.safeParse(board), readSchema.safeParse(read), z.array(goalFactsSchema).min(1).max(6).safeParse(facts)];
  const no = (reason: string): GateWord => ({ ok: false, reasons: [reason], look: [], proof: [] });
  if (!b.success) return no('The drawing has no seconds of a clip, so it was not drawn from one');
  if (!r.success) return no('The second reader’s answer cannot be read');
  const asked = f.success ? f.data.filter((one) => one.nth === goal.goal_ordinal) : [];
  const known = againstFacts(goal, b.data, r.data, asked[0] ?? null);
  if (asked.length > 1) known.wrong.push(`He scored in more than one such match that year (${asked.map((one) => one.played).join(', ')}), so it is not known which goal is meant`);
  else if (asked[0]) {
    const others = f.data!.filter((one) => one.played === asked[0]!.played && one.nth !== asked[0]!.nth);
    if (others.length !== asked[0].of - 1) known.wrong.push('Our football database does not have all his goals of this match, so they could not be told apart');
    for (const one of others) if (clockFits(r.data, one) !== false && scoreFits(r.data, one) !== false) known.wrong.push(`What is on the screen also fits his goal number ${one.nth} of this match, in minute ${one.minute}; asked is number ${goal.goal_ordinal}`);
  }
  const differ = apart(b.data, r.data);
  const lost = r.data.followed ? [] : [`The second reader could not follow the move at normal speed: ${r.data.problem || 'no reason given'}`];
  const reasons = [...lost, ...differ.map((d) => d.say), ...known.wrong];
  return { ok: reasons.length === 0, reasons, look: lost.length ? [] : differ.map((d) => d.look), proof: known.proof };
}
