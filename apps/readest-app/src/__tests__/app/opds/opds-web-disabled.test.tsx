// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';

const mocks = vi.hoisted(() => ({
  fetchWithAuth: vi.fn(),
  router: { push: vi.fn(), replace: vi.fn(), back: vi.fn() },
  searchParams: new URLSearchParams('url=https://catalog.example/feed.xml'),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => mocks.router,
  useSearchParams: () => mocks.searchParams,
}));
vi.mock('@/context/EnvContext', () => ({
  useEnv: () => ({
    appService: { appPlatform: 'web', hasSafeAreaInset: false, hasRoundedWindow: false },
    envConfig: {},
  }),
}));
vi.mock('@/services/environment', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/environment')>()),
  isWebAppPlatform: () => true,
}));
vi.mock('@/context/AuthContext', () => ({ useAuth: () => ({ user: null }) }));
vi.mock('@/hooks/useTranslation', () => ({ useTranslation: () => (s: string) => s }));
vi.mock('@/hooks/useTheme', () => ({ useTheme: () => {} }));
vi.mock('@/hooks/useTransferQueue', () => ({ useTransferQueue: () => {} }));
vi.mock('@/hooks/useKeyDownActions', () => ({ useKeyDownActions: () => {} }));
vi.mock('@/hooks/useQuotaStats', () => ({ useQuotaStats: () => ({ userProfilePlan: 'free' }) }));
vi.mock('@/hooks/useLibrary', () => ({ useLibrary: () => ({ libraryLoaded: true }) }));
vi.mock('@/app/library/hooks/useLibraryFileSync', () => ({ useLibraryFileSync: () => {} }));
vi.mock('@/store/themeStore', () => ({
  useThemeStore: () => ({ safeAreaInsets: null, isRoundedWindow: false, isIPhoneDuo: false }),
}));
vi.mock('@/app/opds/components/PublicationView', () => ({ PublicationView: () => null }));
vi.mock('@/app/opds/components/FeedView', () => ({ FeedView: () => null }));
vi.mock('@/app/opds/components/SearchView', () => ({ SearchView: () => null }));
vi.mock('@/app/opds/components/Navigation', () => ({
  Navigation: () => <header data-testid='opds-nav' />,
}));
vi.mock('@/app/opds/utils/opdsReq', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/app/opds/utils/opdsReq')>()),
  fetchWithAuth: (...args: unknown[]) => mocks.fetchWithAuth(...args),
}));

const { default: BrowserPage } = await import('@/app/opds/OPDSBrowser');

describe('OPDS Web third-party library gate (C18)', () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('renders the disabled gate immediately on Web when third-party proxy libraries are disabled', () => {
    render(<BrowserPage />);
    expect(mocks.fetchWithAuth).not.toHaveBeenCalled();
    expect(screen.getByText('OPDS catalog proxy is disabled')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Go to Discover' })).toBeTruthy();
  });
});
