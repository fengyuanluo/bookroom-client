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

export type UnifiedSearchScope = 'all' | 'library' | 'local';

export type UnifiedSearchEmptyReason =
  | 'unauthenticated'
  | 'no-remote-sources'
  | 'local-only'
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
  scope?: UnifiedSearchScope;
  precision?: boolean;
  immediateNonce?: number;
  onProgress?: (value: number | null) => void;
}

export interface UseUnifiedSearchResult {
  trimmedQuery: string;
  localWorks: DiscoverMergedWork[];
  remoteWorks: DiscoverMergedWork[];
  localBookByHash: Map<string, Book>;
  remoteSearching: boolean;
  remoteCompleted: boolean;
  progress: UnifiedSearchProgress | null;
  truncated: boolean;
  capped: boolean;
  sourceErrors: DiscoverSourceError[];
  remoteError: string | null;
  unauthenticated: boolean;
  emptyReason: UnifiedSearchEmptyReason;
  stop: () => void;
  retry: () => void;
}

export function useUnifiedSearch({
  query,
  books,
  enabled,
  isAuthenticated,
  scope = 'all',
  precision = false,
  immediateNonce = 0,
  onProgress,
}: UseUnifiedSearchOptions): UseUnifiedSearchResult {
  const trimmedQuery = query.trim();

  const [rawRemoteWorks, setRawRemoteWorks] = useState<DiscoverMergedWork[]>([]);
  const [remoteSearching, setRemoteSearching] = useState(false);
  const [remoteCompleted, setRemoteCompleted] = useState(false);
  const [progress, setProgress] = useState<UnifiedSearchProgress | null>(null);
  const [truncated, setTruncated] = useState(false);
  const [capped, setCapped] = useState(false);
  const [sourceErrors, setSourceErrors] = useState<DiscoverSourceError[]>([]);
  const [remoteError, setRemoteError] = useState<string | null>(null);
  const [remoteUnauthorized, setRemoteUnauthorized] = useState(false);
  const [retryNonce, setRetryNonce] = useState(0);

  const abortRef = useRef<AbortController | null>(null);
  const lastImmediateNonceRef = useRef(immediateNonce);
  const onProgressRef = useRef(onProgress);
  onProgressRef.current = onProgress;

  // Synchronous local bookshelf filtering (reusing Readest's createBookFilter)
  const localMatchedBooks = useMemo(() => {
    if (!enabled || !trimmedQuery) return [];
    const filter = createBookFilter(trimmedQuery);
    return books
      .filter((b) => !b.deletedAt && filter(b))
      .sort((a, b) => (b.updatedAt ?? b.createdAt ?? 0) - (a.updatedAt ?? a.createdAt ?? 0));
  }, [books, enabled, trimmedQuery]);

  const localBookByHash = useMemo(() => {
    const map = new Map<string, Book>();
    for (const book of books) {
      if (!book.deletedAt) map.set(book.hash, book);
    }
    return map;
  }, [books]);

  const localWorks = useMemo(() => localMatchedBooks.map(bookToDiscoverWork), [localMatchedBooks]);

  const remoteWorks = useMemo(
    () => dedupeRemoteAgainstLocal(localMatchedBooks, rawRemoteWorks),
    [localMatchedBooks, rawRemoteWorks],
  );

  const stop = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    setRemoteSearching(false);
    onProgressRef.current?.(null);
  }, []);

  const retry = useCallback(() => {
    setRetryNonce((n) => n + 1);
  }, []);

  useEffect(() => {
    abortRef.current?.abort();
    abortRef.current = null;

    if (!enabled || !trimmedQuery || scope === 'local') {
      setRawRemoteWorks([]);
      setRemoteSearching(false);
      setRemoteCompleted(scope === 'local' && Boolean(trimmedQuery));
      setProgress(null);
      setTruncated(false);
      setCapped(false);
      setSourceErrors([]);
      setRemoteError(null);
      setRemoteUnauthorized(false);
      onProgressRef.current?.(null);
      return;
    }

    if (!isAuthenticated) {
      setRawRemoteWorks([]);
      setRemoteSearching(false);
      setRemoteCompleted(true);
      setProgress(null);
      setTruncated(false);
      setCapped(false);
      setSourceErrors([]);
      setRemoteError(null);
      setRemoteUnauthorized(true);
      onProgressRef.current?.(null);
      return;
    }

    const controller = new AbortController();
    abortRef.current = controller;

    setRawRemoteWorks([]);
    setRemoteSearching(true);
    setRemoteCompleted(false);
    setProgress(null);
    setTruncated(false);
    setCapped(false);
    setSourceErrors([]);
    setRemoteError(null);
    setRemoteUnauthorized(false);
    onProgressRef.current?.(0);

    const isImmediate = immediateNonce !== lastImmediateNonceRef.current || retryNonce > 0;
    lastImmediateNonceRef.current = immediateNonce;
    const delayMs = isImmediate ? 0 : 280;

    const timer = setTimeout(() => {
      void (async () => {
        try {
          await streamDiscoverSearch(
            trimmedQuery,
            {
              precision,
              scope: scope === 'all' ? undefined : scope,
              signal: controller.signal,
            },
            (evt) => {
              if (controller.signal.aborted) return;
              if (evt.type === 'results') {
                setRawRemoteWorks((prev) =>
                  evt.delta ? mergeDiscoverSearchWorks(prev, evt.items) : evt.items,
                );
              } else if (evt.type === 'progress') {
                const nextTotal = evt.total ?? 0;
                const nextSearched = evt.searched ?? 0;
                setProgress((prev) => ({
                  searched: nextSearched ?? prev?.searched ?? 0,
                  total: nextTotal ?? prev?.total ?? 0,
                  availableTotal: evt.availableTotal ?? prev?.availableTotal,
                }));
                if (nextTotal > 0) {
                  onProgressRef.current?.(
                    Math.min(100, Math.round((nextSearched / nextTotal) * 100)),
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
                setRemoteSearching(false);
                setRemoteCompleted(true);
                onProgressRef.current?.(null);
              }
            },
          );
        } catch (err) {
          if (controller.signal.aborted || (err as Error)?.name === 'AbortError') {
            return;
          }
          if (isUnauthorizedSearchError(err)) {
            setRemoteUnauthorized(true);
            setRemoteError(null);
          } else {
            setRemoteError(err instanceof Error ? err.message : 'Search failed');
          }
        } finally {
          if (!controller.signal.aborted) {
            setRemoteSearching(false);
            setRemoteCompleted(true);
            onProgressRef.current?.(null);
          }
        }
      })();
    }, delayMs);

    return () => {
      clearTimeout(timer);
      controller.abort();
      onProgressRef.current?.(null);
    };
  }, [enabled, trimmedQuery, isAuthenticated, scope, precision, immediateNonce, retryNonce]);

  const unauthenticated = scope !== 'local' && (!isAuthenticated || remoteUnauthorized);

  const emptyReason: UnifiedSearchEmptyReason = useMemo(() => {
    if (!enabled || !trimmedQuery || remoteSearching) return null;
    if (localWorks.length > 0 && remoteWorks.length === 0 && scope !== 'local') {
      return 'local-only';
    }
    if (localWorks.length > 0 || remoteWorks.length > 0) return null;
    if (unauthenticated) return 'unauthenticated';
    if (remoteError) return null;
    if (
      scope !== 'local' &&
      remoteCompleted &&
      progress !== null &&
      progress.total === 0 &&
      sourceErrors.length === 0
    ) {
      return 'no-remote-sources';
    }
    return 'no-results';
  }, [
    enabled,
    trimmedQuery,
    remoteSearching,
    localWorks.length,
    remoteWorks.length,
    scope,
    unauthenticated,
    remoteError,
    remoteCompleted,
    progress,
    sourceErrors.length,
  ]);

  return {
    trimmedQuery,
    localWorks,
    remoteWorks,
    localBookByHash,
    remoteSearching,
    remoteCompleted,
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
