import { describe, expect, it, vi } from 'vitest';

vi.mock('../../src/db/index.js', () => ({ sql: vi.fn() }));
vi.mock('../../src/modules/room/room.repo.js', () => ({ rankedBankSql: vi.fn() }));
import { decide, fromBank, judge, judgeWithEvidence, letsIn, needsPicture, optionOrder, reasonOf, askedBefore, shown, scoreOf, trouble, type Asked, type Outcome } from '../../src/modules/harness/harness.content-care.js';
import { contentHash, englishHash, type CheckVerdict } from '../../src/modules/room/content-checks.js';

const L = ['en', 'ka', 'es', 'tr', 'ru', 'pt', 'de', 'fr', 'el', 'it', 'id', 'ar'];
const SAMPLE: Record<string, string> = { ka: 'მთვარე', ru: 'Луна', el: 'Φεγγάρι', ar: 'القمر' };
const text = (en: string) => Object.fromEntries(L.map((l) => [l, SAMPLE[l] ? `${SAMPLE[l]} ${en.length}${en.slice(0, 1)}` : en]));
const category = { id: '11111111-1111-4111-8111-111111111111', name: text('Moon League'), imageUrl: null, icon: null };
const asked: Asked = { id: 'q', hash: 'h', order: [2, 0, 3, 1], correctIndex: 3 };
const said = (answer: string | null, verdict = 'ok', how = 'known') => ({ id: 'q', answer, verdict, how, note: null, url: null, translations: [] as Array<{ lang: string; problem: string }> });
const two = (codex: CheckVerdict, claude: CheckVerdict) => [{ checker: 'codex', verdict: codex }, { checker: 'claude', verdict: claude }];

describe('the daily check of questions', () => {
  it('compares the letter with our answer through the shuffled order', () => {
    expect(judge(asked, said('C')).verdict).toBe('ok');
    // No report on the other languages at all: not an approval; an objection without one still stands.
    expect(judge(asked, { ...said('C'), translations: undefined }).verdict).toBe('unsure');
    expect(judge(asked, { ...said('A'), translations: undefined }).verdict).toBe('other_answer');
    expect(judge(asked, said('A')).verdict).toBe('other_answer');
  });
  it('never reads a missing, unreadable or unsure answer as fine', () => {
    expect(judge(asked, undefined).verdict).toBe('unsure');
    expect(judge(asked, said(null)).verdict).toBe('unsure');
    expect(judge(asked, said('C', 'great')).verdict).toBe('unsure');
    expect(judge(asked, said('C', 'ok', 'unsure')).verdict).toBe('unsure');
    // An unsure checker that names another letter has not objected.
    expect(judge(asked, said('A', 'unsure')).verdict).toBe('unsure');
    // "Looked it up" without the page is not evidence.
    expect(judge(asked, said('C', 'ok', 'web')).verdict).toBe('unsure');
    expect(judge(asked, { ...said('C', 'ok', 'web'), url: 'https://stats.moonleague.org/a' }).verdict).toBe('ok');
  });
  it('has a number question answered blind: the checker\'s own number must be ours', () => {
    const n: Asked = { id: 'q', hash: 'h', order: null, correctIndex: null, value: 41 };
    expect(judge(n, { ...said(null), value: 41 }).verdict).toBe('ok');
    expect(judge(n, { ...said(null), value: 42 })).toMatchObject({ verdict: 'other_answer', note: 'Their number: 42' });
    expect(judge(n, said(null)).verdict).toBe('unsure');
    // Never "close enough", at any size: the game scores against our exact number.
    const crowd: Asked = { ...n, value: 10_000 };
    expect(judge(crowd, { ...said(null), value: 9_900 }).verdict).toBe('other_answer');
    expect(judge(crowd, { ...said(null), value: 10_100 }).verdict).toBe('other_answer');
    expect(judge({ ...n, value: 1998 }, { ...said(null), value: 1997 }).verdict).toBe('other_answer');
    // To the decimals the question is played with.
    const tenths: Asked = { ...n, value: 1.8, precision: 1 };
    expect(judge(tenths, { ...said(null), value: 1.80001 }).verdict).toBe('ok');
    expect(judge(tenths, { ...said(null), value: 1.9 }).verdict).toBe('other_answer');
    // Scored as the game scores: 2.5 and 2.55 are 25 and 26 tenths there, so not the same answer.
    expect(judge({ ...n, value: 2.5, precision: 1 }, { ...said(null), value: 2.55 }).verdict).toBe('other_answer');
  });
  it('takes a wrong translation as an objection, also where the checker agrees with the answer or is unsure of it', () => {
    const fault = { ...said('C'), translations: [{ lang: 'tr', problem: 'asks about another cup' }] };
    expect(judge(asked, fault)).toMatchObject({ verdict: 'translation', note: 'tr: asks about another cup' });
    expect(judge(asked, { ...fault, verdict: 'unsure' }).verdict).toBe('translation');
    expect(judge(asked, { ...said('A'), translations: fault.translations }).verdict).toBe('other_answer');
    // A fault it cannot place (no language of ours, or no problem named) is no approval.
    expect(judge(asked, { ...said('C'), translations: [{ lang: 'xx', problem: 'no such language' }] }).verdict).toBe('unsure');
    expect(judge(asked, { ...said('C'), translations: [{ lang: 'tr', problem: '' }] }).verdict).toBe('unsure');
    expect(judge(asked, { ...said('C'), translations: [{ lang: 'tr-TR', problem: 'another cup' }] })).toMatchObject({ verdict: 'translation', note: 'tr: another cup' });
    // No answer, an unreadable one, or no number: the translation fault still stands.
    const tr = [{ lang: 'tr', problem: 'asks about another cup' }];
    expect(judge(asked, { ...said(null), translations: tr }).verdict).toBe('translation');
    expect(judge(asked, { ...said('Z'), translations: tr }).verdict).toBe('translation');
    expect(judge(asked, { ...said('C', 'banana'), translations: tr }).verdict).toBe('translation');
    expect(judge({ id: 'n', hash: 'h', value: 7, precision: 0 }, { ...said(null), value: null, translations: tr } as never).verdict).toBe('translation');
    expect(judge({ id: 'n', hash: 'h', value: 7, precision: 0 }, { ...said(null), value: null } as never).verdict).toBe('unsure');
    expect(decide(two('ok', 'translation'), { candidate: true})).toBe('turnedDown');
  });
  it('reads a translation list it cannot read as unsure, and a language code in capitals as that language', () => {
    expect(judge(asked, { ...said('C'), translations: { tr: 'x' } as never }).verdict).toBe('unsure');
    expect(judge(asked, { ...said('C'), translations: [{ lang: 'TR', problem: 'asks about another cup' }] })).toMatchObject({ verdict: 'translation', note: 'tr: asks about another cup' });
  });
  it('lets an unreadable translation report stop only an approval: a different answer, an objection or a readable fault stand', () => {
    const marker = { lang: '?', problem: 'unreadable report' };
    for (const bad of [{ tr: 'x' }, 'none', [marker], [{ lang: 7 }]] as never[]) {
      expect(judge(asked, { ...said('A'), translations: bad }).verdict).toBe('other_answer');
      expect(judge(asked, { ...said('C', 'stale'), translations: bad }).verdict).toBe('stale');
      expect(judge(asked, { ...said('C'), translations: bad }).verdict).toBe('unsure');
      expect(judge({ id: 'n', hash: 'h', order: null, correctIndex: null, value: 7, precision: 0 }, { ...said(null), value: 9, translations: bad } as never).verdict).toBe('other_answer');
    }
    expect(judge(asked, { ...said('C'), translations: [{ lang: 'tr', problem: 'another cup' }, marker] })).toMatchObject({ verdict: 'translation', note: 'tr: another cup' });
    expect(judgeWithEvidence(asked, { ...said('A'), translations: [marker] }).verdict).toBe('other_answer');
  });
  it('counts an objection or an approval only with evidence; a translation fault needs none', () => {
    expect(judgeWithEvidence(asked, said('A', 'ok', 'unsure')).verdict).toBe('unsure');
    expect(judgeWithEvidence(asked, said('C', 'wrong', 'unsure')).verdict).toBe('unsure');
    expect(judgeWithEvidence(asked, said('C', 'wrong', 'known')).verdict).toBe('wrong');
    expect(judgeWithEvidence(asked, { ...said('C', 'ok', 'unsure'), translations: [{ lang: 'tr', problem: 'another cup' }] }).verdict).toBe('translation');
    // Another answer without evidence: the answer part counts for nothing, the translation fault still stands.
    expect(judgeWithEvidence(asked, { ...said('A', 'wrong', 'unsure'), translations: [{ lang: 'tr', problem: 'another cup' }] }).verdict).toBe('translation');
  });
  it('keeps the checker\'s objection, and only a real web address', () => {
    expect(judge(asked, { ...said('C', 'stale'), url: 'javascript:x' })).toMatchObject({ verdict: 'stale', url: null });
    expect(judge(asked, { ...said('C'), url: 'https://stats.moonleague.org/a' }).url).toBe('https://stats.moonleague.org/a');
  });
  it('needs both to confirm, and both checkers to object before anything is switched off', () => {
    const live = { candidate: false};
    expect(decide(two('ok', 'ok'), live)).toBe('confirmed');
    expect(decide([{ checker: 'codex', verdict: 'ok' }], live)).not.toBe('confirmed');
    expect(decide(two('wrong', 'other_answer'), live)).toBe('switchedOff');
    expect(decide(two('ok', 'stale'), live)).toBe('secondLook');
    // Objections in turns (Codex last time, Claude now) are not both objecting: it stays on, for a person to look at.
    expect(decide(two('ok', 'stale'), live)).toBe('secondLook');
    expect(decide(two('stale', 'ok'), live)).toBe('secondLook');
  });
  it('treats "could not confirm it" as no opinion, never as an objection', () => {
    expect(decide(two('unsure', 'unsure'), { candidate: false })).toBe('secondLook');
    expect(decide(two('ok', 'unsure'), { candidate: false })).toBe('secondLook');
    expect(decide(two('wrong', 'unsure'), { candidate: false })).toBe('secondLook');
  });
  it('takes a round that looks like a broken checker for what it is', () => {
    type V = CheckVerdict;
    const live = (n: number, of: (i: number) => [V, V, Outcome]) => Array.from({ length: n }, (_, i) => {
      const [codex, claude, outcome] = of(i); const j = (checker: string, verdict: V) => ({ checker, verdict, how: 'web' as const, note: null, url: null });
      return { outcome, judged: [j('codex', codex), j('claude', claude)] };
    });
    expect(trouble(live(20, (i) => (i < 3 ? ['wrong', 'wrong', 'switchedOff'] : ['ok', 'ok', 'confirmed'])), 0)).toBeNull();
    expect(trouble(live(20, (i) => (i < 7 ? ['wrong', 'wrong', 'switchedOff'] : ['ok', 'ok', 'confirmed'])), 0)).toMatchObject({ hold: true });
    expect(trouble(live(20, (i) => (i < 7 ? ['wrong', 'ok', 'secondLook'] : ['ok', 'ok', 'confirmed'])), 0)).toMatchObject({ hold: true, why: expect.stringContaining('codex') });
    expect(trouble(live(20, (i) => (i < 11 ? ['ok', 'unsure', 'secondLook'] : ['ok', 'ok', 'confirmed'])), 0)).toMatchObject({ hold: false, why: expect.stringContaining('claude') });
    expect(trouble(live(10, () => ['ok', 'ok', 'confirmed']), 10)).toMatchObject({ hold: false });
    // Too few to call it broken: carefully, so it decides nothing about new questions.
    expect(trouble(live(3, () => ['wrong', 'wrong', 'switchedOff']), 0)).toMatchObject({ hold: false, careful: true });
    expect(trouble(live(7, () => ['wrong', 'ok', 'secondLook']), 1)).toMatchObject({ hold: false, careful: true, why: expect.stringContaining('codex') });
    expect(trouble(live(7, (i) => (i < 1 ? ['wrong', 'wrong', 'switchedOff'] : ['ok', 'ok', 'confirmed'])), 0)).toBeNull();
  });
  it('does not call a checker broken for a few bad questions that came together', () => {
    type V = CheckVerdict;
    const live = (n: number, bad: number) => Array.from({ length: n }, (_, i) => ({ outcome: (i < bad ? 'secondLook' : 'confirmed') as Outcome,
      judged: [{ checker: 'codex', verdict: (i < bad ? 'stale' : 'ok') as V, how: 'web' as const, note: null, url: null }, { checker: 'claude', verdict: 'ok' as V, how: 'web' as const, note: null, url: null }] }));
    const before = (against: number) => ({ of: 15, off: 0, against: { codex: against, claude: 0 } });
    expect(scoreOf(live(11, 4))).toEqual({ of: 11, off: 0, against: { codex: 4, claude: 0 } });
    // Nothing earlier to compare with, or good rounds before it: the round counts, carefully.
    expect(trouble(live(11, 4), 0)).toMatchObject({ hold: false, careful: true, why: expect.stringContaining('4 of 11') });
    expect(trouble(live(11, 4), 0, [before(1), before(2)])).toMatchObject({ hold: false, careful: true });
    // It goes on over the rounds, or it is nearly everything at once: that is the checker.
    expect(trouble(live(11, 4), 0, [before(5), before(6)])).toMatchObject({ hold: true, why: expect.stringContaining('15 of 41') });
    expect(trouble(live(10, 6), 0, [before(0), before(0)])).toMatchObject({ hold: true });
    expect(trouble(live(8, 4), 0, [{ ...before(4), of: 8 }])).toMatchObject({ hold: true, why: expect.stringContaining('8 of 16') });
    // Short rounds add up as well.
    const short = { of: 7, off: 0, against: { codex: 3, claude: 0 } };
    expect(trouble(live(7, 3), 0, [short])).toMatchObject({ hold: false, careful: true });
    expect(trouble(live(7, 3), 0, [short, short])).toMatchObject({ hold: true, why: expect.stringContaining('9 of 21') });
    // Bad rounds before a good one are over.
    expect(trouble(live(11, 1), 0, [before(9), before(9)])).toBeNull();
  });
  it('adds a new question only when both agree', () => {
    expect(decide(two('ok', 'ok'), { candidate: true})).toBe('added');
    expect(decide(two('ok', 'weak'), { candidate: true})).toBe('turnedDown');
  });
  it('never shows the checkers our number', () => {
    const n: Asked = { id: 'q', hash: 'h', order: null, correctIndex: null, value: 41 };
    const given = shown(n, { prompt: text('How many goals did Crater City score?'), unit: text('goals'), value: 41 }, 'Moon League');
    expect(given).toMatchObject({ id: 'q', numberQuestion: 'How many goals did Crater City score?', unit: 'goals' });
    expect(JSON.stringify(given)).not.toMatch(/41|weSay|value/);
  });
  it('never shows the checkers our answer to a multiple-choice question', () => {
    const payload = { prompt: text('Which moon club?'), options: ['Ann', 'Ben', 'Cas', 'Dee'].map(text), correctIndex: 3 };
    const given = shown(asked, payload, 'Moon League');
    expect(given).toEqual({ id: 'q', category: 'Moon League', question: 'Which moon club?', options: { A: 'Cas', B: 'Ann', C: 'Dee', D: 'Ben' }, otherLanguages: expect.any(Object) });
    expect(Object.keys(given.otherLanguages).sort()).toEqual(L.filter((l) => l !== 'en').sort());
    expect(given.otherLanguages.es).toBe('Which moon club? | A: Cas | B: Ann | C: Dee | D: Ben');
    expect(JSON.stringify(given)).not.toMatch(/correct|order/i);
  });
  it('shuffles by question and round', () => {
    expect([...optionOrder('a', '1')].sort()).toEqual([0, 1, 2, 3]);
    expect(new Set(Array.from({ length: 40 }, (_, i) => optionOrder(`q${i}`, '1').join(''))).size).toBeGreaterThan(8);
  });
  it('says why in plain words', () => {
    expect(reasonOf([{ checker: 'codex', verdict: 'stale', how: 'web', note: 'beaten in May', url: null }, { checker: 'claude', verdict: 'ok', how: 'known', note: null, url: null }]))
      .toBe('Codex: no longer true, or will not stay true (beaten in May)');
  });
  it('counts a question rewritten since its check as unchecked, a translation included', () => {
    const p = { prompt: { en: 'A?', ka: 'ა?' }, options: [{ en: '1', ka: '1' }], correctIndex: 0, category: { id: 'c' } };
    expect(contentHash(p)).toBe(contentHash({ ...p, id: 'other-id' }));
    expect(contentHash(p)).not.toBe(contentHash({ ...p, prompt: { en: 'A?', ka: 'ბ?' } }));
    expect(contentHash(p)).not.toBe(contentHash({ ...p, options: [{ en: '1', ka: '2' }] }));
    expect(contentHash(p)).not.toBe(contentHash({ ...p, correctIndex: 1 }));
    expect(contentHash(p)).not.toBe(contentHash({ ...p, category: { id: 'd' } }));
  });
  it('judges the English wording: another wording is another question, a corrected translation is not', () => {
    const p = { prompt: { en: 'Which moon?', ka: 'ა' }, options: [{ en: 'Io', ka: 'ა' }, { en: 'Rhea', ka: 'ბ' }], correctIndex: 0, category: { id: 'c' } };
    expect(englishHash(p)).toBe(englishHash({ ...p, id: 'x', prompt: { en: ' Which moon? ', ka: 'სხვა' }, category: { id: 'd' } }));
    for (const other of [{ prompt: { en: 'Which star?' } }, { options: [{ en: 'Io' }, { en: 'Titan' }] }, { correctIndex: 1 }]) expect(englishHash({ ...p, ...other })).not.toBe(englishHash(p));
    expect(englishHash({ prompt: { en: 'How many?' }, value: 3 })).not.toBe(englishHash({ prompt: { en: 'How many?' }, value: 4 }));
  });

  it('asks a bank question only when judged good as it reads now, or made under the rules and never judged otherwise', () => {
    const [now, before] = ['a'.repeat(32), 'b'.repeat(32)];
    expect(letsIn(now, undefined, [])).toBe(false);
    expect(letsIn(now, { text_hash: now, verdict: 'good' }, [])).toBe(true);
    expect(letsIn(now, { text_hash: before, verdict: 'good' }, [])).toBe(false);
    expect(letsIn(now, undefined, [now])).toBe(true);
    expect(letsIn(now, undefined, [before])).toBe(false);
    for (const verdict of ['medium', 'bad']) expect(letsIn(now, { text_hash: now, verdict }, [now])).toBe(false);
    expect(letsIn(now, { text_hash: before, verdict: 'bad' }, [now])).toBe(true);
  });
  it('takes a bank question only when it is whole, lasting and in every language', () => {
    const bank = (over: object = {}, prompt = 'Which club did Zorb captain in the Lunar Final?') => ({
      id: '22222222-2222-4222-8222-222222222222', category_id: category.id, difficulty: 'easy', prompt: text(prompt),
      payload: { options: ['Crater City', 'Dust United', 'Orbit Town', 'Rover FC'].map((en, i) => ({ text: text(en), is_correct: i === 1 })), ...over },
    });
    expect(fromBank(bank(), category)?.payload).toMatchObject({ correctIndex: 1, category });
    expect(fromBank(bank({}, 'Who is the current captain of Crater City?'), category)).toBeNull();
    expect(fromBank(bank({}, 'Which club is pictured?'), category)).toBeNull();
    expect(fromBank(bank({}, 'Which club is shown here?'), category)).toBeNull();
    // A card is shown to a player, not a picture to us.
    expect(fromBank(bank({}, 'Which striker was shown a red card in the invented Ring Final?'), category)).not.toBeNull();
    // "The only goal" of a match stays true; "the only club to…" may not.
    expect(fromBank(bank({}, 'Who scored the only goal in the invented Ring Final?'), category)).not.toBeNull();
    expect(fromBank(bank({}, 'Which is the only club to win the invented Ring Cup twice?'), category)).toBeNull();
    expect(fromBank(bank({}, 'Who scored the only goal in the history of the invented Ring Cup?'), category)).toBeNull();
    expect(fromBank(bank({}, 'Who is the only goalscorer of the invented Ring Cup?'), category)).toBeNull();
    expect(fromBank(bank({ image: { url: 'x' } }), category)).toBeNull();
    // A row of another shape is passed over, not thrown on: one bad bank row must not lose the round.
    expect(fromBank(bank({ options: { a: 1 } } as never), category)).toBeNull();
    expect(fromBank(bank({ options: [null, null, null, null] } as never), category)).toBeNull();
    expect(fromBank({ ...bank(), prompt: { en: 7 } } as never, category)).toBeNull();
    expect(fromBank({ ...bank(), prompt: { en: 'Only English?' } }, category)).toBeNull();
  });
  it('recognises the same question in other words', () => {
    expect(askedBefore([{ en: 'Which club won the Lunar Cup in 3010?' }]).has({ en: 'Who won the Lunar Cup in 3010?' })).toBe(true);
    expect(askedBefore([{ en: 'Which club won the Lunar Cup in 3010?' }]).has({ en: 'Who scored first in the Mars derby?' })).toBe(false);
  });
});

describe('needsPicture', () => {
  it('tells a photo question from one about cards', () => {
    for (const q of ['Which stadium is shown here?', 'Which club is pictured?', 'Look at the logo above.']) expect(needsPicture(q)).toBe(true);
    for (const q of ['How many red cards were shown in the invented final?', 'In which cup was a yellow card shown to the mascot?', 'Which player was shown the red card?']) expect(needsPicture(q)).toBe(false);
  });
});
