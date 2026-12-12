import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createBookFilter } from '@/app/library/utils/libraryUtils';
import {
  mergeDiscoverSearchWorks,
  streamDiscoverSearch,
  type DiscoverMergedWork,
  type DiscoverSourceError,
} from '@/services/bookroom/discoverApi';
import {
  bookToDiscoverWork,
  dedupeRemoteAgainstLocal,
  isUnauthorizedSearchError,
} from '@/services/bookroom/unifiedSearch';
import type { Book } from '@/types/book';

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

export function useUnifiedSearch({
  query,
  books,
  enabled,
  isAuthenticated,
  scope = '',
  precision = false,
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

  const abortRef = useRef<AbortController | null>(null);
  const lastImmediateNonceRef = useRef(immediateNonce);
  const lastRetryNonceRef = useRef(retryNonce);
  const onProgressRef = useRef(onProgress);
  onProgressRef.current = onProgress;

  const localBooks = useMemo(
    () => (enabled ? matchBookshelfBooks(books, trimmedQuery) : []),
    [books, enabled, trimmedQuery],
  );

  const localBookByHash = useMemo(() => {
    const map = new Map<string, Book>();
    for (const book of books) {
      if (!book.deletedAt) map.set(book.hash, book);
    }
    return map;
  }, [books]);

  const localWorks = useMemo(() => localBooks.map(bookToDiscoverWork), [localBooks]);

  const remoteWorks = useMemo(
    () => dedupeRemoteAgainstLocal(localBooks, rawRemoteWorks),
    [localBooks, rawRemoteWorks],
  );

  const stop = useCallback(() => {
    if (!abortRef.current) return;
    abortRef.current.abort();
    abortRef.current = null;
    setRemoteSearching(false);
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

    const finish = () => {
      if (abortRef.current === controller) abortRef.current = null;
      setRemoteSearching(false);
      setRemoteCompleted(true);
      onProgressRef.current?.(null);
    };

    const timer = setTimeout(() => {
      void (async () => {
        try {
          await streamDiscoverSearch(
            trimmedQuery,
            {
              precision,
              scope: scope || undefined,
              signal: controller.signal,
            },
            (evt) => {
              if (controller.signal.aborted) return;
              if (evt.type === 'results') {
                setRawRemoteWorks((prev) =>
                  evt.delta ? mergeDiscoverSearchWorks(prev, evt.items) : evt.items,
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
                setSourceErrors((prev) => [...prev, evt.error]);
              } else if (evt.type === 'done') {
                setProgress((prev) => ({
                  searched: evt.searched ?? prev?.searched ?? evt.total,
                  total: evt.total,
                  availableTotal: evt.availableTotal ?? prev?.availableTotal,
                }));
                if (evt.truncated) setTruncated(true);
                if (
                  evt.availableTotal != null &&
                  evt.availableTotal > (evt.searched ?? evt.total)
                ) {
                  setCapped(true);
                }
                finish();
              }
            },
          );
        } catch (err) {
          if (controller.signal.aborted || (err as Error)?.name === 'AbortError') {
            return;
          }
          if (isUnauthorizedSearchError(err)) {
            setRemoteUnauthorized(true);
          } else {
            setRemoteError(err);
          }
        }
        if (!controller.signal.aborted) finish();
      })();
    }, delayMs);

    return () => {
      clearTimeout(timer);
      controller.abort();
      onProgressRef.current?.(null);
    };
  }, [enabled, trimmedQuery, isAuthenticated, scope, precision, immediateNonce, retryNonce]);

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
    stop,
    retry,
  };
}
