/** The rules of app-telemetry.secrets.ts as the server applies them, whichever field a text came in. */
import { cleanText, normalizePath } from '../../core/analytics/first-party.js';
import { cleanField, cleanMessage, cleanStack } from './app-telemetry.secrets.js';

const MAX_STACK_LINES = 120;
const MAX_SCREEN = 300;
/** The rules look a little past every limit. */
const EDGE = 1_000;

const stored = (clean: (value: string, max: number) => string) => (value: string, max: number): string =>
  cleanText(clean(cleanText(value, max + EDGE), max), max);

export const safeText = stored(cleanMessage);
export const safeField = stored(cleanField);
export const safeStack = stored((value, max) => cleanStack(value, max, MAX_STACK_LINES));

/** One name per screen, not per match, player or level. */
export function screenName(path: string): string {
  const clean = safeText(normalizePath(path.split(/[?#]/)[0] ?? '').replace(/\/\d+(?=\/|$)/g, '/:id'), MAX_SCREEN);
  return clean.length > 1 ? clean.replace(/\/+$/, '') : clean;
}
