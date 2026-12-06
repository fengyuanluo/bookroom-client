import clsx from 'clsx';
import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { FaSearch } from 'react-icons/fa';
import { HiOutlineFolder } from 'react-icons/hi';
import { IoMdCloseCircle } from 'react-icons/io';
import {
  MdClose,
  MdExpandLess,
  MdExpandMore,
  MdMenuBook,
  MdOutlineCreateNewFolder,
  MdRefresh,
} from 'react-icons/md';
import { PiBooks } from 'react-icons/pi';

import BookCover from '@/components/BookCover';
import { useOptionalAuth } from '@/context/AuthContext';
import { useOptionalEnv } from '@/context/EnvContext';
import { useTranslation } from '@/hooks/useTranslation';
import {
  isSupportedServerFormat,
  listLibraryBooks,
  PRIMARY_SOURCE_ID,
  SERVER_CATALOG_PAGE_SIZE,
  serverBookToBook,
  type ServerBook,
  type ServerLibraryOrder,
  type ServerLibrarySort,
} from '@/services/bookroom/api';
import {
  getExploreCatalog,
  getExploreKinds,
  listExploreBooks,
  runExploreAction,
  type ExploreBooksQuery,
  type ExploreCatalogResponse,
  type ExploreFilterGroup,
  type ExploreFilterOption,
  type ExploreKind,
  type ExploreSource,
  type ExploreTarget,
} from '@/services/bookroom/exploreClient';
import { listExternalBooks } from '@/services/bookroom/externalClient';
import { setSearchBookRuntimeData, type AggregatedSearchWork } from '@/services/search/types';
import {
  computeWorkKey,
  createExternalBookFromCandidate,
  serverBookToCandidates,
} from '@/services/search/workGrouping';
import { useDeviceControlStore } from '@/store/deviceStore';
import { useLibraryStore } from '@/store/libraryStore';
import { useSearchSourceStore } from '@/store/searchSourceStore';
import { useSettingsStore } from '@/store/settingsStore';
import type { Book } from '@/types/book';
import { formatAuthors, formatBytes, formatTitle } from '@/utils/book';
import { eventDispatcher } from '@/utils/event';
import ExploreKindGrid, { isBrowsableExploreKind } from './ExploreKindGrid';

const CATALOG_FORMATS = ['EPUB', 'PDF', 'MOBI', 'AZW3', 'FB2', 'CBZ', 'TXT'] as const;

type SortOptionId = 'added:desc' | 'updated:desc' | 'title:asc' | 'author:asc';

const SORT_OPTIONS: ReadonlyArray<{
  id: SortOptionId;
  sort: ServerLibrarySort;
  order: ServerLibraryOrder;
}> = [
  { id: 'added:desc', sort: 'added', order: 'desc' },
  { id: 'updated:desc', sort: 'updated', order: 'desc' },
  { id: 'title:asc', sort: 'title', order: 'asc' },
  { id: 'author:asc', sort: 'author', order: 'asc' },
];

export interface ServerCatalogDialogProps {
  isOpen: boolean;
  /** True while another modal (e.g. GroupingModal or BookDetailModal) is stacked above this dialog. */
  suspended?: boolean;
  onClose: () => void;
  onAddToShelf: (book: Book) => void;
  onOpenBook: (book: Book) => void;
  onShowDetails?: (book: Book) => void;
}

function isPassthroughSubSource(
  catalog: ExploreCatalogResponse | null,
  subSource: ExploreSource | null,
): boolean {
  if (!catalog) return false;
  if (catalog.mode === 'passthrough') return true;
  return subSource?.kind === 'legado';
}

function normalizeServerBookFormat(item: ServerBook): ServerBook {
  const upper = item.format ? item.format.toUpperCase() : item.format;
  return upper === item.format ? item : { ...item, format: upper };
}

function extractValuesFromKinds(kinds: ExploreKind[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const kind of kinds) {
    const val = kind.value ?? kind.default;
    if (val !== undefined && (val !== '' || (kind.chars ?? []).includes(''))) {
      const key = kind.title || kind.id;
      if (key) out[key] = val;
    }
  }
  return out;
}

function pruneShadowedKindIds(
  values: Record<string, string>,
  kinds: ExploreKind[],
  authoritativeValues?: Record<string, string>,
): Record<string, string> {
  if (kinds.length === 0) return values;
  let next: Record<string, string> | null = null;
  for (const kind of kinds) {
    if (
      kind.title &&
      kind.id &&
      kind.id !== kind.title &&
      Object.hasOwn(values, kind.id) &&
      !(authoritativeValues && Object.hasOwn(authoritativeValues, kind.id))
    ) {
      if (!next) next = { ...values };
      delete next[kind.id];
    }
  }
  return next ?? values;
}

function splitSourceGroups(group?: string): string[] {
  if (!group) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of group.split(/[,;，；]/)) {
    const trimmed = part.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

const ServerCatalogDialog: React.FC<ServerCatalogDialogProps> = ({
  isOpen,
  suspended = false,
  onClose,
  onAddToShelf,
  onOpenBook,
  onShowDetails,
}) => {
  const _ = useTranslation();
  const translateRef = useRef(_);
  translateRef.current = _;
  const titleId = useId();
  const appService = useOptionalEnv()?.appService ?? null;
  const auth = useOptionalAuth();
  const user = auth?.user ?? null;
  // Subscribe to library changes so shelf badges update immediately after adding a book to a shelf.
  const libraryBooks = useLibraryStore((s) => s.library);
  const storeSources = useSearchSourceStore((s) => s.sources);
  const settingsSources = useSettingsStore((s) => s.settings?.searchSources);
  const enabledExternalSources = useMemo(() => {
    const raw = storeSources.length > 0 ? storeSources : (settingsSources ?? []);
    return raw.filter((s) => !s.deletedAt && s.enabled);
  }, [storeSources, settingsSources]);

  const [selectedSourceId, setSelectedSourceId] = useState<string>(() =>
    user ? PRIMARY_SOURCE_ID : (enabledExternalSources[0]?.id ?? PRIMARY_SOURCE_ID),
  );
  const selectedExternalSource = useMemo(
    () => enabledExternalSources.find((s) => s.id === selectedSourceId),
    [enabledExternalSources, selectedSourceId],
  );
  const isExternalSelected = selectedSourceId !== PRIMARY_SOURCE_ID && !!selectedExternalSource;

  useEffect(() => {
    if (selectedSourceId === PRIMARY_SOURCE_ID && !user && enabledExternalSources[0]) {
      setSelectedSourceId(enabledExternalSources[0].id);
    } else if (
      selectedSourceId !== PRIMARY_SOURCE_ID &&
      !enabledExternalSources.some((s) => s.id === selectedSourceId)
    ) {
      setSelectedSourceId(
        user ? PRIMARY_SOURCE_ID : (enabledExternalSources[0]?.id ?? PRIMARY_SOURCE_ID),
      );
    }
  }, [selectedSourceId, user, enabledExternalSources]);

  const activeTarget = useMemo<ExploreTarget>(() => {
    if (isExternalSelected && selectedExternalSource) {
      return { kind: 'external', source: selectedExternalSource };
    }
    return { kind: 'primary' };
  }, [isExternalSelected, selectedExternalSource]);

  // Classic / shared search & filter state
  const [queryInput, setQueryInput] = useState('');
  const [appliedQuery, setAppliedQuery] = useState('');
  const [sortId, setSortId] = useState<SortOptionId>('added:desc');
  const [formatFilter, setFormatFilter] = useState<string>('');

  // Unified explore catalog / sub-source / facet state
  const [exploreCatalog, setExploreCatalog] = useState<ExploreCatalogResponse | null>(null);
  const [catalogResolved, setCatalogResolved] = useState(false);
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [catalogReloadNonce, setCatalogReloadNonce] = useState(0);

  const [selectedGroup, setSelectedGroup] = useState('');
  const [sourceSearchInput, setSourceSearchInput] = useState('');
  const [activeSubSourceId, setActiveSubSourceId] = useState('');
  const [kindsBySource, setKindsBySource] = useState<Map<string, ExploreKind[]>>(() => new Map());
  const [kindValuesBySource, setKindValuesBySource] = useState<Map<string, Record<string, string>>>(
    () => new Map(),
  );
  const [pendingKindValuesBySource, setPendingKindValuesBySource] = useState<
    Map<string, Record<string, string>>
  >(() => new Map());
  const [kindsLoading, setKindsLoading] = useState(false);
  const [kindsError, setKindsError] = useState<string | null>(null);
  const [selectedKindId, setSelectedKindId] = useState<string | undefined>(undefined);
  const [busyActionKindId, setBusyActionKindId] = useState<string | null>(null);
  const [actionMessage, setActionMessage] = useState<string | null>(null);
  const [kindsExpanded, setKindsExpanded] = useState(true);
  const [activeFilters, setActiveFilters] = useState<Record<string, string>>({});

  // Books pagination state
  const [items, setItems] = useState<ServerBook[]>([]);
  const [synthByHash, setSynthByHash] = useState<Map<string, Book>>(() => new Map());
  const [total, setTotal] = useState(0);
  const [nextCursor, setNextCursor] = useState<string | undefined>(undefined);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null);
  const [booksReloadNonce, setBooksReloadNonce] = useState(0);

  const loadMoreControllerRef = useRef<AbortController | null>(null);
  const loadingMoreRef = useRef(false);
  const itemsRef = useRef<ServerBook[]>([]);
  const kindsControllerRef = useRef<AbortController | null>(null);
  const actionControllerRef = useRef<AbortController | null>(null);
  const booksEpochRef = useRef(0);
  const consecutiveEmptyPagesRef = useRef(0);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const loadMoreSentinelRef = useRef<HTMLDivElement>(null);

  const sortConfig = useMemo(
    () => SORT_OPTIONS.find((opt) => opt.id === sortId) ?? SORT_OPTIONS[0]!,
    [sortId],
  );

  // Debounce search input so typing doesn't fire a query on every keystroke.
  useEffect(() => {
    const trimmed = queryInput.trim();
    if (trimmed === appliedQuery) return;
    const timer = setTimeout(() => {
      setAppliedQuery(trimmed);
    }, 250);
    return () => clearTimeout(timer);
  }, [queryInput, appliedQuery]);

  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  // Close on Escape unless a child modal is stacked on top.
  useEffect(() => {
    if (!isOpen || suspended) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (event.isComposing || event.keyCode === 229) return;
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        onCloseRef.current();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, suspended]);

  // Intercept Android hardware/gesture Back key while this dialog is topmost.
  useEffect(() => {
    if (!isOpen || suspended || !appService?.isAndroidApp) return;
    const handleNativeKeyDown = (event: CustomEvent) => {
      if (event.detail?.keyName === 'Back') {
        onCloseRef.current();
        return true;
      }
      return false;
    };
    const { acquireBackKeyInterception, releaseBackKeyInterception } =
      useDeviceControlStore.getState();
    acquireBackKeyInterception();
    eventDispatcher.onSync('native-key-down', handleNativeKeyDown);
    return () => {
      releaseBackKeyInterception();
      eventDispatcher.offSync('native-key-down', handleNativeKeyDown);
    };
  }, [isOpen, suspended, appService?.isAndroidApp]);

  const buildExternalCatalogBook = useCallback(
    (item: ServerBook): Book => {
      const extSource = selectedExternalSource!;
      const candidates = serverBookToCandidates(item, {
        topSourceId: extSource.id,
        topSourceName: extSource.name,
        isPrimary: false,
        source: extSource,
      });
      const primaryCandidate = candidates[0]!;
      const book = createExternalBookFromCandidate(primaryCandidate, extSource, item);
      const work: AggregatedSearchWork = {
        workKey: computeWorkKey({
          title: item.title,
          authors: item.authors,
          hash: item.hash,
          isbn: item.isbn,
          language: item.language,
          seriesIndex: item.seriesIndex,
          topSourceId: extSource.id,
        }),
        displayBook: book,
        origin: 'external',
        primaryCandidate,
        candidates,
        formats: [...new Set(candidates.map((c) => c.format))],
        topSourceIds: [extSource.id],
        sourceCount: candidates.length,
        inPrimaryLibrary: false,
      };
      setSearchBookRuntimeData(book, {
        origin: 'external',
        work,
        candidate: primaryCandidate,
        externalCoverRef: primaryCandidate.hasCover
          ? {
              source: extSource,
              bookId: primaryCandidate.bookId,
              cacheKeyId: book.hash,
              coverPath: primaryCandidate.coverPath,
            }
          : undefined,
      });
      return book;
    },
    [selectedExternalSource],
  );

  // Step 1: Discover unified explore catalog whenever dialog opens or top-level source switches.
  useEffect(() => {
    if (!isOpen) return;

    loadMoreControllerRef.current?.abort();
    loadMoreControllerRef.current = null;
    loadingMoreRef.current = false;
    itemsRef.current = [];
    kindsControllerRef.current?.abort();
    kindsControllerRef.current = null;
    actionControllerRef.current?.abort();
    actionControllerRef.current = null;

    const controller = new AbortController();
    setExploreCatalog(null);
    setCatalogResolved(false);
    setCatalogLoading(true);
    setSelectedGroup('');
    setSourceSearchInput('');
    setActiveSubSourceId('');
    setKindsBySource(new Map());
    setKindValuesBySource(new Map());
    setPendingKindValuesBySource(new Map());
    setKindsLoading(false);
    setKindsError(null);
    setSelectedKindId(undefined);
    setBusyActionKindId(null);
    setActionMessage(null);
    setKindsExpanded(true);
    setActiveFilters({});
    setItems([]);
    setSynthByHash(new Map());
    setTotal(0);
    setNextCursor(undefined);
    setLoadingMore(false);
    setError(null);
    setLoadMoreError(null);

    void (async () => {
      try {
        const catalog = await getExploreCatalog(activeTarget, controller.signal);
        if (controller.signal.aborted) return;

        if (!catalog) {
          setExploreCatalog(null);
          setCatalogResolved(true);
          return;
        }

        const initialKinds = new Map<string, ExploreKind[]>();
        const initialValues = new Map<string, Record<string, string>>();
        for (const src of catalog.sources) {
          if (src.kinds && src.kinds.length > 0) {
            initialKinds.set(src.id, src.kinds);
            const vals = extractValuesFromKinds(src.kinds);
            if (Object.keys(vals).length > 0) {
              initialValues.set(src.id, vals);
            }
          }
        }

        const initialSource =
          catalog.mode === 'passthrough'
            ? (catalog.sources.find((s) => s.hasKinds) ?? catalog.sources[0] ?? null)
            : (catalog.sources.find((s) => s.kind === 'library') ?? catalog.sources[0] ?? null);

        let initialKindId: string | undefined;
        if (initialSource && isPassthroughSubSource(catalog, initialSource)) {
          const inlineKinds = initialKinds.get(initialSource.id);
          initialKindId = inlineKinds?.find(isBrowsableExploreKind)?.id;
        }

        setKindsBySource(initialKinds);
        setKindValuesBySource(initialValues);
        setActiveSubSourceId(initialSource?.id ?? '');
        setSelectedKindId(initialKindId);
        setExploreCatalog(catalog);
        setCatalogResolved(true);
      } catch (err) {
        if (controller.signal.aborted) return;
        setError(
          err instanceof Error && err.message
            ? err.message
            : translateRef.current('Unable to load BookRoom library.'),
        );
      } finally {
        if (!controller.signal.aborted) {
          setCatalogLoading(false);
        }
      }
    })();

    return () => {
      controller.abort();
    };
  }, [isOpen, activeTarget, catalogReloadNonce]);

  useEffect(() => {
    return () => {
      loadMoreControllerRef.current?.abort();
      kindsControllerRef.current?.abort();
      actionControllerRef.current?.abort();
    };
  }, []);

  const activeSubSource = useMemo<ExploreSource | null>(() => {
    if (!exploreCatalog || !activeSubSourceId) return null;
    return exploreCatalog.sources.find((s) => s.id === activeSubSourceId) ?? null;
  }, [exploreCatalog, activeSubSourceId]);

  const groupOptions = useMemo<ExploreFilterOption[]>(() => {
    if (!exploreCatalog) return [];
    const fromFilter = exploreCatalog.filters?.find(
      (f) => f.key === 'bookSourceGroup' || f.key === 'group',
    )?.options;
    if (fromFilter && fromFilter.length > 0) return fromFilter;
    const seen = new Set<string>();
    const derived: ExploreFilterOption[] = [];
    for (const src of exploreCatalog.sources) {
      for (const grp of splitSourceGroups(src.group)) {
        if (!seen.has(grp)) {
          seen.add(grp);
          derived.push({ value: grp, label: grp });
        }
      }
    }
    return derived;
  }, [exploreCatalog]);

  const filteredSubSources = useMemo(() => {
    if (!exploreCatalog) return [];
    const q = sourceSearchInput.trim().toLowerCase();
    return exploreCatalog.sources.filter((src) => {
      if (selectedGroup && !splitSourceGroups(src.group).includes(selectedGroup)) {
        return false;
      }
      if (!q) return true;
      return (
        src.name.toLowerCase().includes(q) ||
        (src.group?.toLowerCase().includes(q) ?? false) ||
        (src.description?.toLowerCase().includes(q) ?? false)
      );
    });
  }, [exploreCatalog, selectedGroup, sourceSearchInput]);

  const facetFilterGroups = useMemo<ExploreFilterGroup[]>(() => {
    if (!exploreCatalog?.filters) return [];
    return exploreCatalog.filters.filter((f) => f.key !== 'bookSourceGroup' && f.key !== 'group');
  }, [exploreCatalog]);

  const currentKinds = useMemo<ExploreKind[]>(() => {
    if (!activeSubSource) return [];
    return kindsBySource.get(activeSubSource.id) ?? activeSubSource.kinds ?? [];
  }, [activeSubSource, kindsBySource]);

  const currentKindValues = useMemo<Record<string, string> | undefined>(() => {
    if (!activeSubSource) return undefined;
    return kindValuesBySource.get(activeSubSource.id);
  }, [activeSubSource, kindValuesBySource]);

  const displayKindValues = useMemo<Record<string, string> | undefined>(() => {
    if (!activeSubSource) return undefined;
    const pending = pendingKindValuesBySource.get(activeSubSource.id);
    if (!pending) return currentKindValues;
    return { ...(currentKindValues ?? {}), ...pending };
  }, [activeSubSource, currentKindValues, pendingKindValuesBySource]);

  const isPassthroughActive = isPassthroughSubSource(exploreCatalog, activeSubSource);

  const fetchKindsForSubSource = useCallback(
    async (subSource: ExploreSource, refresh = false) => {
      kindsControllerRef.current?.abort();
      const controller = new AbortController();
      kindsControllerRef.current = controller;
      setKindsLoading(true);
      setKindsError(null);

      try {
        const resp = await getExploreKinds(activeTarget, subSource.id, {
          refresh,
          signal: controller.signal,
        });
        if (controller.signal.aborted) return;

        const nextKinds = resp?.kinds ?? [];
        setKindsBySource((prev) => {
          const next = new Map(prev);
          next.set(subSource.id, nextKinds);
          return next;
        });
        if (resp?.values || nextKinds.length > 0) {
          setKindValuesBySource((prev) => {
            const next = new Map(prev);
            const merged = pruneShadowedKindIds(
              {
                ...extractValuesFromKinds(nextKinds),
                ...(prev.get(subSource.id) ?? {}),
                ...(resp?.values ?? {}),
              },
              nextKinds,
              resp?.values,
            );
            next.set(subSource.id, merged);
            return next;
          });
        }
        if (isPassthroughSubSource(exploreCatalog, subSource)) {
          setSelectedKindId((prevKindId) => {
            if (
              prevKindId &&
              nextKinds.some((k) => k.id === prevKindId && isBrowsableExploreKind(k))
            ) {
              return prevKindId;
            }
            return nextKinds.find(isBrowsableExploreKind)?.id;
          });
        }
      } catch (err) {
        if (controller.signal.aborted) return;
        setKindsError(
          err instanceof Error && err.message
            ? err.message
            : translateRef.current('Failed to load explore categories.'),
        );
      } finally {
        if (kindsControllerRef.current === controller) {
          kindsControllerRef.current = null;
          setKindsLoading(false);
        }
      }
    },
    [activeTarget, exploreCatalog],
  );

  // Lazy-fetch kinds when selecting a sub-source with hasKinds=true and no cached kinds yet.
  useEffect(() => {
    if (!isOpen || !catalogResolved || !exploreCatalog || !activeSubSource) return;
    if (!activeSubSource.hasKinds) return;
    if (kindsBySource.has(activeSubSource.id)) return;

    void fetchKindsForSubSource(activeSubSource, false);
  }, [
    isOpen,
    catalogResolved,
    exploreCatalog,
    activeSubSource,
    kindsBySource,
    fetchKindsForSubSource,
  ]);

  const handleSelectSubSource = useCallback(
    (nextSourceId: string) => {
      if (!exploreCatalog || nextSourceId === activeSubSourceId) return;
      loadMoreControllerRef.current?.abort();
      loadMoreControllerRef.current = null;
      loadingMoreRef.current = false;
      itemsRef.current = [];
      kindsControllerRef.current?.abort();
      kindsControllerRef.current = null;
      actionControllerRef.current?.abort();
      actionControllerRef.current = null;

      const targetSubSource = exploreCatalog.sources.find((s) => s.id === nextSourceId) ?? null;
      setActiveSubSourceId(nextSourceId);
      setBusyActionKindId(null);
      setActiveFilters({});
      setPendingKindValuesBySource(new Map());
      setKindsError(null);
      setKindsLoading(false);
      setActionMessage(null);
      setKindsExpanded(true);
      setItems([]);
      setSynthByHash(new Map());
      setTotal(0);
      setNextCursor(undefined);
      setLoadingMore(false);
      setError(null);
      setLoadMoreError(null);

      if (targetSubSource && isPassthroughSubSource(exploreCatalog, targetSubSource)) {
        const cachedKinds = kindsBySource.get(nextSourceId) ?? targetSubSource.kinds ?? [];
        setSelectedKindId(cachedKinds.find(isBrowsableExploreKind)?.id);
      } else {
        setSelectedKindId(undefined);
      }
    },
    [exploreCatalog, activeSubSourceId, kindsBySource],
  );

  const handleSelectGroup = useCallback(
    (nextGroup: string) => {
      setSelectedGroup(nextGroup);
      if (!exploreCatalog) return;
      const q = sourceSearchInput.trim().toLowerCase();
      const matching = exploreCatalog.sources.filter((src) => {
        if (nextGroup && !splitSourceGroups(src.group).includes(nextGroup)) return false;
        if (!q) return true;
        return (
          src.name.toLowerCase().includes(q) ||
          (src.group?.toLowerCase().includes(q) ?? false) ||
          (src.description?.toLowerCase().includes(q) ?? false)
        );
      });
      if (matching.length > 0 && !matching.some((s) => s.id === activeSubSourceId)) {
        handleSelectSubSource(matching[0]!.id);
      }
    },
    [exploreCatalog, sourceSearchInput, activeSubSourceId, handleSelectSubSource],
  );

  const handleSelectUrlKind = useCallback(
    (kind: ExploreKind) => {
      setActionMessage(null);
      setLoadMoreError(null);

      if (!isPassthroughActive) {
        const togglingOff = selectedKindId === kind.id;
        const prevChip =
          selectedKindId && selectedKindId !== 'all'
            ? currentKinds.find((k) => k.id === selectedKindId)
            : undefined;

        setActiveFilters((prevFilters) => {
          const nextFilters = { ...prevFilters };
          if (kind.id === 'all' && !togglingOff) {
            for (const chip of currentKinds) {
              if (
                chip.filterKey &&
                chip.filterValue !== undefined &&
                nextFilters[chip.filterKey] === chip.filterValue
              ) {
                delete nextFilters[chip.filterKey];
              }
            }
            return nextFilters;
          }
          if (
            prevChip?.filterKey &&
            prevChip.filterValue !== undefined &&
            nextFilters[prevChip.filterKey] === prevChip.filterValue
          ) {
            delete nextFilters[prevChip.filterKey];
          }
          if (!togglingOff && kind.filterKey && kind.filterValue !== undefined) {
            nextFilters[kind.filterKey] = kind.filterValue;
          }
          return nextFilters;
        });
        setSelectedKindId(togglingOff ? undefined : kind.id);
        return;
      }

      if (selectedKindId === kind.id) {
        setBooksReloadNonce((n) => n + 1);
      } else {
        setSelectedKindId(kind.id);
      }
    },
    [isPassthroughActive, selectedKindId, currentKinds],
  );

  const handleRunExploreAction = useCallback(
    async (kind: ExploreKind, newValue?: string) => {
      if (!activeSubSource) return;
      actionControllerRef.current?.abort();
      const controller = new AbortController();
      actionControllerRef.current = controller;

      const targetSourceId = activeSubSource.id;
      const prevCommitted = kindValuesBySource.get(targetSourceId) ?? {};
      const nextValues = { ...prevCommitted };
      if (newValue !== undefined) {
        const key = kind.title || kind.id;
        if (key) nextValues[key] = newValue;
      }
      // Stage optimistic control values for the UI without triggering GET /explore/books
      // until POST /action resolves and commits server-updated InfoMap values.
      setPendingKindValuesBySource((prev) => {
        const next = new Map(prev);
        next.set(targetSourceId, nextValues);
        return next;
      });
      setBusyActionKindId(kind.id);
      setActionMessage(null);

      try {
        const resp = await runExploreAction(
          activeTarget,
          targetSourceId,
          {
            kindId: kind.id,
            title: kind.title,
            value: newValue,
            values: nextValues,
          },
          controller.signal,
        );
        if (controller.signal.aborted) return;

        setPendingKindValuesBySource((prev) => {
          if (!prev.has(targetSourceId)) return prev;
          const next = new Map(prev);
          next.delete(targetSourceId);
          return next;
        });

        const nextKindsForPruning = resp?.kinds?.length ? resp.kinds : currentKinds;
        if (resp?.values || newValue !== undefined) {
          setKindValuesBySource((prev) => {
            const next = new Map(prev);
            const merged = pruneShadowedKindIds(
              { ...nextValues, ...(resp?.values ?? {}) },
              nextKindsForPruning,
              resp?.values,
            );
            next.set(targetSourceId, merged);
            return next;
          });
        }
        if (resp) {
          if (resp.kinds && resp.kinds.length > 0) {
            setKindsBySource((prev) => {
              const next = new Map(prev);
              next.set(targetSourceId, resp.kinds!);
              return next;
            });
          } else if (resp.refreshed) {
            void fetchKindsForSubSource(activeSubSource, true);
          }
          if (resp.message) {
            setActionMessage(resp.message);
          }
        }
        setBooksReloadNonce((n) => n + 1);
      } catch (err) {
        if (!controller.signal.aborted) {
          setPendingKindValuesBySource((prev) => {
            if (!prev.has(targetSourceId)) return prev;
            const next = new Map(prev);
            next.delete(targetSourceId);
            return next;
          });
          setActionMessage(err instanceof Error && err.message ? err.message : _('Error'));
        }
      } finally {
        if (actionControllerRef.current === controller) {
          actionControllerRef.current = null;
          setBusyActionKindId(null);
        }
      }
    },
    [activeSubSource, activeTarget, currentKinds, kindValuesBySource, fetchKindsForSubSource, _],
  );

  // Build unified query params for either /api/v1/explore/books or legacy fallback.
  const buildUnifiedBooksQuery = useCallback(
    (cursor?: string): ExploreBooksQuery => {
      const filterMap: Record<string, string> = {};
      for (const [key, val] of Object.entries(activeFilters)) {
        if (
          val !== '' &&
          key !== 'format' &&
          key !== 'workType' &&
          key !== 'tag' &&
          key !== 'sort' &&
          key !== 'order'
        ) {
          filterMap[key] = val;
        }
      }

      const hasCatalogSort = facetFilterGroups.some((g) => g.key === 'sort');
      let resolvedSort: string | undefined = isPassthroughActive ? undefined : sortConfig.sort;
      let resolvedOrder: string | undefined = isPassthroughActive ? undefined : sortConfig.order;
      if (hasCatalogSort && !isPassthroughActive) {
        const rawSort = activeFilters['sort'];
        if (rawSort) {
          filterMap['sort'] = rawSort;
          if (rawSort.includes(':')) {
            const [sPart, oPart] = rawSort.split(':');
            resolvedSort = sPart || undefined;
            resolvedOrder = oPart || undefined;
          } else {
            resolvedSort = rawSort;
            resolvedOrder =
              activeFilters['order'] ||
              (rawSort === 'title' || rawSort === 'author' ? 'asc' : undefined);
          }
        } else {
          resolvedSort = undefined;
          resolvedOrder = undefined;
        }
      }
      if (!isPassthroughActive && activeFilters['order']) {
        filterMap['order'] = activeFilters['order'];
        resolvedOrder = activeFilters['order'];
      }

      const activeKind = selectedKindId
        ? currentKinds.find((k) => k.id === selectedKindId)
        : undefined;
      const shelfChipVal = selectedKindId?.startsWith('shelf:')
        ? activeKind?.filterKey === 'shelf' && activeKind.filterValue !== undefined
          ? activeKind.filterValue
          : selectedKindId.slice('shelf:'.length)
        : undefined;
      const isShelfExploreChip = Boolean(
        selectedKindId?.startsWith('shelf:') &&
          (!activeFilters['shelf'] || activeFilters['shelf'] === shelfChipVal),
      );
      if (isShelfExploreChip) {
        delete filterMap['shelf'];
      }

      const resolvedFormat = activeFilters['format'] || formatFilter || undefined;
      return {
        sourceId: activeSubSource?.id,
        kindId: selectedKindId,
        q: appliedQuery || undefined,
        cursor,
        limit: SERVER_CATALOG_PAGE_SIZE,
        shelf: isShelfExploreChip ? undefined : activeFilters['shelf'] || undefined,
        recursive: isShelfExploreChip && shelfChipVal ? true : undefined,
        status: activeFilters['status'] || undefined,
        format: resolvedFormat,
        workType: activeFilters['workType'] || undefined,
        tag: activeFilters['tag'] || undefined,
        sort: resolvedSort,
        order: resolvedOrder,
        filters: Object.keys(filterMap).length > 0 ? filterMap : undefined,
        values: currentKindValues,
      };
    },
    [
      activeFilters,
      facetFilterGroups,
      isPassthroughActive,
      sortConfig,
      formatFilter,
      activeSubSource,
      selectedKindId,
      currentKinds,
      appliedQuery,
      currentKindValues,
    ],
  );

  const fetchBooksPage = useCallback(
    async (cursor: string | undefined, signal: AbortSignal) => {
      const legacyArgs = {
        q: appliedQuery || undefined,
        format: activeFilters['format'] || formatFilter || undefined,
        sort: sortConfig.sort,
        order: sortConfig.order,
        cursor,
        limit: SERVER_CATALOG_PAGE_SIZE,
        signal,
      };

      if (exploreCatalog) {
        const explorePage = await listExploreBooks(
          activeTarget,
          buildUnifiedBooksQuery(cursor),
          signal,
        );
        if (explorePage) return explorePage;
      }

      return isExternalSelected
        ? await listExternalBooks(selectedExternalSource!, legacyArgs)
        : await listLibraryBooks(legacyArgs);
    },
    [
      appliedQuery,
      activeFilters,
      formatFilter,
      sortConfig,
      exploreCatalog,
      activeTarget,
      buildUnifiedBooksQuery,
      isExternalSelected,
      selectedExternalSource,
    ],
  );

  // Determine whether current sub-source requires waiting for kinds or selecting a URL kind.
  const waitingForKinds = Boolean(
    exploreCatalog && activeSubSource?.hasKinds && !kindsBySource.has(activeSubSource.id),
  );
  const missingPassthroughKind = Boolean(
    exploreCatalog &&
      isPassthroughActive &&
      activeSubSource?.hasKinds &&
      !waitingForKinds &&
      !selectedKindId,
  );

  // Fetch page 1 whenever catalog settles or filters/sort/search/kind change.
  useEffect(() => {
    if (!isOpen || !catalogResolved) return;
    if (waitingForKinds || kindsLoading) return;

    if (missingPassthroughKind) {
      loadMoreControllerRef.current?.abort();
      loadMoreControllerRef.current = null;
      loadingMoreRef.current = false;
      itemsRef.current = [];
      setItems([]);
      setSynthByHash(new Map());
      setTotal(0);
      setNextCursor(undefined);
      setLoading(false);
      setLoadingMore(false);
      setError(kindsError);
      setLoadMoreError(null);
      return;
    }

    loadMoreControllerRef.current?.abort();
    loadMoreControllerRef.current = null;
    loadingMoreRef.current = false;
    setLoadingMore(false);
    setLoadMoreError(null);
    consecutiveEmptyPagesRef.current = 0;

    const epoch = ++booksEpochRef.current;
    const controller = new AbortController();
    setLoading(true);
    setError(null);

    void (async () => {
      try {
        const page = await fetchBooksPage(undefined, controller.signal);
        if (controller.signal.aborted || booksEpochRef.current !== epoch) return;
        if (!page) {
          itemsRef.current = [];
          setItems([]);
          setSynthByHash(new Map());
          setTotal(0);
          setNextCursor(undefined);
          setError(translateRef.current('Unable to connect to BookRoom library.'));
          return;
        }
        const supported = page.items
          .map(normalizeServerBookFormat)
          .filter((item) => isSupportedServerFormat(item.format));
        const nextSynth = new Map<string, Book>();
        for (const item of supported) {
          nextSynth.set(
            item.hash,
            isExternalSelected ? buildExternalCatalogBook(item) : serverBookToBook(item),
          );
        }
        itemsRef.current = supported;
        setItems(supported);
        setSynthByHash(nextSynth);
        setTotal(page.total);
        setNextCursor(page.nextCursor);
      } catch (err) {
        if (controller.signal.aborted || booksEpochRef.current !== epoch) return;
        setError(
          err instanceof Error && err.message
            ? err.message
            : translateRef.current('Unable to load BookRoom library.'),
        );
      } finally {
        if (!controller.signal.aborted && booksEpochRef.current === epoch) {
          setLoading(false);
        }
      }
    })();

    return () => {
      controller.abort();
    };
  }, [
    isOpen,
    catalogResolved,
    waitingForKinds,
    kindsLoading,
    kindsError,
    missingPassthroughKind,
    fetchBooksPage,
    booksReloadNonce,
    isExternalSelected,
    buildExternalCatalogBook,
  ]);

  const handleLoadMore = useCallback(() => {
    if (!nextCursor || loadingMoreRef.current || loadingMore || loading || catalogLoading) return;
    loadingMoreRef.current = true;
    loadMoreControllerRef.current?.abort();
    const controller = new AbortController();
    loadMoreControllerRef.current = controller;
    const epoch = booksEpochRef.current;
    setLoadingMore(true);
    setLoadMoreError(null);
    const sentCursor = nextCursor;

    void (async () => {
      try {
        const page = await fetchBooksPage(sentCursor, controller.signal);
        if (controller.signal.aborted || booksEpochRef.current !== epoch) return;
        if (!page) {
          setLoadMoreError(translateRef.current('Unable to load more books.'));
          return;
        }
        const supported = page.items
          .map(normalizeServerBookFormat)
          .filter((item) => isSupportedServerFormat(item.format));

        const prevItems = itemsRef.current;
        const seen = new Set(prevItems.map((item) => item.hash));
        const newItems: ServerBook[] = [];
        for (const item of supported) {
          if (!seen.has(item.hash)) {
            seen.add(item.hash);
            newItems.push(item);
          }
        }
        const addedCount = newItems.length;
        const mergedItems = addedCount > 0 ? [...prevItems, ...newItems] : prevItems;
        itemsRef.current = mergedItems;
        setItems(mergedItems);
        setSynthByHash((prev) => {
          const next = new Map(prev);
          for (const item of supported) {
            if (!next.has(item.hash)) {
              next.set(
                item.hash,
                isExternalSelected ? buildExternalCatalogBook(item) : serverBookToBook(item),
              );
            }
          }
          return next;
        });
        setTotal((prevTotal) => Math.max(prevTotal, mergedItems.length, page.total));

        if (addedCount === 0) {
          consecutiveEmptyPagesRef.current += 1;
        } else {
          consecutiveEmptyPagesRef.current = 0;
        }
        const shouldStop =
          !page.nextCursor ||
          page.nextCursor === sentCursor ||
          consecutiveEmptyPagesRef.current >= 2;
        setNextCursor(shouldStop ? undefined : page.nextCursor);
      } catch (err) {
        if (!controller.signal.aborted && booksEpochRef.current === epoch) {
          setLoadMoreError(
            err instanceof Error && err.message
              ? err.message
              : translateRef.current('Unable to load more books.'),
          );
        }
      } finally {
        if (loadMoreControllerRef.current === controller) {
          loadMoreControllerRef.current = null;
          loadingMoreRef.current = false;
          setLoadingMore(false);
        }
      }
    })();
  }, [
    nextCursor,
    loadingMore,
    loading,
    catalogLoading,
    fetchBooksPage,
    isExternalSelected,
    buildExternalCatalogBook,
  ]);

  // Trigger 1: IntersectionObserver sentinel (`rootMargin: '400px 0px'`).
  useEffect(() => {
    if (
      !isOpen ||
      !nextCursor ||
      loadingMore ||
      loading ||
      catalogLoading ||
      error ||
      loadMoreError ||
      typeof IntersectionObserver === 'undefined'
    ) {
      return;
    }
    const root = scrollContainerRef.current;
    const sentinel = loadMoreSentinelRef.current;
    if (!root || !sentinel) return;

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          handleLoadMore();
        }
      },
      { root, rootMargin: '400px 0px' },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [
    isOpen,
    nextCursor,
    loadingMore,
    loading,
    catalogLoading,
    error,
    loadMoreError,
    handleLoadMore,
  ]);

  // Trigger 2: Post-render viewport-fill check when short pages don't fill the scroll container yet.
  useEffect(() => {
    if (
      !isOpen ||
      !nextCursor ||
      loadingMore ||
      loading ||
      catalogLoading ||
      error ||
      loadMoreError
    ) {
      return;
    }
    const root = scrollContainerRef.current;
    if (!root) return;
    if (root.clientHeight > 0 && root.scrollHeight <= root.clientHeight + 120) {
      handleLoadMore();
    }
  }, [
    isOpen,
    nextCursor,
    loadingMore,
    loading,
    catalogLoading,
    error,
    loadMoreError,
    items.length,
    handleLoadMore,
  ]);

  const resolvedRows = useMemo(() => {
    const store = useLibraryStore.getState();
    const useStoreIndex = store.library === libraryBooks;
    const localMap = useStoreIndex ? null : new Map(libraryBooks.map((b) => [b.hash, b]));

    return items.map((item) => {
      if (isExternalSelected) {
        const book = synthByHash.get(item.hash) ?? buildExternalCatalogBook(item);
        return { item, book, shelfName: undefined };
      }
      const local = localMap ? localMap.get(item.hash) : store.getBookByHash(item.hash);
      const liveLocal = local && !local.deletedAt ? local : undefined;
      const book = liveLocal ?? synthByHash.get(item.hash) ?? serverBookToBook(item);
      const shelfName = liveLocal ? liveLocal.groupName : item.state?.shelf;
      return { item, book, shelfName: shelfName || undefined };
    });
  }, [items, synthByHash, libraryBooks, isExternalSelected, buildExternalCatalogBook]);

  const sortLabel = (id: SortOptionId): string => {
    switch (id) {
      case 'added:desc':
        return _('Recently Added');
      case 'updated:desc':
        return _('Recently Updated');
      case 'title:asc':
        return _('Title');
      case 'author:asc':
        return _('Author');
    }
  };

  if (!isOpen) return null;

  const hasFilters = Boolean(
    appliedQuery ||
      formatFilter ||
      Object.values(activeFilters).some((v) => v !== '') ||
      (!isPassthroughActive && selectedKindId),
  );
  const showFallbackSort =
    !exploreCatalog || (!isPassthroughActive && !facetFilterGroups.some((g) => g.key === 'sort'));
  const showFallbackFormat =
    !exploreCatalog || (!isPassthroughActive && !facetFilterGroups.some((g) => g.key === 'format'));
  const showSubSourcePicker = Boolean(
    exploreCatalog && (exploreCatalog.mode === 'passthrough' || exploreCatalog.sources.length > 1),
  );
  const showFacetBar = Boolean(
    exploreCatalog && facetFilterGroups.length > 0 && !isPassthroughActive,
  );
  const showKindsSection = Boolean(
    exploreCatalog && activeSubSource && (activeSubSource.hasKinds || currentKinds.length > 0),
  );

  const handleClearFilters = () => {
    setQueryInput('');
    setAppliedQuery('');
    setFormatFilter('');
    setActiveFilters({});
    if (!isPassthroughActive) {
      setSelectedKindId(undefined);
    }
  };

  return (
    <div
      className='fixed inset-0 z-40 flex items-center justify-center bg-black/45 p-2 sm:p-4'
      onClick={(event) => {
        if (event.target === event.currentTarget && !suspended) onClose();
      }}
    >
      <div
        role='dialog'
        aria-modal='true'
        aria-labelledby={titleId}
        className={clsx(
          'eink-bordered border-base-300 bg-base-100 text-base-content',
          'flex max-h-[92dvh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl border shadow-2xl sm:max-h-[88dvh]',
        )}
      >
        {/* Header */}
        <div className='border-base-300 flex shrink-0 items-center justify-between gap-3 border-b px-4 py-3 sm:px-5'>
          <div className='flex min-w-0 items-center gap-2.5'>
            <PiBooks aria-hidden='true' className='text-base-content/75 h-5 w-5 shrink-0' />
            <h2 id={titleId} className='truncate text-base font-semibold sm:text-lg'>
              {isExternalSelected && selectedExternalSource
                ? selectedExternalSource.name
                : _('BookRoom Library')}
            </h2>
            {!loading && !catalogLoading && !error && (
              <span className='badge badge-ghost text-base-content/70 shrink-0 text-xs tabular-nums'>
                {_('{{count}} book(s)', { count: Math.max(total, resolvedRows.length) })}
              </span>
            )}
          </div>
          <button
            type='button'
            onClick={onClose}
            aria-label={_('Close')}
            title={_('Close')}
            className='btn btn-ghost btn-circle h-9 min-h-9 w-9 p-0'
          >
            <MdClose aria-hidden='true' className='h-5 w-5' />
          </button>
        </div>

        {/* Filter & Search Toolbar */}
        <div className='border-base-300/70 bg-base-200/40 flex max-h-[50dvh] shrink-0 flex-col gap-2 overflow-y-auto border-b px-4 py-2.5 sm:max-h-none sm:overflow-visible sm:px-5 sm:py-3'>
          <div className='flex flex-wrap items-center gap-2'>
            {enabledExternalSources.length > 0 && (
              <select
                aria-label={_('Browse source')}
                value={selectedSourceId}
                onChange={(e) => setSelectedSourceId(e.target.value)}
                className='select select-bordered select-sm bg-base-100 h-9 min-w-0 max-w-full rounded-lg text-xs sm:max-w-[14rem] sm:text-sm'
              >
                {user && <option value={PRIMARY_SOURCE_ID}>{_('Main Library')}</option>}
                {enabledExternalSources.map((src) => (
                  <option key={src.id} value={src.id}>
                    {src.name}
                  </option>
                ))}
              </select>
            )}
            <div className='relative flex min-w-[8rem] flex-1 items-center sm:min-w-[12rem]'>
              <FaSearch
                aria-hidden='true'
                className='text-base-content/45 pointer-events-none absolute start-3 h-3.5 w-3.5'
              />
              <input
                ref={searchInputRef}
                type='text'
                value={queryInput}
                onChange={(e) => setQueryInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing) return;
                  if (e.key === 'Enter') {
                    setAppliedQuery(queryInput.trim());
                    if (
                      appService?.isMobileApp ||
                      (typeof window !== 'undefined' && window.innerWidth < 640)
                    ) {
                      searchInputRef.current?.blur();
                    }
                  }
                }}
                placeholder={_('Search title, author, or series…')}
                aria-label={_('Search BookRoom Library')}
                spellCheck='false'
                className='input input-bordered input-sm bg-base-100 h-9 w-full rounded-lg ps-9 pe-8 text-sm'
              />
              {queryInput && (
                <button
                  type='button'
                  aria-label={_('Clear Search')}
                  onClick={() => {
                    setQueryInput('');
                    setAppliedQuery('');
                    searchInputRef.current?.focus();
                  }}
                  className='text-base-content/45 hover:text-base-content/75 absolute end-2 flex h-6 w-6 items-center justify-center'
                >
                  <IoMdCloseCircle aria-hidden='true' className='h-4 w-4' />
                </button>
              )}
            </div>

            {showFallbackSort && (
              <select
                aria-label={_('Sort by')}
                value={sortId}
                onChange={(e) => setSortId(e.target.value as SortOptionId)}
                className='select select-bordered select-sm bg-base-100 h-9 min-w-0 max-w-full rounded-lg text-xs sm:text-sm'
              >
                {SORT_OPTIONS.map((opt) => (
                  <option key={opt.id} value={opt.id}>
                    {sortLabel(opt.id)}
                  </option>
                ))}
              </select>
            )}

            {showFallbackFormat && (
              <select
                aria-label={_('Filter by format')}
                value={formatFilter}
                onChange={(e) => setFormatFilter(e.target.value)}
                className='select select-bordered select-sm bg-base-100 h-9 min-w-0 max-w-full rounded-lg text-xs sm:text-sm'
              >
                <option value=''>{_('All Formats')}</option>
                {CATALOG_FORMATS.map((fmt) => (
                  <option key={fmt} value={fmt}>
                    {fmt}
                  </option>
                ))}
              </select>
            )}
          </div>

          {/* Structured Facet Filters from ExploreCatalog (Library / Hybrid Mode) */}
          {showFacetBar && (
            <div className='flex flex-wrap items-center gap-2'>
              {facetFilterGroups.map((group) => {
                const hasEmptyOpt = group.options.some((o) => o.value === '');
                const selectedVal = activeFilters[group.key] ?? '';
                return (
                  <select
                    key={group.key}
                    aria-label={group.label}
                    value={selectedVal}
                    onChange={(e) => {
                      const nextVal = e.target.value;
                      setActiveFilters((prev) => {
                        const next = { ...prev };
                        if (nextVal === '') {
                          delete next[group.key];
                        } else {
                          next[group.key] = nextVal;
                        }
                        return next;
                      });
                      if (selectedKindId) {
                        const activeKind = currentKinds.find((k) => k.id === selectedKindId);
                        if (activeKind?.filterKey === group.key) {
                          setSelectedKindId(undefined);
                        }
                      }
                    }}
                    className='select select-bordered select-sm eink-bordered bg-base-100 h-8 min-h-8 min-w-0 max-w-full rounded-lg text-xs'
                  >
                    {!hasEmptyOpt && (
                      <option value=''>
                        {group.key === 'format' ? _('All Formats') : group.label}
                      </option>
                    )}
                    {group.options.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.count != null ? `${opt.label} (${opt.count})` : opt.label}
                      </option>
                    ))}
                  </select>
                );
              })}
            </div>
          )}

          {/* Pass-Through / Multi-Source Group Chips + Sub-Source Picker */}
          {showSubSourcePicker && exploreCatalog && (
            <div className='flex flex-col gap-2 pt-0.5'>
              {groupOptions.length > 0 && (
                <div className='no-scrollbar flex items-center gap-1.5 overflow-x-auto pb-0.5'>
                  <button
                    type='button'
                    onClick={() => handleSelectGroup('')}
                    aria-pressed={selectedGroup === ''}
                    className={clsx(
                      'shrink-0 whitespace-nowrap rounded-full border px-2.5 py-1 text-xs font-medium transition-colors',
                      selectedGroup === ''
                        ? 'border-primary not-eink:bg-primary not-eink:text-primary-content eink-contrast'
                        : 'eink-bordered border-base-300 bg-base-100 hover:bg-base-200 text-base-content',
                    )}
                  >
                    {_('All')}
                  </button>
                  {groupOptions.map((grp) => {
                    const isActive = selectedGroup === grp.value;
                    return (
                      <button
                        key={grp.value}
                        type='button'
                        onClick={() => handleSelectGroup(grp.value)}
                        aria-pressed={isActive}
                        className={clsx(
                          'shrink-0 whitespace-nowrap rounded-full border px-2.5 py-1 text-xs font-medium transition-colors',
                          isActive
                            ? 'border-primary not-eink:bg-primary not-eink:text-primary-content eink-contrast'
                            : 'eink-bordered border-base-300 bg-base-100 hover:bg-base-200 text-base-content',
                        )}
                      >
                        {grp.count != null ? `${grp.label} (${grp.count})` : grp.label}
                      </button>
                    );
                  })}
                </div>
              )}

              <div className='flex flex-wrap items-center gap-2'>
                <input
                  type='text'
                  value={sourceSearchInput}
                  onChange={(e) => setSourceSearchInput(e.target.value)}
                  placeholder={_('Filter sources…')}
                  aria-label={_('Filter sources…')}
                  spellCheck='false'
                  className='input input-bordered input-sm eink-bordered bg-base-100 h-8 min-h-8 w-32 min-w-0 shrink-0 rounded-lg text-xs sm:w-44'
                />
                <select
                  aria-label={_('Explore source')}
                  value={activeSubSourceId}
                  onChange={(e) => handleSelectSubSource(e.target.value)}
                  className='select select-bordered select-sm eink-bordered bg-base-100 h-8 min-h-8 w-full min-w-0 max-w-full flex-1 rounded-lg text-xs sm:w-auto sm:min-w-[10rem] sm:max-w-xs'
                >
                  {filteredSubSources.map((src) => (
                    <option key={src.id} value={src.id}>
                      {src.group ? `${src.name} (${src.group})` : src.name}
                    </option>
                  ))}
                  {activeSubSource &&
                    !filteredSubSources.some((s) => s.id === activeSubSource.id) && (
                      <option value={activeSubSource.id}>{activeSubSource.name}</option>
                    )}
                </select>

                {activeSubSource?.hasKinds && (
                  <button
                    type='button'
                    onClick={() => void fetchKindsForSubSource(activeSubSource, true)}
                    disabled={kindsLoading}
                    aria-label={_('Refresh')}
                    title={_('Refresh')}
                    className='btn btn-ghost btn-sm eink-bordered border-base-300 h-8 min-h-8 gap-1 rounded-lg border px-2 text-xs'
                  >
                    <MdRefresh
                      aria-hidden='true'
                      className={clsx('h-4 w-4', kindsLoading && 'animate-spin')}
                    />
                    <span className='hidden sm:inline'>{_('Refresh')}</span>
                  </button>
                )}

                {showKindsSection && (
                  <button
                    type='button'
                    onClick={() => setKindsExpanded((v) => !v)}
                    aria-expanded={kindsExpanded}
                    className='btn btn-ghost btn-sm eink-bordered border-base-300 h-8 min-h-8 gap-1 rounded-lg border px-2 text-xs'
                  >
                    <span>{kindsExpanded ? _('Hide categories') : _('Show categories')}</span>
                    {kindsExpanded ? (
                      <MdExpandLess aria-hidden='true' className='h-4 w-4' />
                    ) : (
                      <MdExpandMore aria-hidden='true' className='h-4 w-4' />
                    )}
                  </button>
                )}
              </div>
            </div>
          )}

          {/* ExploreKindGrid Panel (Quick Chips in Library Mode or Full Legado-E/MD3 Controls in Pass-Through Mode) */}
          {showKindsSection && kindsExpanded && (
            <div className='border-base-300/60 bg-base-100/70 max-h-[28dvh] overflow-y-auto rounded-xl border p-2 sm:max-h-52'>
              {kindsLoading && currentKinds.length === 0 ? (
                <div className='text-base-content/65 flex items-center justify-center gap-2 py-3 text-xs'>
                  <span className='loading loading-spinner loading-xs' aria-hidden='true' />
                  <span>{_('Loading…')}</span>
                </div>
              ) : kindsError && currentKinds.length === 0 ? (
                <div className='flex items-center justify-between gap-2 px-1 py-1.5 text-xs'>
                  <span className='text-error truncate'>{kindsError}</span>
                  {activeSubSource && (
                    <button
                      type='button'
                      onClick={() => void fetchKindsForSubSource(activeSubSource, true)}
                      className='btn btn-outline btn-xs shrink-0 rounded-lg'
                    >
                      {_('Retry')}
                    </button>
                  )}
                </div>
              ) : currentKinds.length === 0 ? (
                <p className='text-base-content/60 py-2 text-center text-xs'>
                  {_('No explore categories available.')}
                </p>
              ) : (
                <ExploreKindGrid
                  kinds={currentKinds}
                  selectedKindId={selectedKindId}
                  values={displayKindValues}
                  busyKindId={busyActionKindId}
                  onSelectUrlKind={handleSelectUrlKind}
                  onRunAction={handleRunExploreAction}
                />
              )}
              {actionMessage && (
                <p role='status' className='text-base-content/70 mt-1.5 px-1 text-xs'>
                  {actionMessage}
                </p>
              )}
            </div>
          )}
        </div>

        {/* Content */}
        <div ref={scrollContainerRef} className='min-h-[12rem] flex-1 overflow-y-auto p-4 sm:p-5'>
          {(loading || catalogLoading) && resolvedRows.length === 0 ? (
            <div className='flex min-h-48 flex-col items-center justify-center gap-3 text-center'>
              <span className='loading loading-spinner loading-md' aria-hidden='true' />
              <p className='text-base-content/65 text-sm'>{_('Loading BookRoom library…')}</p>
            </div>
          ) : error && resolvedRows.length === 0 ? (
            <div className='flex min-h-48 flex-col items-center justify-center gap-3 text-center'>
              <p className='text-base-content/75 max-w-md text-sm'>{error}</p>
              <button
                type='button'
                onClick={() => {
                  if (!catalogResolved) {
                    setCatalogReloadNonce((n) => n + 1);
                  } else if (kindsError && activeSubSource) {
                    void fetchKindsForSubSource(activeSubSource, true);
                  } else {
                    setBooksReloadNonce((n) => n + 1);
                  }
                }}
                className='btn btn-outline btn-sm rounded-lg'
              >
                {_('Retry')}
              </button>
            </div>
          ) : resolvedRows.length === 0 ? (
            <div className='flex min-h-48 flex-col items-center justify-center gap-3 text-center'>
              <PiBooks aria-hidden='true' className='text-base-content/40 h-10 w-10' />
              <p className='text-base-content/70 text-sm'>
                {missingPassthroughKind
                  ? _('Select a category to browse books.')
                  : hasFilters
                    ? _('No matching books found in BookRoom library.')
                    : _('The BookRoom library has no books yet.')}
              </p>
              {hasFilters && (
                <button
                  type='button'
                  onClick={handleClearFilters}
                  className='btn btn-outline btn-sm rounded-lg'
                >
                  {_('Clear filters')}
                </button>
              )}
            </div>
          ) : (
            <>
              <div className='grid grid-cols-1 gap-3 md:grid-cols-2'>
                {resolvedRows.map(({ item, book, shelfName }, index) => (
                  <div
                    key={`${item.hash}:${item.source?.id ?? ''}:${index}`}
                    className={clsx(
                      'eink-bordered border-base-300/80 bg-base-200/40 hover:bg-base-200/75',
                      'flex gap-3 rounded-xl border p-3 transition-colors duration-150',
                    )}
                  >
                    <button
                      type='button'
                      onClick={() => (onShowDetails ? onShowDetails(book) : onOpenBook(book))}
                      aria-label={formatTitle(book.title)}
                      className='aspect-[28/41] w-14 shrink-0 overflow-hidden rounded-md shadow-xs sm:w-16'
                    >
                      <BookCover mode='list' book={book} />
                    </button>

                    <div className='flex min-w-0 flex-1 flex-col justify-between gap-2'>
                      <div className='min-w-0'>
                        <button
                          type='button'
                          onClick={() => (onShowDetails ? onShowDetails(book) : onOpenBook(book))}
                          className='hover:text-primary line-clamp-2 w-full text-start text-sm font-semibold leading-snug break-words transition-colors'
                        >
                          {formatTitle(book.title) || _('Untitled')}
                        </button>
                        <p className='text-base-content/65 mt-0.5 line-clamp-1 text-xs'>
                          {formatAuthors(book.author, book.primaryLanguage) || _('Unknown')}
                        </p>
                        <div className='mt-1.5 flex flex-wrap items-center gap-1.5 text-[11px]'>
                          <span className='badge badge-ghost badge-xs px-1.5 py-0.5 font-medium'>
                            {item.format}
                          </span>
                          {item.size > 0 && (
                            <span className='text-base-content/55 tabular-nums'>
                              {formatBytes(item.size)}
                            </span>
                          )}
                          {item.cached && (
                            <span className='badge badge-ghost badge-xs px-1.5 py-0.5 font-medium'>
                              {_('Cached')}
                            </span>
                          )}
                          {item.chapterCount != null && item.chapterCount > 0 && (
                            <span className='text-base-content/55 tabular-nums'>
                              {_('{{count}} ch', { count: item.chapterCount })}
                            </span>
                          )}
                          {item.source?.name && (
                            <span className='text-base-content/60 max-w-36 truncate'>
                              {item.source.name}
                            </span>
                          )}
                          {shelfName && (
                            <span
                              title={shelfName}
                              className='badge badge-outline badge-xs text-base-content/80 inline-flex max-w-44 items-center gap-1 truncate px-1.5 py-0.5'
                            >
                              <HiOutlineFolder aria-hidden='true' className='h-3 w-3 shrink-0' />
                              <span className='truncate'>{shelfName}</span>
                            </span>
                          )}
                        </div>
                      </div>

                      <div className='flex flex-wrap items-center gap-2'>
                        <button
                          type='button'
                          onClick={() => onAddToShelf(book)}
                          className={clsx(
                            'btn btn-xs h-8 min-h-8 gap-1 rounded-lg px-2.5 text-xs font-medium',
                            shelfName ? 'btn-outline eink-bordered' : 'btn-primary',
                          )}
                        >
                          <MdOutlineCreateNewFolder aria-hidden='true' className='h-3.5 w-3.5' />
                          <span>{shelfName ? _('Change Shelf') : _('Add to Shelf')}</span>
                        </button>
                        <button
                          type='button'
                          onClick={() => {
                            onClose();
                            onOpenBook(book);
                          }}
                          className='btn btn-ghost btn-xs h-8 min-h-8 gap-1 rounded-lg px-2.5 text-xs font-medium'
                        >
                          <MdMenuBook aria-hidden='true' className='h-3.5 w-3.5' />
                          <span>{_('Read')}</span>
                        </button>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
              <div ref={loadMoreSentinelRef} aria-hidden='true' className='h-4 w-full' />
              {loadingMore && (
                <div className='text-base-content/65 flex items-center justify-center gap-2 py-2 text-xs'>
                  <span className='loading loading-spinner loading-xs' aria-hidden='true' />
                  <span>{_('Loading more…')}</span>
                </div>
              )}
              {loadMoreError && !loadingMore && (
                <div className='flex flex-wrap items-center justify-center gap-2 py-2 text-xs'>
                  <span className='text-error'>{loadMoreError}</span>
                  <button
                    type='button'
                    onClick={handleLoadMore}
                    className='btn btn-outline btn-xs eink-bordered rounded-lg'
                  >
                    {_('Retry')}
                  </button>
                </div>
              )}
            </>
          )}
        </div>

        {/* Footer Pagination */}
        <div className='border-base-300 bg-base-100 flex shrink-0 flex-wrap items-center justify-between gap-2 border-t px-4 py-3 text-xs sm:px-5'>
          <span className='text-base-content/65 tabular-nums'>
            {resolvedRows.length > 0
              ? _('Showing {{shown}} of {{total}} books', {
                  shown: resolvedRows.length,
                  total: Math.max(total, resolvedRows.length),
                })
              : _('Add books to a shelf to sync them to this device.')}
          </span>
          {nextCursor && (
            <button
              type='button'
              onClick={handleLoadMore}
              disabled={loadingMore}
              className='btn btn-outline btn-sm eink-bordered h-8 min-h-8 rounded-lg px-3 text-xs font-medium'
            >
              {loadingMore ? (
                <>
                  <span className='loading loading-spinner loading-xs' aria-hidden='true' />
                  <span>{_('Loading more…')}</span>
                </>
              ) : loadMoreError ? (
                _('Retry')
              ) : (
                _('Load more')
              )}
            </button>
          )}
        </div>
      </div>
    </div>
  );
};

export default ServerCatalogDialog;
