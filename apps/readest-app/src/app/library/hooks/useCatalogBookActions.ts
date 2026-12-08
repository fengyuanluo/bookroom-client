import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  fetchServerSyncBook,
  hydrateServerBook,
  isSyntheticServerBook,
  setServerBookState,
} from '@/services/bookroom/api';
import { isOnBookRoom } from '@/services/remote';
import { BookImportError, importExternalCandidate } from '@/services/search/importPipeline';
import {
  getBookSearchCandidate,
  isExternalSearchBook,
  type SearchCandidate,
} from '@/services/search/types';
import type { BookRoomUser } from '@/services/bookroom/session';
import type { EnvConfigType } from '@/services/environment';
import { useTranslation } from '@/hooks/useTranslation';
import { useLibraryStore } from '@/store/libraryStore';
import { useSettingsStore } from '@/store/settingsStore';
import type { Book, BookGroupType } from '@/types/book';
import type { AppService } from '@/types/system';
import { setBookGroup } from '@/utils/book';
import { eventDispatcher } from '@/utils/event';

interface UseCatalogBookActionsOptions {
  appService: AppService | null;
  envConfig: EnvConfigType;
  user: BookRoomUser | null;
  libraryBooks: Book[];
  upsertBook: (envConfig: EnvConfigType, book: Book) => Promise<void>;
  openPrimaryBook: (book: Book) => Promise<void>;
}

/**
 * Shared BookRoom primary + external-source catalog actions (details modal,
 * add-to-shelf via GroupingModal, external import, and open-to-read). Used by
 * both the main `/library` screen and the full-screen `/catalog` browser so
 * shelf state and import behavior stay identical across both surfaces.
 */
export const useCatalogBookActions = ({
  appService,
  envConfig,
  user,
  libraryBooks,
  upsertBook,
  openPrimaryBook,
}: UseCatalogBookActionsOptions) => {
  const _ = useTranslation();
  const [showDetailsBook, setShowDetailsBook] = useState<Book | null>(null);
  const [shelfBook, setShelfBook] = useState<Book | null>(null);
  const pendingExternalImportRef = useRef<SearchCandidate | null>(null);
  const detailModalSessionRef = useRef(0);
  const shelfImportControllersRef = useRef<Set<AbortController>>(new Set());

  useEffect(() => {
    const controllers = shelfImportControllersRef.current;
    return () => {
      for (const ctrl of controllers) {
        ctrl.abort();
      }
      controllers.clear();
    };
  }, []);

  const getImportErrorText = useCallback(
    (err: unknown) =>
      err instanceof BookImportError &&
      (err.status === 502 || err.status === 504 || err.status === 422)
        ? _('Source failed or is incomplete. Please try switching to another source.')
        : err instanceof Error
          ? err.message
          : _('Failed to import book'),
    [_],
  );

  const handleShowDetailsBook = useCallback((book: Book) => {
    detailModalSessionRef.current += 1;
    setShowDetailsBook(book);
  }, []);

  const handleCloseDetailsBook = useCallback(() => {
    detailModalSessionRef.current += 1;
    setShowDetailsBook(null);
  }, []);

  const handleOpenExternalOrPrimaryBook = useCallback(
    async (book: Book, candidate?: SearchCandidate) => {
      const targetCandidate = candidate ?? getBookSearchCandidate(book);
      const isExternal = targetCandidate
        ? targetCandidate.origin === 'external'
        : isExternalSearchBook(book);

      if (!isExternal || !targetCandidate) {
        detailModalSessionRef.current += 1;
        setShowDetailsBook(null);
        await openPrimaryBook(book);
        return;
      }

      if (!appService) return;
      const modalToken = detailModalSessionRef.current;
      eventDispatcher.dispatch('toast', {
        type: 'info',
        timeout: 2000,
        message: _('Importing {{title}}…', { title: targetCandidate.title }),
      });

      try {
        const result = await importExternalCandidate({
          candidate: targetCandidate,
          appService,
          envConfig,
          settings: useSettingsStore.getState().settings,
        });
        // Close protection: if user closed the detail modal while importing,
        // cancel automatic reader navigation and notify with a toast instead.
        if (detailModalSessionRef.current !== modalToken) {
          eventDispatcher.dispatch('toast', {
            type: 'success',
            timeout: 3500,
            message: _('Imported "{{title}}" to library', { title: result.book.title }),
          });
          return;
        }
        detailModalSessionRef.current += 1;
        setShowDetailsBook(null);
        await openPrimaryBook(result.book);
      } catch (err) {
        eventDispatcher.dispatch('toast', {
          type: 'error',
          timeout: 4000,
          message: getImportErrorText(err),
        });
      }
    },
    [appService, envConfig, openPrimaryBook, getImportErrorText, _],
  );

  // Add-to-shelf from the detail view or BookRoom catalog browser. Do NOT insert a
  // synthesized server-only result into libraryStore before the user confirms
  // GroupingModal; pass it transiently so Cancel leaves libraryStore untouched.
  const handleAddToShelf = useCallback(async (book: Book, candidate?: SearchCandidate) => {
    detailModalSessionRef.current += 1;
    setShowDetailsBook(null);
    const targetCandidate = candidate ?? getBookSearchCandidate(book);
    const isExternal = targetCandidate
      ? targetCandidate.origin === 'external'
      : isExternalSearchBook(book);
    if (isExternal && targetCandidate) {
      pendingExternalImportRef.current = targetCandidate;
      setShelfBook(book);
      return;
    }

    pendingExternalImportRef.current = null;
    const store = useLibraryStore.getState();
    const existing = store.getBookByHash(book.hash);
    if (existing && !existing.deletedAt) {
      setShelfBook(existing);
      return;
    }
    const hydrated = isSyntheticServerBook(book) ? await hydrateServerBook(book, existing) : book;
    setShelfBook(hydrated);
  }, []);

  const handleCancelShelfBook = useCallback(() => {
    pendingExternalImportRef.current = null;
    setShelfBook(null);
  }, []);

  const handleConfirmShelfBook = useCallback(
    async (group: BookGroupType | null) => {
      if (!shelfBook) return;
      const shelfName = group?.name ?? null;
      const pendingCandidate = pendingExternalImportRef.current;
      pendingExternalImportRef.current = null;

      if (pendingCandidate && appService) {
        const controller = new AbortController();
        shelfImportControllersRef.current.add(controller);
        eventDispatcher.dispatch('toast', {
          type: 'info',
          timeout: 2000,
          message: _('Importing {{title}}…', { title: pendingCandidate.title }),
        });
        void importExternalCandidate({
          candidate: pendingCandidate,
          appService,
          envConfig,
          settings: useSettingsStore.getState().settings,
          shelfName: shelfName || undefined,
          groupId: group?.id,
          signal: controller.signal,
        })
          .then((result) => {
            if (controller.signal.aborted) return;
            eventDispatcher.dispatch('toast', {
              type: 'success',
              timeout: 2500,
              message: shelfName
                ? _('Added to "{{shelf}}"', { shelf: shelfName })
                : _('Imported "{{title}}" to library', { title: result.book.title }),
            });
          })
          .catch((err) => {
            if (controller.signal.aborted) return;
            eventDispatcher.dispatch('toast', {
              type: 'error',
              timeout: 4000,
              message: getImportErrorText(err),
            });
          })
          .finally(() => {
            shelfImportControllersRef.current.delete(controller);
          });
        return;
      }

      const store = useLibraryStore.getState();
      const existing = store.getBookByHash(shelfBook.hash);

      // On BookRoom, write shelf state authoritatively via PUT /api/v1/books/{hash}/state
      // so ADR 0014 immediately materializes (or revives) the user's `books` row with
      // authoritative library metadata and cover_hash.
      if (isOnBookRoom(shelfBook) && user) {
        try {
          await setServerBookState(shelfBook.hash, { shelf: shelfName });
          const authoritative = await fetchServerSyncBook(shelfBook.hash);
          if (authoritative) {
            const merged: Book = {
              ...authoritative,
              ...(existing?.downloadedAt ? { downloadedAt: existing.downloadedAt } : {}),
              ...(existing?.filePath ? { filePath: existing.filePath } : {}),
              ...(existing?.altFilePaths ? { altFilePaths: existing.altFilePaths } : {}),
              ...(existing?.coverDownloadedAt && existing.coverHash === authoritative.coverHash
                ? {
                    coverDownloadedAt: existing.coverDownloadedAt,
                    coverImageUrl: existing.coverImageUrl,
                  }
                : {}),
            };
            if (merged.coverHash && !merged.coverDownloadedAt && appService) {
              await appService.downloadBookCovers([merged]).catch(() => {});
              merged.coverImageUrl = await appService.generateCoverImageUrl(merged);
            }
            await upsertBook(envConfig, merged);
            eventDispatcher.dispatch('toast', {
              type: 'success',
              timeout: 2000,
              message: shelfName
                ? _('Added to "{{shelf}}"', { shelf: shelfName })
                : _('Removed from shelf'),
            });
            return;
          }
        } catch (err) {
          console.warn('Server shelf update failed; falling back to local sync:', err);
        }
      }

      const base: Book = { ...(existing && !existing.deletedAt ? existing : shelfBook) };
      if (base.deletedAt) {
        const revivedAt = Math.max(Date.now(), (base.updatedAt ?? 0) + 1, base.deletedAt + 1);
        base.deletedAt = undefined;
        base.updatedAt = revivedAt;
      }
      setBookGroup(base, group?.id, group?.name);
      await upsertBook(envConfig, base);
      eventDispatcher.dispatch('toast', {
        type: 'success',
        timeout: 2000,
        message: shelfName
          ? _('Added to "{{shelf}}"', { shelf: shelfName })
          : _('Removed from shelf'),
      });
    },
    [appService, envConfig, shelfBook, upsertBook, user, getImportErrorText, _],
  );

  const shelfModalLibraryBooks = useMemo(() => {
    if (!shelfBook) return libraryBooks;
    const existing = useLibraryStore.getState().getBookByHash(shelfBook.hash);
    if (existing && !existing.deletedAt) return libraryBooks;
    if (existing?.deletedAt) {
      return libraryBooks.map((book) => (book.hash === shelfBook.hash ? { ...shelfBook } : book));
    }
    return [...libraryBooks, { ...shelfBook }];
  }, [libraryBooks, shelfBook]);

  return {
    showDetailsBook,
    setShowDetailsBook,
    shelfBook,
    setShelfBook,
    shelfModalLibraryBooks,
    handleShowDetailsBook,
    handleCloseDetailsBook,
    handleOpenExternalOrPrimaryBook,
    handleAddToShelf,
    handleCancelShelfBook,
    handleConfirmShelfBook,
  };
};
