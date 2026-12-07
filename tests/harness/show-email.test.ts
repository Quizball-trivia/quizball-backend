import { describe, expect, it } from 'vitest';
import { isShowDay, pickRecipients, sendableEmail, showEmailHtml } from '../../src/modules/harness/harness.show-email.js';

const none = { ids: new Set<string>(), addresses: new Set<string>() };

describe('show reminder email', () => {
  it('skips fake and malformed addresses', () => {
    expect(sendableEmail('player@gmail.com')).toBe(true);
    expect(sendableEmail('a@example.com')).toBe(false);
    expect(sendableEmail('a@foo.test')).toBe(false);
    expect(sendableEmail('no-at-sign')).toBe(false);
  });

  it('sends one email per inbox', () => {
    const rows = [
      { user_id: 'u1', email: 'Same@Gmail.com' },
      { user_id: 'u2', email: 'same@gmail.com' },
      { user_id: 'u3', email: 'x@example.com' },
      { user_id: 'u4', email: 'new@gmail.com' },
    ];
    expect(pickRecipients(rows, none).map((r) => r.user_id)).toEqual(['u1', 'u4']);
  });

  it('never picks an account or an inbox this send already claimed, even through a second account', () => {
    const rows = [
      { user_id: 'u2', email: 'same@gmail.com' }, // u1 had this inbox, got it, then unsubscribed
      { user_id: 'u5', email: 'claimed@gmail.com' },
      { user_id: 'u6', email: 'fresh@gmail.com' },
    ];
    const taken = { ids: new Set(['u1', 'u5']), addresses: new Set(['same@gmail.com', 'claimed@gmail.com']) };
    expect(pickRecipients(rows, taken).map((r) => r.user_id)).toEqual(['u6']);
  });

  it('can only go out on a Georgian Monday', () => {
    expect(isShowDay(Date.parse('2026-12-07T15:00:00Z'))).toBe(true); // Mon 19:00 GE
    expect(isShowDay(Date.parse('2026-12-07T20:30:00Z'))).toBe(false); // Tue 00:30 GE
    expect(isShowDay(Date.parse('2026-12-06T21:00:00Z'))).toBe(true); // Mon 01:00 GE
  });

  it('links to the Events tab and carries the unsubscribe link', () => {
    const html = showEmailHtml('https://api.quizball.io/unsub?x=1');
    expect(html).toContain('https://quizball.io/events');
    expect(html).toContain('https://api.quizball.io/unsub?x=1');
  });
});
