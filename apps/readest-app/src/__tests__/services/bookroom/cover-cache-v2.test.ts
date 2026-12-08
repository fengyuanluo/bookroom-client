import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  userId: 'user-a',
  baseUrl: 'https://br.example.com',
  fetchMock: vi.fn(),
  cacheStore: new Map<string, Response>(),
  cacheDeleteSpy: vi.fn(),
}));

vi.mock('@/services/environment', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/environment')>();
  return {
    ...actual,
    getBaseUrl: () => h.baseUrl,
  };
});

vi.mock('@/services/bookroom/session', () => ({
  onAccountReset: () => () => {},
  getSession: () => ({
    accessToken: 'tok-123',
    user: { id: h.userId, email: 'a@example.com' },
  }),
  getValidAccessToken: async () => 'tok-123',
}));

import {
  clearServerBookCoverCache,
  COVER_CACHE_STORAGE_NAME,
  fetchServerBookCoverUrl,
  getCachedServerBookCoverUrl,
  PRIMARY_SOURCE_ID,
  SERVER_COVER_CACHE_MAX,
  serverBookToBook,
  type ServerBook,
} from '@/services/bookroom/api';
import { createCoverQueue } from '@/services/bookroom/coverQueue';

describe('BookRoom Book.coverHash + CacheStorage LRU + 6-slot queue (A4)', () => {
  let blobIdx = 0;

  beforeEach(() => {
    blobIdx = 0;
    h.userId = 'user-a';
    h.cacheStore.clear();
    h.cacheDeleteSpy.mockClear();
    h.fetchMock.mockReset();
    clearServerBookCoverCache();

    vi.stubGlobal('fetch', h.fetchMock);
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:cov-${++blobIdx}`);
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});

    vi.stubGlobal('caches', {
      open: vi.fn(async (name: string) => {
        expect(name).toBe(COVER_CACHE_STORAGE_NAME);
        return {
          match: async (key: string) => {
            const found = h.cacheStore.get(key);
            return found ? found.clone() : undefined;
          },
          put: async (key: string, resp: Response) => {
            h.cacheStore.set(key, resp.clone());
          },
          keys: async () => [...h.cacheStore.keys()].map((url) => ({ url }) as Request),
          delete: async (req: Request | string) => {
            const key = typeof req === 'string' ? req : req.url;
            h.cacheDeleteSpy(key);
            return h.cacheStore.delete(key);
          },
        };
      }),
    });
  });

  afterEach(() => {
    clearServerBookCoverCache();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('propagates coverHash from ServerBook, builds ?v=&w=320, and serves CacheStorage hit without network', async () => {
    expect(SERVER_COVER_CACHE_MAX).toBe(2000);
    const serverItem: ServerBook = {
      hash: 'hash-cov-1',
      format: 'EPUB',
      title: 'Cover Test',
      authors: ['Author'],
      hasCover: true,
      coverHash: 'abc123def4567890',
      addedAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-02T00:00:00Z',
      size: 1024,
    };
    const book = serverBookToBook(serverItem);
    expect(book.coverHash).toBe('abc123def4567890');

    h.fetchMock.mockResolvedValueOnce(
      new Response(new Blob(['cover-jpg'], { type: 'image/jpeg' }), { status: 200 }),
    );

    const url1 = await fetchServerBookCoverUrl(book.hash, PRIMARY_SOURCE_ID, undefined, {
      coverHash: book.coverHash,
    });
    expect(url1).toBe('blob:cov-1');
    expect(h.fetchMock).toHaveBeenCalledTimes(1);
    const calledUrl = String(h.fetchMock.mock.calls[0]![0]);
    expect(calledUrl).toContain('/api/v1/books/hash-cov-1/cover?v=abc123def4567890&w=320');

    // Clear in-memory Blob LRU (like page reload); CacheStorage must satisfy repeat fetch with 0 HTTP calls
    await Promise.resolve();
    clearServerBookCoverCache();
    expect(getCachedServerBookCoverUrl(book.hash, PRIMARY_SOURCE_ID)).toBeNull();

    const url2 = await fetchServerBookCoverUrl(book.hash, PRIMARY_SOURCE_ID, undefined, {
      coverHash: 'abc123def4567890',
    });
    expect(url2).toBe('blob:cov-2');
    expect(h.fetchMock).toHaveBeenCalledTimes(1);

    // Different account scope isolates CacheStorage entries cleanly
    h.userId = 'user-b';
    h.fetchMock.mockResolvedValueOnce(
      new Response(new Blob(['cover-b'], { type: 'image/jpeg' }), { status: 200 }),
    );
    clearServerBookCoverCache();
    const urlB = await fetchServerBookCoverUrl(book.hash, PRIMARY_SOURCE_ID, undefined, {
      coverHash: 'abc123def4567890',
    });
    expect(urlB).toBe('blob:cov-3');
    expect(h.fetchMock).toHaveBeenCalledTimes(2);
  });

  it('bounds concurrency to 6 slots, prioritizes high over low, and cancels aborted queued items cleanly', async () => {
    const queue = createCoverQueue(6);
    const resolvers: Array<() => void> = [];
    const started: string[] = [];

    // Saturate all 6 active slots
    const active = Array.from({ length: 6 }, (_, i) =>
      queue.enqueue('primary', undefined, async () => {
        started.push(`active-${i}`);
        await new Promise<void>((resolve) => resolvers.push(resolve));
        return i;
      }),
    );
    expect(started).toHaveLength(6);

    const ctrlAborted = new AbortController();
    const lowReq = queue.enqueue(
      'primary',
      undefined,
      async () => {
        started.push('low-1');
        return 'low';
      },
      'low',
    );
    const abortedReq = queue.enqueue(
      'primary',
      ctrlAborted.signal,
      async () => {
        started.push('aborted');
        return 'never';
      },
      'high',
    );
    const highReq = queue.enqueue(
      'primary',
      undefined,
      async () => {
        started.push('high-1');
        return 'high';
      },
      'high',
    );

    ctrlAborted.abort();
    await expect(abortedReq).rejects.toThrow();

    // Release active slots; high-1 runs before low-1 and aborted never runs
    for (const r of resolvers) r();
    await Promise.all([...active, lowReq, highReq]);

    expect(started.indexOf('high-1')).toBeLessThan(started.indexOf('low-1'));
    expect(started).not.toContain('aborted');
  });

  it('does not return w=320 cache when full-res w=0 is requested and refreshes when coverHash rotates without clearServerBookCoverCache', async () => {
    const fetch1Url = vi.fn();
    h.fetchMock.mockImplementation(async (url: string) => {
      fetch1Url(String(url));
      return new Response(new Blob([String(url)], { type: 'image/jpeg' }), { status: 200 });
    });

    // 1. Fetch thumbnail w=320 with coverHash v1
    const thumbUrl = await fetchServerBookCoverUrl('hash-rot', PRIMARY_SOURCE_ID, undefined, {
      coverHash: 'v1',
      width: 320,
    });
    expect(thumbUrl).toBe('blob:cov-1');
    expect(fetch1Url).toHaveBeenLastCalledWith(
      'https://br.example.com/api/v1/books/hash-rot/cover?v=v1&w=320',
    );

    // 2. Request full-resolution width=0 WITHOUT clearing cache -> must fetch full-res, not return w=320 Blob URL
    const fullUrl = await fetchServerBookCoverUrl('hash-rot', PRIMARY_SOURCE_ID, undefined, {
      coverHash: 'v1',
      width: 0,
    });
    expect(fullUrl).toBe('blob:cov-2');
    expect(fullUrl).not.toBe(thumbUrl);
    expect(fetch1Url).toHaveBeenLastCalledWith(
      'https://br.example.com/api/v1/books/hash-rot/cover?v=v1',
    );

    // 3. Rotate coverHash v1 -> v2 WITHOUT clearing cache -> must fetch v2, not return v1 Blob URL
    const rotatedUrl = await fetchServerBookCoverUrl('hash-rot', PRIMARY_SOURCE_ID, undefined, {
      coverHash: 'v2',
      width: 320,
    });
    expect(rotatedUrl).toBe('blob:cov-3');
    expect(rotatedUrl).not.toBe(fullUrl);
    expect(fetch1Url).toHaveBeenLastCalledWith(
      'https://br.example.com/api/v1/books/hash-rot/cover?v=v2&w=320',
    );
  });
});
