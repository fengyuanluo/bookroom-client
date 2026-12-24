import clsx from 'clsx';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { MdCheck, MdChevronRight, MdEdit, MdVisibilityOff } from 'react-icons/md';
import { HiOutlineFolder, HiOutlineFolderAdd, HiOutlineFolderRemove } from 'react-icons/hi';
import { IoMdArrowBack } from 'react-icons/io';

import { Book, BookGroupType } from '@/types/book';
import { isMd5 } from '@/utils/md5';
import { setBookGroup } from '@/utils/book';
import { useEnv } from '@/context/EnvContext';
import { useTranslation } from '@/hooks/useTranslation';
import { useLibraryStore } from '@/store/libraryStore';
import { useSettingsStore } from '@/store/settingsStore';
import { readBookshelves } from '@/services/bookshelves/state';
import {
  isShelfHidden,
  renameHiddenShelves,
  ShelfMutationError,
} from '@/services/bookshelves/hiddenShelves';
import { saveBookshelfGroupChanges } from '@/services/bookshelves/groupChanges';
import {
  renameBookshelfGroupOrder,
  renameBookshelfOrderTimes,
} from '@/services/bookshelves/ordering';
import { eventDispatcher } from '@/utils/event';
import { useResponsiveSize } from '@/hooks/useResponsiveSize';
import { useKeyDownActions } from '@/hooks/useKeyDownActions';
import { BOOK_UNGROUPED_ID, BOOK_UNGROUPED_NAME } from '@/services/constants';
import { buildGroupNameUpdatedAt, getBreadcrumbs } from '../utils/libraryUtils';

interface GroupingModalProps {
  libraryBooks: Book[];
  selectedBooks: string[];
  parentGroupName: string;
  /** Full path of the one group the selection stands for, if any. */
  renameGroupName?: string;
  /** Optional custom handler invoked when confirming a shelf selection (or null to remove from shelf). */
  onConfirmGrouping?: (group: BookGroupType | null) => Promise<void> | void;
  onCancel: () => void;
  onConfirm: () => void;
}

const GroupingModal: React.FC<GroupingModalProps> = ({
  libraryBooks,
  selectedBooks,
  parentGroupName,
  renameGroupName,
  onConfirmGrouping,
  onCancel,
  onConfirm,
}) => {
  const _ = useTranslation();
  const { appService, envConfig } = useEnv();
  const {
    setLibrary,
    addGroup,
    getGroups,
    getGroupId,
    getGroupsByParent,
    getParentPath,
    refreshGroups,
  } = useLibraryStore();
  const hiddenShelves = useSettingsStore((s) => s.settings.hiddenShelves);

  const [currentPath, setCurrentPath] = useState<string | undefined>(undefined);
  const [showInput, setShowInput] = useState(false);
  const [editGroupName, setEditGroupName] = useState('');
  const [selectedGroup, setSelectedGroup] = useState<BookGroupType | null>(null);
  const [newGroup, setNewGroup] = useState<BookGroupType | null>(null);
  const [isRenaming, setIsRenaming] = useState(false);
  const [originalGroupName, setOriginalGroupName] = useState<string | null>(null);

  const savingRef = useRef(false);
  const divRef = useKeyDownActions({
    onCancel,
    onConfirm: () => {
      if (!showInput && !savingRef.current) onConfirm();
    },
  });
  const editorRef = useRef<HTMLInputElement>(null);
  const iconSize = useResponsiveSize(16);

  const allGroups = getGroups();
  const currentGroups = getGroupsByParent(currentPath);
  const groupNameUpdatedAt = useMemo(() => buildGroupNameUpdatedAt(libraryBooks), [libraryBooks]);
  const sortedCurrentGroups = [...currentGroups].sort(
    (a, b) => (groupNameUpdatedAt.get(b.name) ?? 0) - (groupNameUpdatedAt.get(a.name) ?? 0),
  );
  const currentGroupsList =
    newGroup &&
    !sortedCurrentGroups.some((g) => g.id === newGroup.id) &&
    !sortedCurrentGroups.some((g) => newGroup.name.startsWith(g.name))
      ? [newGroup, ...sortedCurrentGroups]
      : sortedCurrentGroups;

  const isSelectedBooksHasGroup =
    selectedBooks.some((hash) => !isMd5(hash)) ||
    selectedBooks
      .map((hash) => libraryBooks.find((book) => book.hash === hash)?.groupId)
      .some((group) => group && group !== BOOK_UNGROUPED_NAME);

  const canRenameGroup = !!renameGroupName;

  const generateNextUntitledGroupName = () => {
    const baseName = _('Untitled Group');
    const basePattern = parentGroupName
      ? `${parentGroupName}/${baseName}`
      : currentPath
        ? `${currentPath}/${baseName}`
        : baseName;

    const escapedPattern = basePattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const untitledGroupPattern = new RegExp(`^${escapedPattern}\\s*(\\d+)?$`);

    const untitledGroupNumbers = allGroups
      .map((group) => {
        const match = group.name.match(untitledGroupPattern);
        return match ? parseInt(match[1] || '1', 10) : null;
      })
      .filter((num) => num !== null) as number[];

    const nextNumber = untitledGroupNumbers.length > 0 ? Math.max(...untitledGroupNumbers) + 1 : 1;

    return `${basePattern} ${nextNumber}`;
  };

  const handleCreateGroup = () => {
    const nextName = generateNextUntitledGroupName();
    setEditGroupName(nextName);
    setShowInput(true);
    setIsRenaming(false);
    setOriginalGroupName(null);
    setSelectedGroup(null);
  };

  const handleRenameGroup = () => {
    if (!renameGroupName) return;

    setEditGroupName(renameGroupName);
    setOriginalGroupName(renameGroupName);
    setShowInput(true);
    setIsRenaming(true);
  };

  const handleRemoveFromGroup = async () => {
    if (savingRef.current) return;
    if (onConfirmGrouping) {
      savingRef.current = true;
      try {
        await onConfirmGrouping(null);
        onConfirm();
      } finally {
        savingRef.current = false;
      }
      return;
    }
    selectedBooks.forEach((id) => {
      for (const book of libraryBooks.filter((book) => book.hash === id || book.groupId === id)) {
        if (
          book &&
          book.groupId &&
          book.groupName &&
          book.groupId !== BOOK_UNGROUPED_ID &&
          book.groupName !== BOOK_UNGROUPED_NAME
        ) {
          setBookGroup(book, undefined, undefined);
        }
      }
    });
    setLibrary([...libraryBooks]);
    appService?.saveLibraryBooks(libraryBooks);
    onConfirm();
  };

  const handleConfirmCreateGroup = async () => {
    if (savingRef.current) return;
    let groupName = editGroupName.trim();
    if (groupName) {
      if (isRenaming && originalGroupName) {
        // Renaming existing group
        const oldGroupName = originalGroupName;
        const base = readBookshelves(useSettingsStore.getState().settings);
        const names = getGroups().map((group) => group.name);
        const draft = base.map((shelf) => {
          const manualOrder = renameBookshelfGroupOrder(
            shelf.manualOrder,
            names,
            oldGroupName,
            groupName,
          );
          return manualOrder === shelf.manualOrder
            ? shelf
            : {
                ...shelf,
                manualOrder,
                manualOrderUpdatedAt: renameBookshelfOrderTimes(
                  shelf.manualOrderUpdatedAt,
                  oldGroupName,
                  groupName,
                ),
              };
        });
        const matchingBooks = useLibraryStore
          .getState()
          .library.filter(
            (book) =>
              !book.deletedAt &&
              (book.groupName === oldGroupName || book.groupName?.startsWith(oldGroupName + '/')),
          );
        const prevBooks = matchingBooks.map((book) => ({ ...book }));
        const changed = matchingBooks.map((book) => {
          const next = { ...book };
          const newName = groupName + book.groupName!.slice(oldGroupName.length);
          setBookGroup(next, getGroupId(newName), newName);
          return next;
        });
        savingRef.current = true;
        let groupChangesSaved = false;
        try {
          await saveBookshelfGroupChanges(envConfig, base, draft, changed);
          groupChangesSaved = true;
          await renameHiddenShelves(envConfig, oldGroupName, groupName, {
            throwOnError: true,
            fallbackErrorMessage: _('Failed to update shelf visibility.'),
          });
        } catch (error) {
          if (groupChangesSaved) {
            await saveBookshelfGroupChanges(envConfig, draft, base, prevBooks).catch((rbErr) => {
              console.error(
                'Failed to roll back bookshelf rename after hidden shelf error:',
                rbErr,
              );
            });
          }
          if (!(error instanceof ShelfMutationError && error.toasted)) {
            eventDispatcher.dispatch('toast', {
              type: 'error',
              message: _('Failed to save bookshelves.'),
            });
          }
          return;
        } finally {
          savingRef.current = false;
        }
        // A rename is complete on its own. Left open, Confirm would move the
        // whole selected subtree into one group and flatten its nested groups.
        onConfirm();
      } else {
        // Creating new group
        if (currentPath && !groupName.startsWith(currentPath + '/')) {
          groupName = `${currentPath}/${groupName}`;
        }

        const newGroup = addGroup(groupName);
        setNewGroup(newGroup);
        setSelectedGroup(newGroup);
        setShowInput(false);
        const parentGroup = getParentPath(groupName);
        if (parentGroup) {
          setCurrentPath(parentGroup);
        }
      }
    }
  };

  const handleToggleSelectGroup = (group: BookGroupType) => {
    setSelectedGroup((prevGroup) => (prevGroup?.id === group.id ? null : group));
  };

  const handleNavigateToGroup = (group: BookGroupType) => {
    setCurrentPath(group.name);
  };

  const handleNavigateBack = () => {
    const parent = currentPath ? getParentPath(currentPath) : undefined;
    setCurrentPath(parent);
  };

  const handleNavigateToPath = (path: string | undefined) => {
    setCurrentPath(path);
  };

  const handleConfirmGrouping = async () => {
    if (savingRef.current || !selectedGroup) return;
    if (onConfirmGrouping) {
      savingRef.current = true;
      try {
        await onConfirmGrouping(selectedGroup);
        onConfirm();
      } finally {
        savingRef.current = false;
      }
      return;
    }
    selectedBooks.forEach((id) => {
      for (const book of libraryBooks.filter((book) => book.hash === id || book.groupId === id)) {
        if (book && selectedGroup) {
          if (book.deletedAt) {
            const revivedAt = Math.max(Date.now(), (book.updatedAt ?? 0) + 1, book.deletedAt + 1);
            book.deletedAt = undefined;
            book.updatedAt = revivedAt;
          }
          setBookGroup(book, selectedGroup.id, selectedGroup.name);
        }
      }
    });
    setLibrary([...libraryBooks]);
    appService?.saveLibraryBooks(libraryBooks);
    onConfirm();
  };

  const getDisplayName = (fullPath: string) => {
    const segments = fullPath.split('/');
    return segments[segments.length - 1];
  };

  useEffect(() => {
    if (editorRef.current) {
      editorRef.current.select();
    }
  }, [showInput]);

  useEffect(() => {
    refreshGroups();
  }, [refreshGroups]);

  useEffect(() => {
    const groupIds = selectedBooks
      .map((id) => libraryBooks.find((book) => book.hash === id || book.groupId === id)?.groupId)
      .filter((groupId) => groupId);
    if (Array.from(new Set(groupIds)).length === 1) {
      setTimeout(() => {
        const allGroups = getGroups();
        const group = allGroups.find((group) => group.id === groupIds[0]);
        setSelectedGroup(group || null);
        if (group && !currentPath) {
          const parent = getParentPath(group.name);
          setCurrentPath(parent);
        }
      }, 0);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div className='fixed inset-0 flex items-center justify-center'>
      <div
        ref={divRef}
        className={clsx(
          'modal-box bg-base-100 overflow-y-auto rounded-2xl shadow-xl',
          'max-h-[85%] w-[95%] min-w-64 max-w-[440px] p-6 sm:w-[70%]',
        )}
      >
        <h2 className='text-center text-lg font-bold'>{_('Group Books')}</h2>

        {/* Action buttons */}
        <div className={clsx('mt-4 grid grid-cols-1 gap-2 text-base md:grid-cols-2')}>
          <button
            onClick={handleRemoveFromGroup}
            className='flex items-center space-x-2 p-2 text-blue-500 disabled:text-gray-400'
            disabled={!isSelectedBooksHasGroup}
          >
            <HiOutlineFolderRemove size={iconSize} />
            <span className='truncate'>{_('Remove From Group')}</span>
          </button>
          <button
            onClick={handleCreateGroup}
            className='flex items-center space-x-2 p-2 text-blue-500 disabled:text-gray-400'
          >
            <HiOutlineFolderAdd size={iconSize} />
            <span className='truncate'>{_('Create New Group')}</span>
          </button>
          <button
            onClick={handleRenameGroup}
            className='flex items-center space-x-2 p-2 text-blue-500 disabled:text-gray-400'
            disabled={!canRenameGroup}
          >
            <MdEdit size={iconSize} />
            <span className='truncate'>{_('Rename Group')}</span>
          </button>
        </div>

        {/* Create/Rename group input */}
        {showInput && (
          <div className='mt-4 space-y-2'>
            <div className='flex items-center gap-2'>
              <input
                type='text'
                ref={editorRef}
                value={editGroupName}
                onChange={(e) => setEditGroupName(e.target.value)}
                onKeyDownCapture={(e) => {
                  e.stopPropagation();
                  if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                  if (e.key === 'Enter') handleConfirmCreateGroup();
                  if (e.key === 'Escape') {
                    setShowInput(false);
                    setIsRenaming(false);
                    setOriginalGroupName(null);
                  }
                }}
                className='input input-ghost w-full border-0 px-2 text-base outline-hidden! sm:text-sm'
              />
              <button
                className={clsx(
                  'btn btn-ghost settings-content hover:bg-transparent',
                  'flex h-[1.3em] min-h-[1.3em] items-end p-0',
                  editGroupName ? '' : 'btn-disabled bg-transparent!',
                )}
                onClick={() => handleConfirmCreateGroup()}
              >
                <div className='pe-1 align-bottom text-base text-blue-500 sm:text-sm'>
                  {_('Save')}
                </div>
              </button>
            </div>
          </div>
        )}

        {/* Breadcrumb navigation */}
        {currentPath && (
          <div className='mt-4 flex flex-wrap items-center gap-2 text-base'>
            <button
              onClick={handleNavigateBack}
              className='hover:bg-base-300 flex items-center gap-1 rounded-sm px-2 py-1'
            >
              <IoMdArrowBack size={iconSize} className='rtl:-scale-x-100' />
            </button>
            <button
              onClick={() => handleNavigateToPath(undefined)}
              className='hover:bg-base-300 rounded-sm px-2 py-1'
            >
              {_('All')}
            </button>
            {getBreadcrumbs(currentPath).map((crumb, index, array) => {
              const isLast = index === array.length - 1;
              return (
                <React.Fragment key={index}>
                  <MdChevronRight
                    size={iconSize}
                    className='text-neutral-content rtl:-scale-x-100'
                  />
                  {isLast ? (
                    <span className='truncate rounded-sm px-2 py-1'>{crumb.name}</span>
                  ) : (
                    <button
                      onClick={() => handleNavigateToPath(crumb.path)}
                      className='hover:bg-base-300 truncate rounded-sm px-2 py-1'
                    >
                      {crumb.name}
                    </button>
                  )}
                </React.Fragment>
              );
            })}
          </div>
        )}

        {/* Groups list */}
        <ul className='groups-list mt-4 grid grid-cols-1 gap-2 overflow-x-hidden sm:grid-cols-2'>
          {currentGroupsList.map((group, index) => {
            const displayName = getDisplayName(group.name);
            const hasChildren = allGroups.some((g) => g.name.startsWith(group.name + '/'));
            const isSelected = Boolean(selectedGroup && selectedGroup.id === group.id);
            const isHidden = isShelfHidden(group.name, hiddenShelves);
            return (
              <div key={index} className='flex min-w-0 gap-1'>
                <button
                  className={clsx(
                    'hover:bg-base-300 text-base-content flex min-w-0 flex-1',
                    'items-center justify-between gap-2 rounded-md px-2 py-2',
                  )}
                  title={displayName}
                  onClick={() => handleToggleSelectGroup(group)}
                >
                  <div className='flex min-w-0 flex-1 items-center gap-2'>
                    <span className='shrink-0'>
                      <HiOutlineFolder size={iconSize} />
                    </span>
                    <span className='min-w-0 truncate text-base sm:text-sm'>{displayName}</span>
                    {isHidden && (
                      <span
                        className='text-base-content/50 flex shrink-0 items-center'
                        title={_('Hidden')}
                        aria-label={_('Hidden')}
                      >
                        <MdVisibilityOff size={Math.max(12, iconSize - 2)} aria-hidden='true' />
                      </span>
                    )}
                  </div>
                  {isSelected && (
                    <span className='text-neutral-content flex shrink-0 text-sm'>
                      <MdCheck className='fill-blue-500' size={iconSize} />
                    </span>
                  )}
                </button>
                {hasChildren && (
                  <button
                    onClick={() => handleNavigateToGroup(group)}
                    className='hover:bg-base-300 flex shrink-0 items-center rounded-md px-1'
                  >
                    <MdChevronRight size={iconSize} className='rtl:-scale-x-100' />
                  </button>
                )}
              </div>
            );
          })}
        </ul>

        {/* Footer actions */}
        <div className='mt-6 flex justify-end gap-x-8 p-2'>
          <button onClick={onCancel} className='flex items-center'>
            {_('Cancel')}
          </button>
          <button
            onClick={handleConfirmGrouping}
            className={clsx(
              'flex items-center text-blue-500',
              !selectedGroup && 'btn-disabled opacity-50',
            )}
          >
            {_('Confirm')}
          </button>
        </div>
      </div>
    </div>
  );
};

export default GroupingModal;
