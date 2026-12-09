'use client';

import clsx from 'clsx';
import React, { useMemo, useState } from 'react';
import { IoChevronBack } from 'react-icons/io5';
import { MdClose, MdFilterList } from 'react-icons/md';
import { PiBooks } from 'react-icons/pi';

import {
  ChipButton,
  ChipGroup,
  ChipSection,
  SortMenu,
  type SortMenuOption,
} from '@/components/browse';
import { useTranslation } from '@/hooks/useTranslation';
import type { ServerShelf, ServerTag } from '@/services/bookroom/api';
import type { Book } from '@/types/book';
import { LibrarySortByType } from '@/types/settings';

export const UNCATEGORIZED_CATEGORY_ID = '__uncategorized__';
export const LIBRARY_CATEGORIES_COLLAPSE_KEY = 'bookroom:library:collapse:categories';
export const LIBRARY_TAGS_COLLAPSE_KEY = 'bookroom:library:collapse:tags';

export interface LibraryFacetItem {
  id: string;
  label: string;
  count: number;
  isUncategorized?: boolean;
}

export function extractBookTags(book: Book): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const addTag = (raw: unknown) => {
    if (typeof raw !== 'string') return;
    const trimmed = raw.trim();
    if (!trimmed) return;
    const key = trimmed.toLocaleLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(trimmed);
  };
  if (Array.isArray(book.tags)) {
    for (const t of book.tags) addTag(t);
  }
  const subject = book.metadata?.subject;
  if (Array.isArray(subject)) {
    for (const s of subject) addTag(s);
  } else if (typeof subject === 'string') {
    for (const part of subject.split(/[,;，；]/)) addTag(part);
  }
  return out;
}

export function computeLibraryCategories(
  books: Book[],
  serverShelves: ServerShelf[] | undefined,
  uncategorizedLabel: string,
): LibraryFacetItem[] {
  const counts = new Map<string, number>();
  let uncategorizedCount = 0;

  for (const book of books) {
    const shelf = book.groupName?.trim();
    if (!shelf) {
      uncategorizedCount += 1;
      continue;
    }
    counts.set(shelf, (counts.get(shelf) ?? 0) + 1);
  }

  if (serverShelves) {
    for (const sh of serverShelves) {
      const path = sh.path?.trim();
      if (!path) continue;
      const localCount = counts.get(path) ?? 0;
      const serverCount = typeof sh.totalCount === 'number' ? sh.totalCount : sh.count;
      counts.set(path, Math.max(localCount, serverCount ?? 0));
    }
  }

  const named: LibraryFacetItem[] = Array.from(counts.entries())
    .map(([path, count]) => ({ id: path, label: path, count }))
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));

  if (uncategorizedCount > 0) {
    named.push({
      id: UNCATEGORIZED_CATEGORY_ID,
      label: uncategorizedLabel,
      count: uncategorizedCount,
      isUncategorized: true,
    });
  }

  return named;
}

export function computeLibraryTags(
  books: Book[],
  serverTags: ServerTag[] | undefined,
): LibraryFacetItem[] {
  const counts = new Map<string, { label: string; count: number }>();

  for (const book of books) {
    for (const tag of extractBookTags(book)) {
      const key = tag.toLocaleLowerCase();
      const prev = counts.get(key);
      if (prev) {
        prev.count += 1;
      } else {
        counts.set(key, { label: tag, count: 1 });
      }
    }
  }

  if (serverTags) {
    for (const st of serverTags) {
      const name = st.name?.trim();
      if (!name) continue;
      const key = name.toLocaleLowerCase();
      const prev = counts.get(key);
      if (prev) {
        prev.count = Math.max(prev.count, st.count ?? 0);
      } else {
        counts.set(key, { label: name, count: st.count ?? 0 });
      }
    }
  }

  return Array.from(counts.values())
    .map(({ label, count }) => ({ id: label, label, count }))
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
}

export function filterLibraryBooksByFacets(
  books: Book[],
  selectedCategory: string | null,
  selectedTag: string | null,
): Book[] {
  const normalizedTag = selectedTag?.trim().toLocaleLowerCase() ?? null;
  return books.filter((book) => {
    if (selectedCategory !== null) {
      const shelf = book.groupName?.trim() ?? '';
      if (selectedCategory === UNCATEGORIZED_CATEGORY_ID) {
        if (shelf !== '') return false;
      } else if (shelf !== selectedCategory && !shelf.startsWith(`${selectedCategory}/`)) {
        return false;
      }
    }
    if (normalizedTag) {
      const tags = extractBookTags(book);
      if (!tags.some((t) => t.toLocaleLowerCase() === normalizedTag)) {
        return false;
      }
    }
    return true;
  });
}

export function getLibrarySortOptions(
  _: (key: string) => string,
): ReadonlyArray<SortMenuOption<LibrarySortByType>> {
  return [
    { id: LibrarySortByType.Updated, label: _('Recently Read'), defaultAscending: false },
    { id: LibrarySortByType.Created, label: _('Date Added'), defaultAscending: false },
    { id: LibrarySortByType.Title, label: _('Title'), defaultAscending: true },
    { id: LibrarySortByType.Author, label: _('Author'), defaultAscending: true },
    { id: LibrarySortByType.Size, label: _('Size'), defaultAscending: false },
    { id: LibrarySortByType.Progress, label: _('Progress Read'), defaultAscending: false },
  ];
}

export interface HomeBooksToolbarProps {
  bookCount: number;
  sortBy: LibrarySortByType;
  sortAscending: boolean;
  onChangeSort: (sortBy: LibrarySortByType, ascending: boolean) => void;
}

/**
 * Compact Home (`/`) books-wall bar: title + book count on the left, single SortMenu on the right.
 * Intentionally renders ZERO category/tag chip walls (chips live exclusively on `/library`).
 */
export const HomeBooksToolbar: React.FC<HomeBooksToolbarProps> = ({
  bookCount,
  sortBy,
  sortAscending,
  onChangeSort,
}) => {
  const _ = useTranslation();
  const sortOptions = useMemo(() => getLibrarySortOptions(_), [_]);
  const activeSortKey: LibrarySortByType =
    sortOptions.find((o) => o.id === sortBy)?.id ?? LibrarySortByType.Updated;

  return (
    <div
      data-testid='home-books-toolbar'
      className='border-base-300/60 bg-base-200/40 shrink-0 border-b px-3 py-2 sm:px-6 sm:py-2.5'
    >
      <div className='mx-auto flex w-full max-w-6xl items-center justify-between gap-2'>
        <div className='flex min-w-0 items-center gap-2'>
          <h1 className='text-base-content truncate text-sm font-semibold sm:text-base'>
            {_('Home')}
          </h1>
          <span className='badge badge-ghost badge-sm text-base-content/65 shrink-0 font-medium tabular-nums'>
            {_('{{count}} book(s)', { count: bookCount })}
          </span>
        </div>
        <SortMenu
          options={sortOptions}
          value={activeSortKey}
          ascending={sortAscending}
          onChange={onChangeSort}
          ariaLabel={_('Sort by')}
        />
      </div>
    </div>
  );
};

export interface LibraryDiscoveryPanelProps {
  books: Book[];
  serverShelves?: ServerShelf[];
  serverTags?: ServerTag[];
  selectedCategory: string | null;
  selectedTag: string | null;
  showAllBooks: boolean;
  galleryCount?: number;
  loadingServerBooks?: boolean;
  sortBy: LibrarySortByType;
  sortAscending: boolean;
  onSelectCategory: (category: string | null) => void;
  onSelectTag: (tag: string | null) => void;
  onShowAllBooks: (show: boolean) => void;
  onClearFilters: () => void;
  onChangeSort: (sortBy: LibrarySortByType, ascending: boolean) => void;
  onOpenOnlineLibrary?: () => void;
}

const LibraryDiscoveryPanel: React.FC<LibraryDiscoveryPanelProps> = ({
  books,
  serverShelves,
  serverTags,
  selectedCategory,
  selectedTag,
  showAllBooks,
  galleryCount,
  loadingServerBooks = false,
  sortBy,
  sortAscending,
  onSelectCategory,
  onSelectTag,
  onShowAllBooks,
  onClearFilters,
  onChangeSort,
  onOpenOnlineLibrary,
}) => {
  const _ = useTranslation();
  const [showGalleryFilters, setShowGalleryFilters] = useState(false);

  const categories = useMemo(
    () => computeLibraryCategories(books, serverShelves, _('Uncategorized')),
    [books, serverShelves, _],
  );

  const tags = useMemo(() => computeLibraryTags(books, serverTags), [books, serverTags]);

  const sortOptions = useMemo<ReadonlyArray<SortMenuOption<LibrarySortByType>>>(
    () => getLibrarySortOptions(_),
    [_],
  );

  const activeSortKey: LibrarySortByType =
    sortOptions.find((o) => o.id === sortBy)?.id ?? LibrarySortByType.Updated;

  const isGalleryActive = selectedCategory !== null || selectedTag !== null || showAllBooks;
  const activeCategoryLabel =
    selectedCategory === UNCATEGORIZED_CATEGORY_ID ? _('Uncategorized') : selectedCategory;

  const sections = (
    <div className='flex w-full min-w-0 flex-col gap-2.5 sm:gap-3'>
      <ChipSection
        title={_('Categories')}
        count={categories.length}
        storageKey={LIBRARY_CATEGORIES_COLLAPSE_KEY}
        data-testid='library-categories-section'
        headerActions={
          books.length > 0 && !showAllBooks ? (
            <button
              type='button'
              onClick={() => onShowAllBooks(true)}
              className='btn btn-ghost btn-xs text-primary h-7 min-h-7 rounded-full px-2.5 text-xs font-medium'
            >
              {_('All Books')} ({books.length})
            </button>
          ) : undefined
        }
      >
        {categories.length > 0 ? (
          <ChipGroup aria-label={_('Categories')}>
            {categories.map((cat) => {
              const isSelected = selectedCategory === cat.id;
              return (
                <ChipButton
                  key={cat.id}
                  label={cat.label}
                  count={cat.count}
                  selected={isSelected}
                  onClick={() => onSelectCategory(isSelected ? null : cat.id)}
                  data-testid={`category-chip-${cat.id}`}
                />
              );
            })}
          </ChipGroup>
        ) : (
          <p className='text-base-content/55 py-1 text-xs'>{_('No categories yet')}</p>
        )}
      </ChipSection>

      <ChipSection
        title={_('Tags')}
        count={tags.length}
        storageKey={LIBRARY_TAGS_COLLAPSE_KEY}
        data-testid='library-tags-section'
      >
        {tags.length > 0 ? (
          <ChipGroup aria-label={_('Tags')}>
            {tags.map((tag) => {
              const isSelected = selectedTag === tag.id;
              return (
                <ChipButton
                  key={tag.id}
                  label={tag.label}
                  count={tag.count}
                  selected={isSelected}
                  onClick={() => onSelectTag(isSelected ? null : tag.id)}
                  data-testid={`tag-chip-${tag.id}`}
                />
              );
            })}
          </ChipGroup>
        ) : (
          <p className='text-base-content/55 py-1 text-xs'>{_('No tags yet')}</p>
        )}
      </ChipSection>
    </div>
  );

  if (!isGalleryActive) {
    return (
      <div
        data-testid='library-discovery-view'
        className='min-h-0 flex-1 overflow-y-auto px-3 py-3 sm:px-6 sm:py-4'
      >
        <div className='mx-auto flex w-full max-w-6xl flex-col gap-4'>
          {sections}

          <div className='text-base-content/60 flex flex-col items-center justify-center gap-2.5 px-4 py-6 text-center'>
            <PiBooks aria-hidden='true' className='text-base-content/35 h-8 w-8' />
            <p className='max-w-md text-xs sm:text-sm'>
              {_('Select a category or tag above to view books, or search from the top bar.')}
            </p>
            <div className='flex flex-wrap items-center justify-center gap-2'>
              {books.length > 0 && (
                <button
                  type='button'
                  onClick={() => onShowAllBooks(true)}
                  className='btn btn-outline btn-sm eink-bordered h-8 min-h-8 rounded-full px-3.5 text-xs font-medium'
                >
                  {_('Browse All Books')} ({books.length})
                </button>
              )}
              {onOpenOnlineLibrary && (
                <button
                  type='button'
                  onClick={onOpenOnlineLibrary}
                  className='btn btn-ghost btn-sm text-primary h-8 min-h-8 rounded-full px-3.5 text-xs font-medium'
                >
                  {_('Online Library')}
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    );
  }

  const activeFilterCount = (selectedCategory !== null ? 1 : 0) + (selectedTag !== null ? 1 : 0);

  return (
    <div
      data-testid='library-filtered-toolbar'
      className='border-base-300/70 bg-base-200/40 shrink-0 border-b px-3 py-2 sm:px-6 sm:py-2.5'
    >
      <div className='mx-auto flex w-full max-w-6xl flex-col gap-2'>
        <div className='flex flex-wrap items-center justify-between gap-2'>
          <div className='flex min-w-0 flex-1 flex-wrap items-center gap-1.5'>
            <button
              type='button'
              onClick={() => {
                setShowGalleryFilters(false);
                onClearFilters();
              }}
              className={clsx(
                'eink-bordered border-base-300 bg-base-100 hover:bg-base-200/80 text-base-content',
                'inline-flex h-8 min-h-8 shrink-0 items-center gap-1 rounded-full border px-2.5 text-xs font-medium transition-colors',
                'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50',
              )}
            >
              <IoChevronBack aria-hidden='true' className='h-3.5 w-3.5 shrink-0' />
              <span>{_('Back to Categories')}</span>
            </button>

            {activeCategoryLabel && (
              <button
                type='button'
                onClick={() => onSelectCategory(null)}
                title={activeCategoryLabel}
                className='border-primary/40 bg-primary/10 text-primary inline-flex h-7 min-h-7 max-w-44 items-center gap-1 rounded-full border px-2.5 text-xs font-medium'
              >
                <span className='truncate'>
                  {_('Category')}: {activeCategoryLabel}
                </span>
                <MdClose aria-hidden='true' className='h-3.5 w-3.5 shrink-0' />
              </button>
            )}

            {selectedTag && (
              <button
                type='button'
                onClick={() => onSelectTag(null)}
                title={selectedTag}
                className='border-primary/40 bg-primary/10 text-primary inline-flex h-7 min-h-7 max-w-44 items-center gap-1 rounded-full border px-2.5 text-xs font-medium'
              >
                <span className='truncate'>
                  {_('Tag')}: {selectedTag}
                </span>
                <MdClose aria-hidden='true' className='h-3.5 w-3.5 shrink-0' />
              </button>
            )}

            {showAllBooks && activeFilterCount === 0 && (
              <span className='badge badge-ghost h-7 rounded-full px-2.5 text-xs font-medium'>
                {_('All Books')}
              </span>
            )}

            {activeFilterCount > 1 && (
              <button
                type='button'
                onClick={onClearFilters}
                className='btn btn-ghost btn-xs text-base-content/70 h-7 min-h-7 rounded-full px-2 text-xs'
              >
                {_('Clear filters')}
              </button>
            )}

            <button
              type='button'
              aria-expanded={showGalleryFilters}
              onClick={() => setShowGalleryFilters((prev) => !prev)}
              className={clsx(
                'inline-flex h-7 min-h-7 shrink-0 items-center gap-1 rounded-full border px-2.5 text-xs font-medium transition-colors',
                showGalleryFilters
                  ? 'border-primary bg-primary/10 text-primary'
                  : 'eink-bordered border-base-300 bg-base-100 hover:bg-base-200/80 text-base-content/80',
              )}
            >
              <MdFilterList aria-hidden='true' className='h-3.5 w-3.5 shrink-0' />
              <span>{_('Filters')}</span>
            </button>

            <span className='text-base-content/65 ms-0.5 text-xs tabular-nums'>
              {loadingServerBooks ? (
                <span className='inline-flex items-center gap-1'>
                  <span className='loading loading-spinner loading-xs' aria-hidden='true' />
                  <span>{_('Loading…')}</span>
                </span>
              ) : (
                _('{{count}} book(s)', { count: galleryCount ?? 0 })
              )}
            </span>
          </div>

          <SortMenu
            options={sortOptions}
            value={activeSortKey}
            ascending={sortAscending}
            onChange={onChangeSort}
            ariaLabel={_('Sort by')}
          />
        </div>

        {showGalleryFilters && (
          <div className='max-h-[34dvh] overflow-y-auto pt-1 pe-0.5'>{sections}</div>
        )}
      </div>
    </div>
  );
};

export default LibraryDiscoveryPanel;
