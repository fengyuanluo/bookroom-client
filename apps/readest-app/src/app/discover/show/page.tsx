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
import { fetchDiscoverBooks, type DiscoverMergedWork } from '@/services/bookroom/discoverApi';
import { friendlyErrorMessage } from '@/services/bookroom/friendlyError';
import { isLocalDiscoverWork } from '@/services/bookroom/unifiedSearch';
import { navigateToReader } from '@/utils/nav';

function DiscoverShowContent() {
  const _ = useTranslation();
  const router = useAppRouter();
  const searchParams = useSearchParams();
  const sourceId = searchParams?.get('source') ?? '';
  const exploreUrl = searchParams?.get('url') ?? '';
  const title = searchParams?.get('title') || _('Discovery');

  const [books, setBooks] = useState<DiscoverMergedWork[]>([]);
  const [page, setPage] = useState(1);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  const requestSeqRef = useRef(0);

  const loadPage = useCallback(
    async (targetPage: number, append: boolean) => {
      if (!sourceId || !exploreUrl) {
        setLoading(false);
        return;
      }
      const seq = ++requestSeqRef.current;
      if (append) setLoadingMore(true);
      else setLoading(true);
      setErrorMsg(null);
      try {
        const res = await fetchDiscoverBooks({
          source: sourceId,
          url: exploreUrl,
          page: targetPage,
        });
        if (seq !== requestSeqRef.current) return;
        const incoming = res.items ?? [];
        setBooks((prev) => {
          if (!append) return incoming;
          const seen = new Set(prev.map((b) => b.key));
          const merged = [...prev];
          for (const item of incoming) {
            if (!seen.has(item.key)) {
              seen.add(item.key);
              merged.push(item);
            }
          }
          return merged;
        });
        setPage(targetPage);
        setHasMore(Boolean(res.hasMore) && incoming.length > 0);
      } catch (err) {
        if (seq !== requestSeqRef.current) return;
        setErrorMsg(friendlyErrorMessage(_, err));
        setHasMore(false);
      } finally {
        if (seq === requestSeqRef.current) {
          setLoading(false);
          setLoadingMore(false);
        }
      }
    },
    [sourceId, exploreUrl, _],
  );

  useEffect(() => {
    setBooks([]);
    setPage(1);
    setHasMore(false);
    void loadPage(1, false);
  }, [loadPage]);

  useEffect(() => {
    const el = sentinelRef.current;
    if (!el || !hasMore || loading || loadingMore || typeof IntersectionObserver === 'undefined') {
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
  }, [hasMore, loading, loadingMore, page, loadPage]);

  const handleSelectBook = useCallback(
    (work: DiscoverMergedWork) => {
      if (isLocalDiscoverWork(work) && work.bookHash) {
        navigateToReader(router, [work.bookHash]);
        return;
      }
      openBookInfo(router, work);
    },
    [router],
  );

  return (
    <div className='bg-base-100 text-base-content flex min-h-screen flex-col font-sans'>
      <LegadoToolbar title={title} backHref='/discover' />

      <main className='mx-auto flex w-full max-w-5xl flex-1 flex-col'>
        {errorMsg && (
          <div className='alert alert-error m-3 py-2 text-sm' role='alert'>
            <span>{errorMsg}</span>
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
              <SearchBookRow key={book.key} book={book} onSelect={handleSelectBook} />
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
        <div className='flex min-h-screen items-center justify-center'>
          <span className='loading loading-spinner loading-md' />
        </div>
      }
    >
      <DiscoverShowContent />
    </Suspense>
  );
}
