import { describe, expect, it } from 'vitest';
import { isLocalEditorAllowedRoute } from '../../src/modules/harness/local-editor.js';
import {
  buildNeeds,
  buildPlayerPreview,
  checkNightlyOrderCap,
  contentMarkShelf,
  localDeskReviewBodySchema,
  mapReviewToMark,
  reportTargetForGame,
} from '../../src/modules/harness/harness.local-desk.pure.js';
import type { HomeStockLine } from '../../src/modules/harness/harness.home-stock.js';

describe('harness.local-desk.pure + B1/B2/B5/L4/L5/Step3', () => {
  it('B1: local_editor route allowlist opens ONLY Local Desk, /users/me, and /auth/logout', () => {
    expect(isLocalEditorAllowedRoute('GET', '/api/v1/admin/harness/local-desk')).toBe(true);
    expect(isLocalEditorAllowedRoute('GET', '/api/v1/admin/harness/local-desk?country=ge')).toBe(true);
    expect(isLocalEditorAllowedRoute('POST', '/api/v1/admin/harness/local-desk/review/11111111-1111-4111-8111-111111111111')).toBe(true);
    expect(isLocalEditorAllowedRoute('DELETE', '/api/v1/admin/harness/local-desk/decisions/11111111-1111-4111-8111-111111111111')).toBe(true);
    expect(isLocalEditorAllowedRoute('POST', '/api/v1/admin/harness/local-desk/orders')).toBe(true);
    expect(isLocalEditorAllowedRoute('POST', '/api/v1/admin/harness/local-desk/ideas')).toBe(true);
    expect(isLocalEditorAllowedRoute('GET', '/api/v1/users/me')).toBe(true);
    expect(isLocalEditorAllowedRoute('POST', '/api/v1/auth/logout')).toBe(true);

    // Every other admin, HQ, CMS, or gameplay route is refused
    for (const [method, url] of [
      ['GET', '/api/v1/admin/harness/overview'],
      ['PUT', '/api/v1/admin/harness/policies/local_desk.on'],
      ['GET', '/api/v1/admin/users'],
      ['POST', '/api/v1/admin/users/123/ban'],
      ['GET', '/api/v1/admin/daily-challenges'],
      ['POST', '/api/v1/questions'],
      ['GET', '/api/v1/admin/hq/members'],
      ['GET', '/api/v1/admin/stats'],
      ['GET', '/api/v1/admin/analytics/overview'],
      ['POST', '/api/v1/ranked/queue'],
      ['PUT', '/api/v1/users/me'],
    ] as const) {
      expect(isLocalEditorAllowedRoute(method, url), `${method} ${url}`).toBe(false);
    }
  });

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

  it('L4: scales needed item counts using missingIfOpenPass when places > 1 and marks Missing XI unavailable', () => {
    const lines: HomeStockLine[] = [
      {
        game: 'moneyDrop',
        name: 'Money Drop',
        market: 'ge',
        share: 'place',
        places: 2,
        on: false,
        days: 0,
        daysIfOpenPass: 20,
        ready: 0,
        open: 40,
        failed: 0,
        light: 'grey',
        missing: { items: 60, soft: 40 },
        missingIfOpenPass: { items: 20, soft: 0 },
      },
      {
        game: 'missingXi',
        name: 'Missing XI',
        market: 'ge',
        share: 'place',
        places: 1,
        on: false,
        days: 0,
        daysIfOpenPass: 14,
        ready: 0,
        open: 14,
        failed: 0,
        light: 'grey',
        missing: { items: 30, soft: 20 },
        missingIfOpenPass: { items: 16, soft: 6 },
      },
    ];
    const needs = buildNeeds(lines, new Map([['ge', 'Georgia']]), 30);
    const md = needs.find((n) => n.game === 'moneyDrop')!;
    const xi = needs.find((n) => n.game === 'missingXi')!;
    // L4: with places=2 and 40 open items for 30 days (60 target), needed is 20 (NOT 30 - 20 = 10!)
    expect(md.count).toBe(20);
    expect(md.target).toBe(60);
    expect(md.orderBatchMax).toBe(5);
    expect(md.makerAvailable).toBe(true);
    expect(xi.count).toBe(16);
    expect(xi.makerAvailable).toBe(false);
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
  });
});
