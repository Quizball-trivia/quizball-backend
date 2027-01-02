import { describe, expect, it, vi } from 'vitest';
import '../setup.js';

const { Sheet, randomOf, pickSome } = await import('../../src/modules/daily-player/daily-player.sheet.js');
const { checkTexts, compareScreens, inLettersOf, isSentence, LOCALES } = await import('../../src/modules/daily-player/daily-player.texts.js');
const { oneLetterWrong, typeRight, typeWrong, withoutAccents, nameKey } = await import('../../src/modules/daily-player/daily-player.typing.js');
const { contextFor, isKnown, playAll } = await import('../../src/modules/daily-player/daily-player.run.js');
const { report, together } = await import('../../src/modules/daily-player/daily-player.report.js');
const { MemoryRuns } = await import('../../src/modules/daily-player/daily-player.runs.js');
const { fillBoard } = await import('../../src/modules/daily-player/players/grid.js');
const { dartsToZero } = await import('../../src/modules/daily-player/players/typed-daily.js');
const { dailyPlayer, daysToPlay, ofCountries } = await import('../../src/modules/daily-player/players/daily-kit.js');
const { disagreements, clubKey, fromWomensSide } = await import('../../src/modules/daily-player/players/two-lists.js');
const { showQuestionFault } = await import('../../src/modules/daily-player/players/solo-and-live.js');
const { playPageCards } = await import('../../src/modules/daily-player/players/play-page.js');

type Fault = import('../../src/modules/daily-player/daily-player.sheet.js').Fault;
type GamePlayer = import('../../src/modules/daily-player/daily-player.sheet.js').GamePlayer;
const sheetOf = () => new Sheet('moon-ball', '2026-01-02', 'day');
const kinds = (faults: readonly Fault[]) => faults.map((f) => `${f.kind}${f.locales ? ` ${f.locales.join(',')}` : ''}`);
/** A sentence of the invented league in every language. */
const inAll = (over: Record<string, string> = {}) => ({
  en: 'Which club won the moon cup?', ka: 'რომელმა კლუბმა მოიგო მთვარის თასი?', es: '¿Qué club ganó la copa lunar?', tr: 'Ay kupasını hangi kulüp kazandı?', ru: 'Какой клуб выиграл лунный кубок?',
  pt: 'Qual clube venceu a taça lunar?', de: 'Welcher Klub gewann den Mondpokal?', fr: 'Quel club a gagné la coupe lunaire ?', el: 'Ποιος σύλλογος κέρδισε το κύπελλο;', it: 'Quale club ha vinto la coppa lunare?',
  id: 'Klub mana yang menjuarai piala bulan?', ar: 'أي نادٍ فاز بكأس القمر؟', ...over,
});

describe('texts in twelve languages', () => {
  it('has nothing to say about a text written in all of them', () => {
    const sheet = sheetOf();
    checkTexts(sheet, 'question', { prompt: inAll() });
    expect(sheet.faults).toEqual([]);
    expect(sheet.played).toBe(1);
  });

  it('finds English in Georgian, an empty text, and something that is no text', () => {
    const sheet = sheetOf();
    checkTexts(sheet, 'question', { prompt: inAll({ ka: 'Which club won the moon cup?', de: '', fr: 'Quel club undefined ?' }) });
    expect(kinds(sheet.faults).sort()).toEqual(['text_broken fr', 'text_english ka', 'text_missing de']);
  });

  it('lets a name stay as it is, but not an empty one', () => {
    const sheet = sheetOf();
    checkTexts(sheet, 'club', { label: { en: 'Real Vorda', ka: 'Real Vorda', es: 'Real Vorda' } });
    expect(sheet.faults).toEqual([]);
    checkTexts(sheet, 'club', { label: { en: 'Real Vorda', ka: ' ' } });
    expect(kinds(sheet.faults)).toEqual(['text_missing ka']);
    expect(isSentence('FC Norland 1909')).toBe(false);
  });

  it('finds a short text left in English by looking at the other languages', () => {
    const short = { en: 'Goalkeeper', ka: 'Goalkeeper', es: 'Portero', tr: 'Kaleci', ru: 'Вратарь', pt: 'Goleiro', de: 'Torwart', fr: 'Gardien', el: 'Τερματοφύλακας', it: 'Portiere', id: 'Kiper', ar: 'حارس مرمى' };
    const sheet = sheetOf();
    checkTexts(sheet, 'clue', { text: short });
    expect(kinds(sheet.faults)).toEqual(['text_english ka']);
    const club = sheetOf();
    checkTexts(club, 'pair', { a: { crest: 'club:Goalkeeper', label: short } });
    checkTexts(club, 'goal', { home: short, away: { crest: null, name: short } });
    checkTexts(club, 'cup', { text: { ...short, ka: 'Torhüter Cup' } });
    checkTexts(club, 'club', { label: { en: 'Norland', ka: 'Norland', es: 'Norland', tr: 'Norland', ru: 'Норланд', pt: 'Norland', de: 'Nordland', fr: 'Norland', el: 'Νόρλαντ', it: 'Norland', id: 'Norland', ar: 'نورلاند' } });
    const goal = { credit: 'Photo by the harbour of Norland', goals: [{ home: { name: short } }] };
    compareScreens(club, 'screen', goal, goal, 'ka');
    expect(club.faults).toEqual([]);
  });

  it('finds an English name behind a Greek article, but leaves a band in Latin letters', () => {
    const cup = { en: 'The VA Cup', ka: 'ვორდას თასი', ru: 'Кубок Ворды', ar: 'كأس فوردا', de: 'Der VA Cup', el: 'Το VA Cup' };
    const greek = (over: object) => { const sheet = sheetOf(); checkTexts(sheet, 'cup', { text: { ...cup, ...over } }, { locales: ['en', 'ka', 'ru', 'ar', 'de', 'el'] }); return kinds(sheet.faults); };
    expect(greek({})).toEqual(['text_english el']);
    expect(greek({ el: 'Το Κύπελλο Βόρντα' })).toEqual([]);
    expect(greek({ el: 'Το Κύπελλο Βόρντα (VA Cup)' })).toEqual([]);
    expect(greek({ en: 'The Tin Moles', ka: 'The Tin Moles', ru: 'The Tin Moles', ar: 'The Tin Moles', el: 'Οι Tin Moles' })).toEqual([]);
  });

  it('compares screens and never takes an address or an id for a text', () => {
    const sheet = sheetOf();
    const screen = (title: string) => ({ id: 'apps_minus_goals', art: '/clubs/real-vorda.webp', keywords: 'games played', round: { title } });
    compareScreens(sheet, 'screen', screen('Most games played'), screen('Most games played'), 'fr');
    expect(kinds(sheet.faults)).toEqual(['text_english fr']);
    expect(sheet.played).toBe(1);
  });

  it('knows the letters of a language', () => {
    expect(inLettersOf('Who scored the last goal?', 'ka')).toBe(false);
    expect(inLettersOf('ვინ გაიტანა ბოლო გოლი?', 'ka')).toBe(true);
    expect(inLettersOf('Who scored the last goal?', 'fr')).toBe(true);
  });
});

describe('typing answers', () => {
  const judgeOf = (names: string[]) => (typed: string) => ({ verdict: names.some((n) => nameKey(n) === nameKey(typed)) ? 'accepted' : 'not on the list', means: null, note: '' });

  it('leaves a letter out only of a long name', () => {
    expect(oneLetterWrong('Bram Vandoorne')).toBe('Bram Vandorne');
    expect(oneLetterWrong('Oro Tan')).toBeNull();
    expect(withoutAccents('Søren Łęcki')).toBe('Soren Lecki');
  });

  it('says so when the full name is refused, and then types nothing else', async () => {
    const sheet = sheetOf();
    await typeRight(sheet, 'round 1', judgeOf(['Bram Vandoorne']), { en: 'Tolo Querandí' }, { people: false });
    expect(sheet.faults.map((f) => f.piece)).toEqual(['round 1: Tolo Querandí, full name']);
  });

  it('types it in small letters, without accents and in the letters of a language', async () => {
    const sheet = sheetOf();
    await typeRight(sheet, 'round 1', judgeOf(['Tolo Querandí']), { en: 'Tolo Querandí', names: { ka: 'ტოლო კერანდი' } }, { people: false, exactOnly: true });
    expect(sheet.played).toBe(4);
    expect(sheet.faults.map((f) => f.piece)).toEqual(['round 1: Tolo Querandí, in ka']);
  });

  it('picks a man from the suggestions when two share his name, and says so when he is not among them', async () => {
    const asks = (typed: string) => ({ verdict: /Tan/.test(typed) ? 'accepted' : 'unclear', means: null, note: '' });
    const of = async (there: boolean) => { const sheet = sheetOf(); await typeRight(sheet, 'board', asks, { en: 'Oro Tan', names: { ru: 'Оро Тан' } }, { people: false, exactOnly: true, offered: async () => there }); return sheet.faults.map((f) => f.piece); };
    expect(await of(true)).toEqual([]);
    expect(await of(false)).toEqual(['board: Oro Tan, small letters', 'board: Oro Tan, in ru']);
  });

  it('does not mind a slip that makes another man', async () => {
    const says = (means: string | null) => (typed: string) => ({ verdict: typed.length < 'Vicente Pierna'.length ? 'refused' : 'accepted', means, note: '' });
    const of = async (means: string | null) => { const sheet = sheetOf(); await typeRight(sheet, 'board', says(means), { en: 'Vicente Pierna' }, { people: false }); return sheet.faults.length; };
    expect([await of('Vicente Pirna'), await of('Vicente Pierna'), await of(null)]).toEqual([0, 1, 1]);
  });

  it('finds a wrong man who is accepted, and never blames one who is on the list', async () => {
    const sheet = sheetOf();
    await typeWrong(sheet, 'round 1', judgeOf(['Bram Vandoorne', 'Oro Tan']), [{ name: 'Oro Tan', why: 'famous' }, { name: 'Bram Vandoorne', why: 'famous' }, { name: 'Ivo Lund', why: 'famous' }], new Set([nameKey('Oro Tan')]));
    expect(sheet.faults.map((f) => `${f.kind} ${f.piece}`)).toEqual(['wrong_accepted round 1: Bram Vandoorne']);
  });
});

describe('can it be finished', () => {
  it('fills nine squares with nine different footballers, or says it cannot', () => {
    const cells = [['a'], ['a', 'b'], ['b', 'c'], ['d'], ['e'], ['f'], ['g'], ['h'], ['i']];
    expect(fillBoard(cells)).toEqual(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i']);
    expect(fillBoard([['a'], ['a', 'b'], ['b'], ...cells.slice(3)])).toBeNull();
    expect(fillBoard([[], ...cells.slice(1)])).toBeNull();
  });

  it('brings 501 down to zero, or says it cannot', () => {
    const values = [180, 170, 160, 3, 2, 60, 41];
    const way = dartsToZero(values)!;
    const thrown = way.reduce((n, i) => n + values[i]!, 0);
    expect(new Set(way).size).toBe(way.length);
    expect(thrown).toBeGreaterThanOrEqual(501);
    expect(thrown).toBeLessThanOrEqual(511);
    expect(dartsToZero([1, 2, 3])).toBeNull();
  });
});

describe('one footballer in two games', () => {
  const clubs = new Map([['vorda', new Set(['p1', 'p2', 'p9'])], ['norland', new Set(['p1', 'p3', 'p9'])]]);
  const fame = new Map([['p1', 60], ['p2', 60], ['p3', 20], ['p4', 90], ['p9', 5]]);
  const of = (accepted: string[], b = 'norland') => disagreements({ id: 'x', a: 'vorda', b, accepted }, clubs, fame);

  it('says who stands on one list only', () => {
    expect(of(['p1'])).toEqual([]);
    expect(of(['p2'])).toEqual([{ pid: 'p2', pair: 'x', how: 'only here' }, { pid: 'p1', pair: 'x', how: 'only there' }]);
    expect(of(['p2'], 'nowhere')).toBeNull();
    expect([clubKey('club:vorda'), clubKey('club-vorda'), clubKey('vorda')]).toEqual(['vorda', 'vorda', 'vorda']);
  });

  it('leaves out who is little known, and who has another record in the other game', () => {
    expect(of(['p1', 'p3'])).toEqual([]);
    expect(of(['p1', 'p4'])).toEqual([]);
  });

  it('names whom a pair accepts from a women\'s side', () => {
    const pair = { a: { label: { en: 'Vorda' } }, b: { label: { en: 'Norland' } }, accepted: ['p1', 'w1', 'w2'] } as unknown as Parameters<typeof fromWomensSide>[0];
    expect(fromWomensSide(pair, new Set(['w1', 'w2', 'w3']), new Map([['w1', 'Ada Vell']]))).toEqual(['Vorda and Norland: Ada Vell', 'Vorda and Norland: w2']);
    expect(fromWomensSide(pair, new Set(), new Map())).toEqual([]);
  });
});

describe('a question of the Monday show that nobody types', () => {
  const two = (text: string) => ({ en: text, ka: 'მთვარის თასი' });
  const options = [{ id: 'a', text: two('Norland') }, { id: 'b', text: two('Vorda') }];
  const items = [{ id: 'x', label: two('First moon cup') }, { id: 'y', label: two('Second moon cup') }];
  it('is right as the show stores it', () => {
    expect(showQuestionFault('mcq', { prompt: two('Who won?'), options }, { correct_id: 'b' })).toBeNull();
    expect(showQuestionFault('true_false', { prompt: two('Norland won.') }, { correct_id: 'false' })).toBeNull();
    expect(showQuestionFault('put_in_order', { prompt: two('Order them'), items }, { order: ['y', 'x'] })).toBeNull();
    expect(showQuestionFault('higher_lower', { stat_label: two('Goals'), left_name: two('Oro'), right_name: two('Ivo') }, { left_value: 3, right_value: 0 })).toBeNull();
  });
  it('says what is wrong with it', () => {
    expect(showQuestionFault('mcq', { prompt: two('Who won?'), options }, { correct_id: 'c' })).toMatch(/none of the options/);
    expect(showQuestionFault('money_drop', { prompt: { en: 'Who won?' }, options }, { correct_id: 'a' })).toMatch(/Georgian/);
    expect(showQuestionFault('true_false', { prompt: two('Norland won.') }, { correct_id: null })).toMatch(/neither/);
    expect(showQuestionFault('put_in_order', { prompt: two('Order them'), items }, { order: ['x', 'x'] })).toMatch(/order/);
    expect(showQuestionFault('moon_round', { prompt: two('Jump') }, {})).toMatch(/does not know/);
  });
});

describe('the days a player will meet', () => {
  const window = { today: '2026-01-02', until: '2026-01-05' };
  it('sees a hole on every day of the window, the last one too', () => {
    expect(daysToPlay(['2026-01-02', '2026-01-04', '2026-02-01'], window)).toEqual(['2026-01-02', '2026-01-03', '2026-01-04', '2026-01-05']);
    expect(daysToPlay(['2026-01-02', '2026-01-03', '2026-01-04'], window)).toEqual(['2026-01-02', '2026-01-03', '2026-01-04']);
    expect(daysToPlay([], window)).toEqual(['2026-01-02', '2026-01-03']);
    expect(daysToPlay(['2026-01-04'], window, '2026-01-04')).toEqual(['2026-01-04', '2026-01-05']);
  });
});

describe('the days of its own that a country has', () => {
  it('are played beside the world\'s, with the country\'s own days around them, and a day without one is no hole', async () => {
    const day = (contentVersion: number) => ({ contentVersion });
    const abroad = ofCountries({ refresh: vi.fn(), stored: async () => new Map([['tr', { all: new Map([['2026-01-02', day(7)], ['2026-01-04', day(8)], ['2026-01-09', day(9)]]), open: new Set(['2026-01-04', '2026-01-09']) }]]) });
    const met: string[] = [];
    const player = dailyPlayer({
      id: 'moon-ball', name: 'Moon ball', covers: [], stat: 'x', refresh: () => undefined, days: async () => new Map([['2026-01-02', day(1)], ['2026-01-03', day(1)]]), countries: { ...abroad, of: abroad.from },
      play: async (content, sheet, { days }) => { met.push(`${content.day} ${content.contentVersion} of ${[...(await days()).keys()].length}`); sheet.ok(); },
    });
    const out = await playAll([player], contextFor(new Date('2026-01-02T12:00:00Z'), { days: 3 }));
    expect(out.lines.map((l) => `${l.day} ${l.unit}`)).toEqual(['2026-01-02 day', '2026-01-03 day', '2026-01-04 day of tr']);
    expect([met, out.faults]).toEqual([['2026-01-02 1 of 2', '2026-01-03 1 of 2', '2026-01-04 8 of 3'], []]);
  });
});

describe('a run', () => {
  const ctx = contextFor(new Date('2026-01-02T12:00:00Z'), { days: 3 });
  const game = (play: (sheet: InstanceType<typeof Sheet>) => Promise<void>, refresh = vi.fn()): GamePlayer => ({ id: 'moon-ball', name: 'Moon ball', covers: [], refresh, units: async () => [{ day: '2026-01-02', id: 'day', play }] });

  it('believes a fault only when it is there twice, on content read again', async () => {
    let n = 0;
    const refresh = vi.fn();
    const flaky = await playAll([game(async (sheet) => { n += 1; sheet.check(n > 1, 'missing', 'the day', 'not there'); }, refresh)], ctx);
    expect([flaky.faults.length, flaky.once.length, refresh.mock.calls.length]).toEqual([0, 1, 1]);
    const real = await playAll([game(async (sheet) => { sheet.check(false, 'missing', 'the day', 'not there'); })], ctx);
    expect(real.faults).toHaveLength(1);
  });

  it('a try that falls over takes no fault away: a third one decides', async () => {
    const tries = (...each: Array<'fault' | 'right' | 'crash'>) => { let n = 0; return playAll([game(async (sheet) => {
      const what = each[n]!; n += 1;
      if (what === 'crash') throw new Error('timeout');
      sheet.check(what === 'right', 'refused', 'round 1', 'typed');
    })], ctx); };
    const real = await tries('crash', 'fault', 'fault');
    expect([kinds(real.faults), kinds(real.once), real.lines[0]!.played]).toEqual([['refused'], ['broken'], 1]);
    expect(kinds((await tries('fault', 'crash', 'fault')).faults)).toEqual(['refused']);
    expect(kinds((await tries('crash', 'right', 'right')).faults)).toEqual([]);
    const twice = await tries('fault', 'crash', 'crash');
    expect([kinds(twice.faults), kinds(twice.once)]).toEqual([['broken'], ['refused']]);
  });

  it('counts the day that opens next, says what went wrong once, and knows the day although its first part does not', async () => {
    const out = await playAll([game(async (sheet) => { sheet.check(false, 'missing', 'the day', 'not there'); })], ctx);
    const on = (day: string) => ({ ...out.faults[0]!, day });
    const says = report({ ...out, faults: [on('2026-01-02'), on('2026-01-03'), on('2026-01-04')], once: [on('2026-01-05')] }).says;
    expect(says).toBe('3 faults in 1 game, 2 of them players can meet today or tomorrow: Moon ball 3. 1 went wrong in one try only.');
    const none = { games: [], done: false, outcome: { today: '', until: '', lines: [], faults: [], known: [], once: [] } };
    expect(together([none, { games: [], done: true, outcome: out }]).outcome.today).toBe('2026-01-02');
  });

  it('a game that falls over, or cannot even say what it has, is a fault and stops nothing', async () => {
    const out = await playAll([
      { id: 'a', name: 'A', covers: [], units: () => Promise.reject(new Error('no table')) },
      game(async () => { throw new Error('it fell over'); }), { ...game(async (sheet) => sheet.ok()), id: 'c' },
    ], ctx);
    expect(out.faults.map((f) => `${f.game} ${f.kind}`)).toEqual(['a broken', 'moon-ball broken']);
    expect(out.lines).toHaveLength(3);
  });

  it('a game whose days could not be read once is read again and is no fault', async () => {
    let n = 0;
    const slow: GamePlayer = { ...game(async (sheet) => sheet.ok()), units: async () => { n += 1; if (n === 1) throw new Error('too slow'); return [{ day: '2026-01-02', id: 'day', play: async (sheet) => sheet.ok() }]; } };
    const out = await playAll([slow], ctx);
    expect([out.faults.length, out.once.length, out.lines.length]).toEqual([0, 0, 1]);
  });

  it('a known case is quiet until its last day, and only with a reason', async () => {
    const play = [game(async (sheet) => { sheet.check(false, 'refused', 'round 1: Oro Tan, surname', 'typed'); })];
    const known = (over: object) => [{ game: 'moon-ball', piece: 'Oro Tan', reason: 'two men of that name', until: '2026-01-02', ...over }];
    expect((await playAll(play, ctx, { known: known({}) })).faults).toHaveLength(0);
    expect((await playAll(play, ctx, { known: known({ until: '2026-01-01' }) })).faults).toHaveLength(1);
    expect((await playAll(play, ctx, { known: known({ reason: ' ' }) })).faults).toHaveLength(1);
    expect((await playAll(play, ctx, { known: known({ piece: 'Ivo Lund' }) })).faults).toHaveLength(1);
  });

  it('a known case can hold for one unit only, and ends at a moment without anybody touching the list', () => {
    const fault = { game: 'moon-ball', day: null, unit: 'attic', kind: 'missing', piece: 'the match', detail: '' } as const;
    const known = [{ game: 'moon-ball', unit: 'attic', reason: 'not open yet', until: '2026-01-02T12:00+04:00' }];
    const at = (time: string, over: object = {}, list = known) => isKnown(list, { ...fault, ...over }, '2026-01-02', new Date(time));
    expect(at('2026-01-02T07:59:00Z')).toBe(true);
    expect(at('2026-01-02T08:00:00Z')).toBe(false);
    expect(at('2026-01-02T07:59:00Z', { unit: 'cellar' })).toBe(false);
    expect(at('2026-01-02T07:59:00Z', {}, [{ ...known[0]!, until: '2026-01-02Tnoon' }])).toBe(false);
  });

  it('the report has a line for every day, every fault, and what the online games can deal', async () => {
    const out = await playAll([game(async (sheet) => {
      sheet.stock = { items: 70, dealable: 51, onPurpose: 0, untried: 0, tries: 1000, failed: 147 };
      sheet.check(false, 'missing', 'matches that cannot start', '147 of 1000');
    })], ctx);
    const { text, says } = report(out, new Date('2026-01-02T05:00:00Z'));
    expect(text).toContain('| Moon ball | 2026-01-02 | 1 | 0 | 1 | 0 |');
    expect(text).toContain('| day | 70 | 51 | 0 | 147 of 1000 |');
    expect(text).toContain('matches that cannot start');
    expect(says).toBe('1 fault in 1 game, 1 of them players can meet today or tomorrow: Moon ball 1.');
  });

  it('the morning page: one line when all is well, else what broke and the one thing to do', async () => {
    const { morning } = await import('../../src/modules/daily-player/daily-player.morning.js');
    const now = new Date('2026-01-02T03:00:00Z');
    const speaks = game(async (sheet) => { for (const l of sheet.playing(LOCALES)) { void l; sheet.ok(); } });
    const mute: GamePlayer = { ...game(async (sheet) => { checkTexts(sheet, 'title', Object.fromEntries(LOCALES.map((l) => [l, 'Oro']))); }), id: 'sun', name: 'Sun run' };
    const fine = await playAll([speaks, mute], ctx);
    expect(morning(fine, now)).toBe('2 January: all is well. 2 games were played, 1 of them in all 12 languages. Nothing to do.\n');

    const late = (day: string | null, name: string) => ({ game: 'sun', day, unit: 'day', kind: 'refused' as const, piece: name, detail: 'typed it' });
    const text = { game: 'moon-ball', day: '2026-01-02', unit: 'day', kind: 'text_missing' as const, piece: 'title', detail: '"Oro"', locales: ['ka', 'el'] };
    const page = morning({ ...fine, faults: [late('2026-01-09', 'Ivo Lund'), late('2026-01-08', 'Oro Tan'), text] }, now, ['Star spin (online)']);
    expect(page).toContain('**2 things to do**, 1 of them is for today or tomorrow.');
    expect(page).toContain('1. **Moon ball: a text is missing.**\n   - 2 January, "Oro" in Georgian and Greek. (title)\n   - **To do:** Write the text in Georgian and Greek.');
    expect(page).toContain('2. **Sun run: a right answer was refused, 2 times.**\n   - 8 January, Oro Tan. Typed it.\n   - 9 January, Ivo Lund.');
    const twice = { ...text, day: null, piece: 'the el board', detail: '9 of 9 (en 4, ka 5)', locales: undefined };
    expect(morning({ ...fine, faults: [twice, { ...twice, unit: 'other' }] }, now)).toContain('a text is missing.**\n   - The Greek board. 9 of 9.\n   - **To do:**');
    expect(page).toContain('Star spin.');
    expect(page).toContain('**Played in all 12 languages:** Moon ball.');
    expect(morning(fine, now, ['Star spin'])).not.toContain('all is well');
    expect(morning({ ...fine, lines: [] }, now)).not.toContain('all is well');
  });

  it('what nobody has decided yet has a group of its own on the page and is no fault', async () => {
    const { morning } = await import('../../src/modules/daily-player/daily-player.morning.js');
    const now = new Date('2026-01-02T03:00:00Z');
    const told = (day: string | null, ...names: string[]) => ({ day, id: 'pairs', play: async (sheet: InstanceType<typeof Sheet>) => { sheet.ok(); for (const n of names) sheet.undecided.add(n); } });
    const pairs: GamePlayer = { id: 'pairs', name: 'Pairs', covers: [], units: async () => [told('2026-01-04', 'Vorda and Norland: Ada Vell'), told(null, 'Vorda and Oro: Ada Vell', 'Oro and Norland: Una Tarn')] };
    const outcome = await playAll([pairs], ctx);
    expect([outcome.faults, outcome.once, outcome.known]).toEqual([[], [], []]);
    const group = "## Women's side\n\nPlayed for Both accepts these footballers under the men's club name. No fault, nothing to do: whether they count there is not decided yet.\n\n- 4 January, Vorda and Norland: Ada Vell.\n- Friends and online: 2 more, named in the full report.\n";
    expect(morning(outcome, now)).toBe(`2 January: all is well. 1 games were played, 0 of them in all 12 languages. Nothing to do.\n\n${group}`);
    const page = morning({ ...outcome, faults: [{ game: 'pairs', day: '2026-01-02', unit: 'pairs', kind: 'broken', piece: 'the game', detail: 'x' }] }, now);
    expect(page).toContain('**One thing to do**');
    expect(page).toContain(`${group}\n## What was played`);
    expect(report(outcome, now).text).toContain("(3)\n\n- 2026-01-04: Vorda and Norland: Ada Vell\n- pairs: Vorda and Oro: Ada Vell");
    expect(report(outcome, now).says).toContain('Nothing wrong');
  });

  it('a part that was stopped is named with its games, and never counts as without faults', async () => {
    const right = (id: string, name: string): GamePlayer => ({ id, name, covers: [], units: async () => [{ day: '2026-01-02', id: 'day', play: async (sheet) => sheet.ok() }] });
    const [a, b, c, d] = ['A', 'B', 'C', 'D'].map((n) => right(n.toLowerCase(), n)) as [GamePlayer, GamePlayer, GamePlayer, GamePlayer];
    const whole = { games: [a], done: true, outcome: await playAll([a], ctx) };
    const all = together([whole, { games: [b], done: true, outcome: await playAll([b], ctx) }]);
    expect([all.missing, report(all.outcome, undefined, all.missing).says]).toEqual([[], 'Played 2 games (2 answers and texts). Nothing wrong.']);
    const half = together([whole, { games: [b, c, d], done: false, outcome: await playAll([b, c], ctx) }]);
    expect(half.missing).toEqual(['C', 'D']);
    expect(report(half.outcome, undefined, half.missing).says).toBe('Not finished: C, D not played to the end. Played 3 games (3 answers and texts). Nothing else wrong.');
    expect(together([whole, { games: [c, d], done: false, outcome: { ...whole.outcome, lines: [] } }]).missing).toEqual(['C', 'D']);
  });

  it('picks the same pieces for the same day', () => {
    const pick = (seed: string) => pickSome([1, 2, 3, 4, 5, 6, 7, 8], 3, randomOf(seed));
    expect(pick('2026-01-02|moon')).toEqual(pick('2026-01-02|moon'));
    expect(LOCALES).toHaveLength(12);
  });
});

describe('runs kept in memory', () => {
  it('keeps a state as the database would, one run a player and day', async () => {
    const runs = new MemoryRuns('2026-01-02', async () => 3, 'lives');
    const repo = runs.repo as unknown as Record<string, (...args: unknown[]) => Promise<Record<string, unknown> | null>>;
    const row = await repo.insertRun!(null, { id: 'r1', day: '2026-01-02', ranked: true, contentVersion: 3, state: { at: undefined, n: 1 } });
    expect(row).toMatchObject({ state: { n: 1 }, state_version: 0, done: false, closed: false });
    expect(await repo.insertRun!(null, { id: 'r2', day: '2026-01-02', ranked: true, contentVersion: 3, state: {} })).toBeNull();
    await repo.saveState!(null, 'r1', { state: { n: 2 }, stateVersion: 1, contentVersion: 3, completion: { score: 7, lives: 2 } });
    expect(await repo.getRun!(runs.member, '2026-01-02')).toMatchObject({ state: { n: 2 }, done: true, score: 7, lives: 2 });
  });
});

describe('the cards of the Play page', () => {
  const files = (daily: string) => async (url: string) => url.endsWith('season3Cards.ts') ? 'export const ONLINE_MODE_SLUG: Record<OnlineModeId, string> = {\n  ranked: "match",\n  grid: "moon-grid",\n};'
    : url.endsWith('useSeason3Cards.ts') ? 'const pages: PageCardInput[] = ON ? [\n ...(isOn("a") ? [{ slug: "moon-treble", title: t("x"), href: "/a" }] : []),\n ...(B ? [{ slug: "moon-chess", href: "/b" }] : []),\n ] : [];\n const x = { slug: "other" };' : daily;

  it('reads them from the three files of the web', async () => {
    expect(await playPageCards(files('export const DAILY_CHALLENGE_SLUGS = [\n  "moon-shot",\n  // "old-game",\n  "match",\n];\nconst B = [\n "no" ];'))).toEqual(['match', 'moon-grid', 'moon-treble', 'moon-chess', 'moon-shot']);
  });

  it('fails loudly when a file is written in another way', async () => {
    await expect(playPageCards(files('export const DAILY = daily();'))).rejects.toThrow('No game cards found');
  });
});
