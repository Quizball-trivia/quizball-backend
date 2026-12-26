import Anthropic from '@anthropic-ai/sdk';
import { config } from '../../core/config.js';
import { logger } from '../../core/logger.js';
import { checksEnabled, type OpenQuestion } from './open-answers.check.js';
import { askSeat, jsonIn, onSeat } from './open-answers.seat.js';

const LANGUAGES: Record<string, string> = {
  ka: 'Georgian', es: 'Spanish', tr: 'Turkish', ru: 'Russian', pt: 'Brazilian Portuguese', de: 'German', fr: 'French', el: 'Greek', it: 'Italian', id: 'Indonesian', ar: 'Arabic',
};
export type NameWriter = (question: OpenQuestion, name: string) => Promise<Record<string, string> | null>;

/** Pure: a model's reply as a name in every language; null when one is missing. */
export function namesOf(value: unknown): Record<string, string> | null {
  const raw = value as Record<string, unknown> | null;
  if (!raw || typeof raw !== 'object') return null;
  const out: Record<string, string> = {};
  for (const locale of Object.keys(LANGUAGES)) {
    const text = raw[locale];
    if (typeof text !== 'string' || !text.trim()) return null;
    out[locale] = text.trim().slice(0, 120);
  }
  return out;
}

const SYSTEM = `You write the name of one answer of a football quiz as fans and newspapers of each country write it: ${Object.entries(LANGUAGES).map(([code, language]) => `${language} (${code})`).join(', ')}. Use the native script for ka, ru, el and ar. Where a language uses the English or original name, repeat it. No notes, no brackets.`;
const SPELLINGS = Object.fromEntries(Object.keys(LANGUAGES).map((code) => [code, { type: 'string' }]));

/** The name of one answer as fans of each language write it. For a person's work in HQ, never while a player waits. */
export const writeNames: NameWriter = async (question, name) => {
  if (!checksEnabled()) return null;
  const user = JSON.stringify({ question: question.question, an_answer_is: question.kind, answer: name });
  try {
    if (onSeat()) return namesOf(jsonIn((await askSeat({ system: SYSTEM, user, schema: SPELLINGS, timeoutMs: 20_000 })).text));
    const client = new Anthropic({ apiKey: config.ANTHROPIC_API_KEY, maxRetries: 0 });
    const response = await client.messages.create({
      model: config.ANSWER_CHECK_MODEL,
      max_tokens: 2_000,
      system: SYSTEM,
      output_config: {
        effort: 'low',
        format: { type: 'json_schema', schema: { type: 'object', properties: SPELLINGS, required: Object.keys(LANGUAGES), additionalProperties: false } },
      },
      messages: [{ role: 'user', content: user }],
    }, { timeout: 20_000 });
    if (response.stop_reason !== 'end_turn') return null;
    return namesOf(JSON.parse(response.content.find((b): b is Anthropic.TextBlock => b.type === 'text')?.text ?? 'null'));
  } catch (error) {
    logger.warn({ err: error }, 'Names of an answer were not written');
    return null;
  }
};
