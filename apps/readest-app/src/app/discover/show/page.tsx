'use client';

// Mirrors 阅读Sigma (legado-E) `ui/book/explore/ExploreShowActivity.kt`
// (https://github.com/Luoyacheng/legado-E, GPL-3.0): paginated category book list rendered with
// Legado's search row (`SearchBookRow`), infinite scroll while `hasMore` is true, tapping a row
// opens `/book`.

import { Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import LegadoToolbar from '@/components/legado/LegadoToolbar';
import SearchBookRow from '@/components/legado/SearchBookRow';
import { openBookInfo } from '@/components/legado/search/bookHandoff';
import { useAppRouter } from '@/hooks/useAppRouter';
import { useTranslation } from '@/hooks/useTranslation';
import {
  discoverMergeKey,
  fetchDiscoverBooks,
  type DiscoverMergedWork,
} from '@/services/bookroom/discoverApi';
import { friendlyErrorMessage } from '@/services/bookroom/friendlyError';
import { isLocalDiscoverWork } from '@/services/bookroom/unifiedSearch';
import { useThemeStore } from '@/store/themeStore';
import { navigateToPlayer, navigateToReader } from '@/utils/nav';

function DiscoverShowContent() {
  const _ = useTranslation();
  const tRef = useRef(_);
  tRef.current = _;
  const router = useAppRouter();
  const safeAreaInsets = useThemeStore((s) => s.safeAreaInsets);
  const searchParams = useSearchParams();
  const sourceId = searchParams?.get('source') ?? '';
  const exploreUrl = searchParams?.get('url') ?? '';
  const title = searchParams?.get('title') || _('Discovery');

  const [books, setBooks] = useState<DiscoverMergedWork[]>([]);
  const booksRef = useRef<DiscoverMergedWork[]>([]);
  const [page, setPage] = useState(1);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [appendFailed, setAppendFailed] = useState(false);
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  const requestSeqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => () => abortRef.current?.abort(), []);

  const loadPage = useCallback(
    async (targetPage: number, append: boolean) => {
      abortRef.current?.abort();
      if (!sourceId || !exploreUrl) {
        setLoading(false);
        return;
      }
      const seq = ++requestSeqRef.current;
      const controller = new AbortController();
      abortRef.current = controller;
      if (append) setLoadingMore(true);
      else setLoading(true);
      setErrorMsg(null);
      setAppendFailed(false);
      try {
        const res = await fetchDiscoverBooks({
          source: sourceId,
          url: exploreUrl,
          page: targetPage,
          signal: controller.signal,
        });
        if (seq !== requestSeqRef.current || controller.signal.aborted) return;
        const incoming = res.items ?? [];
        const base = append ? booksRef.current : [];
        const seen = new Set(base.map((b) => discoverMergeKey(b)));
        const nextList = [...base];
        let addedCount = 0;
        for (const item of incoming) {
          const mk = discoverMergeKey(item);
          if (!seen.has(mk)) {
            seen.add(mk);
            nextList.push(item);
            addedCount += 1;
          }
        }
        booksRef.current = nextList;
        setBooks(nextList);
        setPage(targetPage);
        setHasMore(Boolean(res.hasMore) && incoming.length > 0 && (!append || addedCount > 0));
      } catch (err) {
        if (
          seq !== requestSeqRef.current ||
          controller.signal.aborted ||
          (err as Error)?.name === 'AbortError'
        ) {
          return;
        }
        setErrorMsg(friendlyErrorMessage(tRef.current, err));
        if (append) {
          setAppendFailed(true);
        } else {
          setHasMore(false);
        }
      } finally {
        if (abortRef.current === controller) abortRef.current = null;
        if (seq === requestSeqRef.current) {
          setLoading(false);
          setLoadingMore(false);
        }
      }
    },
    [sourceId, exploreUrl],
  );

  useEffect(() => {
    booksRef.current = [];
    setBooks([]);
    setPage(1);
    setHasMore(false);
    setAppendFailed(false);
    void loadPage(1, false);
  }, [loadPage]);

  useEffect(() => {
    const el = sentinelRef.current;
    if (
      !el ||
      !hasMore ||
      loading ||
      loadingMore ||
      appendFailed ||
      typeof IntersectionObserver === 'undefined'
    ) {
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          void loadPage(page + 1, true);
        }
      },
      { rootMargin: '200px' },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [hasMore, loading, loadingMore, appendFailed, page, loadPage]);

  const handleSelectBook = useCallback(
    (work: DiscoverMergedWork) => {
      if (isLocalDiscoverWork(work) && work.bookHash) {
        if (work.format?.toUpperCase() === 'LEGADOAUDIO' || work.sourceType === 1) {
          navigateToPlayer(router, work.bookHash);
        } else {
          navigateToReader(router, [work.bookHash]);
        }
        return;
      }
      openBookInfo(router, work);
    },
    [router],
  );

  return (
    <div className='bg-base-100 text-base-content flex min-h-dvh flex-col font-sans'>
      <LegadoToolbar title={title} backHref='/discover' />

      <main
        className='mx-auto flex w-full max-w-5xl flex-1 flex-col'
        style={{
          paddingBottom: safeAreaInsets?.bottom ? `${safeAreaInsets.bottom}px` : undefined,
        }}
      >
        {errorMsg && (
          <div
            className='alert alert-error m-3 flex items-center justify-between gap-2 py-2 text-sm'
            role='alert'
          >
            <span>{errorMsg}</span>
            <button
              type='button'
              className='btn btn-ghost btn-xs'
              onClick={() => void loadPage(appendFailed ? page + 1 : 1, appendFailed)}
            >
              {_('Retry')}
            </button>
          </div>
        )}

        {loading ? (
          <div className='flex flex-1 items-center justify-center py-12'>
            <span className='loading loading-spinner loading-md' />
          </div>
        ) : books.length === 0 ? (
          <div className='text-base-content/60 flex flex-1 items-center justify-center py-16 text-sm'>
            {_('Empty now!')}
          </div>
        ) : (
          <div className='divide-base-200 eink:divide-base-content/30 divide-y'>
            {books.map((book) => (
              <SearchBookRow key={discoverMergeKey(book)} book={book} onSelect={handleSelectBook} />
            ))}
          </div>
        )}

        {hasMore && (
          <div ref={sentinelRef} className='flex justify-center py-4'>
            <button
              type='button'
              className='btn btn-ghost btn-sm'
              onClick={() => void loadPage(page + 1, true)}
              disabled={loadingMore}
            >
              {loadingMore && <span className='loading loading-spinner loading-xs' />}
              {_('Load more')}
            </button>
          </div>
        )}
      </main>
    </div>
  );
}

export default function DiscoverShowPage() {
  return (
    <Suspense
      fallback={
        <div className='flex min-h-dvh items-center justify-center'>
          <span className='loading loading-spinner loading-md' />
        </div>
      }
    >
      <DiscoverShowContent />
    </Suspense>
  );
}
