import { describe, expect, it } from 'vitest';
import '../setup.js';
import * as R from '../../src/modules/harness/harness.daily-types.rules.js';
import { READ_PLACES } from '../../src/modules/harness/harness.quality-rules.js';
import { questionPayloadSchema } from '../../src/modules/questions/questions.schemas.js';
import { CLUBS, LANGS, ONE_OF_EACH, career, chain, clues, countdown, inAll, lineUp, order, pairs, pick, statement } from './daily-types.fixtures.js';

type J = Record<string, any>;
const page = 'https://records.moonleague.org/cup';
const nothing: R.Differs = { more: [], less: [], numbers: [] };
const before = (d: R.TypeDraft, id = 'live') => R.asBefore(id, d);
/** A fact check that found every claim true on a page our own code has seen, changed where the test says. */
const facts = (d: R.TypeDraft, differs = nothing, over: Record<number, J> = {}, problem = '') => ({
  claims: R.claimsOf(d, differs).claims.map((c, i) => ({ c: i + 1, verdict: 'true', is: d.kind === 'put_in_order' && c.about !== 'order' ? String(2040 + i) : '', url: page, seen: true, ...over[i] })), problem,
});
const inEvery = (d: R.TypeDraft) => R.written(d, R.toWrite(d)!, Object.fromEntries(Object.entries(R.toWrite(d)!.texts as Record<string, string>).map(([k, t]) => [k, inAll(t)])));

describe('the shape a daily question must have', () => {
  it('lets each kind through as it should be, and knows every kind the rules of the judge know', () => {
    for (const kind of R.KINDS) {
      expect([kind, R.shapeFaults(ONE_OF_EACH[kind])]).toEqual([kind, []]);
      expect(questionPayloadSchema.safeParse(ONE_OF_EACH[kind].payload).success).toBe(true);
    }
    const judged = READ_PLACES.filter((p) => p.game === 'daily-challenges').map((p) => p.group!).sort();
    expect([...R.KINDS, ...Object.keys(R.NO_DRAFTS).filter((k) => k !== 'football_logic')].sort()).toEqual(judged);
  });
  it('stops what cannot be asked, and says what is wrong', () => {
    const says = (d: R.TypeDraft) => R.shapeFaults(d).join(' ');
    expect(says({ ...career(), payload: { type: 'career_path' } })).toMatch(/not stored the way/);
    expect(says(career('Vexo Lunardi', ['Crater City', 'Crater City', 'Orbit Town']))).toMatch(/same club twice/);
    // A loan that became a move: one stay, before anybody is asked.
    const twice = R.cleaned(career('Vexo Lunardi', ['Crater City', 'Dust United', 'Dust United', 'Crater City', 'Orbit Town']));
    expect((twice.payload as J).clubs.map((c: J) => c.en)).toEqual(['Crater City', 'Dust United', 'Crater City', 'Orbit Town']);
    expect(says(career('Vexo Lunardi', ['Crater City', 'Dust United (loan)', 'Orbit Town']))).toMatch(/explanation behind it/);
    expect(says(clues('Dust Unit'))).toBe('');
    expect(says({ ...clues(), payload: { ...(clues().payload as J), accepted_answers: ['Vexo Lunardi', 'Orbit'] } })).toMatch(/clue says the name/);
    expect(says(statement('Vexo Lunardi is the current captain of Orbit Town.'))).toMatch(/True only for now/);
    expect(says(statement('Vexo Lunardi holds the record for goals in the Moon Cup.'))).toMatch(/True only for now/);
    expect(says(order(['Crater City', 'Crater City', 'Orbit Town', 'Nova SC']))).toMatch(/are the same/);
    expect(says(pairs([['Crater City', 4, 'Dust United', 4], ['Orbit Town', 7, 'Comet Rovers', 3], ['Vega FC', 6, 'Nova SC', 2]]))).toMatch(/not stored the way/);
    expect(says(pick(['Ada Moon', 'Bo Crater', 'Cy Dust', 'Di Orbit', 'Ed Comet'], ['Gus Vega', 'Hal Rover', 'Ian Lune']))).toMatch(/asks for six/);
    expect(says(countdown(['Crater City', 'Dust United']))).toMatch(/It has 2 answers/);
    expect(says(countdown(undefined, `Which clubs ${'really '.repeat(30)}won?`))).toMatch(/Too long for a phone/);
  });
  it('finds a name in a clue also in Georgian, with its ending, and not inside another word', () => {
    expect(R.namedInClue('I beat Lunardi twice', ['Vexo Lunardi', 'Lunardi'])).toBe('Lunardi');
    expect(R.namedInClue('გოლი ლუნარდის გავუტანე', ['ლუნარდი'])).toBe('ლუნარდი');
    expect(R.namedInClue('I was the best man there', ['Bes'])).toBeNull();
  });
  it('drops the empty texts a writer left for a translator', () => {
    const raw = { ...statement(), prompt: { en: 'Dust United won.', ka: '', ru: ' ' } };
    expect(R.cleaned(raw).prompt).toEqual({ en: 'Dust United won.' });
  });
  it('drops what a player would see in an order and no step checks', () => {
    const raw = order();
    (raw.payload as J).items[1] = { ...(raw.payload as J).items[1], details: { en: 'Winners in 1066' }, emoji: '🏆' };
    const items = (R.cleaned(raw).payload as J).items;
    expect(items.map((i: J) => [i.details, i.emoji])).toEqual([[null, null], [null, null], [null, null], [null, null]]);
    expect(items[1]).toMatchObject({ id: 'i1', sort_value: 2, label: { en: 'Dust United' } });
  });
  it('stops a statement that names nobody, for no page could prove it', () => {
    expect(R.shapeFaults(statement('The referee blows twice at half-time.')).join()).toMatch(/names nobody/);
    expect(R.shapeFaults(statement('Dust Unіted won the 2041 Moon Cup final.')).join()).toMatch(/^In English .*Unіted/);
  });
});

describe('repeats', () => {
  it('one question a footballer, under whichever of his names', () => {
    expect(R.sameQuestion(before(career('Vexo Lunardi')), before(career('Vexo Lunardi', ['Nova SC', 'Vega FC', 'Orbit Town'])))).toBe(true);
    const full = { ...career('Vexandro da Silva Lunardi'), payload: { ...(career('Vexandro da Silva Lunardi').payload as J), accepted_answers: ['Vexo Lunardi', 'Lunardi'] } };
    expect(R.sameQuestion(before(career('Vexo Lunardi')), before(full))).toBe(true);
    expect(R.sameQuestion(before(career('Ada Lunardi')), before(career('Vexo Lunardi')))).toBe(false);
    expect(R.sameQuestion(before(career('Vexo Lunardi')), before(clues('Vexo Lunardi')))).toBe(false);
  });
  it('the same statement in other words is one, another year or another club is not', () => {
    const live = before(statement('Dust United won the 2041 Moon Cup final.'));
    expect(R.sameQuestion(live, before(statement('The 2041 Moon Cup final was won by Dust United.')))).toBe(true);
    expect(R.sameQuestion(live, before(statement('Dust United won the 2042 Moon Cup final.')))).toBe(false);
    expect(R.sameQuestion(before(statement('He joined Crater City on a free transfer.')), before(statement('He joined Orbit Town on a free transfer.')))).toBe(false);
  });
  it('the same names under almost the same question are one, a few names shared are not', () => {
    expect(R.sameQuestion(before(countdown()), before(countdown(undefined, 'Name the Moon Cup winners of the 2040s')))).toBe(true);
    expect(R.sameQuestion(before(countdown()), before(countdown(['Crater City', 'A', 'B', 'C', 'D', 'E'], 'Name the clubs that lost a Moon Cup semi-final')))).toBe(false);
    expect(R.sameQuestion(before(order()), before(order(['Vega FC', 'Nova SC', 'Lune AC', 'Sun SK'])))).toBe(false);
  });
  it('shows the judge the live ones that come closest, and never the question itself', () => {
    const near = R.nearest(before(statement('Dust United lost the 2041 Moon Cup final.'), 'me'), [before(statement(), 'a'), before(statement('Vexo Lunardi was born on Mars.'), 'b'), before(statement(), 'me')]);
    expect(near.map((n) => n.id)).toEqual(['a']);
    const input = R.judgeInput([{ id: 'x', draft: statement(), near }]) as J;
    expect(input.items[0].text).toContain('ALREADY IN THE GAME: Dust United won the 2041');
    expect(input.reasons).toHaveProperty('repeat');
    expect(input.about).toContain('[True or False]');
    expect(JSON.stringify(input)).not.toContain('ONLY FOR PLAYERS');
    const home = R.judgeInput([{ id: 'x', draft: career(), near: [], home: 'uk' }, { id: 'y', draft: career('Ada Moon'), near: [] }]) as J;
    expect(home.items.map((i: J) => /ONLY FOR PLAYERS IN UNITED KINGDOM/.test(i.text))).toEqual([true, false]);
    expect(home.about).toContain('hardly any fan in that very country');
  });
});

describe('the answer given without seeing ours', () => {
  const read = (d: R.TypeDraft, a: J) => R.readBlind(d, 's', { verdict: 'ok', how: 'known', ...a });
  const letters = (d: R.TypeDraft, names: string[]) => { const shown = Object.entries((R.blindAsk(d, 's') as J).items ?? (R.blindAsk(d, 's') as J).options) as Array<[string, string]>; return names.map((n) => shown.find(([, t]) => t === n)![0]); };
  it('never shows the checker what is right', () => {
    for (const kind of R.KINDS) {
      const asked = JSON.stringify(R.blindAsk(ONE_OF_EACH[kind], 's'));
      expect(asked).not.toMatch(/is_correct|sort_value|left_value|accepted|display_answer/);
      if (kind === 'career_path' || kind === 'clue_chain') expect(asked).not.toMatch(/Lunardi|Astra/);
      if (kind === 'high_low') expect(asked).not.toMatch(/\b[2-9]\b/);
      if (kind === 'countdown_list') expect(asked).not.toContain('Crater');
    }
    // The order it is shown in is not the right one every time.
    const firsts = new Set(Array.from({ length: 20 }, (_, i) => Object.values((R.blindAsk(order(), `s${i}`) as J).items)[0]));
    expect(firsts.size).toBeGreaterThan(1);
  });
  it('goes on with our answer, stops with another one', () => {
    expect(read(career(), { answer: 'Lunardi' }).say).toBe('go');
    expect(read(career(), { answer: 'Ada Moon' })).toMatchObject({ say: 'no', why: expect.stringContaining('ours is Vexo Lunardi') });
    expect(read(career(), { answer: 'Vexo Lunardi', also: ['Ada Moon'] })).toMatchObject({ say: 'no', why: expect.stringContaining('somebody else') });
    expect(read(statement(), { answer: 'true' }).say).toBe('go');
    expect(read(statement(), { answer: 'false' }).say).toBe('no');
    expect(read(order(), { answer: letters(order(), CLUBS) }).say).toBe('go');
    expect(read(order(), { answer: letters(order(), [...CLUBS].reverse()) }).say).toBe('no');
    expect(read(pick(), { answer: letters(pick(), ['Fay Nova', 'Ada Moon', 'Bo Crater', 'Cy Dust', 'Di Orbit', 'Ed Comet']) }).say).toBe('go');
    expect(read(pick(), { answer: letters(pick(), ['Gus Vega', 'Ada Moon', 'Bo Crater', 'Cy Dust', 'Di Orbit', 'Ed Comet']) }).say).toBe('no');
    expect(read(pairs(), { answer: [[9, 4], [8, 3], [6, 2]] })).toMatchObject({ say: 'go', with: { numbers: [[9, 4], [8, 3], [6, 2]] } });
    expect(read(pairs(), { answer: [[3, 4], [7, 3], [6, 2]] }).say).toBe('no');
  });
  it('takes no answer, no page and doubt as "ask again", and a question that is unfair as no', () => {
    expect(R.readBlind(statement(), 's', null).say).toBe('again');
    expect(read(statement(), { answer: 'true', how: 'web', url: '' }).say).toBe('again');
    expect(read(statement(), { answer: 'true', verdict: 'unsure' }).say).toBe('again');
    expect(read(statement(), { answer: 'maybe' }).say).toBe('again');
    for (const verdict of ['ambiguous', 'stale', 'wrong']) expect(read(statement(), { answer: 'true', verdict }).say).toBe('no');
  });
  it('keeps what a list lacks for the fact check, and refuses a list that is another one', () => {
    const names = ['Crater City', 'Dust United', 'Orbit Town', 'Comet Rovers', 'Vega FC', 'Lune AC'];
    expect(read(countdown(), { answer: names })).toMatchObject({ say: 'go', with: { more: ['Lune AC'], less: ['Nova SC'] } });
    expect(read(countdown(), { answer: ['Crater City', 'Sun SK', 'Mars SK'] }).say).toBe('no');
  });
  it('shows a footballer under the name fans know, when it is one the game takes', () => {
    const full = { ...career('Vexandro da Silva Lunardi'), payload: { ...(career('Vexandro da Silva Lunardi').payload as J), accepted_answers: ['Vexo'] } };
    const v = read(full, { answer: 'Vexo' });
    expect(v).toMatchObject({ say: 'go', with: { known: 'Vexo' } });
    const p = R.underKnownName(full, 'Vexo').payload as J;
    expect(p.display_answer).toEqual({ en: 'Vexo' });
    expect(p.accepted_answers).toContain('Vexandro da Silva Lunardi');
  });
});

describe('every claim on a page', () => {
  it('asks about every part of a question', () => {
    const about = (d: R.TypeDraft) => R.claimsOf(d).claims.map((c) => c.about);
    expect(about(career())).toEqual(['order', 'whole', 'names']);
    expect(about(clues())).toEqual(['c1', 'c2', 'c3', 'c4', 'c5', 'names']);
    expect(about(order())).toEqual(['i1', 'i2', 'i3', 'i4', 'order']);
    expect(about(pairs())).toHaveLength(6);
    expect(about(pick())).toHaveLength(9);
    expect(about(countdown())).toHaveLength(7);
    expect(R.claimsOf(statement('Dust United won.', false)).claims[0]!.text).toMatch(/untrue, as our answer says/);
  });
  it('lets a question on only when every claim stands on a page our code has seen', () => {
    for (const kind of R.KINDS) expect([kind, R.readFacts(ONE_OF_EACH[kind], nothing, facts(ONE_OF_EACH[kind])).say]).toEqual([kind, 'go']);
    const d = clues();
    expect(R.readFacts(d, nothing, null).say).toBe('again');
    expect(R.readFacts(d, nothing, facts(d, nothing, { 2: { verdict: 'false', is: 'It was 2042' } }))).toMatchObject({ say: 'no', why: expect.stringContaining('Right is: It was 2042') });
    expect(R.readFacts(d, nothing, facts(d, nothing, { 2: { verdict: 'unsure' } })).say).toBe('again');
    expect(R.readFacts(d, nothing, facts(d, nothing, { 2: { url: '' } })).say).toBe('again');
    expect(R.readFacts(d, nothing, facts(d, nothing, { 2: { seen: false } })).say).toBe('again');
    expect(R.readFacts(d, nothing, facts(d, nothing, Object.fromEntries([0, 1, 2, 3, 4, 5].map((i) => [i, { seen: null }])))).say).toBe('again');
    expect(R.readFacts(d, nothing, facts(d, nothing, {}, 'Two men fit all clues'))).toMatchObject({ say: 'no', why: expect.stringContaining('Two men') });
    // A claim that was left out is not a true one.
    expect(R.readFacts(d, nothing, { ...facts(d), claims: facts(d).claims.slice(0, 4) }).say).toBe('again');
  });
  it('one page that is not there is enough to ask again, however many others were seen', () => {
    for (const kind of R.KINDS) {
      const d = ONE_OF_EACH[kind];
      for (const [i, c] of R.claimsOf(d).claims.entries()) for (const seen of [null, false, undefined]) {
        // What follows from the others, and a "true" that changes nothing, need no page of their own.
        expect([kind, c.about, R.readFacts(d, nothing, facts(d, nothing, { [i]: { seen } })).say]).toEqual([kind, c.about, c.must.length === 0 || c.about === 'names' ? 'go' : 'again']);
      }
    }
  });
  it('an order whose four things are on no page does not pass on the page of the order itself', () => {
    const v = R.readFacts(order(), nothing, facts(order(), nothing, Object.fromEntries([0, 1, 2, 3].map((i) => [i, { seen: null, url: 'https://records.moonleague.org/404' }]))));
    expect(v).toMatchObject({ say: 'again', why: expect.stringContaining('could not be opened') });
  });
  it('nothing is changed in a question without a page that shows it', () => {
    const wrong = { verdict: 'false', is: '8' };
    const both = { ...nothing, numbers: [[8, 4], [7, 3], [6, 2]] as Array<[number, number]> };
    for (const no of [{ seen: null }, { seen: false }, { url: '' }]) expect(R.readFacts(pairs(), both, facts(pairs(), both, { 0: { ...wrong, ...no } })).say).toBe('again');
    const differs = { ...nothing, more: ['Lune AC'], less: ['Nova SC'] };
    expect(R.readFacts(countdown(), differs, facts(countdown(), differs, { 5: { verdict: 'false', seen: null } })).say).toBe('again');
    expect(R.readFacts(countdown(), differs, facts(countdown(), differs, { 5: { verdict: 'false' }, 6: { verdict: 'false', seen: null } })).say).toBe('again');
    const d = { ...career(), payload: { ...(career().payload as J), accepted_answers: ['Vexo Lunardi', 'Lunardi', 'Ada Moon'] } };
    expect(R.readFacts(d, nothing, facts(d, nothing, { 2: { verdict: 'false', is: 'Ada Moon', seen: null } })).say).toBe('again');
    // One that only turns the question down needs none: leaving it out does no harm.
    expect(R.readFacts(clues(), nothing, facts(clues(), nothing, { 0: { verdict: 'false', seen: null } })).say).toBe('no');
  });
  it('shows as sources only pages that were seen', () => {
    const v = R.readFacts(order(), nothing, facts(order(), nothing, { 4: { url: 'https://soup.example.org/recipe', seen: null } }));
    expect((v as { with: R.Proven }).with.sources).toEqual([page]);
  });
  it('a statement is proved by a page with two of its names, not with its first word', () => {
    expect(R.namesIn('The 2041 Moon Cup final was won by Dust United.')).toEqual(['Moon Cup', 'Dust United']);
    expect(R.namesIn('Vexor beat Ada de Moon’s Orbit Town in May, at the Crater Arena.')).toEqual(['Vexor', 'Ada de Moon', 'Orbit Town', 'Crater Arena']);
    expect(R.namesIn('Only Dust United won it. Both Dust and Vega FC lost.')).toEqual(['Dust United', 'Vega FC']);
    expect(R.namesIn('Penalties were taken twice.')).toEqual([]);
    const [q] = R.claimsOf(statement('The 2041 Moon Cup final was won by Dust United.')).claims;
    expect(q).toMatchObject({ need: 2, must: [['Moon Cup'], ['Dust United']] });
    expect(R.claimsOf(statement('Vexor never lost a final.')).claims[0]).toMatchObject({ need: 1, must: [['Vexor']] });
    // A competition everybody writes about is not one of the two when there are two others.
    expect(R.claimsOf(statement('Vexor beat Morn at the World Cup.')).claims[0]!.must).toEqual([['Vexor'], ['Morn']]);
  });
  it('a word half of all clubs have says nothing about whose page it is', () => {
    expect(R.claimsOf(order(['Crater City', 'Quillby United', 'Real Vexor', 'Morn'])).claims.map((c) => c.must)).toEqual([[['Crater City', 'Crater']], [['Quillby United', 'Quillby']], [['Real Vexor', 'Vexor']], [['Morn']], []]);
  });
  it('checks an order by the dates behind it', () => {
    const dates = (...is: string[]) => R.readFacts(order(), nothing, facts(order(), nothing, Object.fromEntries(is.map((v, i) => [i, { is: v }]))));
    expect(dates('2040', '2041-05', '2041-06', '2044').say).toBe('go');
    expect(dates('50', '40', '30', '20').say).toBe('go');
    expect(dates('2040', '2043', '2042', '2044')).toMatchObject({ say: 'no', why: expect.stringContaining('another way') });
    expect(dates('2040', '2041', '2041', '2044')).toMatchObject({ say: 'no', why: expect.stringContaining('level') });
    expect(dates('2040', '', '2042', '2044').say).toBe('again');
  });
  it('refuses an order that would show another year or number than the one found', () => {
    const with_ = (...values: number[]) => { const d = order(); (d.payload as J).items = (d.payload as J).items.map((x: J, i: number) => ({ ...x, sort_value: values[i] })); return d; };
    const found = (d: R.TypeDraft, ...is: string[]) => R.readFacts(d, nothing, facts(d, nothing, Object.fromEntries(is.map((v, i) => [i, { is: v }]))));
    expect(found(with_(2040, 2041, 2042, 2044), '2040-05-01', '2041', '2042-06', '2044').say).toBe('go');
    expect(found(with_(2040, 2041, 2043, 2044), '2040', '2041', '2042', '2044')).toMatchObject({ say: 'no', why: 'It shows 2043 beside Orbit Town; right is 2042' });
    // Places alone are always right; from 0 on they are no places a player would understand.
    expect(found(with_(1, 2, 3, 4), '90', '80', '70', '60').say).toBe('go');
    expect(found(with_(0, 1, 2, 3), '2040', '2041', '2042', '2044').say).toBe('no');
  });
  it('puts a number right only when both checkers have the same one and the winner stays', () => {
    const wrong = { 0: { verdict: 'false', is: '8' } };
    const both = { ...nothing, numbers: [[8, 4], [7, 3], [6, 2]] as Array<[number, number]> };
    const v = R.readFacts(pairs(), both, facts(pairs(), both, wrong));
    expect(v).toMatchObject({ say: 'go', with: { changes: ['Crater City: 9 is now 8'] } });
    expect((v as { with: R.Proven }).with.payload).toMatchObject({ matchups: [{ left_value: 8 }, {}, {}] });
    expect(R.readFacts(pairs(), { ...both, numbers: [[9, 4], [7, 3], [6, 2]] }, facts(pairs(), both, wrong)).say).toBe('no');
    const turned = { ...nothing, numbers: [[3, 4], [7, 3], [6, 2]] as Array<[number, number]> };
    expect(R.readFacts(pairs(), turned, facts(pairs(), turned, { 0: { verdict: 'false', is: '3' } }))).toMatchObject({ say: 'no', why: expect.stringContaining('winner is another one') });
  });
  it('puts a list right by one or two names, and refuses one that is not whole', () => {
    const differs = { ...nothing, more: ['Lune AC'], less: ['Nova SC'] };
    const v = R.readFacts(countdown(), differs, facts(countdown(), differs, { 5: { verdict: 'false' } }));
    expect(v).toMatchObject({ say: 'go', with: { changes: ['Nova SC taken out', 'Lune AC added'] } });
    expect(((v as { with: R.Proven }).with.payload as J).answer_groups.map((g: J) => g.display.en)).toEqual(['Crater City', 'Dust United', 'Orbit Town', 'Comet Rovers', 'Vega FC', 'Lune AC']);
    // Only one of the two says it does not belong.
    expect(R.readFacts(countdown(), nothing, facts(countdown(), nothing, { 5: { verdict: 'false' } })).say).toBe('no');
    expect(R.readFacts(countdown(), nothing, facts(countdown(), nothing, { 6: { verdict: 'false', is: 'Sun SK' } }))).toMatchObject({ say: 'no', why: 'The list is not whole: Sun SK' });
  });
  it('no longer takes an answer that is somebody else’s name', () => {
    const d = { ...career(), payload: { ...(career().payload as J), accepted_answers: ['Vexo Lunardi', 'Lunardi', 'Ada Moon'] } };
    const v = R.readFacts(d, nothing, facts(d, nothing, { 2: { verdict: 'false', is: 'Ada Moon' } }));
    expect((v as { with: R.Proven }).with.payload).toMatchObject({ accepted_answers: ['Vexo Lunardi', 'Lunardi'] });
  });
  it('a surname that is somebody else’s goes in every alphabet, and does not come back with the translations', () => {
    const display = { en: 'Vexo Lunardi', ka: 'ვექსო ლუნარდი', ru: 'Вексо Лунарди', tr: 'Vexo Lunardı', ar: 'فيكسو لوناردي' };
    const d = R.cleaned({ ...career(), payload: { ...(career().payload as J), display_answer: display, accepted_answers: ['Vexo Lunardi', 'Lunardi', 'Vexi'] } });
    expect((d.payload as J).accepted_answers).toEqual(expect.arrayContaining(['ლუნარდი', 'Лунарди', 'لوناردي']));
    const v = R.readFacts(d, nothing, facts(d, nothing, { 2: { verdict: 'false', is: 'Lunardi' } }));
    const next = { ...d, payload: (v as { with: R.Proven }).with.payload };
    const taken = () => (R.withTexts(next, {}).payload.accepted_answers as string[]);
    expect(taken().sort()).toEqual(['Vexo Lunardi', 'Vexi', 'ვექსო ლუნარდი', 'Vexo Lunardı', 'Вексо Лунарди', 'فيكسو لوناردي'].sort());
  });
  it('asks a second time only about what no page has settled', () => {
    const first = facts(clues(), nothing, { 1: { verdict: 'unsure' } });
    const again = R.factsAsk(clues(), nothing, first);
    expect(again.claims.map((c) => c.about)).toEqual(['c2']);
    const together = R.factsTogether(clues(), nothing, first, { claims: [{ c: 1, verdict: 'true', url: page, seen: true }] });
    expect(R.readFacts(clues(), nothing, together).say).toBe('go');
    // An order is asked with the things that were not settled, and the checker hears which page did not count.
    const dead = R.factsAsk(order(), nothing, facts(order(), nothing, { 2: { url: 'https://records.moonleague.org/404', seen: null } }));
    expect(dead.at).toEqual([2, 4]);
    expect(dead.claims[0]!.text).toContain('Find another page than https://records.moonleague.org/404: the page it names could not be opened');
  });
});

describe('twelve languages', () => {
  it('asks for all that is missing, and is content with a whole question of every kind', () => {
    for (const kind of R.KINDS) {
      const d = ONE_OF_EACH[kind];
      expect((R.toWrite(d) as J).languages).toHaveLength(LANGS.length - 1);
      const whole = inEvery(d);
      expect([kind, R.languageFaults(whole)]).toEqual([kind, []]);
      expect(R.toWrite(whole)).toBeNull();
      expect(questionPayloadSchema.safeParse(whole.payload).success).toBe(true);
      for (const l of LANGS) expect((whole.prompt as J)[l]).toBeTruthy();
    }
    expect((inEvery(statement()).payload as J).options.map((o: J) => o.text.ka)).toEqual(['სწორია', 'მცდარია']);
  });
  it('takes the surname alone in every language where English takes it', () => {
    const p = inEvery(career()).payload as J;
    expect(p.accepted_answers).toContain((p.display_answer.ru as string).split(' ').pop());
  });
  it('sees a text left in English, a lost year, a name given away, a name in Latin letters and two that are the same', () => {
    const whole = inEvery(clues()); const p = whole.payload as J;
    const broken = (at: number, lang: string, text: string) => ({ ...whole, payload: { ...p, clues: p.clues.map((c: J, i: number) => (i === at ? { ...c, content: { ...c.content, [lang]: text } } : c)) } });
    const why = (d: R.TypeDraft) => R.languageFaults(d).map((f) => `${f.key} ${f.lang}: ${f.why}`);
    expect(why(broken(0, 'ka', 'I was born beside a crater.'))).toEqual(['c1 ka: left in English']);
    expect(why(broken(0, 'es', 'I was born beside a crater.'))).toEqual(['c1 es: left in English']);
    expect(why(broken(2, 'de', 'Ich gewann den Mondpokal.'))).toEqual(['c3 de: the year 2041 is missing']);
    expect(why(broken(1, 'fr', 'Ici Lunardi a commencé.'))[0]).toMatch(/hidden name/);
    expect(why(broken(1, 'it', p.clues[0].content.it))).toEqual(['c2 it: the same as c1']);
    expect(why({ ...whole, payload: { ...p, display_answer: { ...p.display_answer, ru: 'Vexo Lunardi' } } })).toEqual(['name ru: left in Latin letters']);
    expect((R.toWrite(broken(2, 'de', 'Ich gewann den Mondpokal.')) as J)).toMatchObject({ languages: ['de'], faults: ['c3 de: the year 2041 is missing'] });
  });
  it('says the same name the same way in every place, in all twelve languages', () => {
    // He came back to his first club: that name is checked and translated once.
    const path = inEvery(career()); const p = path.payload as J;
    const twice = { ...path, payload: { ...p, clubs: [...p.clubs, { en: p.clubs[0].en, ru: 'Совсем другой' }] } };
    expect(R.languageFaults(twice)).toEqual([]);
    const clubs = (d: R.TypeDraft) => (d.payload as J).clubs as J[];
    const out = clubs(R.cleaned(twice));
    expect(out.at(-1)).toEqual(out[0]);
    expect(Object.keys(out[0]!)).toHaveLength(LANGS.length);
    const { draft } = R.corrected(twice, [{ key: 'K1', lang: 'ru', text: 'Лунный клуб' }]);
    expect([clubs(draft)[0]!.ru, clubs(draft).at(-1)!.ru]).toEqual(['Лунный клуб', 'Лунный клуб']);
  });
  it('a name the reader put right is no longer an answer, unless another language writes it so', () => {
    const whole = inEvery(career()); const p = whole.payload as J;
    const wrong = { ...whole, ...R.withTexts(whole, { name: { ...p.display_answer, ka: 'ვექსო მთვარიანი' } }) };
    expect((wrong.payload as J).accepted_answers).toEqual(expect.arrayContaining(['ვექსო მთვარიანი', 'მთვარიანი']));
    const { draft } = R.corrected(wrong, [{ key: 'name', lang: 'ka', text: 'ვექსო ლუნარდი' }]);
    const accepted = (draft.payload as J).accepted_answers as string[];
    expect(accepted).toEqual(expect.arrayContaining(['ვექსო ლუნარდი', 'ლუნარდი', p.display_answer.en]));
    expect(accepted.filter((a) => a.includes('მთვარიანი'))).toEqual([]);
  });
  it('a name put right in one language stays an answer as the others write it', () => {
    const whole = inEvery(career()); const p = whole.payload as J;
    const same = { ...whole, ...R.withTexts(whole, { name: { ...p.display_answer, tr: p.display_answer.en } }) };
    const surname = String(p.display_answer.en).split(' ').pop()!;
    const { draft } = R.corrected({ ...same, payload: { ...(same.payload as J), accepted_answers: [...(same.payload as J).accepted_answers, surname] } }, [{ key: 'name', lang: 'tr', text: 'Veksi Lunardı' }]);
    expect((draft.payload as J).accepted_answers).toEqual(expect.arrayContaining([p.display_answer.en, surname, 'Veksi Lunardı']));
  });
  it('a correction of what the reader was not shown is read again', () => {
    const whole = inEvery(statement());
    expect(R.corrected(whole, [{ key: 'q', lang: 'ru', text: 'Другое' }], [['q', 'ka']])).toMatchObject({ fixed: [], unread: true });
    expect(R.corrected(whole, [{ key: 'q', lang: 'ka', text: 'მთვარის თასი 2041' }], [['q', 'ka']])).toMatchObject({ fixed: [['q', 'ka']], unread: false });
  });
  it('takes the reader’s corrections, but never of the English or of a text there is not', () => {
    const whole = inEvery(statement());
    const { draft, fixed, unread } = R.corrected(whole, [{ key: 'q', lang: 'ka', text: 'მთვარის თასი 2041' }, { key: 'q', lang: 'en', text: 'No' }, { key: 'zz', lang: 'ka', text: 'x' }]);
    expect([fixed, unread]).toEqual([[['q', 'ka']], true]);
    expect(draft.prompt).toMatchObject({ en: 'Dust United won the 2041 Moon Cup final.', ka: 'მთვარის თასი 2041' });
  });
});

describe('names too short to look for', () => {
  const page = { verdict: 'true', is: '', url: 'https://records.moonleague.org/x' };
  it('for a number or two letters the page has to speak of what the question is about', () => {
    const numbers = { ...ONE_OF_EACH.imposter_multi_select, prompt: { en: 'Which shirt numbers did Vexo Lunardi wear for Dust United?' } } as R.TypeDraft;
    const p = numbers.payload as J;
    const d = { ...numbers, payload: { ...p, prompt: numbers.prompt, options: p.options.map((o: J, i: number) => ({ ...o, text: { en: String(i + 1) } })) } };
    expect(R.claimsOf(d).claims.every((c) => c.must.length === 1 && c.must[0]!.includes('Lunardi'))).toBe(true);
  });
  it('a claim with nothing to look for is never proven by a word alone', () => {
    const d = { ...career(), payload: { ...(career().payload as J), display_answer: { en: 'Oh' }, accepted_answers: ['Oh'] } } as R.TypeDraft;
    const claims = R.claimsOf(d).claims;
    expect(claims[0]!.must).toEqual([]);
    expect(R.readFacts(d, { more: [], less: [] } as never, { claims: claims.map((_, i) => ({ c: i + 1, ...page, seen: null })), problem: '' }).say).not.toBe('go');
  });
});

describe('whether a person touched it', () => {
  it('sees any change, also in what the game accepts, and no change in the order things are stored in', () => {
    const d = countdown();
    const p = d.payload as J;
    expect(R.wholeOf({ prompt: d.prompt, payload: { answer_groups: p.answer_groups, prompt: p.prompt, type: p.type } })).toBe(R.wholeOf(d));
    const more = { ...d, payload: { ...p, answer_groups: p.answer_groups.map((g: J, i: number) => (i ? g : { ...g, accepted_answers: [...g.accepted_answers, 'The Craters'] })) } };
    expect(R.wordsOf(more)).toBe(R.wordsOf(d));
    expect(R.wholeOf(more)).not.toBe(R.wholeOf(d));
  });
});

describe('from one step to the next', () => {
  const q = (step: R.Step, draft: R.TypeDraft, over: Partial<R.OnItsWay> = {}): R.OnItsWay => ({ id: 'a', step, draft, said: {}, tries: 0, lost: 0, ...over });
  const good = { verdict: 'good', reasons: [], doubt: 'Was it 2041?', why: 'Nice', model: 'judge' };
  it('takes a good one all the way, with nothing skipped', () => {
    const d = clues();
    const a = R.moved(q('judge', d), good);
    expect(a.state).toBe('answer');
    const b = R.moved(q('answer', d, { said: a.said }), { answer: 'Vexo Lunardi', verdict: 'ok', how: 'known', model: 'blind' });
    expect(b.state).toBe('facts');
    expect(R.askFor(q('facts', d, { said: b.said }))).toMatchObject({ asked: 'Was it 2041?', claims: expect.any(Array) });
    const c = R.moved(q('facts', d, { said: b.said }), { ...facts(d), model: 'facts' });
    expect(c).toMatchObject({ state: 'write', said: { sources: [page], facts: { model: 'facts' } } });
    const texts = Object.fromEntries(Object.entries((R.askFor(q('write', c.draft)) as J).texts).map(([k, t]) => [k, inAll(t as string)]));
    const w = R.moved(q('write', c.draft, { said: c.said }), { texts, model: 'writer' });
    expect(w).toMatchObject({ state: 'read', said: { write: { model: 'writer' }, wrote: ['writer'] } });
    expect(R.moved(q('read', w.draft, { said: w.said }), { fixes: [], cannot: '', model: 'reader' }).state).toBe('ready');
  });
  describe('a career whose way is not right', () => {
    const short = career('Vexo Lunardi', ['Crater City', 'Dust United', 'Orbit Town']);
    const right = 'Crater City → Nova SC → Dust United → Crater City → Orbit Town';
    const seen = { how: 'web', url: page, also: [] };
    const blind = (d: R.TypeDraft, said: J, a: J = {}) => R.moved(q('answer', d, { said }), { answer: 'Vexo Lunardi', verdict: 'ok', model: 'claude-x', ...seen, ...a });
    const check = (d: R.TypeDraft, said: J, over: Record<number, J> = {}, model = 'gpt-x') => R.moved(q('facts', d, { said }), { ...facts(d, nothing, over), model });
    const clubs = (m: { draft: R.TypeDraft }) => (m.draft.payload as J).clubs.map((c: J) => c.en).join(' → ');
    const said = { judge: good, answer: { model: 'claude-x' } };
    const off = (is = right, more: J = {}) => ({ 1: { verdict: 'false', is, ...more } });

    it('goes on to the fact check when the blind checker knew the man but not this way', () => {
      const m = blind(short, { judge: good }, { verdict: 'wrong', note: 'Nova SC is missing' });
      expect(m).toMatchObject({ state: 'facts', said: { differs: { path: 'Nova SC is missing' } } });
      expect((R.askFor(q('facts', short, { said: m.said })) as J).asked).toContain('Nova SC is missing');
      expect(blind(short, {}, { answer: 'Ada Moon', verdict: 'wrong', note: 'Nobody' }).state).toBe('refused');
      // One finds fault with it and the other does not: nobody knows.
      expect(check(short, m.said)).toMatchObject({ state: 'refused', reason: expect.stringContaining('do not agree') });
    });
    it('is put right once by the page of the fact checker, and starts again from the judge', () => {
      const m = check(short, said, off());
      expect(m).toMatchObject({ state: 'judge', tries: 0, said: { facts: null, differs: null, mended: { by: 'gpt-x', pages: [page] } } });
      expect(clubs(m)).toBe(right);
      // A club it had keeps its names in every language.
      const named = { ...short, payload: { ...(short.payload as J), clubs: [{ en: 'Crater City', ka: 'კრატერი' }, { en: 'Dust United' }, { en: 'Orbit Town' }] } };
      expect((check(named, said, off()).draft.payload as J).clubs[3]).toEqual({ en: 'Crater City', ka: 'კრატერი' });
      // Only pages that were seen are kept.
      const half = check(short, said, { 0: { verdict: 'false', is: right }, 1: { verdict: 'false', is: 'Nova SC is missing', url: '', seen: null } });
      expect(half).toMatchObject({ state: 'judge', said: { mended: { pages: [page] } } });
      // The second time it is out.
      expect(check(m.draft, { ...m.said, answer: { model: 'claude-x' } }, off('Crater City → Dust United → Nova SC → Orbit Town'))).toMatchObject({ state: 'refused' });
      expect(blind(m.draft, m.said, { verdict: 'wrong', note: 'Vega FC is missing' })).toMatchObject({ state: 'refused', reason: expect.stringContaining('Vega FC') });
    });
    it('takes no way without its page, no half one, no other man’s, and not two that differ', () => {
      for (const over of [off(right, { seen: false }), off(right, { seen: null }), off('Nova SC before Dust United'), off('After Orbit Town: Nova SC → Vega FC'), off('Nova SC → Vega FC → Lune AC → Sun SK → Orbit Town'),
        { 0: { verdict: 'false', is: right }, 1: { verdict: 'false', is: 'Crater City → Dust United → Vega FC → Orbit Town' } },
        { 0: { verdict: 'false', is: right }, 1: { verdict: 'false', is: 'Crater City → Dust United → Vega FC → Orbit Town', seen: false } }]) expect([over, check(short, said, over).state]).toEqual([over, 'refused']);
      expect(check(short, said, off(Array.from({ length: 16 }, (_, i) => ['Crater City', 'Dust United', 'Orbit Town', `Moon ${i}`][i % 4]).join(' → ')))).toMatchObject({ state: 'refused', reason: expect.stringContaining('16 clubs') });
    });
    it('the way that was put right has to be looked up by another maker, on a page that shows its clubs', () => {
      const m = check(short, said, off());
      expect(blind(m.draft, m.said).state).toBe('facts');
      expect(blind(m.draft, m.said, { model: 'gpt-y' }).state).toBe('answer');
      expect(blind(m.draft, m.said, { how: 'known' }).state).toBe('answer');
      const order = (R.askFor(q('facts', m.draft, { said: m.said })) as { claims: R.Claim[] }).claims[0]!;
      // He and four different clubs: the one he came back to counts once, so none of them can be missing on the page.
      expect([order.need, order.must.length]).toEqual([5, 5]);
      expect(order.must.map((names) => names[0])).toEqual(['Vexo Lunardi', 'Crater City', 'Nova SC', 'Dust United', 'Orbit Town']);
      expect(JSON.stringify(R.askFor(q('answer', m.draft, { said: m.said })))).toContain('Open a page with his whole career');
      expect(JSON.stringify(R.askFor(q('answer', short)))).not.toContain('Open a page');
      // The blind checker's own maker wrote it: it may come back another week.
      expect(check(short, said, off(), 'claude-y')).toMatchObject({ state: 'dropped', reason: expect.stringContaining('no other maker') });
    });
  });
  it('turns down what the judge does not call good, with its reason', () => {
    expect(R.moved(q('judge', statement()), { ...good, verdict: 'medium', reasons: ['too obvious'] })).toMatchObject({ state: 'refused', reason: 'Not good enough (medium): too obvious. Nice' });
    expect(R.moved(q('judge', statement()), { verdict: 'fine' })).toMatchObject({ state: 'judge', lost: 1 });
  });
  it('asks a second time what nobody could settle, then refuses', () => {
    const unsure = { answer: '', verdict: 'unsure', note: 'No page' };
    const once = R.moved(q('answer', statement()), unsure);
    expect(once).toMatchObject({ state: 'answer', tries: 1 });
    // The second checker sees the things in another order.
    expect(R.saltOf({ id: 'a', tries: 1 })).not.toBe(R.saltOf({ id: 'a', tries: 0 }));
    expect(R.moved(q('answer', statement(), { tries: once.tries }), unsure)).toMatchObject({ state: 'refused', reason: expect.stringContaining('No page') });
  });
  it('gives up on one whose jobs bring nothing, but does not call it refused', () => {
    expect(R.moved(q('facts', statement(), { lost: 1 }), null)).toMatchObject({ state: 'facts', lost: 2 });
    expect(R.moved(q('facts', statement(), { lost: 2 }), null)).toMatchObject({ state: 'dropped', said: { ended: 'facts' } });
  });
  it('knows of every one that went out at which step it did, and what came of the steps before and after', () => {
    const words = (r: { state: string; said: unknown }) => R.STEPS.map((step) => R.wordOn(step, r)).join(' ');
    expect(words(R.moved(q('judge', statement()), { ...good, verdict: 'bad' }))).toBe('out back back back back');
    expect(words(R.moved(q('answer', statement(), { tries: 1 }), { answer: '', verdict: 'unsure', note: 'No page' }))).toBe('passed out back back back');
    expect(words(R.moved(q('read', inEvery(clues())), { fixes: [], cannot: 'A pun', model: 'r' }))).toBe('passed passed passed passed out');
    // Nobody ended these with a verdict: no answer came, or a person called it bad on its way.
    expect(words(R.moved(q('facts', statement(), { lost: 2 }), null))).toBe('passed passed none back back');
    expect(words({ state: 'refused', said: { ended: 'write', person: true } })).toBe('passed passed passed none back');
    // The answer of this very job is in and not taken in yet.
    expect([R.wordOn('facts', { state: 'facts', said: {}, job_id: 'j' }, 'j'), R.wordOn('facts', { state: 'facts', said: {}, job_id: 'k' }, 'j')]).toEqual(['soon', 'again']);
    // Not settled yet, and sent back by a later step.
    expect(words({ state: 'facts', said: {} })).toBe('passed passed again back back');
    // Through all of them: live, taken out later, or changed by somebody before it went live.
    for (const r of [{ state: 'published', said: {} }, { state: 'undone', said: {} }, { state: 'dropped', said: { ended: 'ready' } }]) expect([R.placeOf(r), words(r)]).toEqual([5, 'passed passed passed passed passed']);
  });
  it('a name the translator had to write again is no answer any more in a line-up, and stays one where the question had it', () => {
    const again = (d: R.TypeDraft, key: string): [first: J, then: J, right: string] => {
      const asked = R.toWrite(d)!;
      const texts = Object.fromEntries(Object.entries(asked.texts as Record<string, string>).map(([k, t]) => [k, inAll(t)])) as Record<string, J>;
      const first = R.written(d, asked, { ...texts, [key]: { ...texts[key], ka: 'Zed Sun' } });
      const then = R.written(first, R.toWrite(first)!, { [key]: { ka: texts[key]!.ka } });
      expect(R.languageFaults(then)).toEqual([]);
      return [first.payload as J, then.payload as J, texts[key]!.ka];
    };
    const [first, then, right] = again(lineUp(), 'p11');
    expect(first.slots[10].accepted_answers).toContain('Zed Sun');
    expect(then.slots[10].accepted_answers).toEqual(expect.arrayContaining(['Vexo Lunardi', right]));
    expect(then.slots[10].accepted_answers).not.toContain('Zed Sun');
    expect(again(career(), 'name')[1].accepted_answers).toEqual(expect.arrayContaining(['Vexo Lunardi', 'Zed Sun']));
  });
  it('has a weak translation written again instead of dropping the question', () => {
    const d = statement();
    const texts = { q: { ...inAll('Dust United won the 2041 Moon Cup final.'), ka: 'left out the year მთვარე' } };
    const m = R.moved(q('write', d), { texts, model: 'w' });
    expect(m).toMatchObject({ state: 'write', tries: 1 });
    expect(R.askFor(q('write', m.draft))).toMatchObject({ languages: ['ka'], faults: ['q ka: the year 2041 is missing'] });
    expect(R.moved(q('write', d, { tries: 2 }), { texts, model: 'w' })).toMatchObject({ state: 'dropped', reason: expect.stringContaining('ka: the year 2041 is missing') });
  });
  it('has a reader’s own words read by another one before they go live', () => {
    const whole = inEvery(clues());
    const won = { key: 'c3', lang: 'ka', text: 'წავაგე მთვარის თასი 2041 წელს' };
    const first = R.moved(q('read', whole, { said: { wrote: ['writer'] } }), { fixes: [won], cannot: '', model: 'reader' });
    expect(first).toMatchObject({ state: 'read', said: { fixed: { by: 'reader', texts: [['c3', 'ka']] }, wrote: ['writer', 'reader'] } });
    expect(R.writersOf(first.said)).toEqual(['reader']);
    // The second one gets only what was changed, next to the English.
    const next = q('read', first.draft, { said: first.said });
    expect(R.askFor(next)).toEqual({ game: 'who am I', texts: { c3: { en: 'I won the Moon Cup in 2041.', ka: won.text } } });
    expect(R.moved(next, { fixes: [], cannot: '', model: 'second' })).toMatchObject({ state: 'ready', said: { fixed: null } });
    // Another text than the one asked about is not its business; its own correction is read again, and then it ends.
    const second = R.moved(next, { fixes: [{ ...won, text: 'მოვიგე მთვარის თასი 2041 წელს' }, { key: 'c1', lang: 'ka', text: 'სხვა მთვარე' }], cannot: '', model: 'second' });
    expect(second).toMatchObject({ state: 'read', said: { fixed: { by: 'second', texts: [['c3', 'ka']] }, reads: 2 } });
    expect(((second.draft.payload as J).clues[0].content as J).ka).toBe((whole.payload as J).clues[0].content.ka);
    expect(R.moved(q('read', second.draft, { said: second.said }), { fixes: [won], cannot: '', model: 'reader' })).toMatchObject({ state: 'dropped', reason: 'The readers do not agree on its words: c3 ka' });
  });
  it('after the translator had it back, nobody who wrote any of it reads it', () => {
    const whole = inEvery(statement());
    const back = R.moved(q('read', whole, { said: { wrote: ['writer'] } }), { fixes: [{ key: 'q', lang: 'ru', text: 'луна без года' }, { key: 'q', lang: 'ka', text: 'მთვარის თასი 2041' }], cannot: '', model: 'reader' });
    expect(back).toMatchObject({ state: 'write', said: { back: 1, fixed: null } });
    const again = R.moved(q('write', back.draft, { said: back.said }), { texts: { q: { ru: 'луна 2041' } }, model: 'writer' });
    expect(again.state).toBe('read');
    expect(R.writersOf(again.said)).toEqual(['writer', 'reader']);
    expect(Object.keys((R.askFor(q('read', again.draft, { said: again.said })) as J).texts.q)).toHaveLength(LANGS.length);
  });
  it('never takes a correction it cannot place for "all is well"', () => {
    const whole = inEvery(statement());
    for (const fix of [{ key: 'zz', lang: 'ka', text: 'მთვარე 2041' }, { key: 'q', lang: 'Georgian', text: 'მთვარე 2041' }, { key: 'q', lang: 'en', text: 'No' }, { key: 'q', lang: 'ka', text: ' ' }, { key: '', lang: '', text: '' }, 'q is wrong']) {
      expect(R.moved(q('read', whole), { fixes: [fix], cannot: '', model: 'r' })).toMatchObject({ state: 'read', lost: 1 });
    }
    expect(R.moved(q('read', whole), { fixes: [], cannot: '', model: 'r' }).state).toBe('ready');
  });
  it('lets any model read it when no other one was free for long, and only that once', () => {
    const said = { wrote: ['writer'], fixed: { by: 'reader', texts: [['q', 'ka']] }, anyone: true };
    expect(R.writersOf(said)).toEqual([]);
    const next = R.moved(q('read', inEvery(statement()), { said }), { fixes: [{ key: 'q', lang: 'ka', text: 'მთვარის თასი 2041' }], cannot: '', model: 'reader' });
    expect(R.writersOf(next.said)).toEqual(['reader']);
  });
  it('sends a correction that breaks a rule back to the translator, once', () => {
    const whole = inEvery(statement());
    const bad = { fixes: [{ key: 'q', lang: 'ru', text: 'луна без года' }], cannot: '', model: 'r' };
    const m = R.moved(q('read', whole), bad);
    expect(m).toMatchObject({ state: 'write', said: { back: 1 } });
    expect(R.moved(q('read', whole, { said: m.said }), bad).state).toBe('dropped');
    expect(R.moved(q('read', whole), { fixes: [], cannot: 'A play on words' })).toMatchObject({ state: 'refused', reason: expect.stringContaining('A play on words') });
  });
});

describe('what goes into one call', () => {
  const row = (id: string, draft: R.TypeDraft, said: J = {}, step: R.Step = 'facts'): R.OnItsWay => ({ id, step, draft, said, tries: 0, lost: 0 });
  const long = countdown(Array.from({ length: 18 }, (_, i) => `Moon ${'ABCDEFGHIJKLMNOPQR'[i]}lpha`));
  it('gives a fact checker no more claims than it can look up', () => {
    const [a, b, c] = [row('a', long), row('b', long), row('c', statement())];
    const cut = (rows: R.OnItsWay[]) => R.calls('facts', rows, { size: 5, claims: 30 }).map((x) => [x.rows.map((r) => r.id).join(''), x.full]);
    expect(cut([a, b, c])).toEqual([['a', true], ['bc', false]]);
    expect(cut(Array.from({ length: 6 }, (_, i) => row(String(i), statement())))).toEqual([['01234', true], ['5', false]]);
    expect(cut([row('x', { ...long, payload: { ...(long.payload as J), answer_groups: [...(long.payload as J).answer_groups, ...(long.payload as J).answer_groups] } })])).toEqual([['x', true]]);
  });
  it('gives a reader only words of the same writers, or nobody would be left to read them', () => {
    const by = (id: string, wrote: string[], fixed?: J) => row(id, statement(), { wrote, fixed }, 'read');
    const one = [by('a', ['w']), by('b', ['w', 'r'], { by: 'r', texts: [['q', 'ka']] }), by('c', ['w']), by('d', ['r', 'w'])];
    expect(R.calls('read', one, { size: 8 }).map((x) => x.rows.map((r) => r.id).join(''))).toEqual(['ac', 'b', 'd']);
  });
});

describe('what a day takes', () => {
  const need = (kind: R.TypeKind, plays: number, live: number, waiting = 500): R.Need => ({ kind, plays, live, waiting });
  it('most of what is played most for the stock there is, some of everything, never more than wait', () => {
    const shares = R.dayShares(40, [need('career_path', 1000, 200), need('countdown_list', 700, 600), need('clue_chain', 60, 1500), need('put_in_order', 0, 1200), need('high_low', 90, 250, 2), need('true_false', 600, 600), need('imposter_multi_select', 80, 300, 0)]);
    expect(Object.values(shares).reduce((a, b) => a + b, 0)).toBe(40);
    expect(shares.career_path).toBe(16);
    expect(shares.put_in_order).toBeGreaterThanOrEqual(1);
    expect(shares.high_low).toBeLessThanOrEqual(2);
    expect(shares.imposter_multi_select).toBe(0);
  });
  it('fills a day from the only kind that waits', () => {
    expect(R.dayShares(10, [need('true_false', 5, 100, 30)]).true_false).toBe(10);
    expect(R.dayShares(10, [need('true_false', 5, 100, 3)]).true_false).toBe(3);
    expect(R.dayShares(0, [need('true_false', 5, 100)]).true_false).toBe(0);
  });
});

describe('a line-up of Missing XI', () => {
  const men = () => ((lineUp().payload as J).slots as J[]).map((m) => m.name.en as string);
  const says = (over: J) => R.shapeFaults(lineUp(undefined, over)).join(' ');
  const slots = (i: number, over: J) => ({ slots: ((lineUp().payload as J).slots as J[]).map((m, n) => (n === i ? { ...m, ...over } : m)) });
  it('stops one whose score, sources or places cannot be right', () => {
    expect(says({})).toBe('');
    expect(says({ score_checked: undefined })).toMatch(/score was not checked/);
    expect(says({ date: null })).toMatch(/on which day/);
    expect(says({ verified: { source: 'wikipedia', checkedAt: '2041-07-02' } })).toMatch(/Only one source/);
    expect(says({ formation: '4-3-3' })).toMatch(/formation is not the one/);
    expect(says({ formation: '4-3-2' })).toMatch(/formation is not the one/);
    expect(says({ formation: '3-5-2' })).toMatch(/formation is not the one/);
    expect(says(slots(3, { x: 38 }))).toMatch(/stand in one place/);
    expect(says(slots(3, { number: 1 }))).toMatch(/wear one number/);
    expect(says(slots(3, { position: 'GK' }))).toMatch(/one goalkeeper/);
    expect(says(slots(3, { accepted_answers: ['Somebody Else'] }))).toMatch(/not an answer it takes: Nico Comet/);
    // The game finds a man by his place's id, and takes at most 100 letters of it.
    expect(says(slots(3, { id: 's0' }))).toMatch(/have one id/);
    expect(says(slots(3, { id: 's'.repeat(101) }))).toMatch(/none a player can send/);
    expect(R.shapeFaults(lineUp(men().slice(0, 10))).join(' ')).toMatch(/not stored the way/);
  });
  it('is the same as another only for the same team on the same day', () => {
    const live = before(lineUp());
    expect(R.sameQuestion(live, before(lineUp()))).toBe(true);
    expect(R.sameQuestion(live, before(lineUp(undefined, { date: '2041-06-20' })))).toBe(false);
    expect(R.sameQuestion(live, before(lineUp(undefined, { team: { en: 'Dust United' }, opponent: { en: 'Orbit Town' } })))).toBe(false);
    // The same match under another name, or by the clock of another part of the world.
    expect(R.sameQuestion(live, before(lineUp(undefined, { match_label: { en: 'Moon Cup 2041, the last match' }, date: '2041-07-01' })))).toBe(true);
    // An old one that does not say its day: its match and its men do.
    expect(R.sameQuestion(before(lineUp(undefined, { date: undefined })), live)).toBe(true);
  });
  it('is asked blind by the match alone, and stops when the checker has another eleven', () => {
    const asked = JSON.stringify(R.blindAsk(lineUp(), 's'));
    for (const m of men()) expect(asked).not.toContain(m);
    const read = (answer: string[]) => R.readBlind(lineUp(), 's', { verdict: 'ok', how: 'known', answer, also: [], url: '', note: '' });
    expect(read(men())).toMatchObject({ say: 'go', with: { more: [], less: [] } });
    // One other man is asked about once more, and never goes on; the same surname with another first name is another man.
    expect(read([...men().slice(0, 10), 'Zed Sun'])).toMatchObject({ say: 'again', why: expect.stringContaining('without Vexo Lunardi; with Zed Sun') });
    expect(read([...men().slice(0, 10), 'Zed Lunardi']).say).toBe('again');
    expect(read([...men().slice(0, 10), 'Vito Lunardi']).say).toBe('again');
    // The short form of his own first name, or the long one, is still he.
    expect(read([...men().slice(0, 10), 'Vexonio Lunardi']).say).toBe('go');
    // One letter apart is another man: brothers.
    const brother = lineUp([...men().slice(0, 10), 'Marco Quillon']);
    const said = (name: string) => R.readBlind(brother, 's', { verdict: 'ok', how: 'known', answer: [...men().slice(0, 10), name], also: [], url: '', note: '' }).say;
    expect(['Mario Quillon', 'Marco Quillon', 'M. Quillon', 'Marco Zed Quillon', 'Marco Quilon'].map(said)).toEqual(['again', 'go', 'go', 'go', 'go']);
    // As fans write them: a surname, a first letter.
    expect(read([...men().slice(0, 9).map((m) => m.split(' ')[1]!), 'U. Ray', 'Lunardi']).say).toBe('go');
    // One name of the checker's stands for one man only.
    const two = lineUp([...men().slice(0, 9), 'Ivo Ray', 'Ugo Ray']);
    const both = (answer: string[]) => R.readBlind(two, 's', { verdict: 'ok', how: 'known', answer, also: [], url: '', note: '' }).say;
    expect(both([...men().slice(0, 9), 'Ray', 'Ivo Ray'])).toBe('go');
    expect(both([...men().slice(0, 9), 'Ray', 'Zed Sun'])).toBe('again');
    expect(read([...men().slice(0, 8), 'Zed Sun', 'Yan Sky', 'Xan Sea']).say).toBe('no');
    expect(read(men().slice(0, 9)).say).toBe('again');
  });
  it('asks the fact checker for the match, the eleven, the shirts and the places, each on a page', () => {
    const { claims } = R.claimsOf(lineUp());
    expect(claims.map((c) => c.about)).toEqual(['match', 'eleven', 'shirts', 'places']);
    expect(claims[0]).toMatchObject({ need: 2, text: expect.stringContaining('1-1 (4-2)') });
    expect(claims[1]!.need).toBe(10);
    expect(claims[1]!.must).toHaveLength(11);
  });
  it('stops on a wrong shirt or man, and only loses a name that is another person\'s', () => {
    const wrong = R.readFacts(lineUp(), nothing, facts(lineUp(), nothing, { 1: { verdict: 'false', is: 'Zed Sun for Vexo Lunardi' } }));
    expect(wrong.say).toBe('no');
    const more = lineUp(undefined, slots(10, { accepted_answers: ['Vexo Lunardi', 'Lunardi', 'El Toro'] }));
    expect(R.claimsOf(more).claims.at(-1)).toMatchObject({ about: 'names', text: expect.stringContaining('Vexo Lunardi: El Toro') });
    const read = R.readFacts(more, nothing, facts(more, nothing, { 4: { verdict: 'false', is: 'El Toro' } })) as J;
    expect(read.say).toBe('go');
    expect(read.with.payload.slots[10].accepted_answers).toEqual(['Vexo Lunardi', 'Lunardi']);
  });
  it('takes each man\'s name in every language, and keeps the year of the match in all of them', () => {
    const d = inEvery(lineUp());
    const p = d.payload as J;
    expect(Object.keys(d.prompt).sort()).toEqual([...LANGS].sort());
    expect(d.prompt.en).toBe('Orbit Town – Moon Cup 2041 Final');
    for (const l of ['ka', 'ru', 'el', 'ar']) expect(p.slots[10].accepted_answers).toContain(p.slots[10].name[l]);
    expect(R.languageFaults(d)).toEqual([]);
    p.match_label.ka = p.match_label.ka.replace('2041', '');
    expect(JSON.stringify(R.languageFaults(d))).toMatch(/2041 is missing/);
  });
  it('has its match written in every language, never left in English', () => {
    const asked = R.toWrite(lineUp())!;
    expect(asked.names).not.toContain('match');
    const texts = Object.fromEntries(Object.entries(asked.texts as Record<string, string>).map(([k, t]) => [k, inAll(t)])) as Record<string, J>;
    const { es: _, ...less } = texts.match!;
    expect(R.languageFaults(R.written(lineUp(), asked, { ...texts, match: less }))).toEqual([{ key: 'match', lang: 'es', why: 'missing' }]);
    expect(R.languageFaults(R.written(lineUp(), asked, { ...texts, match: { ...less, es: 'Moon Cup 2041 Final' } }))).toEqual([{ key: 'match', lang: 'es', why: 'left in English' }]);
  });
  it('is another one for the maker once its shape or a place in it was put right', () => {
    const was = R.wordsOf(lineUp());
    expect(R.wordsOf(lineUp(undefined, { formation: '4-3-3' }))).not.toBe(was);
    expect(R.wordsOf(lineUp(undefined, { slots: slots(4, { x: 60 }) }))).not.toBe(was);
    expect(R.wordsOf(lineUp(undefined, { score_checked: '2041-07-09' }))).toBe(was);
  });
  it('is taken only once its own switch is on', () => { expect(R.OWN_SWITCH.missing_xi).toBe('types.missing_xi'); });
});

describe('a puzzle of Pass Chain', () => {
  const says = (over: J) => R.shapeFaults(chain(over)).join(' ');
  const way = () => (chain().payload as J).solution as J[];
  const three = () => chain({ bridges: 0 }, ['Zed Quill', 'Ada Moon', 'Bo Crater', 'Orin Vale'], ['Crater City', 'Orbit Town', 'Comet Rovers']);
  it('stops one whose way does not lead there, or is not what the game says', () => {
    expect(says({})).toBe(''); expect(R.shapeFaults(three())).toEqual([]);
    expect(says({ par: 3 })).toMatch(/not as long as it says/);
    expect(says({ target_tm_id: 999 })).toMatch(/ends at somebody else/);
    expect(says({ start_tm_id: 701 })).toMatch(/stands in it twice/);
    expect(says({ bridges: 2 })).toMatch(/Too few footballers fit/);
    expect(says({ solution: way().map((s, i) => (i === 0 ? { ...s, kind: 'manager' } : s)) })).toMatch(/through a coach/);
    expect(says({ solution: way().map(({ name: _, ...s }) => s) })).toMatch(/missing in English/);
    expect(R.shapeFaults(chain({}, undefined, ['Crater City', 'Crater City'])).join(' ')).toMatch(/are the same/);
    expect(R.shapeFaults(chain({ par: 1, target_tm_id: 701, solution: way().slice(0, 1) })).join(' ')).toMatch(/not stored the way/);
  });
  it('is the same as another with the same two footballers, from either end', () => {
    const live = before(chain());
    expect(live.ends).toBe('700,702');
    expect(R.sameQuestion(live, before(chain({}, ['Orin Vale', 'Bo Crater', 'Zed Quill'])))).toBe(true);
    expect(R.sameQuestion(live, before(chain({}, ['Zed Quill', 'Ada Moon', 'Bo Crater'])))).toBe(false);
    // Written another way, they are the same two men; with other men of these names it is refused all the same.
    expect(R.sameQuestion(live, { ...before(chain({}, ['Zedd Quil', 'Bo Crater', 'Orin Vayle'])), ends: '700,702' })).toBe(true);
    expect(R.sameQuestion(live, before(chain({ target_tm_id: 799 })))).toBe(true);
    // The bank gives only its title.
    expect(R.sameQuestion(R.asBefore('x', { kind: 'pass_chain', prompt: 'Zed Quill → Orin Vale', payload: {} }), live)).toBe(true);
  });
  it('is asked blind without its way, and stops when both played for one club', () => {
    expect(R.blindAsk(chain(), 's')).toEqual({ game: 'pass chain', players: ['Zed Quill', 'Orin Vale'] });
    const read = (answer: unknown, over: J = {}) => R.readBlind(chain(), 's', { verdict: 'ok', how: 'known', answer, also: [], url: '', note: '', ...over });
    expect(read([]).say).toBe('go');
    expect(read(['Dust United'])).toMatchObject({ say: 'no', why: expect.stringContaining('both played for Dust United') });
    expect(read([], { also: ['Bo Whistle'] })).toMatchObject({ say: 'no', why: expect.stringContaining('both played under Bo Whistle') });
    // Only a list with nothing in it is "none".
    for (const odd of [null, 'none', [' '], [[1, 2]], [['Dust United', 'Orbit Town']]]) expect(read(odd).say).toBe('again');
    expect(read([], { also: [' '] }).say).toBe('again');
    expect(read([], { verdict: 'unsure' }).say).toBe('again');
  });
  it('has every step of its way proven, each man at each club on a page that names both', () => {
    const { claims } = R.claimsOf(chain());
    expect(claims.map((c) => c.about)).toEqual(['Zed Quill at Crater City', 'Ada Moon at Crater City', 'Ada Moon at Orbit Town', 'Orin Vale at Orbit Town']);
    for (const c of claims) expect(c).toMatchObject({ need: 2, must: [expect.any(Array), expect.any(Array)] });
    expect(R.claimsOf(three()).claims).toHaveLength(6);
    // A year in a club's name stands on any page.
    expect(R.claimsOf(chain({}, undefined, ['Crater City', 'Orbit Town 1913'])).claims[3]!.must[1]).not.toContain('1913');
    expect(R.readFacts(chain(), nothing, facts(chain(), nothing, { 2: { verdict: 'false', is: 'Only its second team' } }))).toMatchObject({ say: 'no', why: expect.stringContaining('Ada Moon') });
  });
  it('is walked once more on what the game knows when it goes live', () => {
    const club = (en: string) => ({ key: en, en });
    const called = (en: string) => ({ en });
    const men = [{ tm_id: 700, name: called('Zed Quill'), clubs: [club('Crater City')], coaches: ['x'] }, { tm_id: 701, name: called('Ada Moon'), clubs: [club('Crater City'), club('Orbit Town')], coaches: ['x', 'y'] }, { tm_id: 702, name: called('Orin Vale'), clubs: [club('Orbit Town')], coaches: ['y'] }];
    const now = (at: number, over: J) => R.chainNow(chain(), men.map((m, i) => (i === at ? { ...m, ...over } : m)), false);
    expect(R.chainNow(chain(), men, true)).toBeNull();
    expect(R.chainNow(chain(), men.slice(1), false)).toMatchObject({ state: 'dropped', reason: expect.stringContaining('does not know') });
    expect(now(1, { clubs: [club('Orbit Town')] })).toMatchObject({ state: 'dropped', reason: expect.stringContaining('Crater City') });
    expect(now(2, { clubs: [club('Orbit Town'), club('Crater City')] })).toMatchObject({ state: 'refused' });
    expect(now(2, { coaches: ['x'] })).toMatchObject({ state: 'refused', reason: expect.stringContaining('share a club or a coach') });
    const long = [men[0]!, men[1]!, { tm_id: 703, name: called('Bo Crater'), clubs: [club('Orbit Town'), club('Comet Rovers')], coaches: [] }, { tm_id: 702, name: called('Orin Vale'), clubs: [club('Comet Rovers')], coaches: [] }];
    expect(R.chainNow(three(), long, false)).toBeNull();
    expect(R.chainNow(three(), long, true)).toMatchObject({ state: 'refused', reason: expect.stringContaining('shorter way') });
    // The game shows its own names: one it writes another way by now, in any language, was read by nobody.
    expect(now(1, { name: called('Ada Mohn') })).toMatchObject({ state: 'dropped', reason: expect.stringContaining('Ada Moon in another way') });
    expect(now(2, { name: { en: 'Orin Vale', de: 'Orin Wahl' } })).toMatchObject({ state: 'dropped', reason: expect.stringContaining('Orin Vale in another way') });
  });
  it('has its title in every language from the names in it, and its last man is the one it leads to', () => {
    const d = inEvery(chain());
    const p = d.payload as J;
    for (const l of LANGS) { const [from, to] = (d.prompt as J)[l].split(' → '); expect(from).toBeTruthy(); expect(p.solution.at(-1).name[l]).toBe(to); }
    expect(R.languageFaults(d)).toEqual([]);
  });
  it('a club may be put right by the reader; a footballer goes by the names of the game, so there it stops', () => {
    const q = { id: 'x', step: 'read' as const, draft: inEvery(chain()), said: {}, tries: 0, lost: 0 };
    expect(R.moved(q, { fixes: [], cannot: '', model: 'm' }).state).toBe('ready');
    expect(R.moved(q, { fixes: [{ key: 'v1', lang: 'de', text: 'Kraterstadt' }], cannot: '', model: 'm' })).toMatchObject({ state: 'read', draft: { payload: { solution: [{ via: { de: 'Kraterstadt' } }, {}] } } });
    expect(R.moved(q, { fixes: [{ key: 'to', lang: 'de', text: 'Orin Wahl' }], cannot: '', model: 'm' })).toMatchObject({ state: 'refused', reason: expect.stringContaining('right is Orin Wahl') });
  });
  it('is read in HQ with the men between and their clubs', () => {
    expect(R.asItem(chain())).toMatchObject({ title: 'Zed Quill → Orin Vale', lines: [{ text: 'Shortest way: 2 passes' }, { text: 'Crater City → Ada Moon → Orbit Town → Orin Vale', mark: 'right' }] });
  });
  it('is taken only once its own switch is on', () => { expect(R.OWN_SWITCH.pass_chain).toBe('types.pass_chain'); });
});
