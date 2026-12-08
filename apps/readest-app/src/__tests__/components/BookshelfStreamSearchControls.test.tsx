// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Book } from '@/types/book';
import { createBookshelf } from '@/services/bookshelves/definitions';
import {
  SEARCH_PRECISION_STORAGE_KEY,
  useSearchWorksStore,
} from '@/services/search/searchWorksStore';

vi.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => (s: string) => s,
}));

vi.mock('@/app/library/hooks/useLibraryPagination', () => ({
  useLibraryPagination: () => vi.fn(),
}));

import BookshelfStream, { type ShelfSection } from '@/app/library/components/BookshelfStream';

const makeBook = (hash: string, title: string): Book => ({
  hash,
  format: 'EPUB',
  title,
  author: 'Author',
  createdAt: 0,
  updatedAt: 0,
});

const makeSections = (): ShelfSection[] => [
  {
    definition: { ...createBookshelf('default', 'Search results'), layout: 'grid' },
    items: [makeBook('b1', '三体')],
  },
];

describe('BookshelfStream search controls (precision toggle & zero scroll-freeze banner)', () => {
  beforeEach(() => {
    window.localStorage.clear();
    useSearchWorksStore.getState().setPrecisionSearch(true);
    useSearchWorksStore.getState().setSearchActive(false);
    useSearchWorksStore.getState().clearWorks();
  });

  afterEach(() => {
    cleanup();
  });

  it('hides search controls during normal bookshelf browsing and scaled previews', () => {
    const { rerender } = render(
      <div style={{ width: 800, height: 600 }}>
        <BookshelfStream
          sections={makeSections()}
          autoColumns={false}
          fixedColumns={3}
          renderItem={(item) => <div>{'title' in item ? item.title : item.name}</div>}
        />
      </div>,
    );

    expect(screen.queryByTestId('bookshelf-search-controls')).toBeNull();
    expect(screen.queryByTestId('search-precision-toggle')).toBeNull();

    // Even if a search is active in the background, BookshelvesDialog scaled preview (scale=0.5) hides controls
    act(() => {
      useSearchWorksStore.getState().setSearchActive(true);
    });
    rerender(
      <div style={{ width: 800, height: 600 }}>
        <BookshelfStream
          scale={0.5}
          sections={makeSections()}
          autoColumns={false}
          fixedColumns={3}
          renderItem={(item) => <div>{'title' in item ? item.title : item.name}</div>}
        />
      </div>,
    );
    expect(screen.queryByTestId('bookshelf-search-controls')).toBeNull();
  });

  it('renders Precision toggle pill when search is active, persists bookroom:searchPrecision, and never shows a deferred rerank banner', () => {
    act(() => {
      useSearchWorksStore.getState().setSearchActive(true);
    });

    render(
      <div style={{ width: 800, height: 600 }}>
        <BookshelfStream
          sections={makeSections()}
          autoColumns={false}
          fixedColumns={3}
          renderItem={(item) => <div>{'title' in item ? item.title : item.name}</div>}
        />
      </div>,
    );

    const toggle = screen.getByTestId('search-precision-toggle');
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    expect(toggle.textContent).toContain('Precision');

    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    expect(useSearchWorksStore.getState().precisionSearch).toBe(false);
    expect(window.localStorage.getItem(SEARCH_PRECISION_STORAGE_KEY)).toBe('false');

    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    expect(window.localStorage.getItem(SEARCH_PRECISION_STORAGE_KEY)).toBe('true');

    // Product Decision 4: real-time auto-rerank never freezes scroll or renders a pending-rerank banner
    expect(screen.queryByTestId('search-rerank-banner')).toBeNull();
    expect('pendingRerankCount' in useSearchWorksStore.getState()).toBe(false);
    expect('scrollerScrolledDeep' in useSearchWorksStore.getState()).toBe(false);
  });
});
