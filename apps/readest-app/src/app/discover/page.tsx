'use client';

import clsx from 'clsx';
import Link from 'next/link';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  RiAlertLine,
  RiArrowLeftLine,
  RiBookOpenLine,
  RiCloseLine,
  RiCompass3Line,
  RiDownloadLine,
  RiErrorWarningLine,
  RiFileZipLine,
  RiRefreshLine,
  RiSearchLine,
  RiSettings3Line,
  RiSparklingLine,
} from 'react-icons/ri';
import DiscoverBookItem from '@/components/DiscoverBookItem';
import { useTranslation } from '@/hooks/useTranslation';
import {
  checkWorkUpdate,
  fetchDiscoverBooks,
  fetchDiscoverCatalog,
  fetchDiscoverSourceKinds,
  importDiscoverBook,
  mergeDiscoverSearchWorks,
  rescrapeWork,
  streamDiscoverSearch,
  type DiscoverImportProgress,
  type DiscoverMergedWork,
  type DiscoverOriginHit,
  type DiscoverSourceError,
  type DiscoverSourceSummary,
  type ExploreKind,
} from '@/services/bookroom/discoverApi';

function flexStyleFromKind(kind: ExploreKind): React.CSSProperties {
  const s = kind.style as (ExploreKind['style'] & { layout_justifySelf?: string }) | undefined;
  if (!s) return {};
  const style: React.CSSProperties = {};
  if (typeof s.layout_flexGrow === 'number' && s.layout_flexGrow > 0) {
    style.flexGrow = s.layout_flexGrow;
  }
  if (typeof s.layout_flexShrink === 'number') {
    style.flexShrink = s.layout_flexShrink;
  }
  if (typeof s.layout_flexBasisPercent === 'number' && s.layout_flexBasisPercent > 0) {
    style.flexBasis = `${Math.min(100, Math.round(s.layout_flexBasisPercent * 100))}%`;
  }
  if (typeof s.layout_alignSelf === 'string' && s.layout_alignSelf) {
    style.alignSelf = s.layout_alignSelf;
  }
  if (typeof s.layout_justifySelf === 'string' && s.layout_justifySelf) {
    const raw = s.layout_justifySelf.trim().toLowerCase();
    if (raw === 'center') {
      style.justifySelf = 'center';
      style.justifyContent = 'center';
      style.textAlign = 'center';
    } else if (raw === 'end' || raw === 'flex-end' || raw === 'right') {
      style.justifySelf = 'end';
      style.justifyContent = 'flex-end';
      style.textAlign = 'right';
    } else if (raw === 'start' || raw === 'flex-start' || raw === 'left') {
      style.justifySelf = 'start';
      style.justifyContent = 'flex-start';
      style.textAlign = 'left';
    } else {
      style.justifySelf = s.layout_justifySelf;
    }
  }
  return style;
}

export default function DiscoverPage() {
  const _ = useTranslation();
  const [sources, setSources] = useState<DiscoverSourceSummary[]>([]);
  const [sourceFilter, setSourceFilter] = useState('');
  const [activeSourceId, setActiveSourceId] = useState<string>('library');
  const [activeExploreUrl, setActiveExploreUrl] = useState<string>('');
  const [toggleStates, setToggleStates] = useState<Record<string, boolean>>({});
  const [selectStates, setSelectStates] = useState<Record<string, string>>({});
  const [page, setPage] = useState(1);
  const [hasMore, setHasMore] = useState(false);

  const [books, setBooks] = useState<DiscoverMergedWork[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadingKinds, setLoadingKinds] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const activeSourceIdRef = useRef<string>('library');

  const [searchQuery, setSearchQuery] = useState('');
  const [precision, setPrecision] = useState(false);
  const [searchScope, setSearchScope] = useState<string>('all');
  const [isSearchMode, setIsSearchMode] = useState(false);
  const [searching, setSearching] = useState(false);
  const [searchProgress, setSearchProgress] = useState<{
    searched: number;
    total: number;
    availableTotal?: number;
  } | null>(null);
  const [searchTruncated, setSearchTruncated] = useState(false);
  const [searchCapped, setSearchCapped] = useState(false);
  const [sourceErrors, setSourceErrors] = useState<DiscoverSourceError[]>([]);
  const searchAbortRef = useRef<AbortController | null>(null);

  const [selectedBook, setSelectedBook] = useState<DiscoverMergedWork | null>(null);
  const [selectedOriginIdx, setSelectedOriginIdx] = useState(0);
  const [selectedFormat, setSelectedFormat] = useState<string>('');
  const [importing, setImporting] = useState(false);
  const [importProgress, setImportProgress] = useState<DiscoverImportProgress | null>(null);
  const [updatingSerial, setUpdatingSerial] = useState(false);
  const [confirmRescrape, setConfirmRescrape] = useState(false);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const detailDialogRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!selectedBook) return;
    const prevFocused = document.activeElement as HTMLElement | null;
    detailDialogRef.current?.focus();

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !importing) {
        e.preventDefault();
        setSelectedBook(null);
        return;
      }
      if (e.key !== 'Tab' || !detailDialogRef.current) return;
      const focusable = detailDialogRef.current.querySelectorAll<HTMLElement>(
        'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
      );
      if (focusable.length === 0) return;
      const first = focusable[0]!;
      const last = focusable[focusable.length - 1]!;
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      prevFocused?.focus?.();
    };
  }, [selectedBook, importing]);

  const sourceById = useMemo(() => {
    const map = new Map<string, DiscoverSourceSummary>();
    for (const s of sources) map.set(s.id, s);
    return map;
  }, [sources]);

  const filteredSources = useMemo(() => {
    const q = sourceFilter.trim().toLowerCase();
    if (!q) return sources;
    return sources.filter(
      (s) =>
        s.builtin || s.name.toLowerCase().includes(q) || (s.group ?? '').toLowerCase().includes(q),
    );
  }, [sources, sourceFilter]);

  const activeSource = useMemo(
    () => sources.find((s) => s.id === activeSourceId) ?? sources[0] ?? null,
    [sources, activeSourceId],
  );

  const loadCatalog = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      const data = await fetchDiscoverCatalog();
      const sorted = [...(data.sources ?? [])].sort((a, b) => {
        if (a.builtin && !b.builtin) return -1;
        if (!a.builtin && b.builtin) return 1;
        return 0;
      });
      setSources(sorted);
      if (sorted.length > 0) {
        const initial = sorted.find((s) => s.id === 'library') ?? sorted[0]!;
        activeSourceIdRef.current = initial.id;
        setActiveSourceId(initial.id);
        const firstUrlKind = (initial.kinds ?? []).find(
          (k) => (!k.type || k.type === 'url') && k.url,
        );
        setActiveExploreUrl(firstUrlKind?.url ?? '');
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : _('Failed to load discover catalog'));
    } finally {
      setLoading(false);
    }
  }, [_]);

  useEffect(() => {
    void loadCatalog();
  }, [loadCatalog]);

  const loadBooks = useCallback(
    async (sourceId: string, exploreUrl: string, targetPage: number, append: boolean) => {
      if (!sourceId) return;
      if (append) {
        setLoadingMore(true);
      } else {
        setLoading(true);
      }
      setErrorMsg(null);
      try {
        const res = await fetchDiscoverBooks({
          source: sourceId,
          url: exploreUrl || undefined,
          page: targetPage,
        });
        const items = res.items ?? [];
        setHasMore(Boolean(res.hasMore ?? items.length >= 20));
        setBooks((prev) => (append ? [...prev, ...items] : items));
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : _('Failed to load book list'));
        if (!append) setBooks([]);
      } finally {
        setLoading(false);
        setLoadingMore(false);
      }
    },
    [_],
  );

  useEffect(() => {
    if (isSearchMode || !activeSourceId || loadingKinds) return;
    if (activeSourceId !== 'library' && !activeExploreUrl) {
      setBooks([]);
      setHasMore(false);
      return;
    }
    void loadBooks(activeSourceId, activeExploreUrl, page, page > 1);
  }, [activeSourceId, activeExploreUrl, page, isSearchMode, loadingKinds, loadBooks]);

  const handleSelectSource = (source: DiscoverSourceSummary) => {
    searchAbortRef.current?.abort();
    setIsSearchMode(false);
    setSourceErrors([]);
    setSearchProgress(null);
    activeSourceIdRef.current = source.id;
    setActiveSourceId(source.id);
    setPage(1);

    const existingKinds = source.kinds ?? [];
    if (existingKinds.length > 0 || !source.enabledExplore || !source.needsKindsLoad) {
      setLoadingKinds(false);
      const firstUrl = existingKinds.find((k) => (!k.type || k.type === 'url') && k.url);
      setActiveExploreUrl(firstUrl?.url ?? '');
      return;
    }

    setLoadingKinds(true);
    setActiveExploreUrl('');
    setBooks([]);
    setErrorMsg(null);
    void fetchDiscoverSourceKinds(source.id)
      .then((res) => {
        const loaded = res.kinds ?? [];
        setSources((prev) =>
          prev.map((item) =>
            item.id === source.id
              ? { ...item, kinds: loaded, needsKindsLoad: false, enabledExplore: loaded.length > 0 }
              : item,
          ),
        );
        if (activeSourceIdRef.current === source.id) {
          const firstUrl = loaded.find((k) => (!k.type || k.type === 'url') && k.url);
          setActiveExploreUrl(firstUrl?.url ?? '');
        }
      })
      .catch((err) => {
        if (activeSourceIdRef.current === source.id) {
          setErrorMsg(err instanceof Error ? err.message : _('Failed to load book list'));
        }
      })
      .finally(() => {
        if (activeSourceIdRef.current === source.id) {
          setLoadingKinds(false);
        }
      });
  };

  const handleSearchSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const q = searchQuery.trim();
    if (!q) {
      setIsSearchMode(false);
      setSourceErrors([]);
      setSearchProgress(null);
      setSearchTruncated(false);
      setSearchCapped(false);
      return;
    }
    searchAbortRef.current?.abort();
    const controller = new AbortController();
    searchAbortRef.current = controller;

    setIsSearchMode(true);
    setSearching(true);
    setErrorMsg(null);
    setSourceErrors([]);
    setSearchProgress(null);
    setSearchTruncated(false);
    setSearchCapped(false);
    setBooks([]);

    try {
      await streamDiscoverSearch(
        q,
        {
          precision,
          scope: searchScope === 'all' ? undefined : searchScope,
          signal: controller.signal,
        },
        (evt) => {
          if (evt.type === 'results') {
            setBooks((prev) => (evt.delta ? mergeDiscoverSearchWorks(prev, evt.items) : evt.items));
          } else if (evt.type === 'progress') {
            setSearchProgress((prev) => ({
              searched: evt.searched ?? prev?.searched ?? 0,
              total: evt.total ?? prev?.total ?? 0,
              availableTotal: evt.availableTotal ?? prev?.availableTotal,
            }));
            if (evt.capped || (evt.availableTotal != null && evt.availableTotal > evt.total)) {
              setSearchCapped(true);
            }
          } else if (evt.type === 'source_error') {
            setSourceErrors((prev) => [...prev, evt.error]);
          } else if (evt.type === 'done') {
            setSearchProgress((prev) => ({
              searched: evt.searched ?? prev?.searched ?? evt.total,
              total: evt.total,
              availableTotal: evt.availableTotal ?? prev?.availableTotal,
            }));
            if (evt.truncated) setSearchTruncated(true);
            if (evt.availableTotal != null && evt.availableTotal > (evt.searched ?? evt.total)) {
              setSearchCapped(true);
            }
            setSearching(false);
          }
        },
      );
    } catch (err) {
      if ((err as Error).name !== 'AbortError') {
        setErrorMsg(err instanceof Error ? err.message : _('Search failed'));
      }
    } finally {
      setSearching(false);
    }
  };

  const externalOrigins = useMemo<DiscoverOriginHit[]>(
    () => (selectedBook?.origins ?? []).filter((o) => o.sourceId !== 'library' && o.bookUrl),
    [selectedBook],
  );
  const chosenExternalOrigin = externalOrigins[selectedOriginIdx] ?? externalOrigins[0] ?? null;
  const chosenSourceMeta = chosenExternalOrigin
    ? sourceById.get(chosenExternalOrigin.sourceId)
    : undefined;
  const isChosenFileSource = chosenSourceMeta?.sourceType === 3;

  const openBookModal = (book: DiscoverMergedWork) => {
    setSelectedBook(book);
    setSelectedOriginIdx(0);
    setSelectedFormat((book.format ?? '').toLowerCase());
    setConfirmRescrape(false);
    setImportProgress(null);
    setActionNotice(null);
  };

  const handleImport = async (format: 'epub' | 'txt') => {
    if (!selectedBook || !chosenExternalOrigin?.bookUrl) return;
    setImporting(true);
    setImportProgress({ stage: 'book_info', current: 0, total: 0, message: _('Starting import…') });
    setActionNotice(null);
    try {
      const res = await importDiscoverBook(
        {
          sourceId: chosenExternalOrigin.sourceId,
          bookUrl: chosenExternalOrigin.bookUrl,
          format,
        },
        {
          onProgress: (prog) => setImportProgress(prog),
        },
      );
      setSelectedFormat((res.format ?? format).toLowerCase());
      setSelectedBook((prev) =>
        prev
          ? {
              ...prev,
              inLibrary: true,
              workId: res.workId,
              bookHash: res.hash,
              format: res.format,
              isSerial: res.isSerial,
            }
          : prev,
      );
      setActionNotice(
        res.isSerial
          ? _('Imported as EPUB3 serial ({{count}} chapters) with incremental updates enabled', {
              count: res.chapterCount,
            })
          : _('Imported as {{format}} static snapshot ({{hash}})', {
              format: (res.format || format).toUpperCase(),
              hash: res.hash.slice(0, 8),
            }),
      );
    } catch (err) {
      setActionNotice(
        err instanceof Error
          ? _('Import failed: {{message}}', { message: err.message })
          : _('Import failed'),
      );
    } finally {
      setImporting(false);
      setImportProgress(null);
    }
  };

  const handleCheckUpdate = async () => {
    if (!selectedBook?.workId) return;
    setUpdatingSerial(true);
    setActionNotice(null);
    try {
      const res = await checkWorkUpdate(selectedBook.workId);
      if (res.updated) {
        setSelectedBook((prev) => (prev ? { ...prev, bookHash: res.hash ?? prev.bookHash } : prev));
        setActionNotice(
          _(
            'Serial updated: +{{added}} chapters ({{total}} total). Existing chapters, highlights, and reading progress preserved.',
            { added: res.addedCount, total: res.chapterCount },
          ),
        );
      } else {
        setActionNotice(_('Already up to date; no new chapters found.'));
      }
    } catch (err) {
      setActionNotice(
        err instanceof Error
          ? _('Update check failed: {{message}}', { message: err.message })
          : _('Update check failed'),
      );
    } finally {
      setUpdatingSerial(false);
    }
  };

  const handleRescrape = async () => {
    if (!selectedBook?.workId) return;
    setUpdatingSerial(true);
    setConfirmRescrape(false);
    setActionNotice(null);
    try {
      const res = await rescrapeWork(selectedBook.workId);
      setSelectedBook((prev) => (prev ? { ...prev, bookHash: res.hash ?? prev.bookHash } : prev));
      setActionNotice(
        _('Full re-scrape complete ({{count}} chapters). New EPUB3 generated.', {
          count: res.chapterCount,
        }),
      );
    } catch (err) {
      setActionNotice(
        err instanceof Error
          ? _('Full re-scrape failed: {{message}}', { message: err.message })
          : _('Full re-scrape failed'),
      );
    } finally {
      setUpdatingSerial(false);
    }
  };

  // TXT is strictly a one-shot static snapshot; only EPUB3 serials show "Check Updates" and "Full Re-scrape".
  const effectiveFormat = (selectedFormat || selectedBook?.format || '').toLowerCase();
  const canCheckSerialUpdate =
    Boolean(selectedBook?.workId) && Boolean(selectedBook?.isSerial) && effectiveFormat === 'epub';

  return (
    <div className='bg-base-100 text-base-content flex min-h-screen flex-col'>
      <header className='border-base-200 bg-base-100/95 sticky top-0 z-20 border-b backdrop-blur-xs'>
        <div className='mx-auto flex max-w-6xl flex-wrap items-center gap-2 px-4 py-3'>
          <Link
            href='/library'
            className='btn btn-ghost btn-sm btn-circle'
            aria-label={_('Back to Library')}
          >
            <RiArrowLeftLine className='h-5 w-5' />
          </Link>
          <div className='flex items-center gap-1.5 text-base font-semibold'>
            <RiCompass3Line className='h-5 w-5' />
            <span>{_('Discover')}</span>
          </div>
          <form
            onSubmit={handleSearchSubmit}
            className='ml-1 flex min-w-[220px] flex-1 items-center gap-1.5'
          >
            <label className='input input-sm input-bordered flex flex-1 items-center gap-2'>
              <RiSearchLine className='text-base-content/50 h-4 w-4 shrink-0' />
              <input
                type='search'
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder={_('Search across all sources…')}
                className='w-full bg-transparent outline-hidden'
              />
            </label>
            <select
              aria-label={_('Search scope')}
              value={searchScope}
              onChange={(e) => setSearchScope(e.target.value)}
              className='select select-sm select-bordered hidden max-w-32 md:inline-flex'
            >
              <option value='all'>{_('All Sources')}</option>
              <option value='library'>{_('Library Only')}</option>
              {sources
                .filter((s) => !s.builtin)
                .map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
            </select>
            <button
              type='button'
              aria-pressed={precision}
              onClick={() => setPrecision((p) => !p)}
              title={_('Exact match on title or author')}
              className={clsx(
                'btn btn-sm hidden sm:inline-flex',
                precision ? 'btn-secondary' : 'btn-ghost',
              )}
            >
              <RiSparklingLine className='h-3.5 w-3.5' />
              <span>{_('Exact')}</span>
            </button>
            <button type='submit' className='btn btn-primary btn-sm' disabled={searching}>
              {searching
                ? searchProgress
                  ? `${searchProgress.searched}/${searchProgress.total}`
                  : _('Searching…')
                : _('Search')}
            </button>
            {searching && (
              <button
                type='button'
                className='btn btn-ghost btn-sm'
                onClick={() => {
                  searchAbortRef.current?.abort();
                  setSearching(false);
                }}
              >
                {_('Stop')}
              </button>
            )}
            {isSearchMode && !searching && (
              <button
                type='button'
                className='btn btn-ghost btn-sm'
                onClick={() => {
                  searchAbortRef.current?.abort();
                  setIsSearchMode(false);
                  setPage(1);
                  setSearchQuery('');
                  setSourceErrors([]);
                  setSearchProgress(null);
                  setSearchTruncated(false);
                  setSearchCapped(false);
                }}
              >
                {_('Back to Discover')}
              </button>
            )}
          </form>
          <Link href='/sources' className='btn btn-ghost btn-sm gap-1'>
            <RiSettings3Line className='h-4 w-4' />
            <span className='hidden sm:inline'>{_('Manage Sources')}</span>
          </Link>
        </div>

        {!isSearchMode && sources.length > 0 && (
          <div className='mx-auto flex max-w-6xl items-center gap-2 px-4 pb-2.5'>
            {sources.length > 8 && (
              <input
                type='search'
                value={sourceFilter}
                onChange={(e) => setSourceFilter(e.target.value)}
                placeholder={_('Filter sources…')}
                className='input input-xs input-bordered w-28 shrink-0'
              />
            )}
            <div className='no-scrollbar flex flex-1 gap-1.5 overflow-x-auto'>
              {filteredSources.map((src) => (
                <button
                  key={src.id}
                  type='button'
                  aria-pressed={src.id === activeSourceId}
                  onClick={() => handleSelectSource(src)}
                  className={clsx(
                    'btn btn-xs shrink-0 rounded-full',
                    src.id === activeSourceId ? 'btn-primary' : 'btn-ghost bg-base-200/70',
                  )}
                >
                  {src.builtin ? `★ ${src.name}` : src.name}
                  {src.sourceType === 3 && <span className='opacity-65'>[{_('File')}]</span>}
                </button>
              ))}
            </div>
          </div>
        )}
      </header>

      <main className='mx-auto w-full max-w-6xl flex-1 px-4 py-4'>
        {!isSearchMode && activeSource && (activeSource.kinds?.length ?? 0) > 0 && (
          <section className='bg-base-200/35 border-base-200 mb-4 flex flex-wrap items-center gap-2 rounded-xl border p-3'>
            {(activeSource.kinds ?? []).map((kind, idx) => {
              const kindType = kind.type ?? 'url';
              const itemStyle = flexStyleFromKind(kind);
              const wrapBreak = kind.style?.layout_wrapBefore ? (
                <div key={`brk-${idx}`} className='basis-full' />
              ) : null;

              if (kindType === 'text') {
                return (
                  <React.Fragment key={`${kind.title}-${idx}`}>
                    {wrapBreak}
                    <span
                      style={itemStyle}
                      className='text-base-content/65 px-1 text-xs font-semibold'
                    >
                      {kind.title}
                    </span>
                  </React.Fragment>
                );
              }
              if (kindType === 'toggle') {
                const key = `${activeSource.id}:${kind.title}`;
                const on = Boolean(toggleStates[key]);
                return (
                  <React.Fragment key={`${kind.title}-${idx}`}>
                    {wrapBreak}
                    <button
                      type='button'
                      aria-pressed={on}
                      style={itemStyle}
                      onClick={() => {
                        setToggleStates((prev) => ({ ...prev, [key]: !on }));
                        if (kind.url) {
                          setActiveExploreUrl(kind.url);
                          setPage(1);
                        }
                      }}
                      className={clsx('btn btn-xs', on ? 'btn-secondary' : 'btn-outline')}
                    >
                      {kind.title}
                    </button>
                  </React.Fragment>
                );
              }
              const selectOpts = kind.chars ?? [];
              if (kindType === 'select' && selectOpts.length > 0) {
                const key = `${activeSource.id}:${kind.title}`;
                const val = selectStates[key] ?? kind.default ?? selectOpts[0] ?? '';
                return (
                  <React.Fragment key={`${kind.title}-${idx}`}>
                    {wrapBreak}
                    <select
                      style={itemStyle}
                      value={val}
                      onChange={(e) => {
                        setSelectStates((prev) => ({ ...prev, [key]: e.target.value }));
                        if (kind.url) {
                          setActiveExploreUrl(kind.url.replace('{{value}}', e.target.value));
                          setPage(1);
                        }
                      }}
                      className='select select-xs select-bordered'
                    >
                      {selectOpts.map((opt) => (
                        <option key={opt} value={opt}>
                          {kind.title}: {opt}
                        </option>
                      ))}
                    </select>
                  </React.Fragment>
                );
              }
              const isSelected = Boolean(kind.url && kind.url === activeExploreUrl);
              return (
                <React.Fragment key={`${kind.title}-${idx}`}>
                  {wrapBreak}
                  <button
                    type='button'
                    aria-pressed={isSelected}
                    style={itemStyle}
                    onClick={() => {
                      if (kind.url) {
                        setActiveExploreUrl(kind.url);
                        setPage(1);
                      }
                    }}
                    className={clsx(
                      'btn btn-xs',
                      isSelected ? 'btn-neutral' : 'btn-ghost bg-base-100/80',
                    )}
                  >
                    {kind.title}
                  </button>
                </React.Fragment>
              );
            })}
          </section>
        )}

        {isSearchMode && (searchTruncated || searchCapped) && (
          <div className='bg-info/10 border-info/30 mb-4 flex items-center gap-2 rounded-lg border px-3 py-2 text-xs'>
            <RiErrorWarningLine className='text-info h-4 w-4 shrink-0' />
            <span>
              {searchProgress?.availableTotal != null &&
              searchProgress.availableTotal > searchProgress.total
                ? _(
                    'Searched {{searched}} of {{availableTotal}} enabled sources (source limit or search deadline reached)',
                    {
                      searched: searchProgress.searched,
                      availableTotal: searchProgress.availableTotal,
                    },
                  )
                : _('Search stopped at deadline; showing partial results returned so far')}
            </span>
          </div>
        )}

        {sourceErrors.length > 0 && (
          <div className='mb-4 space-y-1.5'>
            {sourceErrors.map((err, i) => (
              <div
                key={`${err.sourceId}-${i}`}
                className='bg-warning/10 border-warning/30 flex items-start gap-2 rounded-lg border px-3 py-2 text-xs'
              >
                <RiErrorWarningLine className='text-warning mt-0.5 h-4 w-4 shrink-0' />
                <div className='min-w-0 flex-1'>
                  <span className='font-medium'>{err.sourceName}</span>
                  <span className='badge badge-warning badge-xs mx-1.5'>{err.code}</span>
                  <span className='text-base-content/75'>{err.detail}</span>
                  {err.remediation && (
                    <span className='text-base-content/60 ml-2'>
                      {_('Hint: {{remediation}}', { remediation: err.remediation })}
                    </span>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}

        {errorMsg && (
          <div
            role='alert'
            className='bg-error/10 border-error/30 text-error mb-4 flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 text-sm'
          >
            <span>{errorMsg}</span>
            {!isSearchMode && activeSourceId && (
              <button
                type='button'
                onClick={() => void loadBooks(activeSourceId, activeExploreUrl, page, page > 1)}
                className='btn btn-ghost btn-xs gap-1'
              >
                <RiRefreshLine className='h-3.5 w-3.5' />
                {_('Retry')}
              </button>
            )}
          </div>
        )}

        {(loading || loadingKinds) && books.length === 0 ? (
          <div className='text-base-content/60 flex items-center justify-center py-20 text-sm'>
            <span className='loading loading-spinner loading-sm mr-2' />
            {_('Loading…')}
          </div>
        ) : books.length === 0 ? (
          !errorMsg && (
            <div className='text-base-content/55 py-20 text-center text-sm'>
              {isSearchMode ? _('No matching results') : _('No books in this category')}
            </div>
          )
        ) : (
          <>
            <div className='grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5'>
              {books.map((book) => (
                <DiscoverBookItem key={book.key} book={book} onSelect={openBookModal} />
              ))}
            </div>
            {!isSearchMode && hasMore && (
              <div className='mt-6 flex justify-center'>
                <button
                  type='button'
                  className='btn btn-outline btn-sm'
                  disabled={loadingMore}
                  onClick={() => setPage((p) => p + 1)}
                >
                  {loadingMore ? (
                    <>
                      <span className='loading loading-spinner loading-xs' />
                      {_('Loading more…')}
                    </>
                  ) : (
                    _('Load next page')
                  )}
                </button>
              </div>
            )}
          </>
        )}
      </main>

      {selectedBook && (
        <div
          className='fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4'
          onClick={() => !importing && setSelectedBook(null)}
        >
          <div
            ref={detailDialogRef}
            role='dialog'
            aria-modal='true'
            aria-labelledby='discover-book-dialog-title'
            tabIndex={-1}
            className='bg-base-100 border-base-200 max-h-[88vh] w-full max-w-lg overflow-y-auto rounded-2xl border p-5 shadow-xl focus:outline-hidden'
            onClick={(e) => e.stopPropagation()}
          >
            <div className='flex items-start justify-between gap-3'>
              <div className='min-w-0'>
                <div className='flex flex-wrap items-center gap-1.5'>
                  <h2 id='discover-book-dialog-title' className='text-lg font-semibold'>
                    {selectedBook.name}
                  </h2>
                  {effectiveFormat && (
                    <span className='badge badge-sm badge-ghost font-mono uppercase'>
                      {effectiveFormat}
                    </span>
                  )}
                  {selectedBook.isSerial && effectiveFormat === 'epub' && (
                    <span className='badge badge-sm badge-primary badge-outline'>
                      {_('Serial Tracking')}
                    </span>
                  )}
                </div>
                {selectedBook.author && (
                  <p className='text-base-content/70 mt-0.5 text-sm'>{selectedBook.author}</p>
                )}
              </div>
              <button
                type='button'
                className='btn btn-ghost btn-sm btn-circle'
                onClick={() => setSelectedBook(null)}
                aria-label={_('Close')}
              >
                <RiCloseLine className='h-5 w-5' />
              </button>
            </div>

            <div className='mt-3 flex flex-wrap gap-1.5 text-xs'>
              {selectedBook.kind && <span className='badge badge-ghost'>{selectedBook.kind}</span>}
              {selectedBook.wordCount && (
                <span className='badge badge-ghost'>{selectedBook.wordCount}</span>
              )}
              {selectedBook.lastChapter && (
                <span className='badge badge-outline max-w-full truncate'>
                  {_('Latest: {{chapter}}', { chapter: selectedBook.lastChapter })}
                </span>
              )}
            </div>

            {selectedBook.intro && (
              <p className='text-base-content/80 mt-3 max-h-40 overflow-y-auto text-sm leading-relaxed whitespace-pre-wrap'>
                {selectedBook.intro}
              </p>
            )}

            {externalOrigins.length > 1 && (
              <div className='mt-3'>
                <div className='text-base-content/60 mb-1.5 text-xs font-medium'>
                  {_('Choose external source ({{count}} available):', {
                    count: externalOrigins.length,
                  })}
                </div>
                <div className='flex flex-wrap gap-1.5'>
                  {externalOrigins.map((origin, idx) => (
                    <button
                      key={`${origin.sourceId}-${idx}`}
                      type='button'
                      aria-pressed={idx === selectedOriginIdx}
                      onClick={() => setSelectedOriginIdx(idx)}
                      className={clsx(
                        'btn btn-xs',
                        idx === selectedOriginIdx ? 'btn-primary' : 'btn-outline',
                      )}
                    >
                      {origin.sourceName}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {importing && importProgress && (
              <div className='bg-base-200/70 mt-3 space-y-1.5 rounded-lg px-3 py-2 text-xs'>
                <div className='flex items-center justify-between gap-2'>
                  <span className='truncate font-medium'>
                    {importProgress.message || _('Importing…')}
                  </span>
                  {importProgress.total > 0 && (
                    <span className='font-mono opacity-75'>
                      {importProgress.current}/{importProgress.total}
                    </span>
                  )}
                </div>
                <progress
                  className='progress progress-primary h-1.5 w-full'
                  value={importProgress.total > 0 ? importProgress.current : undefined}
                  max={importProgress.total > 0 ? importProgress.total : undefined}
                />
              </div>
            )}

            {actionNotice && (
              <div className='bg-base-200 mt-3 rounded-lg px-3 py-2 text-xs'>{actionNotice}</div>
            )}

            <div className='mt-4 flex flex-wrap gap-2'>
              {selectedBook.inLibrary && selectedBook.bookHash && (
                <Link
                  href={`/reader?ids=${encodeURIComponent(selectedBook.bookHash)}`}
                  className='btn btn-primary btn-sm gap-1'
                >
                  <RiBookOpenLine className='h-4 w-4' />
                  {_('Read Now')}
                </Link>
              )}

              {canCheckSerialUpdate && (
                <>
                  <button
                    type='button'
                    className='btn btn-secondary btn-sm gap-1'
                    disabled={updatingSerial}
                    onClick={() => void handleCheckUpdate()}
                  >
                    <RiRefreshLine className={clsx('h-4 w-4', updatingSerial && 'animate-spin')} />
                    {_('Check Updates')}
                  </button>
                  {!confirmRescrape ? (
                    <button
                      type='button'
                      className='btn btn-ghost btn-sm text-warning gap-1'
                      disabled={updatingSerial}
                      onClick={() => setConfirmRescrape(true)}
                    >
                      <RiAlertLine className='h-4 w-4' />
                      {_('Full Re-scrape')}
                    </button>
                  ) : (
                    <div className='border-warning/40 bg-warning/10 mt-1 flex w-full flex-col gap-2 rounded-lg border p-2.5 text-xs'>
                      <p className='text-base-content/85'>
                        {_(
                          'Full re-scrape rebuilds all chapters with current replace rules. Existing highlight/note CFI anchors may shift. Continue?',
                        )}
                      </p>
                      <div className='flex gap-2'>
                        <button
                          type='button'
                          className='btn btn-warning btn-xs'
                          disabled={updatingSerial}
                          onClick={() => void handleRescrape()}
                        >
                          {_('Confirm Re-scrape')}
                        </button>
                        <button
                          type='button'
                          className='btn btn-ghost btn-xs'
                          onClick={() => setConfirmRescrape(false)}
                        >
                          {_('Cancel')}
                        </button>
                      </div>
                    </div>
                  )}
                </>
              )}

              {chosenExternalOrigin &&
                !selectedBook.inLibrary &&
                (isChosenFileSource ? (
                  <button
                    type='button'
                    className='btn btn-primary btn-sm gap-1'
                    disabled={importing}
                    onClick={() => void handleImport('epub')}
                  >
                    <RiFileZipLine className='h-4 w-4' />
                    {importing
                      ? _('Downloading & extracting…')
                      : _('Download & Import (auto-extract ZIP/RAR/7z)')}
                  </button>
                ) : (
                  <>
                    <button
                      type='button'
                      className='btn btn-primary btn-sm gap-1'
                      disabled={importing}
                      onClick={() => void handleImport('epub')}
                    >
                      <RiDownloadLine className='h-4 w-4' />
                      {importing ? _('Fetching & packaging…') : _('Import as EPUB3 Serial')}
                    </button>
                    <button
                      type='button'
                      className='btn btn-outline btn-sm gap-1'
                      disabled={importing}
                      title={_(
                        'TXT is stored as a one-shot static snapshot without serial updates',
                      )}
                      onClick={() => void handleImport('txt')}
                    >
                      <RiDownloadLine className='h-4 w-4' />
                      {_('Import as TXT Snapshot')}
                    </button>
                  </>
                ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
