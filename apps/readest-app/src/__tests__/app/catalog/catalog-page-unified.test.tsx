// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  searchParams: new URLSearchParams('protocol=bookroom&source=primary'),
  push: vi.fn(),
  back: vi.fn(),
  closeOPDSBrowser: vi.fn(),
  getExploreCatalog: vi.fn(),
  listExploreBooks: vi.fn(),
  listLibraryBooks: vi.fn(),
  openBook: vi.fn(async () => {}),
  handleBookDownload: vi.fn(async () => true),
  handleBookUpload: vi.fn(async () => true),
  user: { id: 'u1', username: 'reader', isAdmin: false, createdAt: '' } as {
    id: string;
    username: string;
    isAdmin: boolean;
    createdAt: string;
  } | null,
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: h.push, replace: vi.fn(), back: h.back }),
  useSearchParams: () => h.searchParams,
}));

vi.mock('@/context/EnvContext', () => ({
  useEnv: () => ({ envConfig: { getAppService: async () => null }, appService: null }),
  useOptionalEnv: () => ({ envConfig: { getAppService: async () => null }, appService: null }),
}));

vi.mock('@/context/AuthContext', () => ({
  useOptionalAuth: () => (h.user ? { user: h.user } : null),
}));

vi.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => (key: string, options?: Record<string, string | number>) => {
    if (!options) return key;
    return key.replace(/\{\{(\w+)\}\}/g, (_match, name) => String(options[name] ?? ''));
  },
}));

vi.mock('@/hooks/useTheme', () => ({ useTheme: () => {} }));
vi.mock('@/hooks/useLibrary', () => ({ useLibrary: () => ({ libraryLoaded: true }) }));
vi.mock('@/hooks/useTransferQueue', () => ({ useTransferQueue: () => {} }));
vi.mock('@/app/library/hooks/useLibraryFileSync', () => ({ useLibraryFileSync: () => {} }));
vi.mock('@/hooks/useTrafficLight', () => ({
  useTrafficLight: () => ({ isTrafficLightVisible: false }),
}));
vi.mock('@/hooks/useResponsiveSize', () => ({ useResponsiveSize: (size: number) => size }));
vi.mock('@/hooks/useShortcuts', () => ({ default: () => {} }));
vi.mock('@/hooks/useKeyDownActions', () => ({ useKeyDownActions: () => ({ current: null }) }));
vi.mock('@/store/themeStore', () => ({
  useThemeStore: () => ({ safeAreaInsets: null, isRoundedWindow: false, isIPhoneDuo: false }),
}));
vi.mock('@/components/WindowButtons', () => ({
  default: ({ onClose }: { onClose?: () => void }) => (
    <button type='button' aria-label='Close' onClick={onClose}>
      Close
    </button>
  ),
}));
vi.mock('@/components/BookCover', () => ({
  default: ({ book }: { book: Book }) => <div data-testid={`cover-${book.hash}`}>{book.title}</div>,
}));
vi.mock('@/components/metadata/BookDetailModal', () => ({
  default: ({ isOpen, book, onClose }: { isOpen: boolean; book: Book; onClose: () => void }) =>
    isOpen ? (
      <div role='dialog' aria-label={`Details: ${book.title}`}>
        <button type='button' onClick={onClose}>
          Close Details
        </button>
      </div>
    ) : null,
}));
vi.mock('@/app/library/components/GroupingModal', () => ({
  default: ({ selectedBooks, onCancel }: { selectedBooks: string[]; onCancel: () => void }) => (
    <div role='dialog' aria-label={`Shelf Picker: ${selectedBooks.join(',')}`}>
      <button type='button' onClick={onCancel}>
        Cancel Shelf
      </button>
    </div>
  ),
}));
vi.mock('@/app/library/hooks/useBookTransferActions', () => ({
  useBookTransferActions: () => ({
    handleBookUpload: h.handleBookUpload,
    handleBookDownload: h.handleBookDownload,
  }),
}));
vi.mock('@/app/library/hooks/useOpenBook', () => ({
  useOpenBook: () => ({ openBook: h.openBook }),
}));
vi.mock('@/app/opds/utils/opdsClose', () => ({
  closeOPDSBrowser: (...args: unknown[]) => h.closeOPDSBrowser(...args),
  stashOPDSReturnTarget: vi.fn(),
}));
vi.mock('@/app/opds/OPDSBrowser', () => ({
  default: () => <div data-testid='opds-browser'>OPDS Browser</div>,
}));
vi.mock('@/services/bookroom/exploreClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/bookroom/exploreClient')>();
  return {
    ...actual,
    getExploreCatalog: (...args: unknown[]) => h.getExploreCatalog(...args),
    listExploreBooks: (...args: unknown[]) => h.listExploreBooks(...args),
  };
});
vi.mock('@/services/bookroom/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/bookroom/api')>();
  return {
    ...actual,
    listLibraryBooks: (...args: unknown[]) => h.listLibraryBooks(...args),
    hydrateServerBook: vi.fn(async (book: Book) => book),
  };
});

import CatalogPage from '@/app/catalog/page';
import { useLibraryStore } from '@/store/libraryStore';
import { useSearchSourceStore } from '@/store/searchSourceStore';
import { useSettingsStore } from '@/store/settingsStore';
import type { Book } from '@/types/book';
import type { SearchSource } from '@/types/searchSource';
import type { SystemSettings } from '@/types/settings';

const makeBook = (hash: string, title: string) => ({
  hash,
  format: 'EPUB',
  size: 2048,
  title,
  authors: ['Test Author'],
  tags: [],
  hasCover: true,
  addedAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
});

const externalSource: SearchSource = {
  id: 'ext-1',
  contentId: 'cid-ext-1',
  name: 'External Library',
  url: 'https://ext.example.com',
  enabled: true,
  anonymous: true,
};

beforeEach(() => {
  vi.clearAllMocks();
  h.searchParams = new URLSearchParams('protocol=bookroom&source=primary');
  h.user = { id: 'u1', username: 'reader', isAdmin: false, createdAt: '' };
  useLibraryStore.getState().setLibrary([]);
  useSearchSourceStore.setState({ sources: [externalSource], loading: false });
  useSettingsStore.setState({
    settings: { searchSources: [externalSource] } as unknown as SystemSettings,
    saveSettings: vi.fn(async () => {}),
  });
  h.getExploreCatalog.mockResolvedValue(null);
  h.listLibraryBooks.mockResolvedValue({
    items: [makeBook('prim-1', 'Primary Book')],
    total: 1,
  });
  h.listExploreBooks.mockResolvedValue({
    items: [makeBook('ext-b1', 'External Book')],
    total: 1,
  });
});

afterEach(() => {
  cleanup();
});

describe('Unified /catalog page', () => {
  it('renders OPDSBrowser unchanged when protocol is not bookroom', () => {
    h.searchParams = new URLSearchParams('url=https://catalog.example/opds&id=opds-1');
    render(<CatalogPage />);

    expect(screen.getByTestId('opds-browser')).toBeTruthy();
    expect(screen.queryByText('BookRoom Library')).toBeNull();
  });

  it('renders BookRoomCatalogBrowser for ?protocol=bookroom&source=primary with Back button and built-in Detail & Shelf modals', async () => {
    render(<CatalogPage />);

    await waitFor(() => expect(screen.getByTestId('cover-prim-1')).toBeTruthy());
    expect(screen.getByRole('heading', { level: 1, name: 'BookRoom Library' })).toBeTruthy();

    // Cover click opens built-in BookDetailModal without needing external callbacks.
    fireEvent.click(screen.getAllByRole('button', { name: 'Primary Book' })[0]!);
    expect(screen.getByRole('dialog', { name: 'Details: Primary Book' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Close Details' }));
    expect(screen.queryByRole('dialog', { name: 'Details: Primary Book' })).toBeNull();

    // Add to Shelf opens built-in GroupingModal.
    fireEvent.click(screen.getByRole('button', { name: 'Add to Shelf' }));
    expect(await screen.findByRole('dialog', { name: 'Shelf Picker: prim-1' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel Shelf' }));
    expect(screen.queryByRole('dialog', { name: 'Shelf Picker: prim-1' })).toBeNull();

    // Back button closes via closeOPDSBrowser with current searchParams.
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(h.closeOPDSBrowser).toHaveBeenCalledTimes(1);
    expect(h.closeOPDSBrowser.mock.calls[0]![1]?.toString()).toBe(
      'protocol=bookroom&source=primary',
    );
  });

  it('selects external Search Source when ?protocol=bookroom&source=<sourceId> and preserves from=settings-integrations on Back', async () => {
    h.searchParams = new URLSearchParams(
      'protocol=bookroom&source=ext-1&from=settings-integrations',
    );
    h.getExploreCatalog.mockResolvedValue({
      protocolVersion: 1,
      mode: 'passthrough',
      sources: [
        {
          id: 's1',
          name: 'Sub Source',
          kind: 'legado',
          hasKinds: true,
          kinds: [{ id: 'k1', title: 'Featured', type: 'url' }],
        },
      ],
    });

    render(<CatalogPage />);

    const bubble = await screen.findByRole('button', { name: 'Featured' });
    expect(screen.getByRole('heading', { level: 1, name: 'External Library' })).toBeTruthy();
    expect(h.getExploreCatalog).toHaveBeenCalledWith(
      { kind: 'external', source: externalSource },
      expect.any(AbortSignal),
    );

    fireEvent.click(bubble);
    await waitFor(() => expect(screen.getByTestId('cover-ext-b1')).toBeTruthy());

    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(h.closeOPDSBrowser).toHaveBeenCalledTimes(1);
    expect(h.closeOPDSBrowser.mock.calls[0]![1]?.get('from')).toBe('settings-integrations');
  });

  it('shows a not-found state with Go Back when ?source=<id> does not exist', () => {
    h.searchParams = new URLSearchParams('protocol=bookroom&source=missing-id');
    render(<CatalogPage />);

    expect(screen.getByText('Search source not found.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Go Back' }));
    expect(h.closeOPDSBrowser).toHaveBeenCalledTimes(1);
  });
});
