'use client';

import clsx from 'clsx';
import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { FaSearch } from 'react-icons/fa';
import { HiOutlineFolder } from 'react-icons/hi';
import { IoMdCloseCircle } from 'react-icons/io';
import { IoChevronBack } from 'react-icons/io5';
import {
  MdClose,
  MdFilterList,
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
import {
  BrowseNavSidebar,
  ChipButton,
  ChipGroup,
  ChipSection,
  SortMenu,
  type SortMenuOption,
} from '@/components/browse';
import GroupingModal from '@/app/library/components/GroupingModal';
import ExploreKindGrid from '@/app/library/components/ExploreKindGrid';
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
  listServerShelves,
  listServerTags,
  PRIMARY_SOURCE_ID,
  SERVER_CATALOG_PAGE_SIZE,
  serverBookToBook,
  type ServerBook,
  type ServerLibraryOrder,
  type ServerLibrarySort,
  type ServerShelf,
  type ServerTag,
} from '@/services/bookroom/api';
import {
  getExploreCatalog,
  getExploreKinds,
  listExploreBooks,
  runExploreAction,
  type ExploreBooksQuery,
  type ExploreCatalogResponse,
  type ExploreFilterOption,
  type ExploreKind,
  type ExploreSource,
  type ExploreTarget,
} from '@/services/bookroom/exploreClient';
import { listExternalBooks, listExternalSubSources } from '@/services/bookroom/externalClient';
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
import type { RemoteSubSource } from '@/types/searchSource';
import { formatAuthors, formatBytes, formatTitle } from '@/utils/book';
import { eventDispatcher } from '@/utils/event';
import { getHorizontalInsetStyle } from '@/utils/insets';
import { navigateToLogin } from '@/utils/nav';
import { closeOPDSBrowser } from '../utils/opdsClose';
import {
  countBrowsableKinds,
  extractPrimaryShelfOptions,
  extractPrimaryTagOptions,
  extractValuesFromKinds,
  formatExploreSourceBadge,
  hasInteractiveActionKinds,
  isBrowseableExploreSource,
  isSubSourceCallable,
  normalizeServerBookFormat,
  pruneShadowedKindIds,
  readCollapsePreference,
  sortExternalResultRows,
  splitSourceGroups,
  UAA_FORMAT_BUBBLES,
  writeCollapsePreference,
  ZLIB_FORMAT_BUBBLES,
  type ExternalResultSortId,
} from './bookroomCatalogHelpers';

const DEFAULT_EXPANDED_EXPLORE_SOURCES = 2;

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

interface ActiveExternalExplore {
  source: ExploreSource;
  kind: ExploreKind;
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

  // Shared search state
  const [queryInput, setQueryInput] = useState('');
  const [appliedQuery, setAppliedQuery] = useState('');

  // Primary BookRoom library discovery & sort state
  const [fallbackShelves, setFallbackShelves] = useState<ServerShelf[]>([]);
  const [fallbackTags, setFallbackTags] = useState<ServerTag[]>([]);
  const [selectedShelf, setSelectedShelf] = useState<string | null>(null);
  const [selectedTag, setSelectedTag] = useState<string | null>(null);
  const [showAllPrimaryBooks, setShowAllPrimaryBooks] = useState(false);
  const [showPrimaryFacetDrawer, setShowPrimaryFacetDrawer] = useState(false);
  const [primarySortBy, setPrimarySortBy] = useState<ServerLibrarySort>('added');
  const [primarySortAsc, setPrimarySortAsc] = useState(false);

  // External UAA / ZLIB / Legado discovery & sort state
  const [exploreCatalog, setExploreCatalog] = useState<ExploreCatalogResponse | null>(null);
  const [remoteSubSources, setRemoteSubSources] = useState<RemoteSubSource[]>([]);
  const [catalogResolved, setCatalogResolved] = useState(false);
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [catalogReloadNonce, setCatalogReloadNonce] = useState(0);

  const [selectedSourceGroup, setSelectedSourceGroup] = useState('');
  const [searchScopeChannel, setSearchScopeChannel] = useState<RemoteSubSource | null>(null);
  const [searchScopeFormat, setSearchScopeFormat] = useState('');
  const [scopeHint, setScopeHint] = useState<string | null>(null);

  const [kindsBySource, setKindsBySource] = useState<Map<string, ExploreKind[]>>(() => new Map());
  const [kindsLoadingBySource, setKindsLoadingBySource] = useState<Set<string>>(() => new Set());
  const [kindsErrorBySource, setKindsErrorBySource] = useState<Map<string, string>>(
    () => new Map(),
  );
  const [kindValuesBySource, setKindValuesBySource] = useState<Map<string, Record<string, string>>>(
    () => new Map(),
  );
  const [pendingKindValuesBySource, setPendingKindValuesBySource] = useState<
    Map<string, Record<string, string>>
  >(() => new Map());
  const [collapsedBySource, setCollapsedBySource] = useState<Record<string, boolean>>({});
  const [activeExternalExplore, setActiveExternalExplore] = useState<ActiveExternalExplore | null>(
    null,
  );
  const [showExternalActionDrawer, setShowExternalActionDrawer] = useState(false);
  const [busyActionKindId, setBusyActionKindId] = useState<string | null>(null);
  const [actionMessage, setActionMessage] = useState<string | null>(null);
  const [externalSortBy, setExternalSortBy] = useState<ExternalResultSortId>('default');
  const [externalSortAsc, setExternalSortAsc] = useState(true);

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
  const kindsControllersRef = useRef<Map<string, AbortController>>(new Map());
  const actionControllerRef = useRef<AbortController | null>(null);
  const booksEpochRef = useRef(0);
  const consecutiveEmptyPagesRef = useRef(0);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const loadMoreSentinelRef = useRef<HTMLDivElement>(null);

  // Debounce search input so typing doesn't fire a query on every keystroke.
  useEffect(() => {
    const trimmed = queryInput.trim();
    if (trimmed === appliedQuery) return;
    const timer = setTimeout(() => {
      setAppliedQuery(trimmed);
      if (trimmed) setScopeHint(null);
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

  // Step 1: Discover unified explore catalog + sub-sources whenever top source switches.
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
    for (const ctrl of kindsControllersRef.current.values()) {
      ctrl.abort();
    }
    kindsControllersRef.current.clear();
    actionControllerRef.current?.abort();
    actionControllerRef.current = null;

    const controller = new AbortController();
    setExploreCatalog(null);
    setRemoteSubSources([]);
    setFallbackShelves([]);
    setFallbackTags([]);
    setCatalogResolved(false);
    setCatalogLoading(true);
    setQueryInput('');
    setAppliedQuery('');
    setSelectedShelf(null);
    setSelectedTag(null);
    setShowAllPrimaryBooks(false);
    setShowPrimaryFacetDrawer(false);
    setSelectedSourceGroup('');
    setSearchScopeChannel(null);
    setSearchScopeFormat('');
    setScopeHint(null);
    setKindsBySource(new Map());
    setKindsLoadingBySource(new Set());
    setKindsErrorBySource(new Map());
    setKindValuesBySource(new Map());
    setPendingKindValuesBySource(new Map());
    setCollapsedBySource({});
    setActiveExternalExplore(null);
    setShowExternalActionDrawer(false);
    setBusyActionKindId(null);
    setActionMessage(null);
    setExternalSortBy('default');
    setExternalSortAsc(true);
    setItems([]);
    setSynthByHash(new Map());
    setTotal(0);
    setNextCursor(undefined);
    setLoadingMore(false);
    setError(null);
    setLoadMoreError(null);

    void (async () => {
      try {
        if (activeTarget.kind === 'external') {
          const [catalogRes, subSourcesRes] = await Promise.allSettled([
            getExploreCatalog(activeTarget, controller.signal),
            listExternalSubSources(activeTarget.source, controller.signal),
          ]);
          if (controller.signal.aborted) return;

          if (catalogRes.status === 'rejected' && subSourcesRes.status === 'rejected') {
            throw catalogRes.reason;
          }

          const catalog = catalogRes.status === 'fulfilled' ? catalogRes.value : null;
          const subs =
            subSourcesRes.status === 'fulfilled' && subSourcesRes.value
              ? subSourcesRes.value.items
              : [];
          setRemoteSubSources(subs);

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
          const initialCollapsed: Record<string, boolean> = {};

          let bookSourceIdx = 0;
          for (const src of browseableSources) {
            if (src.kinds && src.kinds.length > 0) {
              initialKinds.set(src.id, src.kinds);
              const vals = extractValuesFromKinds(src.kinds);
              if (Object.keys(vals).length > 0) {
                initialValues.set(src.id, vals);
              }
            }
            const lowerId = src.id.toLowerCase();
            const isDedicatedTop = lowerId === 'uaa' || lowerId === 'zlib';
            const defaultCollapsed = isDedicatedTop
              ? false
              : bookSourceIdx >= DEFAULT_EXPANDED_EXPLORE_SOURCES;
            if (!isDedicatedTop) bookSourceIdx += 1;
            initialCollapsed[src.id] = readCollapsePreference(
              `bookroom:catalog:ext:collapse:${activeTarget.source.id}:src:${src.id}`,
              defaultCollapsed,
            );
          }

          setKindsBySource(initialKinds);
          setKindValuesBySource(initialValues);
          setCollapsedBySource(initialCollapsed);
          setExploreCatalog(filteredCatalog);
          setCatalogResolved(true);
          return;
        }

        // Primary BookRoom server
        const catalog = await getExploreCatalog(activeTarget, controller.signal);
        if (controller.signal.aborted) return;

        if (!catalog) {
          const [shelvesRes, tagsRes] = await Promise.allSettled([
            listServerShelves(controller.signal),
            listServerTags(controller.signal),
          ]);
          if (controller.signal.aborted) return;
          setFallbackShelves(
            shelvesRes.status === 'fulfilled' && Array.isArray(shelvesRes.value)
              ? shelvesRes.value
              : [],
          );
          setFallbackTags(
            tagsRes.status === 'fulfilled' && Array.isArray(tagsRes.value) ? tagsRes.value : [],
          );
          setExploreCatalog(null);
          setCatalogResolved(true);
          return;
        }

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
  }, [
    waitingForExplicitExternalSource,
    missingExplicitExternalSource,
    activeTarget,
    catalogReloadNonce,
  ]);

  useEffect(() => {
    return () => {
      loadMoreControllerRef.current?.abort();
      for (const ctrl of kindsControllersRef.current.values()) {
        ctrl.abort();
      }
      kindsControllersRef.current.clear();
      actionControllerRef.current?.abort();
    };
  }, []);

  // Primary shelves & tags options
  const primaryShelves = useMemo<ExploreFilterOption[]>(
    () => (isExternalSelected ? [] : extractPrimaryShelfOptions(exploreCatalog, fallbackShelves)),
    [isExternalSelected, exploreCatalog, fallbackShelves],
  );
  const primaryTags = useMemo<ExploreFilterOption[]>(
    () => (isExternalSelected ? [] : extractPrimaryTagOptions(exploreCatalog, fallbackTags)),
    [isExternalSelected, exploreCatalog, fallbackTags],
  );
  const hasPrimaryFacets = primaryShelves.length > 0 || primaryTags.length > 0;

  // External UAA / ZLIB / Aggregator / Legado book source partitioning
  const catalogChannels = useMemo(
    () => (isExternalSelected ? remoteSubSources.filter((s) => s.kind === 'catalog') : []),
    [isExternalSelected, remoteSubSources],
  );
  const allExternalExploreSources = useMemo(
    () => (isExternalSelected ? (exploreCatalog?.sources ?? []) : []),
    [isExternalSelected, exploreCatalog],
  );
  const uaaChannel = useMemo(
    () => catalogChannels.find((c) => c.id.toLowerCase() === 'uaa') ?? null,
    [catalogChannels],
  );
  const uaaExploreSource = useMemo(
    () => allExternalExploreSources.find((s) => s.id.toLowerCase() === 'uaa') ?? null,
    [allExternalExploreSources],
  );
  const zlibChannel = useMemo(
    () => catalogChannels.find((c) => c.id.toLowerCase() === 'zlib') ?? null,
    [catalogChannels],
  );
  const zlibExploreSource = useMemo(
    () => allExternalExploreSources.find((s) => s.id.toLowerCase() === 'zlib') ?? null,
    [allExternalExploreSources],
  );
  const bookSourceSections = useMemo(
    () =>
      allExternalExploreSources.filter((s) => {
        const lower = s.id.toLowerCase();
        return lower !== 'uaa' && lower !== 'zlib';
      }),
    [allExternalExploreSources],
  );

  const sourceGroupOptions = useMemo<ExploreFilterOption[]>(() => {
    if (!isExternalSelected || bookSourceSections.length === 0) return [];
    const counts = new Map<string, number>();
    for (const src of bookSourceSections) {
      for (const grp of splitSourceGroups(src.group)) {
        counts.set(grp, (counts.get(grp) ?? 0) + 1);
      }
    }
    return Array.from(counts.entries())
      .map(([grp, count]) => ({ value: grp, label: grp, count }))
      .sort((a, b) => (b.count ?? 0) - (a.count ?? 0) || a.label.localeCompare(b.label));
  }, [isExternalSelected, bookSourceSections]);

  const filteredBookSourceSections = useMemo(() => {
    if (!selectedSourceGroup) return bookSourceSections;
    return bookSourceSections.filter((src) =>
      splitSourceGroups(src.group).includes(selectedSourceGroup),
    );
  }, [bookSourceSections, selectedSourceGroup]);

  const fetchKindsForSubSource = useCallback(
    async (subSource: ExploreSource, refresh = false) => {
      const existingCtrl = kindsControllersRef.current.get(subSource.id);
      existingCtrl?.abort();
      const controller = new AbortController();
      kindsControllersRef.current.set(subSource.id, controller);

      setKindsLoadingBySource((prev) => {
        const next = new Set(prev);
        next.add(subSource.id);
        return next;
      });
      setKindsErrorBySource((prev) => {
        if (!prev.has(subSource.id)) return prev;
        const next = new Map(prev);
        next.delete(subSource.id);
        return next;
      });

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
      } catch (err) {
        if (controller.signal.aborted) return;
        const msg =
          err instanceof Error && err.message
            ? err.message
            : translateRef.current('Failed to load explore categories.');
        setKindsErrorBySource((prev) => {
          const next = new Map(prev);
          next.set(subSource.id, msg);
          return next;
        });
      } finally {
        if (kindsControllersRef.current.get(subSource.id) === controller) {
          kindsControllersRef.current.delete(subSource.id);
          setKindsLoadingBySource((prev) => {
            if (!prev.has(subSource.id)) return prev;
            const next = new Set(prev);
            next.delete(subSource.id);
            return next;
          });
        }
      }
    },
    [activeTarget],
  );

  // Lazy-fetch kinds for any currently expanded external explore source that hasn't loaded yet.
  useEffect(() => {
    if (!catalogResolved || !isExternalSelected || allExternalExploreSources.length === 0) return;

    const visibleSources: ExploreSource[] = [];
    if (uaaExploreSource) visibleSources.push(uaaExploreSource);
    if (zlibExploreSource) visibleSources.push(zlibExploreSource);
    for (const src of filteredBookSourceSections) {
      visibleSources.push(src);
    }

    for (const src of visibleSources) {
      if (!src.hasKinds) continue;
      if (collapsedBySource[src.id]) continue;
      if (
        kindsBySource.has(src.id) ||
        kindsLoadingBySource.has(src.id) ||
        kindsErrorBySource.has(src.id)
      ) {
        continue;
      }
      void fetchKindsForSubSource(src, false);
    }
  }, [
    catalogResolved,
    isExternalSelected,
    allExternalExploreSources,
    uaaExploreSource,
    zlibExploreSource,
    filteredBookSourceSections,
    collapsedBySource,
    kindsBySource,
    kindsLoadingBySource,
    kindsErrorBySource,
    fetchKindsForSubSource,
  ]);

  const handleToggleExploreSourceCollapse = useCallback(
    (src: ExploreSource, nextCollapsed: boolean) => {
      setCollapsedBySource((prev) => ({ ...prev, [src.id]: nextCollapsed }));
      writeCollapsePreference(
        `bookroom:catalog:ext:collapse:${selectedSourceId}:src:${src.id}`,
        nextCollapsed,
      );
      if (
        !nextCollapsed &&
        src.hasKinds &&
        !kindsBySource.has(src.id) &&
        !kindsLoadingBySource.has(src.id)
      ) {
        void fetchKindsForSubSource(src, false);
      }
    },
    [selectedSourceId, kindsBySource, kindsLoadingBySource, fetchKindsForSubSource],
  );

  const handleSelectExternalExploreKind = useCallback(
    (source: ExploreSource, kind: ExploreKind) => {
      setActionMessage(null);
      setScopeHint(null);
      setLoadMoreError(null);
      setQueryInput('');
      setAppliedQuery('');
      setShowExternalActionDrawer(false);
      setActiveExternalExplore((prev) => {
        if (prev && prev.source.id === source.id && prev.kind.id === kind.id) {
          setBooksReloadNonce((n) => n + 1);
          return prev;
        }
        return { source, kind };
      });
    },
    [],
  );

  const handleSelectCatalogScopeBubble = useCallback(
    (channel: RemoteSubSource | null, format = '') => {
      setSearchScopeChannel(channel);
      setSearchScopeFormat(format);
      setActiveExternalExplore(null);
      setActionMessage(null);
      const trimmed = queryInput.trim();
      if (trimmed) {
        setScopeHint(null);
        setAppliedQuery(trimmed);
        setBooksReloadNonce((n) => n + 1);
      } else {
        const scopeLabel = channel
          ? format
            ? `${channel.name} · ${format}`
            : channel.name
          : format || translateRef.current('All');
        setScopeHint(
          translateRef.current(
            'Scope active: {{scope}}. Type a keyword above and press Enter to search.',
            {
              scope: scopeLabel,
            },
          ),
        );
        searchInputRef.current?.focus();
      }
    },
    [queryInput],
  );

  const handleRunExploreAction = useCallback(
    async (subSource: ExploreSource, kind: ExploreKind, newValue?: string) => {
      actionControllerRef.current?.abort();
      const controller = new AbortController();
      actionControllerRef.current = controller;

      const targetSourceId = subSource.id;
      const existingKinds = kindsBySource.get(targetSourceId) ?? subSource.kinds ?? [];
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

        const nextKindsForPruning = resp?.kinds?.length ? resp.kinds : existingKinds;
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
            void fetchKindsForSubSource(subSource, true);
          }
          if (resp.message) {
            setActionMessage(resp.message);
          }
        }
        if (activeExternalExplore?.source.id === targetSourceId) {
          setBooksReloadNonce((n) => n + 1);
        }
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
    [
      activeTarget,
      kindsBySource,
      kindValuesBySource,
      fetchKindsForSubSource,
      activeExternalExplore,
      _,
    ],
  );

  // Determine whether we are currently in Results View vs Discovery (Bubbles-Only) View.
  const isSearchOnlyEmptyExternal = Boolean(
    catalogResolved &&
      isExternalSelected &&
      catalogChannels.length === 0 &&
      allExternalExploreSources.length === 0,
  );
  const isPrimaryResultsOpen = Boolean(
    !isExternalSelected &&
      catalogResolved &&
      (selectedShelf !== null ||
        selectedTag !== null ||
        showAllPrimaryBooks ||
        Boolean(appliedQuery) ||
        !hasPrimaryFacets),
  );
  const isExternalResultsOpen = Boolean(
    isExternalSelected &&
      catalogResolved &&
      (Boolean(activeExternalExplore) || Boolean(appliedQuery)),
  );
  const isResultsView = isPrimaryResultsOpen || isExternalResultsOpen;

  const primaryOrder: ServerLibraryOrder = primarySortAsc ? 'asc' : 'desc';

  const fetchBooksPage = useCallback(
    async (cursor: string | undefined, signal: AbortSignal) => {
      if (isExternalSelected && selectedExternalSource) {
        if (appliedQuery) {
          const explicitSources = searchScopeChannel
            ? [searchScopeChannel.id]
            : selectedExternalSource.selectedSubSources?.map((s) => s.trim()).filter(Boolean);
          return await listExternalBooks(selectedExternalSource, {
            q: appliedQuery,
            format: searchScopeFormat || undefined,
            cursor,
            limit: SERVER_CATALOG_PAGE_SIZE,
            signal,
            ...(explicitSources && explicitSources.length > 0 ? { sources: explicitSources } : {}),
          });
        }
        if (activeExternalExplore) {
          const srcValues = kindValuesBySource.get(activeExternalExplore.source.id);
          return await listExploreBooks(
            activeTarget,
            {
              sourceId: activeExternalExplore.source.id,
              kindId: activeExternalExplore.kind.id,
              cursor,
              limit: SERVER_CATALOG_PAGE_SIZE,
              values: srcValues,
            },
            signal,
          );
        }
        return null;
      }

      // Primary BookRoom server library
      if (exploreCatalog) {
        const query: ExploreBooksQuery = {
          sourceId: exploreCatalog.sources[0]?.id,
          q: appliedQuery || undefined,
          shelf: selectedShelf ?? undefined,
          recursive: selectedShelf ? true : undefined,
          tag: selectedTag ?? undefined,
          sort: primarySortBy,
          order: primaryOrder,
          cursor,
          limit: SERVER_CATALOG_PAGE_SIZE,
        };
        const page = await listExploreBooks(activeTarget, query, signal);
        if (page) return page;
      }

      return await listLibraryBooks({
        q: appliedQuery || undefined,
        shelf: selectedShelf ?? undefined,
        recursive: selectedShelf ? true : undefined,
        tag: selectedTag ?? undefined,
        sort: primarySortBy,
        order: primaryOrder,
        cursor,
        limit: SERVER_CATALOG_PAGE_SIZE,
        signal,
      });
    },
    [
      isExternalSelected,
      selectedExternalSource,
      appliedQuery,
      searchScopeChannel,
      searchScopeFormat,
      activeExternalExplore,
      kindValuesBySource,
      activeTarget,
      exploreCatalog,
      selectedShelf,
      selectedTag,
      primarySortBy,
      primaryOrder,
    ],
  );

  // Fetch page 1 ONLY when in Results View (click bubble / search / fallback).
  useEffect(() => {
    if (waitingForExplicitExternalSource || missingExplicitExternalSource || !catalogResolved) {
      return;
    }

    if (!isResultsView) {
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
      setError(null);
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
    isResultsView,
    fetchBooksPage,
    booksReloadNonce,
    isExternalSelected,
    buildExternalCatalogBook,
  ]);

  const handleLoadMore = useCallback(() => {
    if (
      !isResultsView ||
      !nextCursor ||
      loadingMoreRef.current ||
      loadingMore ||
      loading ||
      catalogLoading
    ) {
      return;
    }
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
    isResultsView,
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
      !isResultsView ||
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
    isResultsView,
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
    if (
      !isResultsView ||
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
    isResultsView,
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

    const mapped = items.map((item) => {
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

    return isExternalSelected
      ? sortExternalResultRows(mapped, externalSortBy, externalSortAsc)
      : mapped;
  }, [
    items,
    synthByHash,
    libraryBooks,
    isExternalSelected,
    buildExternalCatalogBook,
    externalSortBy,
    externalSortAsc,
  ]);

  const primarySortOptions = useMemo<ReadonlyArray<SortMenuOption<ServerLibrarySort>>>(
    () => [
      { id: 'added', label: _('Recently Added'), defaultAscending: false },
      { id: 'updated', label: _('Recently Updated'), defaultAscending: false },
      { id: 'lastRead', label: _('Recently Read'), defaultAscending: false },
      { id: 'title', label: _('Title'), defaultAscending: true },
      { id: 'author', label: _('Author'), defaultAscending: true },
    ],
    [_],
  );

  const externalSortOptions = useMemo<ReadonlyArray<SortMenuOption<ExternalResultSortId>>>(
    () => [
      { id: 'default', label: _('Default Order'), disableDirection: true },
      { id: 'title', label: _('Title'), defaultAscending: true },
      { id: 'author', label: _('Author'), defaultAscending: true },
      { id: 'size', label: _('Size'), defaultAscending: false },
      { id: 'format', label: _('Format'), defaultAscending: true },
    ],
    [_],
  );

  const handleBackToDiscovery = useCallback(() => {
    setQueryInput('');
    setAppliedQuery('');
    setSelectedShelf(null);
    setSelectedTag(null);
    setShowAllPrimaryBooks(false);
    setShowPrimaryFacetDrawer(false);
    setActiveExternalExplore(null);
    setShowExternalActionDrawer(false);
    setActionMessage(null);
    setError(null);
    setLoadMoreError(null);
  }, []);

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

  const getDisplayValuesForSource = (sourceId: string): Record<string, string> | undefined => {
    const committed = kindValuesBySource.get(sourceId);
    const pending = pendingKindValuesBySource.get(sourceId);
    if (!pending) return committed;
    return { ...(committed ?? {}), ...pending };
  };

  const renderExploreSourceBody = (src: ExploreSource) => {
    const loadedKinds = kindsBySource.get(src.id) ?? src.kinds ?? [];
    const isLoadingKinds = kindsLoadingBySource.has(src.id);
    const errMsg = kindsErrorBySource.get(src.id);

    if (isLoadingKinds && loadedKinds.length === 0) {
      return (
        <div className='text-base-content/60 flex items-center gap-2 py-2 text-xs'>
          <span className='loading loading-spinner loading-xs' aria-hidden='true' />
          <span>{_('Loading…')}</span>
        </div>
      );
    }

    if (errMsg && loadedKinds.length === 0) {
      return (
        <div className='flex flex-wrap items-center gap-2 py-1'>
          <ChipButton
            label={errMsg}
            variant='error'
            onClick={() => void fetchKindsForSubSource(src, true)}
            className='max-w-full!'
          />
          <button
            type='button'
            onClick={() => void fetchKindsForSubSource(src, true)}
            className='btn btn-outline btn-xs eink-bordered h-8 min-h-8 gap-1 rounded-full px-3 text-xs'
          >
            <MdRefresh aria-hidden='true' className='h-3.5 w-3.5' />
            <span>{_('Retry')}</span>
          </button>
        </div>
      );
    }

    if (loadedKinds.length === 0) {
      return (
        <p className='text-base-content/55 py-1 text-xs'>{_('No explore categories available.')}</p>
      );
    }

    return (
      <ExploreKindGrid
        kinds={loadedKinds}
        selectedKindId={
          activeExternalExplore?.source.id === src.id ? activeExternalExplore.kind.id : undefined
        }
        values={getDisplayValuesForSource(src.id)}
        busyKindId={busyActionKindId}
        onSelectUrlKind={(kind) => handleSelectExternalExploreKind(src, kind)}
        onRunAction={(kind, val) => handleRunExploreAction(src, kind, val)}
        onRetry={() => void fetchKindsForSubSource(src, true)}
      />
    );
  };

  const renderPrimaryDiscoverySections = () => (
    <div className='flex w-full min-w-0 flex-col gap-2.5 sm:gap-3'>
      <ChipSection
        title={_('Categories')}
        count={primaryShelves.length}
        storageKey='bookroom:catalog:primary:collapse:categories'
        data-testid='catalog-primary-categories'
        headerActions={
          !showAllPrimaryBooks ? (
            <button
              type='button'
              onClick={() => {
                setShowAllPrimaryBooks(true);
                setSelectedShelf(null);
                setSelectedTag(null);
                setShowPrimaryFacetDrawer(false);
              }}
              className='btn btn-ghost btn-xs text-primary h-7 min-h-7 rounded-full px-2.5 text-xs font-medium'
            >
              {_('All Books')}
            </button>
          ) : undefined
        }
      >
        {primaryShelves.length > 0 ? (
          <ChipGroup aria-label={_('Categories')}>
            {primaryShelves.map((opt) => {
              const isSelected = selectedShelf === opt.value;
              return (
                <ChipButton
                  key={opt.value}
                  label={opt.label}
                  count={opt.count}
                  selected={isSelected}
                  onClick={() => {
                    setSelectedShelf(isSelected ? null : opt.value);
                    setShowAllPrimaryBooks(false);
                  }}
                />
              );
            })}
          </ChipGroup>
        ) : (
          <p className='text-base-content/55 py-1 text-xs'>{_('No categories yet')}</p>
        )}
      </ChipSection>

      <ChipSection
        title={_('Tags')}
        count={primaryTags.length}
        storageKey='bookroom:catalog:primary:collapse:tags'
        data-testid='catalog-primary-tags'
      >
        {primaryTags.length > 0 ? (
          <ChipGroup aria-label={_('Tags')}>
            {primaryTags.map((opt) => {
              const isSelected = selectedTag === opt.value;
              return (
                <ChipButton
                  key={opt.value}
                  label={opt.label}
                  count={opt.count}
                  selected={isSelected}
                  onClick={() => {
                    setSelectedTag(isSelected ? null : opt.value);
                    setShowAllPrimaryBooks(false);
                  }}
                />
              );
            })}
          </ChipGroup>
        ) : (
          <p className='text-base-content/55 py-1 text-xs'>{_('No tags yet')}</p>
        )}
      </ChipSection>
    </div>
  );

  const searchPlaceholder = isExternalSelected
    ? searchScopeChannel
      ? searchScopeFormat
        ? _('Search in {{source}} ({{format}})…', {
            source: searchScopeChannel.name,
            format: searchScopeFormat,
          })
        : _('Search in {{source}}…', { source: searchScopeChannel.name })
      : _('Search across all sources…')
    : _('Search title, author, or series…');

  const activeExploreSourceKinds = activeExternalExplore
    ? (kindsBySource.get(activeExternalExplore.source.id) ??
      activeExternalExplore.source.kinds ??
      [])
    : [];
  const activeExploreHasActions = hasInteractiveActionKinds(activeExploreSourceKinds);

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
            {isResultsView &&
              !loading &&
              !catalogLoading &&
              !waitingForExplicitExternalSource &&
              !missingExplicitExternalSource &&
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

      <div className='flex min-h-0 flex-1 overflow-hidden'>
        <BrowseNavSidebar activeRoute='catalog' onNavigate={(href) => router.push(href)} />
        <div className='flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden'>
          {/* Minimal Top Search + Source Switcher Bar */}
          {!missingExplicitExternalSource && !waitingForExplicitExternalSource && (
            <div className='border-base-300/70 bg-base-200/35 shrink-0 border-b px-3 py-2.5 sm:px-5 sm:py-3'>
              <div className='mx-auto flex w-full max-w-6xl flex-col gap-2'>
                {selectableExternalSources.length > 0 && (
                  <div
                    role='tablist'
                    aria-label={_('Browse source')}
                    className='no-scrollbar flex items-center gap-1.5 overflow-x-auto pb-0.5'
                  >
                    {(user || selectedSourceId === PRIMARY_SOURCE_ID) && (
                      <button
                        type='button'
                        role='tab'
                        aria-selected={selectedSourceId === PRIMARY_SOURCE_ID}
                        onClick={() => handleChangeTopSource(PRIMARY_SOURCE_ID)}
                        className={clsx(
                          'inline-flex h-8 min-h-8 shrink-0 items-center rounded-full border px-3 text-xs font-medium whitespace-nowrap transition-colors',
                          selectedSourceId === PRIMARY_SOURCE_ID
                            ? 'border-primary not-eink:bg-primary not-eink:text-primary-content eink-contrast font-semibold'
                            : 'eink-bordered border-base-300 bg-base-100 hover:bg-base-200 text-base-content/85',
                        )}
                      >
                        {_('Main Library')}
                      </button>
                    )}
                    {selectableExternalSources.map((src) => {
                      const isActive = selectedSourceId === src.id;
                      return (
                        <button
                          key={src.id}
                          type='button'
                          role='tab'
                          aria-selected={isActive}
                          onClick={() => handleChangeTopSource(src.id)}
                          className={clsx(
                            'inline-flex h-8 min-h-8 max-w-44 shrink-0 items-center rounded-full border px-3 text-xs font-medium transition-colors',
                            isActive
                              ? 'border-primary not-eink:bg-primary not-eink:text-primary-content eink-contrast font-semibold'
                              : 'eink-bordered border-base-300 bg-base-100 hover:bg-base-200 text-base-content/85',
                          )}
                        >
                          <span className='truncate'>{src.name}</span>
                        </button>
                      );
                    })}
                  </div>
                )}

                {!isSearchOnlyEmptyExternal && (
                  <div className='flex items-center gap-2'>
                    <div className='relative flex min-w-0 flex-1 items-center'>
                      <FaSearch
                        aria-hidden='true'
                        className='text-base-content/45 pointer-events-none absolute start-3.5 h-3.5 w-3.5'
                      />
                      <input
                        ref={searchInputRef}
                        type='text'
                        value={queryInput}
                        onChange={(e) => setQueryInput(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.nativeEvent.isComposing) return;
                          if (e.key === 'Enter') {
                            const trimmed = queryInput.trim();
                            setAppliedQuery(trimmed);
                            if (trimmed) setScopeHint(null);
                            if (
                              appService?.isMobileApp ||
                              (typeof window !== 'undefined' && window.innerWidth < 640)
                            ) {
                              searchInputRef.current?.blur();
                            }
                          }
                        }}
                        placeholder={searchPlaceholder}
                        aria-label={_('Search BookRoom Library')}
                        spellCheck='false'
                        className='input input-bordered input-sm eink-bordered bg-base-100 h-9 min-h-9 w-full rounded-full ps-9 pe-9 text-sm'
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
                          className='text-base-content/45 hover:text-base-content/75 absolute end-2.5 flex h-6 w-6 items-center justify-center'
                        >
                          <IoMdCloseCircle aria-hidden='true' className='h-4 w-4' />
                        </button>
                      )}
                    </div>
                  </div>
                )}

                {isExternalSelected &&
                  (searchScopeChannel || searchScopeFormat) &&
                  !isResultsView && (
                    <div className='flex flex-wrap items-center gap-1.5 text-xs'>
                      <button
                        type='button'
                        onClick={() => {
                          setSearchScopeChannel(null);
                          setSearchScopeFormat('');
                          setScopeHint(null);
                        }}
                        className='border-primary/40 bg-primary/10 text-primary inline-flex h-7 items-center gap-1 rounded-full border px-2.5 text-xs font-medium'
                      >
                        <span className='truncate'>
                          {[searchScopeChannel?.name, searchScopeFormat]
                            .filter(Boolean)
                            .join(' · ')}
                        </span>
                        <MdClose aria-hidden='true' className='h-3.5 w-3.5 shrink-0' />
                      </button>
                      {scopeHint && <span className='text-base-content/65'>{scopeHint}</span>}
                    </div>
                  )}
              </div>
            </div>
          )}

          {/* Results View Compact Header Bar (Back + Active Filters + Single Sort Button) */}
          {isResultsView && !missingExplicitExternalSource && !waitingForExplicitExternalSource && (
            <div
              data-testid='catalog-results-bar'
              className='border-base-300/70 bg-base-100 shrink-0 border-b px-3 py-2 sm:px-5'
            >
              <div className='mx-auto flex w-full max-w-6xl flex-col gap-2'>
                <div className='flex flex-wrap items-center justify-between gap-2'>
                  <div className='flex min-w-0 flex-1 flex-wrap items-center gap-1.5'>
                    {(isExternalSelected || hasPrimaryFacets) && (
                      <button
                        type='button'
                        onClick={handleBackToDiscovery}
                        className={clsx(
                          'eink-bordered border-base-300 bg-base-100 hover:bg-base-200/80 text-base-content',
                          'inline-flex h-8 min-h-8 shrink-0 items-center gap-1 rounded-full border px-2.5 text-xs font-medium transition-colors',
                        )}
                      >
                        <IoChevronBack aria-hidden='true' className='h-3.5 w-3.5 shrink-0' />
                        <span>
                          {isExternalSelected ? _('Back to Discover') : _('Back to Categories')}
                        </span>
                      </button>
                    )}

                    {!isExternalSelected && selectedShelf && (
                      <button
                        type='button'
                        onClick={() => setSelectedShelf(null)}
                        className='border-primary/40 bg-primary/10 text-primary inline-flex h-7 max-w-44 items-center gap-1 rounded-full border px-2.5 text-xs font-medium'
                      >
                        <span className='truncate'>
                          {_('Category')}: {selectedShelf}
                        </span>
                        <MdClose aria-hidden='true' className='h-3.5 w-3.5 shrink-0' />
                      </button>
                    )}

                    {!isExternalSelected && selectedTag && (
                      <button
                        type='button'
                        onClick={() => setSelectedTag(null)}
                        className='border-primary/40 bg-primary/10 text-primary inline-flex h-7 max-w-44 items-center gap-1 rounded-full border px-2.5 text-xs font-medium'
                      >
                        <span className='truncate'>
                          {_('Tag')}: {selectedTag}
                        </span>
                        <MdClose aria-hidden='true' className='h-3.5 w-3.5 shrink-0' />
                      </button>
                    )}

                    {!isExternalSelected && hasPrimaryFacets && (
                      <button
                        type='button'
                        aria-expanded={showPrimaryFacetDrawer}
                        onClick={() => setShowPrimaryFacetDrawer((v) => !v)}
                        className={clsx(
                          'eink-bordered border-base-300 inline-flex h-7 min-h-7 items-center gap-1 rounded-full border px-2.5 text-xs font-medium transition-colors',
                          showPrimaryFacetDrawer
                            ? 'border-primary bg-primary/10 text-primary'
                            : 'bg-base-100 hover:bg-base-200 text-base-content/80',
                        )}
                      >
                        <MdFilterList aria-hidden='true' className='h-3.5 w-3.5' />
                        <span>{_('Filters')}</span>
                      </button>
                    )}

                    {isExternalSelected && activeExternalExplore && !appliedQuery && (
                      <span className='border-primary/40 bg-primary/10 text-primary inline-flex h-7 max-w-56 items-center gap-1 rounded-full border px-2.5 text-xs font-medium'>
                        <span className='truncate'>
                          {activeExternalExplore.source.name} ·{' '}
                          {activeExternalExplore.kind.displayName ||
                            activeExternalExplore.kind.title}
                        </span>
                      </span>
                    )}

                    {isExternalSelected && appliedQuery && (
                      <span className='border-primary/40 bg-primary/10 text-primary inline-flex h-7 max-w-56 items-center gap-1 rounded-full border px-2.5 text-xs font-medium'>
                        <span className='truncate'>
                          {[searchScopeChannel?.name, searchScopeFormat, appliedQuery]
                            .filter(Boolean)
                            .join(' · ')}
                        </span>
                      </span>
                    )}

                    {isExternalSelected &&
                      activeExternalExplore &&
                      !appliedQuery &&
                      activeExploreHasActions && (
                        <button
                          type='button'
                          aria-expanded={showExternalActionDrawer}
                          onClick={() => setShowExternalActionDrawer((v) => !v)}
                          className={clsx(
                            'eink-bordered border-base-300 inline-flex h-7 min-h-7 items-center gap-1 rounded-full border px-2.5 text-xs font-medium transition-colors',
                            showExternalActionDrawer
                              ? 'border-primary bg-primary/10 text-primary'
                              : 'bg-base-100 hover:bg-base-200 text-base-content/80',
                          )}
                        >
                          <MdFilterList aria-hidden='true' className='h-3.5 w-3.5' />
                          <span>{_('Filters')}</span>
                        </button>
                      )}

                    {!loading && !error && (
                      <span className='text-base-content/60 text-xs tabular-nums'>
                        {_('{{count}} book(s)', { count: Math.max(total, resolvedRows.length) })}
                      </span>
                    )}
                  </div>

                  {isExternalSelected ? (
                    <SortMenu
                      options={externalSortOptions}
                      value={externalSortBy}
                      ascending={externalSortAsc}
                      onChange={(nextBy, nextAsc) => {
                        setExternalSortBy(nextBy);
                        setExternalSortAsc(nextAsc);
                      }}
                      ariaLabel={_('Sort by')}
                    />
                  ) : (
                    <SortMenu
                      options={primarySortOptions}
                      value={primarySortBy}
                      ascending={primarySortAsc}
                      onChange={(nextBy, nextAsc) => {
                        setPrimarySortBy(nextBy);
                        setPrimarySortAsc(nextAsc);
                      }}
                      ariaLabel={_('Sort by')}
                    />
                  )}
                </div>

                {!isExternalSelected && showPrimaryFacetDrawer && (
                  <div className='max-h-[34dvh] overflow-y-auto pt-1'>
                    {renderPrimaryDiscoverySections()}
                  </div>
                )}

                {isExternalSelected &&
                  activeExternalExplore &&
                  !appliedQuery &&
                  showExternalActionDrawer && (
                    <div className='border-base-300/60 bg-base-200/35 max-h-[30dvh] overflow-y-auto rounded-xl border p-2.5'>
                      {renderExploreSourceBody(activeExternalExplore.source)}
                    </div>
                  )}

                {actionMessage && (
                  <p role='status' className='text-base-content/70 text-xs'>
                    {actionMessage}
                  </p>
                )}
              </div>
            </div>
          )}

          {/* Main Content Area: Discovery Bubble Hub OR Book Results Gallery */}
          <main
            ref={scrollContainerRef}
            className='min-h-0 flex-1 overflow-y-auto px-3 py-3 sm:px-5 sm:py-4'
            style={getHorizontalInsetStyle(safeAreaInsets, isIPhoneDuo)}
          >
            {missingExplicitExternalSource ? (
              <div className='flex min-h-48 flex-col items-center justify-center gap-3 text-center'>
                <p className='text-base-content/75 max-w-md text-sm'>
                  {_('Search source not found.')}
                </p>
                <button
                  type='button'
                  onClick={handleClose}
                  className='btn btn-outline btn-sm rounded-lg'
                >
                  {_('Go Back')}
                </button>
              </div>
            ) : waitingForExplicitExternalSource ||
              catalogLoading ||
              (isResultsView && loading && resolvedRows.length === 0) ? (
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
            ) : isSearchOnlyEmptyExternal ? (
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
            ) : !isResultsView ? (
              /* Discovery View (Bubbles Only — NO Books Rendered Until Clicked) */
              <div
                data-testid='catalog-discovery-view'
                className='mx-auto flex w-full max-w-6xl flex-col gap-3'
              >
                {!isExternalSelected ? (
                  <>
                    {renderPrimaryDiscoverySections()}
                    <div className='text-base-content/60 flex flex-col items-center justify-center gap-2 px-4 py-5 text-center'>
                      <PiBooks aria-hidden='true' className='text-base-content/35 h-8 w-8' />
                      <p className='max-w-md text-xs sm:text-sm'>
                        {_(
                          'Select a category or tag above to view books, or search from the top bar.',
                        )}
                      </p>
                      <button
                        type='button'
                        onClick={() => setShowAllPrimaryBooks(true)}
                        className='btn btn-outline btn-sm eink-bordered h-8 min-h-8 rounded-full px-3.5 text-xs font-medium'
                      >
                        {_('Browse All Books')}
                      </button>
                    </div>
                  </>
                ) : (
                  <>
                    {/* 1. 【聚合搜索源】 */}
                    {catalogChannels.length > 0 && (
                      <ChipSection
                        title={_('Aggregated Search Sources')}
                        count={catalogChannels.length + 1}
                        storageKey={`bookroom:catalog:ext:collapse:${selectedSourceId}:aggregator`}
                        data-testid='catalog-section-aggregator'
                      >
                        <ChipGroup aria-label={_('Aggregated Search Sources')}>
                          <ChipButton
                            label={_('All')}
                            selected={searchScopeChannel === null && !searchScopeFormat}
                            onClick={() => handleSelectCatalogScopeBubble(null, '')}
                          />
                          {catalogChannels.map((ch) => {
                            const callable = isSubSourceCallable(ch);
                            const isPaused = ch.status === 'paused';
                            const isSelected =
                              searchScopeChannel?.id === ch.id && !searchScopeFormat;
                            return (
                              <ChipButton
                                key={ch.id}
                                label={ch.name}
                                selected={isSelected}
                                disabled={!callable}
                                variant={!callable || isPaused ? 'muted' : 'default'}
                                title={ch.disabledReason || ch.description || ch.name}
                                trailing={
                                  isPaused ? (
                                    <span
                                      aria-hidden='true'
                                      className='bg-warning inline-block h-1.5 w-1.5 rounded-full'
                                    />
                                  ) : undefined
                                }
                                onClick={() => handleSelectCatalogScopeBubble(ch, '')}
                              />
                            );
                          })}
                        </ChipGroup>
                      </ChipSection>
                    )}

                    {/* 2. 【UAA】 */}
                    {(uaaExploreSource || uaaChannel) && (
                      <ChipSection
                        title={uaaExploreSource?.name || uaaChannel?.name || 'UAA'}
                        count={
                          uaaExploreSource
                            ? countBrowsableKinds(
                                kindsBySource.get(uaaExploreSource.id) ?? uaaExploreSource.kinds,
                              )
                            : UAA_FORMAT_BUBBLES.length + 1
                        }
                        collapsed={
                          uaaExploreSource
                            ? Boolean(collapsedBySource[uaaExploreSource.id])
                            : undefined
                        }
                        onCollapsedChange={
                          uaaExploreSource
                            ? (next) => handleToggleExploreSourceCollapse(uaaExploreSource, next)
                            : undefined
                        }
                        storageKey={
                          uaaExploreSource
                            ? undefined
                            : `bookroom:catalog:ext:collapse:${selectedSourceId}:uaa`
                        }
                        data-testid='catalog-section-uaa'
                        headerActions={
                          uaaExploreSource?.hasKinds ? (
                            <button
                              type='button'
                              aria-label={_('Refresh')}
                              title={_('Refresh')}
                              disabled={kindsLoadingBySource.has(uaaExploreSource.id)}
                              onClick={() => void fetchKindsForSubSource(uaaExploreSource, true)}
                              className='btn btn-ghost btn-xs h-7 min-h-7 w-7 rounded-full p-0'
                            >
                              <MdRefresh
                                aria-hidden='true'
                                className={clsx(
                                  'h-4 w-4',
                                  kindsLoadingBySource.has(uaaExploreSource.id) && 'animate-spin',
                                )}
                              />
                            </button>
                          ) : undefined
                        }
                      >
                        {uaaExploreSource ? (
                          renderExploreSourceBody(uaaExploreSource)
                        ) : (
                          <ChipGroup aria-label={uaaChannel?.name || 'UAA'}>
                            <ChipButton
                              label={_('All Categories')}
                              selected={
                                searchScopeChannel?.id === uaaChannel!.id && !searchScopeFormat
                              }
                              disabled={!isSubSourceCallable(uaaChannel!)}
                              variant={isSubSourceCallable(uaaChannel!) ? 'default' : 'muted'}
                              onClick={() => handleSelectCatalogScopeBubble(uaaChannel!, '')}
                            />
                            {UAA_FORMAT_BUBBLES.map((fmt) => (
                              <ChipButton
                                key={fmt}
                                label={fmt}
                                selected={
                                  searchScopeChannel?.id === uaaChannel!.id &&
                                  searchScopeFormat === fmt
                                }
                                disabled={!isSubSourceCallable(uaaChannel!)}
                                variant={isSubSourceCallable(uaaChannel!) ? 'default' : 'muted'}
                                onClick={() => handleSelectCatalogScopeBubble(uaaChannel!, fmt)}
                              />
                            ))}
                          </ChipGroup>
                        )}
                      </ChipSection>
                    )}

                    {/* 3. 【ZLIB】 */}
                    {(zlibExploreSource || zlibChannel) &&
                      (() => {
                        const zlibTitle = zlibExploreSource?.name || 'ZLIB';
                        const showZlibBadge =
                          Boolean(zlibChannel?.name) &&
                          zlibChannel!.name.trim().toLowerCase() !== zlibTitle.trim().toLowerCase();
                        return (
                          <ChipSection
                            title={zlibTitle}
                            badge={
                              showZlibBadge ? (
                                <span className='badge badge-ghost badge-xs text-base-content/60'>
                                  {zlibChannel!.name}
                                </span>
                              ) : undefined
                            }
                            count={
                              zlibExploreSource
                                ? countBrowsableKinds(
                                    kindsBySource.get(zlibExploreSource.id) ??
                                      zlibExploreSource.kinds,
                                  )
                                : ZLIB_FORMAT_BUBBLES.length + 1
                            }
                            collapsed={
                              zlibExploreSource
                                ? Boolean(collapsedBySource[zlibExploreSource.id])
                                : undefined
                            }
                            onCollapsedChange={
                              zlibExploreSource
                                ? (next) =>
                                    handleToggleExploreSourceCollapse(zlibExploreSource, next)
                                : undefined
                            }
                            storageKey={
                              zlibExploreSource
                                ? undefined
                                : `bookroom:catalog:ext:collapse:${selectedSourceId}:zlib`
                            }
                            data-testid='catalog-section-zlib'
                            headerActions={
                              zlibExploreSource?.hasKinds ? (
                                <button
                                  type='button'
                                  aria-label={_('Refresh')}
                                  title={_('Refresh')}
                                  disabled={kindsLoadingBySource.has(zlibExploreSource.id)}
                                  onClick={() =>
                                    void fetchKindsForSubSource(zlibExploreSource, true)
                                  }
                                  className='btn btn-ghost btn-xs h-7 min-h-7 w-7 rounded-full p-0'
                                >
                                  <MdRefresh
                                    aria-hidden='true'
                                    className={clsx(
                                      'h-4 w-4',
                                      kindsLoadingBySource.has(zlibExploreSource.id) &&
                                        'animate-spin',
                                    )}
                                  />
                                </button>
                              ) : undefined
                            }
                          >
                            {zlibExploreSource ? (
                              renderExploreSourceBody(zlibExploreSource)
                            ) : (
                              <ChipGroup aria-label='ZLIB'>
                                <ChipButton
                                  label={_('All Formats')}
                                  selected={
                                    searchScopeChannel?.id === zlibChannel!.id && !searchScopeFormat
                                  }
                                  disabled={!isSubSourceCallable(zlibChannel!)}
                                  variant={isSubSourceCallable(zlibChannel!) ? 'default' : 'muted'}
                                  onClick={() => handleSelectCatalogScopeBubble(zlibChannel!, '')}
                                />
                                {ZLIB_FORMAT_BUBBLES.map((fmt) => (
                                  <ChipButton
                                    key={fmt}
                                    label={fmt}
                                    selected={
                                      searchScopeChannel?.id === zlibChannel!.id &&
                                      searchScopeFormat === fmt
                                    }
                                    disabled={!isSubSourceCallable(zlibChannel!)}
                                    variant={
                                      isSubSourceCallable(zlibChannel!) ? 'default' : 'muted'
                                    }
                                    onClick={() =>
                                      handleSelectCatalogScopeBubble(zlibChannel!, fmt)
                                    }
                                  />
                                ))}
                              </ChipGroup>
                            )}
                          </ChipSection>
                        );
                      })()}

                    {/* Optional source-group filter pills when multiple Legado groups exist */}
                    {sourceGroupOptions.length > 1 && (
                      <ChipGroup aria-label={_('Book Source')} className='px-0.5'>
                        <ChipButton
                          label={_('All')}
                          count={bookSourceSections.length}
                          selected={selectedSourceGroup === ''}
                          onClick={() => setSelectedSourceGroup('')}
                        />
                        {sourceGroupOptions.map((grp) => (
                          <ChipButton
                            key={grp.value}
                            label={grp.label}
                            count={grp.count}
                            selected={selectedSourceGroup === grp.value}
                            onClick={() =>
                              setSelectedSourceGroup(
                                selectedSourceGroup === grp.value ? '' : grp.value,
                              )
                            }
                          />
                        ))}
                      </ChipGroup>
                    )}

                    {/* 4. 【阅读书源 · <书源名>】 — each Legado / SDK explore source as an independent collapsible section */}
                    {filteredBookSourceSections.map((src) => {
                      const loadedKinds = kindsBySource.get(src.id) ?? src.kinds;
                      const isCollapsed = Boolean(collapsedBySource[src.id]);
                      const isLoadingKinds = kindsLoadingBySource.has(src.id);
                      const badgeText = formatExploreSourceBadge(
                        src.kind,
                        _('Book Source'),
                        src.group,
                        src.name,
                      );
                      return (
                        <ChipSection
                          key={src.id}
                          title={src.name}
                          badge={
                            badgeText ? (
                              <span className='badge badge-ghost badge-xs text-base-content/60 max-w-28 truncate'>
                                {badgeText}
                              </span>
                            ) : undefined
                          }
                          count={countBrowsableKinds(loadedKinds)}
                          collapsed={isCollapsed}
                          onCollapsedChange={(next) => handleToggleExploreSourceCollapse(src, next)}
                          data-testid={`catalog-section-source-${src.id}`}
                          headerActions={
                            src.hasKinds ? (
                              <button
                                type='button'
                                aria-label={`${_('Refresh')} ${src.name}`}
                                title={_('Refresh')}
                                disabled={isLoadingKinds}
                                onClick={() => void fetchKindsForSubSource(src, true)}
                                className='btn btn-ghost btn-xs h-7 min-h-7 w-7 rounded-full p-0'
                              >
                                <MdRefresh
                                  aria-hidden='true'
                                  className={clsx('h-4 w-4', isLoadingKinds && 'animate-spin')}
                                />
                              </button>
                            ) : undefined
                          }
                        >
                          {renderExploreSourceBody(src)}
                        </ChipSection>
                      );
                    })}

                    {actionMessage && (
                      <p role='status' className='text-base-content/70 px-1 text-xs'>
                        {actionMessage}
                      </p>
                    )}

                    <div className='text-base-content/55 flex flex-col items-center justify-center gap-1.5 px-4 py-4 text-center'>
                      <p className='max-w-md text-xs'>
                        {_(
                          'Select a source bubble above to browse books, or enter a keyword in the top search bar.',
                        )}
                      </p>
                    </div>
                  </>
                )}
              </div>
            ) : resolvedRows.length === 0 ? (
              <div className='flex min-h-48 flex-col items-center justify-center gap-3 text-center'>
                <PiBooks aria-hidden='true' className='text-base-content/40 h-10 w-10' />
                <p className='text-base-content/70 text-sm'>
                  {_('No matching books found in BookRoom library.')}
                </p>
                {(isExternalSelected || hasPrimaryFacets) && (
                  <button
                    type='button'
                    onClick={handleBackToDiscovery}
                    className='btn btn-outline btn-sm rounded-full px-4'
                  >
                    {isExternalSelected ? _('Back to Discover') : _('Clear filters')}
                  </button>
                )}
              </div>
            ) : (
              /* Book Results Gallery */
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
                      className='btn btn-outline btn-xs rounded-lg'
                    >
                      {_('Retry')}
                    </button>
                  </div>
                )}
                {nextCursor && !loadingMore && !loadMoreError && (
                  <div className='flex justify-center pt-3 pb-2'>
                    <button
                      type='button'
                      onClick={handleLoadMore}
                      className='btn btn-outline btn-sm rounded-lg'
                    >
                      {_('Load more')}
                    </button>
                  </div>
                )}
              </>
            )}
          </main>
        </div>
      </div>

      {openingBook && (
        <div className='fixed inset-0 z-50 flex items-center justify-center'>
          <Spinner loading />
        </div>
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

      <Toast />
    </div>
  );
};

export default BookRoomCatalogBrowser;
