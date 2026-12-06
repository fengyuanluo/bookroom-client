// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import ServerCatalogDialog from '@/app/library/components/ServerCatalogDialog';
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
  getExploreCatalog: vi.fn(),
  getExploreKinds: vi.fn(),
  runExploreAction: vi.fn(),
  listExploreBooks: vi.fn(),
  listLibraryBooks: vi.fn(),
  listExternalBooks: vi.fn(),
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

describe('ServerCatalogDialog unified explore & infinite scroll', () => {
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
      <ServerCatalogDialog
        isOpen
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
        <ServerCatalogDialog
          isOpen
          onClose={vi.fn()}
          onAddToShelf={vi.fn()}
          onOpenBook={vi.fn()}
        />,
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
});
