import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { DiscoverMergedWork } from '@/services/bookroom/discoverApi';
import type { Book } from '@/types/book';

const routerMock = vi.hoisted(() => ({
  push: vi.fn(),
  replace: vi.fn(),
  back: vi.fn(),
}));

const searchParamsState = vi.hoisted(() => ({
  value: new URLSearchParams(),
}));

vi.mock('next/navigation', () => ({
  useSearchParams: () => searchParamsState.value,
}));

vi.mock('@/hooks/useAppRouter', () => ({
  useAppRouter: () => routerMock,
}));

vi.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => (key: string, params?: Record<string, unknown>) => {
    if (!params) return key;
    return Object.entries(params).reduce(
      (acc, [k, v]) => acc.replaceAll(`{{${k}}}`, String(v)),
      key,
    );
  },
}));

const envMocks = vi.hoisted(() => ({
  appService: {
    hasContextMenu: false,
    isMobile: false,
    isIOSApp: false,
    appPlatform: 'web',
    loadLibraryBooks: vi.fn(async () => [] as Book[]),
    saveLibraryBooks: vi.fn(async () => {}),
    generateCoverImageUrl: vi.fn(async () => ''),
  },
}));

vi.mock('@/context/EnvContext', () => ({
  useEnv: () => ({
    envConfig: { getAppService: async () => envMocks.appService },
    appService: envMocks.appService,
  }),
}));

vi.mock('@/context/AuthContext', () => ({
  useAuth: () => ({ user: { id: 'u1' }, token: 'tok' }),
}));

vi.mock('@/store/themeStore', () => ({
  useThemeStore: () => ({ safeAreaInsets: { top: 0, bottom: 0 } }),
}));

vi.mock('@/services/bookroom/discoverCoverLoader', () => ({
  useDiscoverCover: () => null,
}));

const discoverMocks = vi.hoisted(() => ({
  listLegadoSourcesSummary: vi.fn(),
  listLegadoSourceIds: vi.fn(async () => ({ ids: [], total: 0 })),
  listLegadoSourceGroups: vi.fn(async () => []),
  fetchDiscoverCatalog: vi.fn(async () => ({ sources: [] })),
  fetchDiscoverBookInfo: vi.fn(),
  importDiscoverBook: vi.fn(),
  switchWorkAudioSource: vi.fn(),
  streamDiscoverSearch: vi.fn(async () => {}),
}));

vi.mock('@/services/bookroom/discoverApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/bookroom/discoverApi')>();
  return {
    ...actual,
    listLegadoSourcesSummary: discoverMocks.listLegadoSourcesSummary,
    listLegadoSourceIds: discoverMocks.listLegadoSourceIds,
    listLegadoSourceGroups: discoverMocks.listLegadoSourceGroups,
    fetchDiscoverCatalog: discoverMocks.fetchDiscoverCatalog,
    fetchDiscoverBookInfo: discoverMocks.fetchDiscoverBookInfo,
    importDiscoverBook: discoverMocks.importDiscoverBook,
    switchWorkAudioSource: discoverMocks.switchWorkAudioSource,
    streamDiscoverSearch: discoverMocks.streamDiscoverSearch,
  };
});

import SourcesPage from '@/app/sources/page';
import BookDetailPage from '@/app/book/page';
import SearchBookRow from '@/components/legado/SearchBookRow';
import SearchResults from '@/components/legado/search/SearchResults';
import { saveBookHandoff } from '@/components/legado/search/bookHandoff';
import { useLibraryStore } from '@/store/libraryStore';

describe('Legado audio UI integration', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sessionStorage.clear();
    useLibraryStore.getState().setLibrary([]);
    searchParamsState.value = new URLSearchParams();
  });

  afterEach(() => {
    cleanup();
  });

  it('filters /sources by sourceType and renders Audio/File badges', async () => {
    discoverMocks.listLegadoSourcesSummary.mockResolvedValue({
      items: [
        {
          sourceId: 's_audio',
          bookSourceUrl: 'https://a.example',
          bookSourceName: 'Audio Source',
          bookSourceGroup: 'Listen',
          bookSourceType: 1,
          enabled: true,
          enabledExplore: true,
          hasLoginUi: false,
          customOrder: 0,
        },
        {
          sourceId: 's_file',
          bookSourceUrl: 'https://f.example',
          bookSourceName: 'File Source',
          bookSourceGroup: 'Files',
          bookSourceType: 3,
          enabled: true,
          enabledExplore: false,
          hasLoginUi: false,
          customOrder: 1,
        },
      ],
      total: 2,
    });

    render(<SourcesPage />);
    await waitFor(() => expect(screen.getByText('Audio Source')).toBeTruthy());
    expect(screen.getAllByText('Audio').length).toBeGreaterThanOrEqual(2);
    expect(screen.getAllByText('File').length).toBeGreaterThanOrEqual(2);

    fireEvent.click(screen.getByRole('tab', { name: 'Audio' }));
    await waitFor(() =>
      expect(discoverMocks.listLegadoSourcesSummary).toHaveBeenLastCalledWith(
        expect.objectContaining({ sourceType: 1 }),
      ),
    );
  });

  it('renders Audio badge in SearchBookRow and mediaType pills in SearchResults', () => {
    const audioWork: DiscoverMergedWork = {
      key: 'w_audio',
      name: 'Three Body Audio',
      author: 'Cixin Liu',
      sourceType: 1,
      inLibrary: false,
      tier: 4,
      origins: [{ sourceId: 's_a', sourceName: 'AudioSrc', sourceType: 1, bookUrl: 'https://a/1' }],
    };
    const { rerender } = render(<SearchBookRow book={audioWork} onSelect={vi.fn()} />);
    expect(screen.getByText('Audio')).toBeTruthy();

    const onMediaTypeChange = vi.fn();
    rerender(
      <SearchResults
        query='Three Body'
        books={[]}
        scope=''
        precision={false}
        mediaType='all'
        onScopeChange={vi.fn()}
        onPrecisionChange={vi.fn()}
        onMediaTypeChange={onMediaTypeChange}
        onOpenLocalBook={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('tab', { name: 'Audio' }));
    expect(onMediaTypeChange).toHaveBeenCalledWith('audio');
  });

  it('handles /book audio mode: hides TXT snapshot, imports audio, navigates to /player, and filters origins strictly to sourceType===1', async () => {
    const handoffWork: DiscoverMergedWork = {
      key: 'k_audio',
      name: 'Audiobook One',
      author: 'Author A',
      sourceType: 1,
      inLibrary: true,
      bookHash: 'h_audio_1',
      workId: 'wk_audio_1',
      format: 'LEGADOAUDIO',
      tier: 4,
      origins: [
        { sourceId: 's_a1', sourceName: 'Audio Src 1', sourceType: 1, bookUrl: 'https://a1/1' },
        { sourceId: 's_a2', sourceName: 'Audio Src 2', sourceType: 1, bookUrl: 'https://a2/1' },
        { sourceId: 's_t1', sourceName: 'Text Src 1', sourceType: 0, bookUrl: 'https://t1/1' },
      ],
    };
    saveBookHandoff(handoffWork);
    searchParamsState.value = new URLSearchParams(
      'source=s_a1&url=https%3A%2F%2Fa1%2F1&key=k_audio',
    );
    discoverMocks.fetchDiscoverBookInfo.mockResolvedValue({
      name: 'Audiobook One',
      author: 'Author A',
      sourceId: 's_a1',
      sourceName: 'Audio Src 1',
      sourceType: 1,
      bookUrl: 'https://a1/1',
      inLibrary: true,
      bookHash: 'h_audio_1',
      workId: 'wk_audio_1',
      format: 'LEGADOAUDIO',
    });
    discoverMocks.switchWorkAudioSource.mockResolvedValue({
      workId: 'wk_audio_1',
      bookHash: 'h_audio_1',
      title: 'Audiobook One',
      sourceId: 's_a2',
      bookUrl: 'https://a2/1',
      totalChapters: 50,
      lastCheckedAt: 1,
      lastUpdatedAt: 1,
      chapters: [],
    });

    render(<BookDetailPage />);
    await waitFor(() => expect(screen.getByText('Start listening')).toBeTruthy());
    expect(screen.queryByText('Import as TXT snapshot')).toBeNull();

    // Tapping Start listening goes directly to /player.
    fireEvent.click(screen.getByText('Start listening'));
    expect(routerMock.push).toHaveBeenCalledWith('/player?id=h_audio_1', undefined);

    // Change Origin dialog shows only sourceType === 1 origins and calls switchWorkAudioSource.
    fireEvent.click(screen.getByRole('button', { name: 'Change Origin' }));
    await waitFor(() => expect(screen.getByText('Audio Src 2')).toBeTruthy());
    expect(screen.queryByText('Text Src 1')).toBeNull();
    fireEvent.click(screen.getByText('Audio Src 2'));
    await waitFor(() =>
      expect(discoverMocks.switchWorkAudioSource).toHaveBeenCalledWith(
        'wk_audio_1',
        {
          sourceId: 's_a2',
          bookUrl: 'https://a2/1',
        },
        expect.any(AbortSignal),
      ),
    );
  });

  it('imports unshelved audio book with format=audio and navigates to /player', async () => {
    searchParamsState.value = new URLSearchParams('source=s_a1&url=https%3A%2F%2Fa1%2Fnew');
    discoverMocks.fetchDiscoverBookInfo.mockResolvedValue({
      name: 'Fresh Audio',
      author: 'Narrator',
      sourceId: 's_a1',
      sourceName: 'Audio Src 1',
      sourceType: 1,
      bookUrl: 'https://a1/new',
      inLibrary: false,
    });
    discoverMocks.importDiscoverBook.mockResolvedValue({
      workId: 'wk_new',
      hash: 'h_new',
      bookHash: 'h_new',
      format: 'LEGADOAUDIO',
      chapterCount: 80,
      isSerial: false,
      book: {
        hash: 'h_new',
        title: 'Fresh Audio',
        author: 'Narrator',
        format: 'LEGADOAUDIO',
      },
    });

    render(<BookDetailPage />);
    await waitFor(() => expect(screen.getByText('Start listening')).toBeTruthy());
    fireEvent.click(screen.getByText('Start listening'));
    await waitFor(() =>
      expect(discoverMocks.importDiscoverBook).toHaveBeenCalledWith(
        expect.objectContaining({
          sourceId: 's_a1',
          bookUrl: 'https://a1/new',
          format: 'audio',
        }),
        expect.anything(),
      ),
    );
    await waitFor(() =>
      expect(routerMock.push).toHaveBeenCalledWith('/player?id=h_new', undefined),
    );
  });
});
