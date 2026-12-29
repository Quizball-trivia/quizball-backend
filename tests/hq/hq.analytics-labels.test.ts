import { describe, expect, it } from 'vitest';
import { buildAnalytics, MODE_LABELS } from '../../src/modules/hq/hq.analytics.service.js';

describe('HQ analytics mode labels', () => {
  it('labels room_zone_match as Kick Off instead of Zone match (room)', () => {
    expect(MODE_LABELS.room_zone_match).toBe('Kick Off');
    const out = buildAnalytics({
      days: 7,
      snapshot: {
        generated_at: new Date('2026-12-28T12:00:00Z'),
        series: [{ date: '2026-12-28', new_users: 1, active_players: 2, active_all: 2 }],
        actives: { dau: 2, wau: 2, mau: 2 },
        actives_all: { dau: 2, wau: 2, mau: 2 },
        actives_breakdown: null,
        registered_total: 10,
        countries: [],
        countries_total: 0,
      } as never,
      games: [{ day: '2026-12-28', mode: 'room_zone_match', games: 5 }],
      retention: [],
    });
    expect(out.modeLabels.room_zone_match).toBe('Kick Off');
  });
});
