// @vitest-environment jsdom
import { act, cleanup, render, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { Book } from '@/types/book';
import type { SearchSource } from '@/types/searchSource';

const h = vi.hoisted(() => ({
  base: 'https://main.example.com' as string | null,
  token: 'main-tok' as string | null,
  local: {} as Record<string, Book>,
  coverThumbnails: new Map<string, { coverHash: string | null; url: string }>(),
  fetchMock: vi.fn(),
  extFetchMock: vi.fn(),
}));

vi.mock('@/services/environment', () => ({
  getBaseUrl: () => h.base,
  getAPIBaseUrl: () => (h.base ? `${h.base}/api` : ''),
  isTauriAppPlatform: () => true,
  isWebAppPlatform: () => false,
  getInitializedAppService: () => null,
}));

vi.mock('@/services/bookroom/session', async (importOriginal) => {
  const orig = await importOriginal<typeof import('@/services/bookroom/session')>();
  return {
    ...orig,
    getValidAccessToken: async () => h.token,
  };
});

vi.mock('@tauri-apps/plugin-http', () => ({
  fetch: (...args: unknown[]) => h.extFetchMock(...args),
}));

vi.mock('@/store/libraryStore', () => {
  const getState = () => ({
    library: Object.values(h.local),
    getBookByHash: (hash: string) => h.local[hash],
    coverThumbnails: h.coverThumbnails,
  });
  const useLibraryStore = (selector?: (s: ReturnType<typeof getState>) => unknown) =>
    selector ? selector(getState()) : getState();
  useLibraryStore.getState = getState;
  return { useLibraryStore };
});

vi.mock('@/hooks/useDefaultBookshelfCovers', () => ({
  useDefaultBookshelfCovers: () => ({ hideCovers: false, plainPlaceholderCovers: false }),
}));

vi.mock('@/services/coverThumbnailService', () => ({
  observeCoverForThumbnail: () => () => {},
}));

import { useServerBookSearch } from '@/app/library/hooks/useServerBookSearch';
import {
  clearServerBookCoverCache,
  fetchServerBookCoverUrl,
  getCachedServerBookCoverUrl,
  hasServerBookCover,
  PRIMARY_SOURCE_ID,
  registerBookSourceMeta,
} from '@/services/bookroom/api';
import { fetchExternalBookCoverUrl } from '@/services/bookroom/externalClient';
import { setSearchBookRuntimeData } from '@/services/search/types';
import BookCover from '@/components/BookCover';

const extSourceA: SearchSource = {
  id: 'ext-a',
  name: 'Source A',
  url: 'https://a.example.com',
  enabled: true,
  anonymous: true,
};

const extSourceB: SearchSource = {
  id: 'ext-b',
  name: 'Source B',
  url: 'https://b.example.com',
  enabled: true,
  anonymous: true,
};

const serverItem = (hash: string, title: string, over: Record<string, unknown> = {}) => ({
  hash,
  format: 'EPUB',
  size: 1000,
  title,
  authors: ['Liu Cixin'],
  tags: [],
  hasCover: true,
  addedAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
  ...over,
});

beforeEach(() => {
  h.base = 'https://main.example.com';
  h.token = 'main-tok';
  h.local = {};
  h.coverThumbnails.clear();
  clearServerBookCoverCache();
  h.fetchMock.mockReset();
  h.extFetchMock.mockReset();
  vi.stubGlobal('fetch', h.fetchMock);
});

afterEach(() => {
  cleanup();
  clearServerBookCoverCache();
  vi.unstubAllGlobals();
});

describe('useServerBookSearch multi-source coordination', () => {
  test('searches primary + external sources concurrently, filters by top-level source, and merges same works', async () => {
    h.fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          items: [serverItem('h-main', '三体', { format: 'EPUB' })],
          total: 1,
        }),
        { status: 200 },
      ),
    );
    h.extFetchMock.mockImplementation(async (url: string) => {
      if (url.startsWith('https://a.example.com')) {
        return new Response(
          JSON.stringify({
            items: [
              serverItem('ext-a-1', '三体', { format: 'TXT' }),
              serverItem('ext-a-2', '三体Ⅱ黑暗森林', { format: 'EPUB' }),
            ],
            total: 2,
          }),
          { status: 200 },
        );
      }
      return new Response('err', { status: 500 });
    });

    const { result } = renderHook(() =>
      useServerBookSearch('三体', true, [], {
        primaryEnabled: true,
        externalSources: [extSourceA, extSourceB],
        immediateNonce: 1,
      }),
    );

    await waitFor(() => expect(result.current.isStreaming).toBe(false), { timeout: 2000 });
    expect(result.current.status).toBe('ready');
    // 三体 merged into 1 work + 流浪地球 = 2 works
    expect(result.current.works).toHaveLength(2);
    expect(result.current.works[0]!.candidates).toHaveLength(2);

    const statusById = new Map(result.current.providerStatuses.map((s) => [s.sourceId, s]));
    expect(statusById.get(PRIMARY_SOURCE_ID)?.status).toBe('done');
    expect(statusById.get('ext-a')?.status).toBe('done');
    expect(statusById.get('ext-b')?.status).toBe('error');

    // Filter by top-level source 'ext-a' instantaneously without extra fetches
    act(() => {
      result.current.setActiveSourceId('ext-a');
    });
    expect(result.current.books).toHaveLength(2);
    expect(result.current.books.map((b) => b.title)).toEqual(['三体', '三体Ⅱ黑暗森林']);

    // Retry only failed ext-b
    h.extFetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          items: [serverItem('ext-b-1', '三体Ⅲ死神永生', { format: 'EPUB' })],
          total: 1,
        }),
        { status: 200 },
      ),
    );
    act(() => {
      result.current.setActiveSourceId('all');
      result.current.retrySource('ext-b');
    });

    await waitFor(() => {
      const bStatus = result.current.providerStatuses.find((s) => s.sourceId === 'ext-b');
      expect(bStatus?.status).toBe('done');
    });
    expect(result.current.works).toHaveLength(3);
  });

  test('stop() aborts in-flight external requests and keeps partial results', async () => {
    h.fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          items: [serverItem('h-fast', 'Fast Book')],
          total: 1,
        }),
        { status: 200 },
      ),
    );
    let aborted = false;
    h.extFetchMock.mockImplementation(
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => {
            aborted = true;
            reject(new DOMException('Aborted', 'AbortError'));
          });
        }),
    );

    const { result } = renderHook(() =>
      useServerBookSearch('fast', true, [], {
        primaryEnabled: true,
        externalSources: [extSourceA],
        immediateNonce: 1,
      }),
    );

    await waitFor(() =>
      expect(
        result.current.providerStatuses.find((s) => s.sourceId === PRIMARY_SOURCE_ID)?.status,
      ).toBe('done'),
    );
    expect(result.current.isStreaming).toBe(true);

    act(() => {
      result.current.stop();
    });

    expect(aborted).toBe(true);
    expect(result.current.isStreaming).toBe(false);
    expect(result.current.providerStatuses.find((s) => s.sourceId === 'ext-a')?.status).toBe(
      'stopped',
    );
    expect(result.current.books).toHaveLength(1);
    expect(result.current.books[0]!.hash).toBe('h-fast');
  });

  test('loadMore paginates sequentially across multiple external sources without concurrent overlap', async () => {
    h.extFetchMock.mockImplementation(async (url: string) => {
      const parsed = new URL(url);
      const cursor = parsed.searchParams.get('cursor');
      if (url.startsWith('https://a.example.com')) {
        if (!cursor) {
          return new Response(
            JSON.stringify({
              items: [serverItem('a-1', 'Book A1')],
              total: 2,
              nextCursor: 'a-c2',
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            items: [serverItem('a-2', 'Book A2')],
            total: 2,
          }),
          { status: 200 },
        );
      }
      if (url.startsWith('https://b.example.com')) {
        if (!cursor) {
          return new Response(
            JSON.stringify({
              items: [serverItem('b-1', 'Book B1')],
              total: 2,
              nextCursor: 'b-c2',
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            items: [serverItem('b-2', 'Book B2')],
            total: 2,
          }),
          { status: 200 },
        );
      }
      return new Response('not found', { status: 404 });
    });

    const { result } = renderHook(() =>
      useServerBookSearch('book', true, [], {
        primaryEnabled: false,
        externalSources: [extSourceA, extSourceB],
        immediateNonce: 1,
      }),
    );

    await waitFor(() => expect(result.current.status).toBe('ready'));
    expect(result.current.truncated).toBe(true);
    expect(result.current.works.map((w) => w.displayBook.title)).toEqual(['Book A1', 'Book B1']);

    // Verify requested page size is 100
    const firstUrl = new URL(h.extFetchMock.mock.calls[0]![0] as string);
    expect(firstUrl.searchParams.get('limit')).toBe('100');

    // Calling loadMore twice synchronously must not launch concurrent requests
    act(() => {
      result.current.loadMore();
      result.current.loadMore();
    });
    await waitFor(() => expect(result.current.loadingMore).toBe(false));
    await waitFor(() => expect(result.current.works).toHaveLength(3));
    expect(result.current.truncated).toBe(true);

    // Second loadMore exhausts ext-b's cursor
    act(() => {
      result.current.loadMore();
    });
    await waitFor(() => expect(result.current.loadingMore).toBe(false));
    await waitFor(() => expect(result.current.works).toHaveLength(4));
    expect(result.current.truncated).toBe(false);
    expect(result.current.works.map((w) => w.displayBook.title)).toEqual([
      'Book A1',
      'Book B1',
      'Book A2',
      'Book B2',
    ]);
  });

  test('stop() during 350ms debounce cancels timer and prevents delayed network requests (CLI-P1-01)', async () => {
    h.fetchMock.mockResolvedValue(new Response(JSON.stringify({ items: [], total: 0 })));
    h.extFetchMock.mockResolvedValue(new Response(JSON.stringify({ items: [], total: 0 })));

    const { result } = renderHook(() =>
      useServerBookSearch('debounced query', true, [], {
        primaryEnabled: true,
        externalSources: [extSourceA],
      }),
    );

    expect(result.current.isStreaming).toBe(true);
    act(() => {
      result.current.stop();
    });

    expect(result.current.isStreaming).toBe(false);
    expect(result.current.providerStatuses.every((s) => s.status === 'stopped')).toBe(true);

    // Wait past the 350ms debounce window and confirm no requests ever fired.
    await new Promise((r) => setTimeout(r, 450));
    expect(h.fetchMock).not.toHaveBeenCalled();
    expect(h.extFetchMock).not.toHaveBeenCalled();
    expect(result.current.isStreaming).toBe(false);
  });

  test('concurrent primary + external flushes in same batch preserve synthByKey (CLI-P2-01) and lowercase format works (CLI-P2-06)', async () => {
    h.fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          items: [serverItem('p-lower', 'Primary Lowercase', { format: 'epub' })],
          total: 1,
        }),
        { status: 200 },
      ),
    );
    h.extFetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          items: [
            serverItem('e-lower', 'External Lowercase', { format: 'txt', alternates: undefined }),
          ],
          total: 1,
        }),
        { status: 200 },
      ),
    );

    const { result } = renderHook(() =>
      useServerBookSearch('lowercase', true, [], {
        primaryEnabled: true,
        externalSources: [extSourceA],
        immediateNonce: 1,
      }),
    );

    await waitFor(() => expect(result.current.isStreaming).toBe(false));
    expect(result.current.books.map((b) => b.hash)).toEqual(
      expect.arrayContaining(['p-lower', 'e-lower']),
    );
    const primaryBook1 = result.current.books.find((b) => b.hash === 'p-lower');
    expect(primaryBook1?.format).toBe('EPUB');

    // Rerendering / switching tab and back must reuse the exact same synthByKey Book snapshot.
    act(() => {
      result.current.setActiveSourceId(PRIMARY_SOURCE_ID);
    });
    const primaryBook2 = result.current.books.find((b) => b.hash === 'p-lower');
    expect(primaryBook2).toBe(primaryBook1);
  });

  test('switching activeSourceId aborts in-flight loadMore and unlocks loadingMore on new tab (CLI-P2-02)', async () => {
    h.extFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const parsed = new URL(url);
      const cursor = parsed.searchParams.get('cursor');
      if (url.startsWith('https://a.example.com')) {
        if (!cursor) {
          return new Response(
            JSON.stringify({ items: [serverItem('a-1', 'Book A1')], total: 2, nextCursor: 'a-c2' }),
            { status: 200 },
          );
        }
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'));
          });
        });
      }
      if (url.startsWith('https://b.example.com')) {
        if (!cursor) {
          return new Response(
            JSON.stringify({ items: [serverItem('b-1', 'Book B1')], total: 2, nextCursor: 'b-c2' }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ items: [serverItem('b-2', 'Book B2')], total: 2 }), {
          status: 200,
        });
      }
      return new Response('err', { status: 404 });
    });

    const { result } = renderHook(() =>
      useServerBookSearch('book', true, [], {
        primaryEnabled: false,
        externalSources: [extSourceA, extSourceB],
        immediateNonce: 1,
      }),
    );

    await waitFor(() => expect(result.current.status).toBe('ready'));
    act(() => {
      result.current.setActiveSourceId('ext-a');
    });
    act(() => {
      result.current.loadMore();
    });
    expect(result.current.loadingMore).toBe(true);

    // Switch tab before ext-a page 2 settles -> must cancel and allow ext-b loadMore immediately.
    act(() => {
      result.current.setActiveSourceId('ext-b');
    });
    expect(result.current.loadingMore).toBe(false);
    expect(result.current.loadMoreError).toBe(false);

    act(() => {
      result.current.loadMore();
    });
    await waitFor(() => expect(result.current.loadingMore).toBe(false));
    expect(result.current.books.map((b) => b.hash)).toEqual(['b-1', 'b-2']);
  });

  test('failed round-robin loadMore retries the failed source instead of skipping it (CLI-P2-03)', async () => {
    let aPage2Calls = 0;
    h.extFetchMock.mockImplementation(async (url: string) => {
      const parsed = new URL(url);
      const cursor = parsed.searchParams.get('cursor');
      if (url.startsWith('https://a.example.com')) {
        if (!cursor) {
          return new Response(
            JSON.stringify({ items: [serverItem('a-1', 'Book A1')], total: 2, nextCursor: 'a-c2' }),
            { status: 200 },
          );
        }
        aPage2Calls += 1;
        if (aPage2Calls === 1) {
          return new Response('boom', { status: 500 });
        }
        return new Response(JSON.stringify({ items: [serverItem('a-2', 'Book A2')], total: 2 }), {
          status: 200,
        });
      }
      if (url.startsWith('https://b.example.com')) {
        if (!cursor) {
          return new Response(
            JSON.stringify({ items: [serverItem('b-1', 'Book B1')], total: 2, nextCursor: 'b-c2' }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ items: [serverItem('b-2', 'Book B2')], total: 2 }), {
          status: 200,
        });
      }
      return new Response('not found', { status: 404 });
    });

    const { result } = renderHook(() =>
      useServerBookSearch('book', true, [], {
        primaryEnabled: false,
        externalSources: [extSourceA, extSourceB],
        immediateNonce: 1,
      }),
    );

    await waitFor(() => expect(result.current.status).toBe('ready'));

    act(() => {
      result.current.loadMore();
    });
    await waitFor(() => expect(result.current.loadingMore).toBe(false));
    expect(result.current.loadMoreError).toBe(true);
    expect(aPage2Calls).toBe(1);

    // Retry must hit ext-a again rather than skipping to ext-b.
    act(() => {
      result.current.loadMore();
    });
    await waitFor(() => expect(result.current.loadingMore).toBe(false));
    expect(result.current.loadMoreError).toBe(false);
    expect(aPage2Calls).toBe(2);
    expect(result.current.works.map((w) => w.displayBook.hash)).toContain('a-2');
  });

  test('retrySource resets stale progress/cursors, preserves paginated order, and deletedAt drops source (CLI-P2-05, CLI-P2-07)', async () => {
    let extAFails = true;
    h.extFetchMock.mockImplementation(async (url: string) => {
      const parsed = new URL(url);
      const cursor = parsed.searchParams.get('cursor');
      if (url.startsWith('https://a.example.com')) {
        if (extAFails) {
          const encoder = new TextEncoder();
          const ndjson =
            [
              JSON.stringify({ type: 'start', sourcesTotal: 5 }),
              JSON.stringify({ type: 'progress', sourcesDone: 3, sourcesTotal: 5 }),
              JSON.stringify({ type: 'error', message: 'upstream failed' }),
            ].join('\n') + '\n';
          return new Response(encoder.encode(ndjson), {
            status: 200,
            headers: { 'content-type': 'application/x-ndjson' },
          });
        }
        const encoder = new TextEncoder();
        const ndjson =
          [
            JSON.stringify({ type: 'start', sourcesTotal: 5 }),
            JSON.stringify({ type: 'progress', sourcesDone: 1, sourcesTotal: 5 }),
            JSON.stringify({
              type: 'batch',
              sourcesDone: 5,
              sourcesTotal: 5,
              items: [serverItem('a-retry', 'Retry Book')],
            }),
            JSON.stringify({ type: 'done', sourcesDone: 5, sourcesTotal: 5, totalItems: 1 }),
          ].join('\n') + '\n';
        return new Response(encoder.encode(ndjson), {
          status: 200,
          headers: { 'content-type': 'application/x-ndjson' },
        });
      }
      if (url.startsWith('https://b.example.com')) {
        if (!cursor) {
          return new Response(
            JSON.stringify({
              items: [serverItem('b-1', 'ZZZ Page1 Book')],
              total: 2,
              nextCursor: 'b-c2',
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            items: [serverItem('b-2', 'Book')],
            total: 2,
          }),
          { status: 200 },
        );
      }
      return new Response('err', { status: 500 });
    });

    const { result, rerender } = renderHook(
      ({ sources }) =>
        useServerBookSearch('book', true, [], {
          primaryEnabled: false,
          externalSources: sources,
          immediateNonce: 1,
        }),
      { initialProps: { sources: [extSourceA, extSourceB] } },
    );

    await waitFor(() => {
      expect(result.current.providerStatuses.find((s) => s.sourceId === 'ext-a')?.status).toBe(
        'error',
      );
      expect(result.current.providerStatuses.find((s) => s.sourceId === 'ext-b')?.status).toBe(
        'done',
      );
    });
    expect(
      result.current.providerStatuses.find((s) => s.sourceId === 'ext-a')?.subSourcesDone,
    ).toBe(3);

    // Paginate ext-b so lastPaginatedSourceIdRef becomes non-null.
    act(() => {
      result.current.loadMore('ext-b');
    });
    await waitFor(() => expect(result.current.loadingMore).toBe(false));
    const orderBeforeRetry = result.current.works.map((w) => w.displayBook.hash);
    expect(orderBeforeRetry).toEqual(['b-1', 'b-2']);

    // Retry ext-a: resets stale progress and real-time auto-reranks works by relevance ('Book' > 'Retry Book' > 'ZZZ Page1 Book').
    extAFails = false;
    act(() => {
      result.current.retrySource('ext-a');
    });
    await waitFor(() => {
      expect(result.current.providerStatuses.find((s) => s.sourceId === 'ext-a')?.status).toBe(
        'done',
      );
    });
    const hashesAfterRetry = result.current.works.map((w) => w.displayBook.hash);
    expect(hashesAfterRetry[0]).toBe('b-2');
    expect(hashesAfterRetry).toContain('a-retry');
    expect(hashesAfterRetry).toContain('b-1');

    // Soft-deleting ext-a in unfiltered externalSources removes it from providers immediately (CLI-P2-07).
    rerender({ sources: [{ ...extSourceA, deletedAt: Date.now() }, extSourceB] });
    await waitFor(() => {
      expect(result.current.providerStatuses.some((s) => s.sourceId === 'ext-a')).toBe(false);
    });
  });
});

describe('BookCover multi-source cache isolation', () => {
  test('isolates cover cache and thumbnails by sourceId and hash', async () => {
    const createSpy = vi
      .spyOn(URL, 'createObjectURL')
      .mockReturnValueOnce('blob:primary-cover')
      .mockReturnValueOnce('blob:external-cover');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});

    const sharedHash = 'deadbeef'.repeat(4);

    // Local library thumbnail for sharedHash exists in libraryStore
    h.coverThumbnails.set(sharedHash, { coverHash: null, url: 'blob:local-thumb' });

    h.fetchMock.mockResolvedValueOnce(
      new Response(new Blob(['p'], { type: 'image/png' }), { status: 200 }),
    );
    h.extFetchMock.mockResolvedValueOnce(
      new Response(new Blob(['e'], { type: 'image/png' }), { status: 200 }),
    );

    const primaryUrl = await fetchServerBookCoverUrl(sharedHash, PRIMARY_SOURCE_ID);
    const extUrl = await fetchExternalBookCoverUrl(extSourceA, sharedHash);

    expect(primaryUrl).toBe('blob:primary-cover');
    expect(extUrl).toBe('blob:external-cover');
    expect(getCachedServerBookCoverUrl(sharedHash, PRIMARY_SOURCE_ID)).toBe('blob:primary-cover');
    expect(getCachedServerBookCoverUrl(sharedHash, extSourceA.id)).toBe('blob:external-cover');
    expect(createSpy).toHaveBeenCalledTimes(2);

    // Render external BookCover with the same sharedHash: must use external cover, NOT local thumbnail or primary cover
    const extBook: Book = {
      hash: sharedHash,
      format: 'EPUB',
      title: 'External Book',
      author: 'A',
      coverHash: null,
      createdAt: 0,
      updatedAt: 0,
    };
    registerBookSourceMeta(extBook, { sourceId: extSourceA.id, hasCover: true, size: 123 });
    setSearchBookRuntimeData(extBook, {
      origin: 'external',
      externalCoverRef: {
        source: extSourceA,
        bookId: sharedHash,
        cacheKeyId: sharedHash,
      },
    });
    expect(hasServerBookCover(extBook)).toBe(true);

    const { container } = render(<BookCover book={extBook} />);
    const img = container.querySelector('img');
    expect(img?.getAttribute('src')).toBe('blob:external-cover');
  });
});
