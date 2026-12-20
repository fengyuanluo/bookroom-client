import { useCallback, type Dispatch, type SetStateAction } from 'react';
import type { Book } from '@/types/book';
import type { EnvConfigType } from '@/services/environment';
import type { AppService } from '@/types/system';
import { createProgressThrottle, toProgressPercent, type ProgressPayload } from '@/utils/transfer';
import { useTranslation } from '@/hooks/useTranslation';
import { useSettingsStore } from '@/store/settingsStore';
import { useLibraryStore } from '@/store/libraryStore';
import { useDirectTransferProgressStore } from '@/store/transferStore';
import { hydrateServerBook, isSyntheticServerBook } from '@/services/bookroom/api';
import { eventDispatcher } from '@/utils/event';
import { transferManager } from '@/services/transferManager';
import { resolveBookSyncGate } from '@/services/sync/cloudSyncProvider';
import { isSyncCategoryEnabled } from '@/services/sync/syncCategories';
import { runFileBookDownload, runFileBookUpload } from '@/services/sync/file/runLibrarySync';
import { recordFlow } from '@/services/sync/dataFlow/log';
import { downloadBookOrbitEbook, isBookOrbitSyncedBook } from '@/services/bookorbit/librarySync';

/**
 * One throttle runs per in-flight transfer, and every emit re-renders the
 * visible shelf, so a bulk download multiplies this rate by the batch size.
 * Matches the cadence of the single page-level throttle this replaced.
 */
const PROGRESS_THROTTLE_MS = 500;

interface BookDownloadOptions {
  redownload?: boolean;
  queued?: boolean;
  // Bulk callers (the select-mode Download action, #5244) report one summary
  // toast for the whole batch instead of one per book — a group can hold
  // hundreds.
  silent?: boolean;
}

const CLOUD_DOWNLOAD = { connector: 'readest-cloud', direction: 'pull', kind: 'books' } as const;

/**
 * Explicit per-book Upload/Download routing (#5062) — cloud sync providers are
 * independently selectable, so a book's destinations depend on which of
 * {Readest Cloud, a file backend} are switched on. Extracted out of the huge
 * library page component so this routing (previously untested) can be
 * exercised directly with `renderHook`, the same pattern already used for
 * {@link useBooksSync} and {@link useLibraryFileSync}.
 */
export const useBookTransferActions = (
  envConfig: EnvConfigType,
  appService: AppService | null,
  updateBook: (envConfig: EnvConfigType, book: Book) => Promise<void>,
  setBooksTransferProgress?: Dispatch<SetStateAction<{ [key: string]: number }>>,
) => {
  const _ = useTranslation();

  /**
   * Per-book progress reporting for the cover overlay: returns the handler to
   * hand to the transfer, and the teardown to run once it settles.
   *
   * Progress is throttled per transfer (native plugins emit dense per-chunk
   * bursts) and the entry is dropped on teardown, so a stale value cannot
   * linger. The overlay starts indeterminate rather than blank, since no
   * backend knows the byte total until its first progress event.
   *
   * `done()` latches: Tauri delivers Channel progress messages over IPC
   * independently of the invoke response, so a final payload can arrive after
   * the transfer resolved. Nothing clears the entry a second time, so a late
   * event that re-armed the throttle would strand the cover behind a stale
   * overlay with its action button gone, permanently.
   */
  const trackProgress = (bookHash: string) => {
    let settled = false;
    const throttle = createProgressThrottle((progress: ProgressPayload) => {
      const next = toProgressPercent(progress);
      useDirectTransferProgressStore.getState().setBookProgress(bookHash, next);
      setBooksTransferProgress?.((prev) => {
        if (prev[bookHash] === next) return prev;
        return { ...prev, [bookHash]: next };
      });
    }, PROGRESS_THROTTLE_MS);
    throttle.push({ progress: 0, total: 0, transferSpeed: 0 });
    return {
      onProgress: (progress: ProgressPayload) => {
        if (!settled) throttle.push(progress);
      },
      done: () => {
        settled = true;
        throttle.cancel();
        useDirectTransferProgressStore.getState().clearBookProgress(bookHash);
        setBooksTransferProgress?.((prev) => {
          if (prev[bookHash] == null) return prev;
          const next = { ...prev };
          delete next[bookHash];
          return next;
        });
      },
    };
  };

  const handleBookUpload = useCallback(
    async (book: Book, _syncBooks = true) => {
      if (isBookOrbitSyncedBook(book)) return false;
      // Only the remote the book belongs to takes it (ADR 0010).
      const { backends, readest } = resolveBookSyncGate(useSettingsStore.getState().settings, book);
      // Peers list a BookRoom file only through its `books` row, which is
      // pushed only while Books sync is on, so an upload without it is unreachable.
      const booksSyncOff = readest && !isSyncCategoryEnabled('book');

      const pushed = backends.length > 0 ? await runFileBookUpload(envConfig, book) : false;
      // Readest Cloud uploads go through the transfer queue (resumable, with its
      // own progress panel), so it reports "queued", not "uploaded".
      const queued = readest && !booksSyncOff ? !!transferManager.queueUpload(book, 1) : false;

      if (queued) {
        eventDispatcher.dispatch('toast', {
          type: 'info',
          timeout: 2000,
          message: _('Upload queued: {{title}}', { title: book.title }),
        });
        return true;
      }
      if (pushed) {
        eventDispatcher.dispatch('toast', {
          type: 'info',
          timeout: 2000,
          message: _('Book uploaded: {{title}}', { title: book.title }),
        });
        return true;
      }
      // An explicit Upload action must never silently no-op. A failed file
      // backend upload is the real error, so the Books hint is only for when
      // Readest Cloud was the sole destination.
      if (booksSyncOff && backends.length === 0) {
        eventDispatcher.dispatch('toast', {
          type: 'info',
          timeout: 5000,
          message: _('Turn on Books in Manage Sync to upload this book'),
        });
        return false;
      }
      eventDispatcher.dispatch('toast', {
        type: backends.length > 0 || readest ? 'error' : 'info',
        timeout: 5000,
        message:
          backends.length > 0 || readest
            ? _('Failed to upload book: {{title}}', { title: book.title })
            : _('Turn on a provider in Cloud Sync settings to upload this book'),
      });
      return false;
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  const handleBookDownload = useCallback(
    async (book: Book, downloadOptions: BookDownloadOptions = {}) => {
      const { redownload = false, queued = false, silent = false } = downloadOptions;
      if (isBookOrbitSyncedBook(book) && appService) {
        const tracker = trackProgress(book.hash);
        try {
          const ok = await downloadBookOrbitEbook(appService, book);
          tracker.done();
          if (ok) {
            await updateBook(envConfig, book);
            if (!silent) {
              eventDispatcher.dispatch('toast', {
                type: 'info',
                timeout: 2000,
                message: _('Book downloaded: {{title}}', { title: book.title }),
              });
            }
            return true;
          }
        } catch {
          tracker.done();
          if (!book.uploadedAt) {
            if (!silent) {
              eventDispatcher.dispatch('toast', {
                type: 'error',
                message: _('Failed to download book: {{title}}', { title: book.title }),
              });
            }
            return false;
          }
        }
      }
      const { backends, readest } = resolveBookSyncGate(useSettingsStore.getState().settings, book);
      // `uploadedAt` proves that a cloud copy exists, but not where: the
      // file-sync engine stamps it too. Only the remote the book belongs to
      // (ADR 0010) is asked for the file.
      if (backends.length > 0) {
        const tracker = trackProgress(book.hash);
        let ok = false;
        try {
          ok = await runFileBookDownload(envConfig, book, tracker.onProgress);
        } finally {
          tracker.done();
        }
        if (ok) {
          await updateBook(envConfig, book);
          if (!silent) {
            eventDispatcher.dispatch('toast', {
              type: 'info',
              timeout: 2000,
              message: _('Book downloaded: {{title}}', { title: book.title }),
            });
          }
          return true;
        }
      }

      if (!readest) {
        if (!silent) {
          eventDispatcher.dispatch('toast', {
            type: 'error',
            timeout: 2000,
            message: _('Failed to download book: {{title}}', { title: book.title }),
          });
        }
        return false;
      }

      if (redownload || !queued) {
        const synthetic = isSyntheticServerBook(book);
        const existingLocal = synthetic
          ? useLibraryStore.getState().getBookByHash(book.hash)
          : undefined;
        const targetBook = synthetic
          ? existingLocal && !existingLocal.deletedAt
            ? existingLocal
            : await hydrateServerBook(book, existingLocal)
          : book;
        const tracker = trackProgress(targetBook.hash);
        try {
          await appService?.downloadBook(targetBook, false, redownload, tracker.onProgress);
          recordFlow({ ...CLOUD_DOWNLOAD, bookTitle: targetBook.title });
          tracker.done();
          const currentLocal = useLibraryStore.getState().getBookByHash(targetBook.hash);
          if (synthetic && (!currentLocal || currentLocal.deletedAt)) {
            await useLibraryStore.getState().upsertBook(envConfig, targetBook);
          } else {
            await updateBook(envConfig, targetBook);
          }
          if (!silent) {
            eventDispatcher.dispatch('toast', {
              type: 'info',
              timeout: 2000,
              message: _('Book downloaded: {{title}}', {
                title: targetBook.title,
              }),
            });
          }
          return true;
        } catch (error) {
          recordFlow({
            ...CLOUD_DOWNLOAD,
            bookTitle: targetBook.title,
            error: error instanceof Error ? error.message : String(error),
          });
          tracker.done();
          if (!silent) {
            eventDispatcher.dispatch('toast', {
              message: _('Failed to download book: {{title}}', {
                title: targetBook.title,
              }),
              type: 'error',
            });
          }
          return false;
        }
      }

      // A synthesized server-search result is not in libraryStore yet; hydrate
      // and upsert its authoritative row first so TransferManager can resolve
      // it from getLibrary() and persist downloadedAt on completion.
      let queuedBook = book;
      const existingQueued = isSyntheticServerBook(book)
        ? useLibraryStore.getState().getBookByHash(book.hash)
        : undefined;
      if (isSyntheticServerBook(book) && (!existingQueued || existingQueued.deletedAt)) {
        queuedBook = await hydrateServerBook(book, existingQueued);
        await useLibraryStore.getState().upsertBook(envConfig, queuedBook);
      }

      // Use transfer queue for normal downloads - priority 1 for manual downloads.
      // A silent (bulk) download also stays quiet when each transfer completes.
      const transferId = transferManager.queueDownload(queuedBook, 1, silent);
      if (transferId) {
        if (!silent) {
          eventDispatcher.dispatch('toast', {
            type: 'info',
            timeout: 2000,
            message: _('Download queued: {{title}}', {
              title: queuedBook.title,
            }),
          });
        }
        return true;
      }
      return false;
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [appService],
  );

  return { handleBookUpload, handleBookDownload };
};
