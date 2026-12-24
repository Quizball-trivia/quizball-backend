import { randomUUID } from 'node:crypto';

export const INSTALL = '00000000-0000-4000-8000-0000000000a1';

export function phone(overrides: Record<string, unknown> = {}) {
  return {
    id: randomUUID(), install: INSTALL, started: Date.now() - 60_000, platform: 'android', os: '14', model: 'Moonphone 3', memoryMb: 3800,
    appVersion: '1.1.0', build: '42', update: null, locale: 'en', graphics: '2d', test: false, ...overrides,
  };
}

export function problem(session: string, overrides: Record<string, unknown> = {}) {
  return {
    id: randomUUID(), at: Date.now() - 1_000, kind: 'js_error', fatal: false, name: 'TypeError', message: 'zorb is not a function',
    stack: 'TypeError: zorb is not a function\n    at spinZorb (address at index.android.bundle:1:12345)', screen: '/zorb', trail: [[900, 't', 'Spin']],
    session, version: { appVersion: '1.1.0', build: '42', update: null }, info: { round: 3 }, ...overrides,
  };
}

export function batch(overrides: Record<string, unknown> = {}) {
  return { v: 1, session: phone(), seq: 0, steps: [[100, 's', '/play'], [500, 't', 'Play', '0.52,0.81']], problems: [], ...overrides };
}
