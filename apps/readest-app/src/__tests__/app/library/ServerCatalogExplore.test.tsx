// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import BookRoomCatalogBrowser from '@/app/opds/components/BookRoomCatalogBrowser';
import { isExternalSearchBook } from '@/services/search/types';
import { useLibraryStore } from '@/store/libraryStore';
import { useSearchSourceStore } from '@/store/searchSourceStore';
import type { Book } from '@/types/book';
import type { SearchSource } from '@/types/searchSource';

const h = vi.hoisted(() => ({
  user: { id: 'u1', username: 'reader', isAdmin: false, createdAt: '' } as {
    id: string;
    username: string;
    isAdmin: boolean;
    createdAt: string;
  } | null,
  searchParams: new URLSearchParams('protocol=bookroom'),
  getExploreCatalog: vi.fn(),
  getExploreKinds: vi.fn(),
  runExploreAction: vi.fn(),
  listExploreBooks: vi.fn(),
  listLibraryBooks: vi.fn(),
  listServerShelves: vi.fn(),
  listServerTags: vi.fn(),
  listExternalBooks: vi.fn(),
  listExternalSubSources: vi.fn(),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }),
  useSearchParams: () => h.searchParams,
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
    return key.replace(/\{\{(\w+)\}\}/g, (_match, name) => String(options[name] ?? ''));
  },
}));

vi.mock('@/context/AuthContext', () => ({
  useOptionalAuth: () => (h.user ? { user: h.user } : null),
}));

vi.mock('@/components/BookCover', () => ({
  default: ({ book }: { book: Book }) => <div data-testid={`cover-${book.hash}`}>{book.title}</div>,
}));

vi.mock('@/services/bookroom/exploreClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/bookroom/exploreClient')>();
  return {
    ...actual,
    getExploreCatalog: (...args: unknown[]) => h.getExploreCatalog(...args),
    getExploreKinds: (...args: unknown[]) => h.getExploreKinds(...args),
    runExploreAction: (...args: unknown[]) => h.runExploreAction(...args),
    listExploreBooks: (...args: unknown[]) => h.listExploreBooks(...args),
  };
});

vi.mock('@/services/bookroom/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/bookroom/api')>();
  return {
    ...actual,
    listLibraryBooks: (...args: unknown[]) => h.listLibraryBooks(...args),
    listServerShelves: (...args: unknown[]) => h.listServerShelves(...args),
    listServerTags: (...args: unknown[]) => h.listServerTags(...args),
  };
});

vi.mock('@/services/bookroom/externalClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/bookroom/externalClient')>();
  return {
    ...actual,
    listExternalBooks: (...args: unknown[]) => h.listExternalBooks(...args),
    listExternalSubSources: (...args: unknown[]) => h.listExternalSubSources(...args),
  };
});

const makeBook = (hash: string, title: string, extra: Record<string, unknown> = {}) => ({
  hash,
  format: 'EPUB',
  size: 2048,
  title,
  authors: ['Test Author'],
  tags: [],
  hasCover: true,
  addedAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
  ...extra,
});

const externalSearchSource: SearchSource = {
  id: 'ext-brs',
  name: 'BookRoom Search',
  url: 'https://brs.example.com',
  enabled: true,
  anonymous: true,
};

beforeEach(() => {
  localStorage.clear();
  h.user = { id: 'u1', username: 'reader', isAdmin: false, createdAt: '' };
  h.getExploreCatalog.mockReset();
  h.getExploreKinds.mockReset();
  h.runExploreAction.mockReset();
  h.listExploreBooks.mockReset();
  h.listLibraryBooks.mockReset();
  h.listServerShelves.mockReset();
  h.listServerTags.mockReset();
  h.listExternalBooks.mockReset();
  h.listExternalSubSources.mockReset();
  h.listServerShelves.mockResolvedValue([]);
  h.listServerTags.mockResolvedValue([]);
  h.listExternalSubSources.mockResolvedValue({ items: [], total: 0 });
  useLibraryStore.getState().setLibrary([]);
  useSearchSourceStore.setState({ sources: [] });
});

afterEach(() => {
  cleanup();
});

describe('BookRoomCatalogBrowser unified bubble discovery & infinite scroll', () => {
  it('renders collapsible Categories & Tags in Primary mode, fetches books only after clicking a bubble, supports Category+Tag AND + SortMenu, and switches to External Legado sections', async () => {
    useSearchSourceStore.setState({ sources: [externalSearchSource] });

    h.getExploreCatalog.mockImplementation(async (target: { kind: string }) => {
      if (target.kind === 'primary') {
        return {
          protocolVersion: 1,
          mode: 'library',
          sources: [{ id: 'library', name: 'Main Library', kind: 'library', hasKinds: true }],
          filters: [
            {
              key: 'shelf',
              label: 'Shelf',
              options: [
                { value: 'SciFi', label: 'SciFi', count: 5 },
                { value: 'Fantasy', label: 'Fantasy', count: 3 },
              ],
            },
            {
              key: 'tag',
              label: 'Tag',
              options: [
                { value: 'Classic', label: 'Classic', count: 4 },
                { value: 'Complete', label: 'Complete', count: 2 },
              ],
            },
          ],
        };
      }
      return {
        protocolVersion: 1,
        mode: 'passthrough',
        sources: [
          { id: 'leg_1', name: 'Source One', group: 'Novel', kind: 'legado', hasKinds: true },
          { id: 'leg_2', name: 'Source Two', group: 'Comic', kind: 'legado', hasKinds: true },
        ],
      };
    });

    h.getExploreKinds.mockImplementation(
      async (_target: unknown, sourceId: string, opts?: { refresh?: boolean }) => {
        if (sourceId === 'leg_1') {
          return {
            sourceId: 'leg_1',
            sourceName: 'Source One',
            kinds: [
              { id: 'sec_1', title: 'Channels', type: 'section' },
              { id: 'k_hot', title: opts?.refresh ? 'Hot Refreshed' : 'Hot', type: 'url' },
              {
                id: 'k_sort',
                title: 'Sort',
                type: 'select',
                chars: ['Popular', 'New'],
                value: 'Popular',
              },
            ],
            values: { Sort: 'Popular' },
          };
        }
        return {
          sourceId: 'leg_2',
          sourceName: 'Source Two',
          kinds: [{ id: 'k_comic', title: 'Manga Top', type: 'url' }],
        };
      },
    );

    h.runExploreAction.mockResolvedValue({
      sourceId: 'leg_1',
      refreshed: false,
      values: { Sort: 'New' },
      message: 'Sorted by New',
    });

    h.listExploreBooks.mockImplementation(
      async (target: { kind: string }, query: Record<string, unknown>) => {
        if (target.kind === 'primary') {
          if (query['shelf'] === 'SciFi' && query['tag'] === 'Classic') {
            return { items: [makeBook('lib-sf-cl', 'Dune Classic')], total: 1 };
          }
          if (query['shelf'] === 'SciFi') {
            return { items: [makeBook('lib-sf', 'Dune')], total: 1 };
          }
          return { items: [makeBook('lib-1', 'Primary Book')], total: 1 };
        }
        if (query['sourceId'] === 'leg_2') {
          return {
            items: [
              makeBook('comic-1', 'Comic Book', {
                format: 'CBZ',
                chapterCount: 42,
                source: { id: 'leg_2', name: 'Source Two' },
              }),
            ],
            total: 1,
          };
        }
        return {
          items: [
            makeBook('leg-b1', 'Legado Novel', {
              format: 'TXT',
              cached: true,
              source: { id: 'leg_1', name: 'Source One' },
            }),
          ],
          total: 1,
        };
      },
    );

    const onShowDetails = vi.fn();
    render(
      <BookRoomCatalogBrowser
        onClose={vi.fn()}
        onAddToShelf={vi.fn()}
        onOpenBook={vi.fn()}
        onShowDetails={onShowDetails}
      />,
    );

    // 1. Primary Discovery View: shows Categories + Tags bubbles, does NOT fetch books yet.
    await waitFor(() => expect(screen.getByTestId('catalog-primary-categories')).toBeTruthy());
    expect(screen.getByTestId('catalog-primary-tags')).toBeTruthy();
    expect(h.listExploreBooks).not.toHaveBeenCalled();

    // Click SciFi bubble -> enters Results View with recursive=true
    fireEvent.click(screen.getByRole('button', { name: /SciFi/ }));
    await waitFor(() => expect(screen.getByTestId('cover-lib-sf')).toBeTruthy());
    expect(h.listExploreBooks).toHaveBeenLastCalledWith(
      { kind: 'primary' },
      expect.objectContaining({ shelf: 'SciFi', recursive: true, tag: undefined }),
      expect.any(AbortSignal),
    );

    // Open inline Filters drawer to stack Tag (Category + Tag AND)
    fireEvent.click(screen.getByRole('button', { name: 'Filters' }));
    fireEvent.click(screen.getByRole('button', { name: /Classic/ }));
    await waitFor(() => expect(screen.getByTestId('cover-lib-sf-cl')).toBeTruthy());
    expect(h.listExploreBooks).toHaveBeenLastCalledWith(
      { kind: 'primary' },
      expect.objectContaining({ shelf: 'SciFi', recursive: true, tag: 'Classic' }),
      expect.any(AbortSignal),
    );

    // Single SortMenu button switches to Title asc
    fireEvent.click(screen.getByRole('button', { name: 'Sort by' }));
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Title' }));
    await waitFor(() =>
      expect(h.listExploreBooks).toHaveBeenLastCalledWith(
        { kind: 'primary' },
        expect.objectContaining({ sort: 'title', order: 'asc' }),
        expect.any(AbortSignal),
      ),
    );

    // 2. Switch top tab to External BookRoom Search
    fireEvent.click(screen.getByRole('tab', { name: 'BookRoom Search' }));

    // Both Legado sources render as independent collapsible sections and load kinds without fetching books
    const srcOneSection = await screen.findByTestId('catalog-section-source-leg_1');
    const srcTwoSection = await screen.findByTestId('catalog-section-source-leg_2');
    await waitFor(() =>
      expect(within(srcOneSection).getByRole('button', { name: 'Hot' })).toBeTruthy(),
    );
    await waitFor(() =>
      expect(within(srcTwoSection).getByRole('button', { name: 'Manga Top' })).toBeTruthy(),
    );

    // Refresh Source One kinds
    fireEvent.click(within(srcOneSection).getByRole('button', { name: 'Refresh Source One' }));
    await waitFor(() =>
      expect(within(srcOneSection).getByRole('button', { name: 'Hot Refreshed' })).toBeTruthy(),
    );

    // Select action triggers runExploreAction
    fireEvent.change(within(srcOneSection).getByRole('combobox', { name: 'Sort' }), {
      target: { value: 'New' },
    });
    await waitFor(() => expect(h.runExploreAction).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByText('Sorted by New')).toBeTruthy());

    // Click Manga Top bubble under Source Two -> loads comic book
    fireEvent.click(within(srcTwoSection).getByRole('button', { name: 'Manga Top' }));
    await waitFor(() => expect(screen.getByTestId('cover-comic-1')).toBeTruthy());
    expect(screen.getByText('42 ch')).toBeTruthy();

    // Clicking external book opens detail pipeline with external-annotated Book
    fireEvent.click(screen.getAllByRole('button', { name: 'Comic Book' })[0]!);
    expect(onShowDetails).toHaveBeenCalledWith(expect.objectContaining({ hash: 'comic-1' }));
    const passedBook = onShowDetails.mock.calls[0]![0] as Book;
    expect(isExternalSearchBook(passedBook)).toBe(true);
  });

  it('auto-fills short viewport pages and recovers from transient loadMore errors via Retry', async () => {
    h.getExploreCatalog.mockResolvedValue(null);
    h.listLibraryBooks
      .mockResolvedValueOnce({
        items: [makeBook('p1', 'Page 1 Book')],
        total: 2,
        nextCursor: 'c2',
      })
      .mockRejectedValueOnce(new Error('Transient page 2 error'))
      .mockResolvedValueOnce({
        items: [makeBook('p2', 'Page 2 Book')],
        total: 2,
        nextCursor: undefined,
      });

    const originalClientHeight = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      'clientHeight',
    );
    const originalScrollHeight = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      'scrollHeight',
    );

    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      get: () => 500,
    });
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      get: () => 250,
    });

    try {
      render(
        <BookRoomCatalogBrowser onClose={vi.fn()} onAddToShelf={vi.fn()} onOpenBook={vi.fn()} />,
      );

      await waitFor(() => expect(screen.getByText('Transient page 2 error')).toBeTruthy());
      expect(screen.getByTestId('cover-p1')).toBeTruthy();

      const retryButtons = screen.getAllByRole('button', { name: 'Retry' });
      fireEvent.click(retryButtons[0]!);
      await waitFor(() => expect(screen.getByTestId('cover-p2')).toBeTruthy());
      expect(screen.getByTestId('cover-p1')).toBeTruthy();
    } finally {
      if (originalClientHeight) {
        Object.defineProperty(HTMLElement.prototype, 'clientHeight', originalClientHeight);
      } else {
        delete (HTMLElement.prototype as { clientHeight?: unknown }).clientHeight;
      }
      if (originalScrollHeight) {
        Object.defineProperty(HTMLElement.prototype, 'scrollHeight', originalScrollHeight);
      } else {
        delete (HTMLElement.prototype as { scrollHeight?: unknown }).scrollHeight;
      }
    }
  });

  it('accumulates header total across passthrough loadMore pages, deduplicates concurrent loadMore clicks, and ignores IME Escape', async () => {
    useSearchSourceStore.setState({ sources: [externalSearchSource] });
    h.user = null;

    h.getExploreCatalog.mockResolvedValue({
      protocolVersion: 1,
      mode: 'passthrough',
      sources: [{ id: 'leg_1', name: 'Source One', kind: 'legado', hasKinds: true }],
    });
    h.getExploreKinds.mockResolvedValue({
      sourceId: 'leg_1',
      sourceName: 'Source One',
      kinds: [{ id: 'k_hot', title: 'Hot', type: 'url' }],
    });
    let resolvePage2!: (v: unknown) => void;
    h.listExploreBooks
      .mockResolvedValueOnce({
        items: [makeBook('p1-a', 'Book 1'), makeBook('p1-b', 'Book 2')],
        total: 2,
        nextCursor: 'page-2',
      })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolvePage2 = resolve;
          }),
      );

    const onClose = vi.fn();
    render(
      <BookRoomCatalogBrowser onClose={onClose} onAddToShelf={vi.fn()} onOpenBook={vi.fn()} />,
    );

    const hotBtn = await screen.findByRole('button', { name: 'Hot' });
    fireEvent.click(hotBtn);
    await waitFor(() => expect(screen.getByTestId('cover-p1-a')).toBeTruthy());

    // Rapid double-click on Load more triggers only ONE fetch because of loadingMoreRef.
    const loadMoreBtn = screen.getByRole('button', { name: 'Load more' });
    fireEvent.click(loadMoreBtn);
    fireEvent.click(loadMoreBtn);
    expect(h.listExploreBooks).toHaveBeenCalledTimes(2);

    resolvePage2({
      items: [makeBook('p2-a', 'Book 3')],
      total: 1,
      nextCursor: undefined,
    });

    await waitFor(() => expect(screen.getByTestId('cover-p2-a')).toBeTruthy());
    expect(screen.getAllByText('3 book(s)').length).toBeGreaterThan(0);

    // IME composing Escape (isComposing or keyCode=229) must not close dialog.
    fireEvent.keyDown(window, { key: 'Escape', keyCode: 229, isComposing: true });
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
