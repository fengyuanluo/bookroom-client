import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type { Book } from '@/types/book';
import type { OPDSCatalog } from '@/types/opds';
import type { SearchSource } from '@/types/searchSource';
import { useLibraryStore } from '@/store/libraryStore';
import { SERVER_BOOK_SEARCH_DEBOUNCE_MS } from '@/services/constants';
import {
  isSupportedServerFormat,
  PRIMARY_SOURCE_ID,
  serverBookToBook,
  type ServerBook,
} from '@/services/bookroom/api';
import { isAbortError } from '@/services/bookroom/externalTransport';
import { createPrimaryBookRoomProvider } from '@/services/search/providers/primaryBookRoomProvider';
import { createExternalBookRoomProvider } from '@/services/search/providers/externalBookRoomProvider';
import { createPopularOPDSSearchProvider } from '@/services/search/providers/opdsSearchProvider';
import {
  MatchBucket,
  rankWorksByRelevance,
  scoreWorkRelevanceDetail,
} from '@/services/search/relevance';
import { useSearchWorksStore } from '@/services/search/searchWorksStore';
import {
  setSearchBookRuntimeData,
  type AggregatedSearchWork,
  type ProviderStatusEntry,
  type SearchCandidate,
  type SearchSourceProvider,
  type SearchStreamProgress,
  type SearchStreamWarning,
} from '@/services/search/types';
import {
  buildCandidateBookSnapshot,
  computeWorkKey,
  localBookToCandidate,
  mergeCandidatesIntoWorks,
  serverBookToCandidates,
  type RawCandidateGroupItem,
} from '@/services/search/workGrouping';

export type ServerBookSearchStatus = 'idle' | 'loading' | 'ready' | 'fallback';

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

interface RawSearchState {
  status: ServerBookSearchStatus;
  works: AggregatedSearchWork[];
  synthByKey: Map<string, Book>;
  providerStatuses: ProviderStatusEntry[];
  warnings: SearchStreamWarning[];
  total: number;
  truncated: boolean;
  pendingRerank: boolean;
}

const CONFLATE_FLUSH_MS = 250;
const DEEP_SCROLL_THRESHOLD_PX = 120;
const EMPTY_SYNTH = new Map<string, Book>();
const IDLE_RAW: RawSearchState = {
  status: 'idle',
  works: [],
  synthByKey: EMPTY_SYNTH,
  providerStatuses: [],
  warnings: [],
  total: 0,
  truncated: false,
  pendingRerank: false,
};

const isViewportScrolledDeep = (): boolean =>
  (typeof window !== 'undefined' && window.scrollY >= DEEP_SCROLL_THRESHOLD_PX) ||
  useSearchWorksStore.getState().scrollerScrolledDeep;

const isProviderActive = (s: ProviderStatusEntry): boolean =>
  s.status === 'pending' || s.status === 'streaming';

const computeAggregateMeta = (statuses: ProviderStatusEntry[]) => {
  let total = 0;
  let truncated = false;
  for (const s of statuses) {
    total += s.total ?? s.count;
    if (s.truncated || s.nextCursor) truncated = true;
  }
  return { total, truncated };
};

/**
 * Multi-source library search coordinator supporting the primary BookRoom
 * library and any number of enabled external BookRoom-compatible SearchSources.
 *
 * - Single 350ms keystroke debounce (0ms on Enter / source switch / retry).
 * - Monotonic searchEpoch + per-source AbortControllers & status machine.
 * - 350ms throttled batch flush (`mergeCandidatesIntoWorks`) updating existing
 *   works in place so scrolling never jumps.
 * - Backwards-compatible `ServerBookSearchState` surface.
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
  const scrollerScrolledDeep = useSearchWorksStore((s) => s.scrollerScrolledDeep);
  const rerankNonce = useSearchWorksStore((s) => s.rerankNonce);
  const precision = options?.precision ?? storePrecision;
  const precisionRef = useRef(precision);
  precisionRef.current = precision;
  const prevRerankNonceRef = useRef(rerankNonce);

  const getSavedOpdsCatalogsRef = useRef(options?.getSavedOpdsCatalogs);
  getSavedOpdsCatalogsRef.current = options?.getSavedOpdsCatalogs;

  const [internalActiveSourceId, setInternalActiveSourceId] = useState<string>(
    options?.activeSourceId ?? 'all',
  );
  const activeSourceId = options?.activeSourceId ?? internalActiveSourceId;
  const setActiveSourceId = useCallback((sourceId: string) => {
    setInternalActiveSourceId(sourceId);
  }, []);

  const [raw, setRaw] = useState<RawSearchState>(IDLE_RAW);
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
  const rawRef = useRef<RawSearchState>(raw);
  rawRef.current = raw;
  const loadingMoreRef = useRef(loadingMore);
  loadingMoreRef.current = loadingMore;

  const trimmed = query?.trim() ?? '';

  // Stable provider key covering all connection/auth/proxy/sub-source fields so edits trigger clean re-search
  // while unrelated object references don't cancel in-flight searches.
  const externalKey = externalSources
    .map((s) =>
      [
        s.id,
        s.name,
        s.url,
        s.enabled ? '1' : '0',
        s.deletedAt ? '1' : '0',
        s.anonymous ? '1' : '0',
        s.username ?? '',
        s.password ?? '',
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
    (expectedEpoch: number) => {
      clearFlushTimer();
      if (searchEpochRef.current !== expectedEpoch) return;
      const chunks = pendingItemsRef.current;
      if (chunks.length === 0) return;
      pendingItemsRef.current = [];

      const storeState = useLibraryStore.getState();
      const batchSynth = new Map<string, Book>();
      const groupedItems: RawCandidateGroupItem[] = [];

      for (const { provider, items } of chunks) {
        for (const item of items) {
          const hasSupportedAlt =
            Array.isArray(item.alternates) &&
            item.alternates.some((alt) =>
              isSupportedServerFormat((alt.format ?? item.format ?? '').toUpperCase()),
            );
          if (!isSupportedServerFormat((item.format ?? '').toUpperCase()) && !hasSupportedAlt) {
            continue;
          }

          const localBook = provider.isPrimary ? storeState.getBookByHash(item.hash) : undefined;
          const candidates = serverBookToCandidates(item, {
            topSourceId: provider.id,
            topSourceName: provider.name,
            isPrimary: provider.isPrimary,
            source: provider.source,
            localBook,
          });
          if (candidates.length === 0) continue;

          for (const candidate of candidates) {
            if (candidate.origin === 'primary_server' && candidate.serverBook) {
              const key = `${PRIMARY_SOURCE_ID}:${candidate.hash}`;
              if (!rawRef.current.synthByKey.has(key) && !batchSynth.has(key)) {
                batchSynth.set(key, serverBookToBook(candidate.serverBook));
              }
            }
          }

          const workKey = computeWorkKey({
            title: item.title,
            authors: item.authors,
            hash: item.hash,
            isbn: item.isbn,
            language: item.language,
            seriesIndex: item.seriesIndex,
            topSourceId: provider.id,
          });
          groupedItems.push({
            workKey,
            candidates,
            isbn: item.isbn,
            title: item.title,
            seriesIndex: item.seriesIndex,
          });
        }
      }

      if (groupedItems.length === 0) return;

      setRaw((prev) => {
        const nextSynth = new Map(prev.synthByKey);
        for (const [key, book] of batchSynth) {
          if (!nextSynth.has(key)) {
            nextSynth.set(key, book);
          }
        }
        const scrolledDeep = isViewportScrolledDeep();
        const isPaginated = lastPaginatedSourceIdRef.current !== null;
        const preserveExistingOrder = scrolledDeep || isPaginated;
        const frozenWorkKeys = preserveExistingOrder
          ? new Set(prev.works.map((w) => w.workKey))
          : undefined;
        const mergedWorks = mergeCandidatesIntoWorks(
          prev.works,
          groupedItems,
          (candidate) => {
            if (candidate.origin === 'primary_server') {
              const key = `${PRIMARY_SOURCE_ID}:${candidate.hash}`;
              return nextSynth.get(key) ?? buildCandidateBookSnapshot(candidate);
            }
            return buildCandidateBookSnapshot(candidate);
          },
          frozenWorkKeys ? { frozenWorkKeys } : undefined,
        );
        let nextWorks = mergedWorks;
        let nextPendingRerank = prev.pendingRerank;
        if (!preserveExistingOrder) {
          nextWorks = rankWorksByRelevance(activeQueryRef.current, mergedWorks, {
            precision: precisionRef.current,
          });
          nextPendingRerank = false;
        } else {
          if (precisionRef.current && activeQueryRef.current) {
            const prevKeys = new Set(prev.works.map((w) => w.workKey));
            nextWorks = mergedWorks.filter(
              (w) =>
                prevKeys.has(w.workKey) ||
                scoreWorkRelevanceDetail(activeQueryRef.current, w).bucket !== MatchBucket.None,
            );
          }
          if (scrolledDeep && !isPaginated) {
            nextPendingRerank = true;
          }
        }
        return {
          ...prev,
          works: nextWorks,
          synthByKey: nextSynth,
          pendingRerank: nextPendingRerank,
        };
      });
    },
    [clearFlushTimer],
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
        setRaw((prev) => {
          const nextStatuses = prev.providerStatuses.map((s) => {
            if (s.sourceId !== provider.id) return s;
            const mergedSubSourcesDone =
              typeof patch.subSourcesDone === 'number'
                ? patch.status === 'streaming'
                  ? patch.subSourcesDone
                  : Math.max(s.subSourcesDone ?? 0, patch.subSourcesDone)
                : s.subSourcesDone;
            return { ...s, ...patch, subSourcesDone: mergedSubSourcesDone };
          });
          const anyActive = nextStatuses.some(isProviderActive);
          const { total, truncated } = computeAggregateMeta(nextStatuses);
          let nextStatus = prev.status;
          let nextWorks = prev.works;
          let nextPendingRerank = prev.pendingRerank;
          if (!anyActive) {
            const allFailed =
              nextStatuses.length > 0 && nextStatuses.every((s) => s.status === 'error');
            nextStatus = allFailed && prev.works.length === 0 ? 'fallback' : 'ready';
            if (nextStatus === 'ready' && lastPaginatedSourceIdRef.current === null) {
              if (!isViewportScrolledDeep()) {
                nextWorks = rankWorksByRelevance(activeQueryRef.current, prev.works, {
                  precision: precisionRef.current,
                });
                nextPendingRerank = false;
              } else {
                nextPendingRerank = true;
              }
            }
          } else {
            nextStatus = 'loading';
          }
          return {
            ...prev,
            status: nextStatus,
            works: nextWorks,
            providerStatuses: nextStatuses,
            total,
            truncated,
            pendingRerank: nextPendingRerank,
          };
        });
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
            setRaw((prev) => {
              const warning: SearchStreamWarning = {
                sourceId: provider.id,
                sourceName: provider.name,
                provider: w.provider,
                providerName: w.providerName,
                code: w.code,
                message: w.message,
              };
              const dup = prev.warnings.some(
                (existing) =>
                  existing.sourceId === warning.sourceId &&
                  existing.provider === warning.provider &&
                  existing.code === warning.code &&
                  existing.message === warning.message,
              );
              if (dup) return prev;
              return { ...prev, warnings: [...prev.warnings, warning] };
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
              total: page.total,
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
          total: result.total,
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
    [flushPendingItems, scheduleFlush],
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
      useSearchWorksStore.getState().setPendingRerankCount(0);
      setRaw(IDLE_RAW);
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
    setRaw((prev) => ({
      ...prev,
      status: 'loading',
      providerStatuses: initialStatuses,
    }));

    const delay =
      isRetry || immediateTriggered || onlyProvidersChanged ? 0 : SERVER_BOOK_SEARCH_DEBOUNCE_MS;
    debounceTimerRef.current = setTimeout(() => {
      debounceTimerRef.current = null;
      if (searchEpochRef.current !== epoch) return;
      // Clear previous query's works once the debounced search actually fires.
      setRaw({
        status: 'loading',
        works: [],
        synthByKey: new Map(),
        providerStatuses: initialStatuses,
        warnings: [],
        total: 0,
        truncated: false,
        pendingRerank: false,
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
    retryNonce,
    immediateNonce,
    providers,
    providersKey,
    abortAllSources,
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
    useSearchWorksStore.getState().setPendingRerankCount(raw.pendingRerank ? 1 : 0);
  }, [raw.pendingRerank]);

  useEffect(() => {
    const explicitRerank = rerankNonce !== prevRerankNonceRef.current;
    prevRerankNonceRef.current = rerankNonce;
    if (!explicitRerank && scrollerScrolledDeep) return;
    if (!rawRef.current.pendingRerank && !explicitRerank) return;
    if (lastPaginatedSourceIdRef.current !== null && !explicitRerank) return;
    setRaw((prev) => {
      if (!activeQueryRef.current || prev.works.length === 0) {
        return prev.pendingRerank ? { ...prev, pendingRerank: false } : prev;
      }
      return {
        ...prev,
        works: rankWorksByRelevance(activeQueryRef.current, prev.works, {
          precision: precisionRef.current,
        }),
        pendingRerank: false,
      };
    });
  }, [rerankNonce, scrollerScrolledDeep]);

  useEffect(() => {
    return () => {
      loadMoreControllerRef.current?.abort();
      loadMoreControllerRef.current = null;
      abortAllSources();
      useSearchWorksStore.getState().setSearchActive(false);
      useSearchWorksStore.getState().setPendingRerankCount(0);
      useSearchWorksStore.getState().clearWorks();
    };
  }, [abortAllSources]);

  const stop = useCallback(() => {
    const epoch = searchEpochRef.current;
    flushPendingItems(epoch);
    searchEpochRef.current += 1;
    abortAllSources();
    setRaw((prev) => {
      const nextStatuses = prev.providerStatuses.map((s) =>
        isProviderActive(s) ? { ...s, status: 'stopped' as const } : s,
      );
      return {
        ...prev,
        status: 'ready',
        providerStatuses: nextStatuses,
      };
    });
  }, [abortAllSources, flushPendingItems]);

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
              setRaw((prev) => {
                const warning: SearchStreamWarning = {
                  sourceId: provider.id,
                  sourceName: provider.name,
                  provider: w.provider,
                  providerName: w.providerName,
                  code: w.code,
                  message: w.message,
                };
                const dup = prev.warnings.some(
                  (existing) =>
                    existing.sourceId === warning.sourceId &&
                    existing.provider === warning.provider &&
                    existing.code === warning.code &&
                    existing.message === warning.message,
                );
                if (dup) return prev;
                return { ...prev, warnings: [...prev.warnings, warning] };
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
            flushPendingItems(epoch);
          }
          const repeatedCursor = result.nextCursor === sentCursor;
          const nextCursor = repeatedCursor ? undefined : result.nextCursor;
          setRaw((prev) => {
            const nextStatuses = prev.providerStatuses.map((s) => {
              if (s.sourceId !== provider.id) return s;
              const nextCount = s.count + result.items.length;
              return {
                ...s,
                count: nextCount,
                total: Math.max(s.total ?? 0, nextCount, result.total ?? 0),
                nextCursor,
                truncated: Boolean(result.truncated && nextCursor),
              };
            });
            const { total, truncated } = computeAggregateMeta(nextStatuses);
            return {
              ...prev,
              status: 'ready',
              providerStatuses: nextStatuses,
              total,
              truncated,
            };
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
    [activeSourceId, enabled, flushPendingItems],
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
      baseWorks = mergeCandidatesIntoWorks(baseWorks, localItems);
    }

    if (activeSourceId === 'all') {
      return baseWorks;
    }

    return baseWorks.filter((w) => w.topSourceIds.includes(activeSourceId));
  }, [raw.works, primaryEnabled, localFallbackMatches, activeSourceId]);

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

  const streamProgress = useMemo<SearchStreamProgress>(() => {
    let sourcesDone = 0;
    let sourcesTotal = 0;
    for (const ps of raw.providerStatuses) {
      if (typeof ps.subSourcesTotal === 'number' && ps.subSourcesTotal > 0) {
        sourcesTotal += ps.subSourcesTotal;
        if (ps.status === 'done' || ps.status === 'error' || ps.status === 'stopped') {
          sourcesDone += Math.max(ps.subSourcesDone ?? ps.subSourcesTotal, ps.subSourcesTotal);
        } else {
          sourcesDone += Math.min(ps.subSourcesDone ?? 0, ps.subSourcesTotal);
        }
      } else {
        sourcesTotal += 1;
        if (ps.status === 'done' || ps.status === 'error' || ps.status === 'stopped') {
          sourcesDone += 1;
        }
      }
    }
    return {
      active: isStreaming,
      sourcesDone,
      sourcesTotal,
      warnings: raw.warnings,
    };
  }, [isStreaming, raw.providerStatuses, raw.warnings]);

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
