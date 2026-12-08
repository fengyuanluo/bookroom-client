import type { EmbeddingModel, LanguageModel } from 'ai';

export type LanguageModelV3Like = Extract<LanguageModel, { specificationVersion: 'v3' }>;
export type EmbeddingModelV3Like = Extract<EmbeddingModel, { specificationVersion: 'v3' }>;

export function createLazyLanguageModel(
  provider: string,
  modelId: string,
  load: () => Promise<LanguageModelV3Like>,
): LanguageModel {
  let pending: Promise<LanguageModelV3Like> | null = null;
  const resolve = () => (pending ??= load());
  return {
    specificationVersion: 'v3',
    provider,
    modelId,
    get supportedUrls() {
      return resolve().then((model) => model.supportedUrls);
    },
    doGenerate: (options) => resolve().then((model) => model.doGenerate(options)),
    doStream: (options) => resolve().then((model) => model.doStream(options)),
  };
}

export function createLazyEmbeddingModel(
  provider: string,
  modelId: string,
  load: () => Promise<EmbeddingModelV3Like>,
): EmbeddingModel {
  let pending: Promise<EmbeddingModelV3Like> | null = null;
  const resolve = () => (pending ??= load());
  return {
    specificationVersion: 'v3',
    provider,
    modelId,
    get maxEmbeddingsPerCall() {
      return resolve().then((model) => model.maxEmbeddingsPerCall);
    },
    get supportsParallelCalls() {
      return resolve().then((model) => model.supportsParallelCalls);
    },
    doEmbed: (options) => resolve().then((model) => model.doEmbed(options)),
  };
}
