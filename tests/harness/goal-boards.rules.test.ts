import { describe, expect, it } from 'vitest';
import '../setup.js';
import { CLIP, DRAWN, FILE, KNOWN, LOOK, MEASURED, READ, all, clipAt, goal } from './goal-boards.fixtures.js';

const R = await import('../../src/modules/harness/harness.goal-boards.rules.js');
type J = Record<string, any>;
const row = (over: Partial<import('../../src/modules/harness/harness.goal-boards.rules.js').GoalRow> = {}) => ({ id: 'b1', state: 'draw' as const, board: null, game: null, said: {}, rounds: 0, lost: 0, ...over });
const drew = { board: { anything: 'as measured' }, game: DRAWN, faults: [], model: 'analyst', file: FILE };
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
    for (const state of ['draw', 'check', 'facts', 'read', 'look'] as const) for (const a of [drew, { pass: true, fixes: [] }, facts(['true', 'true', 'true']), READ as J, LOOK as J, null, {}, { state: 'live' }]) expect(R.goalMoved(row({ state, board: {}, game: DRAWN as J }), goal(), a as J | null).state).not.toBe('live');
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
  it('names a text with a broken word, which is no fault of the drawing', () => {
    expect(R.brokenIn(goal())).toEqual([]);
    const g = goal({ fun_fact: { ...all('He won the cup'), ka: 'მან თაsი მოიგო' } });
    expect(R.brokenIn(g)).toEqual([expect.stringMatching(/^fun_fact\.ka: .*"თაsი"/)]);
    expect(R.ownFaults(g)).toEqual([]);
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
  /** What the steps before it left behind. */
  const about = (g: ReturnType<typeof goal>, step: 'check' | 'read' | 'look', board: J = MEASURED as J, game: J = DRAWN as J) => ({ of: R.stampOf(step, R.goalInput(row({ state: step, board, game }), g)) });
  const before = (g = goal(), board: J = MEASURED as J, game: J = DRAWN as J): J => ({ draw: { model: 'claude-x', file: FILE, of: R.stampOf('draw', { clip: g.mirrored_url, board, game }) }, check: { pass: true, fixes: [], footage_problems: '', model: 'claude-x', file: FILE, ...about(g, 'check', board, game) }, doubt: '', leave: [], claims: R.claimTexts(g) });
  const at = (said: J = {}, over: J = {}) => row({ state: 'read' as never, board: MEASURED as J, game: DRAWN as J, rounds: 2, said: { ...before(), ...said }, ...over });
  const LOOKED = R.stampOf('look', { clip: CLIP, animation: DRAWN });
  const read = (over: J = {}) => ({ ...READ, ...about(goal(), 'read'), ...over, model: 'gpt-x' });
  const look = (over: J = {}) => ({ ...LOOK, of: LOOKED, ...over, model: 'gpt-x' });
  /** The word of the gate when both have answered. */
  const word = (over: J = {}, said: J = {}, answer: J = read(), seen: J = look()) => { const g = goal(over); return R.gated(at({ ...before(g), read: answer, look: seen, ...said }), g, [KNOWN]); };

  it('is looked at once more by another make when everything agrees, and then waits with the word of the gate', () => {
    const m = R.goalMoved(at(), goal(), read(), [KNOWN]);
    expect(m).toMatchObject({ state: 'look', lost: 0 });
    expect(m.said).not.toHaveProperty('gate');
    const done = R.goalMoved(row({ ...m, state: 'look' }), goal(), look(), [KNOWN]);
    expect(done).toMatchObject({ state: 'waiting', said: { gate: { ok: true, reasons: [] } } });
    expect(done.said).not.toHaveProperty('repairs');
  });
  it('never lets in by itself a board that begins after its move, or does not say so clearly, though everybody agrees with what is drawn', () => {
    const drawn = (over: J) => { const b = { ...(MEASURED as J), ...over }; return R.gated(at({ ...before(goal(), b), read: read(), look: look() }, { board: b }), goal(), [KNOWN]); };
    expect(drawn({ begins: 'move', missing: '' })).toMatchObject({ ok: true, reasons: [] });
    for (const odd of [{ begins: 'late', missing: 'the first dribble' }, { begins: 'late', missing: '' }, { begins: undefined, missing: undefined }, { missing: undefined }, { begins: null, missing: '' }, { begins: 'MOVE' }, { begins: ['move'] }, { missing: 'the first dribble' }, { missing: ['the first dribble'] }, { missing: {} }, { missing: null }]) {
      const w = drawn(odd);
      expect(w.ok, JSON.stringify(odd)).toBe(false);
      expect(w.reasons.join(), JSON.stringify(odd)).toMatch(/begins after the move did|not said clearly/);
    }
    expect(drawn({ begins: 'late', missing: 'the first dribble' }).reasons.join()).toContain('Not drawn: the first dribble');
  });
  it('tells the reader neither the goal nor the drawing, and the looker neither the goal nor what we think', () => {
    expect(R.goalInput(at(), goal())).toEqual({ board: 'b1', clip: CLIP, start: 2, goal: 4.5, not_by: 'claude-x' });
    expect(R.goalInput(at({}, { state: 'look' }), goal())).toEqual({ board: 'b1', clip: CLIP, animation: DRAWN, of: LOOKED, not_by: 'claude-x' });
  });
  it('is repaired three times at most, told where to look but not what the reader saw, and then waits with the reasons', () => {
    const wrong = read({ goal_s: 7.3 });
    const back = R.goalMoved(at(), goal(), wrong, [KNOWN]);
    expect(back).toMatchObject({ state: 'draw', rounds: 1, said: { repairs: 1, fixes: [expect.stringContaining('at which second the ball is in the goal')] } });
    expect(JSON.stringify(back.said.fixes)).not.toContain('7.3');
    const drawn = R.goalMoved(row({ ...back, state: 'draw', said: { ...back.said, look: look() } }), goal(), { ...drew, board: MEASURED });
    for (const k of ['gate', 'read', 'look']) expect(drawn.said).not.toHaveProperty(k);
    expect(R.goalMoved(at({ repairs: 2 }), goal(), wrong, [KNOWN])).toMatchObject({ state: 'draw', said: { repairs: 3 } });
    expect(R.goalMoved(at({ repairs: 3 }), goal(), wrong, [KNOWN])).toMatchObject({ state: 'waiting', said: { gate: { ok: false, reasons: expect.arrayContaining([expect.stringContaining('7.3 s for the second reader')]) } } });
  });
  it('is repaired for a difference that a player would notice, only in that, and then waits with it', () => {
    const seen = look({ differences: [{ s: 3.2, what: 'The keeper dives to the other side', noticed: true }, { s: 2, what: 'He is a step deeper', noticed: false }] });
    const back = R.goalMoved(at({ read: read() }, { state: 'look' }), goal(), seen, [KNOWN]);
    expect(back).toMatchObject({ state: 'draw', rounds: 1, said: { repairs: 1, fixes: [expect.stringContaining('at 3.2 s, The keeper dives to the other side'), expect.stringMatching(/small thing.*He is a step deeper/)] } });
    expect(R.goalInput(row({ ...back, state: 'draw' }), goal())).toMatchObject({ before: { build_start_s: 2 }, fixes: [expect.any(String), expect.any(String)] });
    expect(R.goalMoved(at({ read: read(), repairs: 3 }, { state: 'look' }), goal(), seen, [KNOWN])).toMatchObject({ state: 'waiting', said: { gate: { ok: false, reasons: ['The finished animation differs from the clip: at 3.2 s, The keeper dives to the other side'] } } });
  });
  it('asks the reader again only when he saw it differently, or when the seconds are others', () => {
    const seen = look({ differences: [{ s: 3.2, what: 'The keeper is missing', noticed: true }] });
    const back = R.goalMoved(at({ read: read() }, { state: 'look' }), goal(), seen, [KNOWN]);
    const drawn = (board: J) => R.goalMoved(row({ ...back, state: 'draw' }), goal(), { ...drew, board, game: DRAWN });
    const checked = (m: ReturnType<typeof R.goalMoved>) => R.goalMoved(row({ ...m, state: 'check' }), goal(), { pass: true, fixes: [], footage_problems: '', close: 9, file: FILE }, [KNOWN]);
    expect(checked(drawn(MEASURED as J))).toMatchObject({ state: 'look', said: { read: { followed: true } } });
    const other = checked(drawn({ ...MEASURED, build_start_s: 1.5 }));
    expect(other.state).toBe('waiting');
    expect(other.said).not.toHaveProperty('read');
    const his = R.goalMoved(at(), goal(), read({ goal_s: 7.3 }), [KNOWN]);
    expect(R.goalMoved(row({ ...his, state: 'draw' }), goal(), { ...drew, board: MEASURED, game: DRAWN }).said).not.toHaveProperty('read');
  });
  it('keeps the goal for a person when its repair comes to nothing', () => {
    const fixing = { ...before(), repairs: 1, fixes: ['Look at the keeper'] };
    const drawing = row({ state: 'draw', board: MEASURED as J, game: DRAWN as J, rounds: 2, said: fixing });
    // The texts were checked before.
    expect(R.goalMoved({ ...drawing, state: 'check' }, goal(), { pass: true, fixes: [], footage_problems: '', close: 9, file: FILE })).toMatchObject({ state: 'waiting', said: { repairs: 1 } });
    expect(R.goalMoved({ ...drawing, state: 'check', said: { ...fixing, claims: ['Other words'] } }, goal(), { pass: true, fixes: [], footage_problems: '', close: 9, file: FILE })).toMatchObject({ state: 'facts' });
    const waits = (m: ReturnType<typeof R.goalMoved>, why: string) => expect(m).toMatchObject({ state: 'waiting', board: MEASURED, said: { gate: { ok: false, reasons: expect.arrayContaining([expect.stringContaining(why)]) } } });
    waits(R.goalMoved({ ...drawing, state: 'check', rounds: 3 }, goal(), { pass: false, fixes: [{ row_s: 3, problem: 'The keeper stands still', fix: 'Let him dive' }] }), 'At 3 s: The keeper stands still');
    waits(R.goalMoved(drawing, goal(), { ...drew, faults: ['nobody has the ball'] }), 'nobody has the ball');
    waits(R.goalMoved({ ...drawing, lost: 2 }, goal(), null), 'Look at the keeper');
  });
  it('wants a second look that is whole, of this very animation and clip, and by another make', () => {
    expect(word().ok).toBe(true);
    const ends = (seen: unknown) => word({}, { look: seen });
    for (const seen of [undefined, null, {}, { ...LOOK, model: 'gpt-x' }, look({ of: R.stampOf('look', { clip: CLIP, animation: { ...DRAWN, pace: 1.7 } }) }), look({ of: R.stampOf('look', { clip: clipAt('tide'), animation: DRAWN }) })]) expect(ends(seen)).toMatchObject({ ok: false, need: 'look', reasons: ['Nobody has compared the finished animation with the clip a second time'] });
    for (const over of [{ seen: null }, { seen: 'true' }, { differences: null }, { differences: [{ what: 'The keeper is missing' }] }, { differences: [{ what: '', noticed: false }] }, { differences: {} }]) expect(ends(look(over)), JSON.stringify(over)).toMatchObject({ ok: false, reasons: [expect.stringContaining('cannot be read')] });
    expect(ends(look({ seen: false, problem: 'Only the crowd' })).reasons).toEqual(['The animation could not be compared with the clip a second time: Only the crowd']);
    // A yes with a problem beside it is a no (fourth review, B4).
    expect(ends(look({ problem: 'Only the crowd' })).reasons).toEqual(['The animation could not be compared with the clip a second time: Only the crowd']);
    expect(ends(look({ problem: 'None.' })).ok).toBe(true);
    for (const model of ['claude-y', '', undefined, 'someone-1']) expect(ends({ ...look(), model }), model).toMatchObject({ ok: false, reasons: [expect.stringContaining('not by another make')] });
  });
  it('gets its second look whatever else is against it, so that a person has a good drawing, and never goes in for that', () => {
    const seen = look({ differences: [{ s: 3, what: 'The keeper is missing', noticed: true }] });
    for (const [said, known] of [[{ doubt: 'No page was found' }, [KNOWN]], [{}, null]] as const) {
      const m = R.goalMoved(at(said), goal(), read(), known);
      expect(m.state).toBe('look');
      expect(R.goalMoved(row({ ...m, state: 'look' }), goal(), seen, known)).toMatchObject({ state: 'draw', said: { repairs: 1, fixes: [expect.stringContaining('The keeper is missing')] } });
      expect(R.goalMoved(row({ ...m, state: 'look' }), goal(), look(), known)).toMatchObject({ state: 'waiting', said: { gate: { ok: false } } });
    }
  });
  it('goes to a person at once when the reader could not follow it', () => {
    expect(R.goalMoved(at(), goal(), read({ followed: false, problem: 'Only in slow motion', goal_s: 9 }), [KNOWN])).toMatchObject({ state: 'waiting', said: { gate: { ok: false } } });
  });
  it('is not let in when nobody knows whose model drew it or read it', () => {
    for (const draw of [{}, { model: '' }, { model: 'someone-1' }]) expect(word({}, { draw }).reasons).toContainEqual(expect.stringContaining('not known which AI'));
    for (const model of [undefined, '', 'someone-1']) expect(word({}, {}, { ...read(), model })).toMatchObject({ ok: false, reasons: [expect.stringContaining('not known which AI')] });
  });
  it('waits at once when the reader could not follow anything', () => {
    const nothing = { followed: false, problem: 'Only the crowd', attack_on_screen: null, start: null, ball: [], men: {}, goal_s: null, finish: { side: null }, model: 'gpt-x' };
    expect(R.goalMoved(at(), goal(), nothing, [KNOWN])).toMatchObject({ state: 'waiting', said: { gate: { ok: false, look: [], reasons: expect.arrayContaining(['The second reader could not follow the move at normal speed: Only the crowd']) } } });
  });
  it('is not let in by a reader of the same make, with another board in the game, or without the steps before', () => {
    const same = word({}, {}, { ...read(), model: 'claude-y' });
    expect(same.ok).toBe(false);
    expect(same.reasons).toContain('The second reader is of the same make as the one who drew it');
    const other = { ...DRAWN, steps: [{ ...DRAWN.steps[0], to: [38, 80] }, ...DRAWN.steps.slice(1)] };
    expect(R.gated({ ...at({ ...before(goal(), MEASURED, other as J), read: read(), look: look({ of: R.stampOf('look', { clip: CLIP, animation: other }) }) }), game: other as J }, goal(), [KNOWN]).reasons).toEqual(['The board of the game is not the one that was compared']);
    expect(word({}, { doubt: 'No page was found' }).reasons).toEqual(['No page was found']);
    for (const said of [{ doubt: undefined }, { leave: undefined }, { leave: {} }, { leave: ['bonus'] }, { leave: [{ about: 'Bonus', why: '' }] }]) expect(word({}, said).reasons).toEqual(['It is not known whether a page bears the goal out']);
    for (const check of [undefined, { file: FILE }, { pass: 'true', file: FILE }, { pass: false, file: FILE }]) expect(word({}, { check }).reasons).toEqual(['It is not known that the drawing was compared with the clip and nothing was found']);
    for (const claims of [undefined, [], ['Another line']]) expect(word({}, { claims }).reasons).toEqual(['Its texts are not the ones that were checked']);
  });
  it('is not let in when players would see no clip, another one than the reader, or not the goal in it (review, finding 9)', () => {
    const clipped = (over: J) => { const g = goal(over); return R.gated(at({ ...before(g), read: read(about(g, 'read')), look: look(about(g, 'look')) }), g, [KNOWN]); };
    expect(clipped({ video_url: clipAt('tide'), clip_start_s: 1, clip_end_s: 6 }).ok).toBe(true);
    for (const over of [{ mirrored_url: 'https://media.example.org/moon.mp4' }, { mirrored_url: null }, { mirrored_url: '' }, { mirrored_url: null, video_url: CLIP, clip_start_s: 1, clip_end_s: 6 }, { mirrored_url: clipAt('tide').replace('lfbwhxvwubzeqkztghok', 'moon') }, { clip_start_s: 3, clip_end_s: 9 }, { clip_start_s: 0, clip_end_s: 4 }]) expect(clipped(over).reasons, JSON.stringify(over)).toContainEqual(expect.stringContaining('Players would see no clip of ours, another one, or a part of it without the goal'));
  });
  it('goes by a proof only when it is about this drawing, these texts and this clip, whichever proof it is (review 6, finding 1)', () => {
    const g = goal();
    const good = { ...before(g), read: read(), look: look() };
    const other = { ...MEASURED, players: MEASURED.players.map((p) => (p.id === 'd1' ? { ...p, at: [40, 88] } : p)) } as J;
    const played = { ...DRAWN, players: other.players } as J;
    const tide = goal({ mirrored_url: clipAt('tide') });
    const says: Record<string, string> = { draw: 'not known which AI', check: 'not known that the drawing was compared', read: 'has not seen these seconds', look: 'Nobody has compared the finished animation' };
    expect(R.gated(at(good), g, [KNOWN]).ok).toBe(true);
    const stale: Array<[string, J, ReturnType<typeof goal>, J]> = [
      ['draw', { ...good, draw: before(g, other, played).draw }, g, {}], ['draw', { ...good, draw: { model: 'claude-x', file: FILE } }, g, {}], ['check', { ...good, check: before(g, other, played).check }, g, {}], ['check', { ...good, check: { pass: true, model: 'claude-x', file: FILE } }, g, {}],
      ['read', { ...good, read: read(about(tide, 'read')) }, g, {}], ['read', { ...good, read: read(about(g, 'read', { ...MEASURED, build_start_s: 1 })) }, g, {}], ['read', { ...good, read: read({ of: undefined }) }, g, {}],
      ['look', { ...good, look: look(about(g, 'look', other, played)) }, g, {}], ['look', { ...good, look: look(about(tide, 'look')) }, g, {}],
      // Another drawing in the row, with the word on the one before it.
      ['draw', good, g, { board: other, game: played }], ['check', good, g, { board: other, game: played }],
      // Other words, another clip.
      ['check', { ...good, claims: R.claimTexts(goal({ fun_fact: all('His helmet broke.') })) }, goal({ fun_fact: all('His helmet broke.') }), {}], ['read', good, tide, {}], ['check', good, tide, {}],
    ];
    for (const [step, said, asked, over] of stale) { const w = R.gated({ ...at(said), ...over }, asked, [KNOWN]); expect(w.ok, step).toBe(false); expect(w.reasons.join(), step).toContain(says[step]); expect(w.need ?? null, step).toBe(step === 'look' && w.reasons.length === 1 ? 'look' : null); }
  });
  it('takes no answer for one about the goal as it is now when it changed in between', () => {
    const asked = R.goalInput(at({}, { state: 'read' }), goal());
    expect(R.goalMoved(at(), goal({ mirrored_url: clipAt('tide') }), read(), [KNOWN], asked)).toMatchObject({ state: 'read', lost: 0 });
    // No answer about the old one does not count against the new one either.
    for (const lost of [2, Infinity]) {
      const changed = R.goalMoved(at({}, { lost }), goal({ mirrored_url: clipAt('tide') }), null, [KNOWN], asked);
      expect(changed).toMatchObject({ state: 'read', lost: lost === 2 ? 2 : 0 });
      expect(changed.said.tried).toBeUndefined();
    }
    expect(R.goalMoved(at({}, { lost: 2 }), goal(), null, [KNOWN], asked)).toMatchObject({ state: 'waiting' });
    expect(R.goalMoved(at(), goal(), read(), [KNOWN], asked)).toMatchObject({ state: 'look' });
    expect(R.goalMoved(at({ read: read() }, { state: 'look' }), goal(), look({ of: 'another animation' }), [KNOWN])).toMatchObject({ state: 'look', lost: 1 });
  });
  it('always leaves the fun fact and the extra question out: nobody has read their words in every language (review 7, finding 7)', () => {
    expect(word()).toMatchObject({ ok: true, leave: [{ about: 'fun_fact' }, { about: 'bonus' }] });
    expect(word({ bonus: null, fun_fact: null })).not.toHaveProperty('leave');
    expect(word({}, { leave: [{ about: 'fun_fact', why: 'no page says so' }, { about: 'bonus', why: 'no page says so' }] })).not.toHaveProperty('leave');
  });
  it('is not let in when whoever compared it had something against the clip (review 7, finding 10)', () => {
    const check = (footage_problems: string) => ({ ...before().check, footage_problems });
    expect(word({}, { check: check('The ball leaves the picture before it is in') })).toMatchObject({ ok: false, reasons: ['It is not known that the drawing was compared with the clip and nothing was found', 'Whoever compared it says of the clip: The ball leaves the picture before it is in'] });
    for (const none of ['', 'None.', 'n/a']) expect(word({}, { check: check(none) }).ok, none).toBe(true);
  });
  it('takes no yes with something to change beside it (review 8, B5)', () => {
    const check = (over: J) => ({ ...before().check, ...over });
    const seen = word({}, { check: check({ fixes: [{ problem: 'The wrong man shoots' }] }) });
    expect(seen).toMatchObject({ ok: false, reasons: [expect.stringContaining('nothing was found'), 'Whoever compared it wants something changed: The wrong man shoots'] });
    expect(seen).not.toHaveProperty('need');
    for (const fixes of [[{}], ['The keeper'], [{ row_s: 3 }]]) expect(word({}, { check: check({ fixes }) }).ok, JSON.stringify(fixes)).toBe(false);
    // The gate asks for that comparison once more, and what is found then goes back to the one who drew it.
    const said = { ...before(), check: check({ fixes: [{ problem: 'The wrong man shoots' }] }) };
    expect(R.owed(at(said), goal())).toBe('check');
    const again = (answer: J, rounds = 2) => R.goalMoved(at(said, { state: 'check', rounds }), goal(), { file: FILE, ...answer }, [KNOWN]);
    expect(again({ pass: true, fixes: [{ problem: 'The wrong man shoots' }] })).toMatchObject({ state: 'draw', said: { repairs: 1, gate_work: true, fixes: ['The wrong man shoots'] } });
    expect(again({ pass: true, fixes: [], footage_problems: 'A logo hides the ball' })).toMatchObject({ state: 'waiting', said: { gate: { ok: false, reasons: ['The clip: A logo hides the ball'] } } });
    // On its first way it goes on to a person, who reads the remark.
    expect(R.goalMoved(row({ state: 'check' }), goal(), { pass: true, fixes: [{ problem: 'A step to the left' }] })).toMatchObject({ state: 'facts' });
  });
  it('is let in only when every step names the very file that players get (review 8, B6)', () => {
    const why = (step: string) => [expect.stringContaining(`this very file of the clip was looked at in: ${step}`)];
    for (const file of ['e'.repeat(64), undefined, null, '', 'moon']) {
      expect(word({}, {}, read(), look({ file })).reasons, `look ${file}`).toEqual(why('look'));
      expect(word({}, { draw: { ...before().draw, file } }).reasons, `draw ${file}`).toEqual(why('draw'));
      expect(word({}, { check: { ...before().check, file } }).ok, `check ${file}`).toBe(false);
      expect(word({}, {}, read({ file })).ok, `read ${file}`).toBe(false);
    }
    // A clip without its bytes in the name can be another one tomorrow.
    const moon = goal({ mirrored_url: CLIP.replace(`-${FILE}`, '') });
    expect(R.gated(at({ ...before(moon), read: read(about(moon, 'read')), look: look(about(moon, 'look')) }), moon, [KNOWN]).reasons).toContainEqual(expect.stringContaining('looked at in: draw, check, read, look'));
    // What does not say which file it was is asked for again; a drawing nobody can place costs nothing more.
    expect(R.owed(at({ read: read({ file: undefined }) }), goal())).toBe('read');
    expect(R.owed(at({ read: read({ sides: undefined }) }), goal())).toBe('read');
    expect(R.owed(at({ read: read() }), goal())).toBeNull();
    expect(R.owed(at({ check: { ...before().check, file: undefined } }), goal())).toBe('check');
    for (const draw of [{ ...before().draw, file: undefined }, { ...before().draw, model: 'someone-1' }]) expect(R.owed(at({ draw, check: undefined }), goal())).toBeNull();
  });
  it('takes no word on the goal without the page that says so (review 8)', () => {
    const told = (url: unknown, verdict = 'true') => R.goalMoved(row({ state: 'facts', said: { twice: true } }), goal(), { items: [{ claims: [1, 2, 3].map((c) => ({ c, verdict, is: 'It was his brother', url, seen: true })) }] });
    for (const url of [undefined, '', null, 'the records', 'ftp://records.moonleague.org']) { expect(told(url), String(url)).toMatchObject({ state: 'waiting', said: { doubt: expect.stringContaining('No page') } }); expect(told(url, 'false').state, String(url)).toBe('waiting'); }
    expect(told('https://records.moonleague.org/2041')).toMatchObject({ said: { doubt: '' } });
  });
  it('goes by where a model ran, too: one that ran elsewhere than its make does is nobody’s (review 7, worker finding 2)', () => {
    expect(word({}, {}, { ...read(), provider: 'codex' }, { ...look(), provider: 'codex' }).ok).toBe(true);
    expect(word({}, {}, { ...read(), provider: 'claude' }).reasons).toEqual([expect.stringContaining('not known which AI')]);
    expect(word({}, {}, read(), { ...look(), provider: 'claude' }).reasons).toEqual([expect.stringContaining('not by another make')]);
  });
  it('waits for a person when no reader or no second look comes', () => {
    expect(R.goalMoved(at({}, { lost: 2 }), goal(), null)).toMatchObject({ state: 'waiting', lost: 0, said: { gate: { ok: false, reasons: ['No second reader answered'] } } });
    const quiet = R.goalMoved(at({ read: read() }, { state: 'look', lost: 2 }), goal(), null, [KNOWN]);
    expect(quiet).toMatchObject({ state: 'waiting', lost: 0, said: { gate: { ok: false, reasons: ['The second look at the finished animation brought no answer'] } } });
    // The gate asks nobody a fourth time.
    expect(R.gated({ ...at(), said: quiet.said }, goal(), [KNOWN])).toMatchObject({ ok: false, reasons: ['The second look at the finished animation brought no answer'] });
  });
});

describe('what HQ shows of a goal', () => {
  it('lets the owner change both limits on paid calls, within bounds (review 7, finding 15)', async () => {
    const { EDITABLE_POLICIES } = await import('../../src/modules/harness/harness.schemas.js');
    for (const [key, good, bad] of [['goals.calls_per_goal', [1, 25, 60], [0, 61, 2.5, '25']], ['goals.calls_per_day', [0, 60, 300], [-1, 301, null]], ['goals.most_waiting', [0, 12, 100], [-1, 101, 2.5, '12', null]]] as const) {
      const schema = (EDITABLE_POLICIES as J)[key];
      for (const v of good) expect(schema.safeParse(v).success, `${key} ${v}`).toBe(true);
      for (const v of bad) expect(schema.safeParse(v).success, `${key} ${v}`).toBe(false);
    }
  });
  it('stands for everything a yes is about: every language, which answer is right, the board and the clip (review 7, finding 4)', () => {
    const shown = { ...goal(), clip: CLIP, game: DRAWN };
    const mark = R.shownMark(shown);
    const options = (change: (o: J[]) => void) => { const o = JSON.parse(JSON.stringify(goal().options)) as J[]; change(o); return o; };
    const others: J[] = [{ options: options((o) => { o[0]!.is_correct = false; o[1]!.is_correct = true; }) }, { options: options((o) => { o[2]!.text.ar = 'Moon'; }) }, { title: { ...all('Vexo Lunardi — Dust United vs Crater City, 2041'), el: 'Moon' } }, { fun_fact: { ...all('He played the match with a broken helmet.'), ka: 'Moon' } }, { bonus: null }, { clip: clipAt('tide') }, { mirrored_url: clipAt('tide') }, { game: { ...DRAWN, pace: 2 } }, { clip_start_s: 1 }, { goal_ordinal: 2 }, { year: 2040 }];
    for (const over of others) expect(R.shownMark({ ...shown, ...over }), JSON.stringify(over).slice(0, 60)).not.toBe(mark);
    expect(R.shownMark(JSON.parse(JSON.stringify({ ...shown, bonus: Object.fromEntries(Object.entries(goal().bonus as J).reverse()) })))).toBe(mark);
    const at = R.cardAt(new Date('2041-05-17T20:04:05.678Z'), mark);
    expect(at).toMatch(/^2041-05-17T20:04:05\.678\d{15}Z$/);
    expect(new Date(at).toISOString()).toBe('2041-05-17T20:04:05.678Z');
    for (const ms of ['000', '004', '045', '999']) expect(R.timeIn(R.cardAt(new Date(`2041-05-17T20:04:05.${ms}Z`), mark))).toBe(`2041-05-17T20:04:05.${ms}Z`);
    expect(R.timeIn('2041-05-17T20:04:05.045Z')).toBe('2041-05-17T20:04:05.045Z');
    expect([R.markIn(at), R.markIn('2041-05-17T20:04:05.678Z')]).toEqual([mark, '']);
  });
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
