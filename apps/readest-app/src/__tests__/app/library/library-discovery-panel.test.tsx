import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  ChipButton,
  ChipGroup,
  ChipSection,
  computeBalancedRows,
  SortMenu,
} from '@/components/browse';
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

  it('balances chip rows so no row (including the last row) ever collapses to a solitary orphan chip', () => {
    // 13 equal chips that naturally wrap [4, 4, 4, 1] -> [4, 4, 3, 2] without compacting
    const p13 = computeBalancedRows(Array(13).fill(78), 340, 6);
    expect(p13.rows.map((r) => r.length)).toEqual([4, 4, 3, 2]);
    expect(p13.compactRows).toEqual([false, false, false, false]);

    // 5 chips wrapping [4, 1] -> [3, 2]
    const p5 = computeBalancedRows(Array(5).fill(78), 340, 6);
    expect(p5.rows.map((r) => r.length)).toEqual([3, 2]);
    expect(p5.compactRows).toEqual([false, false]);

    // 4 chips wrapping [3, 1] -> [2, 2]
    const p4 = computeBalancedRows([104, 104, 104, 104], 340, 6);
    expect(p4.rows.map((r) => r.length)).toEqual([2, 2]);
    expect(p4.compactRows).toEqual([false, false]);

    // 6 chips wrapping [3, 2, 1] -> cascade borrow to [2, 2, 2]
    const p6 = computeBalancedRows([95, 95, 95, 130, 130, 120], 315, 6);
    expect(p6.rows.map((r) => r.length)).toEqual([2, 2, 2]);
    expect(p6.compactRows).toEqual([false, false, false]);

    // 3 wide chips wrapping [2, 1] -> fallback merge [3] with compact shrink (no orphan, no overflow)
    const p3Wide = computeBalancedRows([145, 145, 145], 310, 6);
    expect(p3Wide.rows.map((r) => r.length)).toEqual([3]);
    expect(p3Wide.compactRows).toEqual([true]);

    // 5 wide chips wrapping [2, 2, 1] -> [2, 3]
    const p5Wide = computeBalancedRows([145, 145, 145, 145, 145], 310, 6);
    expect(p5Wide.rows.map((r) => r.length)).toEqual([2, 3]);
    expect(p5Wide.compactRows).toEqual([false, true]);

    // 1 single chip stays [1]
    expect(computeBalancedRows([90], 340, 6).rows).toEqual([[0]]);

    // Exhaustive invariant check across 2..20 chips and 6 breakpoints
    for (const containerW of [310, 326, 350, 700, 1080, 1200]) {
      for (let count = 2; count <= 20; count++) {
        const widths = Array.from({ length: count }, (_, idx) => 56 + ((idx * 37) % 88));
        const plan = computeBalancedRows(widths, containerW, 6);
        const flat = plan.rows.flat();
        expect(flat).toEqual(Array.from({ length: count }, (_, i) => i));
        for (const row of plan.rows) {
          expect(row.length).toBeGreaterThanOrEqual(2);
        }
      }
    }
  });

  it('renders balanced [data-chip-row] containers in ChipGroup when container width is measurable', () => {
    const clientWidthSpy = vi
      .spyOn(HTMLElement.prototype, 'clientWidth', 'get')
      .mockReturnValue(340);
    const rectSpy = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: HTMLElement) {
        const w = this.tagName === 'BUTTON' ? 78 : 340;
        return {
          width: w,
          height: 32,
          top: 0,
          left: 0,
          right: w,
          bottom: 32,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        } as DOMRect;
      });

    try {
      const { container } = render(
        <ChipGroup aria-label='Demo'>
          <ChipButton label='A' />
          <ChipButton label='B' />
          <ChipButton label='C' />
          <ChipButton label='D' />
          <ChipButton label='E' />
        </ChipGroup>,
      );

      const rows = Array.from(container.querySelectorAll('[data-chip-row]'));
      expect(rows.map((r) => r.querySelectorAll('button').length)).toEqual([3, 2]);
    } finally {
      clientWidthSpy.mockRestore();
      rectSpy.mockRestore();
    }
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
