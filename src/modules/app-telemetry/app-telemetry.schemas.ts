/** The wire format of POST /api/v1/app/telemetry. Texts that are too long are cut, never refused, and leave here cleaned. */
import { z } from 'zod';
import { cleanText, isUuidShaped } from '../../core/analytics/first-party.js';
import { safeField, safeStack, safeText, screenName } from './app-telemetry.clean.js';

export const STEP_KINDS = ['s', 't', 'd', 'r', 'e', 'a', 'n', 'l', 'p'] as const;
export type StepKind = (typeof STEP_KINDS)[number];
export const PROBLEM_KINDS = ['js_error', 'promise', 'render', 'native_crash', 'freeze', 'memory', 'exit'] as const;
export type ProblemKind = (typeof PROBLEM_KINDS)[number];

export const MAX_STEPS = 400;
export const MAX_PROBLEMS = 10;
export const MAX_TRAIL = 40;
const MAX_MS = 14 * 24 * 60 * 60 * 1000;
const MAX_INFO_KEYS = 40;
/** Keys are written in the app's code, never by a person. Text only under these: under any other it could be anything. */
const INFO_KEY = /^[a-z]\w{0,39}$/i;
const INFO_TEXTS: ReadonlySet<string> = new Set(['reason', 'signal']);
const SENSITIVE_KEY = /mail|phone|mobile|pass|pwd|token|secret|key|jwt|cookie|credential|session|code|otp|pin$|nick|user_?name/i;

const text = (max: number) => z.string().transform((value) => safeText(value, max));
const field = (max: number) => z.string().transform((value) => safeField(value, max));
const optionalField = (max: number) => field(max).nullish().transform((value) => value || null);
const uuid = z.string().uuid().transform((value) => value.toLowerCase());
const epochMs = z.number().finite();

export type Step = [ms: number, kind: StepKind, name: string, extra?: string];

function stepName(kind: StepKind, name: string): string {
  if (kind === 's' || kind === 'l') return cleanText(screenName(cleanText(name, 300)), 80);
  if (kind === 'p' && isUuidShaped(name)) return name.toLowerCase();
  return safeText(name, 80);
}

const stepSchema = z
  .tuple([z.number().finite(), z.enum(STEP_KINDS), z.string()])
  .rest(z.union([z.string(), z.number(), z.null()]))
  .transform(([ms, kind, name, extra]): Step => {
    const at = Math.round(Math.min(Math.max(ms, 0), MAX_MS));
    return extra === undefined || extra === null || extra === ''
      ? [at, kind, stepName(kind, name)]
      : [at, kind, stepName(kind, name), safeText(String(extra), 60)];
  });

const isList = (value: unknown, max: number, item: (entry: unknown) => boolean = () => true) =>
  Array.isArray(value) && value.length <= max && value.every(item);
const isStep = (value: unknown) => Array.isArray(value) && (value.length === 3 || value.length === 4);

/** Sizes only, before the schema looks at every element: zod reads a list of thousands to the end before it refuses it. */
export function fitsLimits(body: unknown): boolean {
  if (typeof body !== 'object' || body === null) return false;
  const { steps, problems } = body as { steps?: unknown; problems?: unknown };
  return isList(steps, MAX_STEPS, isStep) && isList(problems, MAX_PROBLEMS, (problem) => {
    const trail = (problem as { trail?: unknown } | null)?.trail;
    return trail === undefined || trail === null || isList(trail, MAX_TRAIL, isStep);
  });
}

const infoSchema = z.record(z.unknown()).nullish().transform((input) => {
  const kept: Record<string, string | number | boolean> = {};
  let keys = 0;
  for (const [key, value] of Object.entries(input ?? {})) {
    if (keys >= MAX_INFO_KEYS) break;
    if (!INFO_KEY.test(key) || SENSITIVE_KEY.test(key)) continue;
    if (typeof value === 'string' && INFO_TEXTS.has(key)) kept[key] = safeText(value, 300);
    else if (typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) kept[key] = value;
    else continue;
    keys += 1;
  }
  return kept;
});

const problemSchema = z.object({
  id: uuid,
  at: epochMs,
  kind: z.enum(PROBLEM_KINDS),
  fatal: z.boolean(),
  name: text(120).nullish().transform((value) => value ?? ''),
  message: text(1000).nullish().transform((value) => value ?? ''),
  stack: z.string().transform((value) => safeStack(value, 12_000)).nullish().transform((value) => value ?? ''),
  screen: z.string().transform((value) => cleanText(screenName(cleanText(value, 300)), 80)).nullish().transform((value) => value ?? ''),
  trail: z.array(stepSchema).max(MAX_TRAIL).nullish().transform((value) => value ?? []),
  session: uuid,
  version: z.object({ appVersion: field(40), build: optionalField(40), update: optionalField(80) }).nullish(),
  info: infoSchema,
});
export const telemetrySchema = z.object({
  v: z.literal(1),
  session: z.object({
    id: uuid,
    install: uuid,
    started: epochMs,
    platform: z.enum(['ios', 'android']),
    os: optionalField(40),
    model: optionalField(80),
    memoryMb: z.number().finite().nullish().transform((value) => (value && value > 0 ? Math.min(Math.round(value), 1_000_000) : null)),
    appVersion: field(40),
    build: optionalField(40),
    update: optionalField(80),
    locale: optionalField(20),
    graphics: optionalField(60),
    test: z.boolean().default(false),
  }),
  seq: z.number().int().min(0).max(1_000_000),
  steps: z.array(stepSchema).max(MAX_STEPS),
  problems: z.array(problemSchema).max(MAX_PROBLEMS),
});

export type Telemetry = z.infer<typeof telemetrySchema>;
export type TelemetryProblem = Telemetry['problems'][number];
