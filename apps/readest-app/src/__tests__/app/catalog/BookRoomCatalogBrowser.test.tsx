// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import BookRoomCatalogBrowser from '@/app/opds/components/BookRoomCatalogBrowser';
import { useLibraryStore } from '@/store/libraryStore';
import { useSearchSourceStore } from '@/store/searchSourceStore';
import type { SearchSource } from '@/types/searchSource';

const h = vi.hoisted(() => ({
  getExploreCatalog: vi.fn(),
  getExploreKinds: vi.fn(),
  listExploreBooks: vi.fn(),
  listLibraryBooks: vi.fn(),
  listExternalBooks: vi.fn(),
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
  useTranslation: () => (key: string) => key,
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
  };
});

const externalSource: SearchSource = {
  id: 'ext-brs',
  name: 'BookRoom Search',
  url: 'https://bs.example.com',
  enabled: true,
  anonymous: true,
};

describe('BookRoomCatalogBrowser clean online library (Product Decision 2, CLI-SS-004/007)', () => {
  beforeEach(() => {
    h.getExploreCatalog.mockReset();
    h.getExploreKinds.mockReset();
    h.listExploreBooks.mockReset();
    h.listLibraryBooks.mockReset();
    h.listExternalBooks.mockReset();
    useLibraryStore.getState().setLibrary([]);
    useSearchSourceStore.setState({ sources: [externalSource] });
  });

  afterEach(() => {
    cleanup();
  });

  it('shows a clean non-error empty state when explore/catalog returns sources: []', async () => {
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

  it('filters out non-interactive search-only channels (hasKinds: false) from /catalog', async () => {
    h.getExploreCatalog.mockResolvedValueOnce({
      protocolVersion: 1,
      mode: 'passthrough',
      sources: [
        { id: 'zlib', name: 'Z-Library', kind: 'catalog', hasKinds: false },
        { id: 'uaa', name: 'UAA', kind: 'catalog', hasKinds: false },
        { id: 'leg_1', name: 'Browseable Novel', kind: 'legado', hasKinds: true },
      ],
    });
    h.getExploreKinds.mockResolvedValueOnce({
      sourceId: 'leg_1',
      sourceName: 'Browseable Novel',
      kinds: [{ id: 'k_hot', title: 'Hot', type: 'url' }],
    });
    h.listExploreBooks.mockResolvedValueOnce({ items: [], total: 0 });

    render(<BookRoomCatalogBrowser onClose={vi.fn()} />);

    await waitFor(() =>
      expect(screen.getByRole('combobox', { name: 'Explore source' })).toBeTruthy(),
    );
    const options = Array.from(
      screen.getByRole('combobox', { name: 'Explore source' }).querySelectorAll('option'),
    ).map((o) => o.textContent);
    expect(options).toEqual(['Browseable Novel']);
  });
});
