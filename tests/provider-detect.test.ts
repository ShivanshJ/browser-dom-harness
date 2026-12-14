import { describe, expect, it } from 'vitest';
import { detectProviderFromApiKey } from '../src/llm/provider-detect.js';

describe('detectProviderFromApiKey', () => {
  it.each([
    ['sk-or-v1-abc123', 'openrouter', 'https://openrouter.ai/api/v1'],
    ['sk-proj-abc123', 'openai', 'https://api.openai.com/v1'],
    ['sk-abc123', 'openai', 'https://api.openai.com/v1'],
    ['gsk_abc123', 'groq', 'https://api.groq.com/openai/v1'],
    ['AIzaSyAbc123', 'gemini', 'https://generativelanguage.googleapis.com/v1beta/openai'],
    ['xai-abc123', 'xai', 'https://api.x.ai/v1'],
  ])('recognises %s', (key, id, baseURL) => {
    expect(detectProviderFromApiKey(key)).toMatchObject({ id, baseURL });
  });

  it('prefers the OpenRouter prefix over the generic OpenAI prefix', () => {
    expect(detectProviderFromApiKey('sk-or-v1-abc')?.id).toBe('openrouter');
  });

  it('trims surrounding whitespace from pasted keys', () => {
    expect(detectProviderFromApiKey('  gsk_abc123\n')?.id).toBe('groq');
  });

  it.each(['', '   ', 'random-token', 'sk-ant-api03-abc'])(
    'returns null for unrecognised key %j',
    (key) => {
      expect(detectProviderFromApiKey(key)).toBeNull();
    },
  );
});
