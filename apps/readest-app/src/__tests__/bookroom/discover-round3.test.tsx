// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import BookDetailPage from '@/app/book/page';
import DiscoverPage from '@/app/discover/page';
import SearchPage from '@/app/search/page';
import {
  addSearchHistoryEntry,
  clearSearchHistory,
  loadSearchHistory,
  removeSearchHistoryEntry,
} from '@/components/legado/search/searchPrefs';
import UnifiedSearchResults from '@/app/library/components/UnifiedSearchResults';
import type { DiscoverSearchStreamEvent } from '@/services/bookroom/discoverApi';

const routerMocks = vi.hoisted(() => ({
  push: vi.fn(),
  replace: vi.fn(),
  back: vi.fn(),
  searchParams: new URLSearchParams(),
}));

const mocks = vi.hoisted(() => ({
  fetchDiscoverCatalog: vi.fn(),
  fetchDiscoverSourceKinds: vi.fn(),
  fetchDiscoverBooks: vi.fn(),
  fetchDiscoverBookInfo: vi.fn(),
  streamDiscoverSearch: vi.fn(),
  importDiscoverBook: vi.fn(),
  checkWorkUpdate: vi.fn(),
  rescrapeWork: vi.fn(),
  batchLegadoSources: vi.fn(),
  deleteLegadoSource: vi.fn(),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => routerMocks,
  useSearchParams: () => routerMocks.searchParams,
}));

vi.mock('@/hooks/useAppRouter', () => ({
  useAppRouter: () => routerMocks,
}));

vi.mock('@/context/AuthContext', () => ({
  useAuth: () => ({ token: 'tok', user: { id: 'u1' } }),
}));

vi.mock('@/context/EnvContext', () => ({
  useEnv: () => ({ appService: null, envConfig: {} }),
}));

vi.mock('@/store/themeStore', () => ({
  useThemeStore: (
    selector?: (s: { safeAreaInsets: { top: number }; isDarkMode: boolean }) => unknown,
  ) => {
    const state = { safeAreaInsets: { top: 0 }, isDarkMode: false };
    return typeof selector === 'function' ? selector(state) : state;
  },
}));

vi.mock('@/store/libraryStore', () => ({
  useLibraryStore: (selector: (s: { library: unknown[] }) => unknown) => selector({ library: [] }),
}));

const translate = (key: string, opts?: Record<string, string | number>) => {
  if (!opts) return key;
  return key.replace(/\{\{(\w+)\}\}/g, (_, name: string) =>
    opts[name] !== undefined ? String(opts[name]) : '',
  );
};

vi.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => translate,
}));

vi.mock('@/services/bookroom/discoverCoverLoader', () => ({
  useDiscoverCover: () => null,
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
    importDiscoverBook: (...args: unknown[]) => mocks.importDiscoverBook(...args),
    checkWorkUpdate: (...args: unknown[]) => mocks.checkWorkUpdate(...args),
    rescrapeWork: (...args: unknown[]) => mocks.rescrapeWork(...args),
    batchLegadoSources: (...args: unknown[]) => mocks.batchLegadoSources(...args),
    deleteLegadoSource: (...args: unknown[]) => mocks.deleteLegadoSource(...args),
  };
});

describe('Legado Discover / Search / Book pages', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    window.sessionStorage.clear();
    routerMocks.searchParams = new URLSearchParams();
    mocks.fetchDiscoverCatalog.mockResolvedValue({ sources: [] });
    mocks.fetchDiscoverBooks.mockResolvedValue({ items: [], total: 0 });
    mocks.fetchDiscoverSourceKinds.mockResolvedValue({ kinds: [] });
  });

  afterEach(() => {
    cleanup();
  });

  it('retains availableTotal across subsequent progress events and merges delta results in SearchPage', async () => {
    let emitEvent!: (evt: DiscoverSearchStreamEvent) => void;
    let resolveStream!: () => void;

    mocks.streamDiscoverSearch.mockImplementation(
      (_q: string, _opts: unknown, onEvent: (evt: DiscoverSearchStreamEvent) => void) =>
        new Promise<void>((resolve) => {
          emitEvent = onEvent;
          resolveStream = resolve;
        }),
    );

    routerMocks.searchParams = new URLSearchParams('key=%E4%B8%89%E4%BD%93');
    render(<SearchPage />);

    await waitFor(() => expect(mocks.streamDiscoverSearch).toHaveBeenCalledTimes(1));

    await act(async () => {
      emitEvent({
        type: 'progress',
        searched: 1,
        total: 32,
        availableTotal: 100,
        capped: true,
      });
      emitEvent({
        type: 'results',
        sourceId: 's1',
        delta: true,
        items: [
          {
            key: 'k1',
            name: '三体',
            author: '刘慈欣',
            tier: 1,
            inLibrary: false,
            origins: [{ sourceId: 's1', sourceName: '源1', bookUrl: 'https://a/1' }],
          },
        ],
      });
    });

    expect(
      screen.getByText('Searched 1 of 100 sources. Narrow the search scope to search the rest.'),
    ).toBeTruthy();
    expect(screen.getByText('三体')).toBeTruthy();

    // Subsequent progress omits availableTotal and capped: MUST retain availableTotal=100.
    await act(async () => {
      emitEvent({
        type: 'progress',
        searched: 2,
        total: 32,
      });
      emitEvent({
        type: 'results',
        sourceId: 's2',
        delta: true,
        items: [
          {
            key: 'k2',
            name: '三体II',
            author: '刘慈欣',
            tier: 1,
            inLibrary: false,
            origins: [{ sourceId: 's2', sourceName: '源2', bookUrl: 'https://a/2' }],
          },
        ],
      });
    });

    expect(
      screen.getByText('Searched 2 of 100 sources. Narrow the search scope to search the rest.'),
    ).toBeTruthy();
    expect(screen.getByText('三体')).toBeTruthy();
    expect(screen.getByText('三体II')).toBeTruthy();

    await act(async () => {
      emitEvent({ type: 'done', searched: 32, total: 32 });
      resolveStream();
    });
  });

  it('persists local search history add / delete / clear', () => {
    let h = addSearchHistoryEntry([], '三体');
    h = addSearchHistoryEntry(h, '凡人修仙传');
    h = addSearchHistoryEntry(h, '三体');
    expect(h).toEqual(['三体', '凡人修仙传']);
    expect(loadSearchHistory()).toEqual(['三体', '凡人修仙传']);

    h = removeSearchHistoryEntry(h, '三体');
    expect(h).toEqual(['凡人修仙传']);
    expect(loadSearchHistory()).toEqual(['凡人修仙传']);

    h = clearSearchHistory();
    expect(h).toEqual([]);
    expect(loadSearchHistory()).toEqual([]);
  });

  it('pins BookRoom 书库 first on /discover and navigates to /discover/show on kind tap', async () => {
    mocks.fetchDiscoverCatalog.mockResolvedValue({
      sources: [
        {
          id: 'src_1',
          name: '源A',
          group: '精选',
          kinds: [{ title: '玄幻', url: '/xh', type: 'url' }],
        },
        {
          id: 'library',
          name: 'BookRoom 书库',
          kinds: [{ title: '全部书籍', url: 'all', type: 'url' }],
        },
      ],
    });

    render(<DiscoverPage />);
    const libBtn = await screen.findByText('BookRoom 书库');
    const srcBtn = screen.getByText('源A');
    expect(libBtn.compareDocumentPosition(srcBtn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    // BookRoom 书库 starts expanded; tapping its kind opens /discover/show.
    fireEvent.click(screen.getByRole('button', { name: '全部书籍' }));
    expect(routerMocks.push).toHaveBeenCalledWith(
      '/discover/show?source=library&url=all&title=%E5%85%A8%E9%83%A8%E4%B9%A6%E7%B1%8D',
    );
  });

  it('maps /book actions for file sources (Download) and in-library serials (Refresh / Full re-scrape)', async () => {
    routerMocks.searchParams = new URLSearchParams('source=s_file&url=https%3A%2F%2Fa%2Ffile');
    mocks.fetchDiscoverBookInfo.mockResolvedValueOnce({
      sourceId: 's_file',
      sourceName: '文件源',
      sourceType: 3,
      bookUrl: 'https://a/file',
      name: '示例书',
      author: '作者',
      inLibrary: false,
    });

    const { unmount } = render(<BookDetailPage />);
    expect(await screen.findByRole('button', { name: 'Download' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Start reading' })).toBeTruthy();
    unmount();

    routerMocks.searchParams = new URLSearchParams('source=s_txt&url=https%3A%2F%2Fa%2Fserial');
    mocks.fetchDiscoverBookInfo.mockResolvedValueOnce({
      sourceId: 's_txt',
      sourceName: '连载源',
      sourceType: 0,
      bookUrl: 'https://a/serial',
      name: '连载书',
      author: '作者',
      inLibrary: true,
      bookHash: 'hash123',
      workId: 'work123',
      isSerial: true,
    });

    render(<BookDetailPage />);
    expect(await screen.findByRole('button', { name: 'In Bookshelf' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Start reading' })).toBeTruthy();
  });

  it('renders the shared SearchResults inside UnifiedSearchResults for bookshelf all-search', async () => {
    mocks.streamDiscoverSearch.mockImplementation(
      async (_q: string, _opts: unknown, onEvent: (evt: DiscoverSearchStreamEvent) => void) => {
        onEvent({
          type: 'results',
          sourceId: 's1',
          delta: true,
          items: [
            {
              key: 'r1',
              name: '远端命中',
              author: '某人',
              tier: 1,
              inLibrary: false,
              origins: [{ sourceId: 's1', sourceName: '源1', bookUrl: 'https://a/r1' }],
            },
          ],
        });
        onEvent({ type: 'done', searched: 1, total: 1 });
      },
    );

    render(
      <UnifiedSearchResults
        books={[]}
        query='远端'
        immediateNonce={1}
        onOpenLocalBook={vi.fn()}
        onSearchContents={vi.fn()}
      />,
    );

    expect(await screen.findByText('远端命中')).toBeTruthy();
  });
});
