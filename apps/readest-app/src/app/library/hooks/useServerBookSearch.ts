import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type { Book } from '@/types/book';
import { useLibraryStore } from '@/store/libraryStore';
import { SERVER_BOOK_SEARCH_DEBOUNCE_MS } from '@/services/constants';
import {
  isSupportedServerFormat,
  searchLibraryBooks,
  serverBookToBook,
  type ServerBook,
} from '@/services/bookroom/api';

export type ServerBookSearchStatus = 'idle' | 'loading' | 'ready' | 'fallback';

export interface ServerBookSearchState {
  status: ServerBookSearchStatus;
  books: Book[];
  total: number;
  truncated: boolean;
  loadingMore: boolean;
  loadMore: () => void;
  retry: () => void;
}

interface RawSearchState {
  status: ServerBookSearchStatus;
  items: ServerBook[];
  synthByHash: Map<string, Book>;
  total: number;
  truncated: boolean;
  nextCursor?: string;
}

const EMPTY_SYNTH = new Map<string, Book>();
const IDLE_RAW: RawSearchState = {
  status: 'idle',
  items: [],
  synthByHash: EMPTY_SYNTH,
  total: 0,
  truncated: false,
  nextCursor: undefined,
};

/**
 * Book-mode library search against BookRoom's server (`GET /api/v1/books?q=`).
 * Returns `fallback` when there is no server/token or the request fails, so the
 * caller uses the local filter instead. Debounces keystrokes, aborts the
 * in-flight multi-page walk when the query changes, filters out formats Readest
 * cannot open (ADR 0012, e.g. CBR), supports cursor-based `loadMore` and
 * explicit `retry`, and resolves results against `libraryStore`'s O(1)
 * `hashIndex` reactively so shelf/cover/metadata/delete mutations show up
 * immediately without rebuilding a 20k Map.
 */
export function useServerBookSearch(
  query: string | null,
  enabled: boolean,
  libraryBooks?: Book[],
): ServerBookSearchState {
  const [raw, setRaw] = useState<RawSearchState>(IDLE_RAW);
  const [loadingMore, setLoadingMore] = useState(false);
  const [retryNonce, setRetryNonce] = useState(0);

  const retryRequestedRef = useRef(false);
  const loadMoreControllerRef = useRef<AbortController | null>(null);
  const activeQueryRef = useRef<string>('');
  const rawRef = useRef<RawSearchState>(raw);
  rawRef.current = raw;
  const loadingMoreRef = useRef(loadingMore);
  loadingMoreRef.current = loadingMore;

  const trimmed = query?.trim() ?? '';

  useEffect(() => {
    loadMoreControllerRef.current?.abort();
    loadMoreControllerRef.current = null;
    setLoadingMore(false);

    if (!enabled || !trimmed) {
      activeQueryRef.current = '';
      setRaw(IDLE_RAW);
      return;
    }

    activeQueryRef.current = trimmed;
    const isRetry = retryRequestedRef.current;
    retryRequestedRef.current = false;

    // Keep prior server results visible while debouncing/fetching so typing
    // does not flash back to local results on every keystroke.
    setRaw((prev) => ({ ...prev, status: 'loading' }));
    const controller = new AbortController();
    const delay = isRetry ? 0 : SERVER_BOOK_SEARCH_DEBOUNCE_MS;
    const timer = setTimeout(() => {
      void (async () => {
        try {
          const result = await searchLibraryBooks(trimmed, { signal: controller.signal });
          if (controller.signal.aborted) return;
          if (!result) {
            setRaw({
              status: 'fallback',
              items: [],
              synthByHash: EMPTY_SYNTH,
              total: 0,
              truncated: false,
              nextCursor: undefined,
            });
            return;
          }
          const supported = result.items.filter((item) => isSupportedServerFormat(item.format));
          const synthByHash = new Map<string, Book>();
          for (const item of supported) {
            synthByHash.set(item.hash, serverBookToBook(item));
          }
          setRaw({
            status: 'ready',
            items: supported,
            synthByHash,
            total: result.total,
            truncated: result.truncated,
            nextCursor: result.nextCursor,
          });
        } catch {
          if (controller.signal.aborted) return;
          setRaw({
            status: 'fallback',
            items: [],
            synthByHash: EMPTY_SYNTH,
            total: 0,
            truncated: false,
            nextCursor: undefined,
          });
        }
      })();
    }, delay);

    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [trimmed, enabled, retryNonce]);

  useEffect(() => {
    return () => {
      loadMoreControllerRef.current?.abort();
      loadMoreControllerRef.current = null;
    };
  }, []);

  const loadMore = useCallback(() => {
    const currentRaw = rawRef.current;
    const activeQuery = activeQueryRef.current;
    if (
      !enabled ||
      !activeQuery ||
      loadingMoreRef.current ||
      currentRaw.status !== 'ready' ||
      !currentRaw.nextCursor
    ) {
      return;
    }

    loadMoreControllerRef.current?.abort();
    const controller = new AbortController();
    loadMoreControllerRef.current = controller;
    setLoadingMore(true);

    void (async () => {
      try {
        const result = await searchLibraryBooks(activeQuery, {
          signal: controller.signal,
          cursor: currentRaw.nextCursor,
        });
        if (controller.signal.aborted || activeQueryRef.current !== activeQuery) return;
        if (!result) return;
        const supported = result.items.filter((item) => isSupportedServerFormat(item.format));
        setRaw((prev) => {
          if (prev.status !== 'ready') return prev;
          const seen = new Set(prev.items.map((item) => item.hash));
          const mergedItems = [...prev.items];
          const nextSynth = new Map(prev.synthByHash);
          for (const item of supported) {
            if (seen.has(item.hash)) continue;
            seen.add(item.hash);
            mergedItems.push(item);
            nextSynth.set(item.hash, serverBookToBook(item));
          }
          return {
            status: 'ready',
            items: mergedItems,
            synthByHash: nextSynth,
            total: result.total,
            truncated: result.truncated && Boolean(result.nextCursor),
            nextCursor: result.nextCursor,
          };
        });
      } catch {
        // Keep already-loaded results intact when a pagination fetch fails.
      } finally {
        if (loadMoreControllerRef.current === controller) {
          loadMoreControllerRef.current = null;
          setLoadingMore(false);
        }
      }
    })();
  }, [enabled]);

  const retry = useCallback(() => {
    if (!enabled || !trimmed) return;
    retryRequestedRef.current = true;
    setRetryNonce((n) => n + 1);
  }, [enabled, trimmed]);

  const books = useMemo<Book[]>(() => {
    if (raw.status !== 'ready' && !(raw.status === 'loading' && raw.items.length > 0)) {
      return [];
    }
    const storeState = useLibraryStore.getState();
    // Use the store's O(1) hashIndex directly whenever `libraryBooks` is the
    // live store array (or omitted), avoiding an O(20k) Map allocation on
    // every library mutation. Fall back to indexing `libraryBooks` only when a
    // caller passes a separate detached array (e.g. unit tests).
    const useStoreIndex = !libraryBooks || libraryBooks === storeState.library;
    const localByHash = useStoreIndex ? null : new Map(libraryBooks.map((b) => [b.hash, b]));
    const resolved: Book[] = [];
    for (const item of raw.items) {
      const local = localByHash ? localByHash.get(item.hash) : storeState.getBookByHash(item.hash);
      // Under ADR 0014, removing a book from your personal shelves tombstones
      // only the local/user row; the book stays in the shared server library
      // and remains searchable so it can be re-opened or re-added to a shelf.
      if (local && !local.deletedAt) {
        resolved.push(local);
      } else {
        resolved.push(raw.synthByHash.get(item.hash) ?? serverBookToBook(item));
      }
    }
    return resolved;
  }, [raw, libraryBooks]);

  return useMemo<ServerBookSearchState>(
    () => ({
      status: raw.status,
      books,
      total: raw.total,
      truncated: raw.truncated,
      loadingMore,
      loadMore,
      retry,
    }),
    [raw.status, books, raw.total, raw.truncated, loadingMore, loadMore, retry],
  );
}
