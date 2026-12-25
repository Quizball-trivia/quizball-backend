import { describe, expect, it } from 'vitest';
import { askHours, beatsDue, confirmed, dayOf, moveKey, newsAnswerSchema, playedAnswerSchema, readerDue, readFrom, sameMove, seasonOf, signsFor, takeIn, windowOpen, type FoundMove, type NewsRow, type Reading, type Source } from '../../src/modules/harness/harness.transfer-scout.rules.js';

// Invented footballers and clubs only: this repository is public.
/** By the clock in Tbilisi. */
const at = (day: string, time = '12:00') => new Date(`${day}T${time}:00+04:00`);
const page = (site: string, official = false, counts = true): Source => ({ site, url: `https://${site}/a`, official, counts });
const found = (over: Partial<FoundMove> = {}): FoundMove => ({ name: 'Ollo Brindle', born: null, from: 'Quillby', fromIn: '', to: 'Mossford City', toIn: '', kind: 'move', day: '2099-01-03', sources: [page('moon.test')], ...over });
const row = (over: Partial<NewsRow> = {}): NewsRow => ({ id: 'r1', key: 'k', name: 'Ollo Brindle', born: null, from_club: 'Quillby', from_country: '', to_club: 'Mossford City', to_country: '', kind: 'move', day: '2099-01-03', sources: [page('moon.test')], state: 'one_site', first_seen: at('2099-01-03'), ...over });

describe('when it reads', () => {
  it('knows the season and the windows by the clock in Tbilisi', () => {
    expect(['2099-06-30', '2099-07-01', '2100-01-05'].map((d) => seasonOf(at(d)))).toEqual([2098, 2099, 2099]);
    // Who signs in June plays for the club from the next season on.
    expect(['2099-05-31', '2099-06-01', '2100-01-05'].map((d) => signsFor(at(d)))).toEqual([2098, 2099, 2099]);
    expect(dayOf(new Date('2099-01-03T21:00:00Z'))).toBe('2099-01-04');
    expect(['2098-12-19', '2098-12-20', '2099-02-10', '2099-02-11', '2099-06-01', '2099-09-16'].map((d) => windowOpen(at(d)))).toEqual([false, true, true, false, true, false]);
  });

  it('each group of sites as often as asked, never at night, and twice a day at most between windows', () => {
    const all = (when: Date, today = 1) => new Map(['england', 'south', 'north', 'world'].map((b) => [b, { at: when, today }]));
    expect(beatsDue(new Map(), 5, at('2099-01-03'))).toHaveLength(4);
    expect(beatsDue(new Map(), 5, at('2099-01-03', '06:59'))).toEqual([]);
    expect(beatsDue(new Map(), 0, at('2099-01-03'))).toEqual([]);
    expect(beatsDue(all(at('2099-01-03', '12:00')), 5, at('2099-01-03', '14:30'))).toEqual([]);
    expect(beatsDue(all(at('2099-01-03', '12:00')), 5, at('2099-01-03', '15:00'))).toHaveLength(4);
    expect(beatsDue(all(at('2099-03-03', '12:00')), 5, at('2099-03-03', '15:00'))).toEqual([]);
    expect(beatsDue(new Map([...all(at('2099-01-03')), ['south', { at: at('2099-01-02'), today: 0 }]]), 5, at('2099-01-03', '13:00'))).toEqual(['south']);
    // Asked for five times a day it reads five times, however the hours fall.
    expect(beatsDue(all(at('2099-01-03', '18:00'), 5), 5, at('2099-01-03', '23:00'))).toEqual([]);
  });

  it('reads on from two days before the last time, and never further back than ten', () => {
    expect(readFrom(undefined, at('2099-01-20'))).toBe('2099-01-10');
    expect(readFrom(at('2099-01-19'), at('2099-01-20'))).toBe('2099-01-17');
    expect(readFrom(at('2098-11-01'), at('2099-01-20'))).toBe('2099-01-10');
  });

  it('asks who has played between two and seven at night, and not before the leagues play', () => {
    expect(['2099-06-04', '2099-06-05', '2099-08-09', '2099-08-10'].map((d) => askHours(at(d, '03:00')))).toEqual([true, false, false, true]);
    expect(['01:59', '02:00', '06:59', '07:00', '14:00'].map((t) => askHours(at('2099-01-03', t)))).toEqual([false, true, true, false, false]);
  });
});

describe('what counts as one move, and as confirmed', () => {
  const told = (over: Partial<FoundMove> = {}) => found(over);
  it('one name written two ways to one club is one move', () => {
    expect(sameMove(told(), told({ name: 'Óllo Brindle', to: 'FC Mossford City' }))).toBe('same');
    for (const over of [{ name: 'O. Brindle' }, { name: 'Brindle' }, { name: 'Oll Brindle' }, { to: 'Mossford' }, { name: 'O. Brindle', to: 'Mossford', from: '' }, { to: 'Mossford', from: 'FC Quillby' }]) expect([over, sameMove(told(), told(over))]).toEqual([over, 'like']);
    expect(sameMove(told({ name: 'Ollo Jr' }), told({ name: 'Ollo' }))).toBe('same');
    // The reports disagree about the club he left only: the whole name and the whole club are enough.
    expect(sameMove(told(), told({ from: 'Ashdown' }))).toBe('same');
  });

  it('another man, another club of the town, of the name or of the same first word is another move', () => {
    for (const over of [
      { name: 'Orin Brindle' }, { name: 'Pell Brindle' }, { name: 'Ollo Jr' }, { to: 'Mossford United' }, { to: 'Quillby City' }, { to: 'Mossford', from: 'Ashdown' }, { name: 'O. Brindle', from: 'Ashdown' },
    ]) expect([over, sameMove(told(), told(over))]).toEqual([over, null]);
    const club = (to: string, toIn = '') => told({ to, toIn });
    // Real clubs, no footballers: the pairs that were taken for one club.
    for (const [a, b] of [['Real Madrid', 'Atlético Madrid'], ['Al-Nassr', 'Al-Hilal'], ['Inter Milan', 'Inter Miami'], ['Paris Saint-Germain', 'Paris FC'], ['AC Milan', 'Inter Milan'], ['Dundee', 'Dundee United'], ['Boca Juniors', 'Argentinos Juniors'], ['Club Brugge', 'Cercle Brugge'], ['Paris SG', 'Paris FC']] as const) expect([a, b, sameMove(club(a), club(b))]).toEqual([a, b, null]);
    expect(sameMove(club('Nacional', 'Uruguay'), club('Nacional', 'Portugal'))).toBeNull();
    expect(sameMove(club('Nacional', 'USA'), club('Nacional', 'United States'))).toBe('same');
    for (const [a, b] of [['Monaco', 'France'], ['Wales', 'England'], ['Canada', 'USA'], ['Republic of Ireland', 'Ireland']] as const) expect([a, sameMove(club('Mossford', a), club('Mossford', b))]).toEqual([a, 'same']);
    expect(sameMove(told({ born: 2070 }), told({ born: 2079 }))).toBeNull();
    // All its words are shared by many clubs: they are all it has.
    expect(sameMove(club('Real Sporting'), club('Real Sporting'))).toBe('same');
    expect(moveKey('Óllo  Brindle', 'Mossford City FC', 'Quillia', at('2099-01-03'))).toBe('2098|ollo brindle|mossford city|quillia');
  });

  it('a short name that fits two men belongs to neither', () => {
    const now = at('2099-01-04');
    const [a, b] = [row({ id: 'a', key: 'a' }), row({ id: 'b', key: 'b', name: 'Orin Brindle' })];
    expect(takeIn([a, b], [found({ name: 'O. Brindle', sources: [page('star.test')] })], now)).toMatchObject([{ id: null, name: 'O. Brindle', confirmed: false }]);
    expect(takeIn([a, b], [found({ name: 'Orin Brindle', sources: [page('star.test')] })], now)).toMatchObject([{ id: 'b', confirmed: true }]);
  });

  it('two men of one name who go to one club are two moves, and neither is written over the other', () => {
    const now = at('2099-01-04');
    const key = moveKey('Ollo Brindle', 'Mossford City', 'Quillia', now);
    const [first] = [row({ id: 'a', key, name: 'Ollo Brindle', born: 2070, state: 'confirmed' })];
    const [other] = takeIn([first], [found({ name: 'Ollo Brindle', to: 'Mossford City', toIn: 'Quillia', born: 2079 })], now);
    expect(other).toMatchObject({ id: null, born: 2079, confirmed: false });
    expect(other!.key).not.toBe(key);
  });

  it('a club says so itself, or two sites do', () => {
    expect(confirmed([page('moon.test')])).toBe(false);
    expect(confirmed([page('moon.test'), { ...page('moon.test'), url: 'https://moon.test/b' }])).toBe(false);
    expect(confirmed([page('moon.test'), page('star.test')])).toBe(true);
    // A site nobody knows is shown, but is no second voice.
    expect(confirmed([page('moon.test'), page('blog.test', false, false)])).toBe(false);
    expect(confirmed([page('mossford.test', true)])).toBe(true);
  });

  it('a second site confirms what one said, in one round or in the next', () => {
    const now = at('2099-01-04');
    expect(takeIn([], [found(), found({ name: 'O. Brindle', to: 'Mossford', toIn: 'Quillia', sources: [page('star.test')] })], now)).toMatchObject([{ id: null, name: 'Ollo Brindle', to: 'Mossford City', confirmed: true, wasConfirmed: false, sources: [{ site: 'moon.test' }, { site: 'star.test' }] }]);
    expect(takeIn([row()], [found({ sources: [page('star.test')] })], now)).toMatchObject([{ id: 'r1', key: 'k', confirmed: true, wasConfirmed: false }]);
    expect(takeIn([row()], [found()], now)).toMatchObject([{ id: 'r1', confirmed: false }]);
    // Confirmed stays confirmed, and the day the first report gave stays too.
    expect(takeIn([row({ state: 'confirmed' })], [found({ day: '2099-01-01' })], now)).toMatchObject([{ confirmed: true, wasConfirmed: true, day: '2099-01-03' }]);
    // The day a contract starts is not the day of the news.
    expect(takeIn([], [found({ day: '2099-07-01' })], now)[0]!.day).toBeNull();
    // An old page is no news, and a later word of the club itself on the same site counts.
    expect(takeIn([], [found({ day: '2098-11-01' })], now)).toEqual([]);
    expect(takeIn([row()], [found({ sources: [page('moon.test', true)] })], now)).toMatchObject([{ id: 'r1', confirmed: true, sources: [{ official: true }] }]);
  });

  it('one badly formed move never costs the others', () => {
    const read = newsAnswerSchema.parse({ moves: [found(), { ...found(), to: '' }, { ...found(), sources: [] }, { ...found(), day: 'soon' }, 7], unproven: 2 });
    expect(read.moves.map((m) => m.day)).toEqual(['2099-01-03', null]);
    expect(newsAnswerSchema.safeParse({ moves: 'none' }).success).toBe(false);
    expect(playedAnswerSchema.parse({ answers: [{ id: 'moon-1', played: 'yes', league: 'no', match: 'Cup', url: 'https://moon.test' }, { id: 'moon-2', played: 'maybe', league: 'no' }] }).answers).toHaveLength(1);
  });
});

describe('who is looked up', () => {
  const said = (played: Reading['played'], when: Date): Reading => ({ played, model: 'm', at: when });
  const now = at('2099-01-10', '03:00');
  it('a second reader only after a yes; a no is asked again after four days', () => {
    expect(readerDue(null, null, now)).toBe('first');
    expect(readerDue(said('no', at('2099-01-08')), null, now)).toBeNull();
    expect(readerDue(said('unsure', at('2099-01-05')), null, now)).toBe('first');
    expect(readerDue(said('yes', at('2099-01-10')), null, now)).toBe('second');
    expect(readerDue(said('yes', at('2099-01-01')), said('yes', at('2099-01-01')), now)).toBeNull();
    expect(readerDue(said('yes', at('2099-01-01')), said('no', at('2099-01-08')), now)).toBeNull();
    expect(readerDue(said('yes', at('2099-01-01')), said('no', at('2099-01-02')), now)).toBe('second');
  });
});
