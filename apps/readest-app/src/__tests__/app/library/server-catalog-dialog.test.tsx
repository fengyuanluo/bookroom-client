// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Book } from '@/types/book';
import { useLibraryStore } from '@/store/libraryStore';
import BookRoomCatalogBrowser from '@/app/opds/components/BookRoomCatalogBrowser';

const h = vi.hoisted(() => ({
  listLibraryBooks: vi.fn(),
  push: vi.fn(),
  back: vi.fn(),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: h.push, replace: vi.fn(), back: h.back }),
  useSearchParams: () => new URLSearchParams('protocol=bookroom&source=primary'),
}));

vi.mock('@/context/EnvContext', () => ({
  useEnv: () => ({ envConfig: { getAppService: async () => null }, appService: null }),
}));

vi.mock('@/hooks/useTheme', () => ({ useTheme: () => {} }));
vi.mock('@/hooks/useLibrary', () => ({ useLibrary: () => ({ libraryLoaded: true }) }));
vi.mock('@/hooks/useTransferQueue', () => ({ useTransferQueue: () => {} }));
vi.mock('@/app/library/hooks/useLibraryFileSync', () => ({ useLibraryFileSync: () => {} }));
vi.mock('@/hooks/useTrafficLight', () => ({
  useTrafficLight: () => ({ isTrafficLightVisible: false }),
}));
vi.mock('@/components/WindowButtons', () => ({ default: () => null }));
vi.mock('@/store/themeStore', () => ({
  useThemeStore: () => ({ safeAreaInsets: null, isRoundedWindow: false, isIPhoneDuo: false }),
}));
vi.mock('@/app/library/hooks/useBookTransferActions', () => ({
  useBookTransferActions: () => ({ handleBookUpload: vi.fn(), handleBookDownload: vi.fn() }),
}));
vi.mock('@/app/library/hooks/useOpenBook', () => ({
  useOpenBook: () => ({ openBook: vi.fn() }),
}));

vi.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => (key: string, options?: Record<string, string | number>) => {
    if (!options) return key;
    return key.replace(/{{(\w+)}}/g, (_match, name) => String(options[name] ?? ''));
  },
}));

vi.mock('@/components/BookCover', () => ({
  default: ({ book }: { book: Book }) => <div data-testid={`cover-${book.hash}`}>{book.title}</div>,
}));

vi.mock('@/services/bookroom/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/bookroom/api')>();
  return {
    ...actual,
    listLibraryBooks: (...args: unknown[]) => h.listLibraryBooks(...args),
  };
});

const makeItem = (hash: string, overrides: Record<string, unknown> = {}) => ({
  hash,
  format: 'EPUB',
  size: 1024 * 512,
  title: `Book ${hash}`,
  authors: ['Author Name'],
  tags: [],
  hasCover: true,
  addedAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
  ...overrides,
});

beforeEach(() => {
  h.listLibraryBooks.mockReset();
  useLibraryStore.getState().setLibrary([]);
});

afterEach(() => {
  cleanup();
});

describe('BookRoomCatalogBrowser', () => {
  it('loads paginated server books, hides unsupported CBR, shows live shelf badges, and loads more via cursor', async () => {
    useLibraryStore.getState().setLibrary([
      {
        hash: 'b1',
        format: 'EPUB',
        title: 'Book b1',
        author: 'Author Name',
        remote: 'bookroom',
        groupName: 'SciFi/Classics',
        groupId: '1234567',
        createdAt: 1,
        updatedAt: 1,
      } as Book,
    ]);
    h.listLibraryBooks
      .mockResolvedValueOnce({
        items: [makeItem('b1'), makeItem('cbr-1', { format: 'CBR' })],
        total: 3,
        nextCursor: 'cursor-2',
      })
      .mockResolvedValueOnce({
        items: [makeItem('b2')],
        total: 3,
        nextCursor: undefined,
      });

    const onAddToShelf = vi.fn();
    const onOpenBook = vi.fn();
    const onClose = vi.fn();

    render(
      <BookRoomCatalogBrowser
        onClose={onClose}
        onAddToShelf={onAddToShelf}
        onOpenBook={onOpenBook}
      />,
    );

    await waitFor(() => expect(screen.getByText('SciFi/Classics')).toBeTruthy());
    // CBR is filtered out per ADR 0012.
    expect(screen.queryByTestId('cover-cbr-1')).toBeNull();
    // Already-shelved book offers "Change Shelf".
    fireEvent.click(screen.getByRole('button', { name: 'Change Shelf' }));
    expect(onAddToShelf).toHaveBeenCalledWith(expect.objectContaining({ hash: 'b1' }));

    // Load more appends page 2 using cursor-2.
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await waitFor(() => expect(screen.getByTestId('cover-b2')).toBeTruthy());
    expect(h.listLibraryBooks).toHaveBeenLastCalledWith(
      expect.objectContaining({ cursor: 'cursor-2' }),
    );

    // Clicking "Add to Shelf" on unshelved b2 passes synthetic server book.
    fireEvent.click(screen.getByRole('button', { name: 'Add to Shelf' }));
    expect(onAddToShelf).toHaveBeenLastCalledWith(expect.objectContaining({ hash: 'b2' }));

    // Clicking Read closes dialog and opens book.
    const readButtons = screen.getAllByRole('button', { name: 'Read' });
    fireEvent.click(readButtons[1]!);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onOpenBook).toHaveBeenCalledWith(expect.objectContaining({ hash: 'b2' }));
  });

  it('recovers from network errors via Retry and switches sort via single SortMenu', async () => {
    h.listLibraryBooks
      .mockRejectedValueOnce(new Error('Server unreachable'))
      .mockResolvedValueOnce({ items: [makeItem('b1')], total: 1 })
      .mockResolvedValueOnce({ items: [makeItem('p1', { title: 'Alpha Book' })], total: 1 });

    render(
      <BookRoomCatalogBrowser onClose={vi.fn()} onAddToShelf={vi.fn()} onOpenBook={vi.fn()} />,
    );

    await waitFor(() => expect(screen.getByText('Server unreachable')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.getByTestId('cover-b1')).toBeTruthy());

    fireEvent.click(screen.getByRole('button', { name: 'Sort by' }));
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Title' }));
    await waitFor(() => expect(screen.getByTestId('cover-p1')).toBeTruthy());
    expect(h.listLibraryBooks).toHaveBeenLastCalledWith(
      expect.objectContaining({ sort: 'title', order: 'asc' }),
    );
  });

  it('automatically loads the next page when the bottom sentinel intersects', async () => {
    const observeCallbacks: IntersectionObserverCallback[] = [];
    const disconnect = vi.fn();
    class MockIntersectionObserver {
      constructor(cb: IntersectionObserverCallback) {
        observeCallbacks.push(cb);
      }
      observe() {}
      disconnect() {
        disconnect();
      }
      unobserve() {}
      takeRecords() {
        return [];
      }
    }
    vi.stubGlobal('IntersectionObserver', MockIntersectionObserver);

    try {
      h.listLibraryBooks
        .mockResolvedValueOnce({
          items: [makeItem('b1')],
          total: 2,
          nextCursor: 'cursor-next',
        })
        .mockResolvedValueOnce({
          items: [makeItem('b2')],
          total: 2,
          nextCursor: undefined,
        });

      render(
        <BookRoomCatalogBrowser onClose={vi.fn()} onAddToShelf={vi.fn()} onOpenBook={vi.fn()} />,
      );

      await waitFor(() => expect(screen.getByTestId('cover-b1')).toBeTruthy());
      await waitFor(() => expect(observeCallbacks.length).toBeGreaterThan(0));

      observeCallbacks[observeCallbacks.length - 1]!(
        [{ isIntersecting: true } as IntersectionObserverEntry],
        {} as IntersectionObserver,
      );

      await waitFor(() => expect(screen.getByTestId('cover-b2')).toBeTruthy());
      expect(h.listLibraryBooks).toHaveBeenLastCalledWith(
        expect.objectContaining({ cursor: 'cursor-next' }),
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
