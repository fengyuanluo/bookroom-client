import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Book } from '@/types/book';
import type { SearchSource } from '@/types/searchSource';

const h = vi.hoisted(() => ({
  base: 'https://main.example.com' as string | null,
  token: 'main-tok' as string | null,
  fetchMock: vi.fn(),
  extFetchMock: vi.fn(),
  opdsFetchMock: vi.fn(),
}));

vi.mock('@/services/environment', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/environment')>();
  return {
    ...actual,
    getBaseUrl: () => h.base,
    isTauriAppPlatform: () => true,
    isWebAppPlatform: () => false,
  };
});

vi.mock('@/services/bookroom/session', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/bookroom/session')>();
  return {
    ...actual,
    getValidAccessToken: async () => h.token,
    getCurrentAccessToken: () => h.token,
    getSession: () => (h.token ? { accessToken: h.token } : null),
  };
});

vi.mock('@tauri-apps/plugin-http', () => ({
  fetch: (...args: unknown[]) => h.extFetchMock(...args),
}));

vi.mock('@/app/opds/utils/opdsReq', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/app/opds/utils/opdsReq')>();
  return {
    ...actual,
    fetchWithAuth: (...args: unknown[]) => h.opdsFetchMock(...args),
  };
});

vi.mock('@/store/libraryStore', () => {
  const getState = () => ({
    library: [] as Book[],
    getBookByHash: () => undefined,
  });
  return {
    useLibraryStore: Object.assign(() => getState(), { getState }),
  };
});

import { useServerBookSearch } from '@/app/library/hooks/useServerBookSearch';
import {
  SEARCH_PRECISION_STORAGE_KEY,
  useSearchWorksStore,
} from '@/services/search/searchWorksStore';

const extSource: SearchSource = {
  id: 'ext-1',
  name: 'Ext Hub',
  url: 'https://hub.example.com',
  enabled: true,
  anonymous: true,
};

const serverItem = (hash: string, title: string, over: Record<string, unknown> = {}) => ({
  hash,
  format: 'EPUB',
  size: 1024,
  title,
  authors: ['刘慈欣'],
  tags: [],
  hasCover: true,
  addedAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
  ...over,
});

describe('useServerBookSearch precision forwarding, T2S ranking & scroll safety', () => {
  beforeEach(() => {
    window.localStorage.clear();
    useSearchWorksStore.getState().setPrecisionSearch(true);
    useSearchWorksStore.getState().setScrollerScrolledDeep(false);
    useSearchWorksStore.getState().setSearchActive(false);
    useSearchWorksStore.getState().setPendingRerankCount(0);
    Object.defineProperty(window, 'scrollY', { value: 0, writable: true, configurable: true });
    h.fetchMock.mockReset();
    h.extFetchMock.mockReset();
    h.opdsFetchMock.mockReset();
    vi.stubGlobal('fetch', h.fetchMock);
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('forwards precision=true by default to primary and external BookRoom servers, filters Bucket 0 noise, and toggles immediately to precision=false', async () => {
    const seenPrimaryUrls: string[] = [];
    const seenExternalUrls: string[] = [];

    h.fetchMock.mockImplementation(async (input: unknown) => {
      const url = String(input instanceof Request ? input.url : input);
      seenPrimaryUrls.push(url);
      return new Response(
        JSON.stringify({
          items: [
            serverItem('pri-spam', '完全无关的推荐广告', { authors: ['未知'] }),
            serverItem('pri-fanfic', '三体同人志', { authors: ['路人'] }),
            serverItem('pri-exact', '《三体》', { authors: ['刘慈欣'] }),
          ],
          total: 3,
        }),
        { status: 200 },
      );
    });

    h.extFetchMock.mockImplementation(async (url: string) => {
      seenExternalUrls.push(url);
      return new Response(
        JSON.stringify({
          items: [
            serverItem('ext-spam', '霸道总裁爱上我', { authors: ['路人'] }),
            serverItem('ext-trad', '三體全集', { authors: ['劉慈欣'] }),
          ],
          total: 2,
        }),
        { status: 200 },
      );
    });

    h.opdsFetchMock.mockImplementation(async (_url: string) => {
      return new Response(
        `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <id>urn:gt</id>
  <title>Gutenberg</title>
  <entry>
    <id>urn:gt:1</id>
    <title>Unrelated OPDS Entry</title>
    <author><name>Someone</name></author>
    <link rel="http://opds-spec.org/acquisition" href="https://www.gutenberg.org/1.epub" type="application/epub+zip" />
  </entry>
  <entry>
    <id>urn:gt:2</id>
    <title>三体导读</title>
    <author><name>评论家</name></author>
    <link rel="http://opds-spec.org/acquisition" href="https://www.gutenberg.org/2.epub" type="application/epub+zip" />
  </entry>
</feed>`,
        { status: 200, headers: { 'content-type': 'application/atom+xml' } },
      );
    });

    const { result } = renderHook(() =>
      useServerBookSearch('三體', true, [], {
        primaryEnabled: true,
        externalSources: [extSource],
        popularCatalogsEnabled: true,
        selectedPopularCatalogIds: ['gutenberg'],
        immediateNonce: 1,
      }),
    );

    await waitFor(() => expect(result.current.status).toBe('ready'));

    expect(result.current.precisionSearch).toBe(true);
    expect(seenPrimaryUrls.some((u) => u.includes('precision=true'))).toBe(true);
    expect(seenExternalUrls.some((u) => u.includes('precision=true'))).toBe(true);

    // Bucket 0 spam from primary/external/OPDS is dropped; canonical exact leads derivative/fanfic
    const hashes = result.current.books.map((b) => b.hash);
    expect(hashes).not.toContain('pri-spam');
    expect(hashes).not.toContain('ext-spam');
    expect(result.current.books.map((b) => b.title)).not.toContain('Unrelated OPDS Entry');
    expect(hashes[0]).toBe('pri-exact');
    expect(hashes).toContain('ext-trad');
    expect(hashes.indexOf('pri-exact')).toBeLessThan(hashes.indexOf('pri-fanfic'));

    // Toggling precision OFF persists to localStorage and re-searches immediately with precision=false
    act(() => {
      result.current.setPrecisionSearch(false);
    });

    expect(window.localStorage.getItem(SEARCH_PRECISION_STORAGE_KEY)).toBe('false');
    await waitFor(() =>
      expect(seenPrimaryUrls.some((u) => u.includes('precision=false'))).toBe(true),
    );
    await waitFor(() => expect(result.current.status).toBe('ready'));

    expect(seenExternalUrls.some((u) => u.includes('precision=false'))).toBe(true);
    const offHashes = result.current.books.map((b) => b.hash);
    expect(offHashes).toContain('pri-spam');
    expect(offHashes).toContain('ext-spam');
    expect(result.current.books.map((b) => b.title)).toContain('Unrelated OPDS Entry');
    // Bucket 0 items sit at the trailing bottom tail bucket
    expect(offHashes.indexOf('pri-exact')).toBeLessThan(offHashes.indexOf('pri-spam'));
    expect(offHashes.indexOf('pri-fanfic')).toBeLessThan(offHashes.indexOf('pri-spam'));
  });

  it('protects deeply scrolled viewports from jumping during streaming and applies pending rerank on request', async () => {
    h.fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          items: [
            serverItem('noisy', '三体同人解析', { authors: ['路人'] }),
            serverItem('exact', '三体', { authors: ['刘慈欣'] }),
          ],
          total: 2,
        }),
        { status: 200 },
      ),
    );

    let resolveSlowExt!: (res: Response) => void;
    h.extFetchMock.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          resolveSlowExt = resolve;
        }),
    );

    // Simulate user already scrolled deep (> 120px)
    useSearchWorksStore.getState().setScrollerScrolledDeep(true);

    const { result } = renderHook(() =>
      useServerBookSearch('三体', true, [], {
        primaryEnabled: true,
        externalSources: [extSource],
        immediateNonce: 1,
      }),
    );

    await waitFor(() => expect(result.current.books.length).toBe(2));
    // Order stays preserved without jumping while scrolled deep
    expect(result.current.books.map((b) => b.hash)).toEqual(['noisy', 'exact']);

    // Slow external settles: still does NOT jump while scrolled deep, marks pendingRerankCount
    resolveSlowExt(
      new Response(
        JSON.stringify({
          items: [serverItem('ext-canon', '三体', { authors: ['刘慈欣'] })],
          total: 1,
        }),
        { status: 200 },
      ),
    );

    await waitFor(() => expect(result.current.status).toBe('ready'));
    expect(result.current.books.map((b) => b.hash)).toEqual(['noisy', 'exact']);
    expect(useSearchWorksStore.getState().pendingRerankCount).toBeGreaterThan(0);

    // Requesting immediate rerank (or scrolling back to top) applies full relevance ranking
    act(() => {
      useSearchWorksStore.getState().requestImmediateRerank();
    });

    await waitFor(() =>
      expect(result.current.books.map((b) => b.hash)).toEqual(['exact', 'noisy']),
    );
    expect(useSearchWorksStore.getState().pendingRerankCount).toBe(0);
  });

  it('preserves localFallbackMatches even for fielded queries when primaryEnabled is false', async () => {
    h.extFetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ items: [], total: 0 }), { status: 200 }),
    );
    const localMatch: Book = {
      hash: 'loc-1',
      format: 'EPUB',
      title: 'Dune Story',
      author: 'Frank Herbert',
      createdAt: 1,
      updatedAt: 1,
    };

    const { result } = renderHook(() =>
      useServerBookSearch('language:english', true, [localMatch], {
        primaryEnabled: false,
        externalSources: [extSource],
        immediateNonce: 1,
        localFallbackMatches: [localMatch],
      }),
    );

    await waitFor(() => expect(result.current.status).toBe('ready'));
    expect(result.current.books.map((b) => b.hash)).toEqual(['loc-1']);
  });
});
