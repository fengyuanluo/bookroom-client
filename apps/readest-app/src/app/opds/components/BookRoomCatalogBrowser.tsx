'use client';

import clsx from 'clsx';
import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { FaSearch } from 'react-icons/fa';
import { HiOutlineFolder } from 'react-icons/hi';
import { IoMdCloseCircle } from 'react-icons/io';
import { IoChevronBack } from 'react-icons/io5';
import {
  MdExpandLess,
  MdExpandMore,
  MdMenuBook,
  MdOutlineCreateNewFolder,
  MdRefresh,
} from 'react-icons/md';
import { PiBooks } from 'react-icons/pi';

import BookCover from '@/components/BookCover';
import BookDetailModal from '@/components/metadata/BookDetailModal';
import ModalPortal from '@/components/ModalPortal';
import Spinner from '@/components/Spinner';
import { Toast } from '@/components/Toast';
import WindowButtons from '@/components/WindowButtons';
import GroupingModal from '@/app/library/components/GroupingModal';
import ExploreKindGrid, { isBrowsableExploreKind } from '@/app/library/components/ExploreKindGrid';
import { useBookTransferActions } from '@/app/library/hooks/useBookTransferActions';
import { useCatalogBookActions } from '@/app/library/hooks/useCatalogBookActions';
import { useLibraryFileSync } from '@/app/library/hooks/useLibraryFileSync';
import { useOpenBook } from '@/app/library/hooks/useOpenBook';
import { useOptionalAuth } from '@/context/AuthContext';
import { useEnv } from '@/context/EnvContext';
import { useLibrary } from '@/hooks/useLibrary';
import { useTheme } from '@/hooks/useTheme';
import { useTrafficLight } from '@/hooks/useTrafficLight';
import { useTransferQueue } from '@/hooks/useTransferQueue';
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
import {
  isExternalSearchBook,
  setSearchBookRuntimeData,
  type AggregatedSearchWork,
  type SearchCandidate,
} from '@/services/search/types';
import {
  computeWorkKey,
  createExternalBookFromCandidate,
  serverBookToCandidates,
} from '@/services/search/workGrouping';
import { hasBookSyncTarget } from '@/services/sync/cloudSyncProvider';
import { useDeviceControlStore } from '@/store/deviceStore';
import { useLibraryStore } from '@/store/libraryStore';
import { useSearchSourceStore } from '@/store/searchSourceStore';
import { useSettingsStore } from '@/store/settingsStore';
import { useThemeStore } from '@/store/themeStore';
import type { Book } from '@/types/book';
import { formatAuthors, formatBytes, formatTitle } from '@/utils/book';
import { eventDispatcher } from '@/utils/event';
import { getHorizontalInsetStyle } from '@/utils/insets';
import { navigateToLogin } from '@/utils/nav';
import { closeOPDSBrowser } from '../utils/opdsClose';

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

export interface BookRoomCatalogBrowserProps {
  /** Override the initial source ID (defaults to `?source=` query param). */
  initialSourceId?: string;
  /** True while an external modal is stacked above this browser. */
  suspended?: boolean;
  /** Optional close override; defaults to returning via `closeOPDSBrowser`. */
  onClose?: () => void;
  /** Optional custom shelf handler (useful in embedded tests). */
  onAddToShelf?: (book: Book, candidate?: SearchCandidate) => void;
  /** Optional custom open-book handler (useful in embedded tests). */
  onOpenBook?: (book: Book, candidate?: SearchCandidate) => void;
  /** Optional custom detail-modal handler (useful in embedded tests). */
  onShowDetails?: (book: Book) => void;
}

function isBrowseableExploreSource(
  catalog: Pick<ExploreCatalogResponse, 'mode'>,
  src: ExploreSource,
): boolean {
  if (src.hasKinds) return true;
  if (Array.isArray(src.kinds) && src.kinds.length > 0) return true;
  return catalog.mode === 'library' && src.kind === 'library';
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

const BookRoomCatalogBrowser: React.FC<BookRoomCatalogBrowserProps> = ({
  initialSourceId,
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
  const router = useRouter();
  const searchParams = useSearchParams();
  const { appService, envConfig } = useEnv();
  const auth = useOptionalAuth();
  const user = auth?.user ?? null;
  const { libraryLoaded } = useLibrary();
  const { safeAreaInsets, isRoundedWindow, isIPhoneDuo } = useThemeStore();

  useTheme({ systemUIVisible: false });
  useTransferQueue(libraryLoaded);
  useLibraryFileSync();

  const headerRef = useRef<HTMLElement>(null);
  const { isTrafficLightVisible } = useTrafficLight(headerRef);

  const libraryBooks = useLibraryStore((s) => s.library);
  const upsertBook = useLibraryStore((s) => s.upsertBook);
  const settings = useSettingsStore((s) => s.settings);
  const storeSources = useSearchSourceStore((s) => s.sources);
  const settingsSources = settings?.searchSources;

  const [openingBook, setOpeningBook] = useState(false);
  const [, setBooksTransferProgress] = useState<Record<string, number>>({});
  const { handleBookUpload, handleBookDownload } = useBookTransferActions(
    envConfig,
    appService,
    upsertBook,
    setBooksTransferProgress,
  );
  const { openBook: openPrimaryBook } = useOpenBook({
    setLoading: setOpeningBook,
    handleBookDownload,
  });
  const {
    showDetailsBook,
    shelfBook,
    setShelfBook,
    shelfModalLibraryBooks,
    handleShowDetailsBook,
    handleCloseDetailsBook,
    handleOpenExternalOrPrimaryBook,
    handleAddToShelf,
    handleCancelShelfBook,
    handleConfirmShelfBook,
  } = useCatalogBookActions({
    appService,
    envConfig,
    user,
    libraryBooks,
    upsertBook,
    openPrimaryBook,
  });

  useEffect(() => {
    if (!libraryLoaded || settingsSources === undefined) return;
    void useSearchSourceStore.getState().loadSearchSources(envConfig);
  }, [libraryLoaded, settingsSources, envConfig]);

  const nonDeletedSources = useMemo(() => {
    const raw = storeSources.length > 0 ? storeSources : (settingsSources ?? []);
    return raw.filter((s) => !s.deletedAt);
  }, [storeSources, settingsSources]);

  const enabledExternalSources = useMemo(
    () => nonDeletedSources.filter((s) => s.enabled),
    [nonDeletedSources],
  );

  const sourceParam = initialSourceId ?? searchParams?.get('source') ?? '';
  const [userSelectedSourceId, setUserSelectedSourceId] = useState<string | null>(null);

  const selectedSourceId = useMemo(() => {
    if (userSelectedSourceId) return userSelectedSourceId;
    if (sourceParam === PRIMARY_SOURCE_ID) return PRIMARY_SOURCE_ID;
    if (sourceParam && nonDeletedSources.some((s) => s.id === sourceParam)) {
      return sourceParam;
    }
    if (sourceParam) return sourceParam;
    return user ? PRIMARY_SOURCE_ID : (enabledExternalSources[0]?.id ?? PRIMARY_SOURCE_ID);
  }, [userSelectedSourceId, sourceParam, nonDeletedSources, user, enabledExternalSources]);

  const selectableExternalSources = useMemo(() => {
    if (
      selectedSourceId !== PRIMARY_SOURCE_ID &&
      !enabledExternalSources.some((s) => s.id === selectedSourceId)
    ) {
      const explicit = nonDeletedSources.find((s) => s.id === selectedSourceId);
      if (explicit) return [explicit, ...enabledExternalSources];
    }
    return enabledExternalSources;
  }, [selectedSourceId, enabledExternalSources, nonDeletedSources]);

  const selectedExternalSource = useMemo(
    () => nonDeletedSources.find((s) => s.id === selectedSourceId),
    [nonDeletedSources, selectedSourceId],
  );
  const isExternalSelected = selectedSourceId !== PRIMARY_SOURCE_ID && !!selectedExternalSource;
  const waitingForExplicitExternalSource = Boolean(
    !libraryLoaded &&
      !userSelectedSourceId &&
      sourceParam &&
      sourceParam !== PRIMARY_SOURCE_ID &&
      !selectedExternalSource,
  );
  const missingExplicitExternalSource = Boolean(
    libraryLoaded &&
      selectedSourceId &&
      selectedSourceId !== PRIMARY_SOURCE_ID &&
      !selectedExternalSource,
  );

  const handleChangeTopSource = useCallback((nextSourceId: string) => {
    setUserSelectedSourceId(nextSourceId);
    if (typeof window !== 'undefined') {
      const url = new URL(window.location.href);
      if (url.searchParams.get('protocol') === 'bookroom') {
        url.searchParams.set('source', nextSourceId);
        window.history.replaceState({}, '', url.toString());
      }
    }
  }, []);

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

  const handleClose = useCallback(() => {
    if (onClose) {
      onClose();
    } else {
      closeOPDSBrowser(router, searchParams);
    }
  }, [onClose, router, searchParams]);

  const handleCloseRef = useRef(handleClose);
  handleCloseRef.current = handleClose;

  const isTopModalOpen = suspended || Boolean(showDetailsBook) || Boolean(shelfBook);

  // Close on Escape unless a child modal is stacked on top.
  useEffect(() => {
    if (isTopModalOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (event.isComposing || event.keyCode === 229) return;
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        handleCloseRef.current();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isTopModalOpen]);

  // Intercept Android hardware/gesture Back key while this view is topmost.
  useEffect(() => {
    if (isTopModalOpen || !appService?.isAndroidApp) return;
    const handleNativeKeyDown = (event: CustomEvent) => {
      if (event.detail?.keyName === 'Back') {
        handleCloseRef.current();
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
  }, [isTopModalOpen, appService?.isAndroidApp]);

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
        workKey:
          item.workKey ||
          computeWorkKey({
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

  // Step 1: Discover unified explore catalog whenever source settles or switches.
  useEffect(() => {
    if (waitingForExplicitExternalSource || missingExplicitExternalSource) {
      setCatalogResolved(false);
      setCatalogLoading(false);
      return;
    }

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

        const browseableSources = catalog.sources.filter((src) =>
          isBrowseableExploreSource(catalog, src),
        );
        const filteredCatalog: ExploreCatalogResponse = {
          ...catalog,
          sources: browseableSources,
        };

        const initialKinds = new Map<string, ExploreKind[]>();
        const initialValues = new Map<string, Record<string, string>>();
        for (const src of browseableSources) {
          if (src.kinds && src.kinds.length > 0) {
            initialKinds.set(src.id, src.kinds);
            const vals = extractValuesFromKinds(src.kinds);
            if (Object.keys(vals).length > 0) {
              initialValues.set(src.id, vals);
            }
          }
        }

        const initialSource =
          filteredCatalog.mode === 'passthrough'
            ? (browseableSources.find((s) => s.hasKinds) ?? browseableSources[0] ?? null)
            : (browseableSources.find((s) => s.kind === 'library') ?? browseableSources[0] ?? null);

        let initialKindId: string | undefined;
        if (initialSource && isPassthroughSubSource(filteredCatalog, initialSource)) {
          const inlineKinds = initialKinds.get(initialSource.id);
          initialKindId = inlineKinds?.find(isBrowsableExploreKind)?.id;
        }

        setKindsBySource(initialKinds);
        setKindValuesBySource(initialValues);
        setActiveSubSourceId(initialSource?.id ?? '');
        setSelectedKindId(initialKindId);
        setExploreCatalog(filteredCatalog);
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
  }, [
    waitingForExplicitExternalSource,
    missingExplicitExternalSource,
    activeTarget,
    catalogReloadNonce,
  ]);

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
    if (!catalogResolved || !exploreCatalog || !activeSubSource) return;
    if (!activeSubSource.hasKinds) return;
    if (kindsBySource.has(activeSubSource.id)) return;

    void fetchKindsForSubSource(activeSubSource, false);
  }, [catalogResolved, exploreCatalog, activeSubSource, kindsBySource, fetchKindsForSubSource]);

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

      if (isExternalSelected && selectedExternalSource) {
        const selectedSubSources = selectedExternalSource.selectedSubSources
          ?.map((s) => s.trim())
          .filter(Boolean);
        return await listExternalBooks(selectedExternalSource, {
          ...legacyArgs,
          ...(selectedSubSources && selectedSubSources.length > 0
            ? { sources: selectedSubSources }
            : {}),
        });
      }

      return await listLibraryBooks(legacyArgs);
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

  const isSearchOnlyExternalCatalog = Boolean(
    catalogResolved &&
      isExternalSelected &&
      exploreCatalog &&
      exploreCatalog.sources.length === 0,
  );

  // Fetch page 1 whenever catalog settles or filters/sort/search/kind change.
  useEffect(() => {
    if (waitingForExplicitExternalSource || missingExplicitExternalSource || !catalogResolved) {
      return;
    }
    if (waitingForKinds || kindsLoading) return;

    if (isSearchOnlyExternalCatalog || missingPassthroughKind) {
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
      setError(isSearchOnlyExternalCatalog ? null : kindsError);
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
    waitingForExplicitExternalSource,
    missingExplicitExternalSource,
    catalogResolved,
    waitingForKinds,
    kindsLoading,
    kindsError,
    isSearchOnlyExternalCatalog,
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
      !nextCursor ||
      loadingMore ||
      loading ||
      catalogLoading ||
      error ||
      loadMoreError ||
      items.length === 0 ||
      missingExplicitExternalSource ||
      waitingForExplicitExternalSource ||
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
    nextCursor,
    loadingMore,
    loading,
    catalogLoading,
    error,
    loadMoreError,
    items.length,
    missingExplicitExternalSource,
    waitingForExplicitExternalSource,
    handleLoadMore,
  ]);

  // Trigger 2: Post-render viewport-fill check when short pages don't fill the scroll container yet.
  useEffect(() => {
    if (!nextCursor || loadingMore || loading || catalogLoading || error || loadMoreError) {
      return;
    }
    const root = scrollContainerRef.current;
    if (!root) return;
    if (root.clientHeight > 0 && root.scrollHeight <= root.clientHeight + 120) {
      handleLoadMore();
    }
  }, [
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
    exploreCatalog &&
      !isSearchOnlyExternalCatalog &&
      (exploreCatalog.mode === 'passthrough' || exploreCatalog.sources.length > 1),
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

  const triggerShowDetails = (book: Book) => {
    if (onShowDetails) {
      onShowDetails(book);
    } else {
      handleShowDetailsBook(book);
    }
  };

  const triggerAddToShelf = (book: Book) => {
    if (onAddToShelf) {
      onAddToShelf(book);
    } else {
      void handleAddToShelf(book);
    }
  };

  const triggerReadBook = (book: Book) => {
    if (onOpenBook) {
      onClose?.();
      onOpenBook(book);
    } else {
      void handleOpenExternalOrPrimaryBook(book);
    }
  };

  const isWebPwa = appService?.appPlatform === 'web' && appService.hasSafeAreaInset;

  return (
    <div
      className={clsx(
        'bg-base-100 text-base-content flex h-dvh select-none flex-col overflow-hidden',
        appService?.hasRoundedWindow && isRoundedWindow && 'window-border rounded-window',
      )}
    >
      {/* Full-screen Header matching OPDSBrowser */}
      <div
        className={clsx('top-0 z-40 w-full', isWebPwa ? 'bg-base-100 sticky' : 'relative')}
        style={{
          paddingTop: `${safeAreaInsets?.top || 0}px`,
          ...getHorizontalInsetStyle(safeAreaInsets, isIPhoneDuo),
        }}
      >
        <header
          ref={headerRef}
          className={clsx(
            'navbar border-base-300 min-h-0 border-b px-2',
            'flex h-[48px] w-full items-center justify-between gap-2',
            appService?.isMobile ? '' : 'bg-base-100',
          )}
        >
          <div
            className={clsx('flex min-w-0 items-center gap-2', isTrafficLightVisible && 'pl-16!')}
          >
            <button
              type='button'
              onClick={handleClose}
              aria-label={_('Back')}
              title={_('Back')}
              className='btn btn-ghost btn-sm exclude-title-bar-mousedown shrink-0 px-1.5'
            >
              <IoChevronBack className='h-5 w-5' />
            </button>
            <PiBooks aria-hidden='true' className='text-base-content/75 h-5 w-5 shrink-0' />
            <h1 id={titleId} className='truncate text-base font-semibold sm:text-lg'>
              {isExternalSelected && selectedExternalSource
                ? selectedExternalSource.name
                : _('BookRoom Library')}
            </h1>
            {!loading &&
              !catalogLoading &&
              !waitingForExplicitExternalSource &&
              !missingExplicitExternalSource &&
              !isSearchOnlyExternalCatalog &&
              !error && (
                <span className='badge badge-ghost text-base-content/70 shrink-0 text-xs tabular-nums'>
                  {_('{{count}} book(s)', { count: Math.max(total, resolvedRows.length) })}
                </span>
              )}
          </div>
          <WindowButtons
            className='window-buttons flex h-full shrink-0 items-center'
            headerRef={headerRef}
            onClose={handleClose}
          />
        </header>
      </div>

      {/* Filter & Search Toolbar */}
      {!missingExplicitExternalSource && !waitingForExplicitExternalSource && (
        <div className='border-base-300/70 bg-base-200/40 flex max-h-[50dvh] shrink-0 flex-col gap-2 overflow-y-auto border-b px-4 py-2.5 sm:max-h-none sm:overflow-visible sm:px-5 sm:py-3'>
          <div className='flex flex-wrap items-center gap-2'>
            {selectableExternalSources.length > 0 && (
              <select
                aria-label={_('Browse source')}
                value={selectedSourceId}
                onChange={(e) => handleChangeTopSource(e.target.value)}
                className='select select-bordered select-sm bg-base-100 h-9 min-w-0 max-w-full rounded-lg text-xs sm:max-w-[14rem] sm:text-sm'
              >
                {(user || selectedSourceId === PRIMARY_SOURCE_ID) && (
                  <option value={PRIMARY_SOURCE_ID}>{_('Main Library')}</option>
                )}
                {selectableExternalSources.map((src) => (
                  <option key={src.id} value={src.id}>
                    {src.name}
                  </option>
                ))}
              </select>
            )}
            {!isSearchOnlyExternalCatalog && (
              <>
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
              </>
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

          {/* ExploreKindGrid Panel */}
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
      )}

      {/* Content */}
      <main
        ref={scrollContainerRef}
        className='min-h-0 flex-1 overflow-y-auto p-4 sm:p-5'
        style={getHorizontalInsetStyle(safeAreaInsets, isIPhoneDuo)}
      >
        {missingExplicitExternalSource ? (
          <div className='flex min-h-48 flex-col items-center justify-center gap-3 text-center'>
            <p className='text-base-content/75 max-w-md text-sm'>{_('Search source not found.')}</p>
            <button
              type='button'
              onClick={handleClose}
              className='btn btn-outline btn-sm rounded-lg'
            >
              {_('Go Back')}
            </button>
          </div>
        ) : waitingForExplicitExternalSource ||
          ((loading || catalogLoading) && resolvedRows.length === 0) ? (
          <div className='flex min-h-48 flex-col items-center justify-center gap-3 text-center'>
            <span className='loading loading-spinner loading-md' aria-hidden='true' />
            <p className='text-base-content/65 text-sm'>{_('Loading BookRoom library…')}</p>
          </div>
        ) : error && resolvedRows.length === 0 ? (
          <div className='flex min-h-48 flex-col items-center justify-center gap-3 text-center'>
            <p className='text-base-content/75 max-w-md text-sm'>{error}</p>
            <div className='flex flex-wrap items-center justify-center gap-2'>
              {!isExternalSelected && !user && (
                <button
                  type='button'
                  onClick={() => navigateToLogin(router)}
                  className='btn btn-primary btn-sm rounded-lg'
                >
                  {_('Sign in to BookRoom')}
                </button>
              )}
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
          </div>
        ) : isSearchOnlyExternalCatalog ? (
          <div className='flex min-h-48 flex-col items-center justify-center gap-3 text-center'>
            <FaSearch aria-hidden='true' className='text-base-content/40 h-8 w-8' />
            <div className='space-y-1'>
              <p className='text-base-content/85 text-sm font-medium'>
                {_('This search source only supports keyword search.')}
              </p>
              <p className='text-base-content/60 max-w-md text-xs'>
                {_('Use the library search bar to search books across its channels.')}
              </p>
            </div>
            <button
              type='button'
              onClick={handleClose}
              className='btn btn-outline btn-sm rounded-lg'
            >
              {_('Back to Library')}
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
            <div className='mx-auto grid max-w-6xl grid-cols-1 gap-3 md:grid-cols-2'>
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
                    onClick={() => triggerShowDetails(book)}
                    aria-label={formatTitle(book.title)}
                    className='aspect-[28/41] w-14 shrink-0 overflow-hidden rounded-md shadow-xs sm:w-16'
                  >
                    <BookCover mode='list' book={book} />
                  </button>

                  <div className='flex min-w-0 flex-1 flex-col justify-between gap-2'>
                    <div className='min-w-0'>
                      <button
                        type='button'
                        onClick={() => triggerShowDetails(book)}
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
                        onClick={() => triggerAddToShelf(book)}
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
                        onClick={() => triggerReadBook(book)}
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
      </main>

      {/* Footer Pagination */}
      {!missingExplicitExternalSource &&
        !waitingForExplicitExternalSource &&
        !isSearchOnlyExternalCatalog && (
        <footer
          className='border-base-300 bg-base-100 flex shrink-0 flex-wrap items-center justify-between gap-2 border-t px-4 py-3 text-xs sm:px-5'
          style={{
            paddingBottom: `${(safeAreaInsets?.bottom || 0) + 12}px`,
            ...getHorizontalInsetStyle(safeAreaInsets, isIPhoneDuo),
          }}
        >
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
        </footer>
      )}

      {showDetailsBook && (
        <ModalPortal showOverlay={false}>
          <BookDetailModal
            isOpen={!!showDetailsBook}
            suspended={!!shelfBook}
            book={showDetailsBook}
            onClose={handleCloseDetailsBook}
            handleBookUpload={
              !isExternalSearchBook(showDetailsBook) && hasBookSyncTarget(settings, showDetailsBook)
                ? handleBookUpload
                : undefined
            }
            handleBookDownload={handleBookDownload}
            onAddToShelf={handleAddToShelf}
            onOpenBook={(book, candidate) => {
              void handleOpenExternalOrPrimaryBook(book, candidate);
            }}
          />
        </ModalPortal>
      )}

      {shelfBook && (
        <ModalPortal>
          <GroupingModal
            libraryBooks={shelfModalLibraryBooks}
            selectedBooks={[shelfBook.hash]}
            parentGroupName={''}
            onConfirmGrouping={handleConfirmShelfBook}
            onCancel={handleCancelShelfBook}
            onConfirm={() => setShelfBook(null)}
          />
        </ModalPortal>
      )}

      {openingBook && (
        <div className='fixed inset-0 z-50 flex items-center justify-center'>
          <Spinner loading />
        </div>
      )}

      <Toast />
    </div>
  );
};

export default BookRoomCatalogBrowser;
