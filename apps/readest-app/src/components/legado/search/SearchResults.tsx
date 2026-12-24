'use client';

// Results area of 阅读Sigma (legado-E) `ui/book/search/SearchActivity.kt` +
// `res/layout/activity_book_search.xml` (https://github.com/Luoyacheng/legado-E, GPL-3.0):
// refresh progress bar under the title bar, bookshelf matches on top (`tv_book_show` +
// `rv_bookshelf_search`), the streamed result list (`item_search`) and the start/stop floating
// button. Shared by the /search page and the bookshelf's "all" search.

import React, { useCallback, useMemo, useState } from 'react';
import { MdPlayArrow, MdStop } from 'react-icons/md';
import SearchBookRow from '@/components/legado/SearchBookRow';
import { useAuth } from '@/context/AuthContext';
import { useAppRouter } from '@/hooks/useAppRouter';
import { useTranslation } from '@/hooks/useTranslation';
import { useUnifiedSearch } from '@/hooks/useUnifiedSearch';
import {
  discoverMergeKey,
  type DiscoverMediaType,
  type DiscoverMergedWork,
  type DiscoverSourceError,
} from '@/services/bookroom/discoverApi';
import { friendlyCodeMessage, friendlyErrorMessage } from '@/services/bookroom/friendlyError';
import { isLocalDiscoverWork } from '@/services/bookroom/unifiedSearch';
import type { Book } from '@/types/book';
import { navigateToLogin, navigateToPlayer, navigateToReader } from '@/utils/nav';
import { openBookInfo } from './bookHandoff';
import { describeSearchScope } from './searchPrefs';
import { useCatalogSources } from './useCatalogSources';

export interface SearchResultsProps {
  /** Submitted search key. */
  query: string;
  /** Bump to search without the typing debounce. */
  immediateNonce?: number;
  /** The user's books; matches are listed above the online results. */
  books: Book[];
  /** `''` = all sources, otherwise a source id or a group name. */
  scope: string;
  precision: boolean;
  mediaType?: DiscoverMediaType;
  onScopeChange: (scope: string) => void;
  onPrecisionChange: (value: boolean) => void;
  onMediaTypeChange?: (value: DiscoverMediaType) => void;
  onOpenLocalBook: (book: Book) => void;
  onProgress?: (value: number | null) => void;
  /** Extra actions offered when nothing was found. */
  emptyActions?: React.ReactNode;
}

function distinctFailures(errors: DiscoverSourceError[]): DiscoverSourceError[] {
  const seen = new Set<string>();
  return errors.filter((e) => {
    if (seen.has(e.sourceId)) return false;
    seen.add(e.sourceId);
    return true;
  });
}

const SearchResults: React.FC<SearchResultsProps> = ({
  query,
  immediateNonce = 0,
  books,
  scope,
  precision,
  mediaType = 'all',
  onScopeChange,
  onPrecisionChange,
  onMediaTypeChange,
  onOpenLocalBook,
  onProgress,
  emptyActions,
}) => {
  const _ = useTranslation();
  const router = useAppRouter();
  const { user, token } = useAuth();
  const isAuthenticated = Boolean(user || token);
  const [showFailures, setShowFailures] = useState(false);

  const {
    localWorks,
    remoteWorks,
    localBookByHash,
    remoteSearching,
    remoteCompleted,
    stopped,
    progress,
    truncated,
    capped,
    sourceErrors,
    remoteError,
    unauthenticated,
    emptyReason,
    page,
    loadingMore,
    hasMore,
    page1Completed,
    lastFailedAction,
    loadMore,
    retryLoadMore,
    stop,
    retry,
  } = useUnifiedSearch({
    query,
    books,
    enabled: Boolean(query.trim()),
    isAuthenticated,
    scope,
    precision,
    mediaType,
    immediateNonce,
    onProgress,
  });

  const { sources } = useCatalogSources(Boolean(scope));
  const scopeName = useMemo(() => describeSearchScope(scope, sources).name, [scope, sources]);
  const failures = useMemo(() => distinctFailures(sourceErrors), [sourceErrors]);

  const handleSelect = useCallback(
    (work: DiscoverMergedWork) => {
      if (isLocalDiscoverWork(work) && work.bookHash) {
        const local = localBookByHash.get(work.bookHash);
        if (local) {
          onOpenLocalBook(local);
          return;
        }
      }
      if (!openBookInfo(router, work) && work.bookHash) {
        if (work.format?.toUpperCase() === 'LEGADOAUDIO' || work.sourceType === 1) {
          navigateToPlayer(router, work.bookHash);
        } else {
          navigateToReader(router, [work.bookHash]);
        }
      }
    },
    [localBookByHash, onOpenLocalBook, router],
  );

  const percent =
    progress && progress.total > 0
      ? Math.min(100, Math.round((progress.searched / progress.total) * 100))
      : undefined;
  const completedSummary =
    remoteCompleted && !truncated && !stopped && !remoteError && !unauthenticated;
  const canLoadMore =
    !remoteSearching &&
    !loadingMore &&
    !remoteError &&
    hasMore &&
    page1Completed &&
    remoteWorks.length > 0 &&
    (remoteCompleted || stopped);
  const handleResumeOrRetry =
    lastFailedAction === 'loadMore' || (stopped && page1Completed && hasMore)
      ? retryLoadMore
      : retry;
  const exhausted =
    !remoteSearching &&
    !loadingMore &&
    remoteCompleted &&
    page > 1 &&
    !hasMore &&
    remoteWorks.length > 0;
  const scopedEmpty =
    remoteCompleted &&
    !stopped &&
    !remoteError &&
    !unauthenticated &&
    remoteWorks.length === 0 &&
    (Boolean(scope) || precision);

  return (
    <div className='relative flex h-full min-h-0 flex-col'>
      <div className='h-0.5 shrink-0'>
        {(remoteSearching || loadingMore) && (
          <progress
            aria-label={_('Search')}
            className='progress progress-primary block h-0.5 w-full rounded-none'
            value={percent}
            max={100}
          />
        )}
      </div>

      {onMediaTypeChange && (
        <div
          className='border-base-200 flex shrink-0 items-center gap-1.5 border-b px-3 py-1.5'
          role='tablist'
          aria-label={_('Media type')}
        >
          {(
            [
              ['all', _('All')],
              ['text', _('Text')],
              ['audio', _('Audio')],
            ] as Array<[DiscoverMediaType, string]>
          ).map(([val, label]) => {
            const active = mediaType === val;
            return (
              <button
                key={val}
                type='button'
                role='tab'
                aria-selected={active}
                className={
                  active
                    ? 'btn btn-xs btn-primary rounded-full'
                    : 'btn btn-xs btn-ghost rounded-full'
                }
                onClick={() => onMediaTypeChange(val)}
              >
                {label}
              </button>
            );
          })}
        </div>
      )}

      {(remoteSearching || loadingMore || stopped) && (
        <div className='border-base-200 bg-base-100 flex shrink-0 items-center justify-between gap-2 border-b px-3 py-1.5 text-xs'>
          <span className='text-base-content/75 flex min-w-0 items-center gap-2'>
            <span className='truncate'>
              {remoteSearching || loadingMore
                ? _('Searching {{done}}/{{total}}…', {
                    done: progress?.searched ?? 0,
                    total: progress?.total ?? 0,
                  })
                : _('Search stopped')}
            </span>
            {remoteWorks.length > 0 && (
              <span className='text-base-content/55 shrink-0 tabular-nums'>
                {_('{{count}} results', { count: remoteWorks.length })}
              </span>
            )}
          </span>
          <button
            type='button'
            className='btn btn-primary btn-xs shrink-0 gap-1'
            onClick={remoteSearching || loadingMore ? stop : handleResumeOrRetry}
            aria-label={remoteSearching || loadingMore ? _('Stop') : _('Start')}
            title={remoteSearching || loadingMore ? _('Stop') : _('Start')}
          >
            {remoteSearching || loadingMore ? (
              <MdStop className='h-4 w-4' />
            ) : (
              <MdPlayArrow className='h-4 w-4' />
            )}
            {remoteSearching || loadingMore ? _('Stop') : _('Start')}
          </button>
        </div>
      )}

      <div
        className='min-h-0 flex-1 overflow-y-auto'
        style={{
          paddingBottom:
            'calc(var(--now-playing-inset, 0px) + var(--safe-area-inset-bottom, 0px) + 5rem)',
        }}
      >
        <div className='mx-auto flex w-full max-w-3xl flex-col gap-2 py-2'>
          {unauthenticated && (
            <div
              role='status'
              className='bg-info/10 border-info/30 mx-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs'
            >
              <span>{_('Sign in to search online book sources')}</span>
              <button
                type='button'
                onClick={() => navigateToLogin(router)}
                className='btn btn-primary btn-xs'
              >
                {_('Sign In')}
              </button>
            </div>
          )}

          {truncated && (
            <div
              role='status'
              className='bg-info/10 border-info/30 mx-3 rounded-lg border px-3 py-2 text-xs'
            >
              {_('Search stopped after {{searched}} of {{total}} sources.', {
                searched: progress?.searched ?? 0,
                total: progress?.total ?? 0,
              })}
            </div>
          )}

          {completedSummary && (
            <div role='status' className='bg-base-200/60 mx-3 rounded-lg px-3 py-2 text-xs'>
              {_('Search complete: {{count}} results', { count: remoteWorks.length })}
            </div>
          )}

          {failures.length > 0 && (
            <div className='bg-warning/10 border-warning/30 mx-3 rounded-lg border px-3 py-2 text-xs'>
              <button
                type='button'
                className='flex w-full items-center justify-between gap-2 text-start'
                aria-expanded={showFailures}
                onClick={() => setShowFailures((v) => !v)}
              >
                <span>
                  {_('{{count}} sources could not be searched', { count: failures.length })}
                </span>
                <span className='text-base-content/60'>
                  {showFailures ? _('Hide') : _('Details')}
                </span>
              </button>
              {showFailures && (
                <ul className='mt-1.5 flex flex-col gap-0.5'>
                  {failures.map((err) => (
                    <li key={err.sourceId} className='flex items-start justify-between gap-2'>
                      <span className='min-w-0 flex-1 truncate'>{err.sourceName}</span>
                      <span className='text-base-content/65 shrink-0'>
                        {friendlyCodeMessage(_, err.code)}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}

          {capped && !remoteSearching && (
            <div
              role='status'
              className='bg-base-200/70 text-base-content/75 mx-3 flex items-center justify-between gap-2 rounded-lg px-3 py-2 text-xs'
            >
              <span>
                {progress?.availableTotal != null
                  ? _(
                      'Searched {{count}} of {{total}} enabled sources; choose a source or group to narrow further.',
                      {
                        count: progress.total,
                        total: progress.availableTotal,
                      },
                    )
                  : _('Source search limit reached; choose a source or group to narrow further.')}
              </span>
            </div>
          )}

          {remoteError != null && (
            <div
              role='alert'
              className='bg-error/10 border-error/30 text-error mx-3 flex items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs'
            >
              <span>{friendlyErrorMessage(_, remoteError)}</span>
              <button
                type='button'
                onClick={lastFailedAction === 'loadMore' ? retryLoadMore : retry}
                className='btn btn-ghost btn-xs'
              >
                {_('Retry')}
              </button>
            </div>
          )}

          {scopedEmpty && (
            <div
              role='status'
              className='bg-base-200/60 mx-3 flex flex-wrap items-center justify-between gap-2 rounded-lg px-3 py-2 text-xs'
            >
              <span>
                {scope
                  ? _('No results in {{scope}}.', { scope: scopeName })
                  : _('No results with precise search.')}
              </span>
              <span className='flex gap-1'>
                {precision && (
                  <button
                    type='button'
                    className='btn btn-ghost btn-xs'
                    onClick={() => onPrecisionChange(false)}
                  >
                    {_('Turn off precise search')}
                  </button>
                )}
                {scope && (
                  <button
                    type='button'
                    className='btn btn-ghost btn-xs'
                    onClick={() => onScopeChange('')}
                  >
                    {_('All Sources')}
                  </button>
                )}
              </span>
            </div>
          )}

          {localWorks.length > 0 && (
            <section aria-label={_('Bookshelf')}>
              <h2 className='text-base-content/60 px-3 py-1.5 text-xs font-medium'>
                {_('Bookshelf')}
              </h2>
              <div className='divide-base-200 divide-y'>
                {localWorks.map((work) => (
                  <SearchBookRow key={work.key} book={work} onSelect={handleSelect} />
                ))}
              </div>
            </section>
          )}

          {remoteWorks.length > 0 && (
            <section aria-label={_('Search results')}>
              {localWorks.length > 0 && <div className='border-base-200 mx-3 border-t' />}
              <div className='divide-base-200 divide-y'>
                {remoteWorks.map((work) => (
                  <SearchBookRow key={discoverMergeKey(work)} book={work} onSelect={handleSelect} />
                ))}
              </div>
              {loadingMore && (
                <div
                  role='status'
                  className='flex items-center justify-center gap-2 px-3 py-4 text-xs'
                >
                  <span className='loading loading-spinner loading-xs' aria-hidden='true' />
                  <span className='text-base-content/65'>{_('Loading more…')}</span>
                </div>
              )}
              {canLoadMore && (
                <div className='px-3 py-3'>
                  <button
                    type='button'
                    className='btn btn-outline btn-sm w-full'
                    onClick={loadMore}
                  >
                    {_('Load more')}
                  </button>
                </div>
              )}
              {exhausted && !loadingMore && (
                <div role='status' className='text-base-content/50 px-3 py-3 text-center text-xs'>
                  {_('No more results')}
                </div>
              )}
            </section>
          )}

          {emptyReason && (
            <div role='status' className='flex flex-col items-center gap-3 px-6 py-16 text-center'>
              <p className='text-base-content/70 text-sm'>
                {emptyReason === 'unauthenticated'
                  ? _('Sign in to search online book sources')
                  : emptyReason === 'no-remote-sources'
                    ? _('No book sources are enabled')
                    : _('No results found')}
              </p>
              <div className='flex flex-wrap items-center justify-center gap-2'>
                {emptyReason === 'no-remote-sources' && (
                  <button
                    type='button'
                    className='btn btn-primary btn-sm'
                    onClick={() => router.push('/sources')}
                  >
                    {_('Sources management')}
                  </button>
                )}
                {emptyActions}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

export default SearchResults;
