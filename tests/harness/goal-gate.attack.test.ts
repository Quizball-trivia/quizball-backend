import { describe, expect, it } from 'vitest';
import '../setup.js';
import { CLIP, DRAWN, FILE, KNOWN, LANGS, LOOK, MEASURED, READ, all, clipAt, goal, named, person, scored } from './goal-boards.fixtures.js';

// One good goal, and every field of it dropped, broken or taken from another goal, one by one and then two at a time.
// Whatever still gets in must be a field that says nothing about which answer is right.
const R = await import('../../src/modules/harness/harness.goal-boards.rules.js');
const G = await import('../../src/modules/harness/harness.goal-gate.js');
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
  said: { draw: { model: 'claude-x', close: 8, file: FILE }, check: { pass: true, fixes: [], footage_problems: '', model: 'claude-x', close: 9, file: FILE }, leave: [], doubt: '', sources: ['https://records.moonleague.org/2041'], read: { ...read, model: 'gpt-x' }, look: { ...LOOK, model: 'gpt-x' } },
});
const first = { ...KNOWN, minute: 12, nth: 1, of: 2, all: 2 };
const names = { scorer: named('Oro Crater'), home: named('Dust United'), away: named('Tide Rovers') };
const asked = { scorer: 'Oro Crater', match_label: 'Dust United vs Tide Rovers, Moon Cup', year: 2039 };
const wrong = [scored('Vexo Lunardi', 'Dust United', 'Crater City', '2041-05-17'), scored('Milo Vantor', 'Tide Rovers', 'Dust United', '2040-10-11'), scored('Vexo Lunardi', 'Dust United', 'Tide Rovers', '2038-02-01')];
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
  [{ ...KNOWN, scorer: 'Oro Crater', assist: 'Milo Vantor', played: '2039-03-02', minute: 12, added: 2, score: [1, 2], of: 2, all: 2, away: 'Tide Rovers', names, person: person('Oro Crater'), shirt: 9, assist_shirt: 7, team: [[9, 'Oro Crater'], [7, 'Milo Vantor']], source: 'Tide records', asked, wrong }, { ...KNOWN, scorer: 'Oro Crater', played: '2039-03-02', minute: 80, score: [2, 2], away: 'Tide Rovers', names, person: person('Oro Crater'), shirt: 9, team: [], nth: 2, of: 2, all: 2, source: 'Tide records', asked, wrong }]));

/** What the gate says, and then the game itself, which has the last word on what goes in (putIn). */
function letsIn(w: Whole): 'no' | 'yes' | 'with the extra question' {
  try {
    const said = R.gated({ board: w.board, game: w.game, said: w.said }, w.goal as never, w.facts);
    if (!said.ok) return 'no';
    const texts = R.textsKept(w.goal as never, { leave: [...w.said.leave, ...(said.leave ?? [])] });
    const built = G.textsFor(w.goal as never, w.facts);
    if ('missing' in built) return 'no';
    const kept = { ...w.goal, ...texts, ...built } as never;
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
/** `mine`: which row is the goal that is asked. */
const nameOf = (c: Change, mine = 1) => c.path.map((k, i) => (typeof k !== 'number' ? k : i === 1 && c.path[0] === 'facts' && k !== mine && /^(names|asked|person)$/.test(String(c.path[2])) ? 'other' : '#')).join('.').replace(/((?:text|title|question|fun_fact)\.)(?!en\b)\w\w$/, '$1xx');

/** Fields that may be another way and the same answer is still the right one, each with its reason. */
const FREE: ReadonlyArray<readonly [RegExp, string]> = [
  [/^goal\.(id|slug|status|difficulty|schema_version)$/, 'shown to nobody who answers'],
  [/^goal\.(players|steps)\b/, 'the board before; the new one goes in its place'],
  [/^goal\.(video_url|mirrored_url|clip_start_s|clip_end_s)$/, 'held against the board and the look'],
  [/^goal\.fun_fact\b/, 'no answer'],
  [/^goal\.(title|options)\b/, 'nothing of them is read: the texts are written afresh'],
  [/^goal\.bonus\b/, 'it never goes in by itself'],
  [/^said\.(draw|check)\.(model|close)$|^said\.sources\b|^said\.claims\b|^said\.(leave|doubt)$/, 'what the steps before wrote beside their word'],
  [/^said\.read\.problem$/, 'empty, null and left out all say that nothing was in the way; a filled one has its own test'],
  [/^said\.read\.(start|finish\.with|model)$/, 'not used'],
  [/^said\.read\.(ball\b.*|goal_s|clock|clock_s|finish|finish\.side)$/, 'two honest readers are as far apart'],
  [/^said\.read\.(men\.\w|caption|score_before|score_after)$/, 'not seen; the rest still proves it'],
  [/^said\.read\.(off_ball|sides)\b/, 'one more thing that can only stand against it here'],
  [/^said\.look\b(?!\.seen)/, 'a small difference more or less'],
  [/^said\.(draw|check|read|look)\.of$/, 'worked out afresh; what is stale has its own test below'],
  [/^facts(\.#)?$|^facts\.#\.(assist|assist_shirt|added|source|played|minute|score(\.#)?|team\b.*|elsewhere)$/, 'still one goal that fits, the asked one'],
  [/^facts\.#\.names\.(scorer|home|away)(\.(latin|ka|ru|el|ar)(\.#)?|\.say)?$/, 'one more name of the same man or side; the written one is held below'],
  [/^facts\.other\b/, 'the row of his other goal in that match: nothing is written from it'],
  [/^facts\.#\.wrong(\.#)?(\..*)?$/, 'another goal, proven to be one, for a wrong answer'],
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
    expect([...passed].filter((n) => !/^goal\.(title|fun_fact)\.xx$/.test(n))).toEqual([]);
  });

  it('lets nothing in by a video when any part of that proof is changed', () => {
    expect(letsIn(BY_VIDEO())).toBe('yes');
    const other = OTHER();
    other.said.read.sides = { scoring: 'Tide Rovers', other: 'Dust United', by: 'stadium' };
    other.facts[0]!.video = { clip: other.goal.mirrored_url, title: 'Oro Crater goal | Dust United v Tide Rovers | 2039', channel: '@moonfan' };
    const passed = new Set<string>();
    for (const c of here(changes(BY_VIDEO(), other)).filter((_, i) => i % of === part - 1)) for (const again of [false, true]) { if (sameWord(c, again)) continue; const w = changed(BY_VIDEO(), c); if (letsIn(again ? bound(w) : w) !== 'no' && !FREE.some(([field]) => field.test(nameOf(c, 0)))) passed.add(`${nameOf(c, 0)} ${c.how} ${JSON.stringify(c.to)?.slice(0, 80)}`); }
    // Where he read the sides is not what decides; more words in the title are only more to stand against it.
    expect([...passed].filter((n) => !/^said\.read\.sides\.by taken from another "stadium"$|^facts\.#\.video\.title broken ".* x"$/.test(n))).toEqual([]);
  });

  /** The goal as the second review had it: one goal of his, seen with his number, the clock, both scores and both sides. */
  const ONE = (): Whole => copy(whole({}, MEASURED, DRAWN, READ, [copy(KNOWN)]));
  type Attack = [string, (w: Whole) => void];
  const text = (w: Whole, i: number, l: string, line: (was: string) => string) => { w.goal.options[i].text[l] = line(w.goal.options[i].text[l]); };
  const only = (over: J) => (w: Whole) => { Object.assign(w.said.read, { men: { A: null, B: null }, clock: null, clock_s: null, score_before: null, score_after: null, caption: null, sides: null }, over); };
  const his = { A: null, B: 41 };
  const both = { scoring: 'Dust United', other: 'Crater City', by: 'score' };

  it('does not take the five goals that the second review got in', () => {
    const texts = ({ goal: g, facts }: Whole) => G.textsFor(g as never, facts) as { title: J; options: J[] };
    const written = texts(ONE());
    const B1 = ONE(); only({ men: his, clock: '62:10', clock_s: 2 })(B1);
    expect(letsIn(bound(B1))).toBe('no');
    // Three of them were in the words of the goal: it goes in, and with none of those words.
    const words: Attack[] = [
      ['B2: the right answer says final, it was a semi-final', (w) => { w.goal.match_label = 'Dust United vs Crater City, Moon Cup semi-final'; w.facts[0]!.asked.match_label = w.goal.match_label; for (const l of LANGS) { w.goal.title[l] += ' semi-final'; text(w, 0, l, (t) => `${t} final`); } }],
      ['B3: a score in words behind the Spanish answer', (w) => text(w, 0, 'es', (t) => `${t}, tres a cero`)],
      ['B4: a country for a man in a wrong answer', (w) => { for (const l of LANGS) text(w, 1, l, () => 'Brazil — Dust United vs Tide Rovers, 2039'); }],
    ];
    for (const [name, change] of words) { const w = ONE(); change(w); bound(w); expect(letsIn(w), name).toBe('yes'); expect(texts(w), name).toEqual(written); expect(JSON.stringify(texts(w)), name).not.toMatch(/final|tres a cero|Brazil/); }
    const B5 = ONE(); B5.said.check.fixes = [{ problem: 'The wrong man shoots' }];
    expect(letsIn(bound(B5))).toBe('no');
  });

  it('does not take twenty-six more of our own', () => {
    expect(letsIn(ONE())).toBe('yes');
    const attacks: Attack[] = [
      ['his name on the screen, and no match', only({ caption: 'Vexo Lunardi' })],
      ['his name, his number and the clock, and no match', only({ men: his, caption: 'Vexo Lunardi', clock: '62:10', clock_s: 2 })],
      ['the score, and no side named', only({ men: his, score_before: '0-0', score_after: '1-0' })],
      ['one side and only the score after it', only({ men: his, clock: '62:10', clock_s: 2, score_after: '1-0', sides: { ...both, other: null } })],
      ['both sides by three letters', only({ men: his, clock: '62:10', clock_s: 2, sides: { ...both, scoring: 'DUS', other: 'CRC' } })],
      ['both sides, and nobody knows who scores', only({ clock: '62:10', clock_s: 2, sides: both })],
      ['the same two sides three years before, at the same minute', (w) => { w.facts[0]!.elsewhere = [{ played: '2038-05-17', minute: 62, added: null }]; }],
      ['the same two sides in another year, and no clock', (w) => { only({ men: his, sides: both })(w); w.facts[0]!.elsewhere = [{ played: '2038-05-17', minute: 5, added: null }]; }],
      ['records that begin after he did, and no clock', (w) => { only({ men: his, sides: both })(w); w.facts[0]!.elsewhere = null; }],
      ['the row of another match of his', (w) => { w.facts[0]!.asked.match_label = 'Dust United vs Tide Rovers, Moon Cup'; }],
      ['a match that was renamed after it was looked up', (w) => { w.goal.match_label = 'Dust United vs Crater City, Tide Cup'; }],
      ['a side for a man in a wrong answer', (w) => { w.facts[0]!.wrong[0].scorer = named('Dust United'); }],
      ['the right goal once more among the wrong ones', (w) => { w.facts[0]!.wrong[1] = scored('Vexo Lunardi', 'Crater City', 'Dust United', '2041-01-05'); }],
      ['a name with a score in it', (w) => { const { home } = w.facts[0]!.names; home.latin.push('Dust United 3-0'); home.say.en = 'Dust United 3-0'; }],
      ['a name with a second match in it', (w) => { const { away } = w.facts[0]!.names; away.latin.push('Crater City — Moon Town'); away.say.de = 'Crater City — Moon Town'; }],
      ['a name nobody stored, in one language', (w) => { w.facts[0]!.names.scorer.say.tr = 'Vekso Lunardi'; }],
      ['Latin letters in the Georgian answer', (w) => { w.facts[0]!.names.scorer.say.ka = 'Vexo Lunardi'; }],
      ['a wrong answer without Arabic', (w) => { delete w.facts[0]!.wrong[2].home.say.ar; }],
      ['a remark on the clip under a yes', (w) => { w.said.check.footage_problems = 'It may be another match'; }],
      ['a fix without a word under a yes', (w) => { w.said.check.fixes = [{ row_s: 3 }]; }],
      ['the drawer had another file', (w) => { w.said.draw.file = 'e'.repeat(64); }],
      ['the drawer did not say which file', (w) => { delete w.said.draw.file; }],
      ['the checker did not say which file', (w) => { delete w.said.check.file; }],
      ['a clip without its bytes in the name', (w) => { w.goal.mirrored_url = CLIP.replace(`-${FILE}`, ''); }],
      ['a clip with half of its bytes in the name', (w) => { w.goal.mirrored_url = CLIP.replace(FILE, FILE.slice(0, 12)); }],
      ['a clip at an address the game does not play', (w) => { w.goal.mirrored_url = CLIP.replace(/moon-(\w+)\.mp4$/, `releases/${'a'.repeat(64)}/$1.mp4`); }],
    ];
    expect(attacks).toHaveLength(26);
    expect(attacks.filter(([, change]) => { const w = ONE(); change(w); return letsIn(bound(w)) !== 'no'; }).map(([name]) => name)).toEqual([]);
  });

  it('does not take the five of the third review', () => {
    const attacks: Attack[] = [
      ['6: his number is seen away from the ball, and his name stands on the screen', (w) => { only({ caption: 'Vexo Lunardi', clock: '62:10', clock_s: 2, sides: both })(w); w.said.read.off_ball = [41]; }],
      ['7: his own side and the score, and he had the same score against another side', only({ men: his, score_before: '0-0', score_after: '1-0', sides: { ...both, other: null } })],
      ['8: a video whose title names a second man, whom nobody of us knows', (w) => { Object.assign(w, BY_VIDEO()); w.facts[0]!.video.title = 'Vexo Lunardi celebrates Milo Vantor goal | Dust United vs Crater City 2041'; }],
      ['9: the bytes stand behind the address and not in it', (w) => { w.goal.mirrored_url = `${CLIP.replace(/moon-\w+\.mp4$/, 'mutable.mp4')}?x=/goal-clips/moon-${FILE}.mp4`; }],
      ['10: a country for a man', (w) => { w.facts[0]!.wrong[0].scorer = named('Germany'); }],
      ['10: a man who is not among our people', (w) => { w.facts[0]!.wrong[0].person = null; }],
      ['10: two names of one man', (w) => { w.facts[0]!.wrong[0].person.id = w.facts[0]!.wrong[1].person.id; }],
    ];
    expect(attacks.filter(([, change]) => { const w = ONE(); change(w); return letsIn(bound(w)) !== 'no'; }).map(([name]) => name)).toEqual([]);
    // One side alone, whichever it is, and only when no other goal of his had this score (fourth review, B1).
    for (const side of ['scoring', 'other']) for (const only_step of [false, true]) {
      const alone = ONE(); only({ men: his, score_before: '0-0', score_after: '1-0', sides: { ...both, [side]: null } })(alone); alone.facts[0]!.only_step = only_step;
      expect(letsIn(bound(alone)), `${side} ${only_step}`).toBe(only_step ? 'yes' : 'no');
    }
  });

  it('keeps the right answer whatever is changed: one field, or any two', () => {
    /** The goal that players would be told is right, in every language. */
    const told = (w: Whole) => { const t = G.textsFor(w.goal as never, w.facts); return JSON.stringify([w.goal.scorer, w.goal.year, w.goal.goal_ordinal, 'missing' in t ? t : [t.title, t.options.find((o) => o.is_correct)!.text]]); };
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
