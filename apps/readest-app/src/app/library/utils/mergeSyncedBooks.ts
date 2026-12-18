import type { Book } from '@/types/book';
import {
  needsCoverRefresh,
  pickFresherCover,
  pickFresherMetadata,
  pickFresherReadingStatus,
} from '@/app/library/utils/libraryUtils';
import { getServerUrl } from '@/services/bookroom/session';
import { getBookChangedAt, getPrimaryLanguage, pickFresherGroup } from '@/utils/book';

const SWR_SNAPSHOT_PREFIX = 'bookroom:library:swr-snapshot:v1:';
const SWR_SNAPSHOT_MAX_BOOKS = 400;

function resolveSwrServerScope(serverUrl?: string | null): string {
  const explicit = serverUrl?.trim();
  if (explicit) return explicit;
  const configured = getServerUrl?.();
  if (configured) return configured;
  if (typeof window !== 'undefined' && window.location?.origin) {
    return window.location.origin;
  }
  return 'local';
}

function makeSwrSnapshotKey(userId: string, serverUrl?: string | null): string {
  const serverScope = resolveSwrServerScope(serverUrl);
  return `${SWR_SNAPSHOT_PREFIX}${encodeURIComponent(serverScope)}:${encodeURIComponent(userId)}`;
}

/**
 * True for an untouched ADR 0013 cloud-only placeholder (no shelf, no reading
 * status, no progress, not downloaded, no local path). Under ADR 0014, a complete
 * full pull (`since === 0`) prunes these placeholders when the server no longer
 * returns them in the user's shelf-scoped `books` table.
 */
export function isUntouchedBookRoomPlaceholder(book: Book): boolean {
  return (
    !!book.syncedAt &&
    !book.downloadedAt &&
    !book.filePath &&
    !book.deletedAt &&
    !book.groupName &&
    !book.readingStatus &&
    !book.progress
  );
}

export function isAbortError(err: unknown): boolean {
  if (!err) return false;
  if (typeof err === 'string') return err.toLowerCase().includes('abort');
  if (typeof err === 'object') {
    const name = (err as { name?: unknown }).name;
    if (name === 'AbortError') return true;
  }
  return false;
}

export function createAbortError(message = 'Aborted'): Error {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

/**
 * Yields control back to the browser event loop between sync batches using
 * `requestIdleCallback` (with a 50ms max-wait cap so background sync never starves)
 * or a macrotask `setTimeout(0)` fallback. Respects `AbortSignal` immediately.
 */
export function yieldToMainThread(signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(createAbortError());
  }
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    let idleId: number | null = null;
    let timerId: ReturnType<typeof setTimeout> | null = null;

    const cleanup = () => {
      if (idleId !== null && typeof window !== 'undefined' && 'cancelIdleCallback' in window) {
        (window as unknown as { cancelIdleCallback: (id: number) => void }).cancelIdleCallback(
          idleId,
        );
      }
      if (timerId !== null) {
        clearTimeout(timerId);
      }
      signal?.removeEventListener('abort', onAbort);
    };

    const done = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(createAbortError());
    };

    signal?.addEventListener('abort', onAbort, { once: true });

    if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
      idleId = window.requestIdleCallback(() => done(), { timeout: 50 });
    } else {
      timerId = setTimeout(done, 0);
    }
  });
}

function effectiveBookClock(book: Pick<Book, 'updatedAt' | 'deletedAt'>): number {
  return Math.max(book.updatedAt || 0, book.deletedAt || 0);
}

export interface MergeSyncedBooksBatchOptions {
  /** True only when a complete `since=0` full pull has finished without errors. */
  isCompleteFullPull?: boolean;
  /** Full set of hashes seen across all batches of a complete full pull. */
  fullPullHashes?: ReadonlySet<string>;
  lastSyncedAtBooks?: number;
  now?: number;
}

export interface MergeSyncedBooksBatchResult {
  merged: Book[];
  addedBooks: Book[];
  updatedHashes: Set<string>;
  coverRefreshBooks: Book[];
  prunedCount: number;
  changed: boolean;
}

/**
 * Pure, idempotent, HLC/timestamp + tombstone-safe batch merger for BookRoom sync.
 *
 * Guarantees:
 * - Zero duplicate `hash` entries regardless of repeated/overlapping batches.
 * - Non-`bookroom` remotes (e.g. `'local'`, `'opds:...'`) are never overwritten (ADR 0010).
 * - Local deletions (`deletedAt`) strictly newer than incoming cloud rows are NEVER resurrected.
 * - Server tombstones (`deletedAt`) newer or equal to local rows cleanly delete the book.
 * - Independent field clocks (`readingStatusUpdatedAt`, `coverUpdatedAt`, `metadataUpdatedAt`,
 *   `groupUpdatedAt`) follow the exact Readest/BookRoom CRDT merge contract.
 */
export function mergeSyncedBooksBatch(
  existingLibrary: readonly Book[],
  incomingBooks: readonly Book[],
  options: MergeSyncedBooksBatchOptions = {},
): MergeSyncedBooksBatchResult {
  const now = options.now ?? Date.now();
  const lastSyncedAtBooks = options.lastSyncedAtBooks ?? 0;

  // 1. Deduplicate existing library by hash (defensive) & build owner map
  const existingByHash = new Map<string, Book>();
  const orderedExisting: Book[] = [];
  for (const book of existingLibrary) {
    if (!book?.hash) continue;
    const prev = existingByHash.get(book.hash);
    if (!prev) {
      existingByHash.set(book.hash, book);
      orderedExisting.push(book);
    } else if (effectiveBookClock(book) >= effectiveBookClock(prev)) {
      existingByHash.set(book.hash, book);
      const idx = orderedExisting.indexOf(prev);
      if (idx >= 0) orderedExisting[idx] = book;
    }
  }

  // 2. Deduplicate incoming batch by hash keeping the freshest effective clock
  const syncedByHash = new Map<string, Book>();
  for (const raw of incomingBooks) {
    if (!raw?.hash) continue;

    const prev = syncedByHash.get(raw.hash);
    if (!prev || effectiveBookClock(raw) >= effectiveBookClock(prev)) {
      syncedByHash.set(raw.hash, raw);
    }
  }

  const updatedHashes = new Set<string>();
  const coverRefreshBooks: Book[] = [];
  let changed = false;

  // 3. Merge matched existing books
  const mergedExisting: Book[] = orderedExisting.map((oldBook) => {
    const incoming = syncedByHash.get(oldBook.hash);
    if (!incoming) return oldBook;
    // Preserve non-BookRoom books intact (ADR 0010): only books owned by
    // BookRoom (`remote === 'bookroom'` or legacy uploaded rows without remote)
    // may merge incoming BookRoom rows and stamp `remote = 'bookroom'`.
    const isOldBookRoomOwned =
      oldBook.remote === 'bookroom' || (!oldBook.remote && Boolean(oldBook.uploadedAt));
    if (!isOldBookRoomOwned) return oldBook;

    const localClock = effectiveBookClock(oldBook);
    const incomingClock = effectiveBookClock(incoming);
    const incomingRowWins = incomingClock >= localClock;

    const mergedBook: Book = incomingRowWins
      ? { ...oldBook, ...incoming, syncedAt: now }
      : { ...incoming, ...oldBook, syncedAt: now };

    // Explicit tombstone reconciliation:
    // - Local strictly-newer delete wins (never resurrect locally deleted book with stale cloud row).
    // - Server tombstone newer or equal to local wins (adopt remote delete cleanly).
    // - Strictly newer non-deleted cloud row clears an older tombstone.
    if (oldBook.deletedAt && localClock > incomingClock) {
      mergedBook.deletedAt = oldBook.deletedAt;
    } else if (incoming.deletedAt && incomingClock >= localClock) {
      mergedBook.deletedAt = incoming.deletedAt;
    } else if (!incoming.deletedAt && incoming.updatedAt > (oldBook.deletedAt ?? 0)) {
      mergedBook.deletedAt = null;
    }

    mergedBook.remote = 'bookroom';

    const status = pickFresherReadingStatus(oldBook, incoming);
    mergedBook.readingStatus = status.readingStatus;
    mergedBook.readingStatusUpdatedAt = status.readingStatusUpdatedAt;

    const cover = pickFresherCover(oldBook, incoming);
    mergedBook.coverHash = cover.coverHash;
    mergedBook.coverUpdatedAt = cover.coverUpdatedAt;

    const meta = pickFresherMetadata(oldBook, incoming);
    if (meta) {
      mergedBook.title = meta.title;
      mergedBook.author = meta.author;
      mergedBook.tags = meta.tags;
      mergedBook.metadata = meta.metadata;
      mergedBook.metadataUpdatedAt = meta.metadataUpdatedAt;
      if (meta.metadata) {
        mergedBook.primaryLanguage = getPrimaryLanguage(meta.metadata.language);
      }
    }

    const group = pickFresherGroup(oldBook, incoming, incoming.updatedAt >= oldBook.updatedAt);
    mergedBook.groupId = group.groupId;
    mergedBook.groupName = group.groupName;
    mergedBook.groupUpdatedAt = group.groupUpdatedAt;

    mergedBook.metadata = mergedBook.metadata ?? oldBook.metadata ?? incoming.metadata;

    if (needsCoverRefresh(oldBook, incoming)) {
      coverRefreshBooks.push(mergedBook);
    }

    updatedHashes.add(oldBook.hash);
    changed = true;
    return mergedBook;
  });

  // 4. Prune untouched BookRoom placeholders only after a complete full pull (ADR 0014)
  let afterPrune = mergedExisting;
  let prunedCount = 0;
  if (options.isCompleteFullPull) {
    const keepHashes = options.fullPullHashes ?? new Set(syncedByHash.keys());
    const before = mergedExisting.length;
    afterPrune = mergedExisting.filter((book) => {
      if (keepHashes.has(book.hash)) return true;
      if (!isUntouchedBookRoomPlaceholder(book)) return true;
      return Math.max(lastSyncedAtBooks, book.syncedAt ?? 0) < getBookChangedAt(book);
    });
    prunedCount = before - afterPrune.length;
    if (prunedCount > 0) changed = true;
  }

  // 5. Append newly adopted cloud books (sorted oldest-first to preserve order; zero duplicates)
  const presentHashes = new Set(afterPrune.map((b) => b.hash));
  const addedBooks: Book[] = [];
  const candidates = Array.from(syncedByHash.values()).sort(
    (a, b) => (a.updatedAt || 0) - (b.updatedAt || 0),
  );
  for (const incoming of candidates) {
    if (presentHashes.has(incoming.hash)) continue;
    if (!incoming.uploadedAt || incoming.deletedAt) continue;
    const adopted: Book = {
      ...incoming,
      syncedAt: now,
      remote: 'bookroom',
    };
    if (adopted.metadata?.language) {
      adopted.primaryLanguage = getPrimaryLanguage(adopted.metadata.language);
    }
    presentHashes.add(adopted.hash);
    addedBooks.push(adopted);
    changed = true;
  }

  const merged = addedBooks.length > 0 ? [...afterPrune, ...addedBooks] : afterPrune;
  return {
    merged,
    addedBooks,
    updatedHashes,
    coverRefreshBooks,
    prunedCount,
    changed,
  };
}

/**
 * Lightweight localStorage SWR snapshot for instant first-paint hydration on Web
 * before IndexedDB / network sync completes. Never stores tokens or binary payloads.
 */
export function readLibrarySwrSnapshot(
  userId: string | null | undefined,
  serverUrl?: string | null,
): Book[] {
  if (typeof window === 'undefined' || !userId) return [];
  try {
    const raw = window.localStorage.getItem(makeSwrSnapshotKey(userId, serverUrl));
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is Book =>
      Boolean(item && typeof item === 'object' && 'hash' in item),
    );
  } catch {
    return [];
  }
}

export function writeLibrarySwrSnapshot(
  userId: string | null | undefined,
  books: readonly Book[],
  serverUrl?: string | null,
): void {
  if (typeof window === 'undefined' || !userId) return;
  try {
    const live = books
      .filter((b) => b && b.hash && !b.deletedAt)
      .slice(0, SWR_SNAPSHOT_MAX_BOOKS)
      .map(({ coverImageUrl: _cover, ...rest }) => rest);
    window.localStorage.setItem(makeSwrSnapshotKey(userId, serverUrl), JSON.stringify(live));
  } catch {
    // Quota exceeded or restricted storage — fail silently; IndexedDB holds authoritative copy.
  }
}

export function clearLibrarySwrSnapshots(): void {
  if (typeof window === 'undefined') return;
  try {
    const toRemove: string[] = [];
    for (let i = 0; i < window.localStorage.length; i++) {
      const key = window.localStorage.key(i);
      if (key && key.startsWith(SWR_SNAPSHOT_PREFIX)) {
        toRemove.push(key);
      }
    }
    for (const key of toRemove) {
      window.localStorage.removeItem(key);
    }
  } catch {
    // Ignore storage access errors during cleanup.
  }
}
