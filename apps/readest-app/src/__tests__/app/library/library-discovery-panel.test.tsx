import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ChipButton, ChipGroup, ChipSection, SortMenu } from '@/components/browse';
import LibraryDiscoveryPanel, {
  computeLibraryCategories,
  computeLibraryTags,
  filterLibraryBooksByFacets,
  LIBRARY_CATEGORIES_COLLAPSE_KEY,
  LIBRARY_TAGS_COLLAPSE_KEY,
  UNCATEGORIZED_CATEGORY_ID,
} from '@/app/library/components/LibraryDiscoveryPanel';
import type { Book } from '@/types/book';
import { LibrarySortByType } from '@/types/settings';

vi.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => (key: string, options?: Record<string, string | number>) => {
    if (!options) return key;
    return key.replace(/\{\{(\w+)\}\}/g, (_match, name) => String(options[name] ?? ''));
  },
}));

const makeBook = (hash: string, overrides: Partial<Book> = {}): Book =>
  ({
    hash,
    format: 'EPUB',
    title: `Book ${hash}`,
    author: 'Author A',
    remote: 'bookroom',
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  }) as Book;

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  cleanup();
});

describe('Browse primitives (ChipSection, ChipGroup, SortMenu)', () => {
  it('persists ChipSection collapse state in localStorage across remounts', () => {
    const key = 'test:collapse:demo';
    const { unmount } = render(
      <ChipSection title='Categories' count={2} storageKey={key}>
        <ChipGroup>
          <ChipButton label='SciFi' count={5} />
          <ChipButton label='Fantasy' count={3} />
        </ChipGroup>
      </ChipSection>,
    );

    const toggle = screen.getByRole('button', { name: /Categories/ });
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByRole('button', { name: /SciFi/ })).toBeTruthy();

    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('button', { name: /SciFi/ })).toBeNull();
    expect(localStorage.getItem(key)).toBe('1');

    unmount();

    render(
      <ChipSection title='Categories' count={2} storageKey={key}>
        <ChipGroup>
          <ChipButton label='SciFi' count={5} />
        </ChipGroup>
      </ChipSection>,
    );
    expect(screen.getByRole('button', { name: /Categories/ }).getAttribute('aria-expanded')).toBe(
      'false',
    );
    expect(screen.queryByRole('button', { name: /SciFi/ })).toBeNull();
  });

  it('enforces mobile >=2 chips per row max-width constraint on ChipButton', () => {
    render(
      <ChipGroup>
        <ChipButton label='A very long category label that must truncate cleanly' count={12} />
      </ChipGroup>,
    );
    const chip = screen.getByRole('button', { name: /A very long category label/ });
    expect(chip.className).toContain('inline-flex');
    expect(chip.className).toContain('max-w-[calc(50%-0.375rem)]');
    expect(chip.className).toContain('min-h-8');
  });

  it('renders a single SortMenu trigger that switches sort field and toggles direction', () => {
    const onChange = vi.fn();
    render(
      <SortMenu
        options={[
          { id: 'updated', label: 'Recently Read', defaultAscending: false },
          { id: 'title', label: 'Title', defaultAscending: true },
        ]}
        value='updated'
        ascending={false}
        onChange={onChange}
      />,
    );

    const trigger = screen.getByRole('button', { name: 'Sort by' });
    expect(trigger.textContent).toContain('Recently Read');
    expect(trigger.textContent).toContain('↓');

    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Title' }));
    expect(onChange).toHaveBeenLastCalledWith('title', true);

    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Ascending' }));
    expect(onChange).toHaveBeenLastCalledWith('updated', true);
  });
});

describe('LibraryDiscoveryPanel facet helpers & interaction', () => {
  const sampleBooks: Book[] = [
    makeBook('b1', { groupName: '仙侠', tags: ['完结', '长篇'] }),
    makeBook('b2', { groupName: '仙侠', tags: ['连载'] }),
    makeBook('b3', { groupName: '玄幻', tags: ['完结'] }),
    makeBook('b4', {
      groupName: '',
      metadata: { title: 'b4', author: 'A', language: 'zh', subject: ['历史'] },
    }),
  ];

  it('computes real categories and tags with counts and merges server facets', () => {
    const cats = computeLibraryCategories(
      sampleBooks,
      [{ path: '科幻', name: '科幻', depth: 0, count: 8, totalCount: 8 }],
      'Uncategorized',
    );
    expect(cats.map((c) => [c.id, c.count])).toEqual([
      ['科幻', 8],
      ['仙侠', 2],
      ['玄幻', 1],
      [UNCATEGORIZED_CATEGORY_ID, 1],
    ]);

    const tags = computeLibraryTags(sampleBooks, [{ name: '经典', count: 10 }]);
    expect(tags.slice(0, 2).map((t) => [t.id, t.count])).toEqual([
      ['经典', 10],
      ['完结', 2],
    ]);
    expect(
      tags
        .slice(2)
        .map((t) => [t.id, t.count])
        .sort((a, b) => String(a[0]).localeCompare(String(b[0]), 'en')),
    ).toEqual(
      [
        ['历史', 1],
        ['连载', 1],
        ['长篇', 1],
      ].sort((a, b) => String(a[0]).localeCompare(String(b[0]), 'en')),
    );
  });

  it('filters books with Category AND Tag semantics', () => {
    expect(filterLibraryBooksByFacets(sampleBooks, '仙侠', null).map((b) => b.hash)).toEqual([
      'b1',
      'b2',
    ]);
    expect(filterLibraryBooksByFacets(sampleBooks, '仙侠', '完结').map((b) => b.hash)).toEqual([
      'b1',
    ]);
    expect(
      filterLibraryBooksByFacets(sampleBooks, UNCATEGORIZED_CATEGORY_ID, null).map((b) => b.hash),
    ).toEqual(['b4']);
  });

  it('shows discovery bubbles only by default, and shows gallery toolbar + single SortMenu after selecting a bubble', () => {
    const onSelectCategory = vi.fn();
    const onSelectTag = vi.fn();
    const onClearFilters = vi.fn();
    const onChangeSort = vi.fn();

    const { rerender } = render(
      <LibraryDiscoveryPanel
        books={sampleBooks}
        selectedCategory={null}
        selectedTag={null}
        showAllBooks={false}
        sortBy={LibrarySortByType.Updated}
        sortAscending={false}
        onSelectCategory={onSelectCategory}
        onSelectTag={onSelectTag}
        onShowAllBooks={vi.fn()}
        onClearFilters={onClearFilters}
        onChangeSort={onChangeSort}
      />,
    );

    // Discovery view has collapsible Categories & Tags sections, no sort toolbar yet
    expect(screen.getByTestId('library-discovery-view')).toBeTruthy();
    expect(screen.queryByTestId('library-filtered-toolbar')).toBeNull();

    const catSection = screen.getByTestId('library-categories-section');
    const tagSection = screen.getByTestId('library-tags-section');
    fireEvent.click(within(catSection).getByTestId('category-chip-仙侠'));
    expect(onSelectCategory).toHaveBeenCalledWith('仙侠');

    // Collapse tags section and verify persistence
    fireEvent.click(within(tagSection).getByRole('button', { name: /Tags/ }));
    expect(localStorage.getItem(LIBRARY_TAGS_COLLAPSE_KEY)).toBe('1');
    expect(localStorage.getItem(LIBRARY_CATEGORIES_COLLAPSE_KEY)).toBeNull();

    // Re-render with Category + Tag selected (AND filter)
    rerender(
      <LibraryDiscoveryPanel
        books={sampleBooks}
        selectedCategory='仙侠'
        selectedTag='完结'
        showAllBooks={false}
        galleryCount={1}
        sortBy={LibrarySortByType.Updated}
        sortAscending={false}
        onSelectCategory={onSelectCategory}
        onSelectTag={onSelectTag}
        onShowAllBooks={vi.fn()}
        onClearFilters={onClearFilters}
        onChangeSort={onChangeSort}
      />,
    );

    expect(screen.getByTestId('library-filtered-toolbar')).toBeTruthy();
    expect(screen.getByText('1 book(s)')).toBeTruthy();
    expect(screen.getByRole('button', { name: /Back to Categories/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Clear filters' })).toBeTruthy();

    // Single Sort button opens dropdown with all 6 required sort criteria
    fireEvent.click(screen.getByRole('button', { name: 'Sort by' }));
    expect(screen.getByRole('menuitemradio', { name: 'Recently Read' })).toBeTruthy();
    expect(screen.getByRole('menuitemradio', { name: 'Date Added' })).toBeTruthy();
    expect(screen.getByRole('menuitemradio', { name: 'Title' })).toBeTruthy();
    expect(screen.getByRole('menuitemradio', { name: 'Author' })).toBeTruthy();
    expect(screen.getByRole('menuitemradio', { name: 'Size' })).toBeTruthy();
    expect(screen.getByRole('menuitemradio', { name: 'Progress Read' })).toBeTruthy();

    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Size' }));
    expect(onChangeSort).toHaveBeenCalledWith(LibrarySortByType.Size, false);
  });
});
