// Bring a BookRoom-origin book onto this device before the reader opens it.
//
// A book imported or found on the server is a `books` row plus a stored file;
// the local library only learns about it on the next sync pass. Opening
// `/reader?ids=<hash>` straight from `/book` (or a handoff deep link) therefore
// used to fail `initViewState` with "Book not found" and bounce to `/library`.
// This walks the same steps the shelf's own open path takes: adopt the
// authoritative row, then download the file on demand.

import type { Book } from '@/types/book';
import type { EnvConfigType } from '@/services/environment';
import type { ProgressHandler } from '@/utils/transfer';
import { useLibraryStore } from '@/store/libraryStore';
import { useSettingsStore } from '@/store/settingsStore';
import { useDirectTransferProgressStore } from '@/store/transferStore';
import { fetchServerSyncBook } from './api';
import * as bookroomSession from './session';

interface InFlightBookDownload<T> {
  generation: number;
  promise: Promise<T>;
  controller: AbortController;
  subscribers: Set<ProgressHandler>;
  waiters: number;
}

const activeDownloads = new Map<string, InFlightBookDownload<unknown>>();
const progressListeners = new Map<string, Set<ProgressHandler>>();
let downloadAccountGeneration = 0;

export function subscribeBookDownloadProgress(hash: string, cb: ProgressHandler): () => void {
  let set = progressListeners.get(hash);
  if (!set) {
    set = new Set<ProgressHandler>();
    progressListeners.set(hash, set);
  }
  set.add(cb);
  return () => {
    const cur = progressListeners.get(hash);
    if (!cur) return;
    cur.delete(cb);
    if (cur.size === 0) progressListeners.delete(hash);
  };
}

export function abortBookDownloadsForAccount(): void {
  downloadAccountGeneration += 1;
  const clearBookProgress = useDirectTransferProgressStore.getState?.()?.clearBookProgress;
  for (const [hash, entry] of activeDownloads.entries()) {
    entry.controller.abort();
    clearBookProgress?.(hash);
  }
  activeDownloads.clear();
}

try {
  if (typeof bookroomSession.onAccountReset === 'function') {
    bookroomSession.onAccountReset(() => {
      abortBookDownloadsForAccount();
    });
  }
} catch {
  // Partial unit-test mocks may omit onAccountReset.
}

export function abortActiveBookDownload(hash: string): void {
  const entry = activeDownloads.get(hash);
  if (!entry) return;
  entry.controller.abort();
  activeDownloads.delete(hash);
  useDirectTransferProgressStore.getState?.()?.clearBookProgress?.(hash);
}

/**
 * Coalesce concurrent downloads for the same `hash` so multiple callers
 * (e.g. `/book`, `readerStore`, and `transferManager`) share one in-flight fetch,
 * fan out `onProgress`, and abort only once all subscribers cancel or account resets.
 */
export function coalesceBookDownload<T>(
  hash: string,
  executor: (signal: AbortSignal, emitProgress: ProgressHandler) => Promise<T>,
  onProgress?: ProgressHandler,
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) {
    const err = new Error('Aborted');
    err.name = 'AbortError';
    return Promise.reject(err);
  }

  let entry = activeDownloads.get(hash) as InFlightBookDownload<T> | undefined;
  if (!entry) {
    const controller = new AbortController();
    const generation = downloadAccountGeneration;
    const subscribers = new Set<ProgressHandler>();
    const created: InFlightBookDownload<T> = {
      generation,
      promise: Promise.resolve(undefined as T),
      controller,
      subscribers,
      waiters: 0,
    };
    const emitProgress: ProgressHandler = (payload) => {
      if (created.generation !== downloadAccountGeneration || created.controller.signal.aborted) {
        return;
      }
      const pct =
        payload.total > 0
          ? Math.min(100, Math.round((payload.progress / payload.total) * 100))
          : -1;
      useDirectTransferProgressStore.getState?.()?.setBookProgress?.(hash, pct);
      for (const cb of subscribers) {
        try {
          cb(payload);
        } catch {}
      }
      const externalListeners = progressListeners.get(hash);
      if (externalListeners) {
        for (const cb of externalListeners) {
          try {
            cb(payload);
          } catch {}
        }
      }
    };
    const promise = executor(controller.signal, emitProgress).finally(() => {
      if (activeDownloads.get(hash) === created) {
        activeDownloads.delete(hash);
        useDirectTransferProgressStore.getState?.()?.clearBookProgress?.(hash);
      }
    });
    created.promise = promise;
    activeDownloads.set(hash, created as InFlightBookDownload<unknown>);
    entry = created;
  }

  if (onProgress) {
    entry.subscribers.add(onProgress);
  }
  entry.waiters += 1;

  const cleanupSubscriber = () => {
    if (onProgress) entry.subscribers.delete(onProgress);
    entry.waiters = Math.max(0, entry.waiters - 1);
  };

  if (!signal) {
    return entry.promise.finally(cleanupSubscriber);
  }

  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanupSubscriber();
      if (entry.waiters <= 0) {
        entry.controller.abort();
        if (activeDownloads.get(hash) === entry) {
          activeDownloads.delete(hash);
          useDirectTransferProgressStore.getState?.()?.clearBookProgress?.(hash);
        }
      }
      const err = new Error('Aborted');
      err.name = 'AbortError';
      reject(err);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    entry.promise.then(
      (res) => {
        signal.removeEventListener('abort', onAbort);
        if (settled) return;
        settled = true;
        cleanupSubscriber();
        resolve(res);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        if (settled) return;
        settled = true;
        cleanupSubscriber();
        reject(err);
      },
    );
  });
}

/**
 * Resolve `hash` in the local library, hydrating the row from BookRoom when it
 * is absent or stale, then make sure its file is on this device.
 *
 * Returns the ready-to-open Book, or null when the hash is unknown to both the
 * local library and the signed-in account (or nobody is signed in).
 */
export async function ensureBookRoomBookOnDevice(
  envConfig: EnvConfigType,
  hash: string,
  onProgress?: ProgressHandler,
  signal?: AbortSignal,
): Promise<Book | null> {
  if (!hash || signal?.aborted) return null;

  return coalesceBookDownload<Book | null>(
    hash,
    async (sharedSignal, emitProgress) => {
      const generation = downloadAccountGeneration;
      const isStale = () => generation !== downloadAccountGeneration || sharedSignal.aborted;

      const appService = await envConfig.getAppService();
      if (isStale()) return null;

      // `<Reader />` gates its first render on `settings.globalReadSettings`, and
      // this open path is reached from `/book` before any page has read settings
      // (a session that never visited `/library`). Hydrate here as well so the
      // reader paints on its very first frame instead of after a mount effect.
      if (!useSettingsStore.getState().settings.globalReadSettings) {
        try {
          useSettingsStore.getState().setSettings(await appService.loadSettings());
        } catch (error) {
          console.warn('[openBook] Failed to load settings before opening:', error);
        }
      }
      if (isStale()) return null;

      let book = useLibraryStore.getState().getBookByHash(hash);
      const needsMetadataRefresh =
        book &&
        !book.deletedAt &&
        book.remote === 'bookroom' &&
        (!book.coverHash || !book.metaHash);
      if (!book || book.deletedAt || needsMetadataRefresh) {
        const token = await bookroomSession.getValidAccessToken();
        if (token && !isStale()) {
          const remote = await fetchServerSyncBook(hash, sharedSignal);
          if (isStale()) return null;
          if (remote) {
            book = remote;
            await useLibraryStore.getState().upsertBook(envConfig, book);
          } else if (!book || book.deletedAt) {
            return null;
          }
        } else if (!book || book.deletedAt) {
          return null;
        }
      }
      if (isStale()) return null;

      // Streaming Legado audiobooks have no ebook file row on the server;
      // their audio chapters resolve lazily inside `/player`.
      if (book.format === 'LEGADOAUDIO') return book;

      if (await appService.isBookAvailable(book)) return book;
      if (isStale()) return null;

      // The file comes from BookRoom's storage; signed out there is nothing to ask.
      if (!(await bookroomSession.getValidAccessToken()) || isStale()) return null;

      await appService.downloadBook(book, false, false, emitProgress, sharedSignal);
      if (isStale()) return null;

      book.downloadedAt = book.downloadedAt ?? Date.now();
      if (useLibraryStore.getState().getBookByHash(hash)) {
        await useLibraryStore.getState().updateBook(envConfig, book);
      } else {
        await useLibraryStore.getState().upsertBook(envConfig, book);
      }
      return book;
    },
    onProgress,
    signal,
  );
}
