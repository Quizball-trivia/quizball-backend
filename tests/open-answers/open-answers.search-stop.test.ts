import { afterEach, expect, it, vi } from 'vitest';

const create = vi.hoisted(() => vi.fn());
vi.mock('@anthropic-ai/sdk', () => {
  class Anthropic { messages = { create }; }
  return { default: Object.assign(Anthropic, { APIError: class extends Error {}, APIConnectionTimeoutError: class extends Error {} }) };
});

import { config } from '../../src/core/config.js';
import { search } from '../../src/modules/open-answers/open-answers.check.js';

const key = config.ANTHROPIC_API_KEY;
afterEach(() => { config.ANTHROPIC_API_KEY = key; });

it.each([['tool_use', 'yes'], ['schema_enforcement_failed', null], ['max_tokens', null], ['refusal', null]])(
  'a search that stops with %s gives %s', async (stop_reason, verdict) => {
    config.ANTHROPIC_API_KEY = 'test';
    const url = 'https://example.test/lumen';
    create.mockResolvedValue({ stop_reason, usage: { input_tokens: 1, output_tokens: 1 }, content: [
      { type: 'web_search_tool_result', content: [{ url }] },
      { type: 'tool_use', name: 'give_verdict', input: { verdict: 'yes', name: 'Ivo Lumen', rarity: 1, source: url } },
    ] });
    expect((await search({ question: 'q', rule: 'r', kind: 'a footballer' }, 'Ivo Lumen', 1_000))?.verdict ?? null).toBe(verdict);
  });
