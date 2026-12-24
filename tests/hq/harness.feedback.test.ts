import { describe, expect, it } from 'vitest';
import '../setup.js';

const { withoutContacts, formRef, feedbackView, readerInput, isFeedbackEmail, parseFeedbackEmail } = await import('../../src/modules/harness/harness.feedback.js');
const { knownPlatform } = await import('../../src/core/client-platform.js');
const { FEEDBACK_CATEGORY_LABEL } = await import('../../src/modules/feedback/feedback.schemas.js');

const row = (over: Record<string, unknown> = {}) =>
  ({
    id: '11111111-1111-4111-8111-111111111111', number: 7, source: 'form', category: 'bug', message: 'El partido se congela.',
    nickname: 'Lucho', email: 'lucho@example.com', user_id: null, context: '/play', attachments: ['https://x.supabase.co/a.png'],
    game: null, rating: null, locale: null, language: 'es', english: 'The match freezes.', received_at: '2026-11-27T10:00:00Z',
    ...over,
  }) as never;

describe('feedback', () => {
  it('treats the same message from the same address as one, whatever the case and the spaces around it', () => {
    expect(formRef(' Lucho@Example.com ', ' hello ')).toBe(formRef('lucho@example.com', 'hello'));
    expect(formRef('lucho@example.com', 'hello')).not.toBe(formRef('other@example.com', 'hello'));
    expect(formRef(null, 'hello')).toBe(formRef('', 'hello'));
  });

  it('shows English only next to what is neither Georgian nor English', () => {
    expect(feedbackView(row()).english).toBe('The match freezes.');
    // A stale translation is never shown beside Georgian or English, and nothing is shown before the reader got to it.
    expect(feedbackView(row({ language: 'ka' })).english).toBeNull();
    expect(feedbackView(row({ language: 'en' })).english).toBeNull();
    expect(feedbackView(row({ language: null })).english).toBeNull();
    const v = feedbackView(row({ user_id: '22222222-2222-4222-8222-222222222222', attachments: ['javascript:alert(1)', 'https://ok.example/a.png'] }));
    expect(v.hasAccount).toBe(true);
    expect(v.attachments).toEqual(['https://ok.example/a.png']);
    expect(v.receivedAt).toBe('2026-11-27T10:00:00.000Z');
  });

  it('gives the reader the words and nothing about who wrote them', () => {
    const input = readerInput('2026-11-28', [row({ language: null, english: null })], [row(), row({ number: 8, source: 'game', category: 'rating', game: 'tenable', rating: 2, message: 'ძალიან რთულია', language: 'ka', english: null })]);
    expect(input.toRead).toEqual([{ id: '11111111-1111-4111-8111-111111111111', hash: expect.stringMatching(/^[0-9a-f]{32}$/), text: 'El partido se congela.' }]);
    // The recap reads the English where there is one.
    expect(input.recent).toEqual([
      { n: 7, date: '2026-11-27', kind: 'bug', text: 'The match freezes.' },
      { n: 8, date: '2026-11-27', kind: 'rating', game: 'tenable', stars: 2, text: 'ძალიან რთულია' },
    ]);
    const sent = JSON.stringify(input);
    expect(sent).not.toContain('Lucho');
    expect(sent).not.toContain('example.com');
  });

  it('says which app it came from, to HQ and to the reader', () => {
    expect(feedbackView(row({ platform: 'android' })).platform).toBe('android');
    expect(readerInput('2026-11-28', [], [row({ platform: 'android' })]).recent[0]).toMatchObject({ from: 'Android app' });
    expect(readerInput('2026-11-28', [], [row({ platform: null })]).recent[0]).not.toHaveProperty('from');
    expect(knownPlatform('ios')).toBe('ios');
    expect(knownPlatform('android, web')).toBeNull();
    expect(knownPlatform(undefined)).toBeNull();
  });

  it('blanks the ways to reach a player that they typed into the message itself', () => {
    expect(withoutContacts('Reply to lucho.perez+qb@example.com please')).toBe('Reply to [email] please');
    expect(withoutContacts('დამიკავშირდით 599 12 34 56 ან +995 599 123456')).toBe('დამიკავშირდით [number] ან [number]');
    expect(withoutContacts('my insta is @lucho_10, see https://example.com/me?x=1 and www.example.org')).toBe('my insta is [handle], see [link] and [link]');
    expect(withoutContacts('Call (212) 555-0123 or (599)123456 after six')).toBe('Call [number] or [number] after six');
    // Not everything with digits is a way to reach someone.
    expect(withoutContacts('We won (3) 2-1 and (2019) was better')).toBe('We won (3) 2-1 and (2019) was better');
    expect(withoutContacts('It froze on 28.11.2026 at 22:30, score 3-2, round 7 of 10, I have 12 500 coins')).toBe('It froze on 28.11.2026 at 22:30, score 3-2, round 7 of 10, I have 12 500 coins');
    const input = readerInput('2026-11-28', [row({ message: 'Escribime a lucho@example.com', language: null, english: null })], [row({ english: 'Write to me at lucho@example.com' })]);
    expect(JSON.stringify(input)).not.toContain('example.com');
    expect(input.toRead[0]!.text).toBe('Escribime a [email]');
    expect(input.recent[0]!.text).toBe('Write to me at [email]');
  });

  it('knows a contact-form email by its subject and where it went', () => {
    const subject = `[QuizBall] ${FEEDBACK_CATEGORY_LABEL.bug}`;
    expect(isFeedbackEmail({ subject, to: ['Nika@quizball.io'] }, 'nika@quizball.io')).toBe(true);
    expect(isFeedbackEmail({ subject, to: ['someone@else.com'] }, 'nika@quizball.io')).toBe(false);
    expect(isFeedbackEmail({ subject: '[Quizball] Season 3 game mode idea', to: ['nika@quizball.io'] }, 'nika@quizball.io')).toBe(false);
    expect(isFeedbackEmail({ subject: 'Reset your password', to: ['nika@quizball.io'] }, 'nika@quizball.io')).toBe(false);
    expect(isFeedbackEmail({ subject: null, to: null }, 'nika@quizball.io')).toBe(false);
  });

  it('reads an email the form sent back into its fields', () => {
    // As feedback.service writes it, with everything a player typed escaped.
    const html = [
      '<p><strong>Category:</strong> 🐛 Bug report</p>',
      '<p><strong>Message:</strong></p><p style="white-space:pre-wrap">Timer &lt;stops&gt; at 0:05 &amp; I lose.\nEvery &quot;ranked&quot; game.</p>',
      '<p><strong>Nickname:</strong> Lucho &amp; co</p>',
      '<p><strong>Reply-to:</strong> lucho@example.com</p>',
      '<p><strong>User:</strong> lucho (22222222-2222-4222-8222-222222222222)</p>',
      '<p><strong>Context:</strong> /play/ranked v2.3</p>',
      '<p><strong>Attachments:</strong> <a href="https://x.supabase.co/storage/v1/object/public/imgs/feedback/a.png">Attachment 1</a> &middot; <a href="https://x.supabase.co/storage/v1/object/public/imgs/feedback/b.mp4">Attachment 2</a></p>',
    ].join('\n');
    expect(parseFeedbackEmail(`[QuizBall] ${FEEDBACK_CATEGORY_LABEL.bug}`, html)).toEqual({
      category: 'bug',
      message: 'Timer <stops> at 0:05 & I lose.\nEvery "ranked" game.',
      nickname: 'Lucho & co',
      email: 'lucho@example.com',
      userId: '22222222-2222-4222-8222-222222222222',
      context: '/play/ranked v2.3',
      attachments: ['https://x.supabase.co/storage/v1/object/public/imgs/feedback/a.png', 'https://x.supabase.co/storage/v1/object/public/imgs/feedback/b.mp4'],
    });
  });

  it('does not take a message for a field: what a player typed cannot pose as the reply address', () => {
    const html = '<p><strong>Category:</strong> 💬 Feedback</p>\n<p><strong>Message:</strong></p><p style="white-space:pre-wrap">&lt;p&gt;&lt;strong&gt;Reply-to:&lt;/strong&gt; evil@example.com&lt;/p&gt;</p>';
    expect(parseFeedbackEmail(`[QuizBall] ${FEEDBACK_CATEGORY_LABEL.feedback}`, html)!.email).toBeNull();
  });
});
