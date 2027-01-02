import { afterEach, describe, expect, it, vi } from 'vitest';

const ORIGINAL_ENV = { ...process.env };

async function load(nodeEnv: 'staging' | 'prod') {
  vi.resetModules();
  process.env.NODE_ENV = nodeEnv;
  process.env.DOCS_ENABLED = 'false';
  process.env.SUPABASE_SMS_HOOK_SECRET = 'test-sms-hook-secret';
  process.env.FOOTBALL_GRID_RISK_HASH_SECRET = 'test-football-grid-risk-hash-secret-32';
  return import('../../src/core/preview-origin.js');
}

describe('website previews', () => {
  afterEach(() => {
    vi.resetModules();
    process.env = { ...ORIGINAL_ENV };
  });

  it('may use staging, by their exact address only', async () => {
    const { isPreviewOrigin } = await load('staging');
    expect(isPreviewOrigin('https://web-web-pr-1238.up.railway.app')).toBe(true);
    for (const origin of [
      'http://web-web-pr-1238.up.railway.app',
      'https://web-web-pr-1238.up.railway.app.evil.example',
      'https://evil-web-web-pr-1238.up.railway.app',
      'https://web-web-pr-.up.railway.app',
      'https://other.up.railway.app',
    ]) expect(isPreviewOrigin(origin), origin).toBe(false);
  });

  it('are never let into production', async () => {
    const { isPreviewOrigin, PREVIEW_ORIGINS } = await load('prod');
    expect(PREVIEW_ORIGINS).toEqual([]);
    expect(isPreviewOrigin('https://web-web-pr-1238.up.railway.app')).toBe(false);
  });
});
