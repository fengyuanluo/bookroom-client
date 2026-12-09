'use client';

import clsx from 'clsx';
import React from 'react';
import { MdClose, MdErrorOutline, MdRefresh } from 'react-icons/md';

import { useTranslation } from '@/hooks/useTranslation';
import { useLibraryStore } from '@/store/libraryStore';

export interface BackgroundSyncBadgeProps {
  onCancel: () => void;
  onRetry: () => void;
}

/**
 * Non-blocking background sync indicator rendered in the top banner.
 * Never obscures or intercepts clicks on search, sort, categories, or books.
 */
export const BackgroundSyncBadge: React.FC<BackgroundSyncBadgeProps> = ({ onCancel, onRetry }) => {
  const _ = useTranslation();
  const backgroundSync = useLibraryStore((s) => s.backgroundSync);
  const isSyncing = useLibraryStore((s) => s.isSyncing);
  const isPullingLibrary = useLibraryStore((s) => s.isPullingLibrary);
  const syncProgress = useLibraryStore((s) => s.syncProgress);

  const isActiveSync = backgroundSync.status === 'syncing' || isSyncing || isPullingLibrary;
  const isError = !isActiveSync && backgroundSync.status === 'error';

  if (!isActiveSync && !isError) {
    return null;
  }

  const hasRatio =
    backgroundSync.totalCount !== null &&
    backgroundSync.totalCount > 0 &&
    backgroundSync.loadedCount > 0;
  const pct = hasRatio
    ? Math.min(100, Math.round((backgroundSync.loadedCount / backgroundSync.totalCount!) * 100))
    : syncProgress > 0
      ? Math.min(100, Math.round(syncProgress * 100))
      : null;

  const statusText = isError
    ? _('Sync failed')
    : hasRatio
      ? _('Syncing {{loaded}}/{{total}}', {
          loaded: backgroundSync.loadedCount,
          total: backgroundSync.totalCount!,
        })
      : backgroundSync.loadedCount > 0
        ? _('Syncing ({{loaded}})…', { loaded: backgroundSync.loadedCount })
        : _('Syncing library…');

  return (
    <div
      data-testid='background-sync-bar'
      data-sync-status={isError ? 'error' : 'syncing'}
      data-sync-batches={backgroundSync.batchCount}
      data-sync-loaded={backgroundSync.loadedCount}
      data-sync-total={backgroundSync.totalCount ?? ''}
      className='pointer-events-none relative w-full'
    >
      {isActiveSync && (
        <div
          role='progressbar'
          aria-label={_('Library Sync Progress')}
          aria-valuenow={pct ?? undefined}
          aria-valuemin={0}
          aria-valuemax={100}
          className='bg-base-300/60 h-0.5 w-full overflow-hidden'
        >
          <div
            className={clsx(
              'bg-primary h-full transition-all duration-200',
              pct === null && 'w-1/3 animate-pulse',
            )}
            style={pct !== null ? { width: `${Math.max(8, pct)}%` } : undefined}
          />
        </div>
      )}

      <div className='flex justify-end px-3 pt-1 sm:px-6'>
        <div
          role='status'
          aria-live='polite'
          data-testid='background-sync-badge'
          className={clsx(
            'pointer-events-auto inline-flex h-6 items-center gap-1.5 rounded-full border px-2.5 text-[11px] font-medium shadow-xs',
            isError
              ? 'border-error/45 bg-error/10 text-error'
              : 'eink-bordered border-base-300/80 bg-base-100/95 text-base-content/80',
          )}
        >
          {isActiveSync ? (
            <>
              <span
                className='loading loading-spinner loading-xs text-primary'
                aria-hidden='true'
              />
              <span className='tabular-nums'>{statusText}</span>
              <button
                type='button'
                onClick={onCancel}
                aria-label={_('Cancel sync')}
                title={_('Cancel sync')}
                className='hover:bg-base-200 -me-1 inline-flex h-4 w-4 items-center justify-center rounded-full transition-colors'
              >
                <MdClose aria-hidden='true' className='h-3 w-3' />
              </button>
            </>
          ) : (
            <>
              <MdErrorOutline aria-hidden='true' className='h-3.5 w-3.5 shrink-0' />
              <span>{statusText}</span>
              <button
                type='button'
                onClick={onRetry}
                className='text-primary hover:underline inline-flex items-center gap-0.5 font-semibold'
              >
                <MdRefresh aria-hidden='true' className='h-3 w-3' />
                <span>{_('Retry')}</span>
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
};

export default BackgroundSyncBadge;
