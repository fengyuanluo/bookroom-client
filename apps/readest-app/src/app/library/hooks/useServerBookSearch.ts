import { useEffect, useMemo, useState } from 'react';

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
}

interface RawSearchState {
  status: ServerBookSearchStatus;
  items: ServerBook[];
  synthByHash: Map<string, Book>;
  total: number;
  truncated: boolean;
}

const EMPTY_SYNTH = new Map<string, Book>();
const IDLE_RAW: RawSearchState = {
  status: 'idle',
  items: [],
  synthByHash: EMPTY_SYNTH,
  total: 0,
  truncated: false,
};

/**
 * Book-mode library search against BookRoom's server (`GET /api/v1/books?q=`).
 * Returns `fallback` when there is no server/token or the request fails, so the
 * caller uses the local filter instead. Debounces keystrokes, aborts the
 * in-flight multi-page walk when the query changes, filters out formats Readest
 * cannot open (ADR 0012, e.g. CBR), and resolves results against `libraryBooks`
 * reactively so shelf/cover/metadata/delete mutations show up immediately.
 */
export function useServerBookSearch(
  query: string | null,
  enabled: boolean,
  libraryBooks?: Book[],
): ServerBookSearchState {
  const [raw, setRaw] = useState<RawSearchState>(IDLE_RAW);

  useEffect(() => {
    const trimmed = query?.trim();
    if (!enabled || !trimmed) {
      setRaw(IDLE_RAW);
      return;
    }

    setRaw((prev) => ({ ...prev, status: 'loading' }));
    const controller = new AbortController();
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
          });
        } catch {
          if (controller.signal.aborted) return;
          setRaw({
            status: 'fallback',
            items: [],
            synthByHash: EMPTY_SYNTH,
            total: 0,
            truncated: false,
          });
        }
      })();
    }, SERVER_BOOK_SEARCH_DEBOUNCE_MS);

    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [query, enabled]);

  return useMemo<ServerBookSearchState>(() => {
    if (raw.status !== 'ready') {
      return { status: raw.status, books: [], total: raw.total, truncated: raw.truncated };
    }
    const localByHash = libraryBooks ? new Map(libraryBooks.map((b) => [b.hash, b])) : null;
    const getBookByHash = localByHash ? null : useLibraryStore.getState().getBookByHash;
    const books: Book[] = [];
    for (const item of raw.items) {
      const local = localByHash ? localByHash.get(item.hash) : getBookByHash?.(item.hash);
      if (local?.deletedAt) continue;
      books.push(local ?? raw.synthByHash.get(item.hash) ?? serverBookToBook(item));
    }
    return {
      status: raw.status,
      books,
      total: raw.total,
      truncated: raw.truncated,
    };
  }, [raw, libraryBooks]);
}
