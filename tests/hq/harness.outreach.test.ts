import { describe, expect, it } from 'vitest';
import '../setup.js';

const { decideReplyBodySchema, outreachSettingsSchema, setInvestorBodySchema, blockers } = await import('../../src/modules/harness/harness.outreach.js');

const ready = {
  enabled: true, dailyNew: 15, followUpDays: 5, maxFollowUps: 2, forms: true,
  raise: 'Pre-seed', revenue: 'Ads', deckUrl: 'https://deck.example/q', founder: '', highlights: '',
  factsUpdatedAt: new Date(), hasFacts: true,
  gmail: { connected: true, address: 'owner@example.com', checkedAt: null, error: null },
};

describe('investor outreach settings', () => {
  it('takes a partial change and refuses unknown fields', () => {
    expect(outreachSettingsSchema.parse({ enabled: false })).toEqual({ enabled: false });
    expect(outreachSettingsSchema.parse({ highlights: ' 1,000 players ' })).toEqual({ highlights: '1,000 players' });
    expect(outreachSettingsSchema.safeParse({ sendAll: true }).success).toBe(false);
  });
  it('caps the daily limit and the follow-ups', () => {
    expect(outreachSettingsSchema.safeParse({ dailyNew: 41 }).success).toBe(false);
    expect(outreachSettingsSchema.safeParse({ maxFollowUps: 4 }).success).toBe(false);
  });
  it('wants an https deck link, or none', () => {
    expect(outreachSettingsSchema.safeParse({ deckUrl: '' }).success).toBe(true);
    expect(outreachSettingsSchema.safeParse({ deckUrl: 'http://deck.example' }).success).toBe(false);
    expect(outreachSettingsSchema.safeParse({ deckUrl: 'https://deck.example/q' }).success).toBe(true);
  });
  it('an investor change needs something to change', () => {
    expect(setInvestorBodySchema.safeParse({}).success).toBe(false);
    expect(setInvestorBodySchema.safeParse({ status: 'contacted' }).success).toBe(false);
    expect(setInvestorBodySchema.safeParse({ status: 'do_not_contact' }).success).toBe(true);
  });
});

describe('what stops sending', () => {
  it('nothing when everything is set', () => {
    expect(blockers(ready, true)).toEqual([]);
  });
  it('names each missing piece', () => {
    const b = blockers({ ...ready, enabled: false, deckUrl: '', hasFacts: false, gmail: { ...ready.gmail, connected: false, error: 'token revoked' } }, false);
    expect(b).toHaveLength(5);
    expect(b.join(' ')).toMatch(/switched off.*paused.*token revoked.*deck.*numbers/s);
  });
});

describe('deciding on a suggested reply', () => {
  it('sends the text on the screen, or refuses; nothing else', () => {
    expect(decideReplyBodySchema.parse({ decision: 'send', body: ' Thanks, Julien. ' })).toEqual({ decision: 'send', body: 'Thanks, Julien.' });
    expect(decideReplyBodySchema.parse({ decision: 'refuse' })).toEqual({ decision: 'refuse' });
    expect(decideReplyBodySchema.safeParse({ decision: 'send' }).success).toBe(false);
    expect(decideReplyBodySchema.safeParse({ decision: 'send', body: 'Hi', to: 'x@y.vc' }).success).toBe(false);
  });
  it('never sends a gap the agent left for the founder', () => {
    expect(decideReplyBodySchema.safeParse({ decision: 'send', body: 'Our burn is [monthly burn].' }).success).toBe(false);
    expect(decideReplyBodySchema.safeParse({ decision: 'send', body: 'Our burn is [].' }).success).toBe(false);
    expect(decideReplyBodySchema.safeParse({ decision: 'send', body: `Our burn is [${'x'.repeat(300)}].` }).success).toBe(false);
  });
});
