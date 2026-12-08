// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { VirtuosoMockContext } from 'react-virtuoso';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Book } from '@/types/book';
import { createBookshelf } from '@/services/bookshelves/definitions';
import { useDirectTransferProgressStore } from '@/store/transferStore';
import { useSearchWorksStore } from '@/services/search/searchWorksStore';
import { getPinnedWorkKeys, setPinnedWorkKeys } from '@/services/search/pinnedWorks';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
}));

vi.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => (s: string) => s,
}));

vi.mock('@/context/EnvContext', () => ({
  useEnv: () => ({ appService: null }),
}));

vi.mock('@/context/AuthContext', () => ({
  useAuth: () => ({ user: null }),
}));

vi.mock('@/hooks/useResponsiveSize', () => ({
  useResponsiveSize: () => 15,
}));

vi.mock('@/store/settingsStore', () => ({
  useSettingsStore: () => ({
    settings: {
      librarySkeuomorphicCovers: false,
      libraryHideCovers: false,
    },
  }),
}));

vi.mock('@/app/library/hooks/useLibraryPagination', () => ({
  useLibraryPagination: () => vi.fn(),
}));

vi.mock('@/components/BookCover', () => ({
  default: ({ book }: { book: Book }) => <div data-testid={`cover-${book.hash}`}>{book.title}</div>,
  HideBookCoversContext: { Provider: ({ children }: { children: React.ReactNode }) => children },
  PlainPlaceholderCoversContext: {
    Provider: ({ children }: { children: React.ReactNode }) => children,
  },
}));

import BookItem from '@/app/library/components/BookItem';
import BookshelfStream, { type ShelfSection } from '@/app/library/components/BookshelfStream';

const makeBook = (hash: string, title: string): Book => ({
  hash,
  format: 'EPUB',
  title,
  author: 'Author',
  createdAt: 0,
  updatedAt: 0,
  uploadedAt: 100,
});

describe('BookItem atomic transfer progress isolation (A2)', () => {
  beforeEach(() => {
    useDirectTransferProgressStore.setState({ progressByHash: {} });
  });

  afterEach(() => {
    cleanup();
  });

  it('re-renders only the transferring card overlay without re-rendering BookItem siblings', () => {
    let b1Renders = 0;
    let b2Renders = 0;
    const TrackedBookItem = ({ book, onRender }: { book: Book; onRender: () => void }) => {
      onRender();
      return (
        <BookItem
          book={book}
          mode='grid'
          coverFit='crop'
          isSelectMode={false}
          bookSelected={false}
          handleBookUpload={vi.fn()}
          handleBookDownload={vi.fn()}
          showBookDetailsModal={vi.fn()}
          showTimeRemaining={false}
        />
      );
    };

    const book1 = makeBook('b1', 'Book One');
    const book2 = makeBook('b2', 'Book Two');
    render(
      <>
        <TrackedBookItem book={book1} onRender={() => b1Renders++} />
        <TrackedBookItem book={book2} onRender={() => b2Renders++} />
      </>,
    );
    expect(b1Renders).toBe(1);
    expect(b2Renders).toBe(1);

    act(() => {
      useDirectTransferProgressStore.getState().setBookProgress('b1', 42);
    });
    expect(screen.getByRole('progressbar').textContent).toBe('42%');
    // Neither BookItem parent wrapper re-rendered: only b1's atomic overlay/action updated.
    expect(b1Renders).toBe(1);
    expect(b2Renders).toBe(1);

    act(() => {
      useDirectTransferProgressStore.getState().clearBookProgress('b1');
    });
    expect(screen.queryByRole('progressbar')).toBeNull();
    expect(b1Renders).toBe(1);
    expect(b2Renders).toBe(1);
  });
});

describe('BookshelfStream viewport pinning without deferred rerank banner (A2 / Decision 4)', () => {
  beforeEach(() => {
    setPinnedWorkKeys([]);
    useSearchWorksStore.getState().setSearchActive(true);
  });

  afterEach(() => {
    useSearchWorksStore.getState().setSearchActive(false);
    setPinnedWorkKeys([]);
    cleanup();
  });

  it('pins hovered workKey while streaming search is active and clears on pointer out', () => {
    const sections: ShelfSection[] = [
      {
        definition: { ...createBookshelf('default', 'Search results'), layout: 'grid' },
        items: [makeBook('h1', 'Hovered Book')],
      },
    ];

    render(
      <VirtuosoMockContext.Provider value={{ viewportHeight: 600, itemHeight: 100 }}>
        <div style={{ width: 800, height: 600 }}>
          <BookshelfStream
            sections={sections}
            autoColumns={false}
            fixedColumns={3}
            renderItem={(item) => (
              <div data-testid='stream-card'>{'title' in item ? item.title : item.name}</div>
            )}
          />
        </div>
      </VirtuosoMockContext.Provider>,
    );

    const card = screen.getByTestId('stream-card');
    fireEvent.pointerOver(card, { bubbles: true });
    expect(getPinnedWorkKeys().has('h1')).toBe(true);

    fireEvent.pointerOut(card, { bubbles: true, relatedTarget: null });
    expect(getPinnedWorkKeys().has('h1')).toBe(false);
    expect(screen.queryByTestId('search-rerank-banner')).toBeNull();
  });
});
