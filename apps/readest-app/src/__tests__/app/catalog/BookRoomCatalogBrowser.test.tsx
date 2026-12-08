// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import BookRoomCatalogBrowser from '@/app/opds/components/BookRoomCatalogBrowser';
import { formatExploreSourceBadge } from '@/app/opds/components/bookroomCatalogHelpers';
import { useLibraryStore } from '@/store/libraryStore';
import { useSearchSourceStore } from '@/store/searchSourceStore';
import type { SearchSource } from '@/types/searchSource';

const h = vi.hoisted(() => ({
  getExploreCatalog: vi.fn(),
  getExploreKinds: vi.fn(),
  listExploreBooks: vi.fn(),
  listLibraryBooks: vi.fn(),
  listExternalBooks: vi.fn(),
  listExternalSubSources: vi.fn(),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }),
  useSearchParams: () => new URLSearchParams('protocol=bookroom&source=ext-brs'),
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
  useOptionalAuth: () => null,
}));
vi.mock('@/components/BookCover', () => ({
  default: () => <div data-testid='cover' />,
}));

vi.mock('@/services/bookroom/exploreClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/bookroom/exploreClient')>();
  return {
    ...actual,
    getExploreCatalog: (...args: unknown[]) => h.getExploreCatalog(...args),
    getExploreKinds: (...args: unknown[]) => h.getExploreKinds(...args),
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
    listExternalSubSources: (...args: unknown[]) => h.listExternalSubSources(...args),
  };
});

const externalSource: SearchSource = {
  id: 'ext-brs',
  name: 'BookRoom Search',
  url: 'https://bs.example.com',
  enabled: true,
  anonymous: true,
};

describe('BookRoomCatalogBrowser UAA discovery & clean online library', () => {
  beforeEach(() => {
    localStorage.clear();
    h.getExploreCatalog.mockReset();
    h.getExploreKinds.mockReset();
    h.listExploreBooks.mockReset();
    h.listLibraryBooks.mockReset();
    h.listExternalBooks.mockReset();
    h.listExternalSubSources.mockReset();
    h.listExternalSubSources.mockResolvedValue({ items: [], total: 0 });
    useLibraryStore.getState().setLibrary([]);
    useSearchSourceStore.setState({ sources: [externalSource] });
  });

  afterEach(() => {
    cleanup();
  });

  it('shows a clean non-error empty state when explore/catalog and /sources are both empty', async () => {
    h.getExploreCatalog.mockResolvedValueOnce({
      protocolVersion: 1,
      mode: 'passthrough',
      sources: [],
    });

    const onClose = vi.fn();
    render(<BookRoomCatalogBrowser onClose={onClose} />);

    await waitFor(() =>
      expect(screen.getByText('This search source only supports keyword search.')).toBeTruthy(),
    );
    expect(
      screen.getByText('Use the library search bar to search books across its channels.'),
    ).toBeTruthy();
    expect(h.listExploreBooks).not.toHaveBeenCalled();
    expect(h.listExternalBooks).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Back to Library' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('renders Aggregated Search Sources, UAA, ZLIB, and each Legado book source as collapsible bubble sections without preloading books', async () => {
    h.listExternalSubSources.mockResolvedValueOnce({
      items: [
        {
          id: 'uaa',
          name: 'UAA小说',
          kind: 'catalog',
          enabled: true,
          status: 'active',
          supportsSearch: true,
          supportsExplore: false,
        },
        {
          id: 'zlib',
          name: 'Z-Library',
          kind: 'catalog',
          enabled: true,
          status: 'active',
          supportsSearch: true,
          supportsExplore: false,
        },
        {
          id: 'qm1000',
          name: '阡陌居',
          kind: 'catalog',
          enabled: true,
          status: 'active',
          supportsSearch: true,
          supportsExplore: false,
        },
        {
          id: 'leg_1',
          name: '笔趣阁',
          kind: 'legado',
          group: '小说',
          enabled: true,
          status: 'active',
          supportsSearch: true,
          supportsExplore: true,
        },
      ],
      total: 4,
    });
    h.getExploreCatalog.mockResolvedValueOnce({
      protocolVersion: 1,
      mode: 'passthrough',
      sources: [
        { id: 'zlib', name: 'Z-Library', kind: 'catalog', hasKinds: false },
        { id: 'uaa', name: 'UAA', kind: 'catalog', hasKinds: false },
        { id: 'leg_1', name: '笔趣阁', group: '小说', kind: 'legado', hasKinds: true },
      ],
    });
    h.getExploreKinds.mockResolvedValueOnce({
      sourceId: 'leg_1',
      sourceName: '笔趣阁',
      kinds: [
        { id: 'sec_1', title: '排行榜', type: 'section' },
        { id: 'k_hot', title: '玄幻排行', type: 'url' },
        { id: 'k_new', title: '最新完结', type: 'url' },
      ],
    });
    h.listExploreBooks.mockResolvedValueOnce({
      items: [
        {
          hash: 'leg-1',
          format: 'TXT',
          size: 1024,
          title: '凡人修仙传',
          authors: ['忘语'],
          tags: [],
          hasCover: false,
          addedAt: '2026-01-01T00:00:00Z',
          updatedAt: '2026-01-01T00:00:00Z',
        },
      ],
      total: 1,
    });

    render(<BookRoomCatalogBrowser onClose={vi.fn()} />);

    // Renders all 4 sections cleanly and NEVER preloads books before clicking a bubble!
    await waitFor(() => expect(screen.getByTestId('catalog-section-aggregator')).toBeTruthy());
    expect(screen.getByTestId('catalog-section-uaa')).toBeTruthy();
    expect(screen.getByTestId('catalog-section-zlib')).toBeTruthy();
    const legadoSection = screen.getByTestId('catalog-section-source-leg_1');
    await waitFor(() =>
      expect(within(legadoSection).getByRole('button', { name: '玄幻排行' })).toBeTruthy(),
    );

    expect(h.listExploreBooks).not.toHaveBeenCalled();
    expect(h.listExternalBooks).not.toHaveBeenCalled();

    // Clicking a Legado explore bubble loads books and shows results bar + single SortMenu
    fireEvent.click(within(legadoSection).getByRole('button', { name: '玄幻排行' }));
    await waitFor(() => expect(screen.getByText('凡人修仙传')).toBeTruthy());
    expect(h.listExploreBooks).toHaveBeenCalledWith(
      { kind: 'external', source: externalSource },
      expect.objectContaining({ sourceId: 'leg_1', kindId: 'k_hot' }),
      expect.any(AbortSignal),
    );
    expect(screen.getByRole('button', { name: 'Sort by' })).toBeTruthy();

    // Clicking Back to Discover returns cleanly to the bubbles view
    fireEvent.click(screen.getByRole('button', { name: 'Back to Discover' }));
    expect(screen.getByTestId('catalog-discovery-view')).toBeTruthy();
  });

  it('deduplicates secondary source badges in en, zh-CN, zh-TW and omits redundant Z-Library badge', async () => {
    // Pure helper regression assertions across languages
    expect(formatExploreSourceBadge('legado', '阅读书源', '阅读书源', '笔趣阁')).toBe('阅读书源');
    expect(formatExploreSourceBadge('legado', 'Book Source', 'Book Source', 'Biquge')).toBe(
      'Book Source',
    );
    expect(formatExploreSourceBadge('legado', '閱讀書源', '閱讀書源', '筆趣閣')).toBe('閱讀書源');
    expect(formatExploreSourceBadge('legado', 'Book Source', '阅读书源', '笔趣阁')).toBe(
      'Book Source',
    );
    expect(formatExploreSourceBadge('legado', '阅读书源', '阅读书源,玄幻', '笔趣阁')).toBe(
      '阅读书源 · 玄幻',
    );
    expect(formatExploreSourceBadge('legado', 'Book Source', 'Fantasy', 'Biquge')).toBe(
      'Book Source · Fantasy',
    );
    expect(formatExploreSourceBadge('legado', '阅读书源', undefined, '笔趣阁')).toBe('阅读书源');
    expect(formatExploreSourceBadge('catalog', 'Book Source', 'Z-Library', 'Z-Library')).toBe(
      undefined,
    );

    // Component-level regression test: Legado groups matching 'Book Source' / '阅读书源' and Z-Library
    h.listExternalSubSources.mockResolvedValueOnce({
      items: [
        {
          id: 'zlib',
          name: 'Z-Library',
          kind: 'catalog',
          enabled: true,
          status: 'active',
          supportsSearch: true,
          supportsExplore: true,
        },
        {
          id: 'leg_zh',
          name: '笔趣阁',
          kind: 'legado',
          group: '阅读书源',
          enabled: true,
          status: 'active',
          supportsSearch: true,
          supportsExplore: true,
        },
        {
          id: 'leg_en',
          name: 'NovelHub',
          kind: 'legado',
          group: 'Book Source',
          enabled: true,
          status: 'active',
          supportsSearch: true,
          supportsExplore: true,
        },
      ],
      total: 3,
    });
    h.getExploreCatalog.mockResolvedValueOnce({
      protocolVersion: 1,
      mode: 'passthrough',
      sources: [
        { id: 'zlib', name: 'Z-Library', kind: 'catalog', hasKinds: false },
        { id: 'leg_zh', name: '笔趣阁', group: '阅读书源', kind: 'legado', hasKinds: true },
        { id: 'leg_en', name: 'NovelHub', group: 'Book Source', kind: 'legado', hasKinds: true },
      ],
    });
    h.getExploreKinds.mockImplementation(async (_target, opts: { sourceId: string }) => ({
      sourceId: opts.sourceId,
      sourceName: opts.sourceId === 'leg_zh' ? '笔趣阁' : 'NovelHub',
      kinds: [
        { id: 'k1', title: '玄幻', type: 'url' },
        { id: 'k2', title: '仙侠', type: 'url' },
      ],
    }));

    render(<BookRoomCatalogBrowser onClose={vi.fn()} />);

    const legZh = await waitFor(() => screen.getByTestId('catalog-section-source-leg_zh'));
    const legEn = screen.getByTestId('catalog-section-source-leg_en');
    const zlibSec = screen.getByTestId('catalog-section-zlib');

    expect(legZh.textContent).not.toMatch(/阅读书源\s*·\s*阅读书源|Book Source\s*·\s*阅读书源/);
    expect(legEn.textContent).not.toMatch(/Book Source\s*·\s*Book Source/);
    expect(within(legEn).getByText('Book Source')).toBeTruthy();

    // Z-Library section title is 'Z-Library'; it must NOT render a duplicate 'Z-Library' badge next to it
    expect(within(zlibSec).getAllByText('Z-Library')).toHaveLength(1);
  });
});
