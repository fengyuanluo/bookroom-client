// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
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
  listExternalBooks: vi.fn(),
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
    return key.replace(/{{(\w+)}}/g, (_match, name) => String(options[name] ?? ''));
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
  };
});

vi.mock('@/services/bookroom/externalClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/bookroom/externalClient')>();
  return {
    ...actual,
    listExternalBooks: (...args: unknown[]) => h.listExternalBooks(...args),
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
  h.user = { id: 'u1', username: 'reader', isAdmin: false, createdAt: '' };
  h.getExploreCatalog.mockReset();
  h.getExploreKinds.mockReset();
  h.runExploreAction.mockReset();
  h.listExploreBooks.mockReset();
  h.listLibraryBooks.mockReset();
  h.listExternalBooks.mockReset();
  useLibraryStore.getState().setLibrary([]);
  useSearchSourceStore.setState({ sources: [] });
});

afterEach(() => {
  cleanup();
});

describe('BookRoomCatalogBrowser unified explore & infinite scroll', () => {
  it('renders structured facet filters & quick chips in Library mode and supports Pass-Through Legado mode', async () => {
    useSearchSourceStore.setState({ sources: [externalSearchSource] });

    h.getExploreCatalog.mockImplementation(async (target: { kind: string }) => {
      if (target.kind === 'primary') {
        return {
          protocolVersion: 1,
          mode: 'library',
          sources: [
            {
              id: 'library',
              name: 'Main Library',
              kind: 'library',
              hasKinds: true,
              kinds: [
                {
                  id: 'all',
                  title: 'All Books',
                  type: 'url',
                },
                {
                  id: 'qk_unread',
                  title: 'Unread',
                  type: 'url',
                  filterKey: 'status',
                  filterValue: 'unread',
                },
              ],
            },
          ],
          filters: [
            {
              key: 'shelf',
              label: 'Shelf',
              options: [{ value: 'SciFi', label: 'SciFi', count: 5 }],
            },
            {
              key: 'status',
              label: 'Status',
              options: [
                { value: 'unread', label: 'Unread' },
                { value: 'reading', label: 'Reading' },
              ],
            },
            {
              key: 'sort',
              label: 'Sort',
              options: [
                { value: 'added', label: 'Added' },
                { value: 'title', label: 'Title' },
              ],
            },
          ],
        };
      }
      return {
        protocolVersion: 1,
        mode: 'passthrough',
        filters: [
          {
            key: 'bookSourceGroup',
            label: 'Group',
            options: [
              { value: 'Novel', label: 'Novel', count: 1 },
              { value: 'Comic', label: 'Comic', count: 1 },
            ],
          },
        ],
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
          const filters = (query['filters'] as Record<string, string> | undefined) ?? {};
          if (filters['shelf'] === 'SciFi') {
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

    // Primary Library mode loads via listExploreBooks and displays facets + quick chips.
    await waitFor(() => expect(screen.getByTestId('cover-lib-1')).toBeTruthy());
    fireEvent.change(screen.getByRole('combobox', { name: 'Shelf' }), {
      target: { value: 'SciFi' },
    });
    await waitFor(() => expect(screen.getByTestId('cover-lib-sf')).toBeTruthy());

    // Quick chip syncs with status filter and forwards both top-level and filter.* params.
    fireEvent.click(screen.getByRole('button', { name: 'Unread' }));
    await waitFor(() =>
      expect(h.listExploreBooks).toHaveBeenLastCalledWith(
        { kind: 'primary' },
        expect.objectContaining({
          kindId: 'qk_unread',
          shelf: 'SciFi',
          status: 'unread',
          filters: expect.objectContaining({ status: 'unread', shelf: 'SciFi' }),
        }),
        expect.any(AbortSignal),
      ),
    );

    // Selecting Sort=title automatically sets asc order when no explicit order is present.
    fireEvent.change(screen.getByRole('combobox', { name: 'Sort' }), {
      target: { value: 'title' },
    });
    await waitFor(() =>
      expect(h.listExploreBooks).toHaveBeenLastCalledWith(
        { kind: 'primary' },
        expect.objectContaining({
          sort: 'title',
          order: 'asc',
        }),
        expect.any(AbortSignal),
      ),
    );

    // Clicking "All Books" clears the previous chip's filter while preserving explicit shelf filter.
    fireEvent.click(screen.getByRole('button', { name: 'All Books' }));
    await waitFor(() =>
      expect(h.listExploreBooks).toHaveBeenLastCalledWith(
        { kind: 'primary' },
        expect.objectContaining({
          kindId: 'all',
          shelf: 'SciFi',
          status: undefined,
        }),
        expect.any(AbortSignal),
      ),
    );

    // Switch top-level source to External BookRoom Search (Pass-Through Mode).
    fireEvent.change(screen.getByRole('combobox', { name: 'Browse source' }), {
      target: { value: 'ext-brs' },
    });

    // Lazy-loads kinds for leg_1, auto-selects first browsable URL kind ('k_hot'), and fetches books!
    await waitFor(() => expect(screen.getByTestId('cover-leg-b1')).toBeTruthy());
    expect(screen.getByText('Cached')).toBeTruthy();
    expect(h.listExploreBooks).toHaveBeenLastCalledWith(
      { kind: 'external', source: externalSearchSource },
      expect.objectContaining({ sourceId: 'leg_1', kindId: 'k_hot' }),
      expect.any(AbortSignal),
    );

    // Refresh button invokes getExploreKinds with refresh: true.
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Hot Refreshed' })).toBeTruthy());

    // Select action triggers runExploreAction and reloads books with updated values.
    fireEvent.change(screen.getByRole('combobox', { name: 'Sort' }), {
      target: { value: 'New' },
    });
    await waitFor(() => expect(h.runExploreAction).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByText('Sorted by New')).toBeTruthy());

    // Group chip filters sub-sources; selecting leg_2 loads Manga Top and CBZ comic book.
    fireEvent.click(screen.getByRole('button', { name: 'Comic (1)' }));
    fireEvent.change(screen.getByRole('combobox', { name: 'Explore source' }), {
      target: { value: 'leg_2' },
    });
    await waitFor(() => expect(screen.getByTestId('cover-comic-1')).toBeTruthy());
    expect(screen.getByText('42 ch')).toBeTruthy();

    // Clicking a returned external book passes an external-annotated Book to detail pipeline.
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

      // Page 1 loads, viewport-fill immediately attempts page 2, fails cleanly while keeping p1 visible!
      await waitFor(() => expect(screen.getByText('Transient page 2 error')).toBeTruthy());
      expect(screen.getByTestId('cover-p1')).toBeTruthy();

      // Clicking Retry loads page 2 without losing page 1.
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

  it('sends recursive=true without shelf when clicking a parent shelf: explore chip', async () => {
    h.getExploreCatalog.mockResolvedValue({
      protocolVersion: 1,
      mode: 'library',
      sources: [
        {
          id: 'library',
          name: 'Main Library',
          kind: 'library',
          hasKinds: true,
          kinds: [
            {
              id: 'shelf:Novel',
              title: 'Novel',
              type: 'url',
              filterKey: 'shelf',
              filterValue: 'Novel',
            },
          ],
        },
      ],
      filters: [
        {
          key: 'shelf',
          label: 'Shelf',
          options: [{ value: 'Novel', label: 'Novel', count: 3 }],
        },
      ],
    });
    h.listExploreBooks.mockResolvedValue({ items: [makeBook('n1', 'Novel Book')], total: 1 });

    render(
      <BookRoomCatalogBrowser onClose={vi.fn()} onAddToShelf={vi.fn()} onOpenBook={vi.fn()} />,
    );

    await waitFor(() => expect(screen.getByRole('button', { name: 'Novel' })).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Novel' }));

    await waitFor(() =>
      expect(h.listExploreBooks).toHaveBeenLastCalledWith(
        { kind: 'primary' },
        expect.objectContaining({
          kindId: 'shelf:Novel',
          recursive: true,
          shelf: undefined,
        }),
        expect.any(AbortSignal),
      ),
    );
  });

  it('waits for POST /action before fetching books, strips shadowed kind.id values, and clears busyActionKindId & filters on sub-source switch', async () => {
    useSearchSourceStore.setState({ sources: [externalSearchSource] });
    h.user = null;

    let resolveAction!: (val: unknown) => void;
    const actionPromise = new Promise((resolve) => {
      resolveAction = resolve;
    });

    h.getExploreCatalog.mockResolvedValue({
      protocolVersion: 1,
      mode: 'passthrough',
      filters: [
        {
          key: 'group',
          label: '分组',
          options: [
            { value: 'Novel', label: 'Novel', count: 2 },
            { value: 'Featured', label: 'Featured', count: 1 },
          ],
        },
      ],
      sources: [
        {
          id: 'leg_1',
          name: 'Source One',
          group: 'Novel, Featured',
          kind: 'legado',
          hasKinds: true,
        },
        { id: 'leg_2', name: 'Source Two', group: 'Novel', kind: 'legado', hasKinds: true },
      ],
    });
    h.getExploreKinds.mockImplementation(async (_t: unknown, sourceId: string) => ({
      sourceId,
      sourceName: sourceId,
      kinds: [
        { id: 'k_hot', title: 'Hot', type: 'url' },
        { id: 'k_mode', title: 'Mode', type: 'toggle', chars: ['A', 'B'], value: 'A' },
      ],
      values: { Mode: 'A' },
    }));
    h.runExploreAction.mockImplementationOnce(() => actionPromise);
    h.listExploreBooks.mockResolvedValue({
      items: [makeBook('b1', 'Book 1')],
      total: 1,
      nextCursor: 'c2',
    });

    render(
      <BookRoomCatalogBrowser onClose={vi.fn()} onAddToShelf={vi.fn()} onOpenBook={vi.fn()} />,
    );

    await waitFor(() => expect(screen.getByTestId('cover-b1')).toBeTruthy());
    // Passthrough hides dead fallback Sort selector and uses "group" filter key + comma-split groups.
    expect(screen.queryByRole('combobox', { name: 'Sort by' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Featured (1)' }));
    const subSelect = screen.getByRole('combobox', { name: 'Explore source' });
    expect(subSelect.querySelectorAll('option')).toHaveLength(1);

    // Active group pill drops eink-bordered and uses eink-contrast
    const activeGroupPill = screen.getByRole('button', { name: 'Featured (1)' });
    expect(activeGroupPill.className).toContain('eink-contrast');
    expect(activeGroupPill.className).not.toContain('eink-bordered');

    const bookCallsBeforeAction = h.listExploreBooks.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: 'AMode' }));
    expect(h.runExploreAction).toHaveBeenCalledTimes(1);
    // Must NOT trigger GET /explore/books before POST /action resolves.
    expect(h.listExploreBooks).toHaveBeenCalledTimes(bookCallsBeforeAction);

    // Resolve action with server-mutated value for Mode; stale k_mode must not shadow it.
    resolveAction({
      sourceId: 'leg_1',
      refreshed: false,
      values: { Mode: 'ServerX' },
    });

    await waitFor(() =>
      expect(h.listExploreBooks).toHaveBeenCalledTimes(bookCallsBeforeAction + 1),
    );
    expect(h.listExploreBooks).toHaveBeenLastCalledWith(
      { kind: 'external', source: externalSearchSource },
      expect.objectContaining({
        values: { Mode: 'ServerX' },
      }),
      expect.any(AbortSignal),
    );
    expect(screen.getByRole('button', { name: 'ServerXMode' })).toBeTruthy();

    // Switching sub-source while another action is pending resets busy state.
    let neverResolves!: (v: unknown) => void;
    h.runExploreAction.mockImplementationOnce(
      () =>
        new Promise((r) => {
          neverResolves = r;
        }),
    );
    fireEvent.click(screen.getByRole('button', { name: 'ServerXMode' }));
    expect((screen.getByRole('button', { name: 'AMode' }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    fireEvent.click(screen.getByRole('button', { name: 'All' }));
    fireEvent.change(screen.getByRole('combobox', { name: 'Explore source' }), {
      target: { value: 'leg_2' },
    });
    await waitFor(() =>
      expect((screen.getByRole('button', { name: 'AMode' }) as HTMLButtonElement).disabled).toBe(
        false,
      ),
    );
    void neverResolves;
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

    await waitFor(() => expect(screen.getByTestId('cover-p1-a')).toBeTruthy());

    // Rapid double-click on Load more triggers only ONE fetch because of loadingMoreRef.
    const loadMoreBtn = screen.getByRole('button', { name: 'Load more' });
    fireEvent.click(loadMoreBtn);
    fireEvent.click(loadMoreBtn);
    expect(h.listExploreBooks).toHaveBeenCalledTimes(2);

    resolvePage2({
      items: [makeBook('p2-a', 'Book 3')],
      total: 1, // passthrough page reports current page length, less than cumulative 3
      nextCursor: undefined,
    });

    await waitFor(() => expect(screen.getByTestId('cover-p2-a')).toBeTruthy());
    // Header count badge must show cumulative count (3), not overwrite with 1.
    expect(screen.getByText('3 book(s)')).toBeTruthy();

    // IME composing Escape (isComposing or keyCode=229) must not close dialog.
    fireEvent.keyDown(window, { key: 'Escape', keyCode: 229, isComposing: true });
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
