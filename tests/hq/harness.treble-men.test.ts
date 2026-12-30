import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';
import '../setup.js';

/** The second half is opt-in, real PostgreSQL with every migration: TREBLE_TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/quizball_room_test_treblehq */
const db = vi.hoisted(() => ({ sql: null as unknown as ReturnType<typeof postgres> }));
vi.mock('../../src/db/index.js', () => ({ get sql() { return db.sql; } }));
const url = process.env.TREBLE_TEST_DATABASE_URL;
if (url && !/^postgresql:\/\/[^@]+@127\.0\.0\.1:5432\/quizball_room_test_[a-z0-9_]+$/.test(url)) throw new Error('Isolated local test database required');

const { checkRosterClubs, compareClubs, menState, menTroubles, MOST_NEW, movedPlayers, sameClub, sameList, TREBLE_CLUB_ALIASES, unplacedRosterClubs } = await import('../../src/modules/harness/harness.treble-men.rules.js');
const { trebleMen, listOf } = await import('../../src/modules/harness/harness.treble-men.js');
const { leaderboardClubs } = await import('../../src/modules/leaderboards/leaderboard-clubs.js');
const { SHELVES } = await import('../../src/modules/harness/harness.game-shelves.js');
const { LIVE } = await import('../../src/modules/harness/harness.quality.js');
const { ROOM_LOCALES } = await import('../../src/modules/room/room.types.js');

// Invented footballers and clubs only: this repository is public.
const LEAGUES = ['ENG', 'ESP', 'ITA', 'GER', 'FRA', 'BRA', 'ARG', 'SAU', 'LEG'];
const every = (s: string) => Object.fromEntries(ROOM_LOCALES.map((l) => [l, `${s} ${l}`]));
const roster = () => ({
  leagues: LEAGUES.map((id) => ({ id, name: every(`League ${id}`), short: id })),
  players: LEAGUES.flatMap((league) => Array.from({ length: 6 }, (_, i) => ({ id: `${league}-${i}`, name: `Vento ${league} ${i}`, club: `Mossford ${league} ${i % 3}`, league, points: 10 - i }))),
});
type List = ReturnType<typeof roster>;
/** The man in this place is another one now. */
const swap = (list: List, id: string, name: string, club = 'Grana'): List => ({ ...list, players: list.players.map((p) => (p.id === id ? { ...p, name, club } : p)) });
const why = (list: List, ...ids: string[]) => ids.map((id) => ({ id, was: list.players.find((p) => p.id === id)!.name, why: 'He joined Velmar in the summer' }));

describe('a new list of footballers', () => {
  const now = roster();
  it('may change a man for another one of the same league', () => {
    const next = swap(now, 'FRA-5', 'Lio Quarn');
    expect(menTroubles(next, now, why(now, 'FRA-5'))).toEqual([]);
    expect(menTroubles(now, now)).toEqual([]);
    expect(menTroubles(now, null)).toEqual([]);
  });

  it('keeps each league’s points, though two men may change theirs', () => {
    const points = (id: string, n: number) => ({ ...now, players: now.players.map((p) => (p.id === id ? { ...p, points: n } : p)) });
    expect(menTroubles(points('ESP-0', 12), now)).toEqual([expect.stringMatching(/^League ESP en would have other points than now \(5,6,7,8,9,12 instead of 5,6,7,8,9,10\)$/)]);
    const traded = { ...now, players: now.players.map((p) => (p.id === 'ESP-0' ? { ...p, points: 9 } : p.id === 'ESP-1' ? { ...p, points: 10 } : p)) };
    expect(menTroubles(traded, now)).toEqual([]);
  });

  it('is refused with a sentence for each fault', () => {
    const says = (next: List, changes: ReturnType<typeof why> = []) => menTroubles(next, now, changes).join('. ');
    expect(says({ ...now, players: now.players.filter((p) => p.league !== 'SAU') })).toContain('A league square has no footballers');
    const { ar: _gone, ...eleven } = every('League ITA');
    expect(says({ ...now, leagues: now.leagues.map((l) => (l.id === 'ITA' ? { ...l, name: eleven } : l)) } as List)).toBe('League ITA en has no name in: ar');
    expect(says(swap(now, 'FRA-5', 'Vénto ENG 0'), why(now, 'FRA-5'))).toContain('Vénto ENG 0 is in the list twice');
    expect(says(swap(now, 'FRA-5', 'Lio Quarn', ' '), why(now, 'FRA-5'))).toContain('Lio Quarn has no club');
    expect(says(swap(now, 'FRA-5', 'Lio Quarn'))).toBe('Nobody says why Lio Quarn is new');
    expect(says(swap(now, 'FRA-5', 'Lio Quarn'), [{ ...why(now, 'FRA-5')[0]!, was: 'Vento FRA 1' }])).toContain('Vento FRA 5 had his place');
    const crowd = swap(swap(now, 'FRA-1', 'Lio Quarn', 'Mossford FRA 0'), 'FRA-2', 'Sel Orro', 'Mossford FRA 0');
    expect(says(crowd, why(now, 'FRA-1', 'FRA-2'))).toContain('Lio Quarn would be one of more than 3 of Mossford FRA 0');
    const ids = now.players.slice(0, MOST_NEW + 1).map((p) => p.id);
    expect(says(ids.reduce((l, id, i) => swap(l, id, `Quarn ${'abcdefghijkl'[i]}`, `Club ${i}`), now), why(now, ...ids))).toBe('11 men would be new at once, 10 are the most');
  });

  it('knows its own men again when the table has two clubs of that name', () => {
    const twins = new Map([['fc twinford', 'twinford-north'], ['sc twinford', 'twinford-south']]);
    const all = { ...now, players: now.players.map((p) => (p.league === 'ENG' && Number(p.id.split('-')[1]) < 3 ? { ...p, club: 'Twinford' } : p)) };
    expect(menTroubles(all, all, [], twins)).toEqual([]);
    const fourth = { ...all, players: all.players.map((p) => (p.id === 'ENG-3' ? { ...p, name: 'Lio Quarn', club: 'Twinford' } : p)) };
    expect(menTroubles(fourth, all, [{ id: 'ENG-3', was: 'Vento ENG 3', why: 'Joined Twinford' }], twins).join(' ')).toContain('more than 3 of Twinford');
  });

  it('is the same one when only its order differs', () => {
    expect(sameList({ ...now, players: [...now.players].reverse() }, now)).toBe(true);
    expect(sameList(swap(now, 'FRA-5', 'Lio Quarn'), now)).toBe(false);
  });

  it('may go in when every league was read and nothing in it looks wrong', () => {
    const good = LEAGUES.map((league) => ({ league, verdict: 'good' as const, doubt: '', why: '' }));
    expect(menState(now, good.slice(1), [])).toEqual({ state: 'reading', read: 8 });
    expect(menState(now, good, [])).toEqual({ state: 'good', read: 9 });
    expect(menState(now, [{ ...good[0]!, verdict: 'medium' }, ...good.slice(1)], [])).toEqual({ state: 'good', read: 9 });
    expect(menState(now, [{ ...good[0]!, doubt: 'He has stopped' }], [])).toEqual({ state: 'person', read: 1, says: 'League ENG en: He has stopped' });
    expect(menState(now, [{ ...good[0]!, verdict: 'bad' }, ...good.slice(1)], [])).toMatchObject({ state: 'person', read: 9 });
    expect(menState(now, good, ['LEG'])).toMatchObject({ state: 'person', says: 'League LEG en: the team called it bad' });
  });

  it('is no list when the game could not play it', () => {
    const row = { item_id: 'roster-2026-12-28', enabled: true, tags: ['roster'], payload: now, created_at: new Date(), updated_at: new Date() };
    expect(listOf(row)).toMatchObject({ id: 'roster-2026-12-28', on: true, waits: false, changes: [] });
    expect(listOf({ ...row, payload: { ...now, players: [] } })).toBeNull();
  });

  it('refuses an existing footballer who changes club without explanation, breaks club concentration, or exceeds MOST_NEW (BEFORE-ON)', () => {
    const movedOne = { ...now, players: now.players.map((p) => (p.id === 'ENG-0' ? { ...p, club: 'Velmar City' } : p)) };
    // Club change without explanation in changes is rejected just like a newcomer
    expect(menTroubles(movedOne, now, [])).toContain('Nobody says why Vento ENG 0 is new');
    // Club change WITH valid explanation passes
    expect(menTroubles(movedOne, now, [{ id: 'ENG-0', was: 'Vento ENG 0', why: 'Joined Velmar City' }])).toEqual([]);
    // Club change creating >3 of one club in one league is rejected
    const fourSameClub = {
      ...now,
      players: now.players.map((p) => (['ENG-0', 'ENG-1', 'ENG-2', 'ENG-3'].includes(p.id) ? { ...p, club: 'Mossford ENG 0' } : p)),
    };
    const explain = ['ENG-0', 'ENG-1', 'ENG-2', 'ENG-3'].map((id) => ({ id, was: now.players.find((p) => p.id === id)!.name, why: 'Moved club' }));
    expect(menTroubles(fourSameClub, now, explain).some((t) => t.includes('more than 3 of Mossford ENG 0'))).toBe(true);
    // >MOST_NEW existing men changing clubs at once is rejected
    const tooMany = {
      ...now,
      players: now.players.map((p, i) => (i < MOST_NEW + 1 ? { ...p, club: `NewClub ${i}` } : p)),
    };
    const manyExplain = now.players.slice(0, MOST_NEW + 1).map((p) => ({ id: p.id, was: p.name, why: 'Moved club' }));
    expect(menTroubles(tooMany, now, manyExplain)).toContain(`${MOST_NEW + 1} men would be new at once, ${MOST_NEW} are the most`);

    // Review example 1: 11 existing players changing from "Mossford" to "Mossford United" without explanations are rejected
    const baseMossford = {
      ...now,
      players: now.players.map((p, i) => (i < 11 ? { ...p, club: 'Mossford' } : p)),
    };
    const shiftedUnited = {
      ...baseMossford,
      players: baseMossford.players.map((p, i) => (i < 11 ? { ...p, club: 'Mossford United' } : p)),
    };
    const unitedTroubles = menTroubles(shiftedUnited, baseMossford, []);
    expect(unitedTroubles).toContain('11 men would be new at once, 10 are the most');
    expect(unitedTroubles.filter((t) => t.startsWith('Nobody says why '))).toHaveLength(11);

    // Review example 2: 4 newcomers joining one club under three "Mossford" labels and one "Mossford FC" label are rejected
    const fourMixedLabels = {
      ...now,
      players: now.players.map((p) => (
        p.id === 'ENG-0' ? { ...p, name: 'New One', club: 'Mossford' }
          : p.id === 'ENG-1' ? { ...p, name: 'New Two', club: 'Mossford' }
            : p.id === 'ENG-2' ? { ...p, name: 'New Three', club: 'Mossford' }
              : p.id === 'ENG-3' ? { ...p, name: 'New Four', club: 'Mossford FC' }
                : p
      )),
    };
    const fourExplain = ['ENG-0', 'ENG-1', 'ENG-2', 'ENG-3'].map((id) => ({ id, was: now.players.find((p) => p.id === id)!.name, why: 'Signed' }));
    expect(menTroubles(fourMixedLabels, now, fourExplain).some((t) => t.includes('more than 3 of Mossford'))).toBe(true);

    // Club id takes precedence when both sides provide it (catches same-name different-id change, and unites aliased labels under one id)
    const withId = {
      ...now,
      players: now.players.map((p) => (p.id === 'ENG-0' ? { ...p, club: 'Mossford', clubId: 'club-7' } : p)),
    };
    const diffIdSameName = {
      ...withId,
      players: withId.players.map((p) => (p.id === 'ENG-0' ? { ...p, club: 'Mossford', clubId: 'club-99' } : p)),
    };
    expect(menTroubles(diffIdSameName, withId, [])).toContain('Nobody says why Vento ENG 0 is new');
    const sameIdRenamed = {
      ...withId,
      players: withId.players.map((p) => (p.id === 'ENG-0' ? { ...p, club: 'Mossford Sporting', clubId: 'club-7' } : p)),
    };
    expect(menTroubles(sameIdRenamed, withId, [])).toEqual([]);

    // One club in a league with two different clubIds is refused (even with now === null)
    const twoIdsOneClub = {
      ...now,
      players: now.players.map((p) => (
        p.id === 'ENG-0' ? { ...p, club: 'Mossford', clubId: 'club-1' }
          : p.id === 'ENG-1' ? { ...p, club: 'Mossford FC', clubId: 'club-2' }
            : p
      )),
    };
    expect(menTroubles(twoIdsOneClub, null, [])).toContain('League ENG en: Mossford has more than one club id (club-1, club-2)');

    // GPT review reproduction: 4 newcomers at the same normalized club carrying 4 different clubIds are refused
    const fourDiffIds = {
      ...now,
      players: now.players.map((p) => (
        p.id === 'ENG-0' ? { ...p, name: 'New One', club: 'Mossford', clubId: 'id-a' }
          : p.id === 'ENG-1' ? { ...p, name: 'New Two', club: 'Mossford', clubId: 'id-b' }
            : p.id === 'ENG-2' ? { ...p, name: 'New Three', club: 'Mossford', clubId: 'id-c' }
              : p.id === 'ENG-3' ? { ...p, name: 'New Four', club: 'Mossford FC', clubId: 'id-d' }
                : p
      )),
    };
    expect(menTroubles(fourDiffIds, now, fourExplain)).toContain('League ENG en: Mossford has more than one club id (id-a, id-b, id-c, id-d)');
  });

  it('detects footballers on sale who changed club in January transfers and skips legends', () => {
    expect(sameClub('Mossford ENG 0', 'FC Mossford ENG 0')).toBe(true);
    expect(sameClub('Mossford', 'Mossford United')).toBe(false);
    expect(sameClub({ club: 'Mossford', clubId: 'c1' }, { club: 'Mossford Sporting', clubId: 'c1' })).toBe(true);
    expect(sameClub({ club: 'Mossford', clubId: 'c1' }, { club: 'Mossford', clubId: 'c2' })).toBe(false);
    expect(sameClub('Mossford ENG 0', 'Velmar City')).toBe(false);
    const transfers = [
      // Confirmed move on 2027-01-10: NOT stale on 2026-12-29, stale on 2027-01-10
      { name: 'Vento ENG 0', fromClub: 'Mossford ENG 0', toClub: 'Velmar City', day: '2027-01-10', dayKind: 'moved' as const, state: 'counted' as const, sentAt: '2026-12-29T08:00:00Z' },
      // Namesake moving between two UNRELATED clubs -> MUST NOT flag
      { name: 'Vento ENG 1', fromClub: 'Unrelated FC', toClub: 'Another Unrelated FC', day: '2027-01-10', dayKind: 'moved' as const, state: 'counted' as const, sentAt: '2027-01-10T08:00:00Z' },
      // Uncertain transfer state ('unsure') -> MUST NOT flag
      { name: 'Vento ENG 2', fromClub: 'Mossford ENG 2', toClub: 'Rumour FC', day: '2027-01-10', dayKind: 'moved' as const, state: 'unsure' as const, sentAt: '2027-01-10T08:00:00Z' },
      // Move strictly before rosterDay -> predates roster, MUST NOT flag
      { name: 'Vento ENG 3', fromClub: 'Mossford ENG 3', toClub: 'Old Move FC', day: '2026-08-01', dayKind: 'moved' as const, state: 'counted' as const, sentAt: '2026-08-02T08:00:00Z' },
      // News-only record (dayKind: 'news') -> NEVER overrules our list
      { name: 'Vento BRA 0', fromClub: 'Mossford BRA 0', toClub: 'Solana SC', day: '2027-01-05', dayKind: 'news' as const, state: 'waits' as const, sentAt: '2027-01-05T08:00:00Z' },
      // Active player transferred earlier and later confirmed at his listed club -> NOT stale
      { name: 'Vento ESP 0', fromClub: 'Old Club', toClub: 'Mossford ESP 0', day: '2027-01-05', dayKind: 'moved' as const, state: 'counted' as const, sentAt: '2027-01-06T08:00:00Z' },
      // Legend moved clubs historically -> legends square is skipped
      { name: 'Vento LEG 0', fromClub: 'Mossford LEG 0', toClub: 'Another Club', day: '2027-01-10', dayKind: 'moved' as const, state: 'counted' as const, sentAt: '2027-01-11T08:00:00Z' },
    ];
    const clubs = [
      // Active player retired in football_players (updated AFTER rosterDay)
      { name: 'Vento ITA 0', currentClub: null, activeStatus: 'retired', updatedAt: '2026-12-29T10:00:00Z' },
      // Active player at another club in football_players (updated AFTER rosterDay)
      { name: 'Vento GER 0', currentClub: 'Nordheim SC', activeStatus: 'active', updatedAt: '2026-12-29T10:00:00Z' },
      // Stale football_players rows updated before or on rosterDay -> must be ignored (silence)
      { name: 'Vento GER 1', currentClub: 'Nordheim SC', activeStatus: 'active', updatedAt: '2026-09-20T12:00:00Z' },
      { name: 'Vento GER 2', currentClub: 'Nordheim SC', activeStatus: 'active', updatedAt: '2026-12-28T23:59:59Z' },
      // Namesake (two rows with same name) -> ignored to avoid false positives
      { name: 'Vento FRA 0', currentClub: 'Other One', activeStatus: 'active', updatedAt: '2026-12-29T10:00:00Z' },
      { name: 'Vento FRA 0', currentClub: 'Other Two', activeStatus: 'active', updatedAt: '2026-12-29T10:00:00Z' },
    ];
    const aliases = new Map<string, string>([
      ['mossford eng 0', 'mossford-eng-0'],
      ['mossford eng 1', 'mossford-eng-1'],
      ['mossford eng 2', 'mossford-eng-2'],
      ['mossford eng 3', 'mossford-eng-3'],
      ['mossford bra 0', 'mossford-bra-0'],
      ['mossford esp 0', 'mossford-esp-0'],
      ['mossford ger 0', 'mossford-ger-0'],
      ['mossford ger 1', 'mossford-ger-1'],
      ['mossford ger 2', 'mossford-ger-2'],
      ['velmar city', 'velmar-city'],
      ['unrelated fc', 'unrelated-fc'],
      ['another unrelated fc', 'another-unrelated-fc'],
      ['rumour fc', 'rumour-fc'],
      ['old move fc', 'old-move-fc'],
      ['solana sc', 'solana-sc'],
      ['old club', 'old-club'],
      ['nordheim sc', 'nordheim-sc'],
    ]);
    // On 2026-12-29, the 2027-01-10 move is in the future -> must NOT flag ENG-0 yet!
    const dec29 = movedPlayers(now, transfers, clubs, '2026-12-28', '2026-12-29', aliases);
    expect(dec29.map((m) => m.id)).toEqual(['ITA-0', 'GER-0']);
    // On 2027-01-10, the confirmed move takes effect -> ENG-0 is flagged; BRA-0 (news-only) still NOT flagged!
    const jan10 = movedPlayers(now, transfers, clubs, '2026-12-28', '2027-01-10', aliases);
    expect(jan10).toEqual([
      { id: 'ENG-0', name: 'Vento ENG 0', league: 'ENG', club: 'Mossford ENG 0', nowClub: 'Velmar City', day: '2027-01-10', why: 'joined Velmar City on 2027-01-10' },
      { id: 'ITA-0', name: 'Vento ITA 0', league: 'ITA', club: 'Mossford ITA 0', nowClub: 'retired', day: null, why: 'retired' },
      { id: 'GER-0', name: 'Vento GER 0', league: 'GER', club: 'Mossford GER 0', nowClub: 'Nordheim SC', day: null, why: 'now at Nordheim SC' },
    ]);
  });

  it('resolves club aliases on both sides (transfers and current_club) and lists unplaced names quietly as could not check', () => {
    const aliases = new Map<string, string>([
      ['short moss', 'mossford-city'],
      ['mossford city', 'mossford-city'],
      ['velmar united', 'velmar-united'],
      ['al-zorb', 'al-zorb'],
      ['quarn', 'quarn'],
      ['fc twin', 'twin-a'],
      ['sc twin', 'twin-b'],
    ]);
    // Same canonical club via alias map on both sides (invented clubs only)
    expect(compareClubs('Short Moss', 'Mossford City', aliases)).toBe('same');
    expect(sameClub('Short Moss', 'Mossford City', aliases)).toBe(true);
    // Punctuation/prefix normalization against the same alias table (no second list)
    expect(compareClubs('Al Zorb', 'CF Quarn', aliases)).toBe('different');
    // Ambiguous core across two distinct club_ids stays unplaced (never guesses)
    expect(compareClubs('Twin', 'FC Twin', aliases)).toBe('unplaced');
    // Unplaced short name on one side or both sides -> unplaced, never different
    expect(compareClubs('Unlisted Short', 'Mossford City', aliases)).toBe('unplaced');
    expect(compareClubs('Unlisted One', 'Unlisted Two', aliases)).toBe('unplaced');

    const base = roster();
    const custom: List = {
      leagues: base.leagues,
      players: base.players.map((p) => (
        p.id === 'ENG-0' ? { ...p, club: 'Short Moss' }
          : p.id === 'ENG-1' ? { ...p, club: 'Unlisted Short' }
            : p.id === 'ENG-2' ? { ...p, club: 'Al Zorb' }
              : p.id === 'ENG-3' ? { ...p, club: 'Mossford City' }
                : p.id === 'ENG-4' ? { ...p, club: 'Short Moss' }
                  : p.id === 'ENG-5' ? { ...p, club: 'Twin' }
                    : p
      )),
    };
    const transfers = [
      // ENG-3: transfer uses alias "Short Moss" -> "Velmar United"; roster has "Mossford City" (same club_id) -> real move!
      { name: 'Vento ENG 3', fromClub: 'Short Moss', toClub: 'Velmar United', day: '2027-01-10', dayKind: 'moved' as const, state: 'counted' as const, sentAt: '2027-01-10T09:00:00Z' },
      // ENG-4: arrived at "Mossford City" while roster already says "Short Moss" -> same club_id, NOT moved!
      { name: 'Vento ENG 4', fromClub: 'Velmar United', toClub: 'Mossford City', day: '2027-01-10', dayKind: 'moved' as const, state: 'counted' as const, sentAt: '2027-01-10T09:00:00Z' },
    ];
    const clubs = [
      // ENG-0: spelling variant in leaderboard_club_aliases -> same club, neither moved nor unplaced
      { name: 'Vento ENG 0', currentClub: 'Mossford City', activeStatus: 'active', updatedAt: '2026-12-29T08:00:00Z' },
      // ENG-1: roster name missing from aliases -> could not check (unplaced), NEVER moved!
      { name: 'Vento ENG 1', currentClub: 'Mossford City', activeStatus: 'active', updatedAt: '2026-12-29T08:00:00Z' },
      // ENG-2: both placed via folded/core match in aliases to different club_ids, updated AFTER rosterDay -> real move!
      { name: 'Vento ENG 2', currentClub: 'CF Quarn', activeStatus: 'active', updatedAt: '2026-12-29T08:00:00Z' },
      // ENG-5: ambiguous core ("Twin" matches two different club_ids) -> unplaced, NEVER moved!
      { name: 'Vento ENG 5', currentClub: 'FC Twin', activeStatus: 'active', updatedAt: '2026-12-29T08:00:00Z' },
    ];
    const res = checkRosterClubs(custom, transfers, clubs, { rosterDay: '2026-12-28', today: '2027-01-12', aliases });
    expect(res.moved).toEqual([
      { id: 'ENG-2', name: 'Vento ENG 2', league: 'ENG', club: 'Al Zorb', nowClub: 'CF Quarn', day: null, why: 'now at CF Quarn' },
      { id: 'ENG-3', name: 'Vento ENG 3', league: 'ENG', club: 'Mossford City', nowClub: 'Velmar United', day: '2027-01-10', why: 'joined Velmar United on 2027-01-10' },
    ]);
    expect(res.unplaced).toEqual(expect.arrayContaining([
      { id: 'ENG-1', name: 'Vento ENG 1', league: 'ENG', club: 'Unlisted Short', otherClub: 'Mossford City', why: 'could not check' },
      { id: 'ENG-5', name: 'Vento ENG 5', league: 'ENG', club: 'Twin', otherClub: 'FC Twin', why: 'could not check' },
    ]));
    // Every club on a well-formed Treble list (including Treble short club names) can be placed; an unplaceable club is surfaced.
    const placedAliases = new Map<string, string>(
      Object.values(TREBLE_CLUB_ALIASES).map((id) => [id.replaceAll('-', ' '), id]),
    );
    const shortKeys = Object.keys(TREBLE_CLUB_ALIASES);
    const placeable: List = {
      leagues: base.leagues,
      players: base.players.map((p, i) => ({ ...p, club: shortKeys[i % shortKeys.length]! })),
    };
    expect(unplacedRosterClubs(placeable, placedAliases)).toEqual([]);
    const withUnknown: List = {
      leagues: base.leagues,
      players: placeable.players.map((p) => (p.id === 'ENG-0' ? { ...p, club: 'Unknown Hollow FC' } : p)),
    };
    expect(unplacedRosterClubs(withUnknown, placedAliases)).toEqual([
      { id: 'ENG-0', name: 'Vento ENG 0', league: 'ENG', club: 'Unknown Hollow FC' },
    ]);
    const checkedUnknown = checkRosterClubs(withUnknown, [], [], { rosterDay: '2026-12-28', today: '2027-01-12', aliases: placedAliases });
    expect(checkedUnknown.moved).toEqual([]);
    expect(checkedUnknown.unplaced).toEqual([
      { id: 'ENG-0', name: 'Vento ENG 0', league: 'ENG', club: 'Unknown Hollow FC', otherClub: '', why: 'could not check' },
    ]);

    // A football_players row older than (or on) the roster's day never speaks against the roster; a newer row does.
    const agedRoster: List = {
      leagues: base.leagues,
      players: base.players.map((p) => (
        p.id === 'ENG-0' ? { ...p, club: 'Al Zorb' }
          : p.id === 'ENG-1' ? { ...p, club: 'Al Zorb' }
            : p.id === 'ENG-2' ? { ...p, club: 'Al Zorb' }
              : { ...p, club: 'Mossford City' }
      )),
    };
    const agedRes = checkRosterClubs(
      agedRoster,
      [],
      [
        { name: 'Vento ENG 0', currentClub: 'CF Quarn', activeStatus: 'active', updatedAt: '2026-09-20T12:00:00Z' },
        { name: 'Vento ENG 1', currentClub: 'CF Quarn', activeStatus: 'active', updatedAt: '2026-12-28T20:00:00Z' },
        { name: 'Vento ENG 2', currentClub: 'CF Quarn', activeStatus: 'active', updatedAt: '2026-12-29T00:01:00Z' },
      ],
      { rosterDay: '2026-12-28', today: '2026-12-30', aliases },
    );
    expect(agedRes.moved).toEqual([
      { id: 'ENG-2', name: 'Vento ENG 2', league: 'ENG', club: 'Al Zorb', nowClub: 'CF Quarn', day: null, why: 'now at CF Quarn' },
    ]);
    expect(agedRes.unplaced).toEqual([]);
    // With the moment the list came in, a row changed later on the same day speaks as well.
    const sameDay = checkRosterClubs(
      agedRoster,
      [],
      [
        { name: 'Vento ENG 0', currentClub: 'CF Quarn', activeStatus: 'active', updatedAt: '2026-12-28T11:59:00Z' },
        { name: 'Vento ENG 1', currentClub: 'CF Quarn', activeStatus: 'active', updatedAt: '2026-12-28T20:00:00Z' },
      ],
      { rosterDay: '2026-12-28', rosterAt: '2026-12-28T12:00:00Z', today: '2026-12-30', aliases },
    );
    expect(sameDay.moved.map((m) => m.id)).toEqual(['ENG-1']);
  });
});

describe.skipIf(!url)('the lists, on real Postgres', () => {
  const now = roster();
  const next = swap(now, 'FRA-5', 'Lio Quarn');
  const body = (list: List, changes = why(now, 'FRA-5'), day = '2026-12-30') => ({ day, ...list, changes });
  /** The id of the list the maker sent last. */
  const sent = async () => (await db.sql<Array<{ item_id: string }>>`SELECT item_id FROM room_pool WHERE game = 'football_treble' AND 'waits' = ANY(tags)`)[0]!.item_id;
  const clean = async () => {
    await db.sql`DELETE FROM room_pool WHERE game = 'football_treble'`;
    await db.sql`DELETE FROM harness.quality_readings WHERE game = 'football-treble'`;
    await db.sql`DELETE FROM harness.content_marks WHERE game = 'football-treble'`;
    await db.sql`UPDATE harness.policies SET value = 'false' WHERE key = 'treble.men'`;
  };
  const auto = (on: boolean) => db.sql`UPDATE harness.policies SET value = ${db.sql.json(on)} WHERE key = 'treble.men'`;
  const loaded = () => db.sql`INSERT INTO room_pool (game, item_id, difficulty, fingerprint, payload, tags) VALUES ('football_treble', 'roster-2026-12-28', 'easy', 'one', ${db.sql.json(now as never)}, '{roster}')`;
  const pool = async () => (await db.sql<Array<{ item_id: string; enabled: boolean; tags: string[] }>>`SELECT item_id, enabled, tags FROM room_pool WHERE game = 'football_treble' ORDER BY 1`).map((r) => [r.item_id, r.enabled, r.tags.join()]);
  /** The reader's word on every league of the waiting list, given as he gets it. */
  const read = async (doubt = '') => {
    const ids = await trebleMen.unread(15);
    for (const { id, title, lines } of (await SHELVES.men.items('football-treble', { page: 0, ids })).items) await db.sql`
      INSERT INTO harness.quality_readings (game, shelf, item_id, item_group, title, lines, tags, made_by, verdict, reasons, doubt, why, model)
      VALUES ('football-treble', 'men', ${id}, '', ${title}, ${db.sql.json(lines as never)}, '{}', '', 'good', '{}', ${id.endsWith(':FRA') ? doubt : ''}, '', 'test')`;
    return ids.length;
  };
  beforeAll(() => { db.sql = postgres(url!, { max: 4, onnotice: () => undefined }); });
  beforeEach(async () => { await clean(); await loaded(); });
  afterAll(async () => { await clean(); await db.sql.end(); });

  it('waits for the reader, then goes in by itself; the earlier one stays', async () => {
    await auto(true);
    expect(await trebleMen.receive(body(next))).toMatchObject({ result: 'waits', list: expect.stringMatching(/^roster-2026-12-30-[0-9a-f]{6}$/) });
    const id = await sent();
    expect(await trebleMen.receive(body(next, undefined, '2026-12-31'))).toMatchObject({ result: 'same' });
    expect(await trebleMen.runDue()).toBeNull();
    expect((await trebleMen.standing()).waiting).toMatchObject({ forPerson: false });
    expect(await read()).toBe(9);
    expect(await trebleMen.unread(15)).toEqual([]);
    expect(await trebleMen.runDue()).toBe(id);
    expect(await pool()).toEqual([['roster-2026-12-28', false, 'roster'], [id, true, 'roster']]);
    expect((await trebleMen.standing()).waiting).toBeNull();
    expect((await db.sql.unsafe(`SELECT id FROM (${LIVE.men}) l`)).map((r) => r.id)).toHaveLength(9);
    expect((await db.sql.unsafe(`SELECT id FROM (${LIVE.room}) l WHERE game = 'football-treble'`))).toHaveLength(0);
  });

  it('waits for a person while nobody allowed it to go in alone, and when the reader doubts', async () => {
    await trebleMen.receive(body(next));
    await read();
    expect(await trebleMen.runDue()).toBeNull();
    expect((await trebleMen.standing()).waiting).toMatchObject({ forPerson: true, says: '' });
    await db.sql`DELETE FROM harness.quality_readings WHERE game = 'football-treble'`;
    await auto(true);
    await read('He has stopped');
    expect(await trebleMen.runDue()).toBeNull();
    expect((await trebleMen.standing()).waiting).toMatchObject({ forPerson: true, says: 'League FRA en: He has stopped' });
    const id = await sent();
    expect(await trebleMen.put(id)).toEqual({ list: id, auto: true });
    expect((await pool()).filter((r) => r[1])).toEqual([[id, true, 'roster']]);
  });

  it('a person puts the earlier list back: nothing goes in alone after that, and the same list does not come again', async () => {
    await auto(true);
    await trebleMen.receive(body(next));
    const id = await sent();
    await read();
    await trebleMen.runDue();
    expect(await trebleMen.put('roster-2026-12-28')).toEqual({ list: 'roster-2026-12-28', auto: false });
    expect(await pool()).toEqual([['roster-2026-12-28', true, 'roster'], [id, false, 'roster,taken-out']]);
    await expect(trebleMen.put('roster-2026-12-28')).rejects.toThrow('already');
    await expect(trebleMen.put('roster-2026-01-01')).rejects.toThrow('not there');
    expect(await trebleMen.receive(body(next, undefined, '2026-12-31'))).toEqual({ result: 'refused', says: 'A person took this very list out of the game' });
    expect(await trebleMen.receive(body(swap(now, 'FRA-5', 'Sel Orro'), undefined, '2026-12-31'))).toMatchObject({ result: 'waits' });
  });

  it('takes a waiting list away when a newer one comes or everybody is back, and refuses what breaks a rule', async () => {
    await trebleMen.receive(body(next));
    await read();
    expect(await trebleMen.receive(body(swap(now, 'FRA-5', 'Sel Orro')))).toMatchObject({ result: 'waits' });
    expect((await pool()).map((r) => r[0])).toEqual(['roster-2026-12-28', await sent()]);
    expect(await trebleMen.unread(15)).toHaveLength(9);
    expect(await trebleMen.receive(body(swap(now, 'FRA-5', 'Vento ENG 0')))).toMatchObject({ result: 'refused' });
    expect(await pool()).toHaveLength(2);
    expect(await trebleMen.receive(body(now, []))).toEqual({ result: 'same', says: 'Everybody is still at his club' });
    expect(await pool()).toEqual([['roster-2026-12-28', true, 'roster']]);
  });

  it('shows each list as a group and each league as a line a person can read', async () => {
    await trebleMen.receive(body(next));
    const id = await sent();
    const groups = await SHELVES.men.groups('football-treble');
    expect(groups.map((g) => [g.key, g.live, g.off, g.note])).toEqual([['roster-2026-12-28', 9, 0, 'In the game'], [id, 0, 9, 'Waits; the reader has read 0 of 9 leagues']]);
    const { items } = await SHELVES.men.items('football-treble', { page: 0, group: id });
    expect(items).toHaveLength(9);
    expect(items.find((i) => i.id.endsWith(':FRA'))).toMatchObject({ live: false, missing: [], note: 'Lio Quarn instead of Vento FRA 5: He joined Velmar in the summer' });
    expect(items[0]!.lines[0]).toEqual({ text: 'Vento ENG 0, Mossford ENG 0: 10 points', mark: null });
  });

  it('flags footballers on the live list who transferred in harness.transfers using leaderboard_club_aliases and keeps unplaced names out of moved', async () => {
    const rosterClubs = [...new Set(now.players.filter((p) => p.league !== 'LEG').map((p) => p.club.trim().toLowerCase()))];
    const testAliases = [...new Set([...rosterClubs, 'moss eng 0', 'velmar city', 'unrelated club', 'another club', 'rumour club', 'news fc'])];
    await db.sql`DELETE FROM harness.transfers WHERE id IN ('test-treble-jan-1', 'test-treble-jan-2', 'test-treble-jan-3', 'test-treble-jan-4')`;
    await db.sql`DELETE FROM public.leaderboard_club_aliases WHERE alias = ANY(${testAliases}::text[])`;
    try {
      // Every canonical club_id in TREBLE_CLUB_ALIASES must exist in public.leaderboard_club_aliases (no dangling target).
      const liveIds = new Set((await db.sql<Array<{ club_id: string }>>`SELECT DISTINCT club_id FROM public.leaderboard_club_aliases`).map((r) => r.club_id));
      for (const [shortName, targetId] of Object.entries(TREBLE_CLUB_ALIASES)) {
        expect(liveIds.has(targetId), `TREBLE_CLUB_ALIASES["${shortName}"] -> "${targetId}" missing from leaderboard_club_aliases`).toBe(true);
      }

      await db.sql`
        INSERT INTO harness.transfers (season, id, name, from_club, to_club, league, kind, day, day_kind, games, state, sent_at) VALUES
          (2026, 'test-treble-jan-1', 'Vento ENG 0', 'Moss ENG 0', 'Velmar City', 'eng', 'move', '2027-01-12', 'moved', 1, 'counted', now()),
          (2026, 'test-treble-jan-2', 'Vento ENG 1', 'Unrelated Club', 'Another Club', 'eng', 'move', '2027-01-12', 'moved', 1, 'counted', now()),
          (2026, 'test-treble-jan-3', 'Vento ENG 2', 'Mossford ENG 2', 'Rumour Club', 'eng', 'move', '2027-01-12', 'moved', 0, 'unsure', now()),
          (2026, 'test-treble-jan-4', 'Vento ENG 3', 'Mossford ENG 3', 'News FC', 'eng', 'move', '2027-01-12', 'news', 0, 'waits', now())`;
      // Without leaderboard_club_aliases entries: unplaced clubs never fire "changed club" (listed quietly in unplaced)
      leaderboardClubs.resetForTests();
      const beforeAliases = await trebleMen.staleClubs(db.sql as never, '2027-01-12');
      expect(beforeAliases.moved).toEqual([]);
      expect(beforeAliases.unplaced).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: 'ENG-0', why: 'could not check' }),
      ]));
      // Seed invented clubs in public.leaderboard_club_aliases ("Moss ENG 0" and "Mossford ENG 0" -> same club_id)
      for (const alias of rosterClubs) {
        const clubId = `test-${alias.replaceAll(' ', '-')}`;
        await db.sql`INSERT INTO public.leaderboard_club_aliases (alias, club_id) VALUES (${alias}, ${clubId})`;
      }
      await db.sql`
        INSERT INTO public.leaderboard_club_aliases (alias, club_id) VALUES
          ('moss eng 0', 'test-mossford-eng-0'),
          ('velmar city', 'test-velmar-city'),
          ('unrelated club', 'test-unrelated-club'),
          ('another club', 'test-another-club')`;
      leaderboardClubs.resetForTests();
      // Before transfer date (2026-12-29): future transfer is NO alarm and every club on the roster is placed
      expect(await trebleMen.staleClubs(db.sql as never, '2026-12-29')).toEqual({ listId: 'roster-2026-12-28', moved: [], unplaced: [] });
      // Stale football_players row (updated_at before the list came in) -> silence; newer row -> alarm
      await db.sql`UPDATE room_pool SET created_at = '2026-12-29T09:00:00Z' WHERE game = 'football_treble' AND item_id = 'roster-2026-12-28'`;
      await db.sql`
        INSERT INTO public.football_players (name, current_club, active_status, updated_at) VALUES
          ('Vento GER 0', 'Velmar City', 'active', '2026-12-29T08:59:00Z'),
          ('Vento GER 1', 'Velmar City', 'active', '2026-12-29T10:00:00Z')`;
      const fpRes = await trebleMen.staleClubs(db.sql as never, '2026-12-30');
      expect(fpRes.moved).toEqual([
        expect.objectContaining({ id: 'GER-1', name: 'Vento GER 1', club: 'Mossford GER 1', nowClub: 'Velmar City', day: null, why: 'now at Velmar City' }),
      ]);
      expect(fpRes.unplaced).toEqual([]);
      // On/after transfer date (2027-01-12): confirmed moved transfer fires via alias match; namesake, unsure, news-only do not
      const res = await trebleMen.staleClubs(db.sql as never, '2027-01-12');
      expect(res.listId).toBe('roster-2026-12-28');
      expect(res.moved).toEqual([
        expect.objectContaining({ id: 'ENG-0', name: 'Vento ENG 0', club: 'Mossford ENG 0', nowClub: 'Velmar City', day: '2027-01-12' }),
        expect.objectContaining({ id: 'GER-1', name: 'Vento GER 1', club: 'Mossford GER 1', nowClub: 'Velmar City', day: null }),
      ]);
      expect(res.unplaced).toEqual([]);
    } finally {
      await db.sql`DELETE FROM public.football_players WHERE name IN ('Vento GER 0', 'Vento GER 1')`;
      await db.sql`DELETE FROM harness.transfers WHERE id IN ('test-treble-jan-1', 'test-treble-jan-2', 'test-treble-jan-3', 'test-treble-jan-4')`;
      await db.sql`DELETE FROM public.leaderboard_club_aliases WHERE alias = ANY(${testAliases}::text[])`;
      leaderboardClubs.resetForTests();
    }
  });

  it('says that the game has no list', async () => {
    await db.sql`DELETE FROM room_pool WHERE game = 'football_treble'`;
    expect(await trebleMen.standing()).toEqual({ last: null, waiting: null });
    expect(await trebleMen.receive(body(now, []))).toMatchObject({ result: 'waits' });
  });
});
