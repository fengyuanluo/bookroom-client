// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  push: vi.fn(),
  isOnlineCatalogsAccessible: true,
  isTauri: true,
  user: { id: 'u1', username: 'reader', isAdmin: false, createdAt: '' } as {
    id: string;
    username: string;
    isAdmin: boolean;
    createdAt: string;
  } | null,
  saveSettings: vi.fn(async () => {}),
}));

vi.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => (key: string, opts?: Record<string, unknown>) =>
    opts ? key.replace(/\{\{(\w+)\}\}/g, (_m, k: string) => String(opts[k] ?? '')) : key,
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: h.push, replace: vi.fn(), prefetch: vi.fn() }),
}));

vi.mock('@/context/EnvContext', () => ({
  useEnv: () => ({
    envConfig: {},
    appService: { isOnlineCatalogsAccessible: h.isOnlineCatalogsAccessible },
  }),
}));

vi.mock('@/context/AuthContext', () => ({
  useOptionalAuth: () => (h.user ? { user: h.user } : null),
}));

vi.mock('@/services/environment', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/environment')>()),
  isTauriAppPlatform: () => h.isTauri,
  isWebAppPlatform: () => !h.isTauri,
}));

vi.mock('@/services/opds', () => ({
  loadSubscriptionState: vi.fn(async () => ({ lastCheckedAt: 0, failedEntries: [] })),
  deleteSubscriptionState: vi.fn(),
}));

vi.mock('@/app/opds/utils/opdsUtils', () => ({
  getUnaddedPopularCatalogs: () => [],
  validateOPDSURL: vi.fn(),
}));

vi.mock('@/services/sync/passphraseGate', () => ({ ensurePassphraseUnlocked: vi.fn() }));
vi.mock('@/services/sync/syncCategories', () => ({ isCredentialsSyncEnabled: () => false }));
vi.mock('@/services/sync/replicaPublish', () => ({
  publishReplicaUpsert: vi.fn(),
  publishReplicaDelete: vi.fn(),
}));

import { DropdownProvider } from '@/context/DropdownContext';
import { CatalogManager } from '@/app/opds/components/CatalogManager';
import { useCustomOPDSStore } from '@/store/customOPDSStore';
import { useSearchSourceStore } from '@/store/searchSourceStore';
import { useSettingsStore } from '@/store/settingsStore';
import type { OPDSCatalog } from '@/types/opds';
import type { SearchSource } from '@/types/searchSource';
import type { SystemSettings } from '@/types/settings';

const makeSource = (overrides: Partial<SearchSource> = {}): SearchSource => ({
  id: 'src-1',
  contentId: 'cid-1',
  name: 'Community Hub',
  url: 'https://hub.example.com',
  enabled: true,
  anonymous: true,
  allowSelfSignedCert: true,
  addedAt: 1700000000000,
  ...overrides,
});

const makeCatalog = (overrides: Partial<OPDSCatalog> = {}): OPDSCatalog => ({
  id: 'opds-1',
  contentId: 'opds-1',
  name: 'My OPDS Feed',
  url: 'https://opds.example.com/feed.xml',
  addedAt: 1700000000000,
  ...overrides,
});

const seedStores = ({
  currentRemote = 'bookroom',
  sources = [],
  catalogs = [],
}: {
  currentRemote?: 'bookroom' | 'local';
  sources?: SearchSource[];
  catalogs?: OPDSCatalog[];
} = {}) => {
  useSettingsStore.setState({
    settings: {
      currentRemote,
      searchSources: sources,
      opdsCatalogs: catalogs,
    } as unknown as SystemSettings,
    setSettings: (s: SystemSettings) => useSettingsStore.setState({ settings: s }),
    saveSettings: h.saveSettings,
  } as unknown as ReturnType<typeof useSettingsStore.getState>);
  useSearchSourceStore.setState({ sources, loading: false });
  useCustomOPDSStore.setState({ catalogs, loading: false });
};

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  h.isOnlineCatalogsAccessible = true;
  h.isTauri = true;
  h.user = { id: 'u1', username: 'reader', isAdmin: false, createdAt: '' };
  h.saveSettings.mockResolvedValue(undefined);
});

afterEach(() => {
  cleanup();
  localStorage.clear();
});

const renderManager = (props: React.ComponentProps<typeof CatalogManager> = {}) =>
  render(
    <DropdownProvider>
      <CatalogManager {...props} />
    </DropdownProvider>,
  );

describe('CatalogManager multi-protocol Online Library', () => {
  it('renders Online Library heading when accessible and OPDS Catalogs when restricted', () => {
    seedStores();
    const { rerender } = renderManager();
    expect(screen.getByRole('heading', { level: 1, name: 'Online Library' })).toBeTruthy();

    h.isOnlineCatalogsAccessible = false;
    rerender(
      <DropdownProvider>
        <CatalogManager />
      </DropdownProvider>,
    );
    expect(screen.getByRole('heading', { level: 1, name: 'OPDS Catalogs' })).toBeTruthy();
  });

  it('renders BookRoom primary, Search Source, and OPDS cards with protocol badges and navigates to unified /catalog', () => {
    localStorage.setItem('bookroom:server', 'https://library.example.com');
    seedStores({
      currentRemote: 'bookroom',
      sources: [makeSource({ id: 'ext-1', name: 'External Server', enabled: true })],
      catalogs: [makeCatalog({ id: 'opds-1', name: 'Calibre Feed' })],
    });

    const { rerender } = renderManager();

    expect(screen.getByText('BookRoom')).toBeTruthy();
    expect(screen.getByText('Search Source')).toBeTruthy();
    expect(screen.getByText('OPDS')).toBeTruthy();

    fireEvent.click(screen.getByText('BookRoom Library'));
    expect(h.push).toHaveBeenCalledWith('/catalog?protocol=bookroom&source=primary');

    fireEvent.click(screen.getByText('External Server'));
    expect(h.push).toHaveBeenCalledWith('/catalog?protocol=bookroom&source=ext-1');

    fireEvent.click(screen.getByText('Calibre Feed'));
    expect(h.push).toHaveBeenCalledWith(
      '/catalog?url=https%3A%2F%2Fopds.example.com%2Ffeed.xml&id=opds-1',
    );

    rerender(
      <DropdownProvider>
        <CatalogManager inSubPage />
      </DropdownProvider>,
    );
    fireEvent.click(screen.getByText('External Server'));
    expect(h.push).toHaveBeenLastCalledWith(
      '/catalog?protocol=bookroom&source=ext-1&from=settings-integrations',
    );
  });

  it('adds a BookRoom / Search Source via the protocol selector with allowSelfSignedCert defaulting to true', async () => {
    seedStores({ currentRemote: 'local', sources: [], catalogs: [] });
    h.user = null;
    renderManager();

    fireEvent.click(screen.getByRole('button', { name: 'Add Catalog' }));

    // Protocol selector defaults to OPDS Catalog (Sync Progress With is visible).
    expect(screen.getByLabelText('Sync Progress With')).toBeTruthy();

    // Switch to BookRoom / Search Source.
    fireEvent.click(screen.getByRole('button', { name: 'BookRoom / Search Source' }));
    expect(screen.queryByLabelText('Sync Progress With')).toBeNull();

    const selfSignedToggle = screen
      .getByText('Allow Self-Signed Certificate')
      .closest('label')!
      .querySelector('input[type="checkbox"]') as HTMLInputElement;
    expect(selfSignedToggle.checked).toBe(true);

    const anonToggle = screen
      .getByText('Anonymous access')
      .closest('label')!
      .querySelector('input[type="checkbox"]') as HTMLInputElement;
    expect(anonToggle.checked).toBe(true);

    // Disable anonymous mode and provide credentials + proxy toggle.
    fireEvent.click(anonToggle);
    fireEvent.change(screen.getByPlaceholderText('e.g. Community Library'), {
      target: { value: 'My BookRoom Mirror' },
    });
    fireEvent.change(screen.getByPlaceholderText('https://books.example.com'), {
      target: { value: 'https://mirror.example.com/' },
    });
    fireEvent.change(screen.getByPlaceholderText('Username'), {
      target: { value: 'alice' },
    });
    fireEvent.change(screen.getByPlaceholderText('Password'), {
      target: { value: 's3cret' },
    });
    const proxyToggle = screen
      .getByText('Route via BookRoom Server')
      .closest('label')!
      .querySelector('input[type="checkbox"]') as HTMLInputElement;
    fireEvent.click(proxyToggle);

    fireEvent.click(screen.getByRole('button', { name: 'Add Source' }));

    await waitFor(() => expect(h.saveSettings).toHaveBeenCalled());
    const saved = useSearchSourceStore.getState().getAvailableSources();
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({
      name: 'My BookRoom Mirror',
      url: 'https://mirror.example.com',
      enabled: true,
      anonymous: false,
      username: 'alice',
      password: 's3cret',
      allowSelfSignedCert: true,
      viaProxy: true,
    });
  });

  it('edits, enables/disables, and removes an external Search Source via overflow menu', async () => {
    seedStores({
      currentRemote: 'local',
      sources: [makeSource({ id: 'ext-1', name: 'Mirror One', enabled: true })],
    });
    h.user = null;
    renderManager();

    expect(screen.getByText('Enabled')).toBeTruthy();

    // Disable via overflow menu
    fireEvent.click(screen.getByRole('button', { name: 'Catalog actions' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Disable' }));
    await waitFor(() =>
      expect(useSearchSourceStore.getState().getSource('ext-1')?.enabled).toBe(false),
    );
    expect(screen.getByText('Disabled')).toBeTruthy();
    expect(h.saveSettings).toHaveBeenCalled();

    // Edit via overflow menu
    fireEvent.click(screen.getByRole('button', { name: 'Catalog actions' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Edit' }));
    fireEvent.change(screen.getByPlaceholderText('e.g. Community Library'), {
      target: { value: 'Mirror Renamed' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    await waitFor(() =>
      expect(useSearchSourceStore.getState().getSource('ext-1')?.name).toBe('Mirror Renamed'),
    );

    // Remove via overflow menu
    fireEvent.click(screen.getByRole('button', { name: 'Catalog actions' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Remove' }));
    await waitFor(() => expect(useSearchSourceStore.getState().getSource('ext-1')).toBeUndefined());
    expect(h.saveSettings).toHaveBeenLastCalledWith(
      {},
      expect.objectContaining({ searchSources: [] }),
    );
  });
});
