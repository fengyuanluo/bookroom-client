import clsx from 'clsx';
import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { FaSearch } from 'react-icons/fa';
import { HiOutlineFolder } from 'react-icons/hi';
import { IoMdCloseCircle } from 'react-icons/io';
import { MdClose, MdMenuBook, MdOutlineCreateNewFolder } from 'react-icons/md';
import { PiBooks } from 'react-icons/pi';

import type { Book } from '@/types/book';
import { useOptionalAuth } from '@/context/AuthContext';
import { useOptionalEnv } from '@/context/EnvContext';
import { useTranslation } from '@/hooks/useTranslation';
import { useDeviceControlStore } from '@/store/deviceStore';
import { useLibraryStore } from '@/store/libraryStore';
import { useSearchSourceStore } from '@/store/searchSourceStore';
import { useSettingsStore } from '@/store/settingsStore';
import { eventDispatcher } from '@/utils/event';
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
import { listExternalBooks } from '@/services/bookroom/externalClient';
import { setSearchBookRuntimeData, type AggregatedSearchWork } from '@/services/search/types';
import {
  computeWorkKey,
  createExternalBookFromCandidate,
  serverBookToCandidates,
} from '@/services/search/workGrouping';
import { formatAuthors, formatBytes, formatTitle } from '@/utils/book';
import BookCover from '@/components/BookCover';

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

  const [queryInput, setQueryInput] = useState('');
  const [appliedQuery, setAppliedQuery] = useState('');
  const [sortId, setSortId] = useState<SortOptionId>('added:desc');
  const [formatFilter, setFormatFilter] = useState<string>('');
  const [items, setItems] = useState<ServerBook[]>([]);
  const [synthByHash, setSynthByHash] = useState<Map<string, Book>>(() => new Map());
  const [total, setTotal] = useState(0);
  const [nextCursor, setNextCursor] = useState<string | undefined>(undefined);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);

  const loadMoreControllerRef = useRef<AbortController | null>(null);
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
        event.preventDefault();
        event.stopPropagation();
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

  // Fetch page 1 whenever the dialog opens, source changes, or filters/sort change.
  useEffect(() => {
    if (!isOpen) return;
    loadMoreControllerRef.current?.abort();
    loadMoreControllerRef.current = null;
    setLoadingMore(false);

    const controller = new AbortController();
    setLoading(true);
    setError(null);

    void (async () => {
      try {
        const queryArgs = {
          q: appliedQuery || undefined,
          format: formatFilter || undefined,
          sort: sortConfig.sort,
          order: sortConfig.order,
          limit: SERVER_CATALOG_PAGE_SIZE,
          signal: controller.signal,
        };
        const page = isExternalSelected
          ? await listExternalBooks(selectedExternalSource!, queryArgs)
          : await listLibraryBooks(queryArgs);
        if (controller.signal.aborted) return;
        if (!page) {
          setItems([]);
          setSynthByHash(new Map());
          setTotal(0);
          setNextCursor(undefined);
          setError(translateRef.current('Unable to connect to BookRoom library.'));
          return;
        }
        const supported = page.items.filter((item) => isSupportedServerFormat(item.format));
        const nextSynth = new Map<string, Book>();
        for (const item of supported) {
          nextSynth.set(
            item.hash,
            isExternalSelected ? buildExternalCatalogBook(item) : serverBookToBook(item),
          );
        }
        setItems(supported);
        setSynthByHash(nextSynth);
        setTotal(page.total);
        setNextCursor(page.nextCursor);
      } catch (err) {
        if (controller.signal.aborted) return;
        setError(
          err instanceof Error && err.message
            ? err.message
            : translateRef.current('Unable to load BookRoom library.'),
        );
      } finally {
        if (!controller.signal.aborted) {
          setLoading(false);
        }
      }
    })();

    return () => {
      controller.abort();
    };
  }, [
    isOpen,
    appliedQuery,
    formatFilter,
    sortConfig,
    reloadNonce,
    isExternalSelected,
    selectedExternalSource,
    buildExternalCatalogBook,
  ]);

  useEffect(() => {
    return () => {
      loadMoreControllerRef.current?.abort();
      loadMoreControllerRef.current = null;
    };
  }, []);

  const handleLoadMore = useCallback(() => {
    if (!nextCursor || loadingMore || loading) return;
    loadMoreControllerRef.current?.abort();
    const controller = new AbortController();
    loadMoreControllerRef.current = controller;
    setLoadingMore(true);
    setError(null);
    const sentCursor = nextCursor;

    void (async () => {
      try {
        const queryArgs = {
          q: appliedQuery || undefined,
          format: formatFilter || undefined,
          sort: sortConfig.sort,
          order: sortConfig.order,
          cursor: sentCursor,
          limit: SERVER_CATALOG_PAGE_SIZE,
          signal: controller.signal,
        };
        const page = isExternalSelected
          ? await listExternalBooks(selectedExternalSource!, queryArgs)
          : await listLibraryBooks(queryArgs);
        if (controller.signal.aborted) return;
        if (!page) {
          setError(translateRef.current('Unable to load more books.'));
          return;
        }
        const supported = page.items.filter((item) => isSupportedServerFormat(item.format));
        setItems((prev) => {
          const seen = new Set(prev.map((item) => item.hash));
          const merged = [...prev];
          for (const item of supported) {
            if (!seen.has(item.hash)) {
              seen.add(item.hash);
              merged.push(item);
            }
          }
          return merged;
        });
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
        setTotal(page.total);
        setNextCursor(page.nextCursor === sentCursor ? undefined : page.nextCursor);
      } catch (err) {
        if (!controller.signal.aborted) {
          setError(
            err instanceof Error && err.message
              ? err.message
              : translateRef.current('Unable to load more books.'),
          );
        }
      } finally {
        if (loadMoreControllerRef.current === controller) {
          loadMoreControllerRef.current = null;
          setLoadingMore(false);
        }
      }
    })();
  }, [
    appliedQuery,
    formatFilter,
    loading,
    loadingMore,
    nextCursor,
    sortConfig,
    isExternalSelected,
    selectedExternalSource,
    buildExternalCatalogBook,
  ]);

  useEffect(() => {
    if (
      !isOpen ||
      !nextCursor ||
      loadingMore ||
      loading ||
      error ||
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
      { root, rootMargin: '300px 0px' },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [isOpen, nextCursor, loadingMore, loading, error, handleLoadMore]);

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

  const hasFilters = Boolean(appliedQuery || formatFilter);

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
          'flex max-h-[88dvh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl border shadow-2xl',
        )}
      >
        {/* Header */}
        <div className='border-base-300 flex shrink-0 items-center justify-between gap-3 border-b px-4 py-3 sm:px-5'>
          <div className='flex min-w-0 items-center gap-2.5'>
            <PiBooks aria-hidden='true' className='text-base-content/75 h-5 w-5 shrink-0' />
            <h2 id={titleId} className='truncate text-base font-semibold sm:text-lg'>
              {_('BookRoom Library')}
            </h2>
            {!loading && !error && (
              <span className='badge badge-ghost text-base-content/70 shrink-0 text-xs tabular-nums'>
                {_('{{count}} book(s)', { count: total })}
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
        <div className='border-base-300/70 bg-base-200/40 flex shrink-0 flex-wrap items-center gap-2 border-b px-4 py-3 sm:px-5'>
          {enabledExternalSources.length > 0 && (
            <select
              aria-label={_('Browse source')}
              value={selectedSourceId}
              onChange={(e) => setSelectedSourceId(e.target.value)}
              className='select select-bordered select-sm bg-base-100 h-9 rounded-lg text-xs sm:text-sm'
            >
              {user && <option value={PRIMARY_SOURCE_ID}>{_('Main Library')}</option>}
              {enabledExternalSources.map((src) => (
                <option key={src.id} value={src.id}>
                  {src.name}
                </option>
              ))}
            </select>
          )}
          <div className='relative flex min-w-[12rem] flex-1 items-center'>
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

          <select
            aria-label={_('Sort by')}
            value={sortId}
            onChange={(e) => setSortId(e.target.value as SortOptionId)}
            className='select select-bordered select-sm bg-base-100 h-9 rounded-lg text-xs sm:text-sm'
          >
            {SORT_OPTIONS.map((opt) => (
              <option key={opt.id} value={opt.id}>
                {sortLabel(opt.id)}
              </option>
            ))}
          </select>

          <select
            aria-label={_('Filter by format')}
            value={formatFilter}
            onChange={(e) => setFormatFilter(e.target.value)}
            className='select select-bordered select-sm bg-base-100 h-9 rounded-lg text-xs sm:text-sm'
          >
            <option value=''>{_('All Formats')}</option>
            {CATALOG_FORMATS.map((fmt) => (
              <option key={fmt} value={fmt}>
                {fmt}
              </option>
            ))}
          </select>
        </div>

        {/* Content */}
        <div ref={scrollContainerRef} className='min-h-0 flex-1 overflow-y-auto p-4 sm:p-5'>
          {loading && resolvedRows.length === 0 ? (
            <div className='flex min-h-48 flex-col items-center justify-center gap-3 text-center'>
              <span className='loading loading-spinner loading-md' aria-hidden='true' />
              <p className='text-base-content/65 text-sm'>{_('Loading BookRoom library…')}</p>
            </div>
          ) : error && resolvedRows.length === 0 ? (
            <div className='flex min-h-48 flex-col items-center justify-center gap-3 text-center'>
              <p className='text-base-content/75 max-w-md text-sm'>{error}</p>
              <button
                type='button'
                onClick={() => setReloadNonce((n) => n + 1)}
                className='btn btn-outline btn-sm rounded-lg'
              >
                {_('Retry')}
              </button>
            </div>
          ) : resolvedRows.length === 0 ? (
            <div className='flex min-h-48 flex-col items-center justify-center gap-3 text-center'>
              <PiBooks aria-hidden='true' className='text-base-content/40 h-10 w-10' />
              <p className='text-base-content/70 text-sm'>
                {hasFilters
                  ? _('No matching books found in BookRoom library.')
                  : _('The BookRoom library has no books yet.')}
              </p>
              {hasFilters && (
                <button
                  type='button'
                  onClick={() => {
                    setQueryInput('');
                    setAppliedQuery('');
                    setFormatFilter('');
                  }}
                  className='btn btn-outline btn-sm rounded-lg'
                >
                  {_('Clear filters')}
                </button>
              )}
            </div>
          ) : (
            <>
              <div className='grid grid-cols-1 gap-3 md:grid-cols-2'>
                {resolvedRows.map(({ item, book, shelfName }) => (
                  <div
                    key={item.hash}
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
