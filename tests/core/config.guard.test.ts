import { describe, expect, it } from 'vitest';
import { parseConfig } from '../../src/core/config.js';

// parseConfig is pure over the env object it's given — no process.env mutation.
function baseEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'local',
    PORT: '8000',
    LOG_LEVEL: 'silent',
    CORS_ORIGINS: 'http://localhost:3000',
    DATABASE_URL: 'postgresql://test:test@localhost:5432/test',
    SUPABASE_URL: 'https://test.supabase.co',
    SUPABASE_ANON_KEY: 'test-anon-key',
    SUPABASE_JWT_SECRET: 'x'.repeat(32),
    ...overrides,
  } as NodeJS.ProcessEnv;
}

it('accepts a blank optional App Store ID without allowing invalid IDs', () => {
  expect(parseConfig(baseEnv({ APP_STORE_APP_ID: ' ' })).APP_STORE_APP_ID).toBeUndefined();
  expect(parseConfig(baseEnv({ APP_STORE_APP_ID: '1234' })).APP_STORE_APP_ID).toBe(1234);
  expect(() => parseConfig(baseEnv({ APP_STORE_APP_ID: '0' }))).toThrow();
});

it('reads and writes unless DB_READ_ONLY says otherwise, and does not start on a misspelt one', () => {
  for (const unset of [undefined, '', 'off']) expect(parseConfig(baseEnv({ DB_READ_ONLY: unset })).DB_READ_ONLY).toBe(false);
  expect(parseConfig(baseEnv({ DB_READ_ONLY: 'on' })).DB_READ_ONLY).toBe(true);
  for (const wrong of ['onn', 'ON', 'true', 'yes', ' on']) expect(() => parseConfig(baseEnv({ DB_READ_ONLY: wrong }))).toThrow(/DB_READ_ONLY/);
});

it('keeps billing management available when checkout URLs or webhook settings are incomplete', () => {
  const parsed = parseConfig(baseEnv({
    NODE_ENV: 'prod', SUPABASE_SMS_HOOK_SECRET: 'x'.repeat(32),
    STRIPE_SECRET_KEY: 'sk_live_fixture', STRIPE_CANCEL_URL: 'not a URL',
  }));
  expect(parsed.STRIPE_SECRET_KEY).toBe('sk_live_fixture');
  expect(parsed.STRIPE_CANCEL_URL).toBeUndefined();
  expect(parsed.STRIPE_WEBHOOK_SECRET).toBeUndefined();
});

describe('config guard: REGRESSION_* flags are local-only', () => {
  it('allows REGRESSION_DETERMINISTIC=1 in local', () => {
    expect(() => parseConfig(baseEnv({ NODE_ENV: 'local', REGRESSION_DETERMINISTIC: '1' }))).not.toThrow();
  });

  it('throws when REGRESSION_FAST_TIMERS=1 in staging', () => {
    expect(() => parseConfig(baseEnv({ NODE_ENV: 'staging', REGRESSION_FAST_TIMERS: '1' })))
      .toThrow(/REGRESSION_FAST_TIMERS/);
  });

  it('throws when a REGRESSION_* flag is set in prod', () => {
    expect(() => parseConfig(baseEnv({
      NODE_ENV: 'prod',
      REGRESSION_DETERMINISTIC: '1',
      DOCS_ENABLED: 'false',
      SUPABASE_SMS_HOOK_SECRET: 'secret',
    }))).toThrow(/REGRESSION_DETERMINISTIC/);
  });

  it('does not throw when no REGRESSION_* flag is set outside local', () => {
    expect(() => parseConfig(baseEnv({
      NODE_ENV: 'prod',
      DOCS_ENABLED: 'false',
      SUPABASE_SMS_HOOK_SECRET: 'secret',
    }))).not.toThrow();
  });
});

it('takes any card at the shown price unless the card country check is switched on', () => {
  expect(parseConfig(baseEnv()).STORE_CARD_COUNTRY_CHECK_ENABLED).toBe(false);
  expect(parseConfig(baseEnv({ STORE_CARD_COUNTRY_CHECK_ENABLED: 'true' })).STORE_CARD_COUNTRY_CHECK_ENABLED).toBe(true);
});

describe('database resilience configuration', () => {
  it('rejects unsafe or nonsensical database limits', () => {
    expect(() => parseConfig(baseEnv({ DB_POOL_MAX: '0' }))).toThrow(/DB_POOL_MAX/);
    expect(() => parseConfig(baseEnv({ DB_POOL_MAX: '31' }))).toThrow(/DB_POOL_MAX/);
    expect(() => parseConfig(baseEnv({ DB_ACQUIRE_TIMEOUT_MS: '50' })))
      .toThrow(/DB_ACQUIRE_TIMEOUT_MS/);
    expect(() => parseConfig(baseEnv({ DB_WATCHDOG_FAILURES: '0' })))
      .toThrow(/DB_WATCHDOG_FAILURES/);
  });
});

describe('hosted Auth resilience configuration', () => {
  it('rejects invalid Auth limits and deadlines', () => {
    expect(() => parseConfig(baseEnv({ AUTH_INFLIGHT_LIMIT: '0' })))
      .toThrow(/AUTH_INFLIGHT_LIMIT/);
    expect(() => parseConfig(baseEnv({ AUTH_QUEUE_LIMIT: '-1' })))
      .toThrow(/AUTH_QUEUE_LIMIT/);
    expect(() => parseConfig(baseEnv({ AUTH_REQUEST_TIMEOUT_MS: '100' })))
      .toThrow(/AUTH_REQUEST_TIMEOUT_MS/);
  });
});

describe('Supabase Auth IP forwarding configuration', () => {
  it('requires a modern server-only Supabase secret key when enabled', () => {
    expect(() => parseConfig(baseEnv({
      SUPABASE_AUTH_IP_FORWARDING_ENABLED: 'true',
    }))).toThrow(/SUPABASE_SECRET_KEY/);

    expect(() => parseConfig(baseEnv({
      SUPABASE_AUTH_IP_FORWARDING_ENABLED: 'true',
      SUPABASE_SECRET_KEY: 'legacy-service-role-key',
    }))).toThrow(/sb_secret_/);
  });
});

describe('campaign quiz media environment configuration', () => {
  const hostedEnv = {
    NODE_ENV: 'staging',
    DOCS_ENABLED: 'false',
    SUPABASE_SMS_HOOK_SECRET: 'test-hook-secret',
  } as const;

  it('rejects a media base from another environment', () => {
    expect(() => parseConfig(baseEnv({
      ...hostedEnv,
      SUPABASE_URL: 'https://staging-project.supabase.co',
      CAMPAIGN_QUIZ_ASSET_BASE_URL: 'https://production-project.supabase.co',
    }))).toThrow(/this environment's Supabase project/);
  });
});

describe('retention email experiment configuration', () => {
  it('rejects inverted inactivity and send windows', () => {
    expect(() => parseConfig(baseEnv({
      RETENTION_EMAIL_MIN_INACTIVE_DAYS: '7',
      RETENTION_EMAIL_MAX_INACTIVE_DAYS: '3',
    }))).toThrow(/RETENTION_EMAIL_MIN_INACTIVE_DAYS/);
    expect(() => parseConfig(baseEnv({
      RETENTION_EMAIL_MIN_LEAD_HOURS: '24',
      RETENTION_EMAIL_MAX_LEAD_HOURS: '18',
    }))).toThrow(/RETENTION_EMAIL_MIN_LEAD_HOURS/);
    expect(() => parseConfig(baseEnv({
      DORMANT_COMEBACK_EMAIL_MIN_INACTIVE_DAYS: '90',
      DORMANT_COMEBACK_EMAIL_MAX_INACTIVE_DAYS: '14',
    }))).toThrow(/DORMANT_COMEBACK_EMAIL_MIN_INACTIVE_DAYS/);
  });

  it('allows a Weekend League email lead window up to seven days', () => {
    const parsed = parseConfig(baseEnv({
      RETENTION_EMAIL_MIN_LEAD_HOURS: '18',
      RETENTION_EMAIL_MAX_LEAD_HOURS: '120',
    }));

    expect(parsed.RETENTION_EMAIL_MAX_LEAD_HOURS).toBe(120);
  });

  it('rejects malformed canary user IDs and excessive rollout caps', () => {
    expect(() => parseConfig(baseEnv({
      RETENTION_EMAIL_USER_ID_ALLOWLIST: 'not-a-user-id',
    }))).toThrow(/RETENTION_EMAIL_USER_ID_ALLOWLIST/);
    expect(() => parseConfig(baseEnv({
      RETENTION_EMAIL_ASSIGNMENT_CAP: '10001',
    }))).toThrow(/RETENTION_EMAIL_ASSIGNMENT_CAP/);
  });
});
