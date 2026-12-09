import { create } from 'zustand';
import { Book, BookGroupType, ReadingStatus } from '@/types/book';
import { EnvConfigType, isTauriAppPlatform } from '@/services/environment';
import { BOOK_UNGROUPED_NAME } from '@/services/constants';
import { md5Fingerprint } from '@/utils/md5';
import { isMainAppWindow } from '@/utils/window';

export type BackgroundSyncStatus = 'idle' | 'syncing' | 'error' | 'cancelled';

export interface BackgroundSyncState {
  status: BackgroundSyncStatus;
  loadedCount: number;
  totalCount: number | null;
  batchCount: number;
  error: string | null;
  lastCompletedAt: number | null;
}

const INITIAL_BACKGROUND_SYNC: BackgroundSyncState = {
  status: 'idle',
  loadedCount: 0,
  totalCount: null,
  batchCount: 0,
  error: null,
  lastCompletedAt: null,
};

interface LibraryState {
  library: Book[]; // might contain deleted books
  libraryLoaded: boolean;
  isSyncing: boolean;
  // An empty library waiting for its book list from Readest Cloud (minutes on
  // a slow network), before isSyncing shows the books being added.
  isPullingLibrary: boolean;
  syncProgress: number;
  backgroundSync: BackgroundSyncState;
  checkOpenWithBooks: boolean;
  checkLastOpenBooks: boolean;
  checkPendingLaunchLink: boolean;
  currentBookshelf: Book[];
  selectedBooks: Set<string>; // hashes for books, ids for groups
  groups: Record<string, string>;
  hashIndex: Map<string, number>; // hash -> array index for O(1) lookup
  visibleLibrary: Book[];
  visibleHashIndex: Map<string, number>; // hash -> visibleLibrary index for O(1) progress updates
  coverThumbnails: Map<string, { coverHash: string | null; url: string }>;
  setIsSyncing: (syncing: boolean) => void;
  setIsPullingLibrary: (pulling: boolean) => void;
  setSyncProgress: (progress: number) => void;
  setBackgroundSync: (patch: Partial<BackgroundSyncState>) => void;
  resetBackgroundSync: () => void;
  setSelectedBooks: (ids: string[]) => void;
  getSelectedBooks: () => string[];
  toggleSelectedBook: (id: string) => void;
  getVisibleLibrary: () => Book[];
  getBookByHash: (hash: string) => Book | undefined;
  setCheckOpenWithBooks: (check: boolean) => void;
  setCheckLastOpenBooks: (check: boolean) => void;
  setCheckPendingLaunchLink: (check: boolean) => void;
  setLibrary: (books: Book[]) => void;
  /** Hydrates instant first-paint SWR snapshot without flipping `libraryLoaded` before disk read completes. */
  hydrateSwrLibrary: (books: Book[]) => void;
  setBookCoverThumbnail: (hash: string, coverHash: string | null, url: string) => void;
  // The third parameter is required (no `?`) so a future caller cannot
  // accidentally clear `readingStatus` by omitting it. Pass the desired final
  // value explicitly: the existing `readingStatus`, `undefined` to clear, or
  // a new status like 'finished'.
  updateBookProgress: (
    hash: string,
    progress: [number, number],
    readingStatus: ReadingStatus | undefined,
  ) => void;
  updateBook: (envConfig: EnvConfigType, book: Book) => Promise<void>;
  upsertBook: (envConfig: EnvConfigType, book: Book) => Promise<void>;
  updateBooks: (
    envConfig: EnvConfigType,
    books: Book[],
    options?: { skipSave?: boolean },
  ) => Promise<void>;
  setCurrentBookshelf: (bookshelf: Book[]) => void;
  refreshGroups: () => void;
  rebuildHashIndex: () => void;
  addGroup: (name: string) => BookGroupType;
  getGroups: () => BookGroupType[];
  getGroupId: (path: string) => string | undefined;
  getGroupName: (id: string) => string | undefined;
  getParentPath: (path: string) => string | undefined;
  getGroupsByParent: (parentPath?: string) => BookGroupType[];
}

function buildHashIndex(books: Book[]): Map<string, number> {
  const index = new Map<string, number>();
  for (let i = 0; i < books.length; i++) {
    index.set(books[i]!.hash, i);
  }
  return index;
}

function buildVisibleLibrary(books: Book[]): {
  visibleLibrary: Book[];
  visibleHashIndex: Map<string, number>;
} {
  const visibleLibrary: Book[] = [];
  const visibleHashIndex = new Map<string, number>();
  for (let i = 0; i < books.length; i++) {
    const book = books[i]!;
    if (!book.deletedAt) {
      visibleHashIndex.set(book.hash, visibleLibrary.length);
      visibleLibrary.push(book);
    }
  }
  return { visibleLibrary, visibleHashIndex };
}

export const useLibraryStore = create<LibraryState>((set, get) => ({
  library: [],
  libraryLoaded: false,
  isSyncing: false,
  isPullingLibrary: false,
  syncProgress: 0,
  backgroundSync: { ...INITIAL_BACKGROUND_SYNC },
  currentBookshelf: [],
  selectedBooks: new Set(),
  groups: {},
  hashIndex: new Map(),
  visibleLibrary: [],
  visibleHashIndex: new Map(),
  coverThumbnails: new Map(),
  checkOpenWithBooks: isTauriAppPlatform(),
  checkLastOpenBooks: isTauriAppPlatform(),
  // Holds the Library blank while useOpenLaunchLinks checks for a pending
  // widget-tap deep link, so it doesn't flash before the reader takes over.
  // Only the launch window reads a cold-start link, so only it holds the gate.
  checkPendingLaunchLink: isTauriAppPlatform() && isMainAppWindow(),

  setIsSyncing: (syncing: boolean) => set({ isSyncing: syncing }),
  setIsPullingLibrary: (pulling: boolean) => set({ isPullingLibrary: pulling }),
  setSyncProgress: (progress: number) => set({ syncProgress: progress }),
  setBackgroundSync: (patch) =>
    set((state) => ({
      backgroundSync: { ...state.backgroundSync, ...patch },
    })),
  resetBackgroundSync: () => set({ backgroundSync: { ...INITIAL_BACKGROUND_SYNC } }),
  getVisibleLibrary: () => get().visibleLibrary,
  getBookByHash: (hash: string) => {
    const { library, hashIndex } = get();
    const idx = hashIndex.get(hash);
    return idx !== undefined ? library[idx] : undefined;
  },

  setCurrentBookshelf: (bookshelf: Book[]) => {
    set({ currentBookshelf: bookshelf });
  },

  setCheckOpenWithBooks: (check) => set({ checkOpenWithBooks: check }),
  setCheckLastOpenBooks: (check) => set({ checkLastOpenBooks: check }),
  setCheckPendingLaunchLink: (check) => set({ checkPendingLaunchLink: check }),
  setLibrary: (books) => {
    const coverThumbnails = new Map(get().coverThumbnails);
    const liveCoverHashes = new Map(
      books.filter((book) => !book.deletedAt).map((book) => [book.hash, book.coverHash ?? null]),
    );
    for (const [hash, thumbnail] of coverThumbnails) {
      if (liveCoverHashes.get(hash) !== thumbnail.coverHash) coverThumbnails.delete(hash);
    }
    const { visibleLibrary, visibleHashIndex } = buildVisibleLibrary(books);
    set({
      library: books,
      libraryLoaded: true,
      hashIndex: buildHashIndex(books),
      visibleLibrary,
      visibleHashIndex,
      coverThumbnails,
    });
    get().refreshGroups();
  },

  hydrateSwrLibrary: (books) => {
    if (!books.length) return;
    const state = get();
    if (state.libraryLoaded || state.library.length > 0) return;
    const { visibleLibrary, visibleHashIndex } = buildVisibleLibrary(books);
    set({
      library: books,
      hashIndex: buildHashIndex(books),
      visibleLibrary,
      visibleHashIndex,
    });
    get().refreshGroups();
  },

  setBookCoverThumbnail: (hash, coverHash, url) => {
    const { library, hashIndex, coverThumbnails } = get();
    const idx = hashIndex.get(hash);
    if (idx === undefined || (library[idx]?.coverHash ?? null) !== coverHash) return;

    const current = coverThumbnails.get(hash);
    if (current?.coverHash === coverHash && current.url === url) return;
    const next = new Map(coverThumbnails);
    next.set(hash, { coverHash, url });
    set({ coverThumbnails: next });
  },

  // Immutable lightweight progress update — skips refreshGroups (which is the
  // expensive O(n) MD5 path) and updates the single matching visibleLibrary
  // index in place on a shallow copy instead of filtering all 20k books on
  // every page turn.
  updateBookProgress: (hash, progress, readingStatus) => {
    const { library, hashIndex, visibleLibrary, visibleHashIndex } = get();
    const idx = hashIndex.get(hash);
    if (idx === undefined) return;
    const book = library[idx]!;
    const statusChanged = readingStatus !== book.readingStatus;
    const updatedBook: Book = {
      ...book,
      progress,
      readingStatus,
      readingStatusUpdatedAt: statusChanged ? Date.now() : book.readingStatusUpdatedAt,
      updatedAt: Date.now(),
    };
    const newLibrary = library.slice();
    newLibrary[idx] = updatedBook;

    const visIdx = visibleHashIndex.get(hash);
    if (!updatedBook.deletedAt && visIdx !== undefined && visibleLibrary[visIdx]?.hash === hash) {
      const nextVisible = visibleLibrary.slice();
      nextVisible[visIdx] = updatedBook;
      set({
        library: newLibrary,
        visibleLibrary: nextVisible,
      });
      return;
    }
    if (updatedBook.deletedAt && visIdx === undefined) {
      set({ library: newLibrary });
      return;
    }
    const rebuilt = buildVisibleLibrary(newLibrary);
    set({
      library: newLibrary,
      visibleLibrary: rebuilt.visibleLibrary,
      visibleHashIndex: rebuilt.visibleHashIndex,
    });
  },

  rebuildHashIndex: () => {
    const { library } = get();
    const { visibleLibrary, visibleHashIndex } = buildVisibleLibrary(library);
    set({ hashIndex: buildHashIndex(library), visibleLibrary, visibleHashIndex });
  },

  updateBook: async (envConfig: EnvConfigType, book: Book) => {
    const appService = await envConfig.getAppService();
    const { library, hashIndex } = get();
    const idx = hashIndex.get(book.hash);
    // Build the new library immutably — never mutate the previous-state array.
    const newLibrary =
      idx !== undefined
        ? [...library.slice(0, idx), book, ...library.slice(idx + 1)]
        : library.slice();
    const { visibleLibrary, visibleHashIndex } = buildVisibleLibrary(newLibrary);
    set({
      library: newLibrary,
      hashIndex: buildHashIndex(newLibrary),
      visibleLibrary,
      visibleHashIndex,
    });
    await appService.saveLibraryBooks(newLibrary);
  },

  upsertBook: async (envConfig: EnvConfigType, book: Book) => {
    const appService = await envConfig.getAppService();
    let { library, hashIndex } = get();
    const { libraryLoaded, refreshGroups } = get();
    if (!libraryLoaded) {
      library = await appService.loadLibraryBooks();
      hashIndex = buildHashIndex(library);
    }
    const idx = hashIndex.get(book.hash);
    const newLibrary =
      idx !== undefined
        ? [...library.slice(0, idx), book, ...library.slice(idx + 1)]
        : [...library, book];
    const { visibleLibrary, visibleHashIndex } = buildVisibleLibrary(newLibrary);
    set({
      library: newLibrary,
      libraryLoaded: true,
      hashIndex: buildHashIndex(newLibrary),
      visibleLibrary,
      visibleHashIndex,
    });
    refreshGroups();
    await appService.saveLibraryBooks(newLibrary);
  },

  updateBooks: async (
    envConfig: EnvConfigType,
    books: Book[],
    options?: { skipSave?: boolean },
  ) => {
    if (!books?.length) return;

    // Hardening: if a caller (e.g. /send, the inbox drainer) hits us before
    // `setLibrary` has populated the store, merging against the empty
    // in-memory array would persist `books` as the *entire* library and
    // clobber whatever is on disk. Load the real library first.
    let { library } = get();
    const { libraryLoaded, refreshGroups } = get();
    if (!libraryLoaded) {
      const appService = await envConfig.getAppService();
      library = await appService.loadLibraryBooks();
      const loadedVisible = buildVisibleLibrary(library);
      set({
        library,
        libraryLoaded: true,
        hashIndex: buildHashIndex(library),
        visibleLibrary: loadedVisible.visibleLibrary,
        visibleHashIndex: loadedVisible.visibleHashIndex,
      });
    }

    const mergedByHash = new Map<string, Book>();
    for (const existing of library) {
      mergedByHash.set(existing.hash, existing);
    }
    for (const incoming of books) {
      const existing = mergedByHash.get(incoming.hash);
      // CLI-SYNC-001: Protect live `remote === 'bookroom'` books from being silently
      // overwritten to `'opds:<id>'` (or another conflicting remote) by incoming merges/replicas.
      if (
        existing &&
        !existing.deletedAt &&
        existing.remote === 'bookroom' &&
        incoming.remote &&
        incoming.remote !== 'bookroom'
      ) {
        console.warn(
          `[libraryStore.updateBooks] Preserving remote="bookroom" against incoming remote="${incoming.remote}" for hash=${incoming.hash}`,
        );
        mergedByHash.set(incoming.hash, { ...incoming, remote: 'bookroom' });
        continue;
      }
      mergedByHash.set(incoming.hash, incoming);
    }
    const newLibrary = Array.from(mergedByHash.values());
    const { visibleLibrary, visibleHashIndex } = buildVisibleLibrary(newLibrary);
    set({
      library: newLibrary,
      hashIndex: buildHashIndex(newLibrary),
      visibleLibrary,
      visibleHashIndex,
    });
    refreshGroups();

    if (!options?.skipSave) {
      const appService = await envConfig.getAppService();
      await appService.saveLibraryBooks(newLibrary);
    }
  },

  setSelectedBooks: (ids: string[]) => {
    set({ selectedBooks: new Set(ids) });
  },

  getSelectedBooks: () => {
    return Array.from(get().selectedBooks);
  },

  toggleSelectedBook: (id: string) => {
    set((state) => {
      const newSelection = new Set(state.selectedBooks);
      if (newSelection.has(id)) {
        newSelection.delete(id);
      } else {
        newSelection.add(id);
      }
      return { selectedBooks: newSelection };
    });
  },

  refreshGroups: () => {
    const { library } = get();
    const groups: Record<string, string> = {};

    library.forEach((book) => {
      if (book.groupName && book.groupName !== BOOK_UNGROUPED_NAME && !book.deletedAt) {
        groups[md5Fingerprint(book.groupName)] = book.groupName;
        let nextSlashIndex = book.groupName.indexOf('/', 0);
        while (nextSlashIndex > 0) {
          const groupName = book.groupName.substring(0, nextSlashIndex);
          groups[md5Fingerprint(groupName)] = groupName;
          nextSlashIndex = book.groupName.indexOf('/', nextSlashIndex + 1);
        }
      }
    });

    set({ groups });
  },

  addGroup: (name: string) => {
    const trimmedName = name.trim();
    if (!trimmedName) {
      throw new Error('Group name cannot be empty');
    }

    const id = md5Fingerprint(trimmedName);
    const { groups } = get();

    set({ groups: { ...groups, [id]: trimmedName } });

    return { id, name: trimmedName };
  },

  getGroups: () => {
    const { groups } = get();
    return Object.entries(groups)
      .map(([id, name]) => ({ id, name }))
      .sort((a, b) => a.name.localeCompare(b.name));
  },

  getGroupId: (path: string) => {
    const { groups } = get();

    const directId = Object.entries(groups).find(([_, name]) => name === path)?.[0];
    if (directId) {
      return directId;
    }

    return md5Fingerprint(path);
  },

  getGroupName: (id: string) => {
    return get().groups[id];
  },

  getParentPath: (path: string) => {
    const lastSlashIndex = path.lastIndexOf('/');
    if (lastSlashIndex === -1) return '';
    return path.slice(0, lastSlashIndex);
  },

  getGroupsByParent: (parentPath?: string) => {
    const { groups } = get();
    const result: BookGroupType[] = [];
    Object.entries(groups).forEach(([id, name]) => {
      const groupParentPath = get().getParentPath(name);
      if (groupParentPath === (parentPath || '')) {
        result.push({ id, name });
      }
    });
    return result;
  },
}));
