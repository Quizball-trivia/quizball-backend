import { describe, expect, it } from 'vitest';
import { assertLocalUrl, assertTarget } from '../../scripts/chaos/room-fleet-oracle.js';

describe('six-player fleet guard and independent oracle', () => {
  it.each([
    'https://api.quizball.io',
    'http://127.0.0.1.evil.test',
  ])('blocks nonlocal fixture URL %s', (u) => expect(() => assertLocalUrl(u)).toThrow());
  it('does not accept the staging name with a different port or scheme', () => {
    expect(() =>
      assertTarget('http://api-staging.quizball.io', 'staging', 'http://api-staging.quizball.io'),
    ).toThrow();
    expect(() =>
      assertTarget('https://api-staging.quizball.io:444', 'staging', 'https://api-staging.quizball.io:444'),
    ).toThrow();
  });
  it('binds credentials to the API origin', () =>
    expect(() => assertTarget('http://localhost:8050', 'local', 'http://localhost:8040')).toThrow());
  it('allows exact local and staging origins', () => {
    assertTarget('http://127.0.0.1:8050', 'local', 'http://127.0.0.1:8050');
    assertTarget('https://api-staging.quizball.io', 'staging', 'https://api-staging.quizball.io');
  });
});
