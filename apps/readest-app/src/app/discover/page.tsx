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
import {
  checkWorkUpdate,
  fetchDiscoverBooks,
  fetchDiscoverCatalog,
  importDiscoverBook,
  rescrapeWork,
  streamDiscoverSearch,
  type DiscoverMergedWork,
  type DiscoverOriginHit,
  type DiscoverSourceError,
  type DiscoverSourceSummary,
  type ExploreKind,
} from '@/services/bookroom/discoverApi';
import { useDiscoverCover } from '@/services/bookroom/discoverCoverLoader';

function flexStyleFromKind(kind: ExploreKind): React.CSSProperties {
  const s = kind.style;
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
  return style;
}

const DiscoverBookItem: React.FC<{
  book: DiscoverMergedWork;
  onSelect: (book: DiscoverMergedWork) => void;
}> = ({ book, onSelect }) => {
  const primaryOrigin = book.origins[0];
  const coverSrc = useDiscoverCover(primaryOrigin?.sourceId ?? 'library', book.coverUrl, 'normal');

  return (
    <button
      type='button'
      onClick={() => onSelect(book)}
      className={clsx(
        'card bg-base-100 border-base-200 hover:border-primary/50 group flex flex-col overflow-hidden border text-left transition-colors',
      )}
    >
      <div className='bg-base-200 relative aspect-[3/4] w-full overflow-hidden'>
        {coverSrc ? (
          <img
            src={coverSrc}
            alt={book.name}
            className='h-full w-full object-cover transition-transform duration-200 group-hover:scale-[1.02]'
          />
        ) : (
          <div className='text-base-content/40 flex h-full w-full flex-col items-center justify-center p-3 text-center'>
            <RiBookOpenLine className='mb-1 h-7 w-7' />
            <span className='line-clamp-2 text-xs'>{book.name}</span>
          </div>
        )}
        {book.format && (
          <span className='badge badge-xs bg-base-100/90 text-base-content/75 absolute top-1.5 left-1.5 border-0 font-mono uppercase backdrop-blur-xs'>
            {book.format}
          </span>
        )}
        <span className='badge badge-sm bg-base-100/90 text-base-content/80 absolute right-1.5 bottom-1.5 max-w-[90%] truncate border-0 backdrop-blur-xs'>
          {book.inLibrary ? '已在书库' : (primaryOrigin?.sourceName ?? '外部源')}
          {book.origins.length > 1 ? ` +${book.origins.length - 1}` : ''}
        </span>
      </div>
      <div className='flex flex-1 flex-col gap-0.5 p-2.5'>
        <div className='line-clamp-2 text-sm leading-snug font-medium'>{book.name}</div>
        {book.author && <div className='text-base-content/65 truncate text-xs'>{book.author}</div>}
        {book.lastChapter && (
          <div className='text-base-content/50 mt-auto truncate pt-1 text-[11px]'>
            {book.lastChapter}
          </div>
        )}
      </div>
    </button>
  );
};

export default function DiscoverPage() {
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
  const [loadingMore, setLoadingMore] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [searchQuery, setSearchQuery] = useState('');
  const [precision, setPrecision] = useState(false);
  const [searchScope, setSearchScope] = useState<string>('all');
  const [isSearchMode, setIsSearchMode] = useState(false);
  const [searching, setSearching] = useState(false);
  const [searchProgress, setSearchProgress] = useState<{ searched: number; total: number } | null>(
    null,
  );
  const [sourceErrors, setSourceErrors] = useState<DiscoverSourceError[]>([]);
  const searchAbortRef = useRef<AbortController | null>(null);

  const [selectedBook, setSelectedBook] = useState<DiscoverMergedWork | null>(null);
  const [selectedOriginIdx, setSelectedOriginIdx] = useState(0);
  const [selectedFormat, setSelectedFormat] = useState<string>('');
  const [importing, setImporting] = useState(false);
  const [updatingSerial, setUpdatingSerial] = useState(false);
  const [confirmRescrape, setConfirmRescrape] = useState(false);
  const [actionNotice, setActionNotice] = useState<string | null>(null);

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
        s.builtin ||
        s.name.toLowerCase().includes(q) ||
        (s.group ?? '').toLowerCase().includes(q),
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
        setActiveSourceId(initial.id);
        const firstUrlKind = (initial.kinds ?? []).find(
          (k) => (!k.type || k.type === 'url') && k.url,
        );
        setActiveExploreUrl(firstUrlKind?.url ?? '');
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '加载发现目录失败');
    } finally {
      setLoading(false);
    }
  }, []);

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
        setErrorMsg(err instanceof Error ? err.message : '加载书单失败');
        if (!append) setBooks([]);
      } finally {
        setLoading(false);
        setLoadingMore(false);
      }
    },
    [],
  );

  useEffect(() => {
    if (isSearchMode || !activeSourceId) return;
    void loadBooks(activeSourceId, activeExploreUrl, page, page > 1);
  }, [activeSourceId, activeExploreUrl, page, isSearchMode, loadBooks]);

  const handleSelectSource = (source: DiscoverSourceSummary) => {
    searchAbortRef.current?.abort();
    setIsSearchMode(false);
    setSourceErrors([]);
    setSearchProgress(null);
    setActiveSourceId(source.id);
    const firstUrl = (source.kinds ?? []).find((k) => (!k.type || k.type === 'url') && k.url);
    setActiveExploreUrl(firstUrl?.url ?? '');
    setPage(1);
  };

  const handleSearchSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const q = searchQuery.trim();
    if (!q) {
      setIsSearchMode(false);
      setSourceErrors([]);
      setSearchProgress(null);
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
            setBooks(evt.items);
          } else if (evt.type === 'progress') {
            setSearchProgress({ searched: evt.searched, total: evt.total });
          } else if (evt.type === 'source_error') {
            setSourceErrors((prev) => [...prev, evt.error]);
          } else if (evt.type === 'done') {
            setSearching(false);
          }
        },
      );
    } catch (err) {
      if ((err as Error).name !== 'AbortError') {
        setErrorMsg(err instanceof Error ? err.message : '搜索失败');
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
    setActionNotice(null);
  };

  const handleImport = async (format: 'epub' | 'txt') => {
    if (!selectedBook || !chosenExternalOrigin?.bookUrl) return;
    setImporting(true);
    setActionNotice(null);
    try {
      const res = await importDiscoverBook({
        sourceId: chosenExternalOrigin.sourceId,
        bookUrl: chosenExternalOrigin.bookUrl,
        format,
      });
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
          ? `已打包 EPUB3 入库（${res.chapterCount} 章），支持后续增量追更`
          : `已按 ${(res.format || format).toUpperCase()} 静态快照入库（哈希 ${res.hash.slice(0, 8)}）`,
      );
    } catch (err) {
      setActionNotice(err instanceof Error ? `入库失败：${err.message}` : '入库失败');
    } finally {
      setImporting(false);
    }
  };

  const handleCheckUpdate = async () => {
    if (!selectedBook?.workId) return;
    setUpdatingSerial(true);
    setActionNotice(null);
    try {
      const res = await checkWorkUpdate(selectedBook.workId);
      if (res.updated) {
        setSelectedBook((prev) =>
          prev ? { ...prev, bookHash: res.hash ?? prev.bookHash } : prev,
        );
        setActionNotice(
          `追更完成：新增 ${res.addedCount} 章（共 ${res.chapterCount} 章），旧章字节不变、批注与进度已平滑保留`,
        );
      } else {
        setActionNotice('已是最新章节，暂无新增内容');
      }
    } catch (err) {
      setActionNotice(err instanceof Error ? `检查更新失败：${err.message}` : '检查更新失败');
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
      setSelectedBook((prev) =>
        prev ? { ...prev, bookHash: res.hash ?? prev.bookHash } : prev,
      );
      setActionNotice(`全量重抓重排完成（共 ${res.chapterCount} 章），已生成新版 EPUB3`);
    } catch (err) {
      setActionNotice(err instanceof Error ? `全量重抓失败：${err.message}` : '全量重抓失败');
    } finally {
      setUpdatingSerial(false);
    }
  };

  // TXT is strictly a one-shot static snapshot; only EPUB3 serials show "检查更新" and "全量重抓".
  const effectiveFormat = (selectedFormat || selectedBook?.format || '').toLowerCase();
  const canCheckSerialUpdate =
    Boolean(selectedBook?.workId) &&
    Boolean(selectedBook?.isSerial) &&
    effectiveFormat === 'epub';

  return (
    <div className='bg-base-100 text-base-content flex min-h-screen flex-col'>
      <header className='border-base-200 bg-base-100/95 sticky top-0 z-20 border-b backdrop-blur-xs'>
        <div className='mx-auto flex max-w-6xl flex-wrap items-center gap-2 px-4 py-3'>
          <Link href='/library' className='btn btn-ghost btn-sm btn-circle' aria-label='返回书架'>
            <RiArrowLeftLine className='h-5 w-5' />
          </Link>
          <div className='flex items-center gap-1.5 text-base font-semibold'>
            <RiCompass3Line className='h-5 w-5' />
            <span>发现</span>
          </div>
          <form onSubmit={handleSearchSubmit} className='ml-1 flex min-w-[220px] flex-1 items-center gap-1.5'>
            <label className='input input-sm input-bordered flex flex-1 items-center gap-2'>
              <RiSearchLine className='text-base-content/50 h-4 w-4 shrink-0' />
              <input
                type='search'
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder='全源搜索书名、作者…'
                className='w-full bg-transparent outline-hidden'
              />
            </label>
            <select
              aria-label='搜索范围'
              value={searchScope}
              onChange={(e) => setSearchScope(e.target.value)}
              className='select select-sm select-bordered hidden max-w-32 md:inline-flex'
            >
              <option value='all'>全部来源</option>
              <option value='library'>仅书库</option>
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
              onClick={() => setPrecision((p) => !p)}
              title='精准搜索（仅匹配书名/作者精确包含）'
              className={clsx(
                'btn btn-sm hidden sm:inline-flex',
                precision ? 'btn-secondary' : 'btn-ghost',
              )}
            >
              <RiSparklingLine className='h-3.5 w-3.5' />
              <span>精准</span>
            </button>
            <button type='submit' className='btn btn-primary btn-sm' disabled={searching}>
              {searching
                ? searchProgress
                  ? `${searchProgress.searched}/${searchProgress.total}`
                  : '搜索中…'
                : '搜索'}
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
                停止
              </button>
            )}
            {isSearchMode && !searching && (
              <button
                type='button'
                className='btn btn-ghost btn-sm'
                onClick={() => {
                  searchAbortRef.current?.abort();
                  setIsSearchMode(false);
                  setSearchQuery('');
                  setSourceErrors([]);
                  setSearchProgress(null);
                }}
              >
                返回发现
              </button>
            )}
          </form>
          <Link href='/sources' className='btn btn-ghost btn-sm gap-1'>
            <RiSettings3Line className='h-4 w-4' />
            <span className='hidden sm:inline'>书源管理</span>
          </Link>
        </div>

        {!isSearchMode && sources.length > 0 && (
          <div className='mx-auto flex max-w-6xl items-center gap-2 px-4 pb-2.5'>
            {sources.length > 8 && (
              <input
                type='search'
                value={sourceFilter}
                onChange={(e) => setSourceFilter(e.target.value)}
                placeholder='筛选书源…'
                className='input input-xs input-bordered w-28 shrink-0'
              />
            )}
            <div className='no-scrollbar flex flex-1 gap-1.5 overflow-x-auto'>
              {filteredSources.map((src) => (
                <button
                  key={src.id}
                  type='button'
                  onClick={() => handleSelectSource(src)}
                  className={clsx(
                    'btn btn-xs shrink-0 rounded-full',
                    src.id === activeSourceId ? 'btn-primary' : 'btn-ghost bg-base-200/70',
                  )}
                >
                  {src.builtin ? `★ ${src.name}` : src.name}
                  {src.sourceType === 3 && (
                    <span className='opacity-65'>[文件]</span>
                  )}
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
              const selectOpts =
                kind.chars && kind.chars.length > 0 ? kind.chars : (kind.options ?? []);
              if (kindType === 'select' && selectOpts.length > 0) {
                const key = `${activeSource.id}:${kind.title}`;
                const val =
                  selectStates[key] ?? kind.default ?? kind.value ?? selectOpts[0] ?? '';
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
                    <span className='text-base-content/60 ml-2'>建议：{err.remediation}</span>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}

        {errorMsg && (
          <div className='bg-error/10 border-error/30 text-error mb-4 rounded-lg border px-3 py-2 text-sm'>
            {errorMsg}
          </div>
        )}

        {loading && books.length === 0 ? (
          <div className='text-base-content/60 flex items-center justify-center py-20 text-sm'>
            <span className='loading loading-spinner loading-sm mr-2' />
            加载中…
          </div>
        ) : books.length === 0 ? (
          <div className='text-base-content/55 py-20 text-center text-sm'>
            {isSearchMode ? '暂无匹配结果' : '当前分类暂无书籍'}
          </div>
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
                      加载更多中…
                    </>
                  ) : (
                    '加载下一页'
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
          onClick={() => setSelectedBook(null)}
        >
          <div
            className='bg-base-100 border-base-200 max-h-[88vh] w-full max-w-lg overflow-y-auto rounded-2xl border p-5 shadow-xl'
            onClick={(e) => e.stopPropagation()}
          >
            <div className='flex items-start justify-between gap-3'>
              <div className='min-w-0'>
                <div className='flex flex-wrap items-center gap-1.5'>
                  <h2 className='text-lg font-semibold'>{selectedBook.name}</h2>
                  {effectiveFormat && (
                    <span className='badge badge-sm badge-ghost font-mono uppercase'>
                      {effectiveFormat}
                    </span>
                  )}
                  {selectedBook.isSerial && effectiveFormat === 'epub' && (
                    <span className='badge badge-sm badge-primary badge-outline'>连载追更</span>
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
                aria-label='关闭'
              >
                <RiCloseLine className='h-5 w-5' />
              </button>
            </div>

            <div className='mt-3 flex flex-wrap gap-1.5 text-xs'>
              {selectedBook.kind && (
                <span className='badge badge-ghost'>{selectedBook.kind}</span>
              )}
              {selectedBook.wordCount && (
                <span className='badge badge-ghost'>{selectedBook.wordCount}</span>
              )}
              {selectedBook.lastChapter && (
                <span className='badge badge-outline max-w-full truncate'>
                  最新：{selectedBook.lastChapter}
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
                  选择外部导入来源（共 {externalOrigins.length} 个）：
                </div>
                <div className='flex flex-wrap gap-1.5'>
                  {externalOrigins.map((origin, idx) => (
                    <button
                      key={`${origin.sourceId}-${idx}`}
                      type='button'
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
                  立即阅读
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
                    检查追更
                  </button>
                  {!confirmRescrape ? (
                    <button
                      type='button'
                      className='btn btn-ghost btn-sm text-warning gap-1'
                      disabled={updatingSerial}
                      onClick={() => setConfirmRescrape(true)}
                    >
                      <RiAlertLine className='h-4 w-4' />
                      全量重抓重排
                    </button>
                  ) : (
                    <div className='border-warning/40 bg-warning/10 mt-1 flex w-full flex-col gap-2 rounded-lg border p-2.5 text-xs'>
                      <p className='text-base-content/85'>
                        全量重抓将应用最新净化规则重新生成所有章节，既有划线/批注的 CFI
                        锚点可能发生偏移。确定继续？
                      </p>
                      <div className='flex gap-2'>
                        <button
                          type='button'
                          className='btn btn-warning btn-xs'
                          disabled={updatingSerial}
                          onClick={() => void handleRescrape()}
                        >
                          确认重抓
                        </button>
                        <button
                          type='button'
                          className='btn btn-ghost btn-xs'
                          onClick={() => setConfirmRescrape(false)}
                        >
                          取消
                        </button>
                      </div>
                    </div>
                  )}
                </>
              )}

              {chosenExternalOrigin && !selectedBook.inLibrary && (
                isChosenFileSource ? (
                  <button
                    type='button'
                    className='btn btn-primary btn-sm gap-1'
                    disabled={importing}
                    onClick={() => void handleImport('epub')}
                  >
                    <RiFileZipLine className='h-4 w-4' />
                    {importing ? '下载解包入库中…' : '下载并入库（自动解压 ZIP/RAR/7z）'}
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
                      {importing ? '抓取打包中…' : 'EPUB3 连载入库'}
                    </button>
                    <button
                      type='button'
                      className='btn btn-outline btn-sm gap-1'
                      disabled={importing}
                      title='TXT 仅作一次性静态快照入库，不参与连载追更'
                      onClick={() => void handleImport('txt')}
                    >
                      <RiDownloadLine className='h-4 w-4' />
                      TXT 快照入库
                    </button>
                  </>
                )
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
