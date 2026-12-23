import { describe, expect, it, vi } from 'vitest';
import { emitRefreshNotice, REFRESH_NOTICE_GAP_MS } from '../../src/realtime/refresh-notice.js';

describe('refresh notice for a tab opened before a release', () => {
  it('is a notification an old tab shows as a toast: a title in every language of the site, nothing to keep', () => {
    const socket = { emit: vi.fn() };
    expect(emitRefreshNotice(socket, 1_000)).toBe(true);
    const [event, payload] = socket.emit.mock.calls[0]!;
    expect(event).toBe('notification:new');
    expect(Object.keys(payload.title).sort()).toEqual(['ar', 'de', 'el', 'en', 'es', 'fr', 'id', 'it', 'ka', 'pt', 'ru', 'tr']);
    for (const text of Object.values(payload.title)) expect(text).toMatch(/^[^.]{10,60}\.$/);
    expect(payload.title.en).toBe('Refresh the page to play.');
    expect(payload).toMatchObject({ type: 'client_update', body: null, data: {}, readAt: null, createdAt: new Date(1_000).toISOString() });
    expect(payload.id).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('is sent once for a try and its retries, again for a later try, and per tab', () => {
    const tab = { emit: vi.fn() };
    const otherTab = { emit: vi.fn() };
    expect(emitRefreshNotice(tab, 0)).toBe(true);
    expect(emitRefreshNotice(tab, REFRESH_NOTICE_GAP_MS - 1)).toBe(false);
    expect(emitRefreshNotice(otherTab, 2_500)).toBe(true);
    expect(emitRefreshNotice(tab, REFRESH_NOTICE_GAP_MS)).toBe(true);
    expect(tab.emit).toHaveBeenCalledTimes(2);
    expect(otherTab.emit).toHaveBeenCalledTimes(1);
  });
});
