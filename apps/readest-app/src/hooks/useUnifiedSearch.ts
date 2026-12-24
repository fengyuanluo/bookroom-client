import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createBookFilter } from '@/app/library/utils/libraryUtils';
import {
  discoverMergeKey,
  mergeDiscoverSearchWorks,
  streamDiscoverSearch,
  type DiscoverMediaType,
  type DiscoverMergedWork,
  type DiscoverSourceError,
} from '@/services/bookroom/discoverApi';
import {
  bookToDiscoverWork,
  dedupeRemoteAgainstLocal,
  isUnauthorizedSearchError,
} from '@/services/bookroom/unifiedSearch';
import type { Book } from '@/types/book';
import { isAudiobook } from '@/utils/audiobook';

export type UnifiedSearchEmptyReason =
  | 'unauthenticated'
  | 'no-remote-sources'
  | 'no-results'
  | null;

export interface UnifiedSearchProgress {
  searched: number;
  total: number;
  availableTotal?: number;
}

export interface UseUnifiedSearchOptions {
  query: string;
  books: Book[];
  enabled: boolean;
  isAuthenticated: boolean;
  /** `''` searches all sources; otherwise a source id or a source group name. */
  scope?: string;
  precision?: boolean;
  /** Filter results by media type (`all` | `text` | `audio`). */
  mediaType?: DiscoverMediaType;
  /** Bumping this runs the search without the typing debounce. */
  immediateNonce?: number;
  onProgress?: (value: number | null) => void;
}

export interface UseUnifiedSearchResult {
  trimmedQuery: string;
  /** Bookshelf matches (Legado `rv_bookshelf_search`), newest first. */
  localBooks: Book[];
  localWorks: DiscoverMergedWork[];
  remoteWorks: DiscoverMergedWork[];
  localBookByHash: Map<string, Book>;
  remoteSearching: boolean;
  remoteCompleted: boolean;
  /** The last search was stopped by the user before it finished. */
  stopped: boolean;
  progress: UnifiedSearchProgress | null;
  truncated: boolean;
  capped: boolean;
  sourceErrors: DiscoverSourceError[];
  /** Whole-search failure; render through `friendlyErrorMessage`, never raw. */
  remoteError: unknown;
  unauthenticated: boolean;
  emptyReason: UnifiedSearchEmptyReason;
  /** 1-based page of the remote results currently loaded (reset to 1 on any new search). */
  page: number;
  /** A follow-up page request is in flight. */
  loadingMore: boolean;
  /** The source reported another page, or page 1 returned hits. */
  hasMore: boolean;
  /** Whether page 1 has completed at least once (prevents Load more skipping incomplete page 1). */
  page1Completed: boolean;
  /** Which operation produced `remoteError` or was stopped (`'search'` vs `'loadMore'`). */
  lastFailedAction: 'search' | 'loadMore' | null;
  /** Requests the next page and appends its hits below the loaded ones. */
  loadMore: () => void;
  /** Retries the failed/stopped next-page request without wiping page 1 results. */
  retryLoadMore: () => void;
  stop: () => void;
  retry: () => void;
}

/** Bookshelf books matching `query` (title/author/etc. via the library filter), newest first. */
export function matchBookshelfBooks(books: Book[], query: string): Book[] {
  const trimmed = query.trim();
  if (!trimmed) return [];
  const filter = createBookFilter(trimmed);
  return books
    .filter((b) => !b.deletedAt && filter(b))
    .sort((a, b) => (b.updatedAt ?? b.createdAt ?? 0) - (a.updatedAt ?? a.createdAt ?? 0));
}

/** Keeps one failure per source so later pages do not stack duplicates. */
function mergeSourceError(
  list: DiscoverSourceError[],
  error: DiscoverSourceError,
): DiscoverSourceError[] {
  const index = list.findIndex((e) => e.sourceId === error.sourceId);
  if (index === -1) return [...list, error];
  return list.map((e, i) => (i === index ? error : e));
}

export function useUnifiedSearch({
  query,
  books,
  enabled,
  isAuthenticated,
  scope = '',
  precision = false,
  mediaType = 'all',
  immediateNonce = 0,
  onProgress,
}: UseUnifiedSearchOptions): UseUnifiedSearchResult {
  const trimmedQuery = query.trim();

  const [rawRemoteWorks, setRawRemoteWorks] = useState<DiscoverMergedWork[]>([]);
  const [remoteSearching, setRemoteSearching] = useState(false);
  const [remoteCompleted, setRemoteCompleted] = useState(false);
  const [stopped, setStopped] = useState(false);
  const [progress, setProgress] = useState<UnifiedSearchProgress | null>(null);
  const [truncated, setTruncated] = useState(false);
  const [capped, setCapped] = useState(false);
  const [sourceErrors, setSourceErrors] = useState<DiscoverSourceError[]>([]);
  const [remoteError, setRemoteError] = useState<unknown>(null);
  const [remoteUnauthorized, setRemoteUnauthorized] = useState(false);
  const [retryNonce, setRetryNonce] = useState(0);
  const [page, setPage] = useState(1);
  const [loadingMore, setLoadingMore] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const [page1Completed, setPage1Completed] = useState(false);
  const [lastFailedAction, setLastFailedAction] = useState<'search' | 'loadMore' | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  // Mirrors `rawRemoteWorks` so `done`/`loadMore` can read the accumulated hits without
  // re-running the search effect.
  const rawWorksRef = useRef<DiscoverMergedWork[]>([]);
  const lastImmediateNonceRef = useRef(immediateNonce);
  const lastRetryNonceRef = useRef(retryNonce);
  const onProgressRef = useRef(onProgress);
  onProgressRef.current = onProgress;

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, []);

  const localBooks = useMemo(() => {
    if (!enabled) return [];
    const matched = matchBookshelfBooks(books, trimmedQuery);
    if (mediaType === 'audio') return matched.filter((b) => isAudiobook(b));
    if (mediaType === 'text') return matched.filter((b) => !isAudiobook(b));
    return matched;
  }, [books, enabled, mediaType, trimmedQuery]);

  const localBookByHash = useMemo(() => {
    const map = new Map<string, Book>();
    for (const book of books) {
      if (!book.deletedAt) map.set(book.hash, book);
    }
    return map;
  }, [books]);

  const localWorks = useMemo(() => localBooks.map(bookToDiscoverWork), [localBooks]);

  const replaceRawWorks = useCallback((next: DiscoverMergedWork[]) => {
    rawWorksRef.current = next;
    setRawRemoteWorks(next);
  }, []);

  const remoteWorks = useMemo(
    () => dedupeRemoteAgainstLocal(localBooks, rawRemoteWorks),
    [localBooks, rawRemoteWorks],
  );

  const stop = useCallback(() => {
    if (!abortRef.current) return;
    abortRef.current.abort();
    abortRef.current = null;
    setRemoteSearching(false);
    setLoadingMore(false);
    setStopped(true);
    onProgressRef.current?.(null);
  }, []);

  const retry = useCallback(() => {
    setRetryNonce((n) => n + 1);
  }, []);

  useEffect(() => {
    abortRef.current?.abort();
    abortRef.current = null;

    const reset = (unauthorized: boolean) => {
      rawWorksRef.current = [];
      setRawRemoteWorks([]);
      setRemoteSearching(false);
      setRemoteCompleted(unauthorized);
      setStopped(false);
      setProgress(null);
      setTruncated(false);
      setCapped(false);
      setSourceErrors([]);
      setRemoteError(null);
      setRemoteUnauthorized(unauthorized);
      setPage(1);
      setLoadingMore(false);
      setHasMore(false);
      setPage1Completed(false);
      setLastFailedAction(null);
      onProgressRef.current?.(null);
    };

    if (!enabled || !trimmedQuery) {
      reset(false);
      return;
    }
    if (!isAuthenticated) {
      reset(true);
      return;
    }

    const controller = new AbortController();
    abortRef.current = controller;

    reset(false);
    setRemoteSearching(true);
    onProgressRef.current?.(0);

    const isImmediate =
      immediateNonce !== lastImmediateNonceRef.current || retryNonce !== lastRetryNonceRef.current;
    lastImmediateNonceRef.current = immediateNonce;
    lastRetryNonceRef.current = retryNonce;
    const delayMs = isImmediate ? 0 : 280;

    const finish = (completed: boolean) => {
      if (abortRef.current === controller) abortRef.current = null;
      setRemoteSearching(false);
      if (completed) {
        setRemoteCompleted(true);
      }
      onProgressRef.current?.(null);
    };

    const timer = setTimeout(() => {
      void (async () => {
        let sawDone = false;
        try {
          await streamDiscoverSearch(
            trimmedQuery,
            {
              precision,
              scope: scope || undefined,
              mediaType,
              signal: controller.signal,
            },
            (evt) => {
              if (controller.signal.aborted) return;
              if (evt.type === 'results') {
                replaceRawWorks(
                  evt.delta ? mergeDiscoverSearchWorks(rawWorksRef.current, evt.items) : evt.items,
                );
              } else if (evt.type === 'progress') {
                // Progress frames after the first usually omit availableTotal; keep the last
                // known value so the "searched N of M sources" notice does not flip.
                setProgress((prev) => ({
                  searched: evt.searched,
                  total: evt.total,
                  availableTotal: evt.availableTotal ?? prev?.availableTotal,
                }));
                if (evt.total > 0) {
                  onProgressRef.current?.(
                    Math.min(100, Math.round((evt.searched / evt.total) * 100)),
                  );
                }
                if (evt.capped || (evt.availableTotal != null && evt.availableTotal > evt.total)) {
                  setCapped(true);
                }
              } else if (evt.type === 'source_error') {
                setSourceErrors((prev) => mergeSourceError(prev, evt.error));
              } else if (evt.type === 'done') {
                sawDone = true;
                setProgress((prev) => ({
                  searched: evt.searched ?? prev?.searched ?? evt.total,
                  total: evt.total,
                  availableTotal: evt.availableTotal ?? prev?.availableTotal,
                }));
                if (evt.truncated) setTruncated(true);
                if (evt.availableTotal != null && evt.availableTotal > evt.total) {
                  setCapped(true);
                }
                // Page 1 is the only page carrying local-library hits; offer "Load more"
                // unless the server says this was the last page or nothing was found.
                const count = rawWorksRef.current.length;
                setPage1Completed(true);
                setLastFailedAction(null);
                setHasMore(evt.hasMore === false ? false : (evt.hasMore ?? count > 0));
                finish(true);
              }
            },
          );
          if (!controller.signal.aborted && !sawDone) {
            finish(false);
          }
        } catch (err) {
          if (controller.signal.aborted || (err as Error)?.name === 'AbortError') {
            return;
          }
          if (isUnauthorizedSearchError(err)) {
            setRemoteUnauthorized(true);
          } else {
            setRemoteError(err);
            setLastFailedAction('search');
          }
          finish(false);
        }
      })();
    }, delayMs);

    return () => {
      clearTimeout(timer);
      controller.abort();
      onProgressRef.current?.(null);
    };
  }, [
    enabled,
    trimmedQuery,
    isAuthenticated,
    scope,
    precision,
    mediaType,
    immediateNonce,
    retryNonce,
    replaceRawWorks,
  ]);

  const loadMore = useCallback(() => {
    if (
      !enabled ||
      !trimmedQuery ||
      remoteSearching ||
      loadingMore ||
      !hasMore ||
      !page1Completed
    ) {
      return;
    }
    const nextPage = page + 1;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setLoadingMore(true);
    setStopped(false);
    setRemoteError(null);
    setLastFailedAction(null);
    onProgressRef.current?.(0);

    let addedCount = 0;
    const applyItems = (items: DiscoverMergedWork[]) => {
      const base = rawWorksRef.current;
      const before = new Map(base.map((w) => [discoverMergeKey(w), w.origins?.length ?? 0]));
      const merged = mergeDiscoverSearchWorks(base, items);
      for (const work of merged) {
        const prevOrigins = before.get(discoverMergeKey(work));
        // A new work key (or distinct media variant), or a known work that gained a new
        // origin/book source, counts as a fresh hit; a page made purely of duplicates stops
        // the "Load more" offer.
        if (prevOrigins === undefined || (work.origins?.length ?? 0) > prevOrigins) {
          addedCount += 1;
        }
      }
      replaceRawWorks(merged);
    };

    const finish = (completed: boolean) => {
      if (abortRef.current === controller) abortRef.current = null;
      setLoadingMore(false);
      if (completed) {
        setRemoteCompleted(true);
      }
      onProgressRef.current?.(null);
    };

    void (async () => {
      let sawDone = false;
      try {
        await streamDiscoverSearch(
          trimmedQuery,
          {
            precision,
            scope: scope || undefined,
            mediaType,
            page: nextPage,
            signal: controller.signal,
          },
          (evt) => {
            if (controller.signal.aborted) return;
            if (evt.type === 'results') {
              applyItems(evt.items);
            } else if (evt.type === 'progress') {
              setProgress((prev) => ({
                searched: evt.searched,
                total: evt.total,
                availableTotal: evt.availableTotal ?? prev?.availableTotal,
              }));
              if (evt.total > 0) {
                onProgressRef.current?.(
                  Math.min(100, Math.round((evt.searched / evt.total) * 100)),
                );
              }
              if (evt.capped || (evt.availableTotal != null && evt.availableTotal > evt.total)) {
                setCapped(true);
              }
            } else if (evt.type === 'source_error') {
              setSourceErrors((prev) => mergeSourceError(prev, evt.error));
            } else if (evt.type === 'done') {
              sawDone = true;
              setProgress((prev) => ({
                searched: evt.searched ?? prev?.searched ?? evt.total,
                total: evt.total,
                availableTotal: evt.availableTotal ?? prev?.availableTotal,
              }));
              if (evt.truncated) setTruncated(true);
              if (evt.availableTotal != null && evt.availableTotal > evt.total) {
                setCapped(true);
              }
              setLastFailedAction(null);
              setPage(evt.page && evt.page > 1 ? evt.page : nextPage);
              setHasMore(evt.hasMore !== false && addedCount > 0);
              finish(true);
            }
          },
        );
        if (!controller.signal.aborted && !sawDone) {
          finish(false);
        }
      } catch (err) {
        if (controller.signal.aborted || (err as Error)?.name === 'AbortError') {
          return;
        }
        if (isUnauthorizedSearchError(err)) {
          setRemoteUnauthorized(true);
        } else {
          setRemoteError(err);
          setLastFailedAction('loadMore');
        }
        finish(false);
      }
    })();
  }, [
    enabled,
    trimmedQuery,
    remoteSearching,
    loadingMore,
    hasMore,
    page1Completed,
    page,
    precision,
    scope,
    mediaType,
    replaceRawWorks,
  ]);

  const retryLoadMore = useCallback(() => {
    loadMore();
  }, [loadMore]);

  const unauthenticated = !isAuthenticated || remoteUnauthorized;

  const emptyReason: UnifiedSearchEmptyReason = useMemo(() => {
    if (!enabled || !trimmedQuery || remoteSearching || stopped) return null;
    if (localWorks.length > 0 || remoteWorks.length > 0) return null;
    if (unauthenticated) return 'unauthenticated';
    if (remoteError) return null;
    if (remoteCompleted && progress?.total === 0 && sourceErrors.length === 0) {
      return 'no-remote-sources';
    }
    return remoteCompleted ? 'no-results' : null;
  }, [
    enabled,
    trimmedQuery,
    remoteSearching,
    stopped,
    localWorks.length,
    remoteWorks.length,
    unauthenticated,
    remoteError,
    remoteCompleted,
    progress,
    sourceErrors.length,
  ]);

  return {
    trimmedQuery,
    localBooks,
    localWorks,
    remoteWorks,
    localBookByHash,
    remoteSearching,
    remoteCompleted,
    stopped,
    progress,
    truncated,
    capped,
    sourceErrors,
    remoteError,
    unauthenticated,
    emptyReason,
    page,
    loadingMore,
    hasMore,
    page1Completed,
    lastFailedAction,
    loadMore,
    retryLoadMore,
    stop,
    retry,
  };
}
