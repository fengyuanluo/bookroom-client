import { useCallback, useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useEnv } from '@/context/EnvContext';
import { useSyncContext } from '@/context/SyncContext';
import { SyncData, SyncOp, SyncResult, SyncType } from '@/libs/sync';
import { getSession, SESSION_CHANGE_EVENT } from '@/services/bookroom/session';
import { recordFlow } from '@/services/sync/dataFlow/log';
import type { FlowDirection } from '@/services/sync/dataFlow/types';
import { isSyncCategoryEnabled } from '@/services/sync/syncCategories';
import { useSettingsStore } from '@/store/settingsStore';
import { useBookDataStore } from '@/store/bookDataStore';
import { transformBookConfigFromDB } from '@/utils/transform';
import { transformBookNoteFromDB } from '@/utils/transform';
import { transformBookFromDB } from '@/utils/transform';
import { DBBook, DBBookConfig, DBBookNote } from '@/types/records';
import { Book, BookConfig, BookDataRecord, BookNote } from '@/types/book';
import { isAbortError, yieldToMainThread } from '@/app/library/utils/mergeSyncedBooks';
import { navigateToLogin } from '@/utils/nav';
import { useReaderStore } from '@/store/readerStore';

const transformsFromDB = {
  books: transformBookFromDB,
  notes: transformBookNoteFromDB,
  configs: transformBookConfigFromDB,
};

// The incremental-pull watermark. The server stamps a `synced_at` on every
// books write (issue #4678), so it — not updated_at — is the monotonic cursor:
// keying on it lets a server-resolved merge propagate without the date-read
// library jumping to sync-processing time. Rows without synced_at (configs,
// notes, or a pre-migration server) fall back to max(updated_at, deleted_at);
// for books a delete bumps synced_at too, so deleted_at need not be consulted.
export const computeMaxTimestamp = (records: BookDataRecord[]): number => {
  let maxTime = 0;
  for (const rec of records) {
    if (rec.synced_at) {
      maxTime = Math.max(maxTime, new Date(rec.synced_at).getTime());
      continue;
    }
    if (rec.updated_at) {
      maxTime = Math.max(maxTime, new Date(rec.updated_at).getTime());
    }
    if (rec.deleted_at) {
      maxTime = Math.max(maxTime, new Date(rec.deleted_at).getTime());
    }
  }
  return maxTime;
};

// Count the records a pull surfaces to the user as "synced". Deleted records
// never count. For books we additionally require an upload state: a book is
// indexed in the cloud as soon as its metadata syncs, but updateLibrary only
// adds books that are uploaded && !deleted, so counting metadata-only books
// would over-report relative to what actually lands in the library.
export const countSyncedRecords = (
  type: SyncType,
  records: BookDataRecord[] | null | undefined,
): number => {
  if (!records?.length) return 0;
  return records.filter((rec) => !rec.deleted_at && (type !== 'books' || !!rec.uploaded_at)).length;
};

const FLOW_KINDS = { books: 'books', configs: 'progress', notes: 'notes' } as const;

// Book rows are metadata: their files are counted by the transfer manager.
const recordCloudFlow = (
  direction: FlowDirection,
  type: SyncType,
  count: number,
  error?: string,
) => {
  if (type === 'stats') return;
  const kind = FLOW_KINDS[type];
  const entries = type === 'books' ? 0 : count;
  recordFlow({ connector: 'readest-cloud', direction, kind, count: entries, error });
};

export const BOOKS_PULL_PAGE_SIZE = 150;

export interface PullBooksPagedBatchInfo {
  batchIndex: number;
  loadedCount: number;
  cursor: number;
  totalCount: number | null;
}

export interface PullBooksPagedOptions {
  signal?: AbortSignal;
  onBatch?: (batch: BookDataRecord[], info: PullBooksPagedBatchInfo) => void | Promise<void>;
  /** Yields to main thread (requestIdleCallback / setTimeout) between batches to keep UI responsive. */
  yieldBetweenBatches?: boolean;
  /** Optional total count accessor updated from each pull response. */
  getTotalCount?: () => number | null;
  /** Allow widening `limit` on same-timestamp full pages (enabled for streaming sync passes). */
  widenSameTimestamp?: boolean;
  /** Retry count per page on transient (non-abort, non-auth) failures (default 0). */
  pageRetries?: number;
  /** Base delay in ms between page retries (default 500). */
  pageRetryDelayMs?: number;
  /** Called when a non-first page still fails after retries and the pull ends partially. */
  onPartialError?: (error: unknown) => void;
}

const waitWithAbort = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const err = new Error('Aborted');
      err.name = 'AbortError';
      reject(err);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      const err = new Error('Aborted');
      err.name = 'AbortError';
      reject(err);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });

/**
 * Pull the books delta in bounded pages (default 150 rows/batch): keeps each
 * response small, streams every batch via `onBatch` so the UI merges and renders
 * incrementally without waiting for all pages, yields between batches so user
 * interactions stay non-blocking, and supports full cancellation via `signal`.
 */
export async function pullBooksPaged(
  pull: (
    since: number,
    limit: number,
    signal?: AbortSignal,
  ) => Promise<BookDataRecord[] | null | undefined>,
  since: number,
  onPage?: (cursor: number) => void,
  pageSize = BOOKS_PULL_PAGE_SIZE,
  onComplete?: (complete: boolean) => void,
  options?: PullBooksPagedOptions,
): Promise<BookDataRecord[]> {
  const byHash = new Map<string, BookDataRecord>();
  const deliveredWatermarks = new Map<string, number>();
  let cursor = since;
  let completed = true;
  let batchIndex = 0;
  let effectiveLimit = pageSize;
  const maxWidenLimit = Math.max(pageSize, Math.min(1000, pageSize * 4));
  const canWidenSameTimestamp =
    options?.widenSameTimestamp ?? Boolean(options?.onBatch || options?.getTotalCount);
  const signal = options?.signal;
  const shouldYield = options?.yieldBetweenBatches ?? Boolean(options?.onBatch);
  const maxPageRetries = Math.max(0, options?.pageRetries ?? 0);
  const pageRetryDelayMs = Math.max(0, options?.pageRetryDelayMs ?? 500);

  for (;;) {
    if (signal?.aborted) {
      const err = new Error('Aborted');
      err.name = 'AbortError';
      throw err;
    }
    const requestedLimit = effectiveLimit;
    let page: BookDataRecord[] = [];
    let pageFailed = false;
    for (let attempt = 0; ; attempt += 1) {
      try {
        page = (await pull(cursor, requestedLimit, signal)) ?? [];
        break;
      } catch (err) {
        if (isAbortError(err) || signal?.aborted) {
          throw err;
        }
        const isAuthErr = err instanceof Error && err.message.includes('Not authenticated');
        if (!isAuthErr && attempt < maxPageRetries) {
          await waitWithAbort(pageRetryDelayMs * 2 ** attempt, signal);
          continue;
        }
        // A failed FIRST page delivered nothing — let the caller handle it
        // (auth redirect, error surface). A failed LATER page must not discard
        // the pages already pulled: the cursor persisted by onPage has advanced
        // past them, so dropping them here would skip their rows forever. Keep
        // the partial delta — it matches the cursor — and notify the caller so
        // UI state surfaces an error/retry instead of claiming idle completion.
        if (cursor === since) throw err;
        options?.onPartialError?.(err);
        completed = false;
        pageFailed = true;
        break;
      }
    }
    if (pageFailed) break;

    const unseenPage: BookDataRecord[] = [];
    for (const rec of page) {
      const recKey = rec.book_hash ?? rec.id;
      const recTs = computeMaxTimestamp([rec]);
      const prevTs = deliveredWatermarks.get(recKey);
      if (prevTs === undefined || recTs > prevTs) {
        unseenPage.push(rec);
        deliveredWatermarks.set(recKey, recTs);
      }
      byHash.set(recKey, rec);
    }

    const pageMax = computeMaxTimestamp(page);
    if (unseenPage.length > 0) {
      batchIndex += 1;
      await options?.onBatch?.(unseenPage, {
        batchIndex,
        loadedCount: byHash.size,
        cursor: pageMax > cursor ? pageMax : cursor,
        totalCount: options?.getTotalCount?.() ?? null,
      });
    }

    // Advance numeric cursor ONLY after onBatch has succeeded cleanly.
    if (pageMax > cursor) {
      cursor = pageMax;
      onPage?.(cursor);
      effectiveLimit = pageSize;
    } else if (page.length >= requestedLimit) {
      // Same-millisecond full page: widen once when streaming/incremental pull options
      // are active so >pageSize rows sharing one timestamp are pulled rather than
      // truncated as "complete".
      if (canWidenSameTimestamp && requestedLimit < maxWidenLimit && unseenPage.length > 0) {
        effectiveLimit = maxWidenLimit;
      } else {
        completed = false;
        break;
      }
    }

    if (page.length < requestedLimit) break;
    if (shouldYield) {
      await yieldToMainThread(signal);
    }
  }
  onComplete?.(completed);
  return [...byHash.values()];
}

const ONE_DAY_IN_MS = 24 * 60 * 60 * 1000;
export function useSync(bookKey?: string) {
  const router = useRouter();
  const { envConfig } = useEnv();
  const { settings, setSettings, saveSettings } = useSettingsStore();
  const getConfig = useBookDataStore((s) => s.getConfig);
  const setConfig = useBookDataStore((s) => s.setConfig);
  const { setIsSyncing } = useReaderStore();

  const [syncingBooks, setSyncingBooks] = useState(false);
  const [syncingConfigs, setSyncingConfigs] = useState(false);
  const [syncingNotes, setSyncingNotes] = useState(false);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [lastSyncedAtBooks, setLastSyncedAtBooksState] = useState<number>(0);
  const [lastSyncedAtConfigs, setLastSyncedAtConfigsState] = useState<number>(0);
  const [lastSyncedAtNotes, setLastSyncedAtNotesState] = useState<number>(0);
  const lastSyncedAtBooksRef = useRef<number>(0);
  const lastSyncedAtConfigsRef = useRef<number>(0);
  const lastSyncedAtNotesRef = useRef<number>(0);
  const [lastSyncedAtInited, setLastSyncedAtInited] = useState(false);

  const setLastSyncedAtBooks: React.Dispatch<React.SetStateAction<number>> = useCallback(
    (value) => {
      const next = typeof value === 'function' ? value(lastSyncedAtBooksRef.current) : value;
      lastSyncedAtBooksRef.current = next;
      setLastSyncedAtBooksState(next);
    },
    [],
  );
  const setLastSyncedAtConfigs: React.Dispatch<React.SetStateAction<number>> = useCallback(
    (value) => {
      const next = typeof value === 'function' ? value(lastSyncedAtConfigsRef.current) : value;
      lastSyncedAtConfigsRef.current = next;
      setLastSyncedAtConfigsState(next);
    },
    [],
  );
  const setLastSyncedAtNotes: React.Dispatch<React.SetStateAction<number>> = useCallback(
    (value) => {
      const next = typeof value === 'function' ? value(lastSyncedAtNotesRef.current) : value;
      lastSyncedAtNotesRef.current = next;
      setLastSyncedAtNotesState(next);
    },
    [],
  );
  // The book's config only matters until the first sync is set up below: every
  // page turn and progress save replaces it, which would re-render the viewer
  // and annotator this hook runs in.
  const config = useBookDataStore((s) =>
    bookKey && !lastSyncedAtInited ? s.getConfig(bookKey) : null,
  );

  const [syncing, setSyncing] = useState(false);
  // null means unsynced, empty array means synced no changes
  const [syncResult, setSyncResult] = useState<SyncResult>({
    books: null,
    configs: null,
    notes: null,
  });
  const [syncedBooks, setSyncedBooks] = useState<Book[] | null>(null);
  const [syncedBooksIsFullPull, setSyncedBooksIsFullPull] = useState(false);
  const pendingFullBooksPullRef = useRef(false);
  const [syncedConfigs, setSyncedConfigs] = useState<BookConfig[] | null>(null);
  const [syncedNotes, setSyncedNotes] = useState<BookNote[] | null>(null);

  const { syncClient } = useSyncContext();
  const accountUserIdRef = useRef<string | null>(getSession()?.user?.id ?? null);

  // Reset local sync cursors and buffered results when the signed-in BookRoom
  // user changes (logout or account switch) so the next account pulls from its
  // own clean cursor instead of reusing the prior user's watermark.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handleSessionChange = () => {
      const nextUserId = getSession()?.user?.id ?? null;
      if (nextUserId === accountUserIdRef.current) return;
      accountUserIdRef.current = nextUserId;
      setLastSyncedAtBooks(0);
      setLastSyncedAtConfigs(0);
      setLastSyncedAtNotes(0);
      setSyncResult({ books: null, configs: null, notes: null });
      setSyncedBooks(null);
      setSyncedBooksIsFullPull(false);
      pendingFullBooksPullRef.current = false;
      setSyncedConfigs(null);
      setSyncedNotes(null);
      setLastSyncedAtInited(false);
    };
    const handleStorage = (event: StorageEvent) => {
      if (event.key === null || event.key.startsWith('bookroom:')) handleSessionChange();
    };
    window.addEventListener(SESSION_CHANGE_EVENT, handleSessionChange);
    window.addEventListener('storage', handleStorage);
    return () => {
      window.removeEventListener(SESSION_CHANGE_EVENT, handleSessionChange);
      window.removeEventListener('storage', handleStorage);
    };
  }, [setLastSyncedAtBooks, setLastSyncedAtConfigs, setLastSyncedAtNotes]);

  useEffect(() => {
    if (!bookKey) return;
    setIsSyncing(bookKey, syncing);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bookKey, syncing]);

  useEffect(() => {
    if (!settings.version) return;
    if (bookKey && !config?.location) return;
    if (lastSyncedAtInited) return;

    const lastSyncedBooksAt = settings.lastSyncedAtBooks ?? 0;
    const lastSyncedConfigsAt = config?.lastSyncedAtConfig ?? settings.lastSyncedAtConfigs ?? 0;
    const lastSyncedNotesAt = config?.lastSyncedAtNotes ?? settings.lastSyncedAtNotes ?? 0;
    const now = Date.now();
    setLastSyncedAtBooks(
      now - lastSyncedBooksAt > 3 * ONE_DAY_IN_MS ? 0 : lastSyncedBooksAt - ONE_DAY_IN_MS,
    );
    setLastSyncedAtConfigs(
      now - lastSyncedConfigsAt > 3 * ONE_DAY_IN_MS ? 0 : lastSyncedConfigsAt - ONE_DAY_IN_MS,
    );
    setLastSyncedAtNotes(
      now - lastSyncedNotesAt > 3 * ONE_DAY_IN_MS ? 0 : lastSyncedNotesAt - ONE_DAY_IN_MS,
    );
    setLastSyncedAtInited(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bookKey, settings, config, lastSyncedAtInited]);

  /** Newest change this device already had before a sync, from the live store. */
  const lastSeenAt = (type: SyncType, bookId?: string) => {
    const latest = useSettingsStore.getState().settings;
    // The live config: a push moments ago moved lastPushedAt, and a pull brings
    // this device's own push back, since the server doesn't tell devices apart.
    const book = bookId && bookKey ? getConfig(bookKey) : null;
    if (type === 'configs') {
      if (!bookId) return latest.lastSyncedAtConfigs ?? 0;
      return Math.max(book?.lastSyncedAtConfig ?? 0, book?.lastPushedAtConfig ?? 0);
    }
    if (!bookId) return latest.lastSyncedAtNotes ?? 0;
    return Math.max(book?.lastSyncedAtNotes ?? 0, book?.lastPushedAtNotes ?? 0);
  };

  // bookId is for configs and notes only, if bookId is provided, only pull changes for that book
  // and update the lastSyncedAt for that book in the book config
  const pullChanges = async (
    type: SyncType,
    since: number,
    setLastSyncedAt: React.Dispatch<React.SetStateAction<number>>,
    setSyncing: React.Dispatch<React.SetStateAction<boolean>>,
    bookId?: string,
    metaHash?: string,
  ) => {
    setSyncing(true);
    setSyncError(null);

    try {
      let records: BookDataRecord[] | null | undefined;
      let isCompleteFullBooksPull = false;
      if (type === 'books' && !bookId && !metaHash) {
        records = await pullBooksPaged(
          async (cursor, limit) => {
            const result = await syncClient.pullChanges(cursor, type, undefined, undefined, limit);
            return (result as unknown as Record<string, BookDataRecord[] | null | undefined>)[type];
          },
          since,
          (cursor) => {
            // Persist the cursor per page so an interrupted initial sync
            // resumes from the last page instead of restarting from `since`.
            setLastSyncedAt(cursor);
            const settings = useSettingsStore.getState().settings;
            settings.lastSyncedAtBooks = cursor;
            setSettings(settings);
          },
          BOOKS_PULL_PAGE_SIZE,
          (complete) => {
            isCompleteFullBooksPull = since === 0 && complete;
          },
        );
        pendingFullBooksPullRef.current = isCompleteFullBooksPull;
      } else {
        const result = await syncClient.pullChanges(since, type, bookId, metaHash);
        records = (result as unknown as Record<string, BookDataRecord[] | null | undefined>)[type];
      }
      setSyncResult((prev) => ({ ...prev, [type]: records }));
      // A pull looks back further than the cursor, so it brings records again.
      const seenUpTo = lastSeenAt(type, bookId);
      const newRecords = records?.filter((rec) => computeMaxTimestamp([rec]) > seenUpTo);
      recordCloudFlow('pull', type, countSyncedRecords(type, newRecords));
      if (since > 1000 && !records?.length) return 0;
      // For since <= 1000, we set lastSyncedAt to now if no records returned
      const maxTime = records?.length ? computeMaxTimestamp(records) : Date.now();
      setLastSyncedAt(maxTime);

      // due to closures in React hooks the settings might be stale
      // we need to fetch the latest settings from store
      const settings = useSettingsStore.getState().settings;
      switch (type) {
        case 'books':
          settings.lastSyncedAtBooks = maxTime;
          setSettings(settings);
          break;
        case 'configs':
          if (!bookId) {
            settings.lastSyncedAtConfigs = maxTime;
            setSettings(settings);
          } else if (bookKey) {
            setConfig(bookKey, { lastSyncedAtConfig: maxTime });
          }
          break;
        case 'notes':
          if (!bookId) {
            settings.lastSyncedAtNotes = maxTime;
            setSettings(settings);
          } else if (bookKey) {
            setConfig(bookKey, { lastSyncedAtNotes: maxTime });
          }
          break;
      }
      return countSyncedRecords(type, records);
    } catch (err: unknown) {
      console.error(err);
      recordCloudFlow(
        'pull',
        type,
        0,
        err instanceof Error ? err.message : `Error pulling ${type}`,
      );
      if (err instanceof Error) {
        // Read live store settings, not the stale hook closure (see below).
        const latest = useSettingsStore.getState().settings;
        if (err.message.includes('Not authenticated') && !getSession() && latest.keepLogin) {
          latest.keepLogin = false;
          setSettings(latest);
          navigateToLogin(router);
        }
        setSyncError(err.message || `Error pulling ${type}`);
      } else {
        setSyncError(`Error pulling ${type}`);
      }
      return 0;
    } finally {
      setSyncing(false);
      // Persist the LIVE store settings, never the hook-closure `settings`
      // captured at this pull's render. On a slow connection a settings
      // change that lands mid-pull (notably a WebDAV connect, which is the
      // only integration not re-hydrated from the server replica) would be
      // silently overwritten on disk here and read back as "Not connected"
      // after the app is reopened. Issue #4780.
      saveSettings(envConfig, useSettingsStore.getState().settings);
    }
  };

  const pushChanges = async (payload: SyncData): Promise<boolean> => {
    setSyncing(true);
    setSyncError(null);
    const pushedTypes = (['books', 'configs', 'notes'] as const).filter((type) => payload[type]);

    try {
      const result = await syncClient.pushChanges(payload);
      if (payload.books) {
        pendingFullBooksPullRef.current = false;
      }
      setSyncResult(result);
      for (const type of pushedTypes) {
        const seenUpTo = lastSeenAt(type, bookKey);
        const rows = (payload[type] ?? []) as { updatedAt?: number }[];
        const changed = rows.filter((row) => (row.updatedAt ?? seenUpTo + 1) > seenUpTo);
        recordCloudFlow('push', type, changed.length);
      }
      return true;
    } catch (err: unknown) {
      console.error(err);
      const message = err instanceof Error ? err.message : 'Error pushing changes';
      for (const type of pushedTypes) recordCloudFlow('push', type, 0, message);
      if (err instanceof Error) {
        setSyncError(err.message || 'Error pushing changes');
      } else {
        setSyncError('Error pushing changes');
      }
      return false;
    } finally {
      setSyncing(false);
    }
  };

  const pullChangesRef = useRef(pullChanges);
  pullChangesRef.current = pullChanges;
  const pushChangesRef = useRef(pushChanges);
  pushChangesRef.current = pushChanges;

  // Cursor values are read through refs so `syncBooks` / `syncConfigs` /
  // `syncNotes` keep a stable callback identity when a pull advances its
  // watermark (avoiding redundant double pulls on mount in `useBooksSync`).
  const syncBooks = useCallback(
    async (books?: Book[], op: SyncOp = 'both', since?: number) => {
      if (!lastSyncedAtInited) return;
      if (!isSyncCategoryEnabled('book')) return;
      if ((op === 'push' || op === 'both') && books?.length) {
        await pushChangesRef.current({ books });
      }
      if (op === 'pull' || op === 'both') {
        return await pullChangesRef.current(
          'books',
          since ?? lastSyncedAtBooksRef.current + 1,
          setLastSyncedAtBooks,
          setSyncingBooks,
        );
      }
      return;
    },
    [lastSyncedAtInited, setLastSyncedAtBooks],
  );

  const syncConfigs = useCallback(
    async (bookConfigs?: BookConfig[], bookId?: string, metaHash?: string, op: SyncOp = 'both') => {
      if (!bookId && !lastSyncedAtInited) return;
      if (!isSyncCategoryEnabled('progress')) return;
      if ((op === 'push' || op === 'both') && bookConfigs?.length) {
        const pushed = await pushChangesRef.current({ configs: bookConfigs });
        if (pushed && bookId && bookKey) {
          setConfig(bookKey, { lastPushedAtConfig: Date.now() });
        }
      }
      if (op === 'pull' || op === 'both') {
        await pullChangesRef.current(
          'configs',
          lastSyncedAtConfigsRef.current,
          setLastSyncedAtConfigs,
          setSyncingConfigs,
          bookId,
          metaHash,
        );
      }
    },
    [lastSyncedAtInited, bookKey, setConfig, setLastSyncedAtConfigs],
  );

  const syncNotes = useCallback(
    async (bookNotes?: BookNote[], bookId?: string, metaHash?: string, op: SyncOp = 'both') => {
      if (!lastSyncedAtInited) return;
      if (!isSyncCategoryEnabled('note')) return;
      let pushed: boolean | undefined;
      if ((op === 'push' || op === 'both') && bookNotes?.length) {
        pushed = await pushChangesRef.current({ notes: bookNotes });
        if (pushed && bookId && bookKey) {
          setConfig(bookKey, { lastPushedAtNotes: Date.now() });
        }
      }
      if (op === 'pull' || op === 'both') {
        await pullChangesRef.current(
          'notes',
          lastSyncedAtNotesRef.current,
          setLastSyncedAtNotes,
          setSyncingNotes,
          bookId,
          metaHash,
        );
      }
      return pushed;
    },
    [lastSyncedAtInited, bookKey, setConfig, setLastSyncedAtNotes],
  );

  useEffect(() => {
    if (!syncing && syncResult) {
      const { books: dbBooks, configs: dbBookConfigs, notes: dbBookNotes } = syncResult;
      const books = dbBooks?.map((dbBook) =>
        transformsFromDB['books'](dbBook as unknown as DBBook),
      );
      const configs = dbBookConfigs?.map((dbBookConfig) =>
        transformsFromDB['configs'](dbBookConfig as unknown as DBBookConfig),
      );
      const notes = dbBookNotes?.map((dbBookNote) =>
        transformsFromDB['notes'](dbBookNote as unknown as DBBookNote),
      );
      if (books) {
        setSyncedBooksIsFullPull(pendingFullBooksPullRef.current);
        pendingFullBooksPullRef.current = false;
        setSyncedBooks(books);
      }
      if (configs) setSyncedConfigs(configs);
      if (notes) setSyncedNotes(notes);
    }
  }, [syncResult, syncing]);

  const pullBooksLazy = useCallback(
    async (
      since?: number,
      options?: {
        signal?: AbortSignal;
        pageSize?: number;
        onBatch?: (books: Book[], info: PullBooksPagedBatchInfo) => void | Promise<void>;
      },
    ): Promise<{
      syncedCount: number;
      complete: boolean;
      batchCount: number;
      hashes: Set<string>;
      cancelled: boolean;
      error?: string;
    }> => {
      if (!lastSyncedAtInited || !isSyncCategoryEnabled('book')) {
        return {
          syncedCount: 0,
          complete: false,
          batchCount: 0,
          hashes: new Set(),
          cancelled: false,
        };
      }

      const effectiveSince = since ?? lastSyncedAtBooksRef.current + 1;
      setSyncingBooks(true);
      setSyncError(null);
      let isCompleteFullBooksPull = false;
      let isPullComplete = false;
      let latestTotalCount: number | null = null;
      let batchCount = 0;
      let partialError: string | null = null;

      try {
        const records = await pullBooksPaged(
          async (cursor, limit, sig) => {
            const result = await syncClient.pullChanges(
              cursor,
              'books',
              undefined,
              undefined,
              limit,
              sig,
            );
            const hintedTotal =
              typeof result.books_total === 'number'
                ? result.books_total
                : typeof result.total === 'number'
                  ? result.total
                  : null;
            // Pin the overall denominator from the first page; later pages with
            // advancing `since` cursors report only the remaining count.
            if (latestTotalCount === null && hintedTotal !== null && hintedTotal >= 0) {
              latestTotalCount = hintedTotal;
            }
            return result.books;
          },
          effectiveSince,
          (cursor) => {
            setLastSyncedAtBooks(cursor);
            const liveSettings = useSettingsStore.getState().settings;
            liveSettings.lastSyncedAtBooks = cursor;
            setSettings(liveSettings);
          },
          options?.pageSize ?? BOOKS_PULL_PAGE_SIZE,
          (complete) => {
            isPullComplete = complete;
            isCompleteFullBooksPull = effectiveSince === 0 && complete;
          },
          {
            signal: options?.signal,
            yieldBetweenBatches: true,
            pageRetries: 2,
            getTotalCount: () => latestTotalCount,
            onPartialError: (err) => {
              partialError = err instanceof Error ? err.message : 'Error pulling books';
            },
            onBatch: async (pageRecords, info) => {
              batchCount = info.batchIndex;
              const transformed = pageRecords.map((dbBook) =>
                transformsFromDB['books'](dbBook as unknown as DBBook),
              );
              await options?.onBatch?.(transformed, info);
            },
          },
        );

        const seenUpTo = lastSeenAt('books');
        const newRecords = records.filter((rec) => computeMaxTimestamp([rec]) > seenUpTo);
        recordCloudFlow(
          'pull',
          'books',
          countSyncedRecords('books', newRecords),
          partialError ?? undefined,
        );

        if (isPullComplete && !(effectiveSince > 1000 && records.length === 0)) {
          const maxTime = records.length ? computeMaxTimestamp(records) : Date.now();
          setLastSyncedAtBooks(maxTime);
          const liveSettings = useSettingsStore.getState().settings;
          liveSettings.lastSyncedAtBooks = maxTime;
          setSettings(liveSettings);
        }

        const hashes = new Set<string>();
        for (const rec of records) {
          const h = rec.book_hash ?? rec.id;
          if (h) hashes.add(h);
        }

        if (partialError) {
          setSyncError(partialError);
        }

        return {
          syncedCount: countSyncedRecords('books', records),
          complete: isCompleteFullBooksPull,
          batchCount,
          hashes,
          cancelled: false,
          ...(partialError ? { error: partialError } : {}),
        };
      } catch (err: unknown) {
        if (isAbortError(err) || options?.signal?.aborted) {
          return {
            syncedCount: 0,
            complete: false,
            batchCount,
            hashes: new Set(),
            cancelled: true,
          };
        }
        console.error(err);
        const msg = err instanceof Error ? err.message : 'Error pulling books';
        recordCloudFlow('pull', 'books', 0, msg);
        if (err instanceof Error) {
          const latest = useSettingsStore.getState().settings;
          if (err.message.includes('Not authenticated') && !getSession() && latest.keepLogin) {
            latest.keepLogin = false;
            setSettings(latest);
            navigateToLogin(router);
          }
          setSyncError(msg);
        } else {
          setSyncError(msg);
        }
        return {
          syncedCount: 0,
          complete: false,
          batchCount,
          hashes: new Set(),
          cancelled: false,
          error: msg,
        };
      } finally {
        setSyncingBooks(false);
        saveSettings(envConfig, useSettingsStore.getState().settings);
      }
    },
    [
      lastSyncedAtInited,
      syncClient,
      setLastSyncedAtBooks,
      setSettings,
      saveSettings,
      envConfig,
      router,
    ],
  );

  return {
    syncing: syncingBooks || syncingConfigs || syncingNotes,
    syncError,
    syncResult,
    syncedBooks,
    syncedBooksIsFullPull,
    syncedConfigs,
    syncedNotes,
    lastSyncedAtBooks,
    lastSyncedAtNotes,
    lastSyncedAtConfigs,
    useSyncInited: lastSyncedAtInited,
    pullChanges,
    pushChanges,
    syncBooks,
    pullBooksLazy,
    syncConfigs,
    syncNotes,
  };
}
