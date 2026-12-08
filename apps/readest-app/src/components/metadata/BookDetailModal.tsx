import clsx from 'clsx';
import React, { useEffect, useRef, useState } from 'react';

import { Book, type BookFormat } from '@/types/book';
import { getBookWithUpdatedMetadata } from '@/utils/book';
import { BookMetadata } from '@/libs/document';
import { useEnv } from '@/context/EnvContext';
import { useThemeStore } from '@/store/themeStore';
import { useTranslation } from '@/hooks/useTranslation';
import { useMetadataEdit } from './useMetadataEdit';
import { DeleteAction } from '@/types/system';
import { eventDispatcher } from '@/utils/event';
import { isWebAppPlatform } from '@/services/environment';
import {
  getServerBookSize,
  isSyntheticServerBook,
  markSyntheticServerBook,
  PRIMARY_SOURCE_ID,
  registerBookSourceMeta,
} from '@/services/bookroom/api';
import { useDeviceControlStore } from '@/store/deviceStore';
import { getExternalBookSources } from '@/services/bookroom/externalClient';
import { useSearchWorksStore } from '@/services/search/searchWorksStore';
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
  computeUniqueProviderCount,
  sortCandidatesByTier,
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
  suspended?: boolean;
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
  onAddToShelf?: (book: Book, candidate?: SearchCandidate) => void | Promise<void>;
  onOpenBook?: (book: Book, candidate?: SearchCandidate) => void | Promise<void>;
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
  suspended = false,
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
  const detailsEpochRef = useRef(0);
  const probeEpochRef = useRef(0);
  const actionLockRef = useRef(false);
  const [pendingAction, setPendingAction] = useState<'primary' | 'secondary' | null>(null);
  const initialWork = getBookAggregatedWork(book);
  const workKey = initialWork?.workKey;
  const liveWork = useSearchWorksStore((s) =>
    isOpen && workKey ? s.worksByKey.get(workKey) : undefined,
  );
  const [candidates, setCandidates] = useState<SearchCandidate[]>(() => {
    const work = initialWork;
    if (work?.candidates.length) return sortCandidatesByTier(work.candidates);
    const single = getBookSearchCandidate(book);
    return single ? [single] : [];
  });
  const [activeCandidate, setActiveCandidate] = useState<SearchCandidate | null>(() => {
    const single = getBookSearchCandidate(book);
    if (single) return single;
    return initialWork?.primaryCandidate ?? null;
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
    if (!isOpen) {
      probeEpochRef.current += 1;
      setProbingSources(false);
      return;
    }
    const detailsEpoch = ++detailsEpochRef.current;
    const probeEpoch = ++probeEpochRef.current;
    const controller = new AbortController();
    setProbingSources(false);

    const work = getBookAggregatedWork(book);
    const initialSingle = getBookSearchCandidate(book);
    const initialCandidates = sortCandidatesByTier(
      work?.candidates.length ? work.candidates : initialSingle ? [initialSingle] : [],
    );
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
      if (controller.signal.aborted || detailsEpochRef.current !== detailsEpoch) return;
      let details = book.metadata || null;
      if (!details && book.downloadedAt) {
        details = await service.fetchBookDetails(book);
      }
      if (controller.signal.aborted || detailsEpochRef.current !== detailsEpoch) return;
      setBookMeta(details);
      const size = await service.getBookFileSize(book);
      if (controller.signal.aborted || detailsEpochRef.current !== detailsEpoch) return;
      setFileSize(size);
    };

    const probeAlternateSources = async () => {
      const targets = initialCandidates.filter(
        (c) => c.origin === 'external' && c.source && c.bookId,
      );
      if (targets.length === 0) return;

      // Probe /sources ONCE per top-source work (not once per inline alternate!).
      const byTopSource = new Map<string, SearchCandidate>();
      for (const c of targets) {
        if (!byTopSource.has(c.topSourceId)) {
          byTopSource.set(c.topSourceId, c);
        } else if (initialActive && c.candidateId === initialActive.candidateId) {
          byTopSource.set(c.topSourceId, c);
        }
      }
      const uniqueTargets = [...byTopSource.values()];

      setProbingSources(true);
      try {
        const results = await Promise.allSettled(
          uniqueTargets.map(async (c) => ({
            parent: c,
            items: await getExternalBookSources(c.source!, c.bookId, controller.signal),
          })),
        );
        if (controller.signal.aborted || probeEpochRef.current !== probeEpoch) return;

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
            return sortCandidatesByTier(merged);
          });
        }
      } finally {
        if (probeEpochRef.current === probeEpoch) {
          setProbingSources(false);
        }
      }
    };

    void fetchBookDetails();
    void probeAlternateSources();

    return () => {
      controller.abort();
      if (probeEpochRef.current === probeEpoch) {
        setProbingSources(false);
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [book, isOpen]);

  // Live subscription to streaming updates for the open workKey (B9) without resetting activeCandidate.
  useEffect(() => {
    if (!isOpen || !liveWork) return;
    setCandidates((prev) => {
      const byId = new Map<string, SearchCandidate>();
      for (const c of prev) {
        byId.set(c.candidateId, c);
      }
      for (const incoming of liveWork.candidates) {
        const existing = byId.get(incoming.candidateId);
        if (existing) {
          byId.set(incoming.candidateId, {
            ...incoming,
            formatOverride: existing.formatOverride,
          });
        } else {
          byId.set(incoming.candidateId, incoming);
        }
      }
      return sortCandidatesByTier([...byId.values()]);
    });
    setActiveCandidate((prev) => {
      if (!prev) return liveWork.primaryCandidate;
      const updated = liveWork.candidates.find((c) => c.candidateId === prev.candidateId);
      if (!updated) return prev;
      return prev.formatOverride ? { ...updated, formatOverride: prev.formatOverride } : updated;
    });
  }, [isOpen, liveWork]);

  useEffect(() => {
    bookHashRef.current = book.hash;
    setDisplayBook(book);
    setBookTags(book.tags ?? []);
    actionLockRef.current = false;
    setPendingAction(null);
  }, [book]);

  const handleSelectCandidate = async (candidate: SearchCandidate) => {
    const epoch = ++detailsEpochRef.current;
    setActiveCandidate(candidate);
    if (candidate.formatOverride) {
      setCandidates((prev) =>
        prev.map((c) =>
          c.candidateId === candidate.candidateId
            ? { ...c, formatOverride: candidate.formatOverride }
            : c,
        ),
      );
    }
    const work = liveWork ?? getBookAggregatedWork(book);
    const nextBookBase = buildCandidateBookSnapshot(candidate, book);
    const nextBook: Book = candidate.formatOverride
      ? {
          ...nextBookBase,
          format: candidate.formatOverride.toUpperCase() as BookFormat,
        }
      : nextBookBase;
    if (nextBook !== nextBookBase) {
      if (candidate.origin !== 'primary_library' || isSyntheticServerBook(nextBookBase)) {
        markSyntheticServerBook(nextBook);
      }
      if (candidate.origin !== 'primary_library') {
        registerBookSourceMeta(nextBook, {
          sourceId:
            candidate.origin === 'primary_server'
              ? PRIMARY_SOURCE_ID
              : (candidate.source?.id ?? candidate.topSourceId),
          hasCover: candidate.hasCover,
          size: candidate.size ?? null,
        });
      }
    }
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
    if (detailsEpochRef.current !== epoch) return;
    let details = nextBook.metadata || null;
    if (!details && nextBook.downloadedAt) {
      details = await service.fetchBookDetails(nextBook);
    }
    if (detailsEpochRef.current !== epoch) return;
    setBookMeta(details);
    const size = await service.getBookFileSize(nextBook);
    if (detailsEpochRef.current !== epoch) return;
    setFileSize(size);
  };

  const handleClose = () => {
    probeEpochRef.current += 1;
    setProbingSources(false);
    actionLockRef.current = false;
    setPendingAction(null);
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
      setDisplayBook(getBookWithUpdatedMetadata(displayBook, editedMeta, savedTags));
      handleBookMetadataUpdate(displayBook, editedMeta, savedTags);
      setEditMode(false);
    }
  };

  const handleRefreshMetadata = async () => {
    if (!appService || !handleBookMetadataUpdate || fileSize === null || isLoading) return;
    setIsLoading(true);
    const targetBook = displayBook;
    try {
      const refreshed = { ...targetBook };
      if (!(await appService.refreshBookMetadata(refreshed)) || !refreshed.metadata) {
        throw new Error('No metadata found in the book file');
      }
      const metadata = refreshed.metadata;
      await handleBookMetadataUpdate(targetBook, { ...metadata }, bookTags);
      // The modal may have moved to another book while the file was read.
      if (bookHashRef.current !== targetBook.hash) return;
      setBookMeta(metadata);
      setDisplayBook(getBookWithUpdatedMetadata(targetBook, metadata, bookTags));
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

    const targetBook = displayBook;
    const config = deleteConfigs[activeDeleteAction];
    handleClose();

    // The standard "Cloud & Device" delete escalates to a full purge when the
    // user opts in via the confirmation toggle. The cloud-only / device-only
    // variants keep the library entry, so purging reading data does not apply.
    if (activeDeleteAction === 'both' && purgeData && handleBookPurge) {
      handleBookPurge(targetBook);
    } else if (config.handler) {
      config.handler(targetBook);
    }
  };

  const cancelDeleteAction = () => {
    setActiveDeleteAction(null);
  };

  const handleDelete = () => handleDeleteAction('both');
  const handleDeleteCloudBackup = () => handleDeleteAction('cloud');
  const handleDeleteLocalCopy = () => handleDeleteAction('local');

  const handleBookExport = async () => {
    const targetBook = displayBook;
    setIsLoading(true);
    setTimeout(async () => {
      const success = await appService?.exportBook(targetBook);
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
    const targetBook = displayBook;
    handleClose();
    if (handleBookDownload) {
      handleBookDownload(targetBook, { redownload: true, queued: false });
    }
  };

  const handleReupload = async () => {
    const targetBook = displayBook;
    handleClose();
    if (handleBookUpload) {
      handleBookUpload(targetBook);
    }
  };

  const handlePrimarySourceAction = async () => {
    if (!onOpenBook || actionLockRef.current) return;
    actionLockRef.current = true;
    setPendingAction('primary');
    try {
      await onOpenBook(displayBook, activeCandidate ?? undefined);
    } finally {
      actionLockRef.current = false;
      setPendingAction(null);
    }
  };

  const handleSecondarySourceAction = async () => {
    if (!onAddToShelf || actionLockRef.current) return;
    actionLockRef.current = true;
    setPendingAction('secondary');
    try {
      await onAddToShelf(displayBook, activeCandidate ?? undefined);
    } finally {
      actionLockRef.current = false;
      setPendingAction(null);
    }
  };

  const currentDeleteConfig = activeDeleteAction ? deleteConfigs[activeDeleteAction] : null;
  const handleCloseSourceSelectionRef = useRef(handleCloseSourceSelection);
  handleCloseSourceSelectionRef.current = handleCloseSourceSelection;

  useEffect(() => {
    if (!isOpen || !showSourceSelection) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (event.isComposing || event.keyCode === 229) return;
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        handleCloseSourceSelectionRef.current();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    let detachBack: (() => void) | undefined;
    if (appService?.isAndroidApp) {
      const { acquireBackKeyInterception, releaseBackKeyInterception } =
        useDeviceControlStore.getState();
      const handleNativeKeyDown = (event: CustomEvent) => {
        if (event.detail?.keyName === 'Back') {
          handleCloseSourceSelectionRef.current();
          return true;
        }
        return false;
      };
      acquireBackKeyInterception();
      eventDispatcher.onSync('native-key-down', handleNativeKeyDown);
      detachBack = () => {
        releaseBackKeyInterception();
        eventDispatcher.offSync('native-key-down', handleNativeKeyDown);
      };
    }
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      detachBack?.();
    };
  }, [isOpen, showSourceSelection, appService?.isAndroidApp]);
  const isExternalUnimported = activeCandidate
    ? activeCandidate.origin === 'external'
    : isExternalSearchBook(displayBook);
  const liveLibraryBook = useLibraryStore((s) =>
    !isExternalUnimported ? s.library.find((b) => b.hash === displayBook.hash) : undefined,
  );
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
          suspended={suspended || !!activeDeleteAction || showSourceSelection}
          onClose={handleClose}
          boxClassName={clsx(
            editMode ? 'sm:min-w-[600px] sm:max-w-[600px]' : 'sm:min-w-[480px] sm:max-w-[480px]',
            'sm:h-auto sm:max-h-[90%]',
          )}
          contentClassName='px-0! py-0! my-0! flex min-h-0 flex-1 flex-col overflow-hidden!'
        >
          <div className='flex min-h-0 w-full flex-1 select-text flex-col overflow-hidden'>
            {editMode && bookMeta ? (
              <div className='min-h-0 flex-1 overflow-y-auto px-6 py-4'>
                <BookDetailEdit
                  book={displayBook}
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
              </div>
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
                    ? () => {
                        void handleSecondarySourceAction();
                      }
                    : undefined
                }
                onMetadataValueClick={onMetadataValueClick}
                candidates={candidates}
                activeCandidate={activeCandidate}
                uniqueProviderCount={
                  (liveWork ?? initialWork)?.uniqueProviderCount ??
                  computeUniqueProviderCount(candidates)
                }
                mergedFrom={(liveWork ?? initialWork)?.mergedFrom}
                probingSources={probingSources}
                onSelectCandidate={(candidate) => {
                  void handleSelectCandidate(candidate);
                }}
                hideStats={isExternalUnimported}
                sourceActionMode={sourceActionMode}
                pendingSourceAction={pendingAction}
                onPrimarySourceAction={
                  onOpenBook
                    ? () => {
                        void handlePrimarySourceAction();
                      }
                    : undefined
                }
                onSecondarySourceAction={
                  onAddToShelf
                    ? () => {
                        void handleSecondarySourceAction();
                      }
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
