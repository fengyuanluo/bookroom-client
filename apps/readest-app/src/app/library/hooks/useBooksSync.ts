import { useCallback, useEffect, useRef } from 'react';
import { Book } from '@/types/book';
import { useSync } from '@/hooks/useSync';
import { useEnv } from '@/context/EnvContext';
import { useAuth } from '@/context/AuthContext';
import { useLibraryStore } from '@/store/libraryStore';
import { useTranslation } from '@/hooks/useTranslation';
import { SYNC_BOOKS_INTERVAL_SEC, BOOKS_PULL_VISIBILITY_STALE_MS } from '@/services/constants';
import { throttle } from '@/utils/throttle';
import { debounce } from '@/utils/debounce';
import { eventDispatcher } from '@/utils/event';
import { useSettingsStore } from '@/store/settingsStore';
import {
  isReadestCloudEnabled,
  getActiveFileSyncBackends,
} from '@/services/sync/cloudSyncProvider';
import { isSyntheticServerBook } from '@/services/bookroom/api';
import { isBookOrbitSyncedBook } from '@/services/bookorbit/librarySync';
import { runFileLibrarySyncPass } from '@/services/sync/file/runLibrarySync';
import {
  pickFresherReadingStatus,
  needsCoverRefresh,
  pickFresherCover,
  pickFresherMetadata,
} from '@/app/library/utils/libraryUtils';
import { getBookChangedAt, getPrimaryLanguage, pickFresherGroup } from '@/utils/book';
import {
  isUntouchedBookRoomPlaceholder,
  mergeSyncedBooksBatch,
  writeLibrarySwrSnapshot,
  yieldToMainThread,
} from '@/app/library/utils/mergeSyncedBooks';

const SHELF_SCOPED_RECONCILE_PREFIX = 'bookroom:shelf-scoped-reconciled-v1:';

const getReconcileKey = (userId: string) => `${SHELF_SCOPED_RECONCILE_PREFIX}${userId}`;

export const useBooksSync = () => {
  const _ = useTranslation();
  const { user } = useAuth();
  const { envConfig, appService } = useEnv();
  const library = useLibraryStore((s) => s.library);
  const isSyncing = useLibraryStore((s) => s.isSyncing);
  const libraryLoaded = useLibraryStore((s) => s.libraryLoaded);
  const setLibrary = useLibraryStore((s) => s.setLibrary);
  const setIsSyncing = useLibraryStore((s) => s.setIsSyncing);
  const setIsPullingLibrary = useLibraryStore((s) => s.setIsPullingLibrary);
  const setSyncProgress = useLibraryStore((s) => s.setSyncProgress);
  const setBackgroundSync = useLibraryStore((s) => s.setBackgroundSync);
  const {
    useSyncInited,
    syncedBooks,
    syncedBooksIsFullPull = false,
    syncBooks,
    pullBooksLazy,
    lastSyncedAtBooks,
  } = useSync();
  const isPullingRef = useRef(false);
  const pullAbortRef = useRef<AbortController | null>(null);
  const lastForegroundPullAtRef = useRef(0);
  const lastSyncedAtBooksRef = useRef(lastSyncedAtBooks);
  lastSyncedAtBooksRef.current = lastSyncedAtBooks;
  // Tracks the exact library array reference produced by remote pull merges so
  // applying remote pages never re-arms handleAutoSync into a blocking loop.
  const lastRemoteLibraryRef = useRef<Book[] | null>(null);
  const applyRemoteLibrary = useCallback(
    (next: Book[]) => {
      lastRemoteLibraryRef.current = next;
      setLibrary(next);
    },
    [setLibrary],
  );
  // A library change that lands while a sync is in flight must not be lost.
  // The post-import chain (push, pull, follow-up pull) runs for seconds and a
  // book's upload completes inside it, stamping `uploadedAt` — the field
  // peers gate adoption on. Dropping that change left the cloud row with
  // `uploaded_at = null` until an unrelated change re-pushed the book.
  const syncPendingRef = useRef(false);
  const handleAutoSyncRef = useRef<() => void>(() => {});
  const releaseSyncLock = useCallback(() => {
    isPullingRef.current = false;
    if (syncPendingRef.current) handleAutoSyncRef.current();
  }, []);

  const getNewBooks = useCallback(() => {
    if (!user) return {};
    const library = useLibraryStore.getState().library;
    const newBooks = library
      .filter(
        (book) =>
          !isSyntheticServerBook(book) &&
          !(isBookOrbitSyncedBook(book) && !book.syncedAt && !book.uploadedAt),
      )
      .filter(
        (book) =>
          !book.syncedAt ||
          lastSyncedAtBooks < getBookChangedAt(book) ||
          lastSyncedAtBooks < (book.deletedAt ?? 0),
      )
      // book.filePath is a device-local absolute path used by the in-place
      // import flow to point at a file outside Books/<hash>/. It is
      // meaningless on any other device, so strip it before pushing to the
      // cloud — peers always rehydrate via the hash-keyed copy that
      // cloudService.downloadBook lands under Books/<hash>/. Keeping the
      // source device's path in the cloud record would be dead data at
      // best, and would become an active footgun if isBookAvailable ever
      // got its branch order swapped (it currently checks Books/<hash>
      // before falling back to filePath; flipping that order would make
      // peers chase a non-existent path instead of downloading).
      // `altFilePaths` (the other on-disk names that resolve to the same book)
      // is device-local for exactly the same reason.
      .map(({ filePath: _filePath, altFilePaths: _altFilePaths, ...rest }): Book => rest);
    return {
      books: newBooks,
      lastSyncedAt: lastSyncedAtBooks,
    };
  }, [user, lastSyncedAtBooks]);
  const getNewBooksRef = useRef(getNewBooks);
  getNewBooksRef.current = getNewBooks;

  const cancelSync = useCallback(() => {
    if (pullAbortRef.current) {
      pullAbortRef.current.abort();
      pullAbortRef.current = null;
    }
    setIsSyncing(false);
    setIsPullingLibrary(false);
    setSyncProgress(0);
    setBackgroundSync({ status: 'cancelled', error: null });
  }, [setIsSyncing, setIsPullingLibrary, setSyncProgress, setBackgroundSync]);

  // Abort any in-flight background sync cleanly when unmounting / leaving page.
  useEffect(() => {
    return () => {
      if (pullAbortRef.current) {
        pullAbortRef.current.abort();
        pullAbortRef.current = null;
      }
    };
  }, []);

  const pullLibrary = useCallback(
    async (fullRefresh = false, verbose = false) => {
      // Providers are independently selectable (#5062): an enabled file
      // backend and Readest Cloud both run their own pass here, every
      // library-refresh surface — pull to refresh, the SettingsMenu sync
      // row, BackupWindow — routes through here. The file pass works
      // logged out (file sync has no Readest account dependency); the
      // native pull below still requires `user`.
      const settingsNow = useSettingsStore.getState().settings;
      const backends = getActiveFileSyncBackends(settingsNow);
      const readest = isReadestCloudEnabled(settingsNow);
      const runFilePass = backends.length > 0;
      const runNativePull = readest && !!user;

      if (!runFilePass && !runNativePull) return;
      if (isPullingRef.current) return;

      isPullingRef.current = true;
      lastForegroundPullAtRef.current = Date.now();
      const controller = new AbortController();
      pullAbortRef.current = controller;
      let cancelled = false;
      let nativeSucceeded = false;

      try {
        let fileSynced = 0;
        let fileSucceeded = false;
        if (runFilePass) {
          const result = await runFileLibrarySyncPass(envConfig, _);
          fileSucceeded = result !== null && !result.indexPushFailed && !result.failures;
          fileSynced = result?.booksSynced ?? 0;
        }

        let nativeSynced = 0;
        if (runNativePull) {
          const library = useLibraryStore.getState().library;
          const since = (libraryLoaded && library.length === 0) || fullRefresh ? 0 : undefined;
          const emptyShelf = libraryLoaded && library.every((book) => book.deletedAt);
          if (emptyShelf) setIsPullingLibrary(true);
          setBackgroundSync({
            status: 'syncing',
            loadedCount: 0,
            totalCount: null,
            batchCount: 0,
            error: null,
          });
          setSyncProgress(0);
          try {
            if (typeof pullBooksLazy === 'function') {
              let anyLibraryChanged = false;
              const lazyResult = await pullBooksLazy(since, {
                signal: controller.signal,
                onBatch: async (batchBooks, info) => {
                  const liveLibrary = useLibraryStore.getState().library;
                  const merge = mergeSyncedBooksBatch(liveLibrary, batchBooks, {
                    lastSyncedAtBooks: lastSyncedAtBooksRef.current,
                  });
                  if (merge.addedBooks.length > 0 && appService) {
                    await Promise.all(
                      merge.addedBooks.map(async (b) => {
                        b.coverImageUrl = await appService.generateCoverImageUrl(b);
                      }),
                    );
                  }
                  if (merge.changed) {
                    anyLibraryChanged = true;
                    applyRemoteLibrary(merge.merged);
                  }
                  const progress =
                    info.totalCount && info.totalCount > 0
                      ? Math.min(info.loadedCount / info.totalCount, 1)
                      : 0;
                  setSyncProgress(progress);
                  setBackgroundSync({
                    status: 'syncing',
                    loadedCount: info.loadedCount,
                    totalCount: info.totalCount,
                    batchCount: info.batchIndex,
                    error: null,
                  });
                  // Fire-and-forget cover refresh for updated/added books so cover downloads
                  // never block the visible book wall.
                  const coversToFetch = [...merge.coverRefreshBooks, ...merge.addedBooks];
                  if (coversToFetch.length > 0 && appService) {
                    void appService.downloadBookCovers(coversToFetch).catch((error) => {
                      console.warn('Background cover download failed; continuing:', error);
                    });
                  }
                },
              });

              cancelled = lazyResult.cancelled;
              nativeSynced = lazyResult.syncedCount;
              if (lazyResult.cancelled) {
                setBackgroundSync({ status: 'cancelled', error: null });
              } else if (lazyResult.error) {
                if (anyLibraryChanged) {
                  const partialLibrary = useLibraryStore.getState().library;
                  await appService?.saveLibraryBooks(partialLibrary).catch(() => {});
                  writeLibrarySwrSnapshot(user?.id, partialLibrary);
                }
                setBackgroundSync({
                  status: 'error',
                  error: lazyResult.error,
                  batchCount: lazyResult.batchCount,
                });
              } else {
                nativeSucceeded = true;
                if (lazyResult.complete) {
                  const liveNow = useLibraryStore.getState().library;
                  const pruned = mergeSyncedBooksBatch(liveNow, [], {
                    isCompleteFullPull: true,
                    fullPullHashes: lazyResult.hashes,
                    lastSyncedAtBooks: lastSyncedAtBooksRef.current,
                  });
                  if (pruned.changed) {
                    anyLibraryChanged = true;
                    applyRemoteLibrary(pruned.merged);
                  }
                  if (typeof window !== 'undefined' && user?.id) {
                    try {
                      window.localStorage.setItem(getReconcileKey(user.id), '1');
                    } catch {}
                  }
                }
                const finalLibrary = useLibraryStore.getState().library;
                if (anyLibraryChanged) {
                  await appService?.saveLibraryBooks(finalLibrary);
                }
                writeLibrarySwrSnapshot(user?.id, finalLibrary);
                lastForegroundPullAtRef.current = Date.now();
                setBackgroundSync({
                  status: 'idle',
                  error: null,
                  batchCount: lazyResult.batchCount,
                  lastCompletedAt: Date.now(),
                });
              }
            } else {
              // Compatibility fallback for callers/tests mocking only `syncBooks`.
              nativeSynced = (await syncBooks([], 'pull', since)) ?? 0;
              nativeSucceeded = true;
              setBackgroundSync({
                status: 'idle',
                error: null,
                lastCompletedAt: Date.now(),
              });
            }
          } finally {
            if (emptyShelf) setIsPullingLibrary(false);
            setSyncProgress(0);
          }
        }

        if (verbose && !cancelled) {
          const succeeded = (runFilePass && fileSucceeded) || (runNativePull && nativeSucceeded);
          eventDispatcher.dispatch('toast', {
            type: succeeded ? 'info' : 'error',
            message: succeeded
              ? _('{{count}} book(s) synced', { count: fileSynced + nativeSynced })
              : _('Sync failed'),
          });
        }
      } finally {
        if (pullAbortRef.current === controller) {
          pullAbortRef.current = null;
        }
        releaseSyncLock();
      }
    },
    [
      _,
      user,
      libraryLoaded,
      syncBooks,
      pullBooksLazy,
      appService,
      envConfig,
      releaseSyncLock,
      applyRemoteLibrary,
      setIsPullingLibrary,
      setSyncProgress,
      setBackgroundSync,
    ],
  );

  // eslint-disable-next-line react-hooks/exhaustive-deps
  const handleAutoSync = useCallback(
    throttle(
      async () => {
        if (isPullingRef.current) {
          syncPendingRef.current = true;
          return;
        }
        // Readest Cloud unchecked: the native book channel is gated (the auto
        // library sync itself is useLibraryFileSync's).
        const settingsNow = useSettingsStore.getState().settings;
        if (!isReadestCloudEnabled(settingsNow)) {
          syncPendingRef.current = false;
          return;
        }
        const newBooks = getNewBooksRef.current();
        if (!newBooks.lastSyncedAt || !newBooks.books?.length) {
          syncPendingRef.current = false;
          return;
        }
        // getNewBooks just read the live library, so every change up to now
        // rides on this sync; only changes landing during it re-arm.
        syncPendingRef.current = false;
        isPullingRef.current = true;
        try {
          await syncBooks(newBooks.books, 'both');
        } finally {
          releaseSyncLock();
        }
      },
      SYNC_BOOKS_INTERVAL_SEC * 1000,
      { emitLast: true },
    ),
    [syncBooks, releaseSyncLock],
  );

  useEffect(() => {
    handleAutoSyncRef.current = handleAutoSync;
  }, [handleAutoSync]);

  useEffect(() => {
    if (!user) return;
    if (library === lastRemoteLibraryRef.current) return;
    handleAutoSync();
  }, [user, library, handleAutoSync]);

  const pushLibrary = useCallback(async () => {
    if (!user) return;
    const newBooks = getNewBooksRef.current();
    if (newBooks.lastSyncedAt) {
      await syncBooks(newBooks?.books, 'push');
    }
  }, [user, syncBooks]);

  useEffect(() => {
    if (!user || !useSyncInited || !libraryLoaded) return;
    // One-time ADR 0014 upgrade reconcile: clients upgraded from ADR 0013 may
    // hold thousands of untouched cloud-only BookRoom placeholders in
    // library.json. Trigger a single fullRefresh pull so updateLibrary prunes
    // placeholders the server no longer returns in shelf-scoped `books`.
    let needsFullReconcile = false;
    if (typeof window !== 'undefined' && user.id) {
      try {
        const key = getReconcileKey(user.id);
        if (!window.localStorage.getItem(key)) {
          const currentLibrary = useLibraryStore.getState().library;
          if (currentLibrary.some(isUntouchedBookRoomPlaceholder)) {
            needsFullReconcile = true;
          } else {
            window.localStorage.setItem(key, '1');
          }
        }
      } catch {}
    }
    pullLibrary(needsFullReconcile);
  }, [user, useSyncInited, libraryLoaded, pullLibrary]);

  // Lazy refresh policy:
  // - Mount triggers once (above).
  // - Returning to a visible tab triggers a background pull ONLY if > 5 min since last sync.
  // - Regaining network connectivity triggers recovery if stale or errored.
  // - Zero periodic `setInterval` polling bombardment.
  const pullLibraryRef = useRef(pullLibrary);
  useEffect(() => {
    pullLibraryRef.current = pullLibrary;
  }, [pullLibrary]);
  useEffect(() => {
    if (!user || !useSyncInited || !libraryLoaded) return;
    const onVisibility = () => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
      const now = Date.now();
      if (now - lastForegroundPullAtRef.current < BOOKS_PULL_VISIBILITY_STALE_MS) return;
      lastForegroundPullAtRef.current = now;
      void pullLibraryRef.current();
    };
    const onOnline = () => {
      const now = Date.now();
      const hadError = useLibraryStore.getState().backgroundSync.status === 'error';
      if (!hadError && now - lastForegroundPullAtRef.current < BOOKS_PULL_VISIBILITY_STALE_MS) {
        return;
      }
      lastForegroundPullAtRef.current = now;
      void pullLibraryRef.current();
    };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('online', onOnline);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('online', onOnline);
    };
  }, [user, useSyncInited, libraryLoaded]);

  const updateLibrary = useCallback(async () => {
    if (!syncedBooks) return;
    if (syncedBooks.length === 0 && !syncedBooksIsFullPull) return;

    const cloudBooks = syncedBooks;

    // Process old books first so that when we update the library the order is preserved
    cloudBooks.sort((a, b) => a.updatedAt - b.updatedAt);
    const bookHashesInSynced = new Set(cloudBooks.map((book) => book.hash));
    const syncedByHash = new Map(cloudBooks.map((book) => [book.hash, book]));
    const liveLibrary = useLibraryStore.getState().library;
    const oldBooks = liveLibrary.filter((book) => bookHashesInSynced.has(book.hash));
    // Books whose cover must be (re)fetched: never-downloaded, or a newer cover
    // edit arrived from another device (issue #4544). Captured before the
    // download loop so the post-download merge can still tell which covers were
    // refreshed (the loop sets coverDownloadedAt on clones).
    const oldBooksNeedsDownload = oldBooks.filter((book) => {
      const matchingBook = syncedByHash.get(book.hash);
      return !!matchingBook && needsCoverRefresh(book, matchingBook);
    });
    const coverRefreshHashes = new Set(oldBooksNeedsDownload.map((book) => book.hash));
    const coverDownloadClones = new Map<string, Book>();

    const oldBooksBatchSize = 100;
    for (let i = 0; i < oldBooksNeedsDownload.length; i += oldBooksBatchSize) {
      const batch = oldBooksNeedsDownload.slice(i, i + oldBooksBatchSize).map((book) => ({
        ...book,
      }));
      await appService?.downloadBookCovers(batch).catch((error) => {
        console.warn('Cover refresh failed; continuing library sync:', error);
        // The merge adopts the remote cover hash below. Keep failed covers
        // eligible for retry even after their metadata clocks match.
        for (const book of batch) book.coverDownloadedAt = null;
      });
      for (const book of batch) {
        coverDownloadClones.set(book.hash, book);
      }
    }

    const processOldBook = async (oldBook: Book) => {
      const matchingBook = syncedByHash.get(oldBook.hash);
      if (matchingBook) {
        const baseOldBook = coverDownloadClones.get(oldBook.hash) ?? oldBook;
        const refreshedCoverUrl = coverRefreshHashes.has(oldBook.hash)
          ? await appService?.generateCoverImageUrl(baseOldBook)
          : undefined;
        // A newer local copy holds a change the cloud row lacks (an upload
        // that finished while this row's push was in flight): leave it
        // unsynced so the next push carries it. The pull cursor is server
        // time and may already be past the change's local stamp.
        const mergedBook =
          matchingBook.updatedAt >= baseOldBook.updatedAt
            ? { ...baseOldBook, ...matchingBook, syncedAt: Date.now() }
            : { ...matchingBook, ...baseOldBook, syncedAt: null };
        if (refreshedCoverUrl !== undefined) {
          mergedBook.coverImageUrl = refreshedCoverUrl;
        }
        const isOldBookRoomOwned =
          baseOldBook.remote === 'bookroom' ||
          (!baseOldBook.remote && Boolean(baseOldBook.uploadedAt));
        if (isOldBookRoomOwned) {
          mergedBook.remote = 'bookroom';
        }
        // Status is resolved by its own timestamp, independent of the row's
        // updatedAt (which page-turn progress dominates) — see #4634.
        const status = pickFresherReadingStatus(baseOldBook, matchingBook);
        mergedBook.readingStatus = status.readingStatus;
        mergedBook.readingStatusUpdatedAt = status.readingStatusUpdatedAt;
        // Cover is likewise resolved by its own coverUpdatedAt, independent of
        // the row's updatedAt — issue #4544.
        const cover = pickFresherCover(baseOldBook, matchingBook);
        mergedBook.coverHash = cover.coverHash;
        mergedBook.coverUpdatedAt = cover.coverUpdatedAt;
        // The metadata group merges on its own metadataUpdatedAt clock so a
        // metadata edit survives losing whole-row LWW to page-turn progress
        // (issue #5438). Null means neither side is fresher — the row-level
        // winner already in mergedBook stands.
        const meta = pickFresherMetadata(baseOldBook, matchingBook);
        if (meta) {
          mergedBook.title = meta.title;
          mergedBook.author = meta.author;
          mergedBook.tags = meta.tags;
          mergedBook.metadata = meta.metadata;
          mergedBook.metadataUpdatedAt = meta.metadataUpdatedAt;
          // TTS reads primaryLanguage (not metadata.language); recompute it the
          // same way the editing device did so the edit is effective here too.
          if (meta.metadata) {
            mergedBook.primaryLanguage = getPrimaryLanguage(meta.metadata.language);
          }
        }
        // Group membership resolves on its own groupUpdatedAt clock (issue
        // #5911). `transformBookFromDB` always materialises groupId/groupName,
        // so the row spread above hands an absent cloud group straight over a
        // present local one — and it does so on `>=`, meaning a mere TIE wiped
        // the group. `updatedAt` is bumped by an UPLOAD as well as by an edit,
        // so a stale cloud row could outrank every real grouping.
        const group = pickFresherGroup(
          baseOldBook,
          matchingBook,
          matchingBook.updatedAt >= baseOldBook.updatedAt,
        );
        mergedBook.groupId = group.groupId;
        mergedBook.groupName = group.groupName;
        mergedBook.groupUpdatedAt = group.groupUpdatedAt;
        // Same story for the metadata blob, which carries the description: a
        // cloud row whose `metadata` column is null arrives as `metadata: null`
        // and the spread clears the local copy. An absent blob always means
        // "this row never had one", never "the user cleared it" (#5912).
        mergedBook.metadata = mergedBook.metadata ?? baseOldBook.metadata ?? matchingBook.metadata;
        return mergedBook;
      }
      return oldBook;
    };

    const mergedLibrary = await Promise.all(liveLibrary.map(processOldBook));
    let updatedLibrary = mergedLibrary;
    let prunedCount = 0;
    if (syncedBooksIsFullPull) {
      // Complete full pull (since=0): drop untouched BookRoom cloud-only
      // placeholders no longer present in the user's shelf-scoped `books`
      // table (ADR 0014). Books with a shelf, reading status, progress, local
      // download, unsynced edit, or non-BookRoom remote are strictly preserved.
      const before = mergedLibrary.length;
      updatedLibrary = mergedLibrary.filter((book) => {
        if (bookHashesInSynced.has(book.hash)) return true;
        if (!isUntouchedBookRoomPlaceholder(book)) return true;
        return Math.max(lastSyncedAtBooksRef.current, book.syncedAt ?? 0) < getBookChangedAt(book);
      });
      prunedCount = before - updatedLibrary.length;
      if (typeof window !== 'undefined' && user?.id) {
        try {
          window.localStorage.setItem(getReconcileKey(user.id), '1');
        } catch {}
      }
    }
    if (oldBooks.length > 0 || prunedCount > 0) {
      applyRemoteLibrary(updatedLibrary);
      await appService?.saveLibraryBooks(updatedLibrary);
    }

    const bookHashesInLibrary = new Set(updatedLibrary.map((book) => book.hash));
    // `uploadedAt` gates adoption so a peer never shelves a book whose file it
    // cannot fetch.
    const newBooks = cloudBooks.filter(
      (newBook) =>
        !bookHashesInLibrary.has(newBook.hash) && newBook.uploadedAt && !newBook.deletedAt,
    );

    const processNewBook = async (newBook: Book) => {
      newBook.coverImageUrl = await appService?.generateCoverImageUrl(newBook);
      // primaryLanguage is not a cloud column; without this the reader later
      // guesses it from the parsed document, ignoring a language the user set
      // in the synced metadata — TTS reads primaryLanguage (issue #5438).
      if (newBook.metadata?.language) {
        newBook.primaryLanguage = getPrimaryLanguage(newBook.metadata.language);
      }
      newBook.syncedAt = Date.now();
      newBook.remote = 'bookroom';
      updatedLibrary.push(newBook);
    };

    if (newBooks.length > 0) {
      setIsSyncing(true);
    }
    let addedNewBooks = 0;
    try {
      const batchSize = 10;
      for (let i = 0; i < newBooks.length; i += batchSize) {
        const batch = newBooks.slice(i, i + batchSize);
        // Download covers in the background so initial/large syncs never stall
        // the bookshelf on serial cover transfers.
        if (appService) {
          void appService.downloadBookCovers(batch).catch((error) => {
            console.warn('Cover download failed; continuing library sync:', error);
          });
        }
        await Promise.all(batch.map(processNewBook));
        addedNewBooks += batch.length;
        const progress = Math.min((i + batchSize) / newBooks.length, 1);
        setSyncProgress(progress);
        // Commit each batch incrementally and yield to the main thread so the UI never freezes.
        applyRemoteLibrary([...updatedLibrary]);
        if (i + batchSize < newBooks.length) {
          await yieldToMainThread().catch(() => {});
        }
      }
    } catch (err) {
      console.error('Error updating new books:', err);
    } finally {
      if (addedNewBooks > 0) {
        applyRemoteLibrary([...updatedLibrary]);
        await appService?.saveLibraryBooks(updatedLibrary);
        writeLibrarySwrSnapshot(user?.id, updatedLibrary);
      }
      if (newBooks.length > 0) {
        setIsSyncing(false);
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [syncedBooks, syncedBooksIsFullPull]);

  // eslint-disable-next-line react-hooks/exhaustive-deps
  const debouncedUpdateLibrary = useCallback(
    debounce(() => updateLibrary(), 10000),
    [updateLibrary],
  );

  useEffect(() => {
    // Defer processing synced books until the library has been loaded from
    // disk. Otherwise updateLibrary runs against an empty `library`
    // closure, treats every synced book as new, and the resulting
    // `setLibrary([only sync books])` can race with initLibrary's
    // `setLibrary([disk books])` — the empty-merged save can land on disk
    // afterwards and overwrite the loaded snapshot. The synced books stay
    // queued in `syncedBooks` state; this effect re-fires when
    // libraryLoaded flips to true and processes them then.
    if (!libraryLoaded) return;
    if (isSyncing) {
      debouncedUpdateLibrary();
    } else {
      updateLibrary();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [syncedBooks, updateLibrary, debouncedUpdateLibrary, libraryLoaded]);

  return { pullLibrary, pushLibrary, cancelSync };
};
