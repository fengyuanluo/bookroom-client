import clsx from 'clsx';
import React, { useState } from 'react';
import {
  MdOutlineCloudDownload,
  MdOutlineCloudUpload,
  MdOutlineDelete,
  MdOutlineEdit,
  MdOutlineCreateNewFolder,
  MdMenu,
  MdExpandMore,
  MdExpandLess,
  MdCheck,
  MdSwapHoriz,
} from 'react-icons/md';

import { Book } from '@/types/book';
import { BookMetadata } from '@/libs/document';
import type { SearchCandidate } from '@/services/search/types';
import { computeUniqueProviderCount, getCandidateTier } from '@/services/search/workGrouping';
import { openExternalUrl } from '@/utils/open';
import { sanitizeHtml } from '@/utils/sanitize';
import { getBookGoodreadsQuery, getGoodreadsSearchUrl } from '@/utils/goodreads';
import { useTranslation } from '@/hooks/useTranslation';
import { useSettingsStore } from '@/store/settingsStore';
import { useDefaultBookshelfCovers } from '@/hooks/useDefaultBookshelfCovers';
import { useEnv } from '@/context/EnvContext';
import {
  formatAuthors,
  formatCalibreColumnValue,
  formatDate,
  formatBytes,
  formatLanguage,
  formatPublisher,
  formatTitle,
  getBookPageCount,
  getContributorNames,
  getSeriesIndex,
} from '@/utils/book';
import { saveSysSettings } from '@/helpers/settings';
import BookCover from '@/components/BookCover';
import BookCoverViewer, { useBookCoverViewer } from '@/components/BookCoverViewer';
import BookStatsSection from '@/components/stats/BookStatsSection';
import Dropdown from '../Dropdown';
import MenuItem from '../MenuItem';

interface BookDetailViewProps {
  book: Book;
  metadata: BookMetadata | null;
  fileSize: number | null;
  remoteFileSize?: number | null;
  onEdit?: () => void;
  onRefreshMetadata?: () => void;
  onDelete?: () => void;
  onDeleteCloudBackup?: () => void;
  onDeleteLocalCopy?: () => void;
  onDownload?: () => void;
  onUpload?: () => void;
  onExport?: () => void;
  onAddToShelf?: () => void;
  onMetadataValueClick?: (type: 'tag' | 'subject', value: string) => void;
  candidates?: SearchCandidate[];
  activeCandidate?: SearchCandidate | null;
  uniqueProviderCount?: number;
  mergedFrom?: string[];
  probingSources?: boolean;
  onSelectCandidate?: (candidate: SearchCandidate) => void;
  hideStats?: boolean;
  sourceActionMode?: 'in_shelf' | 'primary_server' | 'external' | null;
  pendingSourceAction?: 'primary' | 'secondary' | null;
  onPrimarySourceAction?: () => void;
  onSecondarySourceAction?: () => void;
}

const BookDetailView: React.FC<BookDetailViewProps> = ({
  book,
  metadata,
  fileSize,
  remoteFileSize = null,
  onEdit,
  onRefreshMetadata,
  onDelete,
  onDeleteCloudBackup,
  onDeleteLocalCopy,
  onDownload,
  onUpload,
  onExport,
  onAddToShelf,
  onMetadataValueClick,
  candidates = [],
  activeCandidate = null,
  uniqueProviderCount,
  mergedFrom,
  probingSources = false,
  onSelectCandidate,
  hideStats = false,
  sourceActionMode = null,
  pendingSourceAction = null,
  onPrimarySourceAction,
  onSecondarySourceAction,
}) => {
  const _ = useTranslation();
  const { envConfig } = useEnv();
  const { settings } = useSettingsStore();
  const { skeuomorphicCovers } = useDefaultBookshelfCovers();
  const [subjectsExpanded, setSubjectsExpanded] = useState(false);
  const [sourcesPanelOpen, setSourcesPanelOpen] = useState(false);
  const { coverSrc, openCoverViewer, closeCoverViewer } = useBookCoverViewer(book);
  const subjects = getContributorNames(metadata?.subject);
  const visibleSubjects = subjectsExpanded ? subjects : subjects.slice(0, 3);

  const renderMetadataChip = (type: 'tag' | 'subject', value: string) => {
    const className = 'badge badge-outline h-auto min-h-6 whitespace-normal px-2 py-1 text-xs';
    return onMetadataValueClick ? (
      <button
        key={value}
        type='button'
        className={`${className} hover:bg-base-200`}
        onClick={() => onMetadataValueClick(type, value.trim())}
      >
        {value}
      </button>
    ) : (
      <span key={value} className={className}>
        {value}
      </span>
    );
  };

  // Export reads the book file off disk; `fileSize` is only non-null when
  // getBookFileSize could actually open the local copy.
  const hasLocalFile = fileSize !== null;
  const displayFileSize = fileSize ?? remoteFileSize ?? null;
  const primaryCandidates = candidates.filter((c) => c.origin !== 'external');
  const cachedOrFileCandidates = candidates.filter(
    (c) => c.origin === 'external' && getCandidateTier(c) !== 'online',
  );
  const onlineCandidates = candidates.filter(
    (c) => c.origin === 'external' && getCandidateTier(c) === 'online',
  );
  const hasMultipleExternalTopSources =
    new Set(candidates.filter((c) => c.origin === 'external').map((c) => c.topSourceId)).size > 1;
  const effectiveUniqueProviders =
    typeof uniqueProviderCount === 'number' && uniqueProviderCount > 0
      ? uniqueProviderCount
      : computeUniqueProviderCount(candidates);
  const uniqueFormatsCount = new Set(candidates.map((c) => c.format)).size;
  const sourceBadgeSummary =
    effectiveUniqueProviders > 1
      ? _('{{count}} sources', { count: effectiveUniqueProviders })
      : effectiveUniqueProviders === 1 && candidates.length > 1
        ? _('{{count}} formats', {
            count: uniqueFormatsCount > 1 ? uniqueFormatsCount : candidates.length,
          })
        : null;
  const showTopBarAddToShelf = Boolean(
    onAddToShelf && !(sourceActionMode && onSecondarySourceAction),
  );

  const getCandidatePrimarySourceName = (c: SearchCandidate): string =>
    c.upstreamSourceName || c.subSourceName || c.topSourceName;

  const supportsTxtEpubToggle = (c: SearchCandidate): boolean => {
    if (!Array.isArray(c.availableFormats) || c.availableFormats.length < 2) return false;
    const lowered = new Set(c.availableFormats.map((f) => f.trim().toLowerCase()));
    return lowered.has('txt') && lowered.has('epub');
  };

  const getCandidateDisplayedFormat = (c: SearchCandidate): string =>
    c.formatOverride ? c.formatOverride.toUpperCase() : c.format;

  const formatQuotaBadge = (c: SearchCandidate): string | null => {
    if (!c.quota) return null;
    if (c.quota.label) return c.quota.label;
    if (typeof c.quota.remaining === 'number' && typeof c.quota.limit === 'number') {
      return `${c.quota.remaining}/${c.quota.limit}`;
    }
    if (typeof c.quota.cost === 'number') {
      return `-${c.quota.cost}`;
    }
    return null;
  };

  const renderCandidateCard = (c: SearchCandidate) => {
    const isActive = activeCandidate?.candidateId === c.candidateId;
    const effectiveFormatOverride =
      isActive && activeCandidate?.formatOverride
        ? activeCandidate.formatOverride
        : c.formatOverride;
    const displayFormat = effectiveFormatOverride
      ? effectiveFormatOverride.toUpperCase()
      : c.format;
    const selectedToggleFmt: 'txt' | 'epub' =
      (effectiveFormatOverride ?? c.format.toLowerCase()) === 'epub' ? 'epub' : 'txt';
    const isCached = c.cached === true || c.tier === 'cached';
    const quotaBadge = formatQuotaBadge(c);
    const showFreePill = c.tier === 'online' && !quotaBadge;
    const primarySourceName = getCandidatePrimarySourceName(c);
    const showAggregatorOnRow2 =
      c.origin === 'external' &&
      hasMultipleExternalTopSources &&
      primarySourceName !== c.topSourceName;
    const trimmedQuality = c.quality?.trim() ?? '';
    const skipDuplicateFreeQuality =
      showFreePill && (trimmedQuality === '免费' || trimmedQuality.toLowerCase() === 'free');
    const hasToggle = supportsTxtEpubToggle(c);

    return (
      <div
        key={c.candidateId}
        className={clsx(
          'eink-bordered flex flex-col gap-1.5 rounded-lg border px-3 py-2 text-xs transition-colors',
          isActive
            ? 'border-primary bg-primary/10 text-base-content'
            : 'border-base-300 bg-base-100 hover:bg-base-200/70',
        )}
      >
        {/* Row 1: upstream source label & badges + optional TXT/EPUB pill (>=36px tall) */}
        <div className='flex items-center justify-between gap-2'>
          <button
            type='button'
            onClick={() => onSelectCandidate?.(c)}
            className='flex min-w-0 flex-1 items-center gap-1.5 text-left'
          >
            <span className={clsx('truncate', isActive ? 'font-semibold' : 'font-medium')}>
              {primarySourceName}
            </span>
            {isCached && (
              <span className='badge badge-success badge-xs shrink-0'>{_('Cached')}</span>
            )}
            {quotaBadge && (
              <span className='badge badge-warning badge-xs shrink-0 tabular-nums'>
                {quotaBadge}
              </span>
            )}
            {showFreePill && (
              <span className='badge badge-ghost badge-xs shrink-0'>{_('Free')}</span>
            )}
          </button>

          <div className='flex shrink-0 items-center gap-1.5'>
            {hasToggle && (
              <div
                role='group'
                aria-label={_('Format')}
                className='border-base-300 bg-base-200/70 inline-flex h-9 min-h-9 shrink-0 items-center rounded-lg border p-0.5'
              >
                <button
                  type='button'
                  aria-pressed={selectedToggleFmt === 'txt'}
                  onClick={() => onSelectCandidate?.({ ...c, formatOverride: 'txt' })}
                  className={clsx(
                    'h-8 min-h-8 rounded-md px-2 text-[11px] font-semibold transition-colors',
                    selectedToggleFmt === 'txt'
                      ? 'bg-primary text-primary-content'
                      : 'text-base-content/70 hover:text-base-content',
                  )}
                >
                  TXT
                </button>
                <button
                  type='button'
                  aria-pressed={selectedToggleFmt === 'epub'}
                  onClick={() => onSelectCandidate?.({ ...c, formatOverride: 'epub' })}
                  className={clsx(
                    'h-8 min-h-8 rounded-md px-2 text-[11px] font-semibold transition-colors',
                    selectedToggleFmt === 'epub'
                      ? 'bg-primary text-primary-content'
                      : 'text-base-content/70 hover:text-base-content',
                  )}
                >
                  EPUB
                </button>
              </div>
            )}
            {isActive && <MdCheck className='text-primary h-4 w-4 shrink-0' />}
          </div>
        </div>

        {/* Row 2: format, optional aggregator name, size, quality, chapter info */}
        <button
          type='button'
          onClick={() => onSelectCandidate?.(c)}
          className='text-base-content/70 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-left text-[11px]'
        >
          <span className='font-medium'>{displayFormat}</span>
          {showAggregatorOnRow2 && <span className='truncate'>{c.topSourceName}</span>}
          {c.size ? <span className='tabular-nums'>{formatBytes(c.size)}</span> : null}
          {c.quality && !skipDuplicateFreeQuality ? <span>{c.quality}</span> : null}
          {typeof c.chapterCount === 'number' && c.chapterCount > 0 ? (
            <span className='tabular-nums'>{_('{{count}} ch', { count: c.chapterCount })}</span>
          ) : null}
          {c.latestChapter ? (
            <span className='max-w-48 truncate' title={c.latestChapter}>
              {c.latestChapter}
            </span>
          ) : null}
        </button>
      </div>
    );
  };

  const toggleSeriesCollapse = () => {
    saveSysSettings(envConfig, 'metadataSeriesCollapsed', !settings.metadataSeriesCollapsed);
  };

  const toggleOthersCollapse = () => {
    saveSysSettings(envConfig, 'metadataOthersCollapsed', !settings.metadataOthersCollapsed);
  };

  const toggleDescriptionCollapse = () => {
    saveSysSettings(
      envConfig,
      'metadataDescriptionCollapsed',
      !settings.metadataDescriptionCollapsed,
    );
  };

  return (
    <div className='flex h-full min-h-0 w-full flex-col rounded-lg'>
      <div className='min-h-0 flex-1 overflow-y-auto px-6 py-4'>
        <div className='mb-4 me-4 flex h-32 items-start'>
          <button
            type='button'
            aria-label={_('View Book Cover')}
            className='me-6 aspect-[28/41] h-32 shadow-lg sm:me-10'
            onClick={openCoverViewer}
          >
            <BookCover mode='list' book={book} showSpine={skeuomorphicCovers} />
          </button>
          {coverSrc && <BookCoverViewer src={coverSrc} onClose={closeCoverViewer} />}
          <div className='title-author flex h-32 min-w-0 flex-1 flex-col justify-between'>
            <div>
              <p className='text-base-content mb-1 line-clamp-2 break-words text-lg font-bold'>
                {formatTitle(book.title).replace(/\u00A0/g, ' ') || _('Untitled')}
              </p>
              <p className='text-neutral-content line-clamp-1'>
                {formatAuthors(book.author, book.primaryLanguage) || _('Unknown')}
              </p>
            </div>
            <div className='flex flex-nowrap items-center gap-3 sm:gap-x-4'>
              {onEdit && (
                <button
                  onClick={onEdit}
                  className={!metadata ? 'btn-disabled opacity-50' : ''}
                  title={_('Edit Metadata')}
                >
                  <MdOutlineEdit className='hover:fill-blue-500' />
                </button>
              )}
              {showTopBarAddToShelf && (
                <button
                  type='button'
                  aria-label={_('Add to Shelf')}
                  onClick={onAddToShelf}
                  title={_('Add to Shelf')}
                  className='btn btn-ghost touch-target h-8 min-h-8 w-8 p-0 transition-[transform,background-color] duration-150 focus-visible:ring-2 focus-visible:ring-base-content/20 active:scale-95 motion-reduce:transition-none'
                >
                  <MdOutlineCreateNewFolder className='fill-base-content' />
                </button>
              )}
              {book.uploadedAt && onDownload && (
                <button onClick={onDownload} title={_('Download from Cloud')}>
                  <MdOutlineCloudDownload className='fill-base-content' />
                </button>
              )}
              {book.downloadedAt && onUpload && (
                <button onClick={onUpload} title={_('Upload to Cloud')}>
                  <MdOutlineCloudUpload className='fill-base-content' />
                </button>
              )}
              {onDelete && (
                <Dropdown
                  label={_('Delete Book Options')}
                  className='dropdown-bottom dropdown-center flex justify-center'
                  buttonClassName='btn btn-ghost h-8 min-h-8 w-8 p-0'
                  toggleButton={<MdOutlineDelete className='fill-red-500' />}
                >
                  <div
                    className={clsx(
                      'delete-menu dropdown-content no-triangle relative!',
                      'border-base-300 bg-base-200! z-20 mt-1 max-w-[90vw] shadow-2xl',
                    )}
                  >
                    <MenuItem
                      noIcon
                      transient
                      label={_('Remove from Cloud & Device')}
                      onClick={onDelete}
                    />
                    {/* Offered only where a cloud-only removal means something: a
                      third-party provider mirrors the library, so it would just
                      re-upload the still-local book on its next sync (#5084). */}
                    {onDeleteCloudBackup && (
                      <MenuItem
                        noIcon
                        transient
                        label={_('Remove from Cloud Only')}
                        onClick={onDeleteCloudBackup}
                        disabled={!book.uploadedAt}
                      />
                    )}
                    <MenuItem
                      noIcon
                      transient
                      label={_('Remove from Device Only')}
                      onClick={onDeleteLocalCopy}
                      disabled={!book.downloadedAt}
                    />
                  </div>
                </Dropdown>
              )}
              <Dropdown
                label={_('More Actions')}
                className='dropdown-bottom dropdown-center flex justify-center'
                buttonClassName='btn btn-ghost h-8 min-h-8 w-8 p-0'
                toggleButton={<MdMenu className='fill-base-content' />}
              >
                <div
                  className={clsx(
                    'more-menu dropdown-content no-triangle relative!',
                    'border-base-300 bg-base-200! z-20 mt-1 max-w-[90vw] shadow-2xl',
                  )}
                >
                  <MenuItem
                    noIcon
                    transient
                    label={_('Search on Goodreads')}
                    onClick={() =>
                      openExternalUrl(getGoodreadsSearchUrl(getBookGoodreadsQuery(book)))
                    }
                  />
                  {onRefreshMetadata && (
                    <MenuItem
                      noIcon
                      transient
                      label={_('Refresh Metadata')}
                      disabled={!hasLocalFile}
                      onClick={onRefreshMetadata}
                    />
                  )}
                  {onExport && (
                    <MenuItem
                      noIcon
                      transient
                      label={_('Export Book')}
                      disabled={!hasLocalFile}
                      tooltip={hasLocalFile ? undefined : _('Download the book to export it')}
                      onClick={onExport}
                    />
                  )}
                </div>
              </Dropdown>
            </div>
          </div>
        </div>

        {candidates.length > 0 && (
          <div className='border-base-300 bg-base-200/40 mb-4 rounded-xl border p-3'>
            <div className='flex items-center justify-between gap-2'>
              <div className='min-w-0 flex-1'>
                <div className='text-base-content/60 flex items-center gap-1.5 text-[11px] font-medium'>
                  <span>{_('Sources & Versions')}</span>
                  {sourceBadgeSummary && (
                    <span className='badge badge-ghost badge-xs shrink-0'>
                      {sourceBadgeSummary}
                    </span>
                  )}
                </div>
                <div className='text-base-content truncate text-sm font-medium'>
                  {activeCandidate
                    ? `${getCandidatePrimarySourceName(activeCandidate)} · ${getCandidateDisplayedFormat(
                        activeCandidate,
                      )}${activeCandidate.size ? ` · ${formatBytes(activeCandidate.size)}` : ''}`
                    : book.format}
                </div>
              </div>
              <button
                type='button'
                aria-label={_('Switch Source ({{count}})', { count: candidates.length })}
                onClick={() => setSourcesPanelOpen((open) => !open)}
                className='btn btn-ghost btn-xs border-base-300 h-8 min-h-8 shrink-0 gap-1 rounded-lg border px-2.5 text-xs'
              >
                <MdSwapHoriz className='h-4 w-4' aria-hidden='true' />
                <span>
                  {effectiveUniqueProviders === 1 && candidates.length > 1
                    ? _('{{count}} formats', {
                        count: uniqueFormatsCount > 1 ? uniqueFormatsCount : candidates.length,
                      })
                    : _('Switch Source ({{count}})', {
                        count:
                          effectiveUniqueProviders > 1
                            ? effectiveUniqueProviders
                            : candidates.length,
                      })}
                </span>
                {probingSources && (
                  <span className='loading loading-spinner loading-xs' aria-hidden='true' />
                )}
              </button>
            </div>

            {sourcesPanelOpen && (
              <div className='border-base-300/80 mt-3 max-h-72 space-y-3 overflow-y-auto border-t pt-3'>
                {primaryCandidates.length > 0 && (
                  <div>
                    <div className='text-base-content/60 mb-1.5 text-xs font-semibold'>
                      {_('In Main Library')}
                    </div>
                    <div className='space-y-1.5'>{primaryCandidates.map(renderCandidateCard)}</div>
                  </div>
                )}

                {cachedOrFileCandidates.length > 0 && (
                  <div>
                    <div className='text-base-content/60 mb-1.5 text-xs font-semibold'>
                      {_('Cached & Finished Files')}
                    </div>
                    <div className='space-y-1.5'>
                      {cachedOrFileCandidates.map(renderCandidateCard)}
                    </div>
                  </div>
                )}

                {onlineCandidates.length > 0 && (
                  <div>
                    <div className='text-base-content/60 mb-1.5 text-xs font-semibold'>
                      {_('Free Online Sources')}
                    </div>
                    <div className='space-y-1.5'>{onlineCandidates.map(renderCandidateCard)}</div>
                  </div>
                )}

                {mergedFrom && mergedFrom.length > 0 && (
                  <div className='text-base-content/50 truncate text-[11px]'>
                    {mergedFrom.join(', ')}
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        <div className='text-base-content my-4'>
          <div className='metadata-others'>
            <button
              className={clsx(
                'flex w-full items-center justify-between px-4 py-3 text-left transition-colors',
                settings.metadataOthersCollapsed ? 'hover:bg-base-200 rounded-lg' : '',
              )}
              onClick={toggleOthersCollapse}
            >
              <span className='text-neutral-content/85 text-base font-semibold'>
                {_('Metadata')}
              </span>
              <div className='transition-transform duration-200 motion-reduce:transition-none'>
                {settings.metadataOthersCollapsed ? (
                  <MdExpandMore className='h-5 w-5' />
                ) : (
                  <MdExpandLess className='h-5 w-5' />
                )}
              </div>
            </button>
            {!settings.metadataOthersCollapsed && (
              <div className='px-4 py-1'>
                <div className='grid grid-cols-2 gap-4 sm:grid-cols-3'>
                  <div className='overflow-hidden'>
                    <span className='font-bold'>{_('Publisher')}</span>
                    <p className='text-neutral-content text-sm'>
                      {formatPublisher(metadata?.publisher || '') || _('Unknown')}
                    </p>
                  </div>
                  <div className='overflow-hidden pe-1 text-end sm:text-start'>
                    <span className='font-bold'>{_('Published')}</span>
                    <p className='text-neutral-content text-sm'>
                      {formatDate(metadata?.published, true) || _('Unknown')}
                    </p>
                  </div>
                  <div className='overflow-hidden'>
                    <span className='font-bold'>{_('Updated')}</span>
                    <p className='text-neutral-content text-sm'>
                      {formatDate(book.updatedAt) || ''}
                    </p>
                  </div>
                  <div className='overflow-hidden pe-1 text-end sm:text-start'>
                    <span className='font-bold'>{_('Added')}</span>
                    <p className='text-neutral-content text-sm'>
                      {formatDate(book.createdAt) || ''}
                    </p>
                  </div>
                  <div className='overflow-hidden'>
                    <span className='font-bold'>{_('Language')}</span>
                    <p className='text-neutral-content text-sm'>
                      {formatLanguage(metadata?.language) || _('Unknown')}
                    </p>
                  </div>
                  <div className='overflow-hidden pe-1 text-end sm:text-start'>
                    <span className='font-bold'>{_('Format')}</span>
                    <p className='text-neutral-content text-sm'>
                      {(activeCandidate
                        ? getCandidateDisplayedFormat(activeCandidate)
                        : book.format) || _('Unknown')}
                    </p>
                  </div>
                  <div className='overflow-hidden'>
                    <span className='font-bold'>{_('File Size')}</span>
                    <p className='text-neutral-content text-sm'>
                      {formatBytes(displayFileSize) || _('Unknown')}
                    </p>
                  </div>
                  {/*
                  The same total the footer bar counts against: foliate's
                  SectionProgress derives it from the spine's byte sizes
                  (reflowable) or the spine length (fixed layout). Import records
                  it in book.pageCount (#6662); opening the book stores it in
                  book.progress ([current, total], #5516).
                */}
                  <div className='overflow-hidden pe-1 text-end sm:text-start'>
                    <span className='font-bold'>{_('Pages')}</span>
                    <p className='text-neutral-content text-sm'>
                      {getBookPageCount(book) || _('Unknown')}
                    </p>
                  </div>
                  <div className='col-span-2 overflow-hidden sm:col-span-1'>
                    <span className='font-bold'>{_('Identifier')}</span>
                    {/* Left to right, so a long identifier is cut at its end in an
                      RTL UI too; aligned under its label there. */}
                    <p
                      className='text-neutral-content line-clamp-1 text-sm rtl:text-right'
                      dir='ltr'
                    >
                      {metadata?.identifier || _('Unknown')}
                    </p>
                  </div>
                  {/*
                  Calibre custom columns embedded in the OPF (#4811). Column
                  names are user content, not translation keys. The identifier
                  cell above spans the full row on mobile, so alternate the
                  end-aligned style from a fresh even/odd count here.
                */}
                  {metadata?.calibreColumns?.map((column, index) => (
                    <div
                      key={column.label}
                      className={clsx(
                        'overflow-hidden',
                        index % 2 === 1 && 'pe-1 text-end sm:text-start',
                      )}
                    >
                      <span className='font-bold'>{column.name}</span>
                      <p className='text-neutral-content line-clamp-3 text-sm'>
                        {formatCalibreColumnValue(column)}
                      </p>
                    </div>
                  ))}
                  {/*
                  Only books imported in-place (or files opened directly via the
                  OS, e.g. Android "Open with Readest") keep a `filePath`; books
                  copied into Books/<hash>/ have it left undefined. Surfacing the
                  path lets the user verify which on-disk file the entry points at
                  and tell apart in-place vs hash-copy imports at a glance.
                */}
                  {book.filePath && (
                    <div className='col-span-2 overflow-hidden sm:col-span-3'>
                      <span className='font-bold'>{_('File Path')}</span>
                      <p className='text-neutral-content text-sm break-all' title={book.filePath}>
                        {book.filePath}
                      </p>
                    </div>
                  )}
                  {/*
                  Subjects and Tags are full-width chip lists, so they close out
                  the section: leaving them mid-grid pushed every following cell
                  onto a fresh row and left holes in the two-column layout.
                */}
                  <div className='col-span-2 overflow-hidden sm:col-span-3'>
                    <div className='flex items-center gap-1'>
                      <span className='font-bold'>{_('Subjects')}</span>
                      {subjects.length > 3 && (
                        <button
                          type='button'
                          aria-label={_('Subjects')}
                          aria-expanded={subjectsExpanded}
                          onClick={() => setSubjectsExpanded((expanded) => !expanded)}
                        >
                          {subjectsExpanded ? <MdExpandLess /> : <MdExpandMore />}
                        </button>
                      )}
                    </div>
                    <div className='mt-1 flex flex-wrap gap-1'>
                      {visibleSubjects.length
                        ? visibleSubjects.map((subject) => renderMetadataChip('subject', subject))
                        : _('Unknown')}
                    </div>
                  </div>
                  <div className='col-span-2 overflow-hidden sm:col-span-3'>
                    <span className='font-bold'>{_('Tags')}</span>
                    <div className='mt-1 flex flex-wrap gap-1'>
                      {book.tags?.length
                        ? book.tags.map((tag) => renderMetadataChip('tag', tag))
                        : _('Unknown')}
                    </div>
                  </div>
                </div>
              </div>
            )}
          </div>
          <div className='metadata-series'>
            <button
              className={clsx(
                'flex w-full items-center justify-between px-4 py-3 text-left transition-colors',
                settings.metadataSeriesCollapsed ? 'hover:bg-base-200 rounded-lg' : '',
              )}
              onClick={toggleSeriesCollapse}
            >
              <span className='text-neutral-content/85 text-base font-semibold'>{_('Series')}</span>
              <div className='transition-transform duration-200 motion-reduce:transition-none'>
                {settings.metadataSeriesCollapsed ? (
                  <MdExpandMore className='h-5 w-5' />
                ) : (
                  <MdExpandLess className='h-5 w-5' />
                )}
              </div>
            </button>
            {!settings.metadataSeriesCollapsed && (
              <div className='px-4 py-1'>
                <div className='grid grid-cols-2 gap-4 sm:grid-cols-3'>
                  <div className='overflow-hidden sm:col-span-2'>
                    <span className='font-bold'>{_('Series')}</span>
                    <p className='text-neutral-content text-sm'>
                      {metadata?.series || _('Unknown')}
                    </p>
                  </div>
                  <div className='overflow-hidden pe-1 text-end'>
                    <span className='font-bold'>{_('Series Index')}</span>
                    <p className='text-neutral-content text-sm'>
                      {getSeriesIndex(metadata?.seriesIndex) ?? _('Unknown')}
                    </p>
                  </div>
                </div>
              </div>
            )}
          </div>
          {!hideStats && <BookStatsSection book={book} />}
          <div className='metadata-description'>
            <button
              className={clsx(
                'flex w-full items-center justify-between rounded-lg px-4 py-3 text-left transition-colors',
                settings.metadataDescriptionCollapsed ? 'hover:bg-base-200' : '',
              )}
              onClick={toggleDescriptionCollapse}
            >
              <span className='text-neutral-content/85 text-base font-semibold'>
                {_('Description')}
              </span>
              <div className='transition-transform duration-200 motion-reduce:transition-none'>
                {settings.metadataDescriptionCollapsed ? (
                  <MdExpandMore className='h-5 w-5' />
                ) : (
                  <MdExpandLess className='h-5 w-5' />
                )}
              </div>
            </button>
            {!settings.metadataDescriptionCollapsed && (
              <div className='px-4 py-1'>
                <p
                  className='text-neutral-content prose prose-sm max-w-full whitespace-pre-line text-sm'
                  dangerouslySetInnerHTML={{
                    __html: sanitizeHtml(metadata?.description || _('No description available')),
                  }}
                ></p>
              </div>
            )}
          </div>
        </div>
      </div>
      {sourceActionMode && (
        <div className='border-base-300/60 bg-base-100 shrink-0 border-t px-4 pt-3 pb-[max(1rem,env(safe-area-inset-bottom))]'>
          <div className='flex items-center gap-3'>
            {onPrimarySourceAction && (
              <button
                type='button'
                disabled={pendingSourceAction !== null}
                onClick={onPrimarySourceAction}
                className='btn btn-primary btn-sm h-10 min-h-10 flex-1 gap-1.5 rounded-xl text-sm font-medium'
              >
                {pendingSourceAction === 'primary' ? (
                  <>
                    <span className='loading loading-spinner loading-xs' aria-hidden='true' />
                    <span>
                      {sourceActionMode === 'external' ? _('Importing...') : _('Opening…')}
                    </span>
                  </>
                ) : sourceActionMode === 'external' ? (
                  _('Import & Read')
                ) : (
                  _('Start Reading')
                )}
              </button>
            )}
            {onSecondarySourceAction && (
              <button
                type='button'
                disabled={pendingSourceAction !== null}
                onClick={onSecondarySourceAction}
                className='btn btn-outline eink-bordered btn-sm h-10 min-h-10 flex-1 gap-1.5 rounded-xl text-sm font-medium'
              >
                {pendingSourceAction === 'secondary' ? (
                  <>
                    <span className='loading loading-spinner loading-xs' aria-hidden='true' />
                    <span>{_('Adding…')}</span>
                  </>
                ) : sourceActionMode === 'in_shelf' ? (
                  _('Change Shelf')
                ) : sourceActionMode === 'external' ? (
                  _('Add to Library')
                ) : (
                  _('Add to Shelf')
                )}
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
};

export default BookDetailView;
