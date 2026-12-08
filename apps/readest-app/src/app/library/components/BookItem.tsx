import clsx from 'clsx';
import { memo, useState } from 'react';
import { MdCheckCircle, MdCheckCircleOutline } from 'react-icons/md';
import {
  LiaCloudUploadAltSolid,
  LiaCloudDownloadAltSolid,
  LiaHeadphonesSolid,
  LiaInfoCircleSolid,
} from 'react-icons/lia';

import { Book } from '@/types/book';
import { useEnv } from '@/context/EnvContext';
import { useAuth } from '@/context/AuthContext';
import { useRouter } from 'next/navigation';
import { useTranslation } from '@/hooks/useTranslation';
import { useSettingsStore } from '@/store/settingsStore';
import { useBookDownloadProgress } from '@/store/transferStore';
import { useResponsiveSize } from '@/hooks/useResponsiveSize';
import { LibraryCoverFitType, LibraryViewModeType } from '@/types/settings';
import { navigateToLogin } from '@/utils/nav';
import { syncsBookToBookRoom } from '@/services/sync/cloudSyncProvider';
import { hasServerBookCover } from '@/services/bookroom/api';
import { getBookAggregatedWork, isExternalSearchBook } from '@/services/search/types';
import { computeUniqueProviderCount } from '@/services/search/workGrouping';
import { formatAuthors, formatDescription, formatSeries } from '@/utils/book';
import { INDETERMINATE_PROGRESS } from '@/utils/transfer';
import { getBookTags } from '../utils/libraryUtils';
import ReadingProgress from './ReadingProgress';
import BookCover from '@/components/BookCover';

interface BookItemProps {
  book: Book;
  mode: LibraryViewModeType;
  coverFit: LibraryCoverFitType;
  skeuomorphicCovers?: boolean;
  coverOnly?: boolean;
  isSelectMode: boolean;
  bookSelected: boolean;
  transferProgress?: number | null;
  handleBookUpload: (book: Book) => void;
  handleBookDownload: (book: Book, options?: { redownload?: boolean; queued?: boolean }) => void;
  showBookDetailsModal: (book: Book) => void;
  showTimeRemaining: boolean;
  /** Badged on the cover inside a series group, where the breadcrumb names the series. */
  seriesIndex?: number;
  /** Shown under the title when the shelf shows page counts. */
  pageCount?: number;
}

const BookTransferOverlay: React.FC<{
  bookHash: string;
  bookTitle: string;
  explicitProgress?: number | null;
}> = ({ bookHash, bookTitle, explicitProgress }) => {
  const _ = useTranslation();
  const subscribed = useBookDownloadProgress(explicitProgress === undefined ? bookHash : null);
  const transferProgress = explicitProgress !== undefined ? explicitProgress : subscribed;
  if (transferProgress === null) return null;

  const isIndeterminate = transferProgress === INDETERMINATE_PROGRESS;
  return (
    // E-ink cannot render a translucent wash — it dithers over the cover
    // art — and has no shadows, so the scrim becomes a solid base-100
    // panel with a 1px base-content border and ink-colored content.
    <div
      className='absolute inset-0 flex items-center justify-center bg-black/40 eink:border eink:border-base-content eink:bg-base-100'
      role='progressbar'
      aria-label={_('Downloading {{title}}', { title: bookTitle })}
      aria-valuenow={isIndeterminate ? undefined : Math.round(transferProgress)}
      aria-valuemin={0}
      aria-valuemax={100}
    >
      {isIndeterminate ? (
        <span className='loading loading-spinner loading-sm text-white eink:text-base-content' />
      ) : (
        <span className='eink:text-base-content text-sm font-semibold text-white not-eink:drop-shadow-xs'>
          {Math.round(transferProgress)}%
        </span>
      )}
    </div>
  );
};

const BookTransferActionButton: React.FC<{
  book: Book;
  isExternal: boolean;
  explicitProgress?: number | null;
  iconSize15: number;
  handleBookUpload: (book: Book) => void;
  handleBookDownload: (book: Book, options?: { redownload?: boolean; queued?: boolean }) => void;
}> = ({ book, isExternal, explicitProgress, iconSize15, handleBookUpload, handleBookDownload }) => {
  const _ = useTranslation();
  const router = useRouter();
  const { user } = useAuth();
  const { settings } = useSettingsStore();
  const subscribed = useBookDownloadProgress(explicitProgress === undefined ? book.hash : null);
  const transferProgress = explicitProgress !== undefined ? explicitProgress : subscribed;
  if (transferProgress !== null) return null;
  if (
    isExternal ||
    !(
      (!book.uploadedAt && syncsBookToBookRoom(settings, book)) ||
      (book.uploadedAt && !book.downloadedAt)
    )
  ) {
    return null;
  }
  return (
    <button
      aria-label={!book.uploadedAt ? _('Upload Book') : _('Download Book')}
      className='show-cloud-button -m-2 p-2'
      onPointerDown={(e) => e.stopPropagation()}
      onClick={() => {
        if (!user) {
          navigateToLogin(router);
          return;
        }
        if (!book.uploadedAt) {
          handleBookUpload(book);
        } else if (!book.downloadedAt) {
          handleBookDownload(book, { queued: true });
        }
      }}
    >
      {!book.uploadedAt && <LiaCloudUploadAltSolid size={iconSize15} />}
      {book.uploadedAt && !book.downloadedAt && <LiaCloudDownloadAltSolid size={iconSize15} />}
    </button>
  );
};

const BookItem: React.FC<BookItemProps> = memo(
  ({
    book,
    mode,
    coverFit,
    skeuomorphicCovers,
    coverOnly = false,
    isSelectMode,
    bookSelected,
    transferProgress,
    handleBookUpload,
    handleBookDownload,
    showBookDetailsModal,
    showTimeRemaining,
    seriesIndex,
    pageCount,
  }) => {
    const _ = useTranslation();
    const { appService } = useEnv();
    const { settings } = useSettingsStore();
    const showSpine = skeuomorphicCovers ?? settings.librarySkeuomorphicCovers;
    const iconSize15 = useResponsiveSize(15);

    // Reset during render, not in an effect: a cached cover reports its size
    // before a mount effect runs, and the effect would then drop it, leaving the
    // fit cover in a full-height cell with the spine and selection wash spilling
    // past the image (a carousel remounts covers as they scroll back into view).
    const [coverAspect, setCoverAspect] = useState<number | null>(null);
    const coverKey = `${book.hash}|${book.metadata?.coverImageUrl}|${book.coverImageUrl}`;
    const [prevCoverKey, setPrevCoverKey] = useState(coverKey);
    if (coverKey !== prevCoverKey) {
      setPrevCoverKey(coverKey);
      setCoverAspect(null);
    }

    const CELL_ASPECT_RATIO = 28 / 41;
    const fitCoverInGrid = mode === 'grid' && coverFit === 'fit' && coverAspect !== null;
    const shouldShrinkWidth = fitCoverInGrid && coverAspect! < CELL_ASPECT_RATIO;
    const bookitemMainStyle = fitCoverInGrid
      ? {
          aspectRatio: coverAspect!,
          ...(shouldShrinkWidth ? { width: `${(coverAspect! / CELL_ASPECT_RATIO) * 100}%` } : {}),
        }
      : undefined;

    const seriesText = formatSeries(book.metadata?.series, book.metadata?.seriesIndex);
    // Synced rows may carry untrimmed or duplicate tags; show each tag once.
    const tags = getBookTags(book);

    const isExternal = isExternalSearchBook(book);
    const searchWork = getBookAggregatedWork(book);
    const hasRealCoverImage =
      !settings.libraryHideCovers &&
      (Boolean(book.metadata?.coverImageUrl || book.coverImageUrl || hasServerBookCover(book)) ||
        (!isExternal && Boolean(book.coverHash)));
    const uniqueProviderCount = searchWork
      ? (searchWork.uniqueProviderCount ?? computeUniqueProviderCount(searchWork.candidates))
      : 0;
    const searchCountBadge = searchWork
      ? uniqueProviderCount > 1
        ? _('{{count}} sources', { count: uniqueProviderCount })
        : uniqueProviderCount === 1 && searchWork.sourceCount > 1
          ? _('{{count}} formats', {
              count:
                searchWork.formats.length > 1 ? searchWork.formats.length : searchWork.sourceCount,
            })
          : null
      : null;
    const searchBadgeLabel = searchWork
      ? searchWork.inPrimaryLibrary
        ? _('In Library')
        : hasRealCoverImage
          ? searchCountBadge
            ? `${book.format} · ${searchCountBadge}`
            : book.format
          : searchCountBadge
      : null;

    return (
      <div
        role='none'
        className={clsx(
          'book-item flex',
          mode === 'grid' && 'h-full flex-col justify-end',
          mode === 'list' && 'min-h-28 flex-row gap-4 overflow-hidden',
          mode === 'list' ? 'library-list-item' : 'library-grid-item',
          appService?.hasContextMenu ? 'cursor-pointer' : '',
        )}
        onClick={(e) => e.stopPropagation()}
      >
        <div
          title={coverOnly ? book.title : undefined}
          className={clsx(
            'bookitem-main relative flex justify-center overflow-hidden rounded-sm',
            !fitCoverInGrid && 'aspect-28/41',
            coverFit === 'crop' && 'shadow-md',
            mode === 'grid' && 'items-end',
            mode === 'list' && 'w-20 shrink-0 items-center',
          )}
          style={bookitemMainStyle}
        >
          <BookCover
            mode={mode}
            book={book}
            coverFit={coverFit}
            showSpine={showSpine}
            imageClassName={clsx('shadow-md', showSpine ? 'rounded-none' : 'rounded-sm')}
            onAspectRatioChange={setCoverAspect}
          />
          <BookTransferOverlay
            bookHash={book.hash}
            bookTitle={book.title}
            explicitProgress={transferProgress}
          />
          {seriesIndex !== undefined && (
            <span className='eink-bordered bg-base-100/90 text-base-content absolute end-1 top-1 rounded-sm px-1 text-[10px] font-semibold leading-4 shadow-sm'>
              #{seriesIndex}
            </span>
          )}
          {searchBadgeLabel && (
            <span className='eink-bordered bg-base-100/90 text-base-content absolute right-1.5 top-1.5 max-w-[calc(100%-12px)] truncate rounded-sm px-1.5 py-0.5 text-[10px] font-medium leading-none shadow-sm'>
              {searchBadgeLabel}
            </span>
          )}
          {bookSelected && !isExternal && (
            <div className='absolute inset-0 bg-black opacity-30 transition-opacity duration-300'></div>
          )}
          {isSelectMode && !isExternal && (
            <div className='absolute bottom-1 right-1'>
              {bookSelected ? (
                <MdCheckCircle className='fill-blue-500' />
              ) : (
                <MdCheckCircleOutline className='fill-gray-300 drop-shadow-xs' />
              )}
            </div>
          )}
        </div>
        {!coverOnly && (
          <div
            className={clsx(
              'flex w-full flex-col p-0',
              mode === 'grid' && 'pt-2',
              mode === 'list' && 'gap-1 py-0',
            )}
          >
            <div className={clsx('min-w-0 flex-1', mode === 'list' && 'flex flex-col gap-1')}>
              <h4
                title={book.title}
                className={clsx(
                  'overflow-hidden text-ellipsis font-semibold',
                  mode === 'grid' && 'block whitespace-nowrap text-xs',
                  mode === 'list' && 'text-base max-sm:[overflow-wrap:anywhere] sm:line-clamp-1',
                )}
              >
                {book.title}
              </h4>
              {mode === 'list' && (
                <p className='text-neutral-content line-clamp-1 text-sm'>
                  {formatAuthors(book.author, book.primaryLanguage) || ''}
                </p>
              )}
            </div>
            {mode === 'list' && seriesText && (
              <p className='text-neutral-content line-clamp-1 text-sm'>{seriesText}</p>
            )}
            {mode === 'list' && (
              <h4 className='text-neutral-content line-clamp-1 text-sm'>
                {formatDescription(book.metadata?.description)}
              </h4>
            )}
            <div
              className={clsx(
                'flex items-center',
                book.progress || book.readingStatus || pageCount
                  ? 'justify-between'
                  : 'justify-end',
              )}
              style={{
                height: `${iconSize15}px`,
                minHeight: `${iconSize15}px`,
              }}
            >
              {(book.progress || book.readingStatus || pageCount) && (
                <ReadingProgress
                  book={book}
                  showTimeRemaining={showTimeRemaining}
                  pageCount={pageCount}
                />
              )}
              {mode === 'list' && tags.length > 0 && (
                // The tags only take the space left between the progress and the
                // icons, and clip (fading out) when it runs out. `w-0` zeroes their
                // min-content contribution, else a long tag list widens the whole
                // text column and pushes the icons out of the row.
                <div
                  aria-label={_('Tags')}
                  className={clsx(
                    'me-2 flex w-0 min-w-0 flex-1 items-center gap-1.5 overflow-hidden',
                    // Space from the progress only when it shows something.
                    '[:not(:empty)+&]:ms-1.5',
                    '[mask-image:linear-gradient(to_right,black_calc(100%-12px),transparent)]',
                    'rtl:[mask-image:linear-gradient(to_left,black_calc(100%-12px),transparent)]',
                    'eink:[mask-image:none]',
                  )}
                >
                  {tags.map((tag) => (
                    <span
                      key={tag}
                      className='eink-bordered text-neutral-content/70 border-base-content/15 inline-flex h-3.5 shrink-0 items-center whitespace-nowrap rounded-sm border px-1 text-[10px] leading-none'
                    >
                      {tag}
                    </span>
                  ))}
                </div>
              )}
              <div className='flex shrink-0 items-center justify-center gap-x-2'>
                {!appService?.isMobile && (
                  <button
                    aria-label={_('Show Book Details')}
                    className='show-detail-button -m-2 p-2 sm:opacity-0 sm:group-hover:opacity-100'
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={() => {
                      showBookDetailsModal(book);
                    }}
                  >
                    <div className='pt-0.5 sm:pt-px'>
                      <LiaInfoCircleSolid size={iconSize15} />
                    </div>
                  </button>
                )}
                {book.hasNarration && (
                  <div
                    className='pt-0.5 sm:pt-px'
                    title={_('Includes narration')}
                    aria-label={_('Includes narration')}
                  >
                    <LiaHeadphonesSolid size={iconSize15} />
                  </div>
                )}
                <BookTransferActionButton
                  book={book}
                  isExternal={isExternal}
                  explicitProgress={transferProgress}
                  iconSize15={iconSize15}
                  handleBookUpload={handleBookUpload}
                  handleBookDownload={handleBookDownload}
                />
              </div>
            </div>
          </div>
        )}
      </div>
    );
  },
);

BookItem.displayName = 'BookItem';

export default BookItem;
