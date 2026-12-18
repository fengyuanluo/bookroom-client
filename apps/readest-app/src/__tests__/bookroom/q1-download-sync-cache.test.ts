// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { middleware } from '@/middleware';
import { clearTokenVerificationCache, verifyBookRoomToken } from '@/utils/access.server';
import { createProgressHandler } from '@/libs/storage';
import { INDETERMINATE_PROGRESS } from '@/utils/transfer';
import { splitKindLabels } from '@/components/legado/SearchBookRow';
import {
  acquireDiscoverCover,
  resetDiscoverCoverLoaderForTests,
} from '@/services/bookroom/discoverCoverLoader';
import {
  DiscoverApiError,
  mergeDiscoverSearchWorks,
  streamDiscoverSearch,
} from '@/services/bookroom/discoverApi';
import { pullBooksPaged } from '@/hooks/useSync';
import * as bookroomSession from '@/services/bookroom/session';

describe('Cross-audit Q1/Q2/SSE/Cover/Middleware/Sync regressions', () => {
  const origFetch = globalThis.fetch;

  beforeEach(async () => {
    clearTokenVerificationCache();
    await resetDiscoverCoverLoaderForTests();
  });

  afterEach(async () => {
    globalThis.fetch = origFetch;
    await resetDiscoverCoverLoaderForTests();
    vi.restoreAllMocks();
  });

  it('produces INDETERMINATE_PROGRESS instead of NaN/Infinity on zero-total progress and supports byte-weighted progress', () => {
    const events: Array<{ progress: number; total: number }> = [];
    const handler = createProgressHandler(
      2,
      { count: 1, completedBytes: 1000, totalBytes: 2000 },
      (p) => events.push({ progress: p.progress, total: p.total }),
    );
    handler({ progress: 100, total: 0, transferSpeed: 10 });
    expect(events[0]).toEqual({ progress: INDETERMINATE_PROGRESS, total: 0 });

    handler({ progress: 500, total: 1000, transferSpeed: 10 });
    expect(events[1]).toEqual({ progress: 1500, total: 2000 });
  });

  it('persists pullBooksPaged cursor strictly AFTER onBatch succeeds and widens same-ms full pages', async () => {
    const order: string[] = [];
    const sameTs = 5_000;
    const allRows = Array.from({ length: 4 }, (_, i) => ({
      id: `id-${i}`,
      book_hash: `h-${i}`,
      synced_at: new Date(sameTs).toISOString(),
      updated_at: new Date(sameTs).toISOString(),
    }));

    const pull = vi.fn(async (_since: number, limit: number) => allRows.slice(0, limit));
    let completeFlag = false;
    const res = await pullBooksPaged(
      pull as never,
      sameTs,
      (cursor) => {
        order.push(`onPage:${cursor}`);
      },
      2,
      (done) => {
        completeFlag = done;
      },
      {
        yieldBetweenBatches: false,
        onBatch: async (batch) => {
          order.push(`onBatch:${batch.length}`);
        },
      },
    );

    expect(completeFlag).toBe(true);
    expect(res).toHaveLength(4);
    expect(order).toEqual(['onBatch:2', 'onBatch:2']);
  });

  it('commits onPage cursor strictly after onBatch succeeds when timestamps advance', async () => {
    const events: string[] = [];
    await pullBooksPaged(
      vi
        .fn()
        .mockResolvedValueOnce([
          {
            id: '1',
            book_hash: 'h1',
            synced_at: new Date(2000).toISOString(),
            updated_at: new Date(2000).toISOString(),
          },
        ])
        .mockResolvedValueOnce([]),
      0,
      (c) => events.push(`cursor:${c}`),
      10,
      undefined,
      {
        onBatch: async () => {
          events.push('batch');
        },
      },
    );
    expect(events).toEqual(['batch', 'cursor:2000']);
  });

  it('assembles multi-line SSE data frames and rejects truncated streams without done event', async () => {
    vi.spyOn(bookroomSession, 'getServerUrl').mockReturnValue('https://br.example');
    vi.spyOn(bookroomSession, 'getValidAccessToken').mockResolvedValue('tok');

    const encoder = new TextEncoder();
    const multiLinePayload = JSON.stringify({
      sourceId: 'src1',
      delta: true,
      items: [
        {
          key: 'book|author',
          name: 'Book',
          author: 'Author',
          origins: [
            { sourceId: 'src1', sourceName: 'S1', bookUrl: 'https://s1/1', intro: 'Line 1' },
          ],
        },
      ],
    });
    const half = Math.floor(multiLinePayload.length / 2);

    // 1. Valid multi-line data frame + done frame
    globalThis.fetch = vi.fn(
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(
                encoder.encode(
                  `event: results\ndata: ${multiLinePayload.slice(0, half)}\n\ndata: incomplete\n\n`,
                ),
              );
              controller.close();
            },
          }),
          { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
        ),
    ) as unknown as typeof fetch;

    // Without done frame -> throws DiscoverApiError incomplete_stream
    await expect(streamDiscoverSearch('book', {}, vi.fn())).rejects.toThrow(DiscoverApiError);

    // With split multi-line JSON split across two `data:` lines within one SSE frame + done
    globalThis.fetch = vi.fn(
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              const splitEvent = `event: results\ndata: ${JSON.stringify({ sourceId: 'src1', delta: true, items: [{ key: 'k|a', name: 'K', origins: [{ sourceId: 'src1', sourceName: 'S1', bookUrl: 'https://s1/k', author: 'RealAuthor' }] }] })}\n\nevent: done\ndata: {"total":1}\n\n`;
              controller.enqueue(encoder.encode(splitEvent));
              controller.close();
            },
          }),
          { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
        ),
    ) as unknown as typeof fetch;

    const events: unknown[] = [];
    await streamDiscoverSearch('k', {}, (e) => events.push(e));
    expect(events).toHaveLength(2);
  });

  it('backfills blank/Unknown metadata in mergeDiscoverSearchWorks and deduplicates splitKindLabels before slicing', () => {
    const merged = mergeDiscoverSearchWorks(
      [
        {
          key: 'k|a',
          name: 'Unknown',
          author: 'Unknown',
          tier: 1,
          inLibrary: false,
          origins: [{ sourceId: 's1', sourceName: 'S1', bookUrl: 'u1' }],
        },
      ],
      [
        {
          key: 'k|a',
          name: 'Real Book',
          author: 'Real Author',
          kind: '科幻,连载',
          wordCount: '120万字',
          tier: 1,
          inLibrary: false,
          origins: [
            {
              sourceId: 's1',
              sourceName: 'S1',
              bookUrl: 'u1',
              name: 'Real Book',
              author: 'Real Author',
              intro: 'Full intro',
              wordCount: '120万字',
            },
          ],
        },
      ],
    );
    expect(merged[0]?.name).toBe('Real Book');
    expect(merged[0]?.author).toBe('Real Author');
    expect(merged[0]?.kind).toBe('科幻,连载');
    expect(merged[0]?.wordCount).toBe('120万字');
    expect(merged[0]?.origins[0]?.intro).toBe('Full intro');

    expect(splitKindLabels('玄幻|玄幻；连载/科幻,都市,历史')).toEqual([
      '玄幻',
      '连载',
      '科幻',
      '都市',
    ]);
  });

  it('keeps shared discoverCoverLoader fetch alive when one subscriber aborts', async () => {
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:cover-ok');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});

    let releaseBody!: () => void;
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      await new Promise<void>((resolve, reject) => {
        releaseBody = resolve;
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
      return new Response(new Uint8Array([0xff, 0xd8, 0xff]), {
        status: 200,
        headers: { 'Content-Type': 'image/jpeg' },
      });
    });

    const c1 = new AbortController();
    const p1 = acquireDiscoverCover({
      sourceId: 's1',
      url: 'https://img.example/c.jpg',
      serverUrl: 'https://br.example',
      getToken: async () => 'jwt',
      fetchImpl: fetchImpl as unknown as typeof fetch,
      signal: c1.signal,
    });
    const p2 = acquireDiscoverCover({
      sourceId: 's1',
      url: 'https://img.example/c.jpg',
      serverUrl: 'https://br.example',
      getToken: async () => 'jwt',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    await new Promise((r) => setTimeout(r, 10));
    c1.abort();
    await expect(p1).rejects.toMatchObject({ name: 'AbortError' });

    releaseBody();
    const res2 = await p2;
    expect(res2.objectUrl).toBe('blob:cover-ok');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('enforces middleware OPTIONS 403 for disallowed origins, Vary: Origin, and server-scoped token cache', async () => {
    const optDenied = await middleware(
      new NextRequest('https://reader.example.com/api/v1/books', {
        method: 'OPTIONS',
        headers: { Origin: 'https://evil.example' },
      }),
    );
    expect(optDenied.status).toBe(403);

    const apiRes = await middleware(
      new NextRequest('https://reader.example.com/api/v1/books', {
        headers: { Origin: 'https://reader.example.com' },
      }),
    );
    expect(apiRes.headers.get('Vary')).toContain('Origin');

    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).startsWith('https://srv-a')) {
        return new Response(JSON.stringify({ id: 'ua' }), { status: 200 });
      }
      return new Response(JSON.stringify({ detail: 'bad' }), { status: 401 });
    }) as unknown as typeof fetch;

    const uA = await verifyBookRoomToken('tok-shared', { serverUrl: 'https://srv-a', fetchImpl });
    const uB = await verifyBookRoomToken('tok-shared', { serverUrl: 'https://srv-b', fetchImpl });
    expect(uA?.id).toBe('ua');
    expect(uB).toBeNull();
  });
});
