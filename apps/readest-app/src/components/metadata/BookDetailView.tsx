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
import { getCandidateDisplaySourceLabel, type SearchCandidate } from '@/services/search/types';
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
  probingSources?: boolean;
  onSelectCandidate?: (candidate: SearchCandidate) => void;
  hideStats?: boolean;
  sourceActionMode?: 'in_shelf' | 'primary_server' | 'external' | null;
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
  probingSources = false,
  onSelectCandidate,
  hideStats = false,
  sourceActionMode = null,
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
  const externalCandidates = candidates.filter((c) => c.origin === 'external');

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
    <div className='relative w-full rounded-lg'>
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
            {onAddToShelf && (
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
              <div className='text-base-content/60 text-[11px] font-medium'>
                {_('Sources & Versions')}
              </div>
              <div className='text-base-content truncate text-sm font-medium'>
                {activeCandidate
                  ? `${getCandidateDisplaySourceLabel(activeCandidate)} · ${activeCandidate.format}${
                      activeCandidate.size ? ` · ${formatBytes(activeCandidate.size)}` : ''
                    }`
                  : book.format}
              </div>
            </div>
            <button
              type='button'
              onClick={() => setSourcesPanelOpen((open) => !open)}
              className='btn btn-ghost btn-xs border-base-300 h-8 min-h-8 shrink-0 gap-1 rounded-lg border px-2.5 text-xs'
            >
              <MdSwapHoriz className='h-4 w-4' aria-hidden='true' />
              <span>{_('Switch Source ({{count}})', { count: candidates.length })}</span>
              {probingSources && (
                <span className='loading loading-spinner loading-xs' aria-hidden='true' />
              )}
            </button>
          </div>

          {sourcesPanelOpen && (
            <div className='border-base-300/80 mt-3 max-h-64 space-y-3 overflow-y-auto border-t pt-3'>
              {primaryCandidates.length > 0 && (
                <div>
                  <div className='text-base-content/60 mb-1.5 text-xs font-semibold'>
                    {_('In Main Library')}
                  </div>
                  <div className='space-y-1.5'>
                    {primaryCandidates.map((c) => {
                      const isActive = activeCandidate?.candidateId === c.candidateId;
                      return (
                        <button
                          key={c.candidateId}
                          type='button'
                          onClick={() => onSelectCandidate?.(c)}
                          className={clsx(
                            'eink-bordered flex w-full items-center justify-between gap-2 rounded-lg border px-3 py-2 text-left text-xs transition-colors',
                            isActive
                              ? 'border-primary bg-primary/10 text-base-content font-semibold'
                              : 'border-base-300 bg-base-100 hover:bg-base-200/70',
                          )}
                        >
                          <div className='min-w-0 flex-1'>
                            <div className='truncate'>
                              {getCandidateDisplaySourceLabel(c)} · {c.format}
                              {c.size ? ` · ${formatBytes(c.size)}` : ''}
                              {c.quality ? ` · ${c.quality}` : ''}
                            </div>
                          </div>
                          {isActive && <MdCheck className='text-primary h-4 w-4 shrink-0' />}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {externalCandidates.length > 0 && (
                <div>
                  <div className='text-base-content/60 mb-1.5 text-xs font-semibold'>
                    {_('External Sources')}
                  </div>
                  <div className='space-y-1.5'>
                    {externalCandidates.map((c) => {
                      const isActive = activeCandidate?.candidateId === c.candidateId;
                      return (
                        <button
                          key={c.candidateId}
                          type='button'
                          onClick={() => onSelectCandidate?.(c)}
                          className={clsx(
                            'eink-bordered flex w-full items-center justify-between gap-2 rounded-lg border px-3 py-2 text-left text-xs transition-colors',
                            isActive
                              ? 'border-primary bg-primary/10 text-base-content font-semibold'
                              : 'border-base-300 bg-base-100 hover:bg-base-200/70',
                          )}
                        >
                          <div className='min-w-0 flex-1'>
                            <div className='truncate'>
                              {getCandidateDisplaySourceLabel(c)} · {c.format}
                              {c.size ? ` · ${formatBytes(c.size)}` : ''}
                              {c.quality ? ` · ${c.quality}` : ''}
                            </div>
                          </div>
                          {isActive && <MdCheck className='text-primary h-4 w-4 shrink-0' />}
                        </button>
                      );
                    })}
                  </div>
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
            <span className='text-neutral-content/85 text-base font-semibold'>{_('Metadata')}</span>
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
                  <p className='text-neutral-content text-sm'>{formatDate(book.updatedAt) || ''}</p>
                </div>
                <div className='overflow-hidden pe-1 text-end sm:text-start'>
                  <span className='font-bold'>{_('Added')}</span>
                  <p className='text-neutral-content text-sm'>{formatDate(book.createdAt) || ''}</p>
                </div>
                <div className='overflow-hidden'>
                  <span className='font-bold'>{_('Language')}</span>
                  <p className='text-neutral-content text-sm'>
                    {formatLanguage(metadata?.language) || _('Unknown')}
                  </p>
                </div>
                <div className='overflow-hidden pe-1 text-end sm:text-start'>
                  <span className='font-bold'>{_('Format')}</span>
                  <p className='text-neutral-content text-sm'>{book.format || _('Unknown')}</p>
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
                  <p className='text-neutral-content line-clamp-1 text-sm rtl:text-right' dir='ltr'>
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
                  <p className='text-neutral-content text-sm'>{metadata?.series || _('Unknown')}</p>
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
      {sourceActionMode && (
        <div className='border-base-300 bg-base-100 sticky bottom-0 mt-4 flex items-center gap-3 border-t pt-3'>
          {onPrimarySourceAction && (
            <button
              type='button'
              onClick={onPrimarySourceAction}
              className='btn btn-primary btn-sm h-10 min-h-10 flex-1 rounded-xl text-sm font-medium'
            >
              {sourceActionMode === 'external' ? _('Import & Read') : _('Start Reading')}
            </button>
          )}
          {onSecondarySourceAction && (
            <button
              type='button'
              onClick={onSecondarySourceAction}
              className='btn btn-outline eink-bordered btn-sm h-10 min-h-10 flex-1 rounded-xl text-sm font-medium'
            >
              {sourceActionMode === 'in_shelf'
                ? _('Change Shelf')
                : sourceActionMode === 'external'
                  ? _('Add to Library')
                  : _('Add to Shelf')}
            </button>
          )}
        </div>
      )}
    </div>
  );
};

export default BookDetailView;
