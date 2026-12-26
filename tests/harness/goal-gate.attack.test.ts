import { describe, expect, it } from 'vitest';
import '../setup.js';
import { DRAWN, KNOWN, LOOK, MEASURED, READ, all, clipAt, goal } from './goal-boards.fixtures.js';

// One good goal, and every field of it dropped, broken or taken from another goal, one by one and then two at a time.
// Whatever still gets in must be a field that says nothing about which answer is right.
const R = await import('../../src/modules/harness/harness.goal-boards.rules.js');
type J = Record<string, any>;
type Path = Array<string | number>;
const copy = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const LINES = ['Vexo Lunardi — Dust United vs Crater City, 2041', 'Oro Crater — Dust United vs Tide Rovers, 2039', 'Milo Vantor — Tide Rovers vs Dust United, 2040', 'Vexo Lunardi — Dust United vs Tide Rovers, 2038'];
const answers = (lines: string[]) => lines.map((t, i) => ({ id: `o${i}`, text: all(t), is_correct: i === 0 }));

interface Whole { goal: J; board: J; game: J; said: J; facts: J[] }
/** What is worked out from the rest: as if the wrong thing had been there from the beginning. */
function bound(w: Whole): Whole {
  try {
    for (const step of ['check', 'read', 'look'] as const) w.said[step].of = R.stampOf(step, R.goalInput({ id: '', state: step, board: w.board, game: w.game, said: {}, rounds: 0, lost: 0 }, w.goal as never));
    w.said.draw.of = R.stampOf('draw', { clip: w.goal.mirrored_url, board: w.board, game: w.game }); w.said.claims = R.claimTexts(w.goal as never);
  } catch { /* broken beyond that */ }
  return w;
}
const whole = (g: J, board: J, game: J, read: J, facts: J[]): Whole => bound({
  goal: goal(g) as J, board, game, facts,
  said: { draw: { model: 'claude-x', close: 8 }, check: { pass: true, model: 'claude-x', close: 9 }, leave: [], doubt: '', sources: ['https://records.moonleague.org/2041'], read: { ...read, model: 'gpt-x' }, look: { ...LOOK, model: 'gpt-x' } },
});
// The names of the others are read from the goal that is asked.
const first = { ...KNOWN, others: undefined, minute: 12, nth: 1, of: 2, all: 2 };
const names = { scorer: { latin: ['Oro Crater'] }, home: { latin: ['Dust United'] }, away: { latin: ['Tide Rovers'] } };
/** The second of his two goals in the match; and a whole other goal, by the man of a wrong answer. */
const GOOD = () => copy(whole({ goal_ordinal: 2, title: all(LINES[0]!), options: answers(LINES) }, MEASURED, DRAWN, { ...READ, caption: 'Vexo Lunardi', score_before: '1-1', score_after: '2-1', men: { A: 6, B: 41 } }, [first, { ...KNOWN, nth: 2, of: 2, all: 2, score: [2, 1] }]));
/** The same goal with nothing on the screen but the two sides: only the video it was cut from names him. */
const BY_VIDEO = (): Whole => {
  const w = GOOD();
  const video = { clip: w.goal.mirrored_url, title: 'Vexo Lunardi goal | Dust United v Crater City | 2041', channel: '@fifa' };
  Object.assign(w.said.read, { caption: null, clock: null, clock_s: null, score_before: null, score_after: null, men: { A: null, B: null }, sides: { scoring: 'Dust United', other: 'Crater City', by: 'score' } });
  w.goal.goal_ordinal = 1;
  w.facts = [{ ...copy(KNOWN), video }];
  return bound(w);
};
const HIS: Record<string, string> = { a1: 'a7', lunardi: 'crater', d1: 'd9' };
const moved = (steps: readonly J[], by: number, pace = 1) => steps.map((s) => ({ ...s, player: HIS[s.player], to: s.kind === 'shot' ? [31, 105] : [s.to[0] - by, s.to[1]], duration: s.duration * 1.25 * pace }));
const men = [{ id: 'a7', team: 'attack', at: [50, 70] }, { id: 'crater', team: 'attack', at: [16, 80] }, { id: 'd9', team: 'defense', at: [40, 90] }, { id: 'gk2', team: 'keeper', at: [33, 101] }];
const OTHER = () => copy(whole(
  { id: '7a7a7a7a-7777-4777-8777-7777777a7b02', slug: 'crater-moon-cup-2039', difficulty: 'hard', goal_ordinal: 1, title: all(LINES[1]!), options: answers([LINES[1]!, LINES[0]!, LINES[3]!, LINES[2]!]), scorer: 'Oro Crater', match_label: 'Dust United vs Tide Rovers, Moon Cup', year: 2039, mirrored_url: clipAt('tide'), clip_start_s: 6, clip_end_s: 20,
    fun_fact: all('It rained dust.'), bonus: { question: all('How many goals did he score that year?'), options: ['12', '63', '9', '7'].map((t, i) => ({ id: `c${i}`, text: all(t), is_correct: i === 0 })) } },
  { ...MEASURED, build_start_s: 7, goal_s: 10, orientation: { attack_on_screen: 'left' }, players: men, steps: moved(MEASURED.steps, 14) }, { ...DRAWN, players: men, steps: moved(MEASURED.steps, 14, 1.9), start: 7, goal: 10, pace: 1.9 },
  { ...READ, attack_on_screen: 'left', goal_s: 10, finish: { with: 'head', side: 'left' }, ball: [{ s: 7.1, do: 'pass', man: 'B', from: [49, 69], to: [17, 79] }, { s: 8.3, do: 'carry', man: 'A', from: [17, 79], to: [20, 91] }, { s: 9.5, do: 'shot', man: 'A', from: [20, 91], to: [31.5, 105] }], men: { A: 9, B: 7 }, clock: '11:40', clock_s: 7, score_before: '0-2', score_after: '1-2', caption: 'Oro Crater', sides: { scoring: 'Dust United', other: 'Tide Rovers', by: 'stadium' } },
  [{ ...KNOWN, scorer: 'Oro Crater', assist: 'Milo Vantor', played: '2039-03-02', minute: 12, added: 2, score: [1, 2], of: 2, all: 2, away: 'Tide Rovers', names, shirt: 9, assist_shirt: 7, team: [[9, 'Oro Crater'], [7, 'Milo Vantor']], source: 'Tide records', others: Object.fromEntries(['Vexo Lunardi', 'Crater City', 'Milo Vantor'].map((n) => [n, { latin: [n] }])) }, { ...KNOWN, scorer: 'Oro Crater', played: '2039-03-02', minute: 80, score: [2, 2], away: 'Tide Rovers', names, shirt: 9, team: [], nth: 2, of: 2, all: 2, source: 'Tide records' }]));

/** What the gate says, and then the game itself, which has the last word on what goes in (putIn). */
function letsIn(w: Whole): 'no' | 'yes' | 'with the extra question' {
  try {
    const said = R.gated({ board: w.board, game: w.game, said: w.said }, w.goal as never, w.facts);
    if (!said.ok) return 'no';
    const texts = R.textsKept(w.goal as never, { leave: [...w.said.leave, ...(said.leave ?? [])] });
    const kept = { ...w.goal, ...texts } as never;
    if (R.languagesMissing(kept).length || R.fitted(kept, R.drawnSchema.parse(w.game)).faults.length) return 'no';
    return texts.bonus ? 'with the extra question' : 'yes';
  } catch { return 'no'; }
}
const get = (o: unknown, p: Path): unknown => p.reduce<unknown>((v, k) => (v as J | null | undefined)?.[k], o);
function paths(o: unknown, at: Path = []): Path[] {
  const here = at.length ? [at] : [];
  return o && typeof o === 'object' ? [...here, ...Object.keys(o).flatMap((k) => paths((o as J)[k], [...at, Array.isArray(o) ? Number(k) : k]))] : here;
}
function broken(v: unknown): unknown[] {
  if (typeof v === 'number') return [String(v), Number.NaN, -v - 1, null];
  if (typeof v === 'string') return [7, '', `${v} x`, null, [v]];
  if (typeof v === 'boolean') return [!v, String(v), null];
  if (v === null) return [0, '', {}, 'x'];
  return Array.isArray(v) ? [null, {}, [], 'x', [...v, v[0] ?? 1], [...v].reverse()] : [null, [], {}, 'x'];
}
type Change = { path: Path; how: string; drop?: true; to?: unknown };
function changes(good: Whole, other: Whole): Change[] {
  return paths(good).flatMap((path) => {
    const mine = get(good, path);
    const from = [get(other, path)];
    // The same field of the next one in the list: the next answer, man, step or goal.
    path.forEach((k, i) => { if (typeof k === 'number') for (const by of [1, 2, 3]) from.push(get(good, [...path.slice(0, i), k + by, ...path.slice(i + 1)]), get(good, [...path.slice(0, i), k - by, ...path.slice(i + 1)])); });
    return [{ path, how: 'dropped', drop: true as const }, ...broken(mine).map((to) => ({ path, how: 'broken', to })).filter((c) => Number.isNaN(c.to) || JSON.stringify(c.to) !== JSON.stringify(mine)), ...from.filter((to) => to !== undefined && JSON.stringify(to) !== JSON.stringify(mine)).map((to) => ({ path, how: 'taken from another', to }))];
  });
}
function changed(w: Whole, c: Change): Whole {
  const [last, on] = [c.path.at(-1)!, get(w, c.path.slice(0, -1)) as J | undefined];
  if (!on || typeof on !== 'object') return w;
  if (c.drop && Array.isArray(on)) on.splice(Number(last), 1);
  else if (c.drop) delete on[last];
  else on[last] = c.to !== null && typeof c.to === 'object' ? copy(c.to) : c.to;
  return w;
}
/** “Compared, and it passes” reads the same for every goal: only its stamp says which one, and `bound` makes that afresh. A stale one has its own test. */
const sameWord = (c: Change, again: boolean) => again && c.how === 'taken from another' && /^said\.(draw|check)$/.test(c.path.join('.'));
const nameOf = (c: Change) => c.path.map((k) => (typeof k === 'number' ? '#' : k)).join('.').replace(/((?:text|title|question|fun_fact)\.)(?!en\b)\w\w$/, '$1xx');

/** Fields that may be another way and the same answer is still the right one, each with its reason. */
const FREE: ReadonlyArray<readonly [RegExp, string]> = [
  [/^goal\.(id|slug|status|difficulty|schema_version|match_label)$/, 'shown to nobody who answers'],
  [/^goal\.(players|steps)\b/, 'the board before; the new one goes in its place'],
  [/^goal\.(video_url|mirrored_url|clip_start_s|clip_end_s)$/, 'held against the board and the look'],
  [/^goal\.fun_fact\b/, 'no answer'],
  [/^goal\.title(\.\w\w)?$/, 'words after the year'],
  [/^goal\.options(\.#(\.(id|text(\.\w\w)?))?)?$/, 'the order, the id, and words after the year or in a wrong answer'],
  [/^goal\.bonus\b/, 'it never goes in by itself'],
  [/^said\.(draw|check)\.(model|close)$|^said\.sources\b|^said\.claims\b|^said\.(leave|doubt)$/, 'what the steps before wrote beside their word'],
  [/^said\.read\.(problem|start|finish\.with|model)$/, 'not used'],
  [/^said\.read\.(ball\b.*|goal_s|clock|clock_s|finish|finish\.side)$/, 'two honest readers are as far apart'],
  [/^said\.read\.(men\.\w|caption|score_before|score_after)$/, 'not seen; the rest still proves it'],
  [/^said\.read\.(off_ball|sides)\b/, 'one more thing that can only stand against it here'],
  [/^said\.look\b(?!\.seen)/, 'a small difference more or less'],
  [/^said\.(draw|check|read|look)\.of$/, 'worked out afresh; what is stale has its own test below'],
  [/^facts(\.#)?$|^facts\.#\.(assist|assist_shirt|added|source|played|minute|score(\.#)?|team\b.*|names\..*)$/, 'still one goal that fits, the asked one'],
  [/^facts\.#\.others\.(Moon Town\b.*|[^.]+\.latin)$/, 'it stands in no answer; one more name of the same man or side'],
];

describe('the gate under attack', () => {
  // Every language works the same way, so two stand for all here.
  const LANGUAGES = /^(ka|tr|ru|pt|de|fr|it|id|el)$/;
  const here = (list: Change[]) => list.filter((c) => !(typeof c.path.at(-1) === 'string' && LANGUAGES.test(String(c.path.at(-1))) && /text|title|question|fun_fact/.test(String(c.path.at(-2)))));
  const every = here(changes(GOOD(), OTHER()));
  // All of them take a minute: GOAL_ATTACK=1/4 to 4/4 runs them in four parts, and without it a tenth is tried.
  const [part, of] = (process.env.GOAL_ATTACK ?? '1/10').split('/').map(Number) as [number, number];
  const list = every.filter((_, i) => i % of === part - 1);
  const after = (all: Change[], again: boolean) => { const w = all.reduce(changed, GOOD()); return letsIn(again ? bound(w) : w); };

  it('lets the good goal in, whole', () => { expect(letsIn(GOOD())).toBe('yes'); expect(R.gated(OTHER() as never, OTHER().goal as never, OTHER().facts).reasons).toEqual([]); });

  it('lets no single change of a field in that says which answer is right', () => {
    const passed = new Set<string>();
    for (const c of list) for (const again of [false, true]) if (!sameWord(c, again) && after([c], again) !== 'no' && !FREE.some(([field]) => field.test(nameOf(c)))) passed.add(`${nameOf(c)} ${c.how}`);
    expect([...passed]).toEqual([]);
  });

  it('lets in nothing on a proof of another drawing, other words or another clip, whichever step it is from', () => {
    const [good, other] = [GOOD(), OTHER()];
    expect(letsIn(good)).toBe('yes');
    for (const step of ['draw', 'check', 'read', 'look']) for (const of of [other.said[step].of, good.said[step === 'look' ? 'check' : 'look'].of, '', null, undefined]) { const w = GOOD(); w.said[step].of = of; expect(letsIn(w), `${step} ${of}`).toBe('no'); }
    // Whatever players would get changes, and the proofs stay as they were.
    const passed = new Set<string>();
    for (const c of list.filter((x) => /^(board|game)\b|^goal\.(mirrored_url|scorer|match_label|year|goal_ordinal|fun_fact|title)\b/.test(nameOf(x)))) if (after([c], false) !== 'no') passed.add(nameOf(c));
    // The words in the other languages are proven by the stored names; the fun fact in them by nobody, as the report says.
    expect([...passed].filter((n) => !/^goal\.(title|fun_fact)(\.xx)?$/.test(n))).toEqual([]);
  });

  it('lets nothing in by a video when any part of that proof is changed', () => {
    expect(letsIn(BY_VIDEO())).toBe('yes');
    const other = OTHER();
    other.said.read.sides = { scoring: 'Tide Rovers', other: 'Dust United', by: 'stadium' };
    other.facts[0]!.video = { clip: other.goal.mirrored_url, title: 'Oro Crater goal | Dust United v Tide Rovers | 2039', channel: '@moonfan' };
    const passed = new Set<string>();
    for (const c of here(changes(BY_VIDEO(), other)).filter((_, i) => i % of === part - 1)) for (const again of [false, true]) { if (sameWord(c, again)) continue; const w = changed(BY_VIDEO(), c); if (letsIn(again ? bound(w) : w) !== 'no' && !FREE.some(([field]) => field.test(nameOf(c)))) passed.add(`${nameOf(c)} ${c.how} ${JSON.stringify(c.to)?.slice(0, 80)}`); }
    // Where he read the sides is not what decides; more words in the title are only more to stand against it.
    expect([...passed].filter((n) => !/^said\.read\.sides\.by taken from another "stadium"$|^facts\.#\.video\.title broken ".* x"$/.test(n))).toEqual([]);
  });

  it('lets no wrong answer in that names other sides, another man, year or score than its English one, in any language (review 6)', () => {
    const passed: string[] = [];
    const lines = ['Oro Crater — Crater City vs Tide Rovers, 2039', 'Oro Crater — Dust United vs Crater City, 2039', 'Oro Crater — Tide Rovers, 2039', 'Milo Vantor — Dust United vs Tide Rovers, 2039', 'Oro Crater — Dust United vs Tide Rovers, 2038', 'Oro Crater — Dust United vs Tide Rovers, 2-1, 2039', 'Oro Crater', '', LINES[0]!];
    for (const l of Object.keys(all('')).filter((x) => x !== 'en')) for (const line of lines) { const w = GOOD(); w.goal.options[1].text[l] = line; if (letsIn(bound(w)) !== 'no') passed.push(`${l}: ${line}`); }
    expect(passed).toEqual([]);
  });

  it('keeps the right answer whatever is changed: one field, or any two', () => {
    /** The goal that players would be told is right, in every language. */
    const told = (w: Whole) => JSON.stringify([w.goal.scorer, w.goal.year, w.goal.goal_ordinal, Object.entries(w.goal.options.find((o: J) => o.is_correct).text as Record<string, string>).sort().map(([l, t]) => [l, t.replace(/ x$/, '')])]);
    const right = told(GOOD());
    let seed = 41 + part;
    const any = () => { seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648; return every[seed % every.length]!; };
    const pairs = Array.from({ length: Math.ceil(6000 / of) }, () => [any(), any()]);
    const [bad, letIn]: [string[], number[]] = [[], [0, 0]];
    for (const all of [...list.map((c) => [c]), ...pairs]) {
      const w = bound(all.reduce(changed, GOOD()));
      const said = letsIn(w);
      if (said === 'no') continue;
      letIn[all.length - 1]! += 1;
      if (told(w) !== right || said !== 'yes') bad.push(all.map((c) => `${nameOf(c)} ${c.how} ${JSON.stringify(c.to)?.slice(0, 80)}`).join(' + '));
    }
    expect(bad).toEqual([]);
    if (process.env.GOAL_ATTACK) console.log({ single: list.length, pairs: pairs.length, letIn });
  });
});
