// @vitest-environment happy-dom
import { describe, test, expect, vi, beforeEach } from 'vitest';

// mock fetch for provider tests
const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

// mock logger
vi.mock('@/services/ai/logger', () => ({
  aiLogger: {
    provider: {
      init: vi.fn(),
      error: vi.fn(),
    },
  },
}));

// mock ai-sdk-ollama
const mockOllamaDoGenerate = vi.fn(async () => ({ ok: true }));
const mockOllamaDoEmbed = vi.fn(async () => ({ embeddings: [[0.1, 0.2]] }));
const mockCreateOllama = vi.fn(() => {
  const ollamaFn = Object.assign(
    vi.fn((modelId: string) => ({
      specificationVersion: 'v3',
      provider: 'ollama',
      modelId,
      supportedUrls: {},
      doGenerate: mockOllamaDoGenerate,
      doStream: vi.fn(),
    })),
    {
      embeddingModel: vi.fn((modelId: string) => ({
        specificationVersion: 'v3',
        provider: 'ollama',
        modelId,
        maxEmbeddingsPerCall: 4,
        supportsParallelCalls: true,
        doEmbed: mockOllamaDoEmbed,
      })),
    },
  );
  return ollamaFn;
});
vi.mock('ai-sdk-ollama', () => ({
  createOllama: mockCreateOllama,
}));

// mock @ai-sdk/openai-compatible so OpenRouterProvider can be constructed
// without going over the network during unit tests.
const mockOpenRouterDoGenerate = vi.fn(async () => ({ ok: 'openrouter' }));
const mockOpenRouterDoEmbed = vi.fn(async () => ({ embeddings: [[0.3, 0.4]] }));
const mockCreateOpenAICompatible = vi.fn(() => ({
  chatModel: vi.fn((modelId: string) => ({
    specificationVersion: 'v3',
    provider: 'openrouter',
    modelId,
    supportedUrls: {},
    doGenerate: mockOpenRouterDoGenerate,
    doStream: vi.fn(),
  })),
  textEmbeddingModel: vi.fn((modelId: string) => ({
    specificationVersion: 'v3',
    provider: 'openrouter',
    modelId,
    maxEmbeddingsPerCall: 16,
    supportsParallelCalls: true,
    doEmbed: mockOpenRouterDoEmbed,
  })),
}));
vi.mock('@ai-sdk/openai-compatible', () => ({
  createOpenAICompatible: mockCreateOpenAICompatible,
}));

import { OllamaProvider } from '@/services/ai/providers/OllamaProvider';
import { OpenRouterProvider } from '@/services/ai/providers/OpenRouterProvider';
import { getAIProvider } from '@/services/ai/providers';
import type { AISettings } from '@/services/ai/types';
import { DEFAULT_AI_SETTINGS } from '@/services/ai/constants';

describe('OllamaProvider', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test('should create provider with default settings', () => {
    const settings: AISettings = { ...DEFAULT_AI_SETTINGS, enabled: true };
    const provider = new OllamaProvider(settings);

    expect(provider.id).toBe('ollama');
    expect(provider.name).toBe('Ollama (Local)');
    expect(provider.requiresAuth).toBe(false);
  });

  test('isAvailable should return true when Ollama responds', async () => {
    mockFetch.mockResolvedValueOnce({ ok: true });
    const settings: AISettings = { ...DEFAULT_AI_SETTINGS, enabled: true };
    const provider = new OllamaProvider(settings);

    const result = await provider.isAvailable();
    expect(result).toBe(true);
  });

  test('isAvailable should return false when Ollama not running', async () => {
    mockFetch.mockRejectedValueOnce(new Error('Connection refused'));
    const settings: AISettings = { ...DEFAULT_AI_SETTINGS, enabled: true };
    const provider = new OllamaProvider(settings);

    const result = await provider.isAvailable();
    expect(result).toBe(false);
  });

  test('healthCheck should verify model exists', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () =>
        Promise.resolve({ models: [{ name: 'llama3.2:latest' }, { name: 'nomic-embed:latest' }] }),
    });
    const settings: AISettings = {
      ...DEFAULT_AI_SETTINGS,
      enabled: true,
      ollamaModel: 'llama3.2',
      ollamaEmbeddingModel: 'nomic-embed',
    };
    const provider = new OllamaProvider(settings);

    const result = await provider.healthCheck();
    expect(result).toBe(true);
  });

  test('healthCheck should return false if model not found', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () =>
        Promise.resolve({ models: [{ name: 'other-model' }, { name: 'nomic-embed:latest' }] }),
    });
    const settings: AISettings = {
      ...DEFAULT_AI_SETTINGS,
      enabled: true,
      ollamaModel: 'llama3.2',
      ollamaEmbeddingModel: 'nomic-embed',
    };
    const provider = new OllamaProvider(settings);

    const result = await provider.healthCheck();
    expect(result).toBe(false);
  });
});

describe('OpenRouterProvider', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test('should throw if no API key', () => {
    const settings: AISettings = { ...DEFAULT_AI_SETTINGS, enabled: true, provider: 'openrouter' };
    expect(() => new OpenRouterProvider(settings)).toThrow('OpenRouter API key required');
  });

  test('should create provider with API key and default base URL', () => {
    const settings: AISettings = {
      ...DEFAULT_AI_SETTINGS,
      enabled: true,
      provider: 'openrouter',
      openrouterApiKey: 'sk-or-test',
    };
    const provider = new OpenRouterProvider(settings);

    expect(provider.id).toBe('openrouter');
    expect(provider.name).toBe('OpenRouter (Custom)');
    expect(provider.requiresAuth).toBe(true);
  });

  test('isAvailable should return true if key exists', async () => {
    const settings: AISettings = {
      ...DEFAULT_AI_SETTINGS,
      enabled: true,
      provider: 'openrouter',
      openrouterApiKey: 'sk-or-test',
    };
    const provider = new OpenRouterProvider(settings);

    expect(await provider.isAvailable()).toBe(true);
  });

  test('healthCheck succeeds when /models responds OK', async () => {
    mockFetch.mockResolvedValueOnce({ ok: true, status: 200 });
    const settings: AISettings = {
      ...DEFAULT_AI_SETTINGS,
      enabled: true,
      provider: 'openrouter',
      openrouterApiKey: 'sk-or-test',
      openrouterBaseUrl: 'https://openrouter.ai/api/v1',
    };
    const provider = new OpenRouterProvider(settings);

    expect(await provider.healthCheck()).toBe(true);
    // verifies we hit `${baseUrl}/models` with the Authorization header
    expect(mockFetch).toHaveBeenCalledWith(
      'https://openrouter.ai/api/v1/models',
      expect.objectContaining({
        method: 'GET',
        headers: expect.objectContaining({ Authorization: 'Bearer sk-or-test' }),
      }),
    );
  });

  test('healthCheck returns false when /models fails', async () => {
    mockFetch.mockResolvedValueOnce({ ok: false, status: 401 });
    const settings: AISettings = {
      ...DEFAULT_AI_SETTINGS,
      enabled: true,
      provider: 'openrouter',
      openrouterApiKey: 'sk-or-bad',
    };
    const provider = new OpenRouterProvider(settings);

    expect(await provider.healthCheck()).toBe(false);
  });

  test('healthCheck strips trailing slashes from base URL', async () => {
    mockFetch.mockResolvedValueOnce({ ok: true, status: 200 });
    const settings: AISettings = {
      ...DEFAULT_AI_SETTINGS,
      enabled: true,
      provider: 'openrouter',
      openrouterApiKey: 'sk-or-test',
      openrouterBaseUrl: 'https://example.com/v1////',
    };
    const provider = new OpenRouterProvider(settings);

    await provider.healthCheck();
    expect(mockFetch).toHaveBeenCalledWith('https://example.com/v1/models', expect.any(Object));
  });
});

describe('getAIProvider', () => {
  test('should return OllamaProvider for ollama', () => {
    const settings: AISettings = { ...DEFAULT_AI_SETTINGS, enabled: true, provider: 'ollama' };
    const provider = getAIProvider(settings);

    expect(provider.id).toBe('ollama');
  });

  test('should return OpenRouterProvider for openrouter', () => {
    const settings: AISettings = {
      ...DEFAULT_AI_SETTINGS,
      enabled: true,
      provider: 'openrouter',
      openrouterApiKey: 'sk-or-test',
    };
    const provider = getAIProvider(settings);

    expect(provider.id).toBe('openrouter');
  });

  test('getAIProvider throws when openrouter has no API key', () => {
    const settings: AISettings = {
      ...DEFAULT_AI_SETTINGS,
      enabled: true,
      provider: 'openrouter',
    };
    expect(() => getAIProvider(settings)).toThrow('API key required for OpenRouter');
  });

  test('should throw for unknown provider', () => {
    const settings = {
      ...DEFAULT_AI_SETTINGS,
      enabled: true,
      provider: 'unknown' as unknown,
    } as AISettings;

    expect(() => getAIProvider(settings)).toThrow('Unknown provider');
  });

  test('lazily loads AI SDK clients only when model execution runs', async () => {
    vi.clearAllMocks();
    const ollama = new OllamaProvider({
      ...DEFAULT_AI_SETTINGS,
      enabled: true,
      provider: 'ollama',
      ollamaModel: 'llama3.2',
      ollamaEmbeddingModel: 'nomic-embed-text',
    });
    const openrouter = new OpenRouterProvider({
      ...DEFAULT_AI_SETTINGS,
      enabled: true,
      provider: 'openrouter',
      openrouterApiKey: 'sk-or-test',
      openrouterModel: 'openai/gpt-4o-mini',
      openrouterEmbeddingModel: 'openai/text-embedding-3-small',
    });

    const ollamaChat = ollama.getModel();
    const ollamaEmbed = ollama.getEmbeddingModel();
    const openrouterChat = openrouter.getModel();
    const openrouterEmbed = openrouter.getEmbeddingModel();
    expect(mockCreateOllama).not.toHaveBeenCalled();
    expect(mockCreateOpenAICompatible).not.toHaveBeenCalled();

    if (typeof ollamaChat === 'string' || ollamaChat.specificationVersion !== 'v3') {
      throw new Error('Expected v3 ollama chat model');
    }
    if (typeof ollamaEmbed === 'string' || ollamaEmbed.specificationVersion !== 'v3') {
      throw new Error('Expected v3 ollama embedding model');
    }
    if (typeof openrouterChat === 'string' || openrouterChat.specificationVersion !== 'v3') {
      throw new Error('Expected v3 openrouter chat model');
    }
    if (typeof openrouterEmbed === 'string' || openrouterEmbed.specificationVersion !== 'v3') {
      throw new Error('Expected v3 openrouter embedding model');
    }

    await ollamaChat.doGenerate({} as never);
    await ollamaEmbed.doEmbed({} as never);
    await openrouterChat.doGenerate({} as never);
    await openrouterEmbed.doEmbed({} as never);

    expect(mockCreateOllama).toHaveBeenCalledTimes(1);
    expect(mockOllamaDoGenerate).toHaveBeenCalledTimes(1);
    expect(mockOllamaDoEmbed).toHaveBeenCalledTimes(1);
    expect(mockCreateOpenAICompatible).toHaveBeenCalledTimes(1);
    expect(mockOpenRouterDoGenerate).toHaveBeenCalledTimes(1);
    expect(mockOpenRouterDoEmbed).toHaveBeenCalledTimes(1);
  });
});
