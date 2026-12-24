// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import BookDetailPage from '@/app/book/page';
import { clearServerBookCoverCache, getServerBookSize } from '@/services/bookroom/api';
import { DiscoverApiError } from '@/services/bookroom/discoverApi';
import type { Book } from '@/types/book';
import type * as DiscoverApiModule from '@/services/bookroom/discoverApi';

const routerMocks = vi.hoisted(() => ({
  push: vi.fn(),
  replace: vi.fn(),
  back: vi.fn(),
  searchParams: new URLSearchParams(),
}));

const mocks = vi.hoisted(() => ({
  fetchDiscoverBookInfo: vi.fn(),
  importDiscoverBook: vi.fn(),
  ensureBookRoomBookOnDevice: vi.fn(),
  upsertBook: vi.fn<(env: unknown, book: Record<string, unknown>) => Promise<void>>(async () => {}),
  setLibrary: vi.fn(),
  getBookByHash: vi.fn(),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => routerMocks,
  useSearchParams: () => routerMocks.searchParams,
}));
vi.mock('@/hooks/useAppRouter', () => ({
  useAppRouter: () => routerMocks,
}));
vi.mock('@/context/EnvContext', () => ({
  useEnv: () => ({ envConfig: { getAppService: async () => ({}) }, appService: null }),
}));
vi.mock('@/store/themeStore', () => ({
  useThemeStore: (
    selector?: (s: { safeAreaInsets: { top: number }; isDarkMode: boolean }) => unknown,
  ) => {
    const state = { safeAreaInsets: { top: 0 }, isDarkMode: false };
    return typeof selector === 'function' ? selector(state) : state;
  },
}));
vi.mock('@/store/libraryStore', () => {
  const hook = (selector: (s: { library: unknown[] }) => unknown) => selector({ library: [] });
  hook.getState = () => ({
    library: [],
    getBookByHash: mocks.getBookByHash,
    upsertBook: mocks.upsertBook,
    setLibrary: mocks.setLibrary,
  });
  return { useLibraryStore: hook };
});
vi.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => (key: string, opts?: Record<string, string | number>) =>
    opts ? key.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(opts[name] ?? '')) : key,
}));
vi.mock('@/services/bookroom/discoverCoverLoader', () => ({ useDiscoverCover: () => null }));
vi.mock('@/components/legado/search/useCatalogSources', () => ({
  useCatalogSources: () => ({ sources: [] }),
}));
vi.mock('@/services/bookroom/openBook', () => ({
  ensureBookRoomBookOnDevice: (...args: unknown[]) => mocks.ensureBookRoomBookOnDevice(...args),
}));
vi.mock('@/services/bookroom/discoverApi', async (importOriginal) => {
  const actual = await importOriginal<typeof DiscoverApiModule>();
  return {
    ...actual,
    fetchDiscoverBookInfo: (...args: unknown[]) => mocks.fetchDiscoverBookInfo(...args),
    importDiscoverBook: (...args: unknown[]) => mocks.importDiscoverBook(...args),
  };
});

const bookInfo = (extra: Record<string, unknown> = {}) => ({
  sourceId: 's1',
  sourceName: 'Source 1',
  bookUrl: 'https://example.com/book/1',
  name: 'Imported Book',
  author: 'Author',
  kind: '',
  intro: '',
  coverUrl: '',
  inLibrary: false,
  ...extra,
});

describe('BookRoom import → reader', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearServerBookCoverCache();
    routerMocks.searchParams = new URLSearchParams(
      'source=s1&url=https%3A%2F%2Fexample.com%2Fbook%2F1',
    );
    mocks.ensureBookRoomBookOnDevice.mockResolvedValue({ hash: 'ready' });
    mocks.fetchDiscoverBookInfo.mockResolvedValue(
      bookInfo({ inLibrary: true, bookHash: 'imported-hash' }),
    );
    mocks.importDiscoverBook.mockResolvedValue({
      hash: 'fresh-hash',
      workId: 'w1',
      format: 'epub',
    });
  });

  afterEach(() => {
    cleanup();
  });

  it('makes an already-shelved server book available before entering the reader', async () => {
    render(<BookDetailPage />);

    const start = await screen.findByRole('button', { name: 'Start reading' });
    await waitFor(() => expect((start as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(start);

    await waitFor(() =>
      expect(mocks.ensureBookRoomBookOnDevice).toHaveBeenCalledWith(
        expect.anything(),
        'imported-hash',
        undefined,
        expect.any(AbortSignal),
      ),
    );
    await waitFor(() =>
      expect(routerMocks.push.mock.calls[0]?.[0]).toBe('/reader?ids=imported-hash'),
    );
    expect(routerMocks.push).not.toHaveBeenCalledWith('/library');
  });

  it('shows a friendly title, Retry, and inert actions when the detail fails', async () => {
    mocks.fetchDiscoverBookInfo.mockRejectedValue(
      new DiscoverApiError('upstream 404', 404, 'not_found'),
    );
    render(<BookDetailPage />);

    // The page title is never the raw HTTP status.
    expect(await screen.findByText('Unable to load book')).toBeTruthy();
    expect(screen.queryByText('404 Not Found')).toBeNull();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
    const start = screen.getByRole('button', { name: 'Start reading' }) as HTMLButtonElement;
    expect(start.disabled).toBe(true);
  });

  it('hydrates a freshly imported hash instead of bouncing back to the library', async () => {
    mocks.fetchDiscoverBookInfo.mockResolvedValue(bookInfo({ inLibrary: false }));
    render(<BookDetailPage />);

    const start = await screen.findByRole('button', { name: 'Start reading' });
    await waitFor(() => expect((start as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(start);

    await waitFor(() => expect(mocks.importDiscoverBook).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(mocks.ensureBookRoomBookOnDevice).toHaveBeenCalledWith(
        expect.anything(),
        'fresh-hash',
        undefined,
        expect.any(AbortSignal),
      ),
    );
    await waitFor(() => expect(routerMocks.push.mock.calls[0]?.[0]).toBe('/reader?ids=fresh-hash'));
    expect(routerMocks.push).not.toHaveBeenCalledWith('/library');
  });

  it('forwards active-origin metadataHint and immediately upserts res.book into the bookshelf store', async () => {
    mocks.fetchDiscoverBookInfo.mockResolvedValue(
      bookInfo({
        name: 'Server Title',
        author: 'Server Author',
        kind: 'Fantasy,Serial',
        intro: 'Fresh synopsis',
        inLibrary: false,
      }),
    );
    mocks.importDiscoverBook.mockResolvedValue({
      hash: 'shelved-hash',
      workId: 'w-99',
      format: 'epub',
      isSerial: true,
      metaHash: 'meta-99',
      metadataApplied: {
        source: 'hint',
        fields: ['name', 'author'],
        cover: true,
      },
      book: {
        hash: 'shelved-hash',
        title: 'Server Title',
        authors: ['Server Author'],
        format: 'EPUB',
        size: 1024,
        tags: [],
        workType: 'serial',
        hasCover: false,
        lockedFields: [],
        state: 'ready',
        addedAt: new Date(1000).toISOString(),
        updatedAt: new Date(2000).toISOString(),
      },
    });

    render(<BookDetailPage />);
    const addBtn = await screen.findByRole('button', { name: 'Add to Bookshelf' });
    await waitFor(() => expect((addBtn as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(addBtn);

    await waitFor(() => expect(mocks.importDiscoverBook).toHaveBeenCalledTimes(1));
    expect(mocks.importDiscoverBook.mock.calls[0]?.[0]).toMatchObject({
      sourceId: 's1',
      bookUrl: 'https://example.com/book/1',
      format: 'epub',
      metadataHint: {
        name: 'Server Title',
        author: 'Server Author',
        kind: 'Fantasy,Serial',
        intro: 'Fresh synopsis',
      },
    });
    await waitFor(() => expect(mocks.upsertBook).toHaveBeenCalledTimes(1));
    const upserted = mocks.upsertBook.mock.calls[0]?.[1];
    expect(upserted).toMatchObject({
      hash: 'shelved-hash',
      title: 'Server Title',
      author: 'Server Author',
      remote: 'bookroom',
      isSerial: true,
      metaHash: 'meta-99',
    });
    expect(getServerBookSize(upserted as unknown as Book)).toBe(1024);
  });
});
