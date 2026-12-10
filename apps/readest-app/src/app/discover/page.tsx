'use client';

import clsx from 'clsx';
import Link from 'next/link';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  RiArrowLeftLine,
  RiBookOpenLine,
  RiCloseLine,
  RiCompass3Line,
  RiDownloadLine,
  RiErrorWarningLine,
  RiRefreshLine,
  RiSearchLine,
  RiSettings3Line,
} from 'react-icons/ri';
import {
  checkWorkUpdate,
  fetchDiscoverBooks,
  fetchDiscoverCatalog,
  importDiscoverBook,
  streamDiscoverSearch,
  type DiscoverMergedWork,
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
        <span className='badge badge-sm bg-base-100/90 text-base-content/80 absolute right-1.5 bottom-1.5 border-0 backdrop-blur-xs'>
          {book.inLibrary ? '已在书库' : primaryOrigin?.sourceName ?? '外部源'}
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
  const [activeSourceId, setActiveSourceId] = useState<string>('library');
  const [activeExploreUrl, setActiveExploreUrl] = useState<string>('');
  const [toggleStates, setToggleStates] = useState<Record<string, boolean>>({});
  const [selectStates, setSelectStates] = useState<Record<string, string>>({});
  const [page, setPage] = useState(1);

  const [books, setBooks] = useState<DiscoverMergedWork[]>([]);
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [searchQuery, setSearchQuery] = useState('');
  const [isSearchMode, setIsSearchMode] = useState(false);
  const [searching, setSearching] = useState(false);
  const [searchProgress, setSearchProgress] = useState<{ searched: number; total: number } | null>(
    null,
  );
  const [sourceErrors, setSourceErrors] = useState<DiscoverSourceError[]>([]);
  const searchAbortRef = useRef<AbortController | null>(null);

  const [selectedBook, setSelectedBook] = useState<DiscoverMergedWork | null>(null);
  const [selectedFormat, setSelectedFormat] = useState<string>('epub');
  const [importing, setImporting] = useState(false);
  const [updatingSerial, setUpdatingSerial] = useState(false);
  const [actionNotice, setActionNotice] = useState<string | null>(null);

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
    async (sourceId: string, exploreUrl: string, targetPage: number) => {
      if (!sourceId) return;
      setLoading(true);
      setErrorMsg(null);
      try {
        const res = await fetchDiscoverBooks({
          source: sourceId,
          url: exploreUrl || undefined,
          page: targetPage,
        });
        setBooks(res.items ?? []);
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : '加载书单失败');
        setBooks([]);
      } finally {
        setLoading(false);
      }
    },
    [],
  );

  useEffect(() => {
    if (isSearchMode || !activeSourceId) return;
    void loadBooks(activeSourceId, activeExploreUrl, page);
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
      await streamDiscoverSearch(q, { signal: controller.signal }, (evt) => {
        if (evt.type === 'results') {
          setBooks(evt.items);
        } else if (evt.type === 'progress') {
          setSearchProgress({ searched: evt.searched, total: evt.total });
        } else if (evt.type === 'source_error') {
          setSourceErrors((prev) => [...prev, evt.error]);
        } else if (evt.type === 'done') {
          setSearching(false);
        }
      });
    } catch (err) {
      if ((err as Error).name !== 'AbortError') {
        setErrorMsg(err instanceof Error ? err.message : '搜索失败');
      }
    } finally {
      setSearching(false);
    }
  };

  const primaryExternalOrigin = selectedBook?.origins.find(
    (o) => o.sourceId !== 'library' && o.bookUrl,
  );

  const handleImport = async (format: 'epub' | 'txt') => {
    if (!selectedBook || !primaryExternalOrigin?.bookUrl) return;
    setImporting(true);
    setActionNotice(null);
    try {
      const res = await importDiscoverBook({
        sourceId: primaryExternalOrigin.sourceId,
        bookUrl: primaryExternalOrigin.bookUrl,
        format,
      });
      setSelectedFormat(res.format);
      setSelectedBook((prev) =>
        prev
          ? {
              ...prev,
              inLibrary: true,
              workId: res.workId,
              bookHash: res.hash,
              isSerial: res.isSerial,
            }
          : prev,
      );
      setActionNotice(
        res.isSerial
          ? `已打包 EPUB3 入库（${res.chapterCount} 章），支持后续增量追更`
          : `已按 ${res.format.toUpperCase()} 一次性快照入库（哈希 ${res.hash.slice(0, 8)}）`,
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
        setSelectedBook((prev) => (prev ? { ...prev, bookHash: res.hash ?? prev.bookHash } : prev));
        setActionNotice(`追更完成：新增 ${res.addedCount} 章（共 ${res.chapterCount} 章），已平滑迁移进度`);
      } else {
        setActionNotice('已是最新章节，暂无新增内容');
      }
    } catch (err) {
      setActionNotice(err instanceof Error ? `检查更新失败：${err.message}` : '检查更新失败');
    } finally {
      setUpdatingSerial(false);
    }
  };

  // TXT is strictly a one-shot static snapshot; only EPUB3 serials show "检查更新".
  const canCheckSerialUpdate =
    Boolean(selectedBook?.workId) &&
    Boolean(selectedBook?.isSerial) &&
    selectedFormat.toLowerCase() === 'epub';

  return (
    <div className='bg-base-100 text-base-content flex min-h-screen flex-col'>
      <header className='border-base-200 bg-base-100/95 sticky top-0 z-20 border-b backdrop-blur-xs'>
        <div className='mx-auto flex max-w-6xl items-center gap-2 px-4 py-3'>
          <Link href='/library' className='btn btn-ghost btn-sm btn-circle' aria-label='返回书架'>
            <RiArrowLeftLine className='h-5 w-5' />
          </Link>
          <div className='flex items-center gap-1.5 text-base font-semibold'>
            <RiCompass3Line className='h-5 w-5' />
            <span>发现</span>
          </div>
          <form onSubmit={handleSearchSubmit} className='ml-2 flex flex-1 items-center gap-2'>
            <label className='input input-sm input-bordered flex flex-1 items-center gap-2'>
              <RiSearchLine className='text-base-content/50 h-4 w-4 shrink-0' />
              <input
                type='search'
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder='全源搜索书名、作者（流式聚合 + 4 桶排序）…'
                className='w-full bg-transparent outline-hidden'
              />
            </label>
            <button type='submit' className='btn btn-primary btn-sm' disabled={searching}>
              {searching
                ? searchProgress
                  ? `搜索中 ${searchProgress.searched}/${searchProgress.total}`
                  : '搜索中…'
                : '搜索'}
            </button>
            {isSearchMode && (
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
          <div className='mx-auto flex max-w-6xl gap-1.5 overflow-x-auto px-4 pb-2.5'>
            {sources.map((src) => (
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
              </button>
            ))}
          </div>
        )}
      </header>

      <main className='mx-auto w-full max-w-6xl flex-1 px-4 py-4'>
        {!isSearchMode && activeSource && (activeSource.kinds?.length ?? 0) > 0 && (
          <section className='mb-4 flex flex-wrap items-center gap-2'>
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
                      className='text-base-content/60 px-1 text-xs font-semibold'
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
                      onClick={() => setToggleStates((prev) => ({ ...prev, [key]: !on }))}
                      className={clsx('btn btn-xs', on ? 'btn-secondary' : 'btn-outline')}
                    >
                      {kind.title}
                    </button>
                  </React.Fragment>
                );
              }
              if (kindType === 'select' && kind.options && kind.options.length > 0) {
                const key = `${activeSource.id}:${kind.title}`;
                const val = selectStates[key] ?? kind.value ?? kind.options[0] ?? '';
                return (
                  <React.Fragment key={`${kind.title}-${idx}`}>
                    {wrapBreak}
                    <select
                      style={itemStyle}
                      value={val}
                      onChange={(e) =>
                        setSelectStates((prev) => ({ ...prev, [key]: e.target.value }))
                      }
                      className='select select-xs select-bordered'
                    >
                      {kind.options.map((opt) => (
                        <option key={opt} value={opt}>
                          {kind.title}: {opt}
                        </option>
                      ))}
                    </select>
                  </React.Fragment>
                );
              }
              const isSelected = kind.url && kind.url === activeExploreUrl;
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
                      isSelected ? 'btn-neutral' : 'btn-ghost bg-base-200/70',
                    )}
                  >
                    {kind.title}
                  </button>
                </React.Fragment>
              );
            })}
          </section>
        )}

        {errorMsg && (
          <div className='alert alert-error mb-4 text-sm'>
            <RiErrorWarningLine className='h-5 w-5 shrink-0' />
            <span>{errorMsg}</span>
          </div>
        )}

        {sourceErrors.length > 0 && (
          <div className='bg-warning/10 border-warning/30 mb-4 space-y-1 rounded-lg border p-3 text-xs'>
            <div className='text-warning flex items-center gap-1.5 font-medium'>
              <RiErrorWarningLine className='h-4 w-4' />
              <span>部分书源返回异常</span>
            </div>
            {sourceErrors.map((err, i) => (
              <div key={`${err.sourceId}-${i}`} className='text-base-content/80'>
                <span className='font-medium'>{err.sourceName || err.sourceId}</span>
                {` [${err.code}]: ${err.detail}`}
                {err.remediation ? ` — ${err.remediation}` : ''}
              </div>
            ))}
          </div>
        )}

        {(loading || searching) && books.length === 0 && (
          <div className='text-base-content/60 py-16 text-center text-sm'>加载中…</div>
        )}

        {!loading && !searching && books.length === 0 && (
          <div className='text-base-content/50 py-16 text-center text-sm'>
            暂无结果。可前往 <Link href='/sources' className='link'>书源管理</Link> 订阅或导入书源。
          </div>
        )}

        {books.length > 0 && (
          <div className='grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5'>
            {books.map((book, idx) => (
              <DiscoverBookItem
                key={`${book.key}:${idx}`}
                book={book}
                onSelect={(b) => {
                  setSelectedBook(b);
                  setSelectedFormat('epub');
                  setActionNotice(null);
                }}
              />
            ))}
          </div>
        )}

        {!isSearchMode && books.length > 0 && (
          <div className='mt-6 flex items-center justify-center gap-3'>
            <button
              type='button'
              className='btn btn-sm btn-ghost'
              disabled={page <= 1 || loading}
              onClick={() => setPage((p) => Math.max(1, p - 1))}
            >
              上一页
            </button>
            <span className='text-base-content/60 text-xs'>第 {page} 页</span>
            <button
              type='button'
              className='btn btn-sm btn-ghost'
              disabled={loading}
              onClick={() => setPage((p) => p + 1)}
            >
              下一页
            </button>
          </div>
        )}
      </main>

      {selectedBook && (
        <div
          className='fixed inset-0 z-40 flex items-center justify-center bg-black/50 p-4'
          onClick={() => setSelectedBook(null)}
        >
          <div
            className='bg-base-100 border-base-200 max-h-[85vh] w-full max-w-lg overflow-y-auto rounded-xl border p-5 shadow-2xl'
            onClick={(e) => e.stopPropagation()}
          >
            <div className='flex items-start justify-between gap-3'>
              <div>
                <h2 className='text-lg font-semibold'>{selectedBook.name}</h2>
                <p className='text-base-content/70 mt-0.5 text-sm'>
                  {selectedBook.author || '未知作者'} ·{' '}
                  {selectedBook.origins.map((o) => o.sourceName).join(' / ')}
                </p>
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

            {selectedBook.intro && (
              <p className='text-base-content/80 mt-3 text-sm leading-relaxed whitespace-pre-line'>
                {selectedBook.intro}
              </p>
            )}

            {actionNotice && (
              <div className='bg-base-200 mt-3 rounded-lg px-3 py-2 text-xs'>{actionNotice}</div>
            )}

            <div className='mt-5 flex flex-wrap items-center gap-2'>
              {primaryExternalOrigin && (
                <>
                  <button
                    type='button'
                    className='btn btn-primary btn-sm gap-1.5'
                    disabled={importing}
                    onClick={() => void handleImport('epub')}
                  >
                    <RiDownloadLine className='h-4 w-4' />
                    {importing ? '入库中…' : '打包 EPUB3 入库'}
                  </button>
                  <button
                    type='button'
                    className='btn btn-outline btn-sm'
                    disabled={importing}
                    onClick={() => void handleImport('txt')}
                  >
                    仅存 TXT 快照
                  </button>
                </>
              )}

              {canCheckSerialUpdate && (
                <button
                  type='button'
                  className='btn btn-secondary btn-sm gap-1.5'
                  disabled={updatingSerial}
                  onClick={() => void handleCheckUpdate()}
                >
                  <RiRefreshLine className={clsx('h-4 w-4', updatingSerial && 'animate-spin')} />
                  检查更新
                </button>
              )}

              {selectedBook.bookHash && (
                <Link
                  href={`/reader?ids=${encodeURIComponent(selectedBook.bookHash)}`}
                  className='btn btn-ghost btn-sm ml-auto'
                >
                  立即阅读
                </Link>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
