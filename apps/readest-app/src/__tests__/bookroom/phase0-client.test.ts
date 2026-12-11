// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { middleware } from '@/middleware';
import {
  clearTokenVerificationCache,
  validateUserAndToken,
  verifyBookRoomToken,
} from '@/utils/access.server';
import {
  acquireDiscoverCover,
  flushDiscoverCoverCacheWritesForTests,
  getActiveDiscoverCoverCount,
  releaseDiscoverCover,
  resetDiscoverCoverLoaderForTests,
  setDiscoverCoverCacheLimitForTests,
} from '@/services/bookroom/discoverCoverLoader';
import {
  deleteRuleSub,
  fetchDiscoverSourceKinds,
  getLegadoSource,
  listLegadoSourcesSummary,
  mergeDiscoverSearchWorks,
  refreshRuleSub,
  streamDiscoverSearch,
  upsertRuleSub,
} from '@/services/bookroom/discoverApi';
import * as bookroomSession from '@/services/bookroom/session';

describe('Phase 0 BookRoom-Client Security, Proxy Overlay & Cover Loader', () => {
  const originalFlag = process.env['NEXT_PUBLIC_ENABLE_UPSTREAM_THIRD_PARTY_LIBRARIES'];
  const originalServerUrl = process.env['BOOKROOM_SERVER_URL'];
  const originalFetch = globalThis.fetch;

  beforeEach(async () => {
    clearTokenVerificationCache();
    await resetDiscoverCoverLoaderForTests();
    delete process.env['NEXT_PUBLIC_ENABLE_UPSTREAM_THIRD_PARTY_LIBRARIES'];
    process.env['BOOKROOM_SERVER_URL'] = 'http://bookroom.internal:8080';
  });

  afterEach(async () => {
    await resetDiscoverCoverLoaderForTests();
    globalThis.fetch = originalFetch;
    if (originalFlag === undefined) {
      delete process.env['NEXT_PUBLIC_ENABLE_UPSTREAM_THIRD_PARTY_LIBRARIES'];
    } else {
      process.env['NEXT_PUBLIC_ENABLE_UPSTREAM_THIRD_PARTY_LIBRARIES'] = originalFlag;
    }
    if (originalServerUrl === undefined) {
      delete process.env['BOOKROOM_SERVER_URL'];
    } else {
      process.env['BOOKROOM_SERVER_URL'] = originalServerUrl;
    }
    vi.restoreAllMocks();
  });

  it('emits COOP/COEP headers on document routes and credentialless on /s', async () => {
    const discoverRes = await middleware(new NextRequest('https://br.599520.xyz/discover'));
    expect(discoverRes.headers.get('Cross-Origin-Opener-Policy')).toBe('same-origin');
    expect(discoverRes.headers.get('Cross-Origin-Embedder-Policy')).toBe('require-corp');

    const shareRes = await middleware(new NextRequest('https://br.599520.xyz/s/token123'));
    expect(shareRes.headers.get('Cross-Origin-Opener-Policy')).toBe('same-origin');
    expect(shareRes.headers.get('Cross-Origin-Embedder-Policy')).toBe('credentialless');
  });

  it('returns 404 on all 5 third-party library proxies when feature flag is false', async () => {
    process.env['NEXT_PUBLIC_ENABLE_UPSTREAM_THIRD_PARTY_LIBRARIES'] = 'false';
    for (const path of [
      '/api/opds/proxy?url=https://example.org',
      '/api/hardcover/graphql',
      '/api/bookorbit',
      '/api/grimmory',
      '/api/kosync',
    ]) {
      const res = await middleware(new NextRequest(`https://br.599520.xyz${path}`));
      expect(res.status, `path ${path} should return 404 when flag=false`).toBe(404);
    }
  });

  it('requires bookroom_access Cookie when flag=true and leaves OPDS Authorization header untouched', async () => {
    process.env['NEXT_PUBLIC_ENABLE_UPSTREAM_THIRD_PARTY_LIBRARIES'] = 'true';
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      expect(url).toBe('http://bookroom.internal:8080/api/v1/me');
      const auth = new Headers(init?.headers).get('Authorization');
      if (auth === 'Bearer valid-jwt-token') {
        return new Response(JSON.stringify({ id: 'u1', username: 'alice', isAdmin: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ detail: 'unauthorized' }), { status: 401 });
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    // Without Cookie (even if an OPDS Basic Authorization header is sent) -> 401
    const unauthReq = new NextRequest(
      'https://br.599520.xyz/api/opds/proxy?url=https://catalog.test',
      {
        headers: { Authorization: 'Basic b3BkczpwYXNz' },
      },
    );
    const unauthRes = await middleware(unauthReq);
    expect(unauthRes.status).toBe(401);

    // With valid bookroom_access Cookie AND OPDS Basic Authorization header -> allowed through
    const authReq = new NextRequest(
      'https://br.599520.xyz/api/opds/proxy?url=https://catalog.test&auth=Basic%20abc',
      {
        headers: {
          Cookie: 'bookroom_access=valid-jwt-token',
          Authorization: 'Basic b3BkczpwYXNz',
        },
      },
    );
    const authRes = await middleware(authReq);
    expect(authRes.status).toBe(200);
    expect(authReq.headers.get('Authorization')).toBe('Basic b3BkczpwYXNz');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('caches /api/v1/me token verification for 10 seconds then revalidates', async () => {
    let nowMs = 1_000_000;
    let calls = 0;
    const fetchImpl = vi.fn(async () => {
      calls += 1;
      if (calls === 1) {
        return new Response(JSON.stringify({ id: 'u-cache', username: 'bob' }), { status: 200 });
      }
      // Simulate revocation after 10s cache expires
      return new Response(JSON.stringify({ detail: 'revoked' }), { status: 401 });
    }) as unknown as typeof fetch;

    const first = await verifyBookRoomToken('tok-123', {
      serverUrl: 'http://srv.local',
      fetchImpl,
      now: () => nowMs,
    });
    expect(first?.id).toBe('u-cache');
    expect(calls).toBe(1);

    // Within 10s window -> cache hit
    nowMs += 9_500;
    const second = await validateUserAndToken('Bearer tok-123', {
      serverUrl: 'http://srv.local',
      fetchImpl,
      now: () => nowMs,
    });
    expect(second.user?.id).toBe('u-cache');
    expect(second.token).toBe('tok-123');
    expect(calls).toBe(1);

    // After 10s window -> cache expired, revoked token rejected
    nowMs += 1_000;
    const third = await validateUserAndToken('Bearer tok-123', {
      serverUrl: 'http://srv.local',
      fetchImpl,
      now: () => nowMs,
    });
    expect(third.user).toBeNull();
    expect(third.token).toBeNull();
    expect(calls).toBe(2);
  });

  it('fetches external covers via /api/v1/discover/cover with Bearer auth and revokes Blob URLs on release', async () => {
    const created: string[] = [];
    const revoked: string[] = [];
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => {
      const id = `blob:mock-${created.length + 1}`;
      created.push(id);
      return id;
    });
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation((url) => {
      revoked.push(url);
    });

    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      expect(url).toContain('/api/v1/discover/cover?');
      expect(url).toContain('source=uaa');
      expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer cover-jwt');
      return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), {
        status: 200,
        headers: {
          'Content-Type': 'image/jpeg',
          'Cross-Origin-Resource-Policy': 'same-origin',
        },
      });
    }) as unknown as typeof fetch;

    const a = await acquireDiscoverCover({
      sourceId: 'uaa',
      url: 'https://cdn.example.com/c1.jpg',
      serverUrl: 'https://br.599520.xyz',
      getToken: async () => 'cover-jwt',
      fetchImpl,
    });
    const b = await acquireDiscoverCover({
      sourceId: 'uaa',
      url: 'https://cdn.example.com/c1.jpg',
      serverUrl: 'https://br.599520.xyz',
      getToken: async () => 'cover-jwt',
      fetchImpl,
    });

    expect(a.objectUrl).toBe('blob:mock-1');
    expect(b.objectUrl).toBe('blob:mock-1');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(getActiveDiscoverCoverCount()).toBe(1);

    // Releasing first consumer keeps Blob URL alive (refCount 2 -> 1)
    releaseDiscoverCover(a.key);
    expect(revoked).toEqual([]);
    expect(getActiveDiscoverCoverCount()).toBe(1);

    // Releasing last consumer immediately calls URL.revokeObjectURL
    releaseDiscoverCover(b.key);
    expect(revoked).toEqual(['blob:mock-1']);
    expect(getActiveDiscoverCoverCount()).toBe(0);
  });

  it('evicts least-recently-used cover entries rather than FIFO on CacheStorage hit', async () => {
    const store = new Map<string, Response>();
    const keyOf = (req: RequestInfo | URL): string => {
      return req instanceof Request ? req.url : String(req);
    };
    const fakeCache = {
      match: async (req: RequestInfo | URL) => {
        const res = store.get(keyOf(req));
        return res ? res.clone() : undefined;
      },
      put: async (req: RequestInfo | URL, res: Response) => {
        store.set(keyOf(req), res.clone());
      },
      delete: async (req: RequestInfo | URL) => store.delete(keyOf(req)),
      keys: async () => Array.from(store.keys()).map((k) => new Request(k)),
    };
    const origCaches = globalThis.caches;
    Object.defineProperty(globalThis, 'caches', {
      configurable: true,
      value: { open: async () => fakeCache },
    });
    try {
      setDiscoverCoverCacheLimitForTests(2);
      vi.spyOn(URL, 'createObjectURL').mockImplementation(() => 'blob:lru-mock');
      vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});

      const fetchImpl = vi.fn(
        async () =>
          new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
            status: 200,
            headers: { 'Content-Type': 'image/png' },
          }),
      ) as unknown as typeof fetch;

      // Insert A then B (cache order: A, B).
      const a1 = await acquireDiscoverCover({
        sourceId: 'uaa',
        url: 'https://cdn.example.com/a.png',
        serverUrl: 'https://br.599520.xyz',
        getToken: async () => 'jwt',
        fetchImpl,
      });
      await flushDiscoverCoverCacheWritesForTests();
      releaseDiscoverCover(a1.key);

      const b1 = await acquireDiscoverCover({
        sourceId: 'uaa',
        url: 'https://cdn.example.com/b.png',
        serverUrl: 'https://br.599520.xyz',
        getToken: async () => 'jwt',
        fetchImpl,
      });
      await flushDiscoverCoverCacheWritesForTests();
      releaseDiscoverCover(b1.key);
      expect(fetchImpl).toHaveBeenCalledTimes(2);

      // Access A again -> cache hit refreshes A to MRU tail in background (cache order: B, A).
      const a2 = await acquireDiscoverCover({
        sourceId: 'uaa',
        url: 'https://cdn.example.com/a.png',
        serverUrl: 'https://br.599520.xyz',
        getToken: async () => 'jwt',
        fetchImpl,
      });
      await flushDiscoverCoverCacheWritesForTests();
      releaseDiscoverCover(a2.key);
      expect(fetchImpl).toHaveBeenCalledTimes(2);

      // Insert C with cap=2 -> MUST evict LRU entry B and retain A + C!
      const c1 = await acquireDiscoverCover({
        sourceId: 'uaa',
        url: 'https://cdn.example.com/c.png',
        serverUrl: 'https://br.599520.xyz',
        getToken: async () => 'jwt',
        fetchImpl,
      });
      await flushDiscoverCoverCacheWritesForTests();
      releaseDiscoverCover(c1.key);
      expect(fetchImpl).toHaveBeenCalledTimes(3);

      const remainingKeys = Array.from(store.keys());
      expect(remainingKeys).toHaveLength(2);
      expect(remainingKeys.some((k) => k.includes('a.png'))).toBe(true);
      expect(remainingKeys.some((k) => k.includes('c.png'))).toBe(true);
      expect(remainingKeys.some((k) => k.includes('b.png'))).toBe(false);
    } finally {
      Object.defineProperty(globalThis, 'caches', {
        configurable: true,
        value: origCaches,
      });
    }
  });

  it('resetDiscoverCoverLoaderForTests awaits in-flight background cache writes before clearing', async () => {
    let putFinished = false;
    let releasePut: (() => void) | null = null;
    const fakeCache = {
      match: async () => undefined,
      put: async () => {
        await new Promise<void>((resolve) => {
          releasePut = resolve;
        });
        putFinished = true;
      },
      delete: async () => false,
      keys: async () => [],
    };
    const origCaches = (globalThis as { caches?: unknown }).caches;
    Object.defineProperty(globalThis, 'caches', {
      configurable: true,
      value: { open: async () => fakeCache },
    });
    try {
      const fetchImpl = vi.fn(async () => new Response(new Uint8Array([1, 2, 3]), { status: 200 }));
      const acquired = await acquireDiscoverCover({
        sourceId: 'uaa',
        url: 'https://cdn.example.com/slow-put.png',
        serverUrl: 'https://br.599520.xyz',
        getToken: async () => 'jwt',
        fetchImpl,
      });
      releaseDiscoverCover(acquired.key);

      // Start reset while background cache put is still pending; reset MUST wait for put.
      let resetDone = false;
      const resetPromise = resetDiscoverCoverLoaderForTests().then(() => {
        resetDone = true;
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(putFinished).toBe(false);
      expect(resetDone).toBe(false);

      expect(releasePut).not.toBeNull();
      releasePut!();
      await resetPromise;
      expect(putFinished).toBe(true);
      expect(resetDone).toBe(true);
    } finally {
      Object.defineProperty(globalThis, 'caches', {
        configurable: true,
        value: origCaches,
      });
    }
  });

  it('calls /api/v1/discover/sources/{id}/kinds and forwards defaultEnabled on RuleSub upsert', async () => {
    vi.spyOn(bookroomSession, 'getServerUrl').mockReturnValue('https://br.599520.xyz');
    vi.spyOn(bookroomSession, 'getValidAccessToken').mockResolvedValue('adm-jwt');

    const calls: Array<{ url: string; method: string; body?: string; auth?: string | null }> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      calls.push({
        url,
        method: init?.method ?? 'GET',
        body: typeof init?.body === 'string' ? init.body : undefined,
        auth: headers.get('Authorization'),
      });
      if (url.includes('/kinds')) {
        return new Response(
          JSON.stringify({
            sourceId: 'src_dyn_0',
            kinds: [{ title: '热榜', url: '/hot', type: 'url' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          id: 'sub_ext',
          name: 'YCK',
          url: 'https://www.yckceo.com/yuedu/shuyuans/json/id/1363.json',
          defaultEnabled: false,
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const kindsRes = await fetchDiscoverSourceKinds('src_dyn_0', true);
    expect(kindsRes.sourceId).toBe('src_dyn_0');
    expect(kindsRes.kinds).toHaveLength(1);
    expect(calls[0]?.url).toBe(
      'https://br.599520.xyz/api/v1/discover/sources/src_dyn_0/kinds?refresh=true',
    );
    expect(calls[0]?.auth).toBe('Bearer adm-jwt');

    const sub = await upsertRuleSub({
      name: 'YCK',
      url: 'https://www.yckceo.com/yuedu/shuyuans/json/id/1363.json',
      type: 0,
      defaultEnabled: false,
    });
    expect(sub.defaultEnabled).toBe(false);
    expect(JSON.parse(calls[1]?.body ?? '{}').defaultEnabled).toBe(false);
  });

  it('merges and deduplicates incremental delta SSE results across library and external sources', async () => {
    vi.spyOn(bookroomSession, 'getServerUrl').mockReturnValue('https://br.599520.xyz');
    vi.spyOn(bookroomSession, 'getValidAccessToken').mockResolvedValue('reader-jwt');

    const encoder = new TextEncoder();
    const sseText = [
      'event: results',
      `data: ${JSON.stringify({
        sourceId: 'library',
        delta: true,
        items: [
          {
            key: '三体|刘慈欣',
            name: '三体',
            author: '刘慈欣',
            tier: 4,
            inLibrary: true,
            bookHash: 'hash-1',
            origins: [{ sourceId: 'library', sourceName: 'BookRoom 书库', inLibrary: true }],
          },
        ],
      })}`,
      '',
      'event: results',
      `data: ${JSON.stringify({
        sourceId: 'src_a',
        delta: true,
        items: [
          {
            key: '三体|刘慈欣',
            name: '三体',
            author: '刘慈欣',
            tier: 4,
            origins: [{ sourceId: 'src_a', sourceName: 'Source A', bookUrl: 'https://a/1' }],
          },
          {
            key: '球状闪电|刘慈欣',
            name: '球状闪电',
            author: '刘慈欣',
            tier: 2,
            origins: [{ sourceId: 'src_a', sourceName: 'Source A', bookUrl: 'https://a/2' }],
          },
        ],
      })}`,
      '',
      'event: results',
      `data: ${JSON.stringify({
        sourceId: 'src_b',
        delta: true,
        items: [
          {
            key: '三体ii|刘慈欣',
            name: '三体II',
            author: '刘慈欣',
            tier: 3,
            origins: [{ sourceId: 'src_b', sourceName: 'Source B', bookUrl: 'https://b/3' }],
          },
        ],
      })}`,
      '',
      'event: done',
      'data: {"total":2,"searched":2,"availableTotal":5,"truncated":true}',
      '',
    ].join('\n');

    globalThis.fetch = vi.fn(
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(encoder.encode(sseText));
              controller.close();
            },
          }),
          { status: 200, headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } },
        ),
    ) as unknown as typeof fetch;

    let works: ReturnType<typeof mergeDiscoverSearchWorks> = [];
    let truncated = false;
    await streamDiscoverSearch('三体', {}, (evt) => {
      if (evt.type === 'results') {
        works = evt.delta ? mergeDiscoverSearchWorks(works, evt.items) : evt.items;
      } else if (evt.type === 'done') {
        truncated = Boolean(evt.truncated);
      }
    });

    expect(truncated).toBe(true);
    expect(works.map((w) => w.key)).toEqual(['三体|刘慈欣', '三体ii|刘慈欣', '球状闪电|刘慈欣']);
    expect(works[0]?.inLibrary).toBe(true);
    expect(works[0]?.origins).toHaveLength(2);
  });

  it('uses paginated sources/summary, single-source GET, and subscription cleanup/prune params', async () => {
    vi.spyOn(bookroomSession, 'getValidAccessToken').mockResolvedValue('admin-jwt');
    const calls: Array<{ url: string; method: string }> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      calls.push({ url, method });
      if (url.includes('/api/v1/legado/sources/summary')) {
        return new Response(
          JSON.stringify({
            items: [
              {
                sourceId: 'src_1',
                bookSourceUrl: 'https://qidian.example.com',
                bookSourceName: '起点中文',
                bookSourceType: 0,
                customOrder: 1,
                enabled: true,
                enabledExplore: true,
                respondTime: 120,
                hasLoginUi: true,
              },
            ],
            total: 3140,
            limit: 80,
            offset: 80,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/api/v1/legado/sources/src_1')) {
        return new Response(
          JSON.stringify({
            sourceId: 'src_1',
            bookSourceUrl: 'https://qidian.example.com',
            bookSourceName: '起点中文',
            bookSourceType: 0,
            ruleSearch: { bookList: '.item', name: 'h3@text', bookUrl: 'a@href' },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/refresh')) {
        return new Response(JSON.stringify({ subId: 'sub_1', imported: 1, pruned: 2 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(null, { status: 204 });
    }) as unknown as typeof fetch;

    const summary = await listLegadoSourcesSummary({
      limit: 80,
      offset: 80,
      q: '起点',
      enabledOnly: true,
      subId: 'sub_1',
    });
    expect(summary.total).toBe(3140);
    expect(summary.items[0]?.hasLoginUi).toBe(true);
    expect(calls[0]?.url).toContain('/api/v1/legado/sources/summary?');
    expect(calls[0]?.url).toContain('limit=80');
    expect(calls[0]?.url).toContain('offset=80');
    expect(calls[0]?.url).toContain('enabledOnly=true');
    expect(calls[0]?.url).toContain('subId=sub_1');

    const full = await getLegadoSource('src_1');
    expect(full['ruleSearch']).toBeTruthy();

    const refRes = await refreshRuleSub('sub_1', { pruneRemoved: true });
    expect(refRes.pruned).toBe(2);
    expect(calls[2]?.url).toContain('/api/v1/legado/rule-subs/sub_1/refresh?pruneRemoved=true');

    await deleteRuleSub('sub_1', { cleanupSources: true });
    expect(calls[3]).toEqual({
      url: '/api/v1/legado/rule-subs/sub_1?cleanupSources=true',
      method: 'DELETE',
    });
  });
});
