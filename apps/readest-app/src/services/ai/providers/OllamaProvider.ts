import type { LanguageModel, EmbeddingModel } from 'ai';
import type { AIProvider, AISettings, AIProviderName } from '../types';
import { aiLogger } from '../logger';
import { AI_TIMEOUTS } from '../utils/retry';
import { getAIFetch } from '../utils/httpFetch';
import {
  createLazyEmbeddingModel,
  createLazyLanguageModel,
  type EmbeddingModelV3Like,
  type LanguageModelV3Like,
} from './lazyModel';

let ollamaModulePromise: Promise<typeof import('ai-sdk-ollama')> | null = null;
const loadOllamaSdk = () => (ollamaModulePromise ??= import('ai-sdk-ollama'));

type OllamaClient = Awaited<ReturnType<typeof loadOllamaSdk>>['createOllama'] extends (
  ...args: never[]
) => infer R
  ? R
  : never;

/**
 * Provider for a local (or LAN) Ollama instance.
 *
 * All outbound HTTP — both the streaming chat/embedding traffic going
 * through ai-sdk-ollama and the lightweight `/api/tags` probes used by
 * the availability/health checks — goes through {@link getAIFetch}. In
 * the Tauri app that hands the request off to the Rust HTTP transport
 * (no CORS preflight, no Android cleartext restriction); on the web
 * build it falls back to `window.fetch`.
 */
export class OllamaProvider implements AIProvider {
  id: AIProviderName = 'ollama';
  name = 'Ollama (Local)';
  requiresAuth = false;

  private clientPromise: Promise<OllamaClient> | null = null;
  private settings: AISettings;
  private httpFetch: typeof fetch;

  constructor(settings: AISettings) {
    this.settings = settings;
    this.httpFetch = getAIFetch();
    aiLogger.provider.init('ollama', settings.ollamaModel || 'llama3.2');
  }

  private getClient(): Promise<OllamaClient> {
    this.clientPromise ??= loadOllamaSdk().then(({ createOllama }) =>
      createOllama({
        baseURL: this.settings.ollamaBaseUrl || 'http://127.0.0.1:11434',
        fetch: this.httpFetch,
      }),
    );
    return this.clientPromise;
  }

  getModel(): LanguageModel {
    const modelId = this.settings.ollamaModel || 'llama3.2';
    return createLazyLanguageModel('ollama', modelId, async () => {
      const client = await this.getClient();
      return client(modelId) as LanguageModelV3Like;
    });
  }

  getEmbeddingModel(): EmbeddingModel {
    const modelId = this.settings.ollamaEmbeddingModel || 'nomic-embed-text';
    return createLazyEmbeddingModel('ollama', modelId, async () => {
      const client = await this.getClient();
      return client.embeddingModel(modelId) as EmbeddingModelV3Like;
    });
  }

  async isAvailable(): Promise<boolean> {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), AI_TIMEOUTS.OLLAMA_CONNECT);
      const response = await this.httpFetch(`${this.settings.ollamaBaseUrl}/api/tags`, {
        signal: controller.signal,
      });
      clearTimeout(timeout);
      return response.ok;
    } catch {
      return false;
    }
  }

  async healthCheck(): Promise<boolean> {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), AI_TIMEOUTS.HEALTH_CHECK);
      const response = await this.httpFetch(`${this.settings.ollamaBaseUrl}/api/tags`, {
        signal: controller.signal,
      });
      clearTimeout(timeout);
      if (!response.ok) return false;
      const data = await response.json();
      const modelName = this.settings.ollamaModel?.split(':')[0] ?? '';
      const embeddingModelName = this.settings.ollamaEmbeddingModel?.split(':')[0] ?? '';
      return (
        data.models?.some((m: { name: string }) => m.name.includes(modelName)) &&
        data.models?.some((m: { name: string }) => m.name.includes(embeddingModelName))
      );
    } catch (e) {
      aiLogger.provider.error('ollama', (e as Error).message);
      return false;
    }
  }
}
