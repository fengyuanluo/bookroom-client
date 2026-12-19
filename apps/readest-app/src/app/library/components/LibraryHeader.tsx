import clsx from 'clsx';
import React, { useEffect, useId, useRef, useState } from 'react';
import { FaChevronDown, FaSearch } from 'react-icons/fa';
import { MdClose, MdHistory, MdManageSearch } from 'react-icons/md';
import { PiDotsThreeCircle } from 'react-icons/pi';
import { MdOutlineMenu } from 'react-icons/md';
import { IoMdCloseCircle } from 'react-icons/io';

import { useEnv } from '@/context/EnvContext';
import { useThemeStore } from '@/store/themeStore';
import { useTranslation } from '@/hooks/useTranslation';
import type { LibrarySearchConfig, LibrarySearchTarget } from '@/types/book';
import { useLibraryStore } from '@/store/libraryStore';
import { useTrafficLight } from '@/hooks/useTrafficLight';
import { useResponsiveSize } from '@/hooks/useResponsiveSize';
import useShortcuts from '@/hooks/useShortcuts';
import WindowButtons from '@/components/WindowButtons';
import { getDirFromUILanguage } from '@/utils/rtl';
import Dropdown from '@/components/Dropdown';
import BoxedList from '@/components/settings/primitives/BoxedList';
import SettingLabel from '@/components/settings/primitives/SettingLabel';
import {
  addLibrarySearchHistory,
  clearLibrarySearchHistory,
  loadLibrarySearchHistory,
  removeLibrarySearchHistory,
} from '../utils/searchHistory';
import SettingsMenu from './SettingsMenu';
import LibrarySearchOptionsMenu from './LibrarySearchOptionsMenu';
import ViewMenu from './ViewMenu';

interface LibraryHeaderProps {
  isSelectMode: boolean;
  isSelectAll: boolean;
  onPullLibrary: () => void;
  onOpenCatalogManager?: () => void;
  onToggleSelectMode: () => void;
  onSelectAll: () => void;
  onDeselectAll: () => void;
  searchQuery: string;
  searchTarget: LibrarySearchTarget;
  searchConfig: LibrarySearchConfig;
  onSearchConfigChange: (config: LibrarySearchConfig) => void;
  onSearchQueryChange: (query: string) => void;
  onSearchQueryApply?: (query: string) => void;
  onSearchTargetChange: (target: LibrarySearchTarget) => void;
}

const LibraryHeader: React.FC<LibraryHeaderProps> = ({
  isSelectMode,
  isSelectAll,
  onPullLibrary,
  onOpenCatalogManager,
  onToggleSelectMode,
  onSelectAll,
  onDeselectAll,
  searchQuery,
  searchTarget,
  searchConfig,
  onSearchConfigChange,
  onSearchQueryChange,
  onSearchQueryApply = onSearchQueryChange,
  onSearchTargetChange,
}) => {
  const _ = useTranslation();
  const { appService } = useEnv();
  const { systemUIVisible, statusBarHeight } = useThemeStore();
  const currentBookshelf = useLibraryStore((s) => s.currentBookshelf);

  const headerRef = useRef<HTMLDivElement>(null);
  const { isTrafficLightVisible } = useTrafficLight(headerRef);
  const iconSize18 = useResponsiveSize(18);
  const { safeAreaInsets: insets, isIPhoneDuo } = useThemeStore();
  const isRtl = getDirFromUILanguage() === 'rtl';

  useShortcuts({
    onToggleSelectMode,
  });

  const searchRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const historyRef = useRef<HTMLDivElement>(null);
  const historyId = useId();
  const [historyOpen, setHistoryOpen] = useState(false);
  const [searchHistory, setSearchHistory] = useState<string[]>([]);
  const [isCompactPlaceholder, setIsCompactPlaceholder] = useState(
    () => typeof window !== 'undefined' && window.innerWidth < 480,
  );
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const update = () => setIsCompactPlaceholder(window.innerWidth < 480);
    update();
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, []);
  const matchingHistory = searchHistory.filter((term) =>
    term.toLocaleLowerCase().includes(searchQuery.trim().toLocaleLowerCase()),
  );
  const showHistory = historyOpen && matchingHistory.length > 0;

  const openHistory = () => {
    setSearchHistory(loadLibrarySearchHistory(searchTarget));
    setHistoryOpen(true);
  };

  useEffect(() => {
    setHistoryOpen(false);
  }, [searchTarget]);

  useEffect(() => {
    if (!historyOpen) return;
    const dismiss = (event: PointerEvent) => {
      if (event.target instanceof Node && !searchRef.current?.contains(event.target)) {
        setHistoryOpen(false);
      }
    };
    document.addEventListener('pointerdown', dismiss);
    return () => document.removeEventListener('pointerdown', dismiss);
  }, [historyOpen]);

  const applySearch = (query: string, opts?: { blurOnMobile?: boolean }) => {
    if (searchTarget === 'all' || searchTarget === 'books') {
      addLibrarySearchHistory(query, searchTarget);
    }
    const isMobileViewport =
      appService?.isMobileApp || (typeof window !== 'undefined' && window.innerWidth < 640);
    if (opts?.blurOnMobile && isMobileViewport) {
      searchInputRef.current?.blur();
    } else {
      searchInputRef.current?.focus();
    }
    setHistoryOpen(false);
    onSearchQueryApply(query);
  };

  const handleSearchChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    openHistory();
    onSearchQueryChange(e.target.value);
  };

  const windowButtonVisible = appService?.hasWindowBar && !isTrafficLightVisible;
  const currentBooksCount = currentBookshelf.length;

  if (!insets) return null;

  return (
    <div
      ref={headerRef}
      className={clsx(
        'titlebar z-10 flex h-[52px] w-full items-center py-2 ps-0 pe-4 sm:h-[44px] sm:ps-2',
        windowButtonVisible ? 'sm:pe-4' : 'sm:pe-6',
        // The macOS traffic lights stay on the physical left in an RTL UI too.
        isTrafficLightVisible && 'pl-16!',
      )}
      style={{
        marginTop: appService?.hasSafeAreaInset
          ? `max(${insets.top}px, ${systemUIVisible ? statusBarHeight : 0}px)`
          : '0px',
        // Keep the trailing buttons clear of iPhone Duo's side status strip /
        // camera cutout (#6307); bases match ps-0 / pe-4, and the trailing
        // side is the left one in an RTL UI. Only with a side inset, so
        // responsive sm:ps-2 / sm:pe-6 keep applying otherwise.
        ...(isIPhoneDuo && (insets.left || insets.right)
          ? isRtl
            ? { paddingLeft: `${insets.left + 16}px`, paddingRight: `${insets.right}px` }
            : { paddingLeft: `${insets.left}px`, paddingRight: `${insets.right + 16}px` }
          : {}),
      }}
    >
      <div className='flex w-full items-center justify-between gap-x-2 sm:gap-x-6'>
        <div
          ref={searchRef}
          className='exclude-title-bar-mousedown relative flex min-w-0 flex-1 items-center ps-4'
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget)) setHistoryOpen(false);
          }}
          onKeyDown={(event) => {
            if (event.key === 'Escape' && historyOpen) {
              event.preventDefault();
              event.stopPropagation();
              searchInputRef.current?.focus();
              setHistoryOpen(false);
            }
          }}
        >
          <div className='relative flex h-9 w-full min-w-0 items-center sm:h-8'>
            {/* Mode indicator and toggle: All Search (local + BookRoom + online sources)
                vs Full Text Search (in-book content scan). */}
            <div className='absolute inset-y-0 start-0 z-10 flex items-center'>
              <button
                type='button'
                aria-pressed={searchTarget === 'text'}
                aria-label={
                  searchTarget === 'text'
                    ? _('Full Text Search')
                    : searchTarget === 'books'
                      ? _('Search Books')
                      : _('Search All')
                }
                title={
                  searchTarget === 'text'
                    ? _('Full Text Search')
                    : searchTarget === 'books'
                      ? _('Search Books')
                      : _('Search All')
                }
                className={clsx(
                  'text-base-content/55 hover:text-base-content',
                  'not-eink:transition-colors ms-1.5 flex h-7 min-h-7 items-center justify-center gap-1',
                  'touch-target rounded-full bg-transparent duration-150',
                  searchTarget === 'books' ? 'w-8' : 'w-8 sm:w-[5.25rem] sm:bg-base-200/70 sm:px-2',
                  'focus-visible:ring-base-content/15 focus-visible:outline-hidden focus-visible:ring-2',
                )}
                onClick={() => onSearchTargetChange(searchTarget === 'text' ? 'all' : 'text')}
              >
                {searchTarget === 'text' ? (
                  <>
                    <MdManageSearch className='h-5 w-5 shrink-0 -translate-y-[1px]' />
                    <span className='hidden truncate text-xs font-medium sm:inline'>
                      {_('Full Text')}
                    </span>
                  </>
                ) : searchTarget === 'books' ? (
                  <FaSearch className='h-3.5 w-3.5' />
                ) : (
                  <>
                    <FaSearch className='h-3.5 w-3.5 shrink-0' />
                    <span className='hidden truncate text-xs font-medium sm:inline'>
                      {_('All Search')}
                    </span>
                  </>
                )}
              </button>
            </div>
            <input
              ref={searchInputRef}
              type='text'
              value={searchQuery}
              autoComplete='off'
              aria-label={
                searchTarget === 'text'
                  ? _('Full Text Search')
                  : searchTarget === 'books'
                    ? _('Search Books')
                    : _('Search All')
              }
              aria-controls={showHistory ? historyId : undefined}
              onFocus={openHistory}
              onClick={openHistory}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing) return;
                if (event.key === 'Enter') {
                  event.preventDefault();
                  applySearch(searchQuery, { blurOnMobile: true });
                } else if (event.key === 'ArrowDown') {
                  event.preventDefault();
                  if (showHistory) {
                    historyRef.current
                      ?.querySelector<HTMLButtonElement>('[data-history-term]')
                      ?.focus();
                  } else {
                    openHistory();
                  }
                }
              }}
              placeholder={
                isCompactPlaceholder
                  ? _('Search...')
                  : searchTarget === 'text'
                    ? _('Search contents in {{count}} books...', { count: currentBooksCount })
                    : searchTarget === 'all'
                      ? _('Search library and online sources...')
                      : currentBooksCount > 1
                        ? _('Search in {{count}} books...', {
                            count: currentBooksCount,
                          })
                        : _('Search Books...')
              }
              onChange={handleSearchChange}
              spellCheck='false'
              className={clsx(
                'window-drag-input search-input input h-9 w-full rounded-full sm:h-8',
                searchTarget === 'books' ? 'ps-10' : 'ps-10 sm:ps-[6.25rem]',
                searchTarget === 'text' ? 'pe-20' : searchQuery ? 'pe-9' : 'pe-4',
                'bg-base-300/45 border-0',
                'font-sans text-sm font-light',
                'placeholder:text-base-content/50 truncate',
                'focus:outline-hidden focus:ring-0',
              )}
            />
            {searchTarget === 'text' && (
              <div
                className={clsx(
                  'not-eink:bg-base-300/70 not-eink:hover:bg-base-300 not-eink:transition-colors',
                  'absolute end-0 flex h-full w-9 items-center justify-center rounded-e-full duration-150',
                )}
              >
                <Dropdown
                  label={_('Search Options')}
                  className='dropdown-bottom dropdown-end'
                  menuClassName='no-triangle mt-1'
                  buttonClassName={clsx(
                    'btn btn-ghost h-full min-h-0 w-9 rounded-none rounded-e-full p-0',
                    'bg-transparent! hover:bg-transparent!',
                  )}
                  toggleButton={
                    <FaChevronDown role='none' className='text-base-content/50 h-3 w-3' />
                  }
                >
                  <LibrarySearchOptionsMenu
                    config={searchConfig}
                    onConfigChange={onSearchConfigChange}
                  />
                </Dropdown>
              </div>
            )}
          </div>
          {searchQuery && (
            <div
              className={clsx(
                'text-base-content/50 absolute flex items-center gap-1',
                searchTarget === 'text' ? 'end-14' : 'end-3',
              )}
            >
              <button
                type='button'
                onClick={() => onSearchQueryChange('')}
                className={clsx(
                  'text-base-content/40 hover:text-base-content/60',
                  searchTarget === 'text' && 'pe-1',
                )}
                aria-label={_('Clear Search')}
              >
                <IoMdCloseCircle className='h-4 w-4' />
              </button>
            </div>
          )}
          {showHistory && (
            <div
              ref={historyRef}
              id={historyId}
              role='region'
              aria-label={_('Search history')}
              className='settings-content absolute start-4 end-0 top-full z-20 mt-2'
              // Keep focus in the field: WebKit doesn't focus a pressed button,
              // so the field's blur would close the history before the click (#8494).
              onMouseDown={(event) => event.preventDefault()}
            >
              <BoxedList cardClassName='rounded-lg' innerClassName='ps-0!'>
                <div className='flex min-h-11 items-center justify-between gap-2 px-3'>
                  <SettingLabel>{_('Search history')}</SettingLabel>
                  <button
                    type='button'
                    aria-label={_('Clear search history')}
                    className='focus-visible:ring-base-content/15 min-h-11 shrink-0 rounded-md px-2 text-[0.85em] focus-visible:outline-hidden focus-visible:ring-2'
                    onClick={() => {
                      if (searchTarget === 'all' || searchTarget === 'books') {
                        onSearchQueryApply(searchQuery);
                      }
                      clearLibrarySearchHistory(searchTarget);
                      setSearchHistory([]);
                      searchInputRef.current?.focus();
                    }}
                  >
                    {_('Clear All')}
                  </button>
                </div>
                <ul className='max-h-[min(20rem,50dvh)] overflow-y-auto py-1'>
                  {matchingHistory.map((term) => (
                    <li key={term} className='flex min-h-11 items-center gap-1 px-1'>
                      <button
                        type='button'
                        data-history-term
                        className='hover:bg-base-200 focus-visible:ring-base-content/15 flex min-h-11 min-w-0 flex-1 items-center gap-3 rounded-md px-3 text-start transition-colors duration-150 focus-visible:outline-hidden focus-visible:ring-2'
                        onClick={() => applySearch(term, { blurOnMobile: true })}
                      >
                        <MdHistory
                          aria-hidden='true'
                          className='text-base-content/60 h-5 w-5 shrink-0'
                        />
                        <span className='truncate' dir='auto'>
                          {term}
                        </span>
                      </button>
                      <button
                        type='button'
                        aria-label={_('Remove {{term}} from search history', { term })}
                        title={_('Remove from history')}
                        className='btn btn-ghost btn-circle h-11 min-h-11 w-11 shrink-0 p-0 focus-visible:ring-base-content/15 focus-visible:outline-hidden focus-visible:ring-2'
                        onClick={() => {
                          if (searchTarget === 'all' || searchTarget === 'books') {
                            onSearchQueryApply(searchQuery);
                          }
                          removeLibrarySearchHistory(term, searchTarget);
                          setSearchHistory(loadLibrarySearchHistory(searchTarget));
                          searchInputRef.current?.focus();
                        }}
                      >
                        <MdClose aria-hidden='true' className='h-4 w-4' />
                      </button>
                    </li>
                  ))}
                </ul>
                {(searchTarget === 'all' || searchTarget === 'books') && (
                  <p className='text-base-content/65 px-3 py-2 text-[0.85em]'>
                    {_('Search by field:')}{' '}
                    <code dir='ltr'>author:tolkien or tag:"science fiction"</code>
                  </p>
                )}
              </BoxedList>
            </div>
          )}
        </div>
        {isSelectMode ? (
          <div className='flex h-full shrink-0 items-center'>
            <button
              type='button'
              onClick={isSelectAll ? onDeselectAll : onSelectAll}
              className='btn btn-ghost text-base-content/85 h-8 min-h-8 w-auto min-w-[72px] max-w-none px-2 sm:min-w-[80px]'
              aria-label={isSelectAll ? _('Deselect') : _('Select All')}
            >
              <span className='font-sans text-base font-normal sm:text-sm whitespace-nowrap truncate'>
                {isSelectAll ? _('Deselect') : _('Select All')}
              </span>
            </button>
            {/* Mounted without buttons so the header still drags the window (#6917). */}
            {appService?.hasWindowBar && (
              <WindowButtons
                headerRef={headerRef}
                showMinimize={false}
                showMaximize={false}
                showClose={false}
              />
            )}
          </div>
        ) : (
          <div className='flex h-full shrink-0 items-center gap-x-2 sm:gap-x-3'>
            <Dropdown
              label={_('View Menu')}
              className='exclude-title-bar-mousedown dropdown-bottom dropdown-end'
              buttonClassName='btn btn-ghost h-8 min-h-8 w-8 p-0'
              toggleButton={<PiDotsThreeCircle role='none' size={iconSize18} />}
            >
              <ViewMenu />
            </Dropdown>
            <Dropdown
              label={_('Settings Menu')}
              className='exclude-title-bar-mousedown dropdown-bottom dropdown-end'
              buttonClassName='btn btn-ghost h-8 min-h-8 w-8 p-0'
              toggleButton={<MdOutlineMenu role='none' size={iconSize18} />}
            >
              <SettingsMenu
                onPullLibrary={onPullLibrary}
                onOpenCatalogManager={onOpenCatalogManager}
              />
            </Dropdown>
            {appService?.hasWindowBar && (
              <WindowButtons
                headerRef={headerRef}
                showMinimize={windowButtonVisible}
                showMaximize={windowButtonVisible}
                showClose={windowButtonVisible}
              />
            )}
          </div>
        )}
      </div>
    </div>
  );
};

export default LibraryHeader;
