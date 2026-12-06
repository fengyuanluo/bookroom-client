import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Book } from '@/types/book';
import { md5Fingerprint } from '@/utils/md5';

const h = vi.hoisted(() => ({
  base: 'https://x' as string | null,
  token: 't' as string | null,
  local: {} as Record<string, Book>,
  fetch: vi.fn(),
}));

vi.mock('@/services/environment', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/environment')>();
  return {
    ...actual,
    getBaseUrl: () => h.base,
    isWebAppPlatform: () => true,
    isTauriAppPlatform: () => false,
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
vi.mock('@/store/libraryStore', () => ({
  useLibraryStore: {
    getState: () => ({
      library: Object.values(h.local),
      getBookByHash: (hash: string) => h.local[hash],
    }),
  },
}));

import { useServerBookSearch } from '@/app/library/hooks/useServerBookSearch';
import {
  clearServerBookCoverCache,
  fetchServerBookCoverUrl,
  fetchServerSyncBook,
  getServerBookSize,
  hasServerBookCover,
  hydrateServerBook,
  isSyntheticServerBook,
  listLibraryBooks,
  listServerShelves,
  searchLibraryBooks,
  serverBookToBook,
  setServerBookState,
} from '@/services/bookroom/api';

const serverItem = (hash: string, over: Record<string, unknown> = {}) => ({
  hash,
  format: 'EPUB',
  size: 1,
  title: hash,
  authors: ['Author'],
  tags: [],
  workType: 'book',
  hasCover: false,
  addedAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
  ...over,
});
const page = (body: unknown) => ({ ok: true, json: async () => body });

beforeEach(() => {
  h.base = 'https://x';
  h.token = 't';
  h.local = {};
  h.fetch.mockReset();
  vi.stubGlobal('fetch', h.fetch);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('useServerBookSearch', () => {
  it('pages through the server and maps each result to a local row or a synthesized cloud-only book', async () => {
    h.local['local'] = {
      hash: 'local',
      format: 'EPUB',
      title: 'Local Book',
      author: 'A',
      createdAt: 1,
      updatedAt: 1,
    };
    h.fetch
      .mockResolvedValueOnce(
        page({
          items: [serverItem('local', { title: 'Local Book' })],
          total: 2,
          nextCursor: 'c1',
        }),
      )
      .mockResolvedValueOnce(
        page({ items: [serverItem('remote', { title: 'Remote Book' })], total: 2 }),
      );

    const { result } = renderHook(() => useServerBookSearch('book', true));
    await waitFor(() => expect(result.current.status).toBe('ready'), { timeout: 2000 });

    expect(result.current.total).toBe(2);
    expect(result.current.books.map((b) => b.hash)).toEqual(['local', 'remote']);
    // The local hit is the real store row; the server-only hit is a cloud-only synth.
    expect(result.current.books[0]).toBe(h.local['local']);
    expect(result.current.books[1]!.uploadedAt).not.toBeNull();
    expect(result.current.books[1]!.coverHash).toBeNull();
    expect(h.fetch).toHaveBeenCalledTimes(2);
    expect(String(h.fetch.mock.calls[1]![0])).toContain('cursor=c1');
  });

  it('filters out formats Readest cannot open (ADR 0012, e.g. CBR)', async () => {
    h.fetch.mockResolvedValueOnce(
      page({
        items: [
          serverItem('epub1', { format: 'EPUB', title: 'Book EPUB' }),
          serverItem('cbr1', { format: 'CBR', title: 'Book CBR' }),
        ],
        total: 2,
      }),
    );

    const { result } = renderHook(() => useServerBookSearch('book', true));
    await waitFor(() => expect(result.current.status).toBe('ready'), { timeout: 2000 });

    expect(result.current.books.map((b) => b.hash)).toEqual(['epub1']);
  });

  it('reacts to libraryBooks updates without refetching and keeps locally deleted books discoverable as server results (ADR 0014)', async () => {
    h.fetch.mockResolvedValueOnce(
      page({
        items: [serverItem('h1', { title: 'Book H1' }), serverItem('h2', { title: 'Book H2' })],
        total: 2,
      }),
    );
    const initialLibrary: Book[] = [];

    const { result, rerender } = renderHook(
      ({ books }) => useServerBookSearch('book', true, books),
      {
        initialProps: { books: initialLibrary },
      },
    );
    await waitFor(() => expect(result.current.status).toBe('ready'), { timeout: 2000 });
    expect(result.current.books.map((b) => b.hash)).toEqual(['h1', 'h2']);
    expect(result.current.books[0]!.coverHash).toBeNull();

    // Local pull brings h1 with a cover and shelf; h2 was removed from personal shelves (tombstoned).
    const syncedH1: Book = {
      hash: 'h1',
      format: 'EPUB',
      title: 'Synced H1',
      author: 'Author',
      coverHash: 'cov1',
      groupName: 'SciFi',
      groupId: md5Fingerprint('SciFi'),
      createdAt: 1,
      updatedAt: 2,
    };
    const deletedH2: Book = {
      hash: 'h2',
      format: 'EPUB',
      title: 'Deleted H2',
      author: 'Author',
      deletedAt: 99,
      createdAt: 1,
      updatedAt: 2,
    };
    rerender({ books: [syncedH1, deletedH2] });

    // h1 uses live store row; h2 remains searchable as a synthetic server book (not the local tombstone) so it can be re-shelved.
    expect(result.current.books).toHaveLength(2);
    expect(result.current.books[0]).toBe(syncedH1);
    expect(result.current.books[1]!.hash).toBe('h2');
    expect(result.current.books[1]!.deletedAt).toBeUndefined();
    expect(isSyntheticServerBook(result.current.books[1]!)).toBe(true);
    expect(h.fetch).toHaveBeenCalledTimes(1);
  });

  it('falls back when there is no server/token so the caller uses the local filter', async () => {
    h.token = null;
    const { result } = renderHook(() => useServerBookSearch('q', true));
    await waitFor(() => expect(result.current.status).toBe('fallback'), { timeout: 2000 });
    expect(result.current.books).toEqual([]);
    expect(h.fetch).not.toHaveBeenCalled();
  });

  it('falls back on HTTP error responses', async () => {
    h.fetch.mockResolvedValueOnce({
      ok: false,
      statusText: 'Internal Server Error',
      json: async () => ({ detail: 'db busy' }),
    });
    const { result } = renderHook(() => useServerBookSearch('q', true));
    await waitFor(() => expect(result.current.status).toBe('fallback'), { timeout: 2000 });
    expect(result.current.books).toEqual([]);
  });

  it('is idle and never fetches when disabled', () => {
    const { result } = renderHook(() => useServerBookSearch('q', false));
    expect(result.current.status).toBe('idle');
    expect(h.fetch).not.toHaveBeenCalled();
  });
});

describe('searchLibraryBooks & serverBookToBook', () => {
  it('caps the walk at maxResults and reports truncation', async () => {
    h.fetch.mockResolvedValueOnce(
      page({ items: [serverItem('a'), serverItem('b')], total: 5, nextCursor: 'c1' }),
    );
    const result = await searchLibraryBooks('q', { maxResults: 1 });
    expect(result?.items.map((i) => i.hash)).toEqual(['a']);
    expect(result?.truncated).toBe(true);
    expect(result?.total).toBe(5);
    expect(h.fetch).toHaveBeenCalledTimes(1);
  });

  it('returns null without a token', async () => {
    h.token = null;
    expect(await searchLibraryBooks('q')).toBeNull();
    expect(h.fetch).not.toHaveBeenCalled();
  });

  it('populates groupId matching libraryStore when server state carries a shelf', () => {
    const book = serverBookToBook(serverItem('s1', { state: { shelf: 'Fiction/SciFi' } }));
    expect(book.groupName).toBe('Fiction/SciFi');
    expect(book.groupId).toBe(md5Fingerprint('Fiction/SciFi'));
  });

  it('truncates q to 200 characters to stay within OpenAPI maxLength (FN-P2-2)', async () => {
    const longQuery = 'a'.repeat(260);
    h.fetch.mockResolvedValueOnce(page({ items: [], total: 0 }));

    await searchLibraryBooks(longQuery);

    const reqUrl = new URL(h.fetch.mock.calls[0]![0] as string);
    expect(reqUrl.searchParams.get('q')).toHaveLength(200);
  });

  it('maps readingStatus, progress, lastReadAt, synthetic marker, and hasCover (FN-P0-1 & UI-P2-2)', () => {
    const book = serverBookToBook(
      serverItem('s-rich', {
        hasCover: true,
        state: {
          readingStatus: 'reading',
          progress: [4, 10],
          lastReadAt: '2026-02-03T04:05:06Z',
        },
      }),
    );
    expect(book.readingStatus).toBe('reading');
    expect(book.progress).toEqual([4, 10]);
    expect(book.lastUpdated).toBe(Date.parse('2026-02-03T04:05:06Z'));
    expect(isSyntheticServerBook(book)).toBe(true);
    expect(hasServerBookCover(book)).toBe(true);
  });

  it('hydrates authoritative book via GET /api/sync?since=0&type=books&book=<hash> (FN-P0-2)', async () => {
    const synthetic = serverBookToBook(serverItem('s-hydrate', { title: 'Synthetic' }));
    expect(isSyntheticServerBook(synthetic)).toBe(true);

    h.fetch.mockResolvedValueOnce(
      page({
        books: [
          {
            book_hash: 's-hydrate',
            format: 'EPUB',
            title: 'Authoritative Title',
            author: 'Real Author',
            created_at: '2026-01-01T00:00:00Z',
            updated_at: '2026-01-02T00:00:00Z',
            uploaded_at: '2026-01-01T00:00:00Z',
            reading_status: 'finished',
          },
        ],
      }),
    );

    const direct = await fetchServerSyncBook('s-hydrate');
    expect(direct).not.toBeNull();
    expect(direct!.title).toBe('Authoritative Title');
    expect(direct!.remote).toBe('bookroom');
    expect(direct!.syncedAt).toBeTruthy();
    expect(isSyntheticServerBook(direct!)).toBe(false);
    const reqUrl = new URL(h.fetch.mock.calls[0]![0] as string);
    expect(reqUrl.pathname).toBe('/api/sync');
    expect(reqUrl.searchParams.get('since')).toBe('0');
    expect(reqUrl.searchParams.get('type')).toBe('books');
    expect(reqUrl.searchParams.get('book')).toBe('s-hydrate');

    // Confirmed absent on server (ADR 0014 unshelved book) clears syncedAt so client pushes on open/edit.
    h.fetch.mockResolvedValueOnce(page({ books: [] }));
    const absent = await hydrateServerBook(synthetic);
    expect(absent.hash).toBe('s-hydrate');
    expect(isSyntheticServerBook(absent)).toBe(false);
    expect(absent.syncedAt).toBeUndefined();
    expect(absent.deletedAt).toBeUndefined();

    // Tombstoned server row revives cleanly with cleared deletedAt and clock > tombstone.
    h.fetch.mockResolvedValueOnce(
      page({
        books: [
          {
            book_hash: 's-hydrate',
            format: 'EPUB',
            title: 'Previously Removed',
            author: 'Real Author',
            created_at: '2026-01-01T00:00:00Z',
            updated_at: '2026-01-02T00:00:00Z',
            deleted_at: '2026-01-03T00:00:00Z',
            uploaded_at: '2026-01-01T00:00:00Z',
          },
        ],
      }),
    );
    const revived = await hydrateServerBook(synthetic);
    expect(revived.deletedAt).toBeUndefined();
    expect(revived.syncedAt).toBeUndefined();
    expect(revived.updatedAt).toBeGreaterThan(Date.parse('2026-01-03T00:00:00Z'));

    // Fallback when sync endpoint errors still strips synthetic marker and keeps syncedAt.
    h.fetch.mockResolvedValueOnce({ ok: false, status: 500 });
    const fallback = await hydrateServerBook(synthetic);
    expect(fallback.hash).toBe('s-hydrate');
    expect(isSyntheticServerBook(fallback)).toBe(false);
    expect(fallback.syncedAt).toBeTruthy();
  });

  it('fetches paginated library catalog, shelves, and updates book state via /api/v1 (ADR 0014)', async () => {
    h.fetch.mockResolvedValueOnce(
      page({ items: [serverItem('cat-1')], total: 42, nextCursor: 'cur-2' }),
    );
    const catalog = await listLibraryBooks({
      q: 'dune',
      format: 'EPUB',
      sort: 'title',
      order: 'asc',
      limit: 40,
      cursor: 'cur-1',
    });
    expect(catalog?.total).toBe(42);
    expect(catalog?.nextCursor).toBe('cur-2');
    const listUrl = new URL(h.fetch.mock.calls[0]![0] as string);
    expect(listUrl.pathname).toBe('/api/v1/books');
    expect(listUrl.searchParams.get('q')).toBe('dune');
    expect(listUrl.searchParams.get('format')).toBe('EPUB');
    expect(listUrl.searchParams.get('sort')).toBe('title');
    expect(listUrl.searchParams.get('order')).toBe('asc');
    expect(listUrl.searchParams.get('limit')).toBe('40');
    expect(listUrl.searchParams.get('cursor')).toBe('cur-1');

    h.fetch.mockResolvedValueOnce(
      page({ items: [{ path: 'SciFi', name: 'SciFi', depth: 0, count: 3, totalCount: 3 }] }),
    );
    const shelves = await listServerShelves();
    expect(shelves).toHaveLength(1);
    expect(shelves![0]!.path).toBe('SciFi');

    h.fetch.mockResolvedValueOnce(
      page(serverItem('cat-1', { state: { shelf: 'SciFi/Classics' } })),
    );
    const updated = await setServerBookState('cat-1', { shelf: 'SciFi/Classics' });
    expect(updated?.state?.shelf).toBe('SciFi/Classics');
    const [stateUrl, stateInit] = h.fetch.mock.calls[2]!;
    expect(stateUrl).toBe('https://x/api/v1/books/cat-1/state');
    expect(stateInit.method).toBe('PUT');
    expect(JSON.parse(stateInit.body as string)).toEqual({ shelf: 'SciFi/Classics' });
  });

  it('supports loadMore cursor pagination, retry after fallback, and avoids flashing to empty on next query (UI-P0-2)', async () => {
    // First query fails -> fallback -> retry succeeds with truncated result (1000 items + nextCursor) -> loadMore appends next page.
    h.fetch.mockResolvedValueOnce({ ok: false, status: 503 });
    const { result, rerender } = renderHook(({ q }) => useServerBookSearch(q, true, []), {
      initialProps: { q: 'dune' },
    });

    await waitFor(() => expect(result.current.status).toBe('fallback'));

    const firstChunk = Array.from({ length: 1000 }, (_, i) =>
      serverItem(`p${i}`, { title: `Dune ${i}` }),
    );
    h.fetch.mockResolvedValueOnce(page({ items: firstChunk, total: 1001, nextCursor: 'c2' }));
    act(() => {
      result.current.retry();
    });
    await waitFor(() => expect(result.current.status).toBe('ready'));
    expect(result.current.books).toHaveLength(1000);
    expect(result.current.truncated).toBe(true);

    // Load more appends page 2 using cursor=c2.
    h.fetch.mockResolvedValueOnce(
      page({ items: [serverItem('p1000', { title: 'Dune 1000' })], total: 1001 }),
    );
    await act(async () => {
      await result.current.loadMore();
    });
    expect(result.current.books).toHaveLength(1001);
    expect(result.current.books[1000]?.hash).toBe('p1000');
    expect(result.current.truncated).toBe(false);
    const moreUrl = new URL(h.fetch.mock.calls[2]![0] as string);
    expect(moreUrl.searchParams.get('cursor')).toBe('c2');

    // Typing next query enters loading while keeping previous results visible (no local flash).
    let resolveNext: ((resp: unknown) => void) | undefined;
    h.fetch.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveNext = resolve;
        }),
    );
    rerender({ q: 'dune messiah' });
    await waitFor(() => expect(result.current.status).toBe('loading'));
    expect(result.current.books).toHaveLength(1001);
    await waitFor(() => expect(resolveNext).toBeTypeOf('function'));
    resolveNext!(page({ items: [serverItem('p-next', { title: 'Dune Messiah' })], total: 1 }));
    await waitFor(() => expect(result.current.status).toBe('ready'));
    expect(result.current.books.map((b) => b.hash)).toEqual(['p-next']);
  });

  it('caches authenticated server book covers and revokes Blob URLs on clear (UI-P2-2)', async () => {
    const createSpy = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:cover-1');
    const revokeSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    clearServerBookCoverCache();

    h.fetch.mockResolvedValueOnce({
      ok: true,
      blob: async () => new Blob(['img'], { type: 'image/jpeg' }),
    });

    const [url1, url2] = await Promise.all([
      fetchServerBookCoverUrl('cov-hash'),
      fetchServerBookCoverUrl('cov-hash'),
    ]);
    expect(url1).toBe('blob:cover-1');
    expect(url2).toBe('blob:cover-1');
    expect(h.fetch).toHaveBeenCalledTimes(1);

    clearServerBookCoverCache();
    expect(revokeSpy).toHaveBeenCalledWith('blob:cover-1');
    createSpy.mockRestore();
    revokeSpy.mockRestore();
  });

  it('records and clears remote byte size from serverBookToBook without polluting local books', () => {
    clearServerBookCoverCache();
    const synth = serverBookToBook(serverItem('sized-book', { size: 9_654_321 }));
    expect(getServerBookSize(synth)).toBe(9_654_321);
    expect(getServerBookSize({ ...synth, remote: 'local' })).toBeNull();

    clearServerBookCoverCache();
    expect(getServerBookSize(synth)).toBeNull();
  });

  it('keeps streaming order stable and applies final relevance re-rank once all providers settle', async () => {
    h.fetch.mockResolvedValueOnce(
      page({
        items: [
          serverItem('noisy', { title: 'Guide to Dune Universe', authors: ['Other'] }),
          serverItem('exact', { title: 'Dune', authors: ['Frank Herbert'] }),
        ],
        total: 2,
      }),
    );

    const slowExternal = {
      id: 'ext-slow',
      name: 'Slow',
      url: 'https://slow.example.test',
      enabled: true,
      anonymous: true,
    };

    const { result } = renderHook(() =>
      useServerBookSearch('dune', true, [], {
        primaryEnabled: true,
        externalSources: [slowExternal],
        immediateNonce: 1,
      }),
    );

    // Wait for primary search to flush while external search is still in-flight.
    await waitFor(() => expect(result.current.books.length).toBe(2), { timeout: 2000 }).catch(
      () => {},
    );
    if (result.current.isStreaming) {
      // Near top of page, live streaming reranks exact match to top immediately.
      expect(result.current.books.map((b) => b.hash)).toEqual(['exact', 'noisy']);
    }

    await waitFor(() => expect(result.current.status).toBe('ready'), { timeout: 2000 });
    // After settling, exact match ranks first.
    expect(result.current.books.map((b) => b.hash)).toEqual(['exact', 'noisy']);
  });

  it('sets loadMoreError when pagination fails and clears repeated cursor loops', async () => {
    const firstPage = Array.from({ length: 1000 }, (_, i) => serverItem(`p${i}`));
    h.fetch
      .mockResolvedValueOnce(page({ items: firstPage, total: 1001, nextCursor: 'c1' }))
      .mockRejectedValueOnce(new Error('network down'))
      .mockResolvedValueOnce(page({ items: firstPage, total: 1001, nextCursor: 'c1' }));

    const { result } = renderHook(() =>
      useServerBookSearch('dune', true, [], { immediateNonce: 1 }),
    );
    await waitFor(() => expect(result.current.status).toBe('ready'));
    expect(result.current.truncated).toBe(true);

    // First loadMore fails -> sets loadMoreError so auto-scroll pauses.
    act(() => {
      result.current.loadMore();
    });
    await waitFor(() => expect(result.current.loadingMore).toBe(false));
    expect(result.current.loadMoreError).toBe(true);
    expect(result.current.truncated).toBe(true);

    // Manual retry returns repeated cursor -> clears cursor & stops truncation.
    act(() => {
      result.current.loadMore();
    });
    await waitFor(() => expect(result.current.truncated).toBe(false));
    expect(result.current.loadMoreError).toBe(false);
    expect(result.current.loadingMore).toBe(false);
  });

  it('integrates popular OPDS catalogs when enabled and re-searches immediately when selectedPopularCatalogIds changes', async () => {
    const seenUrls: string[] = [];
    h.fetch.mockImplementation(async (input: unknown) => {
      const url = String(input instanceof Request ? input.url : input);
      seenUrls.push(url);
      const decoded = decodeURIComponent(url);
      if (url.includes('gutenberg.org') || decoded.includes('gutenberg.org')) {
        return new Response(
          `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <id>urn:gutenberg</id>
  <title>Project Gutenberg</title>
  <entry>
    <id>https://www.gutenberg.org/ebooks/11</id>
    <title>Alice in Wonderland</title>
    <author><name>Lewis Carroll</name></author>
    <link rel="http://opds-spec.org/acquisition" href="https://www.gutenberg.org/ebooks/11.epub3.images" type="application/epub+zip" />
  </entry>
</feed>`,
          { status: 200, headers: { 'content-type': 'application/atom+xml' } },
        );
      }
      if (url.includes('unglue.it') || decoded.includes('unglue.it')) {
        return new Response(
          `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <id>urn:unglue</id>
  <title>Unglue.it</title>
  <entry>
    <id>https://unglue.it/work/99</id>
    <title>Alice Annotated</title>
    <author><name>Lewis Carroll</name></author>
    <link rel="http://opds-spec.org/acquisition/open-access" href="https://unglue.it/99.epub" type="application/epub+zip" />
  </entry>
</feed>`,
          { status: 200, headers: { 'content-type': 'application/atom+xml' } },
        );
      }
      return page({ items: [serverItem('primary-alice', { title: 'Alice Primary' })], total: 1 });
    });

    const { result, rerender } = renderHook(
      ({ selectedIds }: { selectedIds: string[] }) =>
        useServerBookSearch('alice', true, [], {
          immediateNonce: 1,
          popularCatalogsEnabled: true,
          selectedPopularCatalogIds: selectedIds,
        }),
      { initialProps: { selectedIds: ['gutenberg'] } },
    );

    await waitFor(() => expect(result.current.status).toBe('ready'));
    expect(
      seenUrls.some((u) => u.includes('gutenberg') || decodeURIComponent(u).includes('gutenberg')),
    ).toBe(true);
    expect(result.current.books.map((b) => b.title)).toContain('Alice in Wonderland');
    expect(result.current.books.map((b) => b.title)).not.toContain('Alice Annotated');

    // Switching selectedPopularCatalogIds must trigger immediate re-search for the new subset.
    rerender({ selectedIds: ['unglue.it'] });

    await waitFor(() => {
      expect(result.current.books.map((b) => b.title)).toContain('Alice Annotated');
    });
    expect(result.current.books.map((b) => b.title)).not.toContain('Alice in Wonderland');
  });

  it('triggers immediate re-search when SearchSource.selectedSubSources changes', async () => {
    const externalPaths: string[] = [];
    h.fetch.mockImplementation(async (input: unknown, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes('/search-source/proxy') && typeof init?.body === 'string') {
        const proxyPayload = JSON.parse(init.body) as { serverUrl: string; path: string };
        externalPaths.push(`${proxyPayload.serverUrl}${proxyPayload.path}`);
        if (proxyPayload.path.includes('sub%3Ab')) {
          return new Response(
            JSON.stringify({
              items: [serverItem('ext-b', { title: 'Dune Book From Sub B' })],
              total: 1,
              truncated: false,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            items: [serverItem('ext-a', { title: 'Dune Book From Sub A' })],
            total: 1,
            truncated: false,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('hub.example.com')) {
        externalPaths.push(url);
        if (url.includes('sub%3Ab')) {
          return new Response(
            JSON.stringify({
              items: [serverItem('ext-b', { title: 'Dune Book From Sub B' })],
              total: 1,
              truncated: false,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            items: [serverItem('ext-a', { title: 'Dune Book From Sub A' })],
            total: 1,
            truncated: false,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return page({ items: [], total: 0 });
    });

    const baseExt = {
      id: 'ext-sub',
      name: 'Hub',
      url: 'https://hub.example.com',
      enabled: true,
      anonymous: true,
    };

    const { result, rerender } = renderHook(
      ({ subSources }: { subSources: string[] }) =>
        useServerBookSearch('dune', true, [], {
          immediateNonce: 1,
          externalSources: [{ ...baseExt, selectedSubSources: subSources }],
        }),
      { initialProps: { subSources: ['sub:a'] } },
    );

    await waitFor(() => {
      expect(result.current.books.map((b) => b.hash)).toContain('ext-a');
    });

    rerender({ subSources: ['sub:b'] });

    await waitFor(() => {
      expect(result.current.books.map((b) => b.hash)).toContain('ext-b');
    });
    expect(externalPaths.some((u) => u.includes('sources=sub%3Aa'))).toBe(true);
    expect(externalPaths.some((u) => u.includes('sources=sub%3Ab'))).toBe(true);
  });

  it('paginates round-robin across primary, external, and popular OPDS providers until all cursors are exhausted', async () => {
    let primaryCalls = 0;
    const priFiller = Array.from({ length: 1000 }, (_, i) =>
      serverItem(`pri-1-${i}`, { title: `Sherlock Primary Filler ${i}` }),
    );
    h.fetch.mockImplementation(async (input: unknown, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      const decoded = decodeURIComponent(url);
      if (url.includes('/search-source/proxy') && typeof init?.body === 'string') {
        const proxyPayload = JSON.parse(init.body) as { serverUrl: string; path: string };
        if (proxyPayload.path.includes('cursor=ext-c2')) {
          return new Response(
            JSON.stringify({
              items: [serverItem('ext-2', { title: 'Sherlock External Page 2' })],
              total: 2,
              truncated: false,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            items: [serverItem('ext-1', { title: 'Sherlock External Page 1' })],
            total: 2,
            truncated: true,
            nextCursor: 'ext-c2',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('hub.example.com')) {
        if (url.includes('cursor=ext-c2')) {
          return new Response(
            JSON.stringify({
              items: [serverItem('ext-2', { title: 'Sherlock External Page 2' })],
              total: 2,
              truncated: false,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            items: [serverItem('ext-1', { title: 'Sherlock External Page 1' })],
            total: 2,
            truncated: true,
            nextCursor: 'ext-c2',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('firesidefolio.com') || decoded.includes('firesidefolio.com')) {
        if (url.includes('page=2') || decoded.includes('page=2')) {
          return new Response(
            `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <id>urn:ff:2</id>
  <title>Fireside Page 2</title>
  <entry>
    <id>urn:ff:book2</id>
    <title>Sherlock Fireside Page 2 Book</title>
    <author><name>Author Two</name></author>
    <link rel="http://opds-spec.org/acquisition" href="https://firesidefolio.com/2.epub" type="application/epub+zip" />
  </entry>
</feed>`,
            { status: 200, headers: { 'content-type': 'application/atom+xml' } },
          );
        }
        return new Response(
          `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <id>urn:ff:1</id>
  <title>Fireside Page 1</title>
  <link rel="next" href="https://firesidefolio.com/opds/catalog/list?q=sherlock&amp;page=2" type="application/atom+xml" />
  <entry>
    <id>urn:ff:book1</id>
    <title>Sherlock Fireside Page 1 Book</title>
    <author><name>Author One</name></author>
    <link rel="http://opds-spec.org/acquisition" href="https://firesidefolio.com/1.epub" type="application/epub+zip" />
  </entry>
</feed>`,
          { status: 200, headers: { 'content-type': 'application/atom+xml' } },
        );
      }

      primaryCalls += 1;
      if (primaryCalls === 1) {
        return page({
          items: [serverItem('pri-1', { title: 'Sherlock Primary Page 1' }), ...priFiller.slice(1)],
          total: 1001,
          nextCursor: 'pri-c2',
        });
      }
      return page({
        items: [serverItem('pri-2', { title: 'Sherlock Primary Page 2' })],
        total: 1001,
      });
    });

    const extSource = {
      id: 'ext-multi',
      name: 'Hub',
      url: 'https://hub.example.com',
      enabled: true,
      anonymous: true,
    };

    const { result } = renderHook(() =>
      useServerBookSearch('sherlock', true, [], {
        immediateNonce: 1,
        externalSources: [extSource],
        popularCatalogsEnabled: true,
        selectedPopularCatalogIds: ['firesidefolio'],
      }),
    );

    await waitFor(() => expect(result.current.status).toBe('ready'));
    expect(result.current.books.map((b) => b.title)).toEqual(
      expect.arrayContaining([
        'Sherlock Primary Page 1',
        'Sherlock External Page 1',
        'Sherlock Fireside Page 1 Book',
      ]),
    );
    expect(result.current.truncated).toBe(true);

    // Trigger loadMore until all 3 providers exhaust their cursors.
    for (let i = 0; i < 3; i += 1) {
      if (!result.current.truncated) break;
      act(() => {
        result.current.loadMore();
      });
      await waitFor(() => expect(result.current.loadingMore).toBe(false));
    }

    expect(result.current.truncated).toBe(false);
    expect(result.current.books.map((b) => b.title)).toEqual(
      expect.arrayContaining([
        'Sherlock Primary Page 1',
        'Sherlock Primary Page 2',
        'Sherlock External Page 1',
        'Sherlock External Page 2',
        'Sherlock Fireside Page 1 Book',
        'Sherlock Fireside Page 2 Book',
      ]),
    );
  });

  it('keeps cumulative total >= loaded count across OPDS loadMore pages (CLI-P2-04)', async () => {
    h.fetch.mockImplementation(async (input: unknown) => {
      const url = String(input instanceof Request ? input.url : input);
      const decoded = decodeURIComponent(url);
      if (decoded.includes('page=2')) {
        return new Response(
          `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <id>urn:ff:2</id>
  <title>Fireside Page 2</title>
  <entry>
    <id>urn:ff:b2</id>
    <title>Sherlock Fireside Book 2</title>
    <author><name>Author Two</name></author>
    <link rel="http://opds-spec.org/acquisition" href="https://firesidefolio.com/2.epub" type="application/epub+zip" />
  </entry>
</feed>`,
          { status: 200, headers: { 'content-type': 'application/atom+xml' } },
        );
      }
      return new Response(
        `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <id>urn:ff:1</id>
  <title>Fireside Page 1</title>
  <link rel="next" href="https://firesidefolio.com/opds/catalog/list?q=sherlock&amp;page=2" type="application/atom+xml" />
  <entry>
    <id>urn:ff:b1</id>
    <title>Sherlock Fireside Book 1</title>
    <author><name>Author One</name></author>
    <link rel="http://opds-spec.org/acquisition" href="https://firesidefolio.com/1.epub" type="application/epub+zip" />
  </entry>
</feed>`,
        { status: 200, headers: { 'content-type': 'application/atom+xml' } },
      );
    });

    const { result } = renderHook(() =>
      useServerBookSearch('sherlock', true, [], {
        immediateNonce: 1,
        primaryEnabled: false,
        popularCatalogsEnabled: true,
        selectedPopularCatalogIds: ['firesidefolio'],
      }),
    );

    await waitFor(() => expect(result.current.status).toBe('ready'));
    expect(result.current.total).toBe(1);
    expect(result.current.truncated).toBe(true);

    act(() => {
      result.current.loadMore();
    });
    await waitFor(() => expect(result.current.loadingMore).toBe(false));
    expect(result.current.books).toHaveLength(2);
    expect(result.current.total).toBe(2);
  });
});
