import { describe, expect, it } from 'vitest';
import '../setup.js';

const { doing, gameKey, madeOf, NOTHING, outputsOf, puzzle, WORK, WORK_KINDS } = await import('../../src/modules/harness/harness.agent-outputs.js');
const { gameOf, workOf } = await import('../../src/modules/harness/harness.agent-work.js');
const { MAKERS } = await import('../../src/modules/harness/harness.flow.js');
type Done = Parameters<typeof outputsOf>[0];
type Found = typeof NOTHING;

const at = new Date('2026-12-25T06:00:00Z');
const job = (over: Partial<Done>): Done => ({ id: 'j1', kind: 'fact_check', result: null, input: null, item_id: null, brief_id: null, day_round_id: null, content_round_id: null, write_request_id: null, show_pack_id: null, idea_id: null, ask_id: null, at, ...over });
const found = (over: Partial<Found>): Found => ({ ...NOTHING, ...over });
const moon = (over: object = {}) => ({ id: 'i1', brief_id: 'b1', stage: 'validated', difficulty: 'hard', category: 'Moons', question_id: null, created_at: at, revise_count: 0, payload: { prompt: { en: 'Which moon is green?' }, options: [{ text: { en: 'Zorb' }, is_correct: true }, { text: { en: 'Blip' }, is_correct: false }] }, ...over });
const open = (over: object = {}) => ({ kind: 'fact_check', game: null, about: null, level: null, n: null, again: false, line: null, ...over });

describe('what the agents made', () => {
  it('knows every job of the live map, and no job about investors or players', () => {
    for (const kind of MAKERS.flatMap((m) => m.steps.flatMap((s) => s.kinds))) expect(WORK_KINDS).toContain(kind);
    expect(Object.keys(WORK).filter((k) => /outreach|feedback|report|game_plan/.test(k))).toEqual([]);
    // Three lines of WORK are parts of a kind, told apart where they are counted.
    for (const kind of [...Object.keys(WORK).filter((k) => !['rewrite', 'hunt', 'hunt_check'].includes(k)), 'answer_hunt']) expect(doing(open({ kind })), kind).not.toBe('Working');
  });

  it('adds up what is the same thing, the most first, and leaves out nothing made', () => {
    expect(madeOf([{ kind: 'round_check', n: 1 }, { kind: 'fact_check', n: 40 }, { kind: 'content_check', n: 2 }, { kind: 'make', n: 0 }, { kind: 'rewrite', n: 3 }, { kind: 'content_repair', n: 2 }, { kind: 'outreach_find', n: 9 }]))
      .toEqual([{ sort: 'check', n: 42, word: 'questions checked' }, { sort: 'write', n: 5, word: 'questions fixed' }, { sort: 'check', n: 1, word: 'puzzle checked' }]);
  });

  it('says in one sentence what a job is on', () => {
    expect(doing(open({ kind: 'make', about: 'Moons', level: 'hard', n: 10 }))).toBe('Writing 10 hard questions about Moons');
    expect(doing(open({ kind: 'make', about: 'Moons', again: true }))).toBe('Fixing a question about Moons');
    expect(doing(open({ kind: 'content_check', line: 'bank', n: 20 }))).toBe('Answering 20 questions from the question bank, without seeing our answers');
    expect(doing(open({ kind: 'day_judge', n: 1 }))).toBe('Reading 1 new puzzle before players get them');
    expect(doing(open({ kind: 'answer_hunt', line: 'hunt', n: 12 }))).toBe('Answering 12 questions to see which right answers a game refuses');
    expect(doing(open({ kind: 'answer_hunt', line: 'check', n: 1 }))).toBe('Checking the answers a game refused');
  });

  it('names the game a job is for as HQ does', () => {
    expect([gameKey('zone_match'), gameKey('friendly'), gameKey(null)]).toEqual(['zone-match', 'ranked', null]);
    expect([gameOf(open({ kind: 'content_check' })), gameOf(open({ kind: 'content_check', line: 'bank' })), gameOf(open({ kind: 'round_write', game: 'pistas' })), gameOf(open())]).toEqual(['zone-match', 'zone-match', 'pistas', 'zone-match']);
  });
});

describe('one line per agent', () => {
  const agents = [{ slug: 'fact-checker', provider: 'codex', model: 'gpt-9-sol', used: 'claude-opus-9', usedProvider: 'claude' }, { slug: 'idle', provider: 'codex', model: 'gpt-9-sol', used: null, usedProvider: null }];
  const row = (over: object) => ({ agent: 'fact-checker', kind: 'fact_check', status: 'done' as const, jobs: 3, n: 3, ...over });
  const last = (over: object = {}) => ({ agent: 'fact-checker', status: 'done' as const, at, error: null, ...over });

  it('counts, names a stand-in, and leaves out who did nothing', () => {
    const [line, ...rest] = workOf(agents, [row({}), row({ status: 'failed', jobs: 1, n: 0 })], [last()], [{ ...open(), id: 'x', agent: 'fact-checker', since: at }], [{ agent: 'fact-checker', n: 4 }]);
    expect(rest).toEqual([]);
    expect(line).toMatchObject({ agent: 'fact-checker', model: 'claude-opus-9', standIn: true, queued: 4, failed: 1, failing: null, lastAt: at.toISOString(), made: [{ n: 3, word: 'questions checked' }], now: [{ doing: 'Checking the facts of a question', game: 'zone-match' }] });
  });

  it('says why when the latest one failed', () => {
    expect(workOf(agents, [row({}), row({ status: 'failed', jobs: 2, n: 0 })], [last({ status: 'failed', error: 'usage limit' })], [], [])[0]).toMatchObject({ failed: 2, failing: 'The AI account had reached its limit' });
    // Also days later, when nothing ran since.
    // Its next try waits for an AI account: that is no fault, whatever the last one said. With one job that does not wait for it, it is.
    const queued = (seatless: boolean) => [{ agent: 'fact-checker', n: 1, seatless }];
    expect(workOf(agents, [], [last({ status: 'failed', error: 'exit 1' })], [], queued(true))[0]!.failing).toMatch(/\blimit\b.*goes on by itself/);
    expect(workOf(agents, [], [last({ status: 'failed', error: 'exit 1' })], [], queued(false))[0]!.failing).not.toMatch(/goes on by itself/);
    expect(workOf(agents, [], [last()], [], queued(true))[0]!.failing).toBeNull();
    expect(workOf(agents, [], [last({ status: 'failed', error: 'usage limit' })], [], [])).toMatchObject([{ failed: 0, failing: 'The AI account had reached its limit', lastAt: at.toISOString() }]);
  });

  it('calls only another company’s AI a stand-in, not an older one of its own', () => {
    const [a] = agents;
    expect(workOf([{ ...a!, used: 'gpt-8-luna', usedProvider: 'codex' }], [], [last()], [], [])[0]).toMatchObject({ model: 'gpt-9-sol', standIn: false });
  });
});

describe('its latest work, readable', () => {
  it('shows a checked question with the word on it', () => {
    const [o] = outputsOf(job({ item_id: 'i1' }), found({ items: [moon()], verdicts: [{ job_id: 'other', decision: 'pass', score: null, issues: [] }, { job_id: 'j1', decision: 'reject', score: null, issues: [{ problem: 'No page says so' }] }] }));
    expect(o).toMatchObject({ game: 'ranked', shelf: null, verdict: 'Thrown out', tone: 'bad', why: 'No page says so', item: { title: 'Which moon is green?', tags: ['hard', 'Moons'], lines: [{ text: 'Zorb', mark: 'right' }, { text: 'Blip', mark: 'wrong' }] } });
  });

  it('shows the planned facts, and what was dropped before anybody wrote it', () => {
    const plan = (p: object) => outputsOf(job({ kind: 'plan', brief_id: 'b1' }), { ...NOTHING, briefs: [{ id: 'b1', difficulty: 'easy', count: 2, plan: p, category: 'Moon League' }] })[0]!;
    expect(plan({ facts: [{ ask: 'Who won cup 9?', answer: 'Dust United', why: '' }], repeats: 3, obvious: 1 })).toMatchObject({ verdict: 'Planned', why: 'Dropped before writing: 3 asked already, 1 too obvious.', item: { title: '2 easy questions about Moon League', lines: [{ text: 'Who won cup 9? → Dust United' }] } });
    expect(plan({ facts: [], nothing_new: true, repeats: 4, obvious: 0 })).toMatchObject({ verdict: 'Nothing new found, nothing written', tone: 'warn', why: 'Dropped before writing: 4 asked already.' });
    expect(plan({ angles: [{ subtopic: 'Cup finals', count: 2 }] })).toMatchObject({ verdict: 'Planned', why: '', item: { lines: [{ text: 'Cup finals' }] } });
  });
  it('puts a question that is in the game on the list where it is marked', () => {
    const [live, out] = outputsOf(job({ kind: 'make', brief_id: 'b1' }), found({ items: [moon({ stage: 'live', question_id: 'q9' }), moon({ id: 'i2', stage: 'rejected' }), moon({ id: 'i3', brief_id: 'b2' })] }));
    expect(live).toMatchObject({ shelf: 'bank', verdict: 'In the game now', item: { id: 'q9' } });
    expect(out).toMatchObject({ shelf: 'refused', verdict: 'Thrown out by a checker', item: { id: 'i2' } });
  });

  it('never shows the planted questions of a blind round', () => {
    const asked = (id: string, over: object = {}) => ({ id, hash: '', order: [1, 0], correctIndex: 0, ...over });
    const answer = (id: string, letter: string) => ({ id, answer: letter, verdict: 'ok', how: 'known', note: null, url: null, translations: [] });
    const q = (id: string) => ({ id, category: 'Moons', question: `Moon ${id}?`, options: { A: 'Blip', B: 'Zorb' } });
    const outputs = outputsOf(job({ kind: 'content_check', content_round_id: 'r1', input: { line: 'bank', checker: 'codex', questions: [q('a'), q('b'), q('t')] } }),
      found({ answers: [{ round_id: 'r1', checker: 'claude', asked: [], items: [] }, { round_id: 'r1', checker: 'codex', asked: [asked('a'), asked('b'), asked('t', { test: true })], items: [answer('a', 'B'), answer('b', 'A'), answer('t', 'A')] }] }));
    expect(outputs.map((o) => [o.item.id, o.verdict, o.shelf])).toEqual([['a', 'Same answer as ours', 'bank'], ['b', 'Gave another answer', 'bank']]);
    expect(outputs[0]!.item.lines).toEqual([{ text: 'Blip', mark: 'wrong' }, { text: 'Zorb', mark: 'right' }]);
  });

  it('shows what looks untrue before how good it is', () => {
    const read = { game: 'dato-falso', shelf: 'days', title: 'Zorb', lines: [], tags: [], made_by: 'A script', verdict: 'good', reasons: [], why: 'Fun.' };
    const outputs = outputsOf(job({ kind: 'quality_read', input: { game: 'dato-falso', shelf: 'days', items: [{ id: 'a' }, { id: 'b' }] } }), found({ read: [{ ...read, item_id: 'a', doubt: '' }, { ...read, item_id: 'b', doubt: 'He never was there.' }, { ...read, item_id: 'c', doubt: '' }] }));
    expect(outputs.map((o) => [o.verdict, o.tone, o.why])).toEqual([['Good', 'good', 'Fun.'], ['Something looks untrue', 'bad', 'He never was there. Fun.']]);
  });

  it('reads a puzzle of the Day Judge as a title and lines', () => {
    expect(puzzle('2026-12-28:1', '[hard] Orbits twice | fit: Zorb, Blip | mines: Krill')).toMatchObject({ title: 'Orbits twice', lines: [{ text: 'fit: Zorb, Blip' }, { text: 'mines: Krill' }], tags: [expect.stringMatching(/^day of Mon.* 28 Dec$/)] });
    expect(puzzle('2026-12-28:0', 'Green: a, b || Blue: c, d')).toMatchObject({ title: 'A board of 2 groups', lines: [{ text: 'Green: a, b' }, { text: 'Blue: c, d' }] });
    const [o] = outputsOf(job({ kind: 'day_judge', input: { reading: 'r', game: 'buscaminas', items: [{ id: '2026-12-28:1', text: 'Orbits twice | fit: Zorb' }, { id: '2026-12-28:2', text: 'x' }] } }), found({ readings: [{ id: 'r', answer: [{ id: '2026-12-28:1', verdict: 'weak', reasons: ['too easy'], doubt: '', why: '' }] }] }));
    expect(o).toMatchObject({ game: 'buscaminas', shelf: null, verdict: 'Weak', why: 'too easy' });
  });

  it('tells a dropped puzzle from a corrected one', () => {
    const round = { id: 'd1', game: 'pistas', plan_job_id: null, status: 'checked', difficulty: 'easy', subject: 'Zorb', hint: null, note: null, draft: {}, checked: {}, used_on: null, created_at: at };
    const of = (result: object) => outputsOf(job({ kind: 'round_check', day_round_id: 'd1', result }), found({ rounds: [round] }))[0]!;
    expect(of({ dropped: 'Two moons fit' })).toMatchObject({ verdict: 'Thrown out', why: 'Two moons fit', shelf: 'rounds' });
    expect(of({ saved: true, changed: 2, removed: 1 })).toMatchObject({ verdict: 'Passed after changes', why: 'Facts: 2 corrected, 1 taken out.' });
    expect(of({ saved: true, changed: 0, removed: 0, added: 1 })).toMatchObject({ verdict: 'Passed after changes', why: 'Facts: 1 added.' });
    expect(of({ saved: true, changed: 0, removed: 0 }).verdict).toBe('Passed');
  });

  it('says that a question sent back was rewritten since', () => {
    const of = (revise_count: number) => outputsOf(job({ item_id: 'i1' }), found({ items: [moon({ revise_count })], verdicts: [{ job_id: 'j1', decision: 'revise', score: null, issues: [{ problem: 'Two moons fit' }] }] }))[0]!.why;
    expect([of(0), of(1)]).toEqual(['Two moons fit', 'Two moons fit It was rewritten since.']);
  });

  it('never calls a show question passed that nobody checked', () => {
    const q = (check: string, note?: string) => ({ check, note, view: { prompt: { en: 'Which moon is green?' }, options: [{ text: 'Zorb', correct: true }] } });
    const outputs = outputsOf(job({ kind: 'show_check', show_pack_id: 'p', input: { indexes: [0, 1, 2, 3] } }), found({ packs: [{ id: 'p', day: '2026-12-28', questions: [q('ok'), q('skipped', 'No checker could be asked'), q('flagged', 'Two fit'), q('unchecked')] }] }));
    expect(outputs.map((o) => [o.verdict, o.tone, o.why])).toEqual([['Passed', 'good', ''], ['Not checked', 'warn', 'No checker could be asked'], ['A person has to look', 'bad', 'Two fit']]);
  });

  it('shows the questions of the Daily questions maker with what each step said', () => {
    const draft = (id: string, state: string, saidOf: object = {}, reason = '') => ({ id, question_id: `q-${id}`, kind: 'true_false' as const, state, reason, undone_by: null, said: saidOf,
      before: { difficulty: 'easy', prompt: { en: `Is Zorb ${id}?` }, payload: {} }, after: { prompt: { en: `Is Zorb ${id} now?` }, payload: { options: [{ text: { en: 'True' }, is_correct: true }, { text: { en: 'False' }, is_correct: false }] } } });
    const drafts = [draft('a', 'published', { judge: { why: 'A nice one' }, changes: ['3 is now 4'] }), draft('b', 'refused', { ended: 'facts' }, 'No page says so'), draft('c', 'facts'), draft('x', 'judge')];
    const ran = (kind: string) => outputsOf(job({ kind, input: { game: 'daily-challenges', items: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] }, result: { answered: 3 } }), found({ drafts })).map((o) => [o.item.id, o.shelf, o.verdict, o.tone, o.why]);
    expect(ran('types_facts')).toEqual([['q-a', 'types', 'Passed after changes', 'good', 'Put right: 3 is now 4'], ['q-b', 'stopped', 'Thrown out', 'bad', 'No page says so'], ['q-c', null, 'Not proven yet, looked up again', 'plain', '']]);
    expect(ran('types_judge')).toEqual([['q-a', 'types', 'Good', 'good', 'A nice one'], ['q-b', 'stopped', 'Good', 'good', ''], ['q-c', null, 'Good', 'good', '']]);
    const [o] = outputsOf(job({ kind: 'types_read', input: { items: [{ id: 'a' }] } }), found({ drafts }));
    expect(o).toMatchObject({ game: 'daily-challenges', verdict: 'Passed', item: { title: 'Is Zorb a now?', live: true, lines: [{ text: 'True', mark: 'right' }, { text: 'False', mark: 'wrong' }] } });
    expect(doing(open({ kind: 'types_facts', n: 5 }))).toBe('Checking the facts of 5 questions for the Daily Challenges');
    expect(madeOf([{ kind: 'types_answer', n: 10 }, { kind: 'fact_check', n: 1 }])).toEqual([{ sort: 'check', n: 11, word: 'questions checked' }]);
  });

  it('shows which answers the Answer Tester tried, and what was said of the refused ones', () => {
    const questions = [{ n: 1, ask: 'played for Mossford AND Quillby' }, { n: 2, ask: 'born on Zorb' }, { n: 3, ask: 'nobody answered' }];
    const hunts = [{ id: 'h1', answers: [{ n: 1, answer: 'Ollo Brindle' }, { n: 1, answer: 'Tam Wick' }, { n: 2, answer: 'Zed Quill' }], refused: [{ n: 1, question: 0, answer: 'Ollo Brindle' }], checked: [{ n: 1, fits: 'yes', page: 'https://zorb.example/ollo', why: 'Both squads name him' }] }];
    const hunt = outputsOf(job({ kind: 'answer_hunt', input: { hunt: 'h1', step: 'hunt', questions }, result: { answers: 3 } }), found({ hunts }));
    expect(hunt).toMatchObject([
      { verdict: 'The game refuses 1', tone: 'warn', why: 'Ollo Brindle', shelf: null, item: { title: 'played for Mossford AND Quillby', lines: [{ text: 'Ollo Brindle, Tam Wick' }], tags: ['2 answers tried'] } },
      { verdict: 'The game takes them all', tone: 'good' },
    ]);
    const checked = outputsOf(job({ kind: 'answer_hunt', input: { hunt: 'h1', step: 'check', questions, claims: [{ n: 1, question: 1, answer: 'Ollo Brindle' }] }, result: { answers: 1 } }), found({ hunts }));
    expect(checked).toMatchObject([{ verdict: 'Right', tone: 'good', why: 'Both squads name him', item: { title: 'Ollo Brindle: played for Mossford AND Quillby', sources: ['https://zorb.example/ollo'] } }]);
  });
});
