'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { addPluginListener, invoke, type PluginListener } from '@tauri-apps/api/core';
import type { Book } from '@/types/book';
import { useAppLockStore } from '@/store/appLockStore';
import { useLibraryStore } from '@/store/libraryStore';
import { useReaderStore } from '@/store/readerStore';
import { clearBookProgress } from '@/store/readerProgressStore';
import environmentConfig, {
  getInitializedAppService,
  isTauriAppPlatform,
} from '@/services/environment';
import { getOSPlatform } from '@/utils/misc';
import { isAudiobook } from '@/utils/audiobook';
import { eventDispatcher } from '@/utils/event';
import { isMainAppWindow } from '@/utils/window';
import { getConfigFilename } from '@/utils/book';

// The browse tree is served by an exported MediaBrowserService, which any
// installed app is allowed to bind. Keep the published slice deliberately
// small — the most recently updated books, not the whole shelf — so a media
// client that connects only ever sees what the car actually needs.
export const MAX_CAR_MEDIA_BOOKS = 10;

export interface CarMediaBook {
  hash: string;
  title: string;
  author: string;
  isAudiobook: boolean;
  format: Book['format'];
  coverHash: string | null;
  artworkReady: boolean;
}

interface AndroidAutoPlaybackSource {
  sourcePath: string | null;
  configPath: string | null;
}

interface AndroidAutoPlaybackSourceState {
  key: string | null;
  sources: Map<string, AndroidAutoPlaybackSource>;
}

type CoverThumbnail = { coverHash: string | null; url: string };

const isPlayableCarMediaBook = (book: Book): boolean =>
  !book.deletedAt &&
  // `downloadedAt` never syncs (types/book.ts), so a row that arrived from the
  // cloud carries `undefined`, not `null`. Testing `!== null` admits every one
  // of them and the car offers books with no bytes on this device; match the
  // truthiness test used everywhere else.
  (!!book.downloadedAt || !!book.filePath || !!book.url || book.format === 'ABS');

// O(N · K) top-K selection (K = MAX_CAR_MEDIA_BOOKS = 10) instead of sorting
// all 20,000 books on every library update.
const selectRecentCarMediaBooks = (library: Book[]): Book[] => {
  const top: Book[] = [];
  for (let i = 0; i < library.length; i++) {
    const book = library[i]!;
    if (!isPlayableCarMediaBook(book)) continue;
    if (top.length < MAX_CAR_MEDIA_BOOKS) {
      top.push(book);
      // Insertion step to keep `top` descending by updatedAt (stable on ties).
      let j = top.length - 1;
      while (j > 0 && top[j]!.updatedAt > top[j - 1]!.updatedAt) {
        const tmp = top[j - 1]!;
        top[j - 1] = top[j]!;
        top[j] = tmp;
        j--;
      }
    } else if (book.updatedAt > top[MAX_CAR_MEDIA_BOOKS - 1]!.updatedAt) {
      top[MAX_CAR_MEDIA_BOOKS - 1] = book;
      let j = MAX_CAR_MEDIA_BOOKS - 1;
      while (j > 0 && top[j]!.updatedAt > top[j - 1]!.updatedAt) {
        const tmp = top[j - 1]!;
        top[j - 1] = top[j]!;
        top[j] = tmp;
        j--;
      }
    }
  }
  return top;
};

const toCarMediaBook = (book: Book, coverThumbnails: Map<string, CoverThumbnail>): CarMediaBook => {
  const { hash, title, author, coverHash } = book;
  const normalizedCoverHash = coverHash ?? null;
  const thumbnail = coverThumbnails.get(hash);
  return {
    hash,
    title,
    author,
    // The native browse tree uses this flag to route audiobooks to the player.
    isAudiobook: isAudiobook(book),
    format: book.format,
    coverHash: normalizedCoverHash,
    artworkReady: !!thumbnail && thumbnail.coverHash === normalizedCoverHash,
  };
};

export const getCarMediaLibraryBooks = (
  library: Book[],
  coverThumbnails: Map<string, CoverThumbnail> = new Map(),
): CarMediaBook[] =>
  selectRecentCarMediaBooks(library).map((book) => toCarMediaBook(book, coverThumbnails));

export const getCarMediaPlaybackSourceKey = (
  library: Book[],
  publishedBooks: CarMediaBook[],
): string => {
  if (publishedBooks.length === 0) return '[]';
  const storeState = useLibraryStore.getState();
  const useStoreIndex = library === storeState.library;
  let booksByHash: Map<string, Book> | null = null;
  if (!useStoreIndex) {
    const wanted = new Set(publishedBooks.map((b) => b.hash));
    booksByHash = new Map<string, Book>();
    for (let i = 0; i < library.length && booksByHash.size < wanted.size; i++) {
      const book = library[i]!;
      if (wanted.has(book.hash)) booksByHash.set(book.hash, book);
    }
  }
  const sourceKeys = publishedBooks.map(({ hash, format }) => {
    const book = useStoreIndex ? storeState.getBookByHash(hash) : booksByHash!.get(hash);
    return [
      hash,
      format,
      book?.filePath ?? null,
      book?.url ?? null,
      book?.downloadedAt ?? null,
    ] as const;
  });
  sourceKeys.sort(([leftHash], [rightHash]) => leftHash.localeCompare(rightHash));
  return JSON.stringify(sourceKeys);
};

const CarMediaLibraryPublisher = () => {
  const library = useLibraryStore((state) => state.library);
  const libraryLoaded = useLibraryStore((state) => state.libraryLoaded);
  const coverThumbnails = useLibraryStore((state) => state.coverThumbnails);
  const isLockInitialized = useAppLockStore((state) => state.isInitialized);
  const isUnlocked = useAppLockStore((state) => state.isUnlocked);
  const [selectionListenerReady, setSelectionListenerReady] = useState(false);
  const [playbackSourceState, setPlaybackSourceState] = useState<AndroidAutoPlaybackSourceState>({
    key: null,
    sources: new Map(),
  });

  // App Lock exists to keep the shelf away from whoever is holding the phone.
  // The car browse tree has to disappear with it — and because the native side
  // persists the last published list, locking has to publish an empty one
  // rather than simply stop publishing.
  const locked = !isLockInitialized || !isUnlocked;
  const lockedRef = useRef(locked);
  lockedRef.current = locked;

  const isAndroid = getOSPlatform() === 'android';

  // Select top-K recent playable books only when `library` or `locked` changes;
  // cover thumbnail updates then map only those <= 10 books instead of scanning
  // the whole 20,000-book library again.
  const recentPlayableBooks = useMemo(
    () => (locked ? [] : selectRecentCarMediaBooks(library)),
    [library, locked],
  );
  const baseCarMediaBooks = useMemo(
    () => recentPlayableBooks.map((book) => toCarMediaBook(book, coverThumbnails)),
    [recentPlayableBooks, coverThumbnails],
  );
  const carMediaBooks = useMemo(
    () =>
      baseCarMediaBooks.map((book) => ({
        ...book,
        sourcePath: playbackSourceState.sources.get(book.hash)?.sourcePath ?? null,
        configPath: playbackSourceState.sources.get(book.hash)?.configPath ?? null,
      })),
    [baseCarMediaBooks, playbackSourceState.sources],
  );
  const booksJson = useMemo(() => JSON.stringify(carMediaBooks), [carMediaBooks]);
  const publishedBooksRef = useRef(carMediaBooks);
  publishedBooksRef.current = carMediaBooks;

  // `library` gets a fresh array reference on every progress save — that is
  // every page turn and every TTS paragraph advance — and `coverThumbnails`
  // gets a fresh Map for each thumbnail that lands. Key the artwork effect on
  // the identity of the published set so neither storm re-requests thumbnails.
  const artworkKey = useMemo(
    () => carMediaBooks.map((book) => `${book.hash}:${book.coverHash ?? ''}`).join(','),
    [carMediaBooks],
  );
  const playbackSourceKey = useMemo(
    () => (isAndroid ? getCarMediaPlaybackSourceKey(library, baseCarMediaBooks) : ''),
    [isAndroid, baseCarMediaBooks, library],
  );

  useEffect(() => {
    if (locked || !libraryLoaded || !isTauriAppPlatform() || getOSPlatform() !== 'android') return;

    // Android Auto artwork must be exposed as a local content:// URI. Reuse
    // Readest's bounded JPEG thumbnail cache rather than parceling full cover
    // bitmaps through the media browser. Thumbnail-ready events update the
    // store above, which republishes the library and refreshes the car UI.
    const appService = getInitializedAppService();
    if (!appService?.supportsCoverThumbnailOptimization) return;
    const storeState = useLibraryStore.getState();
    for (const published of publishedBooksRef.current) {
      const book = storeState.getBookByHash(published.hash);
      if (book) appService.requestCoverThumbnail(book);
    }
  }, [artworkKey, libraryLoaded, locked]);

  useEffect(() => {
    if (locked || !libraryLoaded || !isTauriAppPlatform() || getOSPlatform() !== 'android') return;
    const appService = getInitializedAppService();
    if (!appService) return;

    let cancelled = false;
    const storeState = useLibraryStore.getState();
    void Promise.all(
      publishedBooksRef.current.map(async ({ hash }) => {
        const book = storeState.getBookByHash(hash);
        if (!book) return [hash, { sourcePath: null, configPath: null }] as const;
        const [sourcePath, configPath] = await Promise.all([
          appService.resolveNativeBookFilePath(book).catch((error) => {
            console.warn(`Failed to resolve Android Auto source for ${hash}:`, error);
            return null;
          }),
          appService.resolveFilePath(getConfigFilename(book), 'Books').catch(() => null),
        ]);
        return [hash, { sourcePath, configPath }] as const;
      }),
    )
      .then((entries) => {
        if (!cancelled) {
          setPlaybackSourceState({ key: playbackSourceKey, sources: new Map(entries) });
        }
      })
      .catch((error) => console.warn('Failed to resolve Android Auto book paths:', error));

    return () => {
      cancelled = true;
    };
  }, [libraryLoaded, locked, playbackSourceKey]);

  useEffect(() => {
    if (!libraryLoaded || !isTauriAppPlatform()) return;
    const platform = getOSPlatform();
    if (!['android', 'ios'].includes(platform)) return;
    if (
      platform === 'android' &&
      (!selectionListenerReady || (!locked && playbackSourceState.key !== playbackSourceKey))
    )
      return;
    void invoke('plugin:native-tts|update_media_library', {
      payload: { booksJson },
    }).catch((error) => console.warn('Failed to update car media library:', error));
  }, [
    booksJson,
    libraryLoaded,
    locked,
    playbackSourceKey,
    playbackSourceState.key,
    selectionListenerReady,
  ]);

  useEffect(() => {
    if (!isMainAppWindow() || !isTauriAppPlatform() || getOSPlatform() !== 'android') return;

    let listener: PluginListener | undefined;
    let cancelled = false;
    void addPluginListener(
      'native-tts',
      'media-session-play-book',
      ({ bookHash }: { bookHash?: string }) => {
        if (!bookHash || lockedRef.current) return;
        // Hand the selection to the shared deep-link path (useOpenLaunchLinks):
        // it defers until the library has hydrated, downloads a cloud-only
        // book before opening it, and switches an already-mounted reader in
        // place. Re-implementing any of that here would be a second, untested
        // copy of it.
        const url = `readest://book/${encodeURIComponent(bookHash)}?autoplay=tts`;
        eventDispatcher.dispatch('app-incoming-url', { urls: [url] });
      },
    )
      .then((registered) => {
        if (cancelled) {
          void registered.unregister();
        } else {
          listener = registered;
          // update_media_library installs the native-to-WebView event bridge
          // and drains any book selected while the process was cold. Publish
          // only after this listener exists so that one-shot event cannot be
          // lost during startup.
          setSelectionListenerReady(true);
        }
      })
      .catch((error) => console.warn('Failed to listen for Android Auto selections:', error));

    return () => {
      cancelled = true;
      void listener?.unregister();
    };
  }, []);

  // CarPlay starts a book in Swift while the phone is locked, because iOS
  // suspends this WebView then (#7566). Back on screen, the reader takes over:
  // the native player stops, having saved its position to the book's config,
  // so an open copy of the book reloads from disk and reads on if it played.
  // Not behind App Lock: the native player keeps going until it opens.
  useEffect(() => {
    if (locked || !isMainAppWindow() || !isTauriAppPlatform() || getOSPlatform() !== 'ios') {
      return;
    }

    const takeOver = async () => {
      if (document.visibilityState !== 'visible') return;
      const { bookHash, playing } = await invoke<{ bookHash: string | null; playing: boolean }>(
        'plugin:native-tts|take_cold_playback',
      );
      if (!bookHash) return;
      // recreateViewer, but each pane keeps whether it is the primary one.
      // Its old progress goes first: autoplay starts once the view has
      // progress, and the old page's would start it there.
      const { viewStates, initViewState } = useReaderStore.getState();
      for (const [key, viewState] of Object.entries(viewStates)) {
        if (key.startsWith(`${bookHash}-`) && viewState.key === key) {
          clearBookProgress(key);
          // A failed reload shows its error on the view; autoplay then stops.
          initViewState(environmentConfig, bookHash, key, viewState.isPrimary, true).catch(
            (error) => console.warn('Failed to reload the book for CarPlay Read Aloud:', error),
          );
        }
      }
      if (playing) {
        const url = `readest://book/${encodeURIComponent(bookHash)}?autoplay=tts`;
        eventDispatcher.dispatch('app-incoming-url', { urls: [url] });
      }
    };
    const onVisibilityChange = () => {
      takeOver().catch((error) => console.warn('Failed to take over CarPlay Read Aloud:', error));
    };
    onVisibilityChange();
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => document.removeEventListener('visibilitychange', onVisibilityChange);
  }, [locked]);

  return null;
};

// Only Android Auto and the iOS car UI read the published library; elsewhere every effect above
// returns early, yet each library write (a page turn's progress among them) re-rendered it.
const CarMediaLibraryBridge = () =>
  isTauriAppPlatform() && ['android', 'ios'].includes(getOSPlatform()) ? (
    <CarMediaLibraryPublisher />
  ) : null;

export default CarMediaLibraryBridge;
