import { Dispatch, SetStateAction, useCallback, useEffect, useRef } from 'react';
import { Book } from '@/types/book';
import { useEnv } from '@/context/EnvContext';
import { useSettingsStore } from '@/store/settingsStore';
import { useLibraryStore } from '@/store/libraryStore';
import { useTranslation } from '@/hooks/useTranslation';
import { useAppRouter } from '@/hooks/useAppRouter';
import { hasFileSyncMirror, useMakeBookAvailable } from '@/hooks/useMakeBookAvailable';
import { hydrateServerBook, isSyntheticServerBook } from '@/services/bookroom/api';
import { isAbsEbook, isAudiobook } from '@/utils/audiobook';
import { eventDispatcher } from '@/utils/event';
import { navigateToReader, showReaderWindow } from '@/utils/nav';

interface UseOpenBookOptions {
  setLoading: Dispatch<SetStateAction<boolean>>;
  handleBookDownload: (
    book: Book,
    options?: { redownload?: boolean; queued?: boolean },
  ) => Promise<boolean>;
}

/**
 * Shared "open this book" flow used both by per-item taps (`BookshelfItem`) and
 * the recently-read shelf. Centralizing it keeps the availability handling in
 * one place: cloud-synced books (which arrive on other devices as metadata +
 * progress without the file blob) are downloaded on demand, and a stale
 * in-place record is dropped instead of bouncing the user into a broken reader.
 */
export const useOpenBook = ({ setLoading, handleBookDownload }: UseOpenBookOptions) => {
  const _ = useTranslation();
  const router = useAppRouter();
  const { envConfig, appService } = useEnv();
  const openBookInNewWindow = useSettingsStore((s) => s.settings.openBookInNewWindow);
  const makeBookAvailable = useMakeBookAvailable({ setLoading, handleBookDownload });
  const navTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (navTimerRef.current !== null) {
        clearTimeout(navTimerRef.current);
        navTimerRef.current = null;
      }
    };
  }, []);

  const openBook = useCallback(
    async (book: Book, cfi?: string, options?: { highlightSearchResult?: boolean }) => {
      // A streaming audiobook opens in the player before any file-availability check.
      if (isAudiobook(book)) {
        router.push(`/player?id=${book.hash}`);
        return;
      }
      let targetBook = book;
      const isSynthetic = isSyntheticServerBook(book);
      if (isSynthetic) {
        const existing = useLibraryStore.getState().getBookByHash(book.hash);
        targetBook =
          existing && !existing.deletedAt ? existing : await hydrateServerBook(book, existing);
        if (!mountedRef.current) return;
      }

      // In-place books point at a file outside Books/<hash>/ that the user (or
      // another app) may have moved, renamed, or deleted between sessions. Probe
      // the source before navigating: if it's gone, drop the stale record
      // instead of opening the reader only to fail and bounce back. Restricted
      // to purely-local in-place books — cloud-synced books (`uploadedAt`) still
      // go through `makeBookAvailable`'s on-demand download path.
      //
      // This dispatch is the only automatic route into `handleBookDelete('both')`,
      // which tombstones the book and lets the file sync GC its directory off the
      // remote — so a device with a file mirror must never take it (#5265). A
      // missing LOCAL file is not evidence that the user wants the REMOTE copy
      // destroyed, and there the book is very likely still on the mirror;
      // `makeBookAvailable` below fetches it back instead.
      if (
        targetBook.filePath &&
        !isAbsEbook(targetBook) &&
        !targetBook.uploadedAt &&
        !targetBook.deletedAt &&
        !hasFileSyncMirror(targetBook)
      ) {
        const available = await appService?.isBookAvailable(targetBook);
        if (!mountedRef.current) return;
        if (!available) {
          eventDispatcher.dispatch('toast', {
            message: _(
              'Book file no longer exists. Confirm deletion to remove it from the library.',
            ),
            type: 'info',
          });
          eventDispatcher.dispatch('delete-books', { ids: [targetBook.hash] });
          return;
        }
      }
      const available = await makeBookAvailable(targetBook);
      if (!available || !mountedRef.current) return;
      const existingAfter = useLibraryStore.getState().getBookByHash(targetBook.hash);
      if (isSynthetic && (!existingAfter || existingAfter.deletedAt)) {
        await useLibraryStore.getState().upsertBook(envConfig, targetBook);
        if (!mountedRef.current) return;
      }
      const params = new URLSearchParams();
      if (cfi) params.set('cfi', cfi);
      if (cfi && options?.highlightSearchResult) params.set('highlight', 'search');
      const queryParams = params.size ? params.toString() : undefined;
      if (appService?.hasWindow && openBookInNewWindow) {
        showReaderWindow(appService, [targetBook.hash], queryParams);
      } else {
        if (navTimerRef.current !== null) clearTimeout(navTimerRef.current);
        navTimerRef.current = setTimeout(() => {
          navTimerRef.current = null;
          if (!mountedRef.current) return;
          navigateToReader(router, [targetBook.hash], queryParams);
        }, 0);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [appService, envConfig, makeBookAvailable, openBookInNewWindow],
  );

  return { openBook, makeBookAvailable };
};
