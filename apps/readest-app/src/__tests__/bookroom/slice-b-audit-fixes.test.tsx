// @vitest-environment happy-dom
import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from '@testing-library/react';
import BookDetailPage from '@/app/book/page';
import DiscoverPage from '@/app/discover/page';
import DiscoverShowPage from '@/app/discover/show/page';
import SearchPage from '@/app/search/page';
import SearchResults from '@/components/legado/search/SearchResults';
import { loadBookHandoff, saveBookHandoff } from '@/components/legado/search/bookHandoff';
import { useUnifiedSearch } from '@/hooks/useUnifiedSearch';
import {
  DiscoverApiError,
  importDiscoverBook,
  runLegadoLoginAction,
  type DiscoverMergedWork,
  type DiscoverSearchStreamEvent,
} from '@/services/bookroom/discoverApi';
import type { Book } from '@/types/book';

const routerMocks = vi.hoisted(() => ({
  push: vi.fn(),
  replace: vi.fn(),
  back: vi.fn(),
  searchParams: new URLSearchParams(),
}));

const sessionMocks = vi.hoisted(() => ({
  user: { id: 'u1', username: 'alice', isAdmin: false, createdAt: '2026-01-01T00:00:00Z' } as {
    id: string;
    username: string;
    isAdmin: boolean;
    createdAt: string;
  } | null,
  serverUrl: 'https://bookroom.example',
  token: 'tok-1',
  resetListeners: new Set<() => void>(),
}));

const mocks = vi.hoisted(() => ({
  fetchDiscoverCatalog: vi.fn(),
  fetchDiscoverSourceKinds: vi.fn(),
  fetchDiscoverBooks: vi.fn(),
  fetchDiscoverBookInfo: vi.fn(),
  streamDiscoverSearch: vi.fn(),
  rescrapeWork: vi.fn(),
  batchLegadoSources: vi.fn(),
  deleteLegadoSource: vi.fn(),
  ensureBookRoomBookOnDevice: vi.fn(),
  invalidateCatalogSourcesCache: vi.fn(),
  deleteBook: vi.fn(async (..._args: unknown[]) => {}),
  isBookAvailable: vi.fn(async (..._args: unknown[]) => false),
  generateCoverImageUrl: vi.fn(async (..._args: unknown[]) => 'blob:cover'),
  library: [] as Book[],
  upsertBook: vi.fn(async (_env: unknown, book: Book) => {
    const idx = mocks.library.findIndex((b) => b.hash === book.hash);
    if (idx >= 0) mocks.library[idx] = book;
    else mocks.library.push(book);
  }),
  setLibrary: vi.fn((books: Book[]) => {
    mocks.library = books;
  }),
  getBookByHash: vi.fn((hash: string) => mocks.library.find((b) => b.hash === hash)),
}));

vi.mock('@/libs/document', () => ({
  EXTS: {},
}));
vi.mock('next/navigation', () => ({
  useRouter: () => routerMocks,
  useSearchParams: () => routerMocks.searchParams,
}));
vi.mock('@/hooks/useAppRouter', () => ({
  useAppRouter: () => routerMocks,
}));
vi.mock('@/services/environment', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/environment')>();
  return {
    ...actual,
    getBaseUrl: () => 'https://web.example',
  };
});
vi.mock('@/services/bookroom/session', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/bookroom/session')>();
  return {
    ...actual,
    getServerUrl: () => sessionMocks.serverUrl,
    getSession: () => (sessionMocks.user ? { user: sessionMocks.user } : null),
    getValidAccessToken: async () => sessionMocks.token,
    refreshSession: async () => false,
    onAccountReset: (cb: () => void) => {
      sessionMocks.resetListeners.add(cb);
      return () => sessionMocks.resetListeners.delete(cb);
    },
  };
});
vi.mock('@/context/AuthContext', () => ({
  useAuth: () => ({ token: sessionMocks.token, user: sessionMocks.user }),
}));
vi.mock('@/context/EnvContext', () => ({
  useEnv: () => ({
    envConfig: { getAppService: async () => ({}) },
    appService: {
      deleteBook: (...args: unknown[]) => mocks.deleteBook(...args),
      isBookAvailable: (...args: unknown[]) => mocks.isBookAvailable(...args),
      generateCoverImageUrl: (...args: unknown[]) => mocks.generateCoverImageUrl(...args),
    },
  }),
}));
vi.mock('@/store/themeStore', () => ({
  useThemeStore: (
    selector?: (s: {
      safeAreaInsets: { top: number; bottom: number; left: number; right: number };
      isDarkMode: boolean;
    }) => unknown,
  ) => {
    const state = {
      safeAreaInsets: { top: 0, bottom: 28, left: 0, right: 0 },
      isDarkMode: false,
    };
    return typeof selector === 'function' ? selector(state) : state;
  },
}));
vi.mock('@/store/libraryStore', () => {
  const hook = (selector: (s: { library: Book[] }) => unknown) =>
    selector({ library: mocks.library });
  hook.getState = () => ({
    library: mocks.library,
    getBookByHash: mocks.getBookByHash,
    upsertBook: mocks.upsertBook,
    setLibrary: mocks.setLibrary,
  });
  return { useLibraryStore: hook };
});
const translate = (key: string, opts?: Record<string, string | number>) =>
  opts ? key.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(opts[name] ?? '')) : key;

vi.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => translate,
}));
vi.mock('@/services/bookroom/discoverCoverLoader', () => ({
  useDiscoverCover: () => null,
}));
vi.mock('@/components/Dropdown', () => ({
  default: ({
    toggleButton,
    children,
  }: {
    toggleButton: React.ReactNode;
    children: React.ReactNode;
  }) => (
    <div>
      {toggleButton}
      {children}
    </div>
  ),
}));
vi.mock('@/components/Menu', () => ({
  default: ({ children }: { children: React.ReactNode }) => <ul role='menu'>{children}</ul>,
}));
vi.mock('@/components/Dialog', () => ({
  default: ({
    isOpen,
    title,
    children,
  }: {
    isOpen: boolean;
    title?: string;
    children: React.ReactNode;
  }) =>
    isOpen ? (
      <div role='dialog' aria-label={title}>
        {children}
      </div>
    ) : null,
}));
vi.mock('@/components/legado/search/useCatalogSources', () => ({
  useCatalogSources: () => ({
    sources: [],
    groups: [],
    loading: false,
    error: null,
    reload: vi.fn(),
  }),
  invalidateCatalogSourcesCache: (...args: unknown[]) =>
    mocks.invalidateCatalogSourcesCache(...args),
}));
vi.mock('@/services/bookroom/openBook', () => ({
  ensureBookRoomBookOnDevice: (...args: unknown[]) => mocks.ensureBookRoomBookOnDevice(...args),
  subscribeBookDownloadProgress: () => () => {},
}));
vi.mock('@/services/bookroom/discoverApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/bookroom/discoverApi')>();
  return {
    ...actual,
    fetchDiscoverCatalog: (...args: unknown[]) => mocks.fetchDiscoverCatalog(...args),
    fetchDiscoverSourceKinds: (...args: unknown[]) => mocks.fetchDiscoverSourceKinds(...args),
    fetchDiscoverBooks: (...args: unknown[]) => mocks.fetchDiscoverBooks(...args),
    fetchDiscoverBookInfo: (...args: unknown[]) => mocks.fetchDiscoverBookInfo(...args),
    streamDiscoverSearch: (...args: unknown[]) => mocks.streamDiscoverSearch(...args),
    rescrapeWork: (...args: unknown[]) => mocks.rescrapeWork(...args),
    batchLegadoSources: (...args: unknown[]) => mocks.batchLegadoSources(...args),
    deleteLegadoSource: (...args: unknown[]) => mocks.deleteLegadoSource(...args),
  };
});

const makeBook = (extra: Partial<Book> = {}): Book =>
  ({
    hash: 'h1',
    title: 'Test Book',
    author: 'Author',
    format: 'EPUB',
    createdAt: 1,
    updatedAt: 1,
    remote: 'bookroom',
    isSerial: true,
    ...extra,
  }) as Book;

describe('BookRoom Client Slice B audit fixes (P1-P3)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    sessionStorage.clear();
    mocks.library = [];
    sessionMocks.user = {
      id: 'u1',
      username: 'alice',
      isAdmin: false,
      createdAt: '2026-01-01T00:00:00Z',
    };
    sessionMocks.serverUrl = 'https://bookroom.example';
    routerMocks.searchParams = new URLSearchParams();
    mocks.fetchDiscoverCatalog.mockResolvedValue({ sources: [] });
    mocks.fetchDiscoverBooks.mockResolvedValue({ items: [], hasMore: false });
    mocks.fetchDiscoverSourceKinds.mockResolvedValue({ kinds: [] });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('C2-14 / E2-06: /discover loads kinds once under StrictMode with AbortSignal, applies toggle/select filters, and invalidates catalog cache on toTop/delete', async () => {
    mocks.fetchDiscoverCatalog.mockResolvedValue({
      sources: [
        {
          id: 'src_dyn',
          name: 'Dynamic Source',
          group: 'Main',
          enabledExplore: true,
          needsKindsLoad: true,
        },
        {
          id: 'src_flt',
          name: 'Filtered Source',
          group: 'Main',
          enabledExplore: true,
          kinds: [
            { title: 'VIP', type: 'toggle', url: 'vip=1' },
            { title: 'status', type: 'select', chars: ['all', 'finished'], default: 'all' },
            { title: 'Rank', type: 'url', url: 'https://site/rank?st={{status}}' },
          ],
        },
      ],
    });
    mocks.fetchDiscoverSourceKinds.mockResolvedValue({
      sourceId: 'src_dyn',
      kinds: [{ title: 'Hot', url: '/hot', type: 'url' }],
    });
    mocks.batchLegadoSources.mockResolvedValue(1);
    mocks.deleteLegadoSource.mockResolvedValue(undefined);

    const { container } = render(
      <StrictMode>
        <DiscoverPage />
      </StrictMode>,
    );

    // Bottom safe-area inset applied to <main> (C2-12)
    const main = container.querySelector('main')!;
    expect(main.style.paddingBottom).toContain('28px');

    // Expanding a needsKindsLoad source under StrictMode must call fetchDiscoverSourceKinds ONCE with AbortSignal
    fireEvent.click(await screen.findByRole('button', { name: /Dynamic Source/ }));
    await waitFor(() => expect(mocks.fetchDiscoverSourceKinds).toHaveBeenCalledTimes(1));
    expect(mocks.fetchDiscoverSourceKinds.mock.calls[0]?.[2]).toBeInstanceOf(AbortSignal);

    // Expanding Filtered Source, toggling VIP and choosing 'finished' wires filters into /discover/show URL
    fireEvent.click(screen.getByRole('button', { name: /Filtered Source/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'VIP' }));
    fireEvent.change(screen.getByRole('combobox', { name: 'status' }), {
      target: { value: 'finished' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Rank' }));
    expect(routerMocks.push).toHaveBeenCalledWith(
      expect.stringContaining(encodeURIComponent('https://site/rank?st=finished&VIP=vip%3D1')),
    );

    // To Top & Delete both invalidate catalog sources cache
    const toTopButtons = screen.getAllByText('To Top');
    fireEvent.click(toTopButtons[0]!);
    await waitFor(() => expect(mocks.invalidateCatalogSourcesCache).toHaveBeenCalledTimes(1));

    const deleteButtons = screen.getAllByText('Delete');
    fireEvent.click(deleteButtons[0]!);
    const dialog = await screen.findByRole('dialog', { name: 'Delete' });
    fireEvent.click(dialog.querySelector('button.btn-error')!);
    await waitFor(() => expect(mocks.invalidateCatalogSourcesCache).toHaveBeenCalledTimes(2));
  });

  it('C2-15: /book hides Full re-scrape for non-admin and disables TXT snapshot when detail is unavailable', async () => {
    routerMocks.searchParams = new URLSearchParams('source=s1&url=https%3A%2F%2Fa%2F1');
    mocks.fetchDiscoverBookInfo.mockResolvedValue({
      sourceId: 's1',
      sourceName: 'S1',
      sourceType: 0,
      bookUrl: 'https://a/1',
      name: 'Serial Novel',
      author: 'Auth',
      inLibrary: true,
      bookHash: 'h1',
      workId: 'w1',
      isSerial: true,
    });

    const { unmount } = render(<BookDetailPage />);
    await screen.findByText('Serial Novel');
    expect(screen.queryByText('Full re-scrape')).toBeNull();
    unmount();

    // Admin sees Full re-scrape
    sessionMocks.user = { ...sessionMocks.user!, isAdmin: true };
    const view2 = render(<BookDetailPage />);
    await screen.findByText('Serial Novel');
    expect(screen.getByText('Full re-scrape')).toBeTruthy();
    view2.unmount();

    // Detail unavailable disables "Import as TXT snapshot"
    mocks.fetchDiscoverBookInfo.mockRejectedValueOnce(
      new DiscoverApiError('not found', 404, 'not_found'),
    );
    render(<BookDetailPage />);
    await screen.findByText('Unable to load book');
    const txtItem = screen.getByText('Import as TXT snapshot').closest('button');
    expect(txtItem?.disabled).toBe(true);
  });

  it('C2-04 local-only cleanup: hash swap deletes only local old-hash file and never cloud', async () => {
    sessionMocks.user = { ...sessionMocks.user!, isAdmin: true };
    const oldBook = makeBook({ hash: 'old-h', isSerial: true });
    mocks.library = [oldBook];
    routerMocks.searchParams = new URLSearchParams('source=s1&url=https%3A%2F%2Fa%2F1');
    mocks.fetchDiscoverBookInfo.mockResolvedValue({
      sourceId: 's1',
      sourceName: 'S1',
      sourceType: 0,
      bookUrl: 'https://a/1',
      name: 'Test Book',
      author: 'Author',
      inLibrary: true,
      bookHash: 'old-h',
      workId: 'w1',
      isSerial: true,
    });
    mocks.rescrapeWork.mockResolvedValue({
      hash: 'new-h',
      oldHash: 'old-h',
      workId: 'w1',
      isSerial: true,
      format: 'epub',
      book: { hash: 'new-h', title: 'Test Book', authors: ['Author'], format: 'epub' },
    });

    render(<BookDetailPage />);
    await screen.findByText('Test Book');
    fireEvent.click(screen.getByText('Full re-scrape'));
    fireEvent.click(await screen.findByRole('button', { name: 'OK' }));

    await waitFor(() => expect(mocks.deleteBook).toHaveBeenCalledWith(oldBook, 'local'));
    expect(mocks.deleteBook).not.toHaveBeenCalledWith(expect.anything(), 'cloud');
    expect(mocks.deleteBook).not.toHaveBeenCalledWith(expect.anything(), 'both');
  });

  it('C2-15: /search uses h-dvh container and surfaces error feedback when opening local book fails', async () => {
    mocks.library = [makeBook({ hash: 'local-1', title: 'Local Novel' })];
    mocks.isBookAvailable.mockResolvedValue(false);
    mocks.ensureBookRoomBookOnDevice.mockRejectedValueOnce(new Error('offline'));

    const { container } = render(<SearchPage />);
    expect(container.firstElementChild?.className).toContain('h-dvh');

    fireEvent.click(screen.getByRole('button', { name: 'Local Novel' }));
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
    expect(mocks.ensureBookRoomBookOnDevice).toHaveBeenCalledWith(
      expect.anything(),
      'local-1',
      undefined,
      expect.any(AbortSignal),
    );
  });

  it('C2-16: loadMore retry does NOT wipe page 1 results and stopped incomplete page 1 hides Load more', async () => {
    let callCount = 0;
    const item1: DiscoverMergedWork = {
      key: 'k1',
      name: 'Book One',
      author: 'A',
      sourceType: 0,
      inLibrary: false,
      tier: 2,
      origins: [{ sourceId: 's1', sourceName: 'S1', sourceType: 0, bookUrl: 'https://s1/1' }],
    };
    const item2: DiscoverMergedWork = {
      key: 'k2',
      name: 'Book Two',
      author: 'B',
      sourceType: 0,
      inLibrary: false,
      tier: 2,
      origins: [{ sourceId: 's1', sourceName: 'S1', sourceType: 0, bookUrl: 'https://s1/2' }],
    };

    mocks.streamDiscoverSearch.mockImplementation(
      async (
        _q: string,
        opts: { page?: number },
        onEvent: (evt: DiscoverSearchStreamEvent) => void,
      ) => {
        callCount += 1;
        if (!opts.page || opts.page === 1) {
          onEvent({ type: 'results', sourceId: 's1', delta: true, items: [item1] });
          onEvent({ type: 'done', total: 1, searched: 1, page: 1, hasMore: true });
        } else if (callCount === 2) {
          throw new DiscoverApiError('page 2 failed', 502, 'upstream_error');
        } else {
          onEvent({ type: 'results', sourceId: 's1', delta: true, items: [item2] });
          onEvent({ type: 'done', total: 1, searched: 1, page: 2, hasMore: false });
        }
      },
    );

    render(
      <SearchResults
        query='Book'
        immediateNonce={1}
        books={[]}
        scope=''
        precision={false}
        onScopeChange={() => {}}
        onPrecisionChange={() => {}}
        onOpenLocalBook={() => {}}
      />,
    );

    await screen.findByText('Book One');
    fireEvent.click(await screen.findByRole('button', { name: 'Load more' }));
    await screen.findByRole('alert');

    // Retry must retry page 2 without wiping Book One
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await screen.findByText('Book Two');
    expect(screen.getByText('Book One')).toBeTruthy();
    expect(mocks.streamDiscoverSearch.mock.calls[2]?.[1]).toMatchObject({ page: 2 });

    // Stopping incomplete page 1 must NOT enable Load more
    mocks.streamDiscoverSearch.mockImplementationOnce(
      async (
        _q: string,
        opts: { signal?: AbortSignal },
        onEvent: (evt: DiscoverSearchStreamEvent) => void,
      ) => {
        onEvent({ type: 'results', sourceId: 's1', delta: true, items: [item1] });
        await new Promise<void>((_res, rej) => {
          opts.signal?.addEventListener('abort', () => {
            const err = new Error('Aborted');
            err.name = 'AbortError';
            rej(err);
          });
        });
      },
    );
    const { result } = renderHook(() =>
      useUnifiedSearch({
        query: 'Partial',
        books: [],
        enabled: true,
        isAuthenticated: true,
        immediateNonce: 1,
      }),
    );
    await waitFor(() => expect(result.current.remoteWorks).toHaveLength(1));
    act(() => result.current.stop());
    expect(result.current.page1Completed).toBe(false);
    expect(result.current.hasMore).toBe(false);
  });

  it('C2-02 + C2-12: /discover/show keeps audio and text works sharing work.key without duplicate React keys and applies bottom inset', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    routerMocks.searchParams = new URLSearchParams('source=s1&url=/rank&title=Rank');
    mocks.fetchDiscoverBooks.mockResolvedValue({
      items: [
        {
          key: 'shared|auth',
          name: 'Shared Work',
          author: 'Auth',
          sourceType: 1,
          format: 'LEGADOAUDIO',
          origins: [{ sourceId: 'a1', sourceName: 'A1', sourceType: 1, bookUrl: 'https://a1/1' }],
        },
        {
          key: 'shared|auth',
          name: 'Shared Work',
          author: 'Auth',
          sourceType: 0,
          format: 'EPUB',
          origins: [{ sourceId: 't1', sourceName: 'T1', sourceType: 0, bookUrl: 'https://t1/1' }],
        },
      ],
      hasMore: false,
    });

    const { container } = render(<DiscoverShowPage />);
    await waitFor(() => expect(screen.getAllByText('Shared Work')).toHaveLength(2));
    expect(container.querySelector('main')?.style.paddingBottom).toBe('28px');

    const dupWarnings = errorSpy.mock.calls.filter((args) =>
      args.some((a) => typeof a === 'string' && a.includes('same key')),
    );
    expect(dupWarnings).toHaveLength(0);
  });

  it('C2-05 + C3-01/C3-04: importDiscoverBook stops immediately on event:error and runLegadoLoginAction supports options with actionIndex and signal', async () => {
    const enc = new TextEncoder();
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          enc.encode(
            'event: error\ndata: {"code":"rate_limited","status":429,"detail":"slow"}\n\n',
          ),
        );
        // Deliberately never close stream — must stop immediately on error frame without hanging!
      },
      cancel() {
        cancelled = true;
      },
    });
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }),
    );

    await expect(
      importDiscoverBook(
        { sourceId: 's1', bookUrl: 'https://a/1', format: 'epub' },
        { onProgress: () => {} },
      ),
    ).rejects.toMatchObject({ name: 'DiscoverApiError', code: 'rate_limited', status: 429 });
    expect(cancelled).toBe(true);

    // runLegadoLoginAction options signature + signal
    const controller = new AbortController();
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    fetchSpy.mockClear();
    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: true, message: 'done' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    await runLegadoLoginAction(
      'src_1',
      { user: 'a' },
      { actionIndex: 2, signal: controller.signal },
    );
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const reqInit = fetchSpy.mock.calls[0]?.[1];
    expect(JSON.parse(String(reqInit?.body))).toEqual({
      infoMap: { user: 'a' },
      action: '',
      actionIndex: 2,
    });
  });

  it('C2-08: bookHandoff evicts expired entries and enforces LRU cap', () => {
    const nowSpy = vi.spyOn(Date, 'now');
    nowSpy.mockReturnValue(1_000_000);
    saveBookHandoff({
      key: 'expired-k',
      name: 'Old',
      sourceType: 0,
      inLibrary: false,
      tier: 1,
      origins: [{ sourceId: 's1', sourceName: 'S1', bookUrl: 'https://a/old' }],
    });
    // Advance past 24h TTL
    nowSpy.mockReturnValue(1_000_000 + 25 * 60 * 60 * 1000);
    expect(loadBookHandoff('expired-k')).toBeNull();

    // Save 55 distinct entries -> oldest evicted to stay within 50 cap
    for (let i = 0; i < 55; i++) {
      nowSpy.mockReturnValue(200_000_000 + i * 1000);
      saveBookHandoff({
        key: `k-${i}`,
        name: `Book ${i}`,
        sourceType: 0,
        inLibrary: false,
        tier: 1,
        origins: [{ sourceId: 's1', sourceName: 'S1', bookUrl: `https://a/${i}` }],
      });
    }
    expect(loadBookHandoff('k-0')).toBeNull();
    expect(loadBookHandoff('k-54')?.name).toBe('Book 54');
  });
});
