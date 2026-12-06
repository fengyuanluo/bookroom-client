import clsx from 'clsx';
import React, { useEffect, useRef, useState } from 'react';

import { Book } from '@/types/book';
import { getBookWithUpdatedMetadata } from '@/utils/book';
import { BookMetadata } from '@/libs/document';
import { useEnv } from '@/context/EnvContext';
import { useThemeStore } from '@/store/themeStore';
import { useTranslation } from '@/hooks/useTranslation';
import { useMetadataEdit } from './useMetadataEdit';
import { DeleteAction } from '@/types/system';
import { eventDispatcher } from '@/utils/event';
import { isWebAppPlatform } from '@/services/environment';
import { getServerBookSize, isSyntheticServerBook } from '@/services/bookroom/api';
import { getExternalBookSources } from '@/services/bookroom/externalClient';
import {
  getBookAggregatedWork,
  getBookSearchCandidate,
  isExternalSearchBook,
  setSearchBookRuntimeData,
  type SearchCandidate,
} from '@/services/search/types';
import {
  alternateToSearchCandidate,
  buildCandidateBookSnapshot,
} from '@/services/search/workGrouping';
import { useLibraryStore } from '@/store/libraryStore';
import DeleteConfirmAlert from '@/components/DeleteConfirmAlert';
import Dialog from '@/components/Dialog';
import BookDetailView from './BookDetailView';
import BookDetailEdit from './BookDetailEdit';
import SourceSelector from './SourceSelector';
import Spinner from '../Spinner';

interface BookDetailModalProps {
  book: Book;
  isOpen: boolean;
  onClose: () => void;
  handleBookDownload?: (book: Book, options?: { redownload?: boolean; queued?: boolean }) => void;
  handleBookUpload?: (book: Book) => void;
  handleBookDelete?: (book: Book) => void;
  handleBookDeleteCloudBackup?: (book: Book) => void;
  handleBookDeleteLocalCopy?: (book: Book) => void;
  handleBookPurge?: (book: Book) => void;
  handleBookMetadataUpdate?: (
    book: Book,
    updatedMetadata: BookMetadata,
    tags: string[],
  ) => void | Promise<void>;
  onAddToShelf?: (book: Book, candidate?: SearchCandidate) => void;
  onOpenBook?: (book: Book, candidate?: SearchCandidate) => void;
  onMetadataValueClick?: (type: 'tag' | 'subject', value: string) => void;
}

// Purge is no longer a standalone menu action — it is an opt-in toggle on the
// standard ('both') delete confirmation, so the menu only triggers these three.
type DeleteMenuAction = Exclude<DeleteAction, 'purge'>;

interface DeleteConfig {
  title: string;
  message: string;
  handler?: (book: Book) => void;
  showPurgeToggle?: boolean;
}

const BookDetailModal: React.FC<BookDetailModalProps> = ({
  book,
  isOpen,
  onClose,
  handleBookDownload,
  handleBookUpload,
  handleBookDelete,
  handleBookDeleteCloudBackup,
  handleBookDeleteLocalCopy,
  handleBookPurge,
  handleBookMetadataUpdate,
  onAddToShelf,
  onOpenBook,
  onMetadataValueClick,
}) => {
  const _ = useTranslation();
  const { envConfig, appService } = useEnv();
  const { safeAreaInsets } = useThemeStore();
  const [activeDeleteAction, setActiveDeleteAction] = useState<DeleteMenuAction | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [editMode, setEditMode] = useState(false);
  const [bookMeta, setBookMeta] = useState<BookMetadata | null>(null);
  const [bookTags, setBookTags] = useState<string[]>(book.tags ?? []);
  const [fileSize, setFileSize] = useState<number | null>(null);
  // The parent owns the `book` prop and does not re-pass it after a metadata
  // save, so the details view tracks the saved book locally to refresh its
  // cover/title/author immediately (otherwise it shows the stale prop).
  const [displayBook, setDisplayBook] = useState<Book>(book);
  const bookHashRef = useRef(book.hash);
  const detailEpochRef = useRef(0);
  const [candidates, setCandidates] = useState<SearchCandidate[]>(() => {
    const work = getBookAggregatedWork(book);
    if (work?.candidates.length) return work.candidates;
    const single = getBookSearchCandidate(book);
    return single ? [single] : [];
  });
  const [activeCandidate, setActiveCandidate] = useState<SearchCandidate | null>(() => {
    const single = getBookSearchCandidate(book);
    if (single) return single;
    return getBookAggregatedWork(book)?.primaryCandidate ?? null;
  });
  const [probingSources, setProbingSources] = useState(false);

  // Initialize metadata edit hook
  const {
    editedMeta,
    editedTags,
    fieldSources,
    lockedFields,
    fieldErrors,
    searchLoading,
    showSourceSelection,
    availableSources,
    handleFieldChange,
    handleToggleFieldLock,
    handleLockAll,
    handleUnlockAll,
    handleAutoRetrieve,
    handleSourceSelection,
    handleCloseSourceSelection,
    resetToOriginal,
  } = useMetadataEdit(bookMeta, bookTags);

  const deleteConfigs: Record<DeleteMenuAction, DeleteConfig> = {
    both: {
      title: _('Confirm Deletion'),
      message: _('Are you sure to delete the selected book?'),
      handler: handleBookDelete,
      showPurgeToggle: !!handleBookPurge,
    },
    cloud: {
      title: _('Confirm Deletion'),
      message: _('Are you sure to delete the cloud backup of the selected book?'),
      handler: handleBookDeleteCloudBackup,
    },
    local: {
      title: _('Confirm Deletion'),
      message: _('Are you sure to delete the local copy of the selected book?'),
      handler: handleBookDeleteLocalCopy,
    },
  };

  useEffect(() => {
    if (!isOpen) return;
    const epoch = ++detailEpochRef.current;
    const controller = new AbortController();

    const work = getBookAggregatedWork(book);
    const initialSingle = getBookSearchCandidate(book);
    const initialCandidates = work?.candidates.length
      ? work.candidates
      : initialSingle
        ? [initialSingle]
        : [];
    const initialActive = initialSingle ?? work?.primaryCandidate ?? initialCandidates[0] ?? null;

    setCandidates(initialCandidates);
    setActiveCandidate(initialActive);

    const externalFlag = initialActive
      ? initialActive.origin === 'external'
      : isExternalSearchBook(book);

    const fetchBookDetails = async () => {
      if (externalFlag) {
        setBookMeta(initialActive?.metadata ?? book.metadata ?? null);
        setFileSize(null);
        return;
      }
      const service = await envConfig.getAppService();
      if (controller.signal.aborted || detailEpochRef.current !== epoch) return;
      let details = book.metadata || null;
      if (!details && book.downloadedAt) {
        details = await service.fetchBookDetails(book);
      }
      if (controller.signal.aborted || detailEpochRef.current !== epoch) return;
      setBookMeta(details);
      const size = await service.getBookFileSize(book);
      if (controller.signal.aborted || detailEpochRef.current !== epoch) return;
      setFileSize(size);
    };

    const probeAlternateSources = async () => {
      const targets = initialCandidates.filter(
        (c) => c.origin === 'external' && c.source && c.bookId,
      );
      if (targets.length === 0) return;

      const seenRequests = new Set<string>();
      const uniqueTargets = targets.filter((c) => {
        const key = `${c.topSourceId}:${c.bookId}`;
        if (seenRequests.has(key)) return false;
        seenRequests.add(key);
        return true;
      });

      setProbingSources(true);
      try {
        const results = await Promise.allSettled(
          uniqueTargets.map(async (c) => ({
            parent: c,
            items: await getExternalBookSources(c.source!, c.bookId, controller.signal),
          })),
        );
        if (controller.signal.aborted || detailEpochRef.current !== epoch) return;

        const extraCandidates: SearchCandidate[] = [];
        for (const r of results) {
          if (r.status !== 'fulfilled') continue;
          const { parent, items } = r.value;
          for (const alt of items) {
            const mapped = alternateToSearchCandidate(alt, {
              topSourceId: parent.topSourceId,
              topSourceName: parent.topSourceName,
              origin: 'external',
              fallbackBookId: parent.bookId,
              fallbackTitle: parent.title,
              fallbackAuthors: parent.authors,
              fallbackHasCover: parent.hasCover,
              source: parent.source,
              serverBook: parent.serverBook,
            });
            if (mapped) extraCandidates.push(mapped);
          }
        }

        if (extraCandidates.length > 0) {
          setCandidates((prev) => {
            const existingIds = new Set(prev.map((c) => c.candidateId));
            const merged = [...prev];
            for (const c of extraCandidates) {
              if (!existingIds.has(c.candidateId)) {
                existingIds.add(c.candidateId);
                merged.push(c);
              }
            }
            return merged;
          });
        }
      } finally {
        if (!controller.signal.aborted && detailEpochRef.current === epoch) {
          setProbingSources(false);
        }
      }
    };

    void fetchBookDetails();
    void probeAlternateSources();

    return () => {
      controller.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [book, isOpen]);

  useEffect(() => {
    bookHashRef.current = book.hash;
    setDisplayBook(book);
    setBookTags(book.tags ?? []);
  }, [book]);

  const handleSelectCandidate = async (candidate: SearchCandidate) => {
    const epoch = ++detailEpochRef.current;
    setActiveCandidate(candidate);
    const work = getBookAggregatedWork(book);
    const nextBook = buildCandidateBookSnapshot(candidate, book);
    setSearchBookRuntimeData(nextBook, {
      origin: candidate.origin,
      work,
      candidate,
      externalCoverRef:
        candidate.origin === 'external' && candidate.hasCover && candidate.source
          ? {
              source: candidate.source,
              bookId: candidate.bookId,
              cacheKeyId: nextBook.hash,
              coverPath: candidate.coverPath,
            }
          : undefined,
    });
    bookHashRef.current = nextBook.hash;
    setDisplayBook(nextBook);
    setBookMeta(nextBook.metadata ?? candidate.metadata ?? null);
    setBookTags(nextBook.tags ?? candidate.tags ?? []);

    if (candidate.origin === 'external') {
      setFileSize(null);
      return;
    }
    const service = await envConfig.getAppService();
    if (detailEpochRef.current !== epoch) return;
    let details = nextBook.metadata || null;
    if (!details && nextBook.downloadedAt) {
      details = await service.fetchBookDetails(nextBook);
    }
    if (detailEpochRef.current !== epoch) return;
    setBookMeta(details);
    const size = await service.getBookFileSize(nextBook);
    if (detailEpochRef.current !== epoch) return;
    setFileSize(size);
  };

  const handleClose = () => {
    setBookMeta(null);
    setEditMode(false);
    setActiveDeleteAction(null);
    onClose();
  };

  const handleEditMetadata = () => {
    setEditMode(true);
  };

  const handleCancelEdit = () => {
    resetToOriginal();
    setEditMode(false);
  };

  const handleSaveMetadata = () => {
    if (editedMeta && handleBookMetadataUpdate) {
      // The edit field keeps empty segments while typing; drop them and
      // dedupe on save.
      const savedTags = [...new Set(editedTags.map((tag) => tag.trim()).filter(Boolean))];
      setBookMeta({ ...editedMeta });
      setBookTags(savedTags);
      // Capture the updated book before handleBookMetadataUpdate clears the
      // temporary cover fields on editedMeta, so the view refreshes its cover.
      setDisplayBook(getBookWithUpdatedMetadata(book, editedMeta, savedTags));
      handleBookMetadataUpdate(book, editedMeta, savedTags);
      setEditMode(false);
    }
  };

  const handleRefreshMetadata = async () => {
    if (!appService || !handleBookMetadataUpdate || fileSize === null || isLoading) return;
    setIsLoading(true);
    try {
      const refreshed = { ...displayBook };
      if (!(await appService.refreshBookMetadata(refreshed)) || !refreshed.metadata) {
        throw new Error('No metadata found in the book file');
      }
      const metadata = refreshed.metadata;
      await handleBookMetadataUpdate(book, { ...metadata }, bookTags);
      // The modal may have moved to another book while the file was read.
      if (bookHashRef.current !== book.hash) return;
      setBookMeta(metadata);
      setDisplayBook(getBookWithUpdatedMetadata(displayBook, metadata, bookTags));
    } catch (error) {
      console.error('Failed to refresh metadata:', error);
      eventDispatcher.dispatch('toast', {
        type: 'error',
        message: _('Failed to refresh metadata'),
      });
    } finally {
      setIsLoading(false);
    }
  };

  const handleDeleteAction = (action: DeleteMenuAction) => {
    setActiveDeleteAction(action);
  };

  const confirmDeleteAction = async (purgeData: boolean) => {
    if (!activeDeleteAction) return;

    const config = deleteConfigs[activeDeleteAction];
    handleClose();

    // The standard "Cloud & Device" delete escalates to a full purge when the
    // user opts in via the confirmation toggle. The cloud-only / device-only
    // variants keep the library entry, so purging reading data does not apply.
    if (activeDeleteAction === 'both' && purgeData && handleBookPurge) {
      handleBookPurge(book);
    } else if (config.handler) {
      config.handler(book);
    }
  };

  const cancelDeleteAction = () => {
    setActiveDeleteAction(null);
  };

  const handleDelete = () => handleDeleteAction('both');
  const handleDeleteCloudBackup = () => handleDeleteAction('cloud');
  const handleDeleteLocalCopy = () => handleDeleteAction('local');

  const handleBookExport = async () => {
    setIsLoading(true);
    setTimeout(async () => {
      const success = await appService?.exportBook(book);
      setIsLoading(false);
      if (!isWebAppPlatform()) {
        eventDispatcher.dispatch('toast', {
          type: success ? 'info' : 'error',
          message: success ? _('Book exported successfully.') : _('Failed to export the book.'),
        });
      }
    }, 0);
  };

  const handleRedownload = async () => {
    handleClose();
    if (handleBookDownload) {
      handleBookDownload(book, { redownload: true, queued: false });
    }
  };

  const handleReupload = async () => {
    handleClose();
    if (handleBookUpload) {
      handleBookUpload(book);
    }
  };

  const currentDeleteConfig = activeDeleteAction ? deleteConfigs[activeDeleteAction] : null;
  const isExternalUnimported = activeCandidate
    ? activeCandidate.origin === 'external'
    : isExternalSearchBook(displayBook);
  const liveLibraryBook = !isExternalUnimported
    ? useLibraryStore.getState().getBookByHash(displayBook.hash)
    : undefined;
  const isInShelf = Boolean(liveLibraryBook && !liveLibraryBook.deletedAt);
  const sourceActionMode = isExternalUnimported
    ? ('external' as const)
    : candidates.length > 0 || (onOpenBook && isSyntheticServerBook(displayBook))
      ? isInShelf
        ? ('in_shelf' as const)
        : ('primary_server' as const)
      : null;

  return (
    <>
      <div className='fixed inset-0 z-50 flex items-center justify-center'>
        <Dialog
          title={editMode ? _('Edit Metadata') : _('Book Details')}
          isOpen={isOpen}
          onClose={handleClose}
          boxClassName={clsx(
            editMode ? 'sm:min-w-[600px] sm:max-w-[600px]' : 'sm:min-w-[480px] sm:max-w-[480px]',
            'sm:h-auto sm:max-h-[90%]',
          )}
          contentClassName='px-6! py-4!'
        >
          <div className='flex w-full select-text items-start justify-center'>
            {editMode && bookMeta ? (
              <BookDetailEdit
                book={book}
                metadata={editedMeta}
                tags={editedTags}
                fieldSources={fieldSources}
                lockedFields={lockedFields}
                fieldErrors={fieldErrors}
                searchLoading={searchLoading}
                onFieldChange={handleFieldChange}
                onToggleFieldLock={handleToggleFieldLock}
                onAutoRetrieve={handleAutoRetrieve}
                onLockAll={handleLockAll}
                onUnlockAll={handleUnlockAll}
                onCancel={handleCancelEdit}
                onReset={resetToOriginal}
                onSave={handleSaveMetadata}
              />
            ) : (
              <BookDetailView
                book={displayBook}
                metadata={bookMeta}
                fileSize={fileSize}
                remoteFileSize={
                  fileSize === null
                    ? (activeCandidate?.size ?? getServerBookSize(displayBook))
                    : null
                }
                onEdit={
                  !isExternalUnimported && handleBookMetadataUpdate ? handleEditMetadata : undefined
                }
                onRefreshMetadata={
                  !isExternalUnimported && handleBookMetadataUpdate && appService && !isLoading
                    ? handleRefreshMetadata
                    : undefined
                }
                onDelete={!isExternalUnimported && handleBookDelete ? handleDelete : undefined}
                onDeleteCloudBackup={
                  !isExternalUnimported && handleBookDeleteCloudBackup
                    ? handleDeleteCloudBackup
                    : undefined
                }
                onDeleteLocalCopy={
                  !isExternalUnimported && handleBookDeleteLocalCopy
                    ? handleDeleteLocalCopy
                    : undefined
                }
                onDownload={
                  !isExternalUnimported && handleBookDownload ? handleRedownload : undefined
                }
                onUpload={!isExternalUnimported && handleBookUpload ? handleReupload : undefined}
                onExport={!isExternalUnimported ? handleBookExport : undefined}
                onAddToShelf={
                  onAddToShelf
                    ? () => onAddToShelf(displayBook, activeCandidate ?? undefined)
                    : undefined
                }
                onMetadataValueClick={onMetadataValueClick}
                candidates={candidates}
                activeCandidate={activeCandidate}
                probingSources={probingSources}
                onSelectCandidate={(candidate) => {
                  void handleSelectCandidate(candidate);
                }}
                hideStats={isExternalUnimported}
                sourceActionMode={sourceActionMode}
                onPrimarySourceAction={
                  onOpenBook
                    ? () => onOpenBook(displayBook, activeCandidate ?? undefined)
                    : undefined
                }
                onSecondarySourceAction={
                  onAddToShelf
                    ? () => onAddToShelf(displayBook, activeCandidate ?? undefined)
                    : undefined
                }
              />
            )}
          </div>
        </Dialog>

        {/* Source Selection Modal */}
        {showSourceSelection && (
          <SourceSelector
            sources={availableSources}
            isOpen={showSourceSelection}
            onSelect={handleSourceSelection}
            onClose={handleCloseSourceSelection}
          />
        )}

        {isLoading && (
          <div className='fixed inset-0 z-50 flex items-center justify-center'>
            <Spinner loading />
          </div>
        )}

        {activeDeleteAction && currentDeleteConfig && (
          <div
            className={clsx('fixed bottom-0 left-0 right-0 z-50 flex justify-center')}
            style={{
              paddingBottom: `${(safeAreaInsets?.bottom || 0) + 16}px`,
            }}
          >
            <DeleteConfirmAlert
              title={currentDeleteConfig.title}
              message={currentDeleteConfig.message}
              showPurgeToggle={currentDeleteConfig.showPurgeToggle}
              onCancel={cancelDeleteAction}
              onConfirm={confirmDeleteAction}
            />
          </div>
        )}
      </div>
    </>
  );
};

export default BookDetailModal;
