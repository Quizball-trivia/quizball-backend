import { z } from 'zod';
import { builtTexts, goalNamedSchema, isNamed, namedSchema, personSchema, simple, yearsIn, type Built, type Named } from './harness.goal-texts.js';

// What stands in for a person's look at a drawn goal. A reader of another make than the one who drew it gets the pictures
// of the clip, not the board and not the goal's name, and says what he sees; what our football database knows of the goal
// comes from the data server. No model compares them: this file does. It only believes what is shown: every field it uses
// has to be there, be well formed and be the same. Whatever is unknown, broken or missing waits for a person.

type Spot = [number, number];
const spot = z.tuple([z.number().finite().min(-10).max(78), z.number().finite().min(-3).max(108)]);
const toWhere = z.enum(['left', 'right', 'away', 'towards_camera']);

/** The drawing as it was measured, in seconds of the clip. */
export const measuredSchema = z.object({
  build_start_s: z.number().min(0), goal_s: z.number().positive(), orientation: z.object({ attack_on_screen: toWhere }),
  players: z.array(z.object({ id: z.string().min(1), team: z.enum(['attack', 'defense', 'keeper']), at: spot })).min(2),
  steps: z.array(z.object({ kind: z.enum(['pass', 'carry', 'run', 'shot']), player: z.string(), to: spot, duration: z.number().positive(), withPrev: z.boolean().optional() })).min(1),
}).refine((b) => new Set(b.players.map((p) => p.id)).size === b.players.length && b.steps.every((s) => b.players.some((p) => p.id === s.player)), { message: 'a step or a man is there twice or not at all' });
export type Measured = z.infer<typeof measuredSchema>;

const LETTER = /^[A-Z]$/;
const OPPONENT = /^opp(?:onent)?$/i;
const CLOCK = /^(\d{1,3}):([0-5]\d)$/;
const SCORE = /^(\d{1,2})\s?[-–:]\s?(\d{1,2})$/;
/** Pure: what somebody says stood in his way; empty when he says there was nothing. A yes with such a word beside it is a no. */
export const troubleIn = (v: unknown): string => {
  const said = v == null ? '' : typeof v === 'string' ? v.trim() : JSON.stringify(v);
  return /^(none|no|nothing|empty|n\/a|ok|-+)[.!]?$/i.test(said) ? '' : said;
};
/** What the blind reader says he sees. `null` stands for “not on the screen”, and only where that can be; it proves nothing. */
export const readSchema = z.object({
  followed: z.literal(true), attack_on_screen: toWhere,
  ball: z.array(z.object({ s: z.number().finite(), do: z.enum(['pass', 'carry', 'shot', 'touch']), man: z.string().refine((m) => LETTER.test(m) || OPPONENT.test(m)), from: spot, to: spot })).min(1).max(40),
  men: z.record(z.string().regex(LETTER), z.number().int().min(1).max(99).nullable()), goal_s: z.number().finite(), finish: z.object({ side: z.enum(['left', 'middle', 'right']) }),
  clock: z.string().regex(CLOCK).nullable(), clock_s: z.number().finite().nullable(), score_before: z.string().regex(SCORE).nullable(), score_after: z.string().regex(SCORE).nullable(), caption: z.string().trim().min(1).nullable(),
  /** The numbers of men of the scoring side who are not on the ball; and the two sides, when the screen writes them. */
  off_ball: z.array(z.number().int().min(1).max(99)).max(22),
  sides: z.object({ scoring: z.string().min(1).nullable(), other: z.string().min(1).nullable(), by: z.enum(['score', 'stadium']).nullable() }).nullable(),
}).refine((r) => r.ball.every((e) => OPPONENT.test(e.man) || e.man in r.men) && Object.keys(r.men).every((m) => r.ball.some((e) => e.man === m)), { message: 'other men than those on the ball', path: ['men'] })
  .refine((r) => !Object.values(r.men).some((n) => n !== null && r.off_ball.includes(n)), { message: 'one number on two men', path: ['off_ball'] })
  .refine((r) => (r.clock === null) === (r.clock_s === null), { message: 'a clock without its second', path: ['clock_s'] })
  .refine((r) => r.ball.every((e, i) => i === 0 || e.s >= r.ball[i - 1]!.s), { message: 'seconds that go back', path: ['ball'] });
export type BlindRead = z.infer<typeof readSchema>;

const shirt = z.number().int().min(1).max(99);
/** One goal in our football database (harness.goal_facts). */
export const goalFactsSchema = z.object({
  scorer: z.string().min(1), assist: z.string().min(1).nullable(), played: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), minute: z.number().int().min(1).max(130), added: z.number().int().min(0).max(30).nullable(),
  /** The score with this goal, home side first; and which side scored it. */
  score: z.tuple([z.number().int().min(0), z.number().int().min(0)]), side: z.enum(['home', 'away']), home: z.string().min(1), away: z.string().min(1),
  /** Every name we have stored for these three, by language. */
  names: z.object({ scorer: namedSchema, home: namedSchema, away: namedSchema }),
  person: personSchema,
  shirt: shirt.nullable(), assist_shirt: shirt.nullable(),
  /** In all matches we have, the score went this one step with a goal of his for this side only here. */
  only_step: z.boolean().default(false),
  /** Who wore which number on his side that day; empty when nobody wrote it down. */
  team: z.array(z.tuple([shirt, z.string().min(1)])).max(40),
  /** Which of his goals in this match it is, how many he scored in it, and how many against this side in this year. */
  nth: z.number().int().min(1), of: z.number().int().min(1), all: z.number().int().min(1), source: z.string().min(1),
  /** The goal as the game had it when it was looked up. */
  asked: z.object({ scorer: z.string(), match_label: z.string(), year: z.number().int() }),
  /** His goals against the same side in all other years; null when our records do not cover them all. */
  elsewhere: z.array(z.object({ played: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), minute: z.number().int().min(1).max(130), added: z.number().int().min(0).max(30).nullable() })).max(60).nullable(),
  /** Three other goals that were scored, for the wrong answers; none when there are no names to write. */
  wrong: z.array(goalNamedSchema).max(3),
  /** The video our very clip was cut from, as its site shows it. */
  video: z.object({ clip: z.string().min(1), title: z.string(), channel: z.string() }).optional(),
}).refine((f) => ours(f) > 0, { message: 'a goal that is not in the score' })
  // The names are what the answers are held against, so the row has to be about the man and the sides they belong to.
  .refine((f) => isNamed(f.scorer, f.names.scorer) && isNamed(f.home, f.names.home) && isNamed(f.away, f.names.away) && !isNamed(f.home, f.names.away) && !isNamed(f.away, f.names.home), { message: 'names of another man or side' })
  .refine((f) => f.team.every(([n, name]) => (n === f.shirt) === isNamed(name, f.names.scorer)), { message: 'another shirt in the list of his side' });
const ours = (f: { score: readonly number[]; side: 'home' | 'away' }) => f.score[f.side === 'home' ? 0 : 1]!;
export type GoalFacts = z.infer<typeof goalFactsSchema>;

/** How far two honest readers of the same pictures may be apart, in metres and seconds. On the first 15 goals the right ones were within 6.2 m and 0.1 s; a mirrored board, or a pass from another man, is farther. */
export const APART = { pass: 7, shot: 4, end: 2, pass_s: 0.4, goal_s: 0.5, middle: 1.9 };
const HALF = 34;

/** One man's time on the ball: where it came to him, and where and when it left him. */
interface Spell { man: string; got: Spot; left: Spot; at: number; shot: boolean }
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
    const man = e.do === 'touch' || OPPONENT.test(e.man) ? OTHER : e.man;
    const mine = spells.at(-1);
    const open = mine?.man === man ? mine : undefined;
    const now = open ?? { man, got: arrived ?? e.from, left: e.from, at: Number.NaN, shot: false };
    if (!open) spells.push(now);
    if (e.do === 'carry') { now.left = e.to; now.shot = false; }
    else { now.left = e.from; now.at = e.s; now.shot = e.do === 'shot'; }
    arrived = e.to;
  }
  return spells;
}

/** The men as they come on the ball: A, B, A. */
const pattern = (spells: readonly Spell[]): string => {
  const seen: string[] = [];
  return spells.map((s) => { if (s.man === OTHER) return OTHER; if (!seen.includes(s.man)) seen.push(s.man); return String.fromCharCode(65 + seen.indexOf(s.man)); }).join(' ');
};
const far = (a: Spot, b: Spot, metres: number) => !(Math.hypot(a[0] - b[0], a[1] - b[1]) <= metres);
const at = (p: Spot) => `${Math.round(p[0])} m from their left touchline and ${Math.round(105 - p[1])} m from the goal line`;
const second = (s: number) => (Number.isNaN(s) ? 'at no second' : `at ${s.toFixed(1)} s`);
const plain = (s: string) => simple(s.replace(/&/g, ' and ')).replace(/[^a-z0-9]+/g, ' ').trim();
const wordsOf = (s: string) => plain(s).split(' ').filter(Boolean);
/** A letter that `plain` drops: a name in it would go unseen. */
const hidden = (s: string) => /[^\P{L}a-z]/u.test(simple(s));
/** Between the posts and on the line, seen by the man who shoots. */
const MOUTH = { from: HALF - 3.66, to: HALF + 3.66 };
const inGoal = ([x, y]: Spot) => x >= MOUTH.from && x <= MOUTH.to && Math.abs(y - 105) <= 1;

/** `say`: for a person. `look`: for the one who draws it again, without what the reader saw: two who told each other prove nothing. */
interface Difference { say: string; look: string }
/** Pure: where the drawing and the reader do not agree. */
export function apart(b: Measured, r: BlindRead): Difference[] {
  const out: Difference[] = [];
  const not = (say: string, look: string) => { out.push({ say, look }); };
  const [mine, theirs] = [spellsOfBoard(b), spellsOfRead(r)];
  const [a, c] = [pattern(mine.spells), pattern(theirs)];
  const way = (w: string) => (w === 'away' ? 'away from the camera' : w === 'towards_camera' ? 'towards the camera' : `to the ${w} of the screen`);
  if (b.orientation.attack_on_screen !== r.attack_on_screen) not(`The board says they attack ${way(b.orientation.attack_on_screen)}, the second reader says ${way(r.attack_on_screen)}`, 'which way they attack on the screen, and so what is left and right');
  if (a !== c) not(`The ball goes ${a} on the board and ${c} for the second reader (each letter is a man, # an opponent)`, 'who has the ball one after another: every pass, every touch of an opponent, and whether one man is drawn as two');
  else {
    mine.spells.forEach((m, i) => {
      const o = theirs[i]!;
      const who = `Man ${i + 1} on the ball`;
      const verb = m.shot ? 'shoots' : 'passes';
      // A ball that an opponent stops is a shot for one and a pass for another; the pattern holds that he stops it.
      if (m.shot !== o.shot && mine.spells[i + 1]?.man !== OTHER) not(`${who} ${verb} on the board; for the second reader he ${o.shot ? 'shoots' : 'does not shoot'}`, `whether man ${i + 1} on the ball passes or shoots`);
      if (i > 0 && far(m.got, o.got, APART.pass)) not(`${who} gets it ${at(m.got)} on the board, ${at(o.got)} for the second reader`, `where man ${i + 1} on the ball gets it`);
      if (far(m.left, o.left, m.shot ? APART.shot : APART.pass)) not(`${who} ${verb} ${at(m.left)} on the board, ${at(o.left)} for the second reader`, `where man ${i + 1} on the ball ${verb}`);
      if (!(Math.abs(m.at - o.at) <= APART.pass_s)) not(`${who} ${verb} at ${m.at.toFixed(1)} s on the board, ${second(o.at)} for the second reader`, `at which second man ${i + 1} on the ball ${verb}`);
    });
  }
  if (!(Math.abs(b.goal_s - r.goal_s) <= APART.goal_s)) not(`The ball is in at ${b.goal_s.toFixed(1)} s on the board, ${second(r.goal_s)} for the second reader`, 'at which second the ball is in the goal');
  else if (!(Math.abs(mine.over - r.goal_s) <= APART.goal_s)) not(`The ball arrives at ${mine.over.toFixed(1)} s on the board, ${second(r.goal_s)} for the second reader`, 'how long the shot flies');
  const { side } = r.finish;
  const seen = r.ball.at(-1)!.to;
  const corner = 'on which side of the goal the ball goes in';
  // A small x is the left of the man who shoots.
  const beside = ([x]: Spot) => (side === 'left' && x > HALF + 0.8) || (side === 'right' && x < HALF - 0.8) || (side === 'middle' && Math.abs(x - HALF) > APART.middle);
  if (!inGoal(mine.end)) not(`The ball ends ${at(mine.end)} on the board, and that is not in the goal`, 'where the ball crosses the goal line, between the posts');
  else if (!inGoal(seen)) not(`The ball ends ${at(seen)} for the second reader, and that is not in the goal`, corner);
  else if (beside(mine.end) || beside(seen)) not(`The ball goes in ${Math.abs(mine.end[0] - HALF).toFixed(1)} m to the ${mine.end[0] < HALF ? 'left' : 'right'} of the middle on the board; the second reader says ${side}`, corner);
  else if (Math.abs(seen[0] - mine.end[0]) > APART.end) not(`The ball goes in ${Math.abs(seen[0] - mine.end[0]).toFixed(1)} m from where the second reader saw it`, corner);
  return out;
}

const scoreOf = (s: string): Score => { const m = SCORE.exec(s)!; return [Number(m[1]), Number(m[2])]; };
type Score = readonly [number, number];
/** Pure: whether the score on the screen goes to the one with this goal, home side first. Only both scores, before and after, prove it (null: one or none is there). */
function scoreFits(r: BlindRead, f: GoalFacts): boolean | null {
  const same = (shown: string | null, is: Score) => shown === null || scoreOf(shown).join() === is.join();
  if (!same(r.score_before, scoreBefore(f)) || !same(r.score_after, f.score)) return false;
  return r.score_before !== null && r.score_after !== null ? true : null;
}
const scoreBefore = (f: GoalFacts): Score => (f.side === 'home' ? [f.score[0] - 1, f.score[1]] : [f.score[0], f.score[1] - 1]);

/** Pure: whether the clock on the screen stands at the minute of this goal when it is scored; null: there is none. Some clocks stop at 45 or 90. */
function clockFits(r: BlindRead, f: GoalFacts): boolean | null {
  const m = CLOCK.exec(r.clock ?? '');
  if (!m) return null;
  const shown = Number(m[1]) + (Number(m[2]) + r.goal_s - r.clock_s!) / 60 + 1;
  return shown >= f.minute - 0.5 && shown <= f.minute + (f.added ?? 0) + 2;
}

/** The shirt number of the man who shoots, as the reader saw it. */
function shooterShirt(r: BlindRead): number | null {
  const last = spellsOfRead(r).at(-1);
  return last && last.man !== OTHER ? r.men[last.man] ?? null : null;
}
/** Whether the man who gave the last pass to this goal stands somewhere else when another one is seen to give it. */
const offBall = (r: BlindRead, f: GoalFacts): boolean => f.assist_shirt !== null && r.off_ball.includes(f.assist_shirt) && ![undefined, OTHER].includes(spellsOfRead(r).at(-2)?.man);
/** What the name written on the screen says of him: `all` of it is his, only the surname (perhaps with a first letter), or it is somebody else's; null: there is none. */
function captionSays(r: BlindRead, scorer: Named): 'all' | 'surname' | 'another' | null {
  if (r.caption === null) return null;
  if (hidden(r.caption)) return 'another';
  const said = wordsOf(r.caption.replace(/\d+/g, ' '));
  const his = scorer.latin.map(wordsOf).filter((n) => n.length > 0);
  const same = (a: readonly string[], b: readonly string[]) => a.length > 0 && a.join(' ') === b.join(' ');
  if (his.some((n) => n.length > 1 && same([...said].sort(), [...n].sort()))) return 'all';
  const surname = (n: readonly string[]) => [said, ...(said[0]?.length === 1 && n[0]?.startsWith(said[0]) ? [said.slice(1)] : [])].some((w) => w.length < Math.max(2, n.length) && same(w, n.slice(-w.length)));
  return his.some(surname) ? 'surname' : 'another';
}

/** Pure: the two sides as the reader read them. `wrong`: one he names that is not ours; `ours`, `theirs`: named by a stored name, and he says where he read it. Letters that may stand for the right one (“DUS”) are neither. */
function sidesSeen(r: BlindRead, f: GoalFacts): { wrong: string[]; ours: boolean; theirs: boolean } {
  const [ours, theirs] = f.side === 'home' ? [f.names.home, f.names.away] : [f.names.away, f.names.home];
  const seen = ([[r.sides?.scoring, ours, 'scores'], [r.sides?.other, theirs, 'plays against him']] as const).filter((s) => s[0]);
  const named = seen.filter(([name, who]) => isNamed(name!, who));
  const short = (name: string, who: Named) => { const letters = plain(name); return /^[a-z]{2,4}$/.test(letters) && who.latin.some((n) => new RegExp(`^${[...letters].join('.*')}`).test(plain(n))); };
  const has = (who: Named) => r.sides?.by != null && named.some((s) => s[1] === who);
  return { ours: has(ours), theirs: has(theirs), wrong: seen.filter((s) => !named.includes(s) && !short(s[0]!, s[1])).map(([name, , does]) => `The clip shows that ${name} ${does}; our football database says it was ${f.home} against ${f.away}, and ${f.side === 'home' ? f.home : f.away} scored`) };
}
/** Channels of those who own or show the matches, and the side whose own channel it is. A handle belongs to one owner; anybody can take the name shown beside it. */
const OFFICIAL = new Map<string, string | null>([['@fifa', null], ['@thefacup', null], ['@seriea', null], ['@cbssportsgolazo', null], ['@beinsportsusa', null], ['@england', 'England'], ['@arsenal', 'Arsenal'], ['@realmadrid', 'Real Madrid'], ['@mancity', 'Manchester City'], ['@liverpoolfc', 'Liverpool'], ['@stokecity', 'Stoke City']]);
/** Words of a video that shows more than one goal, or not this one alone. */
const MORE_THAN_ONE = /\b(?:goals|gols|goles|brace|hat ?trick|highlights|all|both|two|three|every goal|best|top|moments|compilation|comeback|season|skills|\d(?:st|nd|rd|th)|first|second|third|assist\w*)\b/;
/** What such a title may say beside his name, the two sides and the year. A word we do not know may be another man's name, also of one we have never heard of. */
const TITLE_WORDS = new Set('a an the in at of for from to on and with his s v vs x against goal gol golazo tor but scores scored solo free kick freekick volley header overhead bicycle chip strike shot long range stunning incredible amazing brilliant superb great wonder iconic unforgettable team angle every final finals semi quarter group stage round world cup copa del rey fa league champions premier serie europa euro euros european championship nations qualifier fifa uefa official full hd 4k 1080p'.split(' '));
/** Pure: what the video the clip was cut from proves: its title names him with his whole name and nobody else, the two sides, the year and one goal, an official channel shows it, and the reader found the same two sides written on the screen. It cannot tell two goals of his apart. */
function videoSays(goal: GoalSeen, r: BlindRead, f: GoalFacts): string | null {
  const [v, seen] = [f.video, r.sides];
  if (!v || !seen?.by || !seen.scoring || !seen.other || !goal.mirrored_url || ![goal.mirrored_url, goal.copied_from].includes(v.clip) || f.all !== 1) return null;
  const channel = v.channel.toLowerCase();
  if (!OFFICIAL.has(channel)) return null;
  const [own, title] = [OFFICIAL.get(channel), ` ${plain(v.title)} `];
  const says = (who: Named) => latin(who).some((n) => plain(n) !== '' && title.includes(` ${plain(n)} `));
  const side = (who: Named) => says(who) || (own != null && isNamed(own, who));
  const [ours, theirs] = f.side === 'home' ? [f.names.home, f.names.away] : [f.names.away, f.names.home];
  const him = latin(f.names.scorer).some((n) => wordsOf(n).length > 1 && title.includes(` ${plain(n)} `));
  const years = yearsIn(v.title);
  // A man may be called like a town: what names a side names nobody else.
  const rest = [...latin(ours), ...latin(theirs)].map(plain).sort((a, c) => c.length - a.length).reduce((t, n) => t.replaceAll(` ${n} `, ' | '), title);
  const whole = latin(f.names.scorer).filter((n) => wordsOf(n).length > 1).map(plain).sort((a, c) => c.length - a.length).reduce((t, n) => t.replaceAll(` ${n} `, ' | '), rest);
  const others = hidden(v.title) || whole.split(' ').some((w) => w !== '' && w !== '|' && !TITLE_WORDS.has(w) && !/^\d{1,4}$/.test(w)) || f.team.some(([n, name]) => n !== f.shirt && wordsOf(name).length > 0 && whole.includes(` ${wordsOf(name).at(-1)} `));
  const one = / (?:goal|gol|golazo|tor|but) /.test(title) && !MORE_THAN_ONE.test(title);
  return him && one && !others && side(ours) && side(theirs) && years.length > 0 && years.every((y) => y === Number(f.played.slice(0, 4)))
    && isNamed(seen.scoring, ours) && isNamed(seen.other, theirs) ? `“${v.title}” is the video of ${channel} it was cut from` : null;
}

/** `copied_from`: the address our clip was copied from, byte for byte. */
export interface GoalSeen { mirrored_url?: string | null; copied_from?: string | null; scorer: string; match_label: string; year: number; goal_ordinal: number }
const latin = (who: Named) => who.latin;

/** Pure: whether the goal, the board and what is on the screen fit what our football database knows. `proof`: what on the screen shows that it is this goal. */
export function againstFacts(goal: GoalSeen, b: Measured, r: BlindRead, facts: GoalFacts | null): { wrong: string[]; proof: string[] } {
  if (!facts) return { wrong: ['Our football database does not know this goal, so its scorer, minute and score could not be checked'], proof: [] };
  const [wrong, proof]: [string[], string[]] = [[], []];
  if (!isNamed(goal.scorer, facts.names.scorer)) wrong.push(`Our football database says ${facts.scorer} scored it, not ${goal.scorer}`);
  if (Number(facts.played.slice(0, 4)) !== goal.year) wrong.push(`Our football database says it was in ${facts.played.slice(0, 4)}, not ${goal.year}`);
  if (facts.asked.scorer !== goal.scorer || facts.asked.match_label !== goal.match_label || facts.asked.year !== goal.year) wrong.push(`The goal was looked up in our football database as ${facts.asked.scorer}, ${facts.asked.match_label} (${facts.asked.year}), and it says something else now`);
  const spells = spellsOfBoard(b).spells;
  const [last, before] = [spells.at(-1), spells.at(-2)];
  // Lists spell a name with one letter or two of the same; the drawer writes a man as one or more words of his name.
  const once = (s: string) => s.replace(/(.)\1/g, '$1');
  const isHim = (id: string, ...all: readonly string[]) => all.map(wordsOf).some((w) => w.some((_, i) => w.some((__, j) => j >= i && w.slice(i, j + 1).join('').length > 2 && once(w.slice(i, j + 1).join('')) === once(plain(id).replace(/ /g, '')))));
  const unnamed = (id: string) => /^[a-z]{0,2}\d+$/.test(id);
  if (!last?.shot || last.man === OTHER || !isHim(last.man, ...latin(facts.names.scorer))) wrong.push(`${last?.man ?? 'Nobody'} shoots on the board; our football database says ${facts.scorer} scored`);
  if (facts.assist && before && before.man !== OTHER && !unnamed(before.man) && !isHim(before.man, facts.assist)) wrong.push(`${before.man} gives the last pass on the board; our football database says ${facts.assist} did`);

  // Whatever the reader saw has to be borne out; what nobody can bear out waits like what is wrong.
  const shirtOf = (man: string | undefined) => (man === undefined || man === OTHER ? null : r.men[man] ?? null);
  const seen = spellsOfRead(r);
  const number = shooterShirt(r);
  if (number !== null) { if (number === facts.shirt) proof.push(`number ${number} shoots`); else wrong.push(`Number ${number} shoots in the clip; ${facts.shirt === null ? `our football database does not know what ${facts.scorer} wore` : `${facts.scorer} wore ${facts.shirt}`}`); }
  if (facts.shirt !== null && r.off_ball.includes(facts.shirt)) wrong.push(`Number ${facts.shirt} is seen away from the ball in the clip; our football database says ${facts.scorer} wore it and scored`);
  const passer = seen.find((o) => o.man !== seen.at(-1)!.man && shirtOf(o.man) !== null && shirtOf(o.man) === facts.shirt);
  if (passer) wrong.push(`Number ${facts.shirt} plays the ball in the clip and another man shoots; our football database says ${facts.scorer} wore it and scored`);
  const helper = seen.length > 1 ? shirtOf(seen.at(-2)!.man) : null;
  if (helper !== null && facts.assist && facts.assist_shirt !== null && helper !== facts.assist_shirt) wrong.push(`Number ${helper} gives the last pass in the clip; ${facts.assist} wore ${facts.assist_shirt}`);
  if (offBall(r, facts)) wrong.push(`Number ${facts.assist_shirt} is seen away from the ball in the clip; our football database says ${facts.assist} gave the last pass`);
  // The numbers of the others too: the man on the board has to be the one who wore it.
  const wore = new Map(facts.team);
  if (seen.length === spells.length) seen.slice(0, -1).forEach((o, i) => {
    const [n, id] = [shirtOf(o.man), spells[i]!.man];
    if (n === null || id === OTHER || id === last?.man) return;
    const name = wore.get(n);
    if (!name) wrong.push(wore.size ? `Number ${n} has the ball in the clip; nobody of his side wore it in this match` : `Number ${n} has the ball in the clip; our football database does not know who wore it`);
    else if (!unnamed(id) && !isHim(id, name)) wrong.push(`Number ${n} has the ball in the clip, that is ${name}; the board has ${id}`);
  });
  const caption = captionSays(r, facts.names.scorer);
  if (caption === 'another') wrong.push(`The name on the screen is “${r.caption}”, and that is not a name of ${facts.scorer}`);
  const clock = clockFits(r, facts);
  if (clock === false) wrong.push(`The clock on the screen says ${r.clock}; our football database says minute ${facts.minute}`);
  if (clock === true) proof.push(`the clock says ${r.clock}`);
  const score = scoreFits(r, facts);
  if (score === false) wrong.push(`The score on the screen goes from ${r.score_before ?? '?'} to ${r.score_after ?? '?'}; our football database says from ${scoreBefore(facts).join('-')} to ${facts.score.join('-')}`);
  if (score === true) proof.push(`the score goes to ${facts.score.join('-')}`);
  // A surname may be his brother's: it counts only with something that belongs to this goal.
  const him = caption === 'all' || (caption === 'surname' && (clock === true || score === true));
  if (him) proof.push('his name is on the screen');
  const video = videoSays(goal, r, facts);
  if (video) proof.push(video);
  const sides = sidesSeen(r, facts);
  wrong.push(...sides.wrong);
  if (sides.ours && sides.theirs) proof.push(`the clip names ${r.sides!.scoring} and ${r.sides!.other}`);
  if (!him && !video && !(number !== null && number === facts.shirt)) wrong.push('Nothing on the screen shows that it is he who scores (his number, or his name with the clock or the score)');
  // His number and the clock say who and when, in any match. Which one it is has to be seen by itself.
  // With one side the other one is open: then no other goal of his may have had this score.
  if (!video && !(sides.ours && sides.theirs) && !(score === true && facts.only_step && (sides.theirs || sides.ours))) wrong.push('Nothing on the screen shows which match it is (both sides by their names, or one of them with a score before and after that no other goal of his had)');
  // The same two sides meet every year.
  else if (!video && facts.elsewhere === null && !(clock === true && score === true)) wrong.push('Our football database does not know his goals against them in other years, so the clock at his goal and the score before and after have to show which match it is');
  return { wrong, proof };
}

/** What the game shows of a drawing: the same men and steps, only slower. */
const stepsSchema = z.array(z.object({ kind: z.string(), player: z.string(), to: spot, via: spot.nullish(), loft: z.number().nullish(), strike: z.string().nullish(), withPrev: z.boolean().nullish(), delay: z.number().nullish(), duration: z.number() }));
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
    return s.kind === t.kind && s.player === t.player && near(s.to, t.to) && (s.via && t.via ? near(s.via, t.via) : !s.via && !t.via) && (s.loft ?? null) === (t.loft ?? null) && (s.strike ?? null) === (t.strike ?? null)
      // The game knows no pause before a step.
      && Boolean(s.withPrev) === Boolean(t.withPrev) && !s.delay && !t.delay && Math.abs(Math.max(0.3, s.duration * g.data.pace) - t.duration) <= 0.03;
  });
}

/** `look`: what a new drawing could put right; empty when it could not, or when there is nothing. `leave`: lines under the goal that nobody can vouch for, so they do not go in with it. */
export interface GateWord {
  ok: boolean; reasons: string[]; look: string[]; proof: string[]; leave?: Array<{ about: 'fun_fact' | 'bonus'; why: string }>;
  /** The second reader could follow the move, and saw what was drawn. */
  same?: boolean;
  /** Nobody has been asked for the second look at the finished animation yet. */
  need?: 'look';
}
/** The goals of our football database that this one could be; null when the list is broken or not whole. */
export function factsOf(facts: unknown): GoalFacts[] | null {
  const read = z.array(goalFactsSchema).min(1).max(12).safeParse(facts);
  if (!read.success) return null;
  const all = read.data;
  // All his goals against that side in that year, each match with every one of his.
  const whole = all.every((f) => f.all === all.length && all.filter((o) => o.played === f.played).length === f.of && f.nth <= f.of)
    && new Set(all.map((f) => `${f.played} ${f.nth}`)).size === all.length && new Set(all.map((f) => f.played.slice(0, 4))).size === 1;
  // One man, and his second goal of a match comes after his first.
  const inOrder = all.every((f) => simple(f.scorer) === simple(all[0]!.scorer) && all.every((o) => o.played !== f.played || o.nth <= f.nth || (o.minute >= f.minute && ours(o) > ours(f))));
  return whole && inOrder ? all : null;
}
/** Pure: the title and the answers this goal gets when it goes in by itself, or what is missing for them. */
export function textsFor(goal: GoalSeen, facts: unknown): Built | { missing: string[] } {
  const f = factsOf(facts)?.find((one) => one.nth === goal.goal_ordinal);
  return f ? builtTexts({ ...f.names, person: f.person, played: f.played, source: f.source }, f.wrong) : { missing: ['Its answers cannot be written without our football database'] };
}
/** Pure: the whole gate, but for who made what (harness.goal-boards.rules.ts). Only a drawing without a single difference is let through. */
export function gate(goal: GoalSeen, board: unknown, read: unknown, facts: unknown): GateWord {
  const no = (reason: string): GateWord => ({ ok: false, reasons: [reason], look: [], proof: [] });
  const b = measuredSchema.safeParse(board);
  if (!b.success) return no(`The drawing was not measured from a clip, or a part of it cannot be read (${where(b.error)})`);
  if (read == null) return no('No second reader has seen the clip yet');
  const { followed, problem } = read as { followed?: unknown; problem?: unknown };
  if (followed === false || troubleIn(problem)) return no(`The second reader could not follow the move at normal speed: ${troubleIn(problem) || 'no reason given'}`);
  const r = readSchema.safeParse(read);
  if (!r.success) return no(`The second reader left something open, or it cannot be read (${where(r.error)})`);
  const f = factsOf(facts);
  const asked = f?.filter((one) => one.nth === goal.goal_ordinal) ?? [];
  const known = againstFacts(goal, b.data, r.data, asked[0] ?? null);
  if (asked.length > 1) known.wrong.push(`He scored in more than one such match that year (${asked.map((one) => one.played).join(', ')}), so it is not known which goal is meant`);
  const fits = (one: GoalFacts) => clockFits(r.data, one) !== false && scoreFits(r.data, one) !== false && [null, one.shirt].includes(shooterShirt(r.data)) && !offBall(r.data, one);
  for (const one of f ?? []) if (one !== asked[0] && fits(one)) known.wrong.push(`What is on the screen also fits his goal number ${one.nth} of ${one.played}, in minute ${one.minute}; asked is number ${goal.goal_ordinal}`);
  // A match of another year has another clock, and records are a minute or two apart; without a clock nothing tells them apart.
  if (asked[0] && !videoSays(goal, r.data, asked[0])) for (const e of asked[0].elsewhere ?? []) if ([-2, 0, 2].some((by) => clockFits(r.data, { ...asked[0]!, ...e, minute: e.minute + by }) !== false)) known.wrong.push(`What is on the screen also fits his goal of ${e.played} against the same side, in minute ${e.minute}`);
  const built = textsFor(goal, facts);
  if ('missing' in built && asked[0]) known.wrong.push(...built.missing);
  const differ = apart(b.data, r.data);
  const reasons = [...differ.map((d) => d.say), ...known.wrong];
  return { ok: reasons.length === 0, reasons, look: differ.map((d) => d.look), proof: known.proof, same: differ.length === 0 };
}
const where = (error: z.ZodError) => error.issues.slice(0, 3).map((i) => `${i.path.join('.') || 'all of it'}: ${i.message}`).join('; ');
