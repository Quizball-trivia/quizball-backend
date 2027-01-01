import { describe, expect, it } from 'vitest';
import {
  buildPlayerPreview,
  checkNightlyOrderCap,
  ideasMissingSays,
  nightLimits,
  contentMarkShelf,
  inOrder,
  localDeskReadQuerySchema,
  deskIdeaPlanSchema,
  localDeskReviewBodySchema,
  mapReviewToMark,
  placeIn,
  reportTargetForGame,
  siteOf,
} from '../../src/modules/harness/harness.local-desk.pure.js';
import { consecutiveDaysFromTomorrow } from '../../scripts/local-desk-load.lib.js';

describe('harness.local-desk.pure + Decisions 5, 6, L5, Step 3', () => {
  it('L5: builds EN/KA previews and returns ALL accepted Countdown answers (never truncated to 6)', () => {
    const countdownAnswers = Array.from({ length: 10 }, (_, idx) => ({
      id: `a${idx}`,
      display: { en: `Player ${idx + 1}`, ka: `მოთამაშე ${idx + 1}` },
    }));
    const cdPreview = buildPlayerPreview(
      {
        id: '11111111-1111-4111-8111-111111111111',
        difficulty: 'medium',
        prompt: { en: 'Top 10 Tarnwick scorers', ka: 'ტარნვიკის 10 საუკეთესო ბომბარდირი' },
        payload: {
          type: 'countdown_list',
          prompt: { en: 'Top 10 Tarnwick scorers', ka: 'ტარნვიკის 10 საუკეთესო ბომბარდირი' },
          answer_groups: countdownAnswers,
        },
      },
      'en',
    );
    expect(cdPreview.listSample).toHaveLength(10);
    expect(cdPreview.listSample?.[9]).toBe('Player 10');
  });

  it('Decision 6: tomorrow missing = 0 consecutive days even when 30 later days exist', () => {
    const later30 = Array.from({ length: 30 }, (_, i) => {
      const d = new Date(Date.parse('2027-01-05T00:00:00Z') + i * 86_400_000);
      return d.toISOString().slice(0, 10);
    });
    expect(consecutiveDaysFromTomorrow(later30, '2027-01-01')).toBe(0);
    expect(consecutiveDaysFromTomorrow(['2027-01-02', '2027-01-03', '2027-01-05'], '2027-01-01')).toBe(2);
  });

  it('B2 & B5: maps fact_wrong to hardStop + normal report target and scopes shelves by country', () => {
    const bad = localDeskReviewBodySchema.parse({
      game: 'moneyDrop',
      market: 'ge',
      action: 'not_good',
      reason: 'fact_wrong',
      note: 'Wrong year in invented prompt',
    });
    expect(mapReviewToMark(bad)).toMatchObject({ mark: 'bad', reasons: ['wrong'], hardStop: true });
    expect(reportTargetForGame('moneyDrop')).toEqual({ game: 'ranked', shelf: 'bank' });
    expect(reportTargetForGame('careerPath')).toEqual({ game: 'daily-challenges', shelf: 'types' });
    expect(contentMarkShelf('ge')).toBe('home:ge');
    expect(contentMarkShelf('tr')).toBe('home:tr');
  });

  it('Step 3: enforces nightly caps (5 per game+country, 20 total per night)', () => {
    expect(checkNightlyOrderCap({ wanted: 5, usedTotalTonight: 15, usedForGameCountryTonight: 0 })).toBeNull();
    expect(checkNightlyOrderCap({ wanted: 1, usedTotalTonight: 5, usedForGameCountryTonight: 5 })).toMatch(/max 5/i);
    expect(checkNightlyOrderCap({ wanted: 3, usedTotalTonight: 19, usedForGameCountryTonight: 0 })).toMatch(/20/);
    expect(ideasMissingSays([])).toBeNull();
    expect(ideasMissingSays([{ country: 'es', why: 'accounts' }, { country: 'ge', why: 'no_worker' }, { country: 'it', why: 'accounts' }]))
      .toBe('Local ideas of this morning are missing. Spain, Italy: the AI accounts are used up. Georgia: no agent that runs can make them: the agents have to be released or started again');
    // As HQ set them; what cannot be a limit is none.
    const limits = nightLimits(new Map<string, unknown>([['local_desk.per_night', 40], ['local_desk.per_country_night', '9']]));
    expect(limits).toEqual({ total: 40, perCountry: 5 });
    expect(checkNightlyOrderCap({ wanted: 3, usedTotalTonight: 19, usedForGameCountryTonight: 0, limits })).toBeNull();
    expect(checkNightlyOrderCap({ wanted: 3, usedTotalTonight: 39, usedForGameCountryTonight: 0, limits })).toMatch(/40.*1 left/);
  });
});

describe('the place in a list, by the question that is looked at', () => {
  const list = ['b', 'd', 'f'].map((key) => ({ id: `id-${key}`, key }));
  const at = (look: Parameters<typeof placeIn>[1], from = list) => placeIn(from, look).index;

  it('the one on screen, its neighbours, and what stands for one that is gone', () => {
    expect([at({}), at({ at: 'd' }), at({ at: 'd', step: 'next' }), at({ at: 'd', step: 'previous' })]).toEqual([0, 1, 2, 0]);
    // 'c' was taken out: the one after it stands there, and is the next one too.
    expect([at({ at: 'c' }), at({ at: 'c', step: 'next' }), at({ at: 'c', step: 'previous' })]).toEqual([1, 1, 0]);
    // Past either end, the last or the first.
    expect([at({ at: 'z' }), at({ at: 'f', step: 'next' }), at({ at: 'b', step: 'previous' }), at({ at: 'b' }, [])]).toEqual([2, 2, 0, 0]);
  });

  it('newest first it is the other way round', () => {
    const newest = inOrder(list, true);
    expect(newest.map((x) => x.key)).toEqual(['f', 'd', 'b']);
    expect([placeIn(newest, { at: 'e' }, true).index, placeIn(newest, { at: 'd', step: 'next' }, true).index, placeIn(newest, { at: 'd', step: 'previous' }, true).index]).toEqual([1, 2, 0]);
  });

  it('one to find stands where it stands; not there, it is missing and the one on screen stays', () => {
    expect(placeIn(list, { find: 'id-f', at: 'b' })).toEqual({ index: 2, missing: false });
    expect(placeIn(list, { find: 'id-x', at: 'd' })).toEqual({ index: 1, missing: true });
    expect(placeIn(list, { find: 'id-x' })).toEqual({ index: 0, missing: true });
  });

  it('takes a key as the list writes it, and nothing else', () => {
    const id = '3f0d9a4e-1111-4222-8333-444455556666';
    expect(localDeskReadQuerySchema.parse({ at: `5000000000.2026-12-31T10:00:00.123456~${id}`, step: 'next' })).toMatchObject({ step: 'next' });
    for (const wrong of ['20', id, `x' OR 1~${id}`, `2026~${id}`]) expect(localDeskReadQuerySchema.safeParse({ at: wrong }).success, wrong).toBe(false);
  });
});

describe('the day of a campaign', () => {
  const plan = (event: Record<string, unknown>) => ({
    kind: 'campaign', country: 'ge', starts: '2027-01-15', ends: '2027-01-16', event: { what: 'Tarnwick plays Orvel', day: '2027-01-16', past: false, url: 'https://www.orvel.example/a', also: 'https://tarnwick.example/b', ...event },
    days: [15, 16].map((d) => ({ day: `2027-01-${d}`, game: 'moneyDrop', count: 2, difficulty: 'mixed', topic: `Old derbies ${d}` })), clubs: [],
    title: { en: 'Derby week', ka: 'კვირა' }, why: { en: 'It is near.', ka: 'ახლოსაა.' }, examples: [{ en: 'a', ka: 'ა' }, { en: 'b', ka: 'ბ' }],
  });
  const takes = (event: Record<string, unknown>) => deskIdeaPlanSchema.safeParse(plan(event)).success;
  it('has its play days inside its own days', () => {
    expect(deskIdeaPlanSchema.safeParse({ ...plan({}), ends: '2027-01-15' }).success).toBe(false);
    expect(deskIdeaPlanSchema.safeParse({ ...plan({}), starts: '2027-01-16' }).success).toBe(false);
  });
  it('a match needs two pages of two websites, what is remembered one', () => {
    expect(takes({})).toBe(true);
    expect(takes({ past: true, also: undefined })).toBe(true);
    for (const event of [{ also: undefined }, { past: undefined }, { also: 'https://www.orvel.example/a' }, { also: 'https://news.orvel.example./b' }, { also: 'ftp://tarnwick.example/b' }, { also: 'mailto:a@tarnwick.example' }, { url: 'javascript:alert(1)' }, { past: true, url: 'nothing', also: undefined }]) {
      expect(takes(event), JSON.stringify(event)).toBe(false);
    }
  });
  it('whose website', () => {
    expect(['https://WWW.Orvel.example./a', 'https://news.orvel.co.uk', 'https://orvel.com.tr/x', 'https://münchen.example', 'ftp://orvel.example', 'x'].map(siteOf)).toEqual(['orvel.example', 'orvel.co.uk', 'orvel.com.tr', 'xn--mnchen-3ya.example', '', '']);
  });
});
