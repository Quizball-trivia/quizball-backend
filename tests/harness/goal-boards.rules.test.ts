import { describe, expect, it } from 'vitest';
import '../setup.js';
import { DRAWN, KNOWN, MEASURED, READ, all, goal } from './goal-boards.fixtures.js';

const R = await import('../../src/modules/harness/harness.goal-boards.rules.js');
type J = Record<string, any>;
const row = (over: Partial<import('../../src/modules/harness/harness.goal-boards.rules.js').GoalRow> = {}) => ({ id: 'b1', state: 'draw' as const, board: null, game: null, said: {}, rounds: 0, lost: 0, ...over });
const drew = { board: { anything: 'as measured' }, game: DRAWN, faults: [], model: 'analyst' };
const facts = (words: string[]) => ({ items: [{ id: 'b1', claims: words.map((verdict, i) => ({ c: i + 1, verdict, is: verdict === 'false' ? 'It was his brother' : '', url: 'https://records.moonleague.org/2041', seen: true })) }], model: 'facts' });

describe('a goal on its way', () => {
  it('goes from the drawing to the comparison, to the facts, and then waits for a person', () => {
    const drawn = R.goalMoved(row(), goal(), drew);
    expect(drawn).toMatchObject({ state: 'check', rounds: 1, lost: 0, game: { start: 2, goal: 4.5 } });
    const checked = R.goalMoved(row({ ...drawn, state: 'check' }), goal(), { pass: true, fixes: [], model: 'checker' });
    expect(checked.state).toBe('facts');
    const told = R.goalMoved(row({ ...checked, state: 'facts' }), goal(), facts(['true', 'true', 'true']));
    expect(told).toMatchObject({ state: 'waiting', said: { leave: [], doubt: '', sources: ['https://records.moonleague.org/2041'] } });
  });
  it('never says "live": that is a person’s word, or the gate’s when the goal goes in', () => {
    for (const state of ['draw', 'check', 'facts', 'read'] as const) for (const a of [drew, { pass: true, fixes: [] }, facts(['true', 'true', 'true']), READ as J, null, {}, { state: 'live' }]) expect(R.goalMoved(row({ state, board: {}, game: DRAWN as J }), goal(), a as J | null).state).not.toBe('live');
  });
  it('stops where the clip does not show the goal', () => {
    expect(R.goalMoved(row(), goal(), { no_footage: 'Only photographs' })).toMatchObject({ state: 'no_clip', reason: 'Only photographs', said: { ended: 'draw' } });
    expect(R.goalMoved(row({ state: 'check' }), goal(), { footage_problems: 'It is another match', pass: false })).toMatchObject({ state: 'no_clip' });
    // A remark about the clip under a good comparison, or the word "None", stops nothing.
    expect(R.goalMoved(row({ state: 'check' }), goal(), { footage_problems: 'A replay follows after the goal', pass: true })).toMatchObject({ state: 'facts' });
    expect(R.goalMoved(row({ state: 'check', rounds: 1 }), goal(), { footage_problems: 'None.', pass: false, fixes: [{ problem: 'The pass goes to the wrong man', fix: '' }] })).toMatchObject({ state: 'draw' });
  });
  it('is drawn again with what was wrong, three times at most', () => {
    const wrong = { pass: false, fixes: [{ row_s: 3.2, problem: 'The keeper is too far left', fix: 'Two metres to the right' }], model: 'checker' };
    const back = R.goalMoved(row({ state: 'check', board: { b: 1 }, game: DRAWN as J, rounds: 1 }), goal(), wrong);
    expect(back).toMatchObject({ state: 'draw', said: { fixes: ['At 3.2 s: The keeper is too far left Two metres to the right'] } });
    expect(R.goalInput(row({ ...back, state: 'draw' }), goal())).toMatchObject({ before: { b: 1 }, fixes: [expect.stringContaining('too far left')] });
    expect(R.goalMoved(row({ state: 'check', rounds: 3 }), goal(), wrong)).toMatchObject({ state: 'refused', reason: expect.stringContaining('After 3 drawings') });
  });
  it('is drawn again when the game would not take it', () => {
    const offTarget = { ...drew, game: { ...DRAWN, steps: [...DRAWN.steps.slice(0, 3), { ...DRAWN.steps[3], to: [35, 80] }] } };
    expect(R.goalMoved(row(), goal(), offTarget)).toMatchObject({ state: 'draw', rounds: 1, said: { fixes: ['shot must end at the attacked goal mouth (y ≥ 100, near x=34)'] } });
    expect(R.goalMoved(row({ rounds: 2 }), goal(), offTarget)).toMatchObject({ state: 'refused' });
  });
  it('takes no answer, an empty one or "not right" without a reason for nothing, and lets go after three', () => {
    for (const a of [null, {}, { board: {}, game: {} }]) expect(R.goalMoved(row(), goal(), a)).toMatchObject({ state: 'draw', lost: 1 });
    expect(R.goalMoved(row({ state: 'check' }), goal(), { pass: false, fixes: [] })).toMatchObject({ state: 'check', lost: 1 });
    expect(R.goalMoved(row({ lost: 2 }), goal(), null)).toMatchObject({ state: 'dropped', said: { silent: true } });
  });
});

describe('the texts of a goal', () => {
  it('a false goal goes, an unproven line under it only leaves', () => {
    const at = row({ state: 'facts' });
    expect(R.goalMoved(at, goal(), facts(['false', 'true', 'true']))).toMatchObject({ state: 'refused', reason: 'The goal itself is told wrong: It was his brother' });
    const kept = R.goalMoved(at, goal(), facts(['true', 'unsure', 'false']));
    expect(kept).toMatchObject({ state: 'waiting', said: { leave: [{ about: 'fun_fact', why: 'no page says so' }, { about: 'bonus', why: 'It was his brother' }] } });
    expect(R.textsKept(goal(), kept.said)).toEqual({ fun_fact: null, bonus: null });
    expect(R.textsKept(goal(), {})).toEqual({ fun_fact: goal().fun_fact, bonus: goal().bonus });
  });
  it('asks once more when no page settles the goal, then a person is told', () => {
    const once = R.goalMoved(row({ state: 'facts' }), goal(), facts(['unsure', 'true', 'true']));
    expect(once).toMatchObject({ state: 'facts', lost: 0, said: { twice: true } });
    // A job that came to nothing is not that second look.
    expect(R.goalMoved(row({ state: 'facts', lost: 1 }), goal(), facts(['unsure', 'true', 'true']))).toMatchObject({ state: 'facts' });
    expect(R.goalMoved(row({ state: 'facts', said: { twice: true } }), goal(), facts(['unsure', 'true', 'true']))).toMatchObject({ state: 'waiting', said: { doubt: expect.stringContaining('No page') } });
  });
  it('a page nobody could open proves nothing', () => {
    const blind = { items: [{ claims: [1, 2, 3].map((c) => ({ c, verdict: 'true', is: '', url: 'https://x.org', seen: null })) }] };
    expect(R.goalMoved(row({ state: 'facts', said: { twice: true } }), goal(), blind)).toMatchObject({ state: 'waiting', said: { leave: [{ about: 'fun_fact' }, { about: 'bonus' }] } });
  });
  it('knows which languages are missing', () => {
    expect(R.languagesMissing(goal())).toEqual([]);
    const { ka: _ka, ...noGeorgian } = all('Vexo Lunardi'); const { de: _de, ...noGerman } = all('He won it');
    const g = goal();
    expect(R.languagesMissing({ ...g, options: (g.options as J[]).map((o, i) => (i ? o : { ...o, text: noGeorgian })) })).toEqual(['ka']);
    expect(R.languagesMissing(goal({ fun_fact: noGerman }))).toEqual(['de']);
  });
  it('knows a goal no drawing can put right', () => {
    expect(R.ownFaults(goal())).toEqual([]);
    expect(R.ownFaults(goal({ video_url: 'not an address' }))).toHaveLength(1);
  });
  it('asks for the goal, the fact and the bonus as claims a page can settle', () => {
    const claims = R.goalClaims(goal({ goal_ordinal: 2 }));
    expect(claims.map((c) => c.about)).toEqual(['goal', 'fun_fact', 'bonus']);
    expect(claims[0]).toMatchObject({ must: [['Vexo Lunardi', 'Lunardi']], text: expect.stringContaining('his goal number 2 of that match') });
  });
});

describe('a goal that a second reader has read', () => {
  const at = (said: J = {}, over: J = {}) => row({ state: 'read' as never, board: MEASURED as J, game: DRAWN as J, rounds: 2, said: { draw: { model: 'claude-x' }, ...said }, ...over });
  const read = (over: J = {}) => ({ ...READ, ...over, model: 'gpt-x' });
  it('waits with the word of the gate when everything agrees', () => {
    const m = R.goalMoved(at(), goal(), read(), [KNOWN]);
    expect(m).toMatchObject({ state: 'waiting', said: { gate: { ok: true, reasons: [] } } });
    expect(m.said).not.toHaveProperty('redrawn');
  });
  it('tells the reader neither the goal nor the drawing', () => {
    const asked = R.goalInput(at(), goal());
    expect(asked).toEqual({ board: 'b1', clip: 'https://media.example.org/moon.mp4', start: 2, goal: 4.5 });
  });
  it('is drawn again once, told where to look but not what the other one saw, and then waits with the reasons', () => {
    const wrong = read({ goal_s: 7.3 });
    const back = R.goalMoved(at(), goal(), wrong, [KNOWN]);
    expect(back).toMatchObject({ state: 'draw', rounds: 1, said: { redrawn: true, fixes: [expect.stringContaining('at which second the ball is in the goal')] } });
    expect(JSON.stringify(back.said.fixes)).not.toContain('7.3');
    const drawn = R.goalMoved(row({ ...back, state: 'draw' }), goal(), { ...drew, board: MEASURED });
    expect(drawn.said).not.toHaveProperty('gate'); expect(drawn.said).not.toHaveProperty('read');
    expect(R.goalMoved(at({ redrawn: true }), goal(), wrong, [KNOWN])).toMatchObject({ state: 'waiting', said: { gate: { ok: false, reasons: [expect.stringContaining('7.3 s for the second reader')] } } });
  });
  it('goes to a person at once when a new drawing would not help', () => {
    for (const [answer, known] of [[read(), null], [read({ followed: false, problem: 'Only in slow motion', goal_s: 9 }), [KNOWN]]] as const) expect(R.goalMoved(at(), goal(), answer, known)).toMatchObject({ state: 'waiting', said: { gate: { ok: false } } });
  });
  it('is not let in when nobody knows whose model drew it or read it', () => {
    for (const draw of [{}, { model: '' }, { model: 'someone-1' }]) expect(R.goalMoved(at({ draw }), goal(), read(), [KNOWN]).said.gate).toMatchObject({ ok: false, reasons: [expect.stringContaining('not known which AI')] });
    for (const model of [undefined, '', 'someone-1']) expect(R.goalMoved(at(), goal(), { ...READ, model }, [KNOWN]).said.gate).toMatchObject({ ok: false, reasons: [expect.stringContaining('not known which AI')] });
  });
  it('is not let in when another answer counts as right', () => {
    const g = goal(); const options = (g.options as J[]).map((o, i) => ({ ...o, is_correct: i === 1 }));
    expect(R.goalMoved(at(), goal({ options }), read(), [KNOWN]).said.gate).toMatchObject({ ok: false, reasons: expect.arrayContaining([expect.stringContaining('“Second Moon”')]) });
  });
  it('waits at once when the reader could not follow anything', () => {
    const nothing = { followed: false, problem: 'Only the crowd', attack_on_screen: null, start: null, ball: [], men: {}, goal_s: null, finish: { side: null }, model: 'gpt-x' };
    expect(R.goalMoved(at(), goal(), nothing, [KNOWN])).toMatchObject({ state: 'waiting', said: { gate: { ok: false, look: [], reasons: expect.arrayContaining(['The second reader could not follow the move at normal speed: Only the crowd']) } } });
  });
  it('is not let in by a reader of the same make, with another board in the game, or with a doubt about the goal', () => {
    expect(R.goalMoved(at({ draw: { model: 'gpt-y' } }), goal(), read(), [KNOWN]).said.gate).toMatchObject({ ok: false });
    expect(R.goalMoved(at({}, { game: { ...DRAWN, steps: [{ ...DRAWN.steps[0], to: [38, 80] }, ...DRAWN.steps.slice(1)] } }), goal(), read(), [KNOWN]).said.gate).toMatchObject({ ok: false });
    expect(R.goalMoved(at({ doubt: 'No page was found' }), goal(), read(), [KNOWN]).said.gate).toMatchObject({ ok: false, reasons: ['No page was found'] });
  });
  it('is not let in when players would see another clip than the reader, or not the goal in it', () => {
    const word = (over: J) => R.goalMoved(at(), goal(over), read(), [KNOWN]).said.gate as J;
    const clip = (name: string) => `https://lfbwhxvwubzeqkztghok.supabase.co/storage/v1/object/public/goal-clips/${name}.mp4`;
    expect(word({ mirrored_url: clip('moon'), video_url: clip('tide'), clip_start_s: 1, clip_end_s: 6 }).ok).toBe(true);
    for (const over of [{ video_url: clip('tide') }, { clip_start_s: 3, clip_end_s: 9 }, { clip_start_s: 0, clip_end_s: 4 }]) expect(word(over)).toMatchObject({ ok: false, reasons: ['Players would see another clip, or a part of it without the goal'] });
  });
  it('leaves the extra question out when its answers are not the same in every language', () => {
    const bonus = goal().bonus as J; const swapped = JSON.parse(JSON.stringify(bonus)) as J;
    [swapped.options[0].text.es, swapped.options[1].text.es] = [swapped.options[1].text.es, swapped.options[0].text.es];
    const word = (g: J, said: J = {}) => R.goalMoved(at(said), goal(g), read(), [KNOWN]).said.gate as J;
    expect(word({})).not.toHaveProperty('leave');
    expect(word({ bonus: swapped })).toMatchObject({ ok: true, leave: [{ about: 'bonus' }] });
    expect(word({ bonus: swapped }, { leave: [{ about: 'bonus', why: 'no page says so' }] })).not.toHaveProperty('leave');
  });
  it('waits for a person when no reader answers', () => {
    expect(R.goalMoved(at({}, { lost: 2 }), goal(), null)).toMatchObject({ state: 'waiting', lost: 0, said: { gate: { ok: false, reasons: ['No second reader answered'] } } });
  });
});

describe('what HQ shows of a goal', () => {
  const line = (state: string, said: J = {}, job_id: string | null = null) => ({ state: state as never, said, job_id });
  it('says what came of each step', () => {
    expect(R.goalWord('draw', line('check'))).toBe('passed');
    expect(R.goalWord('check', line('draw', { check: {} }))).toBe('back');
    expect(R.goalWord('draw', line('no_clip', { ended: 'draw' }))).toBe('clip');
    expect(R.goalWord('check', line('refused', { ended: 'check' }))).toBe('out');
    expect(R.goalWord('facts', line('refused', { ended: 'draw', person: true }))).toBe('passed');
    expect(R.goalWord('draw', line('dropped', { ended: 'draw', silent: true }))).toBe('none');
    expect(R.goalWord('check', line('check', {}, 'j1'), 'j1')).toBe('soon');
  });
});
