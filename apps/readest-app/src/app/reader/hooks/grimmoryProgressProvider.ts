import { useBookDataStore } from '@/store/bookDataStore';
import { FIXED_LAYOUT_FORMATS } from '@/types/book';
import type { Book } from '@/types/book';
import type { AppService } from '@/types/system';
import type { KosyncEngineConfig, KosyncProgressProvider, ProgressSyncClient } from './useKOSync';

const loadGrimmoryProgress = () =>
  Promise.all([
    import('@/services/grimmory/bookMatch'),
    import('@/services/grimmory/GrimmoryClient'),
    import('@/services/grimmory/GrimmorySyncStore'),
    import('@/services/grimmory/progress'),
  ]);

const createGrimmoryProgressClient = (
  config: KosyncEngineConfig,
  appService: AppService,
): ProgressSyncClient => {
  const connection = { ...config, password: config.password ?? '' };
  let runtimePromise: Promise<{
    client: InstanceType<typeof import('@/services/grimmory/GrimmoryClient').GrimmoryClient>;
    store: InstanceType<typeof import('@/services/grimmory/GrimmorySyncStore').GrimmorySyncStore>;
    account: string;
    resolveGrimmoryBook: typeof import('@/services/grimmory/bookMatch').resolveGrimmoryBook;
    GrimmoryRequestError: typeof import('@/services/grimmory/GrimmoryClient').GrimmoryRequestError;
    grimmoryProgressBody: typeof import('@/services/grimmory/progress').grimmoryProgressBody;
    grimmoryRemoteProgress: typeof import('@/services/grimmory/progress').grimmoryRemoteProgress;
  }> | null = null;
  const getRuntime = () => {
    runtimePromise ??= loadGrimmoryProgress().then(
      ([
        { resolveGrimmoryBook },
        { GrimmoryClient, GrimmoryRequestError, grimmoryAccountKey },
        { GrimmorySyncStore },
        { grimmoryProgressBody, grimmoryRemoteProgress },
      ]) => ({
        client: new GrimmoryClient(connection),
        store: new GrimmorySyncStore(appService),
        account: grimmoryAccountKey(connection),
        resolveGrimmoryBook,
        GrimmoryRequestError,
        grimmoryProgressBody,
        grimmoryRemoteProgress,
      }),
    );
    return runtimePromise;
  };
  const progressClient: ProgressSyncClient = {
    lastError: null,
    getDocumentDigest: (book) => book.hash,
    async getProgress(book) {
      progressClient.lastError = null;
      const runtime = await getRuntime();
      try {
        const match = await runtime.resolveGrimmoryBook({
          client: runtime.client,
          store: runtime.store,
          account: runtime.account,
          hash: book.hash,
          fileSize: useBookDataStore.getState().getBookData(book.hash)?.file?.size,
          titles: [book.title, book.sourceTitle],
        });
        if (!match) return null;
        const remote = await runtime.client.getBook(match.bookId);
        return runtime.grimmoryRemoteProgress(remote, FIXED_LAYOUT_FORMATS.has(book.format));
      } catch (error) {
        console.warn('[Grimmory] Failed to get progress', error);
        await noteFailure(runtime, book, error);
        return null;
      }
    },
    async updateProgress(book, progress, percentage) {
      progressClient.lastError = null;
      const runtime = await getRuntime();
      try {
        const match = await runtime.resolveGrimmoryBook({
          client: runtime.client,
          store: runtime.store,
          account: runtime.account,
          hash: book.hash,
          fileSize: useBookDataStore.getState().getBookData(book.hash)?.file?.size,
          titles: [book.title, book.sourceTitle],
        });
        if (!match) return false;
        await runtime.client.updateProgress(
          runtime.grimmoryProgressBody(match, progress, percentage),
        );
        return true;
      } catch (error) {
        console.warn('[Grimmory] Failed to update progress', error);
        await noteFailure(runtime, book, error);
        return false;
      }
    },
  };
  // A book removed from Grimmory isn't a failed sync: forget it so the next
  // call looks again.
  const noteFailure = async (
    runtime: Awaited<ReturnType<typeof getRuntime>>,
    book: Book,
    error: unknown,
  ) => {
    if (error instanceof runtime.GrimmoryRequestError && error.status === 404) {
      await runtime.store.deleteBook(runtime.account, book.hash).catch(() => undefined);
      return;
    }
    progressClient.lastError = error instanceof Error ? error.message : String(error);
  };
  return progressClient;
};

/**
 * Drives the progress sync hook against Grimmory's own progress API, in the
 * EPUB CFIs its foliate-based web reader reads and writes.
 */
export const grimmoryProgressProvider: KosyncProgressProvider = {
  name: 'grimmory',
  positions: 'cfi',
  createClient: createGrimmoryProgressClient,
  selectConfig: (settings) => {
    const grimmory = settings.grimmory;
    if (
      !grimmory.enabled ||
      !grimmory.syncProgress ||
      !grimmory.serverUrl ||
      !grimmory.username ||
      !grimmory.password
    ) {
      return null;
    }
    return {
      enabled: true,
      serverUrl: grimmory.serverUrl,
      username: grimmory.username,
      userkey: '',
      password: grimmory.password,
      // Grimmory records no device.
      deviceId: '',
      deviceName: '',
      checksumMethod: 'binary',
      strategy: grimmory.strategy,
      customHeaders: grimmory.customHeaders,
      allowSelfSignedCert: grimmory.allowSelfSignedCert,
    };
  },
};
