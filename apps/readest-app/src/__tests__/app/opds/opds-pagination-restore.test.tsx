// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  searchParams: new URLSearchParams('url=https://opds.example/feed.xml'),
  router: { push: vi.fn(), replace: vi.fn(), back: vi.fn() },
  fetchWithAuth: vi.fn(),
  appService: { appPlatform: 'web', hasSafeAreaInset: false, hasRoundedWindow: false },
}));

vi.mock('next/navigation', () => ({
  useRouter: () => h.router,
  useSearchParams: () => h.searchParams,
}));
vi.mock('@/context/EnvContext', () => ({
  useEnv: () => ({ appService: h.appService, envConfig: {} }),
}));
vi.mock('@/context/AuthContext', () => ({ useAuth: () => ({ user: null }) }));
vi.mock('@/hooks/useTranslation', () => ({ useTranslation: () => (s: string) => s }));
vi.mock('@/hooks/useTheme', () => ({ useTheme: () => {} }));
vi.mock('@/hooks/useTransferQueue', () => ({
  useTransferQueue: () => {},
  useTransferManager: vi.fn(),
}));
vi.mock('@/hooks/useKeyDownActions', () => ({ useKeyDownActions: () => {} }));
vi.mock('@/hooks/useQuotaStats', () => ({ useQuotaStats: () => ({ userProfilePlan: 'free' }) }));
vi.mock('@/hooks/useLibrary', () => ({ useLibrary: () => ({ libraryLoaded: true }) }));
vi.mock('@/app/library/hooks/useLibraryFileSync', () => ({ useLibraryFileSync: () => {} }));
vi.mock('@/store/themeStore', () => ({
  useThemeStore: () => ({ safeAreaInsets: null, isRoundedWindow: false, isIPhoneDuo: false }),
}));
vi.mock('@/components/CachedImage', () => ({
  CachedImage: () => <div data-testid='cached-image' />,
}));
vi.mock('@/app/opds/components/Navigation', () => ({
  Navigation: ({ onBack, canGoBack }: { onBack?: () => void; canGoBack?: boolean }) => (
    <header>
      {canGoBack && (
        <button type='button' onClick={onBack}>
          NavBack
        </button>
      )}
    </header>
  ),
}));
vi.mock('@/app/opds/components/PublicationView', () => ({
  PublicationView: ({ publication }: { publication: { metadata: { title: string } } }) => (
    <div data-testid='pub-view'>{publication.metadata.title}</div>
  ),
}));
vi.mock('@/app/opds/components/SearchView', () => ({ SearchView: () => null }));
vi.mock('@/app/opds/utils/opdsReq', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/app/opds/utils/opdsReq')>()),
  fetchWithAuth: (...args: unknown[]) => h.fetchWithAuth(...args),
}));

vi.mock('react-virtuoso', async () => {
  const React = await import('react');
  const renderVirtuoso = (
    {
      totalCount,
      itemContent,
      components,
      context,
    }: {
      totalCount: number;
      itemContent: (index: number) => React.ReactNode;
      components?: { Footer?: React.ComponentType<{ context?: unknown }> };
      context?: unknown;
    },
    _ref: React.Ref<unknown>,
  ) => {
    const Footer = components?.Footer;
    return (
      <div>
        {Array.from({ length: totalCount }, (_, index) => (
          <div key={index}>{itemContent(index)}</div>
        ))}
        {Footer ? <Footer context={context} /> : null}
      </div>
    );
  };
  return {
    Virtuoso: React.forwardRef(renderVirtuoso),
    VirtuosoGrid: React.forwardRef(renderVirtuoso),
  };
});

import BrowserPage, { clearOPDSFeedCache } from '@/app/opds/OPDSBrowser';

const makeAtomPage = (pageNum: number, items: string[], nextHref?: string) => {
  const entries = items
    .map(
      (title, i) => `
    <entry>
      <id>urn:book:${pageNum}:${i}</id>
      <title>${title}</title>
      <link rel="http://opds-spec.org/acquisition" href="/dl/${pageNum}-${i}.epub" type="application/epub+zip"/>
    </entry>`,
    )
    .join('');
  const nextLink = nextHref ? `<link rel="next" href="${nextHref}"/>` : '';
  return `<?xml version="1.0" encoding="UTF-8"?>
    <feed xmlns="http://www.w3.org/2005/Atom">
      <id>urn:feed:${pageNum}</id>
      <title>Catalog</title>
      ${nextLink}
      ${entries}
    </feed>`;
};

const okXml = (xml: string, url: string) => {
  const res = new Response(xml, {
    status: 200,
    headers: { 'content-type': 'application/atom+xml' },
  });
  Object.defineProperty(res, 'url', { value: url });
  return res;
};

describe('OPDSBrowser pagination cache, main scroll restore & finally lock (CLI-P1-16, CLI-P2-21, CLI-P2-22)', () => {
  beforeEach(() => {
    clearOPDSFeedCache();
    h.fetchWithAuth.mockReset();
    h.searchParams = new URLSearchParams('url=https://opds.example/feed.xml');
    window.history.replaceState({}, '', '/?url=https://opds.example/feed.xml');
  });

  afterEach(() => {
    cleanup();
  });

  it('restores paginated items and ?pub=<gi>:<ii> on remount after returning from Reader (CLI-P1-16)', async () => {
    h.fetchWithAuth
      .mockResolvedValueOnce(
        okXml(
          makeAtomPage(1, ['Book 1', 'Book 2'], '/feed.xml?page=2'),
          'https://opds.example/feed.xml',
        ),
      )
      .mockResolvedValueOnce(
        okXml(makeAtomPage(2, ['Book 3', 'Book 4']), 'https://opds.example/feed.xml?page=2'),
      );

    const { unmount } = render(<BrowserPage />);
    await waitFor(() => expect(screen.getByText('Book 1')).toBeTruthy());

    // Load page 2 so items index 2 and 3 exist.
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await waitFor(() => expect(screen.getByText('Book 4')).toBeTruthy());

    // Click item #3 ("Book 4", index 3 on page 2) -> sets ?pub=-1:3
    fireEvent.click(screen.getByRole('button', { name: 'Book 4' }));
    expect(screen.getByTestId('pub-view').textContent).toBe('Book 4');
    expect(window.location.search).toContain('pub=-1%3A3');

    // Simulate navigating to /reader (unmounts OPDSBrowser) and pressing Back with ?pub=-1:3.
    unmount();
    h.searchParams = new URLSearchParams('url=https://opds.example/feed.xml&pub=-1:3');

    render(<BrowserPage />);
    await waitFor(() => expect(screen.getByTestId('pub-view').textContent).toBe('Book 4'));
    // Must not refetch Page 1 and overwrite Page 2.
    expect(h.fetchWithAuth).toHaveBeenCalledTimes(2);

    // Stepping back in OPDSBrowser returns to full multi-page feed containing Book 4!
    fireEvent.click(screen.getByRole('button', { name: 'NavBack' }));
    await waitFor(() => expect(screen.getByText('Book 4')).toBeTruthy());
    expect(screen.getByText('Book 1')).toBeTruthy();
  });

  it('persists and restores <main> scrollTop for grouped feeds across publication view navigation (CLI-P2-22)', async () => {
    const groupedXml = `<?xml version="1.0" encoding="UTF-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom">
        <id>urn:feed:grouped</id>
        <title>Grouped</title>
        <entry>
          <id>urn:g1</id>
          <title>Grouped Book</title>
          <category term="Fiction" label="Fiction"/>
          <link rel="http://opds-spec.org/acquisition" href="/dl/g1.epub" type="application/epub+zip"/>
        </entry>
      </feed>`;

    h.fetchWithAuth.mockResolvedValueOnce(okXml(groupedXml, 'https://opds.example/grouped.xml'));
    h.searchParams = new URLSearchParams('url=https://opds.example/grouped.xml');

    const { container } = render(<BrowserPage />);
    await waitFor(() => expect(screen.getByText('Grouped Book')).toBeTruthy());

    const main = container.querySelector('main')!;
    main.scrollTop = 280;
    fireEvent.scroll(main);

    // Open publication (resets main.scrollTop to 0), then navigate back -> restores 280.
    fireEvent.click(screen.getByRole('button', { name: 'Grouped Book' }));
    expect(screen.getByTestId('pub-view').textContent).toBe('Grouped Book');
    expect(main.scrollTop).toBe(0);

    fireEvent.click(screen.getByRole('button', { name: 'NavBack' }));
    await waitFor(() => expect(screen.getByText('Grouped Book')).toBeTruthy());
    expect(main.scrollTop).toBe(280);
  });

  it('does not clear active feed loadingMore state when an aborted loadMore settles after navigation (CLI-P2-21)', async () => {
    let rejectStale!: (err: Error) => void;
    let resolveFeedBPage2!: (res: Response) => void;

    h.fetchWithAuth
      // Feed A Page 1
      .mockResolvedValueOnce(
        okXml(makeAtomPage(1, ['A1'], '/a?page=2'), 'https://opds.example/a.xml'),
      )
      // Feed A Page 2 (hangs, gets aborted on navigation)
      .mockImplementationOnce(
        () =>
          new Promise((_res, rej) => {
            rejectStale = rej;
          }),
      )
      // Feed B Page 1
      .mockResolvedValueOnce(
        okXml(makeAtomPage(1, ['B1'], '/b?page=2'), 'https://opds.example/b.xml'),
      )
      // Feed B Page 2
      .mockImplementationOnce(
        () =>
          new Promise((res) => {
            resolveFeedBPage2 = res;
          }),
      );

    h.searchParams = new URLSearchParams('url=https://opds.example/a.xml');
    const { rerender } = render(<BrowserPage />);
    await waitFor(() => expect(screen.getByText('A1')).toBeTruthy());

    // Start Feed A loadMore
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await waitFor(() => expect(screen.getByText('Loading more…')).toBeTruthy());

    // Navigate to Feed B before Feed A's loadMore settles
    h.searchParams = new URLSearchParams('url=https://opds.example/b.xml');
    rerender(<BrowserPage />);
    await waitFor(() => expect(screen.getByText('B1')).toBeTruthy());

    // Start Feed B loadMore
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await waitFor(() => expect(screen.getByText('Loading more…')).toBeTruthy());

    // Stale Feed A loadMore rejects now: must NOT clear Feed B's "Loading more…" state!
    await act(async () => {
      rejectStale(new DOMException('Aborted', 'AbortError'));
      await Promise.resolve();
    });
    expect(screen.getByText('Loading more…')).toBeTruthy();

    // Resolve Feed B Page 2 cleanly
    await act(async () => {
      resolveFeedBPage2(okXml(makeAtomPage(2, ['B2']), 'https://opds.example/b?page=2'));
    });
    await waitFor(() => expect(screen.getByText('B2')).toBeTruthy());
  });
});
