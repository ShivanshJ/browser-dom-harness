import {
  detectProviderFromApiKey,
  type DetectedProvider,
  type OpenAiClientConfig,
} from '../src/index.js';

interface LlmConfigFormElements {
  apiKeyInput: HTMLInputElement;
  baseUrlInput: HTMLInputElement;
  modelInput: HTMLInputElement;
  statusEl: HTMLElement;
}

export interface LlmConfigForm {
  /** Returns a user-facing problem, or null when the form describes a usable endpoint. */
  validate(): string | null;
  read(): OpenAiClientConfig;
}

const IDLE_STATUS = 'Paste an API key and the provider is detected automatically.';

/**
 * Wires the key/base URL/model inputs so a recognised key fills in the endpoint and model,
 * while anything the user typed themselves is never overwritten.
 */
export function bindLlmConfigForm(elements: LlmConfigFormElements): LlmConfigForm {
  const { apiKeyInput, baseUrlInput, modelInput, statusEl } = elements;
  let baseUrlEditedByUser = false;
  let modelEditedByUser = false;

  const showStatus = (text: string, warning = false) => {
    statusEl.textContent = text;
    statusEl.classList.toggle('is-warning', warning);
  };

  const applyDetection = (provider: DetectedProvider) => {
    if (!baseUrlEditedByUser) {
      baseUrlInput.value = provider.baseURL;
    }
    if (!modelEditedByUser) {
      modelInput.value = provider.defaultModel;
    }
    showStatus(`Detected ${provider.label}. Using ${baseUrlInput.value}.`);
  };

  const clearAutoFilledValues = () => {
    if (!baseUrlEditedByUser) {
      baseUrlInput.value = '';
    }
    if (!modelEditedByUser) {
      modelInput.value = '';
    }
  };

  const onApiKeyChanged = () => {
    const apiKey = apiKeyInput.value.trim();
    if (!apiKey) {
      clearAutoFilledValues();
      showStatus(IDLE_STATUS);
      return;
    }
    const provider = detectProviderFromApiKey(apiKey);
    if (provider) {
      applyDetection(provider);
      return;
    }
    clearAutoFilledValues();
    showStatus(
      'Key not recognised. Enter the OpenAI-compatible base URL and model of your provider.',
      true,
    );
  };

  apiKeyInput.addEventListener('input', onApiKeyChanged);
  baseUrlInput.addEventListener('input', () => {
    baseUrlEditedByUser = baseUrlInput.value.trim() !== '';
  });
  modelInput.addEventListener('input', () => {
    modelEditedByUser = modelInput.value.trim() !== '';
  });

  return {
    validate() {
      const hasKey = apiKeyInput.value.trim() !== '';
      const hasBaseUrl = baseUrlInput.value.trim() !== '';
      if (!hasKey && !hasBaseUrl) {
        return 'Enter an API key, or a base URL for a keyless local endpoint.';
      }
      if (!hasBaseUrl) {
        return 'Key not recognised: enter your provider\u2019s OpenAI-compatible base URL.';
      }
      if (!modelInput.value.trim()) {
        return 'Enter a model id for this provider.';
      }
      return null;
    },
    read() {
      return {
        baseURL: baseUrlInput.value.trim(),
        apiKey: apiKeyInput.value.trim(),
        model: modelInput.value.trim(),
      };
    },
  };
}
