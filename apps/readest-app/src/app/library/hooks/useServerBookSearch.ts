import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type { Book } from '@/types/book';
import type { OPDSCatalog } from '@/types/opds';
import type { SearchSource } from '@/types/searchSource';
import { useLibraryStore } from '@/store/libraryStore';
import { SERVER_BOOK_SEARCH_DEBOUNCE_MS } from '@/services/constants';
import { PRIMARY_SOURCE_ID, serverBookToBook, type ServerBook } from '@/services/bookroom/api';
import { isAbortError } from '@/services/bookroom/externalTransport';
import { createPrimaryBookRoomProvider } from '@/services/search/providers/primaryBookRoomProvider';
import { createExternalBookRoomProvider } from '@/services/search/providers/externalBookRoomProvider';
import { createPopularOPDSSearchProvider } from '@/services/search/providers/opdsSearchProvider';
import { rankWorksByRelevance } from '@/services/search/relevance';
import { getPinnedWorkKeys } from '@/services/search/pinnedWorks';
import { useSearchWorksStore } from '@/services/search/searchWorksStore';
import { createWorkGrouperClient } from '@/services/search/workGrouperClient';
import {
  buildStreamProgress,
  IDLE_STREAM_STATE,
  isProviderActive,
  prepareIncomingServerItems,
  searchStreamReducer,
  type SearchStreamAction,
  type SearchStreamState,
  type ServerBookSearchStatus,
} from '@/services/search/streamReducer';
import {
  setSearchBookRuntimeData,
  type AggregatedSearchWork,
  type ProviderStatusEntry,
  type SearchCandidate,
  type SearchSourceProvider,
  type SearchStreamProgress,
} from '@/services/search/types';
import {
  buildCandidateBookSnapshot,
  computeWorkKey,
  localBookToCandidate,
  mergeCandidatesIntoWorks,
  type RawCandidateGroupItem,
} from '@/services/search/workGrouping';
import { md5Fingerprint } from '@/utils/md5';

export type { ServerBookSearchStatus };

export interface UseServerBookSearchOptions {
  primaryEnabled?: boolean;
  externalSources?: SearchSource[];
  popularCatalogsEnabled?: boolean;
  selectedPopularCatalogIds?: string[];
  getSavedOpdsCatalogs?: () => OPDSCatalog[];
  activeSourceId?: string;
  immediateNonce?: number;
  localFallbackMatches?: Book[];
  precision?: boolean;
}

export interface ServerBookSearchState {
  status: ServerBookSearchStatus;
  books: Book[];
  works: AggregatedSearchWork[];
  total: number;
  truncated: boolean;
  loadingMore: boolean;
  loadMoreError: boolean;
  isStreaming: boolean;
  streamProgress: SearchStreamProgress;
  providerStatuses: ProviderStatusEntry[];
  activeSourceId: string;
  precisionSearch: boolean;
  setPrecisionSearch: (enabled: boolean) => void;
  setActiveSourceId: (sourceId: string) => void;
  loadMore: (sourceId?: string) => void;
  retry: () => void;
  retrySource: (sourceId: string) => void;
  stop: () => void;
  cancelActiveSearch: () => void;
}

const CONFLATE_FLUSH_MS = 250;

const credentialFingerprint = (source: SearchSource): string => {
  const s = source as SearchSource & { authMode?: string; apiToken?: string };
  return md5Fingerprint(
    [
      s.anonymous ? '1' : '0',
      s.authMode ?? '',
      s.username ?? '',
      s.password ?? '',
      s.apiToken ?? '',
    ].join('\0'),
  ).slice(0, 12);
};

/**
 * Multi-source library search coordinator supporting the primary BookRoom
 * library and any number of enabled external BookRoom-compatible SearchSources.
 *
 * - Single 350ms keystroke debounce (0ms on Enter / source switch / retry).
 * - Monotonic searchEpoch + per-source AbortControllers & status machine.
 * - Pure `searchStreamReducer` executed outside React state updaters, with
 *   real-time automatic re-ranking as batches arrive (`Product Decision 4`).
 */
export function useServerBookSearch(
  query: string | null,
  enabled: boolean,
  libraryBooks?: Book[],
  options?: UseServerBookSearchOptions,
): ServerBookSearchState {
  const primaryEnabled = options?.primaryEnabled ?? true;
  const externalSources = options?.externalSources ?? [];
  const popularCatalogsEnabled = options?.popularCatalogsEnabled ?? false;
  const selectedPopularCatalogIds = options?.selectedPopularCatalogIds;
  const immediateNonce = options?.immediateNonce ?? 0;
  const localFallbackMatches = options?.localFallbackMatches;
  const storePrecision = useSearchWorksStore((s) => s.precisionSearch);
  const setPrecisionSearch = useSearchWorksStore((s) => s.setPrecisionSearch);
  const precision = options?.precision ?? storePrecision;
  const precisionRef = useRef(precision);
  precisionRef.current = precision;

  const getSavedOpdsCatalogsRef = useRef(options?.getSavedOpdsCatalogs);
  getSavedOpdsCatalogsRef.current = options?.getSavedOpdsCatalogs;

  const [internalActiveSourceId, setInternalActiveSourceId] = useState<string>(
    options?.activeSourceId ?? 'all',
  );
  const activeSourceId = options?.activeSourceId ?? internalActiveSourceId;
  const setActiveSourceId = useCallback((sourceId: string) => {
    setInternalActiveSourceId(sourceId);
  }, []);

  const [raw, setRaw] = useState<SearchStreamState>(IDLE_STREAM_STATE);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState(false);
  const [retryNonce, setRetryNonce] = useState(0);

  const retryRequestedRef = useRef(false);
  const prevImmediateNonceRef = useRef(immediateNonce);
  const prevQueryRef = useRef<string>('');
  const prevProvidersKeyRef = useRef<string>('');
  const lastPaginatedSourceIdRef = useRef<string | null>(null);
  const loadMoreControllerRef = useRef<AbortController | null>(null);
  const activeQueryRef = useRef<string>('');
  const searchEpochRef = useRef(0);
  const hasFlushedFirstBatchRef = useRef(false);
  const sourceControllersRef = useRef<Map<string, AbortController>>(new Map());
  const pendingItemsRef = useRef<Array<{ provider: SearchSourceProvider; items: ServerBook[] }>>(
    [],
  );
  const flushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const rawRef = useRef<SearchStreamState>(raw);
  rawRef.current = raw;
  const loadingMoreRef = useRef(loadingMore);
  loadingMoreRef.current = loadingMore;
  const grouperClientRef = useRef<ReturnType<typeof createWorkGrouperClient> | null>(null);
  if (!grouperClientRef.current) {
    grouperClientRef.current = createWorkGrouperClient();
  }
  useEffect(() => {
    return () => {
      grouperClientRef.current?.dispose();
    };
  }, []);

  const dispatchStream = useCallback((action: SearchStreamAction) => {
    const next = searchStreamReducer(rawRef.current, action);
    if (next !== rawRef.current) {
      rawRef.current = next;
      setRaw(next);
    }
  }, []);

  const trimmed = query?.trim() ?? '';

  // Stable provider key using non-reversible credential fingerprints instead of plaintext passwords.
  const externalKey = externalSources
    .map((s) =>
      [
        s.id,
        s.name,
        s.url,
        s.enabled ? '1' : '0',
        s.deletedAt ? '1' : '0',
        credentialFingerprint(s),
        s.allowSelfSignedCert === false ? '0' : '1',
        s.viaProxy ? '1' : '0',
        (s.selectedSubSources ?? []).join(','),
      ].join('\0'),
    )
    .join('|');

  const popularKey = popularCatalogsEnabled
    ? `1:${(selectedPopularCatalogIds ?? []).join(',')}`
    : '0';
  const providersKey = `${primaryEnabled ? '1' : '0'}|p:${precision ? '1' : '0'}|${externalKey}|${popularKey}`;

  const providers = useMemo<SearchSourceProvider[]>(() => {
    const list: SearchSourceProvider[] = [];
    if (primaryEnabled) {
      list.push(createPrimaryBookRoomProvider('BookRoom'));
    }
    for (const src of externalSources) {
      if (src.enabled && !src.deletedAt) {
        list.push(createExternalBookRoomProvider(src));
      }
    }
    if (popularCatalogsEnabled) {
      list.push(
        createPopularOPDSSearchProvider({
          selectedCatalogIds: selectedPopularCatalogIds,
          getSavedCatalogs: () => getSavedOpdsCatalogsRef.current?.() ?? [],
        }),
      );
    }
    return list;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [providersKey]);

  const providersRef = useRef(providers);
  providersRef.current = providers;

  // Keep external filter within currently available source ids.
  useEffect(() => {
    if (activeSourceId === 'all' || activeSourceId === PRIMARY_SOURCE_ID) return;
    if (!providers.some((p) => p.id === activeSourceId)) {
      setInternalActiveSourceId('all');
    }
  }, [activeSourceId, providers]);

  const clearDebounceTimer = useCallback(() => {
    if (debounceTimerRef.current !== null) {
      clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
  }, []);

  const clearFlushTimer = useCallback(() => {
    if (flushTimerRef.current !== null) {
      clearTimeout(flushTimerRef.current);
      flushTimerRef.current = null;
    }
  }, []);

  const abortAllSources = useCallback(() => {
    clearDebounceTimer();
    clearFlushTimer();
    for (const ctrl of sourceControllersRef.current.values()) {
      ctrl.abort();
    }
    sourceControllersRef.current.clear();
  }, [clearDebounceTimer, clearFlushTimer]);

  const flushPendingItems = useCallback(
    (expectedEpoch: number, opts?: { preserveOrder?: boolean }) => {
      clearFlushTimer();
      if (searchEpochRef.current !== expectedEpoch) return;
      const chunks = pendingItemsRef.current;
      if (chunks.length === 0) return;
      pendingItemsRef.current = [];

      const storeState = useLibraryStore.getState();
      const { groupedItems, synthEntries } = prepareIncomingServerItems(
        chunks,
        rawRef.current.synthByKey,
        (hash) => storeState.getBookByHash(hash),
      );
      if (groupedItems.length === 0) return;

      const frozen = getPinnedWorkKeys();
      grouperClientRef.current!.appendBatch(
        expectedEpoch,
        groupedItems,
        synthEntries,
        {
          frozenWorkKeys: frozen.size > 0 ? frozen : undefined,
          preserveOrder: opts?.preserveOrder,
        },
        (result) => {
          if (searchEpochRef.current !== expectedEpoch) return;
          dispatchStream({
            type: 'FLUSH_RANKED_WORKS',
            epoch: expectedEpoch,
            works: result.works,
            synthEntries: result.synthEntries,
          });
        },
      );
    },
    [clearFlushTimer, dispatchStream],
  );

  const scheduleFlush = useCallback(
    (expectedEpoch: number) => {
      if (flushTimerRef.current !== null) return;
      flushTimerRef.current = setTimeout(() => {
        flushTimerRef.current = null;
        flushPendingItems(expectedEpoch);
      }, CONFLATE_FLUSH_MS);
    },
    [flushPendingItems],
  );

  const runProviderSearch = useCallback(
    async (provider: SearchSourceProvider, searchQuery: string, epoch: number) => {
      const prevCtrl = sourceControllersRef.current.get(provider.id);
      prevCtrl?.abort();
      const ctrl = new AbortController();
      sourceControllersRef.current.set(provider.id, ctrl);

      const updateProviderStatus = (patch: Partial<ProviderStatusEntry>) => {
        if (searchEpochRef.current !== epoch) return;
        const apply = () => {
          if (searchEpochRef.current !== epoch) return;
          dispatchStream({
            type: 'PROVIDER_STATUS',
            epoch,
            sourceId: provider.id,
            patch,
          });
        };
        if (patch.status === 'done' || patch.status === 'error') {
          grouperClientRef.current!.runWhenIdle(epoch, apply);
        } else {
          apply();
        }
      };

      updateProviderStatus({
        status: 'streaming',
        error: undefined,
        count: 0,
        total: undefined,
        nextCursor: undefined,
        truncated: false,
        subSourcesDone: 0,
        subSourcesTotal: undefined,
      });

      let streamedCount = 0;
      try {
        const result = await provider.search(searchQuery, {
          signal: ctrl.signal,
          precision: precisionRef.current,
          onStart: (info) => {
            if (ctrl.signal.aborted || searchEpochRef.current !== epoch) return;
            if (typeof info.sourcesTotal === 'number' && info.sourcesTotal > 0) {
              updateProviderStatus({
                subSourcesTotal: info.sourcesTotal,
                subSourcesDone: 0,
              });
            }
          },
          onProgress: (info) => {
            if (ctrl.signal.aborted || searchEpochRef.current !== epoch) return;
            const patch: Partial<ProviderStatusEntry> = {};
            if (typeof info.sourcesDone === 'number') patch.subSourcesDone = info.sourcesDone;
            if (typeof info.sourcesTotal === 'number' && info.sourcesTotal > 0) {
              patch.subSourcesTotal = info.sourcesTotal;
            }
            if (Object.keys(patch).length > 0) {
              updateProviderStatus(patch);
            }
          },
          onWarning: (w) => {
            if (ctrl.signal.aborted || searchEpochRef.current !== epoch) return;
            dispatchStream({
              type: 'PROVIDER_WARNING',
              epoch,
              warning: {
                sourceId: provider.id,
                sourceName: provider.name,
                provider: w.provider,
                providerName: w.providerName,
                code: w.code,
                message: w.message,
              },
            });
          },
          onPage: (page) => {
            if (ctrl.signal.aborted || searchEpochRef.current !== epoch) return;
            streamedCount += page.items.length;
            if (page.items.length > 0) {
              pendingItemsRef.current.push({ provider, items: page.items });
              if (!hasFlushedFirstBatchRef.current) {
                hasFlushedFirstBatchRef.current = true;
                flushPendingItems(epoch);
              } else {
                scheduleFlush(epoch);
              }
            }
            updateProviderStatus({
              status: 'streaming',
              count: streamedCount,
              ...(typeof page.total === 'number' ? { total: page.total } : {}),
              nextCursor: page.nextCursor,
              truncated: page.truncated,
            });
          },
        });

        if (ctrl.signal.aborted || searchEpochRef.current !== epoch) return;

        // Flush immediately when a provider finishes so UI reflects final items quickly.
        flushPendingItems(epoch);

        if (!result) {
          updateProviderStatus({
            status: 'error',
            count: streamedCount,
            error: 'Unavailable',
          });
          return;
        }

        // If provider did not call onPage (e.g. a mock provider), enqueue result items now.
        if (streamedCount === 0 && result.items.length > 0) {
          streamedCount = result.items.length;
          pendingItemsRef.current.push({ provider, items: result.items });
          hasFlushedFirstBatchRef.current = true;
          flushPendingItems(epoch);
        }

        updateProviderStatus({
          status: 'done',
          count: result.items.length || streamedCount,
          ...(typeof result.total === 'number' ? { total: result.total } : {}),
          nextCursor: result.nextCursor,
          truncated: result.truncated,
        });
      } catch (err) {
        if (isAbortError(err, ctrl.signal) || searchEpochRef.current !== epoch) return;
        flushPendingItems(epoch);
        updateProviderStatus({
          status: 'error',
          error: err instanceof Error ? err.message : String(err),
        });
      } finally {
        if (sourceControllersRef.current.get(provider.id) === ctrl) {
          sourceControllersRef.current.delete(provider.id);
        }
      }
    },
    [dispatchStream, flushPendingItems, scheduleFlush],
  );

  useEffect(() => {
    loadMoreControllerRef.current?.abort();
    loadMoreControllerRef.current = null;
    lastPaginatedSourceIdRef.current = null;
    loadingMoreRef.current = false;
    setLoadingMore(false);
    setLoadMoreError(false);
    abortAllSources();
    pendingItemsRef.current = [];

    const immediateTriggered = prevImmediateNonceRef.current !== immediateNonce;
    prevImmediateNonceRef.current = immediateNonce;
    const onlyProvidersChanged =
      trimmed.length > 0 &&
      trimmed === prevQueryRef.current &&
      providersKey !== prevProvidersKeyRef.current;
    prevQueryRef.current = trimmed;
    prevProvidersKeyRef.current = providersKey;

    if (!enabled || !trimmed || providers.length === 0) {
      activeQueryRef.current = '';
      hasFlushedFirstBatchRef.current = false;
      searchEpochRef.current += 1;
      useSearchWorksStore.getState().setSearchActive(false);
      dispatchStream({ type: 'RESET' });
      return;
    }

    const epoch = ++searchEpochRef.current;
    activeQueryRef.current = trimmed;
    hasFlushedFirstBatchRef.current = false;
    useSearchWorksStore.getState().setSearchActive(true);
    const isRetry = retryRequestedRef.current;
    retryRequestedRef.current = false;

    const initialStatuses: ProviderStatusEntry[] = providers.map((p) => ({
      sourceId: p.id,
      sourceName: p.name,
      isPrimary: p.isPrimary,
      status: 'pending',
      count: 0,
    }));

    // Keep prior results visible while debouncing/loading so typing does not flash empty.
    dispatchStream({
      type: 'PREPARE_LOADING',
      epoch,
      query: trimmed,
      precision,
      providerStatuses: initialStatuses,
    });

    const delay =
      isRetry || immediateTriggered || onlyProvidersChanged ? 0 : SERVER_BOOK_SEARCH_DEBOUNCE_MS;
    debounceTimerRef.current = setTimeout(() => {
      debounceTimerRef.current = null;
      if (searchEpochRef.current !== epoch) return;
      grouperClientRef.current!.reset(epoch, trimmed, precision);
      dispatchStream({
        type: 'START_SEARCH',
        epoch,
        query: trimmed,
        precision,
        providerStatuses: initialStatuses,
      });
      for (const provider of providers) {
        void runProviderSearch(provider, trimmed, epoch);
      }
    }, delay);

    return () => {
      abortAllSources();
    };
  }, [
    trimmed,
    enabled,
    precision,
    retryNonce,
    immediateNonce,
    providers,
    providersKey,
    abortAllSources,
    dispatchStream,
    runProviderSearch,
  ]);

  useEffect(() => {
    loadMoreControllerRef.current?.abort();
    loadMoreControllerRef.current = null;
    loadingMoreRef.current = false;
    setLoadingMore(false);
    setLoadMoreError(false);
  }, [activeSourceId]);

  useEffect(() => {
    useSearchWorksStore.getState().setWorks(raw.works);
  }, [raw.works]);

  useEffect(() => {
    return () => {
      loadMoreControllerRef.current?.abort();
      loadMoreControllerRef.current = null;
      abortAllSources();
      useSearchWorksStore.getState().setSearchActive(false);
      useSearchWorksStore.getState().clearWorks();
    };
  }, [abortAllSources]);

  const stop = useCallback(() => {
    const epoch = searchEpochRef.current;
    flushPendingItems(epoch);
    searchEpochRef.current += 1;
    abortAllSources();
    dispatchStream({ type: 'STOP', epoch });
  }, [abortAllSources, dispatchStream, flushPendingItems]);

  const retrySource = useCallback(
    (sourceId: string) => {
      const activeQuery = activeQueryRef.current;
      if (!enabled || !activeQuery) return;
      const provider = providersRef.current.find((p) => p.id === sourceId);
      if (!provider) return;
      void runProviderSearch(provider, activeQuery, searchEpochRef.current);
    },
    [enabled, runProviderSearch],
  );

  const retry = useCallback(() => {
    if (!enabled || !trimmed) return;
    retryRequestedRef.current = true;
    setRetryNonce((n) => n + 1);
  }, [enabled, trimmed]);

  const loadMore = useCallback(
    (targetSourceId?: string) => {
      const currentRaw = rawRef.current;
      const activeQuery = activeQueryRef.current;
      if (!enabled || !activeQuery || loadingMoreRef.current) return;

      let candidateStatus: ProviderStatusEntry | undefined;
      if (targetSourceId) {
        candidateStatus = currentRaw.providerStatuses.find(
          (s) => s.sourceId === targetSourceId && Boolean(s.nextCursor),
        );
      } else if (activeSourceId !== 'all') {
        candidateStatus = currentRaw.providerStatuses.find(
          (s) => s.sourceId === activeSourceId && Boolean(s.nextCursor),
        );
      } else {
        const statuses = currentRaw.providerStatuses;
        const lastId = lastPaginatedSourceIdRef.current;
        if (!lastId) {
          candidateStatus =
            statuses.find((s) => s.sourceId === PRIMARY_SOURCE_ID && Boolean(s.nextCursor)) ??
            statuses.find((s) => Boolean(s.nextCursor));
        } else {
          const lastIdx = statuses.findIndex((s) => s.sourceId === lastId);
          for (let offset = 1; offset <= statuses.length; offset++) {
            const candidate = statuses[(Math.max(0, lastIdx) + offset) % statuses.length];
            if (candidate?.nextCursor) {
              candidateStatus = candidate;
              break;
            }
          }
        }
      }

      if (!candidateStatus?.nextCursor) return;
      const sentCursor = candidateStatus.nextCursor;
      const provider = providersRef.current.find((p) => p.id === candidateStatus.sourceId);
      if (!provider) return;

      const epoch = searchEpochRef.current;
      loadMoreControllerRef.current?.abort();
      const controller = new AbortController();
      loadMoreControllerRef.current = controller;
      loadingMoreRef.current = true;
      setLoadingMore(true);
      setLoadMoreError(false);

      void (async () => {
        try {
          const result = await provider.search(activeQuery, {
            signal: controller.signal,
            cursor: sentCursor,
            precision: precisionRef.current,
            onWarning: (w) => {
              if (controller.signal.aborted || searchEpochRef.current !== epoch) return;
              dispatchStream({
                type: 'PROVIDER_WARNING',
                epoch,
                warning: {
                  sourceId: provider.id,
                  sourceName: provider.name,
                  provider: w.provider,
                  providerName: w.providerName,
                  code: w.code,
                  message: w.message,
                },
              });
            },
          });
          if (
            controller.signal.aborted ||
            searchEpochRef.current !== epoch ||
            activeQueryRef.current !== activeQuery
          ) {
            return;
          }
          if (!result) {
            setLoadMoreError(true);
            return;
          }
          lastPaginatedSourceIdRef.current = provider.id;
          if (result.items.length > 0) {
            pendingItemsRef.current.push({ provider, items: result.items });
            flushPendingItems(epoch, { preserveOrder: true });
          }
          const repeatedCursor = result.nextCursor === sentCursor;
          const nextCursor = repeatedCursor ? undefined : result.nextCursor;
          grouperClientRef.current!.runWhenIdle(epoch, () => {
            if (searchEpochRef.current !== epoch) return;
            dispatchStream({
              type: 'LOAD_MORE_DONE',
              epoch,
              sourceId: provider.id,
              addedCount: result.items.length,
              total: result.total,
              nextCursor,
              truncated: Boolean(result.truncated && nextCursor),
            });
          });
        } catch (err) {
          if (!isAbortError(err, controller.signal) && searchEpochRef.current === epoch) {
            setLoadMoreError(true);
          }
        } finally {
          if (loadMoreControllerRef.current === controller) {
            loadMoreControllerRef.current = null;
            loadingMoreRef.current = false;
            setLoadingMore(false);
          }
        }
      })();
    },
    [activeSourceId, dispatchStream, enabled, flushPendingItems],
  );

  // Combine works with optional local fallback books when primary BookRoom search is off.
  const effectiveWorks = useMemo<AggregatedSearchWork[]>(() => {
    let baseWorks = raw.works;

    if (!primaryEnabled && localFallbackMatches && localFallbackMatches.length > 0) {
      const localItems: RawCandidateGroupItem[] = localFallbackMatches.map((book) => ({
        workKey: computeWorkKey({
          title: book.title,
          authors: book.author ? [book.author] : [],
          hash: book.hash,
          isbn: book.metadata?.isbn,
          language: book.primaryLanguage,
          seriesIndex: book.metadata?.seriesIndex,
          topSourceId: PRIMARY_SOURCE_ID,
        }),
        candidates: [localBookToCandidate(book)],
      }));
      const hadRemoteWorks = baseWorks.length > 0;
      baseWorks = mergeCandidatesIntoWorks(baseWorks, localItems);
      if (hadRemoteWorks) {
        baseWorks = rankWorksByRelevance(trimmed, baseWorks, { precision: false });
      }
    }

    if (activeSourceId === 'all') {
      return baseWorks;
    }

    return baseWorks.filter((w) => w.topSourceIds.includes(activeSourceId));
  }, [raw.works, primaryEnabled, localFallbackMatches, activeSourceId, trimmed, precision]);

  const books = useMemo<Book[]>(() => {
    if (
      raw.status !== 'ready' &&
      !(raw.status === 'loading' && (effectiveWorks.length > 0 || raw.works.length > 0))
    ) {
      return [];
    }
    const storeState = useLibraryStore.getState();
    const useStoreIndex = !libraryBooks || libraryBooks === storeState.library;
    const localByHash = useStoreIndex ? null : new Map(libraryBooks.map((b) => [b.hash, b]));
    const resolved: Book[] = [];

    for (const work of effectiveWorks) {
      // Pick the representative candidate respecting activeSourceId when filtered.
      const scopedCandidate: SearchCandidate =
        activeSourceId !== 'all'
          ? (work.candidates.find((c) => c.topSourceId === activeSourceId) ?? work.primaryCandidate)
          : work.primaryCandidate;

      let book: Book;
      if (
        scopedCandidate.origin === 'primary_library' ||
        scopedCandidate.origin === 'primary_server'
      ) {
        const local = localByHash
          ? localByHash.get(scopedCandidate.hash)
          : storeState.getBookByHash(scopedCandidate.hash);
        if (local && !local.deletedAt) {
          book = local;
          setSearchBookRuntimeData(book, {
            origin: 'primary_library',
            work,
            candidate: scopedCandidate,
          });
        } else {
          const key = `${PRIMARY_SOURCE_ID}:${scopedCandidate.hash}`;
          book =
            raw.synthByKey.get(key) ??
            (scopedCandidate.serverBook
              ? serverBookToBook(scopedCandidate.serverBook)
              : work.displayBook);
          setSearchBookRuntimeData(book, {
            origin: 'primary_server',
            work,
            candidate: scopedCandidate,
          });
        }
      } else {
        book =
          activeSourceId !== 'all' && scopedCandidate !== work.primaryCandidate
            ? buildCandidateBookSnapshot(scopedCandidate, work.displayBook)
            : work.displayBook;
        setSearchBookRuntimeData(book, {
          origin: 'external',
          work,
          candidate: scopedCandidate,
          externalCoverRef:
            scopedCandidate.hasCover && scopedCandidate.source
              ? {
                  source: scopedCandidate.source,
                  bookId: scopedCandidate.bookId,
                  cacheKeyId: book.hash,
                  coverPath: scopedCandidate.coverPath,
                }
              : undefined,
        });
      }

      resolved.push(book);
    }
    return resolved;
  }, [raw.status, raw.works.length, raw.synthByKey, effectiveWorks, libraryBooks, activeSourceId]);

  const isStreaming = raw.providerStatuses.some(isProviderActive);

  const streamProgress = useMemo<SearchStreamProgress>(
    () => buildStreamProgress(raw.providerStatuses, raw.warnings),
    [raw.providerStatuses, raw.warnings],
  );

  const scopedMeta = useMemo(() => {
    if (activeSourceId === 'all') {
      return { total: raw.total, truncated: raw.truncated };
    }
    const status = raw.providerStatuses.find((s) => s.sourceId === activeSourceId);
    if (!status) {
      return { total: effectiveWorks.length, truncated: false };
    }
    return {
      total: status.total ?? status.count,
      truncated: Boolean(status.truncated || status.nextCursor),
    };
  }, [activeSourceId, raw.total, raw.truncated, raw.providerStatuses, effectiveWorks.length]);

  return useMemo<ServerBookSearchState>(
    () => ({
      status: raw.status,
      books,
      works: effectiveWorks,
      total: scopedMeta.total,
      truncated: scopedMeta.truncated,
      loadingMore,
      loadMoreError,
      isStreaming,
      streamProgress,
      providerStatuses: raw.providerStatuses,
      activeSourceId,
      precisionSearch: precision,
      setPrecisionSearch,
      setActiveSourceId,
      loadMore,
      retry,
      retrySource,
      stop,
      cancelActiveSearch: stop,
    }),
    [
      raw.status,
      books,
      effectiveWorks,
      scopedMeta.total,
      scopedMeta.truncated,
      loadingMore,
      loadMoreError,
      isStreaming,
      streamProgress,
      raw.providerStatuses,
      activeSourceId,
      precision,
      setPrecisionSearch,
      setActiveSourceId,
      loadMore,
      retry,
      retrySource,
      stop,
    ],
  );
}
