export interface DetectedProvider {
  id: string;
  label: string;
  baseURL: string;
  defaultModel: string;
}

interface ProviderRule extends DetectedProvider {
  keyPrefix: string;
}

/** Ordered most specific first: `sk-or-` and `sk-ant-` must win over the generic `sk-`. */
const PROVIDER_RULES: readonly ProviderRule[] = [
  {
    id: 'openrouter',
    label: 'OpenRouter',
    keyPrefix: 'sk-or-',
    baseURL: 'https://openrouter.ai/api/v1',
    defaultModel: 'openai/gpt-4o-mini',
  },
  {
    id: 'groq',
    label: 'Groq',
    keyPrefix: 'gsk_',
    baseURL: 'https://api.groq.com/openai/v1',
    defaultModel: 'llama-3.3-70b-versatile',
  },
  {
    id: 'gemini',
    label: 'Google Gemini',
    keyPrefix: 'AIza',
    baseURL: 'https://generativelanguage.googleapis.com/v1beta/openai',
    defaultModel: 'gemini-2.0-flash',
  },
  {
    id: 'xai',
    label: 'xAI',
    keyPrefix: 'xai-',
    baseURL: 'https://api.x.ai/v1',
    defaultModel: 'grok-3-mini',
  },
  {
    id: 'openai',
    label: 'OpenAI',
    keyPrefix: 'sk-',
    baseURL: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4o-mini',
  },
];

/** Prefixes of keys we recognise but cannot serve through an OpenAI-compatible endpoint. */
const UNSUPPORTED_KEY_PREFIXES = ['sk-ant-'];

/**
 * Guesses the OpenAI-compatible provider from an API key prefix.
 * Returns null when the key is unrecognised, so the caller can ask for a base URL.
 */
export function detectProviderFromApiKey(apiKey: string): DetectedProvider | null {
  const key = apiKey.trim();
  if (!key || UNSUPPORTED_KEY_PREFIXES.some((prefix) => key.startsWith(prefix))) {
    return null;
  }
  const rule = PROVIDER_RULES.find((candidate) => key.startsWith(candidate.keyPrefix));
  if (!rule) {
    return null;
  }
  const { id, label, baseURL, defaultModel } = rule;
  return { id, label, baseURL, defaultModel };
}
