import type { Config } from '../config.js';
import { MockLlmProvider } from './mock.js';
import { OpenAICompatibleProvider } from './openai.js';
import type { LlmProvider } from './types.js';

export function createLlm(cfg: Config['llm']): LlmProvider {
  if (cfg.provider === 'openai') {
    if (!cfg.apiKey) throw new Error('LLM_PROVIDER=openai requires LLM_API_KEY / OPENROUTER_API_KEY / OPENAI_API_KEY');
    return new OpenAICompatibleProvider({ apiKey: cfg.apiKey, baseUrl: cfg.baseUrl, model: cfg.model });
  }
  return new MockLlmProvider();
}

export type { LlmProvider, PairScore, PersonCard } from './types.js';
export { MockLlmProvider } from './mock.js';
