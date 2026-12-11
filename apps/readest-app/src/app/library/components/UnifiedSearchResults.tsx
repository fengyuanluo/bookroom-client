'use client';

import clsx from 'clsx';
import Link from 'next/link';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { MdManageSearch } from 'react-icons/md';
import {
  RiBookOpenLine,
  RiCloseLine,
  RiCompass3Line,
  RiDownloadLine,
  RiErrorWarningLine,
  RiRefreshLine,
  RiSettings3Line,
  RiSparklingLine,
} from 'react-icons/ri';
import DiscoverBookItem from '@/components/DiscoverBookItem';
import { useAuth } from '@/context/AuthContext';
import { useAppRouter } from '@/hooks/useAppRouter';
import { useTranslation } from '@/hooks/useTranslation';
import { useUnifiedSearch, type UnifiedSearchScope } from '@/hooks/useUnifiedSearch';
import {
  importDiscoverBook,
  type DiscoverImportProgress,
  type DiscoverMergedWork,
  type DiscoverOriginHit,
} from '@/services/bookroom/discoverApi';
import { isLocalDiscoverWork } from '@/services/bookroom/unifiedSearch';
import type { Book } from '@/types/book';
import { navigateToLogin, navigateToReader } from '@/utils/nav';

interface UnifiedSearchResultsProps {
  books: Book[];
  query: string;
  immediateNonce?: number;
  onOpenLocalBook: (book: Book) => void;
  onSearchContents: () => void;
  onProgress?: (value: number | null) => void;
}

const UnifiedSearchResults: React.FC<UnifiedSearchResultsProps> = ({
  books,
  query,
  immediateNonce = 0,
  onOpenLocalBook,
  onSearchContents,
  onProgress,
}) => {
  const _ = useTranslation();
  const router = useAppRouter();
  const { user, token } = useAuth();
  const isAuthenticated = Boolean(user || token);

  const [scope, setScope] = useState<UnifiedSearchScope>('all');
  const [precision, setPrecision] = useState(false);

  const [selectedBook, setSelectedBook] = useState<DiscoverMergedWork | null>(null);
  const [selectedOriginIdx, setSelectedOriginIdx] = useState(0);
  const [importing, setImporting] = useState(false);
  const [importProgress, setImportProgress] = useState<DiscoverImportProgress | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const dialogRef = useRef<HTMLDivElement>(null);

  const {
    localWorks,
    remoteWorks,
    localBookByHash,
    remoteSearching,
    progress,
    truncated,
    capped,
    sourceErrors,
    remoteError,
    unauthenticated,
    emptyReason,
    stop,
    retry,
  } = useUnifiedSearch({
    query,
    books,
    enabled: Boolean(query.trim()),
    isAuthenticated,
    scope,
    precision,
    immediateNonce,
    onProgress,
  });

  useEffect(() => {
    if (!selectedBook) return;
    dialogRef.current?.focus();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !importing) {
        setSelectedBook(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [selectedBook, importing]);

  const externalOrigins = useMemo<DiscoverOriginHit[]>(
    () => (selectedBook?.origins ?? []).filter((o) => o.sourceId !== 'library' && o.bookUrl),
    [selectedBook],
  );
  const chosenExternalOrigin = externalOrigins[selectedOriginIdx] ?? externalOrigins[0] ?? null;

  const handleSelectWork = (work: DiscoverMergedWork) => {
    if (isLocalDiscoverWork(work) && work.bookHash) {
      const localBook = localBookByHash.get(work.bookHash);
      if (localBook) {
        onOpenLocalBook(localBook);
        return;
      }
    }
    if (work.inLibrary && work.bookHash) {
      const localBook = localBookByHash.get(work.bookHash);
      if (localBook) {
        onOpenLocalBook(localBook);
        return;
      }
      navigateToReader(router, [work.bookHash]);
      return;
    }
    setSelectedBook(work);
    setSelectedOriginIdx(0);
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

  const scopeOptions: { id: UnifiedSearchScope; label: string }[] = [
    { id: 'all', label: _('All Sources') },
    { id: 'library', label: _('Library Only') },
    { id: 'local', label: _('Local Only') },
  ];

  return (
    <div className='unified-search-results flex h-full min-h-0 flex-col font-sans'>
      <div className='border-base-200/80 flex shrink-0 flex-wrap items-center justify-between gap-2 border-b px-4 py-2 sm:px-6'>
        <div className='flex flex-wrap items-center gap-1.5'>
          {scopeOptions.map((opt) => (
            <button
              key={opt.id}
              type='button'
              aria-pressed={scope === opt.id}
              onClick={() => setScope(opt.id)}
              className={clsx(
                'btn btn-xs rounded-full',
                scope === opt.id ? 'btn-primary' : 'btn-ghost bg-base-100/80',
              )}
            >
              {opt.label}
            </button>
          ))}
          {scope !== 'local' && (
            <button
              type='button'
              aria-pressed={precision}
              onClick={() => setPrecision((p) => !p)}
              title={_('Exact match on title or author')}
              className={clsx(
                'btn btn-xs rounded-full',
                precision ? 'btn-secondary' : 'btn-ghost bg-base-100/80',
              )}
            >
              <RiSparklingLine className='h-3.5 w-3.5' />
              <span>{_('Exact')}</span>
            </button>
          )}
        </div>

        <div className='flex items-center gap-2 text-xs'>
          {remoteSearching && (
            <span
              className='text-base-content/65 flex items-center gap-1.5'
              role='status'
              aria-live='polite'
            >
              <span className='loading loading-spinner loading-xs' />
              {progress && progress.total > 0
                ? _('Searched {{searched}}/{{total}} sources', {
                    searched: progress.searched,
                    total: progress.total,
                  })
                : _('Searching online sources…')}
              <button type='button' onClick={stop} className='btn btn-ghost btn-xs px-1.5'>
                {_('Stop')}
              </button>
            </span>
          )}
          <button
            type='button'
            onClick={onSearchContents}
            className='btn btn-ghost btn-xs bg-base-100/80 gap-1 rounded-full'
          >
            <MdManageSearch aria-hidden='true' className='h-4 w-4' />
            <span>{_('Full Text Search')}</span>
          </button>
        </div>
      </div>

      <div
        className='min-h-0 flex-1 space-y-5 overflow-y-auto px-4 py-3 sm:px-6'
        style={{
          paddingBottom:
            'calc(var(--now-playing-inset, 0px) + var(--safe-area-inset-bottom, 0px) + 1rem)',
        }}
      >
        {unauthenticated && (
          <div
            role='status'
            className='bg-info/10 border-info/30 flex flex-wrap items-center justify-between gap-2 rounded-xl border px-3.5 py-2.5 text-xs'
          >
            <span className='text-base-content/85'>
              {_('Sign in to search online book sources')}
            </span>
            <button
              type='button'
              onClick={() => navigateToLogin(router)}
              className='btn btn-primary btn-xs'
            >
              {_('Sign In')}
            </button>
          </div>
        )}

        {(truncated || capped) && (
          <div className='bg-info/10 border-info/30 flex items-center gap-2 rounded-xl border px-3 py-2 text-xs'>
            <RiErrorWarningLine className='text-info h-4 w-4 shrink-0' />
            <span>
              {progress?.availableTotal != null && progress.availableTotal > progress.total
                ? _(
                    'Searched {{searched}} of {{availableTotal}} enabled sources (source limit or search deadline reached)',
                    {
                      searched: progress.searched,
                      availableTotal: progress.availableTotal,
                    },
                  )
                : _('Search stopped at deadline; showing partial results returned so far')}
            </span>
          </div>
        )}

        {remoteError && (
          <div className='bg-error/10 border-error/30 text-error flex flex-wrap items-center justify-between gap-2 rounded-xl border px-3 py-2 text-xs'>
            <span>{remoteError}</span>
            <button type='button' onClick={retry} className='btn btn-ghost btn-xs gap-1'>
              <RiRefreshLine className='h-3.5 w-3.5' />
              {_('Retry')}
            </button>
          </div>
        )}

        {sourceErrors.length > 0 && (
          <div className='space-y-1.5'>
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

        {localWorks.length > 0 && (
          <section aria-label={_('Local Bookshelf')}>
            <div className='mb-2.5 flex items-center justify-between'>
              <h2 className='text-base-content/75 text-xs font-semibold uppercase tracking-wider'>
                {_('Local Bookshelf')} ({localWorks.length})
              </h2>
            </div>
            <div className='grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5'>
              {localWorks.map((work) => (
                <DiscoverBookItem key={work.key} book={work} isLocal onSelect={handleSelectWork} />
              ))}
            </div>
          </section>
        )}

        {scope !== 'local' && !unauthenticated && (
          <section aria-label={_('Online & BookRoom Sources')}>
            {(remoteWorks.length > 0 || remoteSearching || emptyReason === 'local-only') && (
              <div className='mb-2.5 flex items-center justify-between'>
                <h2 className='text-base-content/75 text-xs font-semibold uppercase tracking-wider'>
                  {_('Online & BookRoom Sources')}
                  {remoteWorks.length > 0 ? ` (${remoteWorks.length})` : ''}
                </h2>
              </div>
            )}

            {remoteWorks.length > 0 ? (
              <div className='grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5'>
                {remoteWorks.map((work) => (
                  <DiscoverBookItem key={work.key} book={work} onSelect={handleSelectWork} />
                ))}
              </div>
            ) : remoteSearching ? (
              <div className='text-base-content/60 flex items-center justify-center py-10 text-sm'>
                <span className='loading loading-spinner loading-sm mr-2' />
                {_('Searching online sources…')}
              </div>
            ) : emptyReason === 'local-only' ? (
              <div
                role='status'
                className='bg-base-100/70 border-base-200 flex flex-wrap items-center justify-between gap-2 rounded-xl border px-4 py-3 text-xs'
              >
                <span className='text-base-content/70'>
                  {_('Only local bookshelf matches found')}
                </span>
                <div className='flex flex-wrap items-center gap-1.5'>
                  {precision && (
                    <button
                      type='button'
                      onClick={() => setPrecision(false)}
                      className='btn btn-ghost btn-xs'
                    >
                      {_('Disable exact match')}
                    </button>
                  )}
                  {scope !== 'all' && (
                    <button
                      type='button'
                      onClick={() => setScope('all')}
                      className='btn btn-ghost btn-xs'
                    >
                      {_('All Sources')}
                    </button>
                  )}
                  <Link href='/discover' className='btn btn-ghost btn-xs gap-1'>
                    <RiCompass3Line className='h-3.5 w-3.5' />
                    {_('Go to Discover')}
                  </Link>
                </div>
              </div>
            ) : null}
          </section>
        )}

        {emptyReason && emptyReason !== 'local-only' && (
          <div role='status' className='flex flex-col items-center gap-2 py-16 text-center'>
            <p className='text-base-content/75 text-sm font-medium'>
              {emptyReason === 'unauthenticated'
                ? _('No local matches found')
                : emptyReason === 'no-remote-sources'
                  ? _('No enabled remote sources')
                  : _('No matching results')}
            </p>
            <p className='text-base-content/55 max-w-sm text-xs'>
              {emptyReason === 'unauthenticated'
                ? _('Sign in to search online book sources')
                : emptyReason === 'no-remote-sources'
                  ? _('Enable book sources in Manage Sources or try searching local full text.')
                  : _('Try a different term, relax filters, or search full text.')}
            </p>
            <div className='mt-2 flex flex-wrap items-center justify-center gap-2'>
              {emptyReason === 'unauthenticated' && (
                <button
                  type='button'
                  onClick={() => navigateToLogin(router)}
                  className='btn btn-primary btn-sm'
                >
                  {_('Sign In')}
                </button>
              )}
              {emptyReason === 'no-remote-sources' && (
                <Link href='/sources' className='btn btn-primary btn-sm gap-1'>
                  <RiSettings3Line className='h-4 w-4' />
                  {_('Manage Sources')}
                </Link>
              )}
              {precision && (
                <button
                  type='button'
                  onClick={() => setPrecision(false)}
                  className='btn btn-outline btn-sm'
                >
                  {_('Disable exact match')}
                </button>
              )}
              {scope !== 'all' && (
                <button
                  type='button'
                  onClick={() => setScope('all')}
                  className='btn btn-outline btn-sm'
                >
                  {_('All Sources')}
                </button>
              )}
              <button
                type='button'
                onClick={onSearchContents}
                className='btn btn-outline btn-sm gap-1'
              >
                <MdManageSearch className='h-4 w-4' />
                {_('Switch to Full Text Search')}
              </button>
              <Link href='/discover' className='btn btn-ghost btn-sm gap-1'>
                <RiCompass3Line className='h-4 w-4' />
                {_('Go to Discover')}
              </Link>
            </div>
          </div>
        )}
      </div>

      {selectedBook && (
        <div
          className='fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4'
          onClick={() => !importing && setSelectedBook(null)}
        >
          <div
            ref={dialogRef}
            role='dialog'
            aria-modal='true'
            tabIndex={-1}
            className='bg-base-100 border-base-200 max-h-[88vh] w-full max-w-lg overflow-y-auto rounded-2xl border p-5 shadow-xl focus:outline-hidden'
            onClick={(e) => e.stopPropagation()}
          >
            <div className='flex items-start justify-between gap-3'>
              <div className='min-w-0'>
                <div className='flex flex-wrap items-center gap-1.5'>
                  <h2 className='text-lg font-semibold'>{selectedBook.name}</h2>
                  {selectedBook.format && (
                    <span className='badge badge-sm badge-ghost font-mono uppercase'>
                      {selectedBook.format}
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
                onClick={() => !importing && setSelectedBook(null)}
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

              {chosenExternalOrigin && !selectedBook.inLibrary && (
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
                    title={_('TXT is stored as a one-shot static snapshot without serial updates')}
                    onClick={() => void handleImport('txt')}
                  >
                    <RiDownloadLine className='h-4 w-4' />
                    {_('Import as TXT Snapshot')}
                  </button>
                </>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default UnifiedSearchResults;
