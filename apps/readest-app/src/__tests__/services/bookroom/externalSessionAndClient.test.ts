// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { SearchSource } from '@/types/searchSource';

const h = vi.hoisted(() => ({
  isWeb: false,
  isTauri: true,
  mainSession: {
    accessToken: 'main-tok',
    refreshToken: 'main-ref',
    expiresAt: Date.now() + 3600_000,
    user: { id: 'u1', username: 'u', isAdmin: false, createdAt: '' },
  } as { accessToken: string; refreshToken: string; expiresAt: number; user: unknown } | null,
  refreshMainSession: vi.fn(async () => true),
  fetchMock: vi.fn(),
  tauriFetchMock: vi.fn(),
}));

vi.mock('@/services/environment', () => ({
  isTauriAppPlatform: () => h.isTauri,
  isWebAppPlatform: () => h.isWeb,
  getAPIBaseUrl: () => 'https://main.example.com/api',
  getBaseUrl: () => 'https://main.example.com',
}));

vi.mock('@/services/bookroom/session', async (importOriginal) => {
  const orig = await importOriginal<typeof import('@/services/bookroom/session')>();
  return {
    ...orig,
    getSession: () => h.mainSession,
    getValidAccessToken: async () => h.mainSession?.accessToken ?? null,
    refreshSession: () => h.refreshMainSession(),
  };
});

vi.mock('@tauri-apps/plugin-http', () => ({
  fetch: (...args: unknown[]) => h.tauriFetchMock(...args),
}));

import { clearServerBookCoverCache, fetchServerBookCoverUrl } from '@/services/bookroom/api';
import {
  __resetExternalSessionsForTests,
  getExternalSession,
  getValidExternalAccessToken,
} from '@/services/bookroom/externalSession';
import {
  clearExternalCoverNegativeCache,
  downloadExternalBookResponse,
  enqueueExternalCoverTask,
  fetchExternalBookCoverBlob,
  fetchExternalBookCoverUrl,
  getExternalBookSources,
  listExternalSubSources,
  resolveExternalPath,
  searchExternalBooksStream,
  sendExternalAuthedRequest,
} from '@/services/bookroom/externalClient';
import {
  ExternalSourceError,
  isAbortError,
  normalizeExternalBaseUrl,
  shouldUseSearchSourceProxy,
} from '@/services/bookroom/externalTransport';
import {
  buildSearchSourceImportPreview,
  exportSearchSourcesToJson,
} from '@/components/settings/integrations/SearchSourceManager';

const authedSource: SearchSource = {
  id: 'ext-1',
  name: 'Ext 1',
  url: 'https://ext1.example.com',
  enabled: true,
  anonymous: false,
  username: 'alice',
  password: 'pw',
  allowSelfSignedCert: true,
};

const publicSource: SearchSource = {
  id: 'ext-pub',
  name: 'Public',
  url: 'https://pub.example.com',
  enabled: true,
  anonymous: true,
};

beforeEach(() => {
  localStorage.clear();
  __resetExternalSessionsForTests();
  h.isWeb = false;
  h.isTauri = true;
  h.mainSession = {
    accessToken: 'main-tok',
    refreshToken: 'main-ref',
    expiresAt: Date.now() + 3600_000,
    user: { id: 'u1', username: 'u', isAdmin: false, createdAt: '' },
  };
  h.refreshMainSession.mockClear();
  h.fetchMock.mockReset();
  h.tauriFetchMock.mockReset();
  vi.stubGlobal('fetch', h.fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe('externalSession & externalClient', () => {
  test('anonymous public source skips /api/v1/auth/login and sends no Bearer', async () => {
    h.tauriFetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ items: [], total: 0 }), { status: 200 }),
    );

    const res = await sendExternalAuthedRequest(publicSource, '/api/v1/books?q=test');
    expect(res.response.status).toBe(200);
    expect(res.fromProxy).toBe(false);
    expect(res.upstreamStatus).toBe(200);
    expect(h.tauriFetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = h.tauriFetchMock.mock.calls[0]!;
    expect(url).toBe('https://pub.example.com/api/v1/books?q=test');
    expect((init as RequestInit).headers).not.toHaveProperty('Authorization');
    expect(getExternalSession(publicSource.id)).toBeNull();
  });

  test('20 concurrent 401 responses trigger only ONE single-flight refresh and reuse new token', async () => {
    // Seed an existing session that will 401 on the server.
    localStorage.setItem(
      'bookroom:extSession:ext-1',
      JSON.stringify({
        accessToken: 'stale-tok',
        refreshToken: 'single-use-ref-1',
        expiresAt: Date.now() + 3600_000,
      }),
    );

    let refreshCount = 0;
    h.tauriFetchMock.mockImplementation(async (url: string, init: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      if (url.endsWith('/api/v1/auth/refresh')) {
        refreshCount += 1;
        // Slight delay so all 20 concurrent 401s hit the single-flight lock together.
        await new Promise((r) => setTimeout(r, 15));
        return new Response(
          JSON.stringify({
            accessToken: 'fresh-tok',
            refreshToken: 'single-use-ref-2',
            expiresAt: new Date(Date.now() + 3600_000).toISOString(),
          }),
          { status: 200 },
        );
      }
      if (headers['Authorization'] === 'Bearer stale-tok') {
        return new Response(JSON.stringify({ detail: 'expired' }), { status: 401 });
      }
      if (headers['Authorization'] === 'Bearer fresh-tok') {
        return new Response('cover-bytes', { status: 200 });
      }
      return new Response('unexpected', { status: 500 });
    });

    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        sendExternalAuthedRequest(authedSource, `/api/v1/books/b${i}/cover`),
      ),
    );

    expect(refreshCount).toBe(1);
    expect(results.every((r) => r.response.status === 200)).toBe(true);
    expect(getExternalSession(authedSource.id)?.accessToken).toBe('fresh-tok');
    // Main BookRoom session must remain completely untouched
    expect(localStorage.getItem('bookroom:session')).toBeNull();
  });

  test('Web proxy distinguishes X-Proxy-Upstream-Status 401 (external) from main 401', async () => {
    h.isWeb = true;
    h.isTauri = false;
    localStorage.setItem(
      'bookroom:extSession:ext-1',
      JSON.stringify({
        accessToken: 'ext-stale',
        refreshToken: 'ext-ref-1',
        expiresAt: Date.now() + 3600_000,
      }),
    );

    h.fetchMock.mockImplementation(async (url: string, init: RequestInit) => {
      expect(url).toBe('https://main.example.com/api/search-source/proxy');
      const payload = JSON.parse(init.body as string) as {
        path: string;
        headers?: Record<string, string>;
      };
      if (payload.path === '/api/v1/auth/refresh') {
        return new Response(
          JSON.stringify({
            accessToken: 'ext-fresh',
            refreshToken: 'ext-ref-2',
            expiresAt: new Date(Date.now() + 3600_000).toISOString(),
          }),
          { status: 200 },
        );
      }
      if (payload.headers?.['Authorization'] === 'Bearer ext-stale') {
        // Proxy returns 401 WITH X-Proxy-Upstream-Status: 401 -> external 401!
        return new Response(JSON.stringify({ detail: 'ext expired' }), {
          status: 401,
          headers: { 'X-Proxy-Upstream-Status': '401' },
        });
      }
      return new Response(JSON.stringify({ items: [], total: 0 }), {
        status: 200,
        headers: { 'X-Proxy-Upstream-Status': '200' },
      });
    });

    const res = await sendExternalAuthedRequest(authedSource, '/api/v1/books?q=dune');
    expect(res.response.status).toBe(200);
    expect(res.fromProxy).toBe(true);
    expect(res.upstreamStatus).toBe(200);
    // Main BookRoom session must NOT be refreshed when X-Proxy-Upstream-Status is present!
    expect(h.refreshMainSession).not.toHaveBeenCalled();

    // Now simulate main BookRoom 401 (NO X-Proxy-Upstream-Status header)
    h.refreshMainSession.mockImplementationOnce(async () => {
      if (h.mainSession) h.mainSession.accessToken = 'main-tok-2';
      return true;
    });
    h.fetchMock.mockImplementationOnce(async () => new Response('unauthorized', { status: 401 }));
    h.fetchMock.mockImplementationOnce(async (_u: string, init: RequestInit) => {
      expect((init.headers as Record<string, string>)['Authorization']).toBe('Bearer main-tok-2');
      return new Response(JSON.stringify({ items: [], total: 0 }), {
        status: 200,
        headers: { 'X-Proxy-Upstream-Status': '200' },
      });
    });

    const res2 = await sendExternalAuthedRequest(authedSource, '/api/v1/books?q=dune');
    expect(res2.response.status).toBe(200);
    expect(res2.fromProxy).toBe(true);
    expect(h.refreshMainSession).toHaveBeenCalledTimes(1);
  });

  test('getExternalBookSources silently ignores 404 and returns []', async () => {
    h.tauriFetchMock.mockResolvedValueOnce(new Response('not found', { status: 404 }));
    const items = await getExternalBookSources(publicSource, 'b1');
    expect(items).toEqual([]);
  });

  test('enqueueExternalCoverTask caps per-source concurrency at 5 and honors AbortSignal', async () => {
    let active = 0;
    let maxActive = 0;
    const ctrl = new AbortController();

    const tasks = Array.from({ length: 12 }, (_, idx) => {
      const signal = idx === 11 ? ctrl.signal : undefined;
      if (idx === 11) ctrl.abort();
      return enqueueExternalCoverTask('src-q', signal, async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((r) => setTimeout(r, 15));
        active -= 1;
        return idx;
      }).catch((err) => err);
    });

    const settled = await Promise.all(tasks);
    expect(maxActive).toBeLessThanOrEqual(5);
    expect(settled[11]).toBeInstanceOf(DOMException);
    expect(settled.slice(0, 11)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });

  test('ExternalSourceError keeps status metadata', () => {
    const err = new ExternalSourceError('bad', 401, true);
    expect(err.status).toBe(401);
    expect(err.isUpstreamAuthError).toBe(true);
  });

  test('isAbortError handles DOMException, AbortSignal, and Tauri "Request cancelled"', () => {
    expect(isAbortError(new DOMException('Aborted', 'AbortError'))).toBe(true);
    expect(isAbortError('Request cancelled')).toBe(true);
    expect(isAbortError(new Error('Request cancelled'))).toBe(true);
    const ctrl = new AbortController();
    ctrl.abort();
    expect(isAbortError(new Error('anything'), ctrl.signal)).toBe(true);
    expect(isAbortError(new Error('network timeout'))).toBe(false);
  });

  test('viaProxy routes Tauri requests through BookRoom server proxy when enabled and signed in', async () => {
    h.isTauri = true;
    h.isWeb = false;
    expect(shouldUseSearchSourceProxy({ ...publicSource, viaProxy: false })).toBe(false);
    expect(shouldUseSearchSourceProxy({ ...publicSource, viaProxy: true })).toBe(true);

    h.fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ items: [], total: 0 }), { status: 200 }),
    );
    const res = await sendExternalAuthedRequest(
      { ...publicSource, viaProxy: true },
      '/api/v1/books?q=dune',
    );
    expect(res.response.status).toBe(200);
    expect(res.fromProxy).toBe(true);
    expect(h.fetchMock).toHaveBeenCalledTimes(1);
    expect(h.fetchMock.mock.calls[0]![0]).toBe('https://main.example.com/api/search-source/proxy');
    expect(h.tauriFetchMock).not.toHaveBeenCalled();
  });

  test('supports token and delegated auth modes and normalizes /api/v1 base URLs (Product Decision 1, CLI-SS-013/014)', async () => {
    expect(normalizeExternalBaseUrl('https://brs.example.com/api/v1/')).toBe(
      'https://brs.example.com',
    );
    expect(normalizeExternalBaseUrl('https://brs.example.com/sub/api/')).toBe(
      'https://brs.example.com/sub',
    );

    const tokenSource: SearchSource = {
      id: 'ext-tok',
      name: 'Token Source',
      url: 'https://brs.example.com/api/v1',
      enabled: true,
      anonymous: false,
      authMode: 'token',
      apiToken: 'static-passcode-123',
    };
    h.tauriFetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ items: [], total: 0 }), { status: 200 }),
    );
    const tokRes = await sendExternalAuthedRequest(tokenSource, '/api/v1/sources/');
    expect(tokRes.response.status).toBe(200);
    expect(h.tauriFetchMock.mock.calls[0]![0]).toBe('https://brs.example.com/api/v1/sources');
    expect((h.tauriFetchMock.mock.calls[0]![1] as RequestInit).headers).toMatchObject({
      Authorization: 'Bearer static-passcode-123',
    });

    const delegatedSource: SearchSource = {
      id: 'ext-del',
      name: 'Delegated BRS',
      url: 'https://brs.example.com',
      enabled: true,
      anonymous: false,
      authMode: 'delegated',
      recommendedId: 'brs-main',
    };
    h.fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          accessToken: 'delegated-jwt-1',
          tokenType: 'Bearer',
          expiresAt: new Date(Date.now() + 300_000).toISOString(),
        }),
        { status: 200 },
      ),
    );
    h.tauriFetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ items: [], total: 0 }), { status: 200 }),
    );
    const delRes = await sendExternalAuthedRequest(delegatedSource, '/api/v1/sources');
    expect(delRes.response.status).toBe(200);
    expect(h.fetchMock.mock.calls[0]![0]).toBe(
      'https://main.example.com/api/v1/search-sources/brs-main/token',
    );
    expect((h.fetchMock.mock.calls[0]![1] as RequestInit).headers).toMatchObject({
      Authorization: 'Bearer main-tok',
    });
    expect((h.tauriFetchMock.mock.calls[1]![1] as RequestInit).headers).toMatchObject({
      Authorization: 'Bearer delegated-jwt-1',
    });
  });

  test('listExternalSubSources only maps genuine upstream 404/405/501 to null and surfaces 401/403 and proxy 404 (CLI-SEARCH-002, CLI-SS-005)', async () => {
    // Direct upstream 404 -> null
    h.tauriFetchMock.mockResolvedValueOnce(new Response('not found', { status: 404 }));
    expect(await listExternalSubSources(publicSource)).toBeNull();

    // Direct upstream 401 -> throws ExternalSourceError(401, isUpstreamAuthError: true)
    h.tauriFetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ detail: 'missing auth' }), { status: 401 }),
    );
    await expect(listExternalSubSources(publicSource)).rejects.toMatchObject({
      name: 'ExternalSourceError',
      status: 401,
      isUpstreamAuthError: true,
    });

    // Web proxy 404 WITHOUT X-Proxy-Upstream-Status -> proxy error, NOT notSupported null!
    h.isWeb = true;
    h.isTauri = false;
    h.fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ detail: 'Invalid endpoint' }), { status: 404 }),
    );
    await expect(listExternalSubSources(publicSource)).rejects.toMatchObject({
      name: 'ExternalSourceError',
      status: 404,
      isUpstreamAuthError: false,
    });

    // Web proxy 404 WITH X-Proxy-Upstream-Status: 404 -> genuine upstream 404 -> null!
    h.fetchMock.mockResolvedValueOnce(
      new Response('not found', {
        status: 404,
        headers: { 'X-Proxy-Upstream-Status': '404' },
      }),
    );
    expect(await listExternalSubSources(publicSource)).toBeNull();
  });

  test('resolveExternalPath strips baseObj.pathname on same-origin subpath URLs (B11)', () => {
    expect(
      resolveExternalPath(
        'https://ext.example.com/subpath',
        'https://ext.example.com/subpath/api/v1/books/1/cover?v=2',
      ),
    ).toBe('/api/v1/books/1/cover?v=2');
    expect(
      resolveExternalPath('https://ext.example.com/subpath/', '/subpath/api/v1/books/1/file'),
    ).toBe('/api/v1/books/1/file');
    expect(
      resolveExternalPath('https://ext.example.com/subpath', 'https://cdn.other.com/cover.jpg'),
    ).toBeNull();
  });

  test('negative cover cache suppresses repeated 404 requests for 5 minutes (B12)', async () => {
    clearExternalCoverNegativeCache();
    h.tauriFetchMock.mockResolvedValueOnce(new Response('not found', { status: 404 }));

    const first = await fetchExternalBookCoverBlob(publicSource, 'b404', {
      coverPath: '/api/v1/books/b404/cover',
    });
    const second = await fetchExternalBookCoverBlob(publicSource, 'b404', {
      coverPath: '/api/v1/books/b404/cover',
    });
    expect(first).toBeNull();
    expect(second).toBeNull();
    expect(h.tauriFetchMock).toHaveBeenCalledTimes(1);
  });

  test('searchExternalBooksStream parses chunked UTF-8 NDJSON frames, emits interrupted warning without done, and falls back to JSON', async () => {
    const encoder = new TextEncoder();
    const lines =
      [
        JSON.stringify({ type: 'start', protocolVersion: 1, query: '三体', sourcesTotal: 2 }),
        JSON.stringify({
          type: 'batch',
          phase: 'fast',
          provider: 'p1',
          providerName: 'P1',
          sourcesDone: 1,
          sourcesTotal: 2,
          items: [
            {
              hash: 'a_12345678',
              format: 'TXT',
              size: 100,
              title: '三体',
              authors: ['刘慈欣'],
              hasCover: false,
              addedAt: '2026-01-01T00:00:00Z',
              updatedAt: '2026-01-01T00:00:00Z',
            },
          ],
        }),
        JSON.stringify({ type: 'ping', ts: 1 }),
        JSON.stringify({
          type: 'warning',
          provider: 'p2',
          providerName: 'P2',
          code: 'timeout',
          message: 'slow source timed out',
          sourcesDone: 2,
          sourcesTotal: 2,
        }),
        JSON.stringify({
          type: 'done',
          sourcesDone: 2,
          sourcesTotal: 2,
          totalItems: 1,
          elapsedMs: 50,
          nextCursor: null,
        }),
      ].join('\n') + '\n';
    const rawBytes = encoder.encode(lines);
    // Split mid-UTF-8 character to verify { stream: true } decoding!
    const splitAt = Math.floor(rawBytes.length / 2);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(rawBytes.slice(0, splitAt));
        controller.enqueue(rawBytes.slice(splitAt));
        controller.close();
      },
    });

    h.tauriFetchMock.mockResolvedValueOnce(
      new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'application/x-ndjson; charset=utf-8' },
      }),
    );

    const events: string[] = [];
    const warnings: string[] = [];
    const page = await searchExternalBooksStream(
      publicSource,
      { q: '三体' },
      {
        onStart: () => events.push('start'),
        onBatch: (b) => events.push(`batch:${b.items.length}`),
        onWarning: (w) => warnings.push(w.code),
        onDone: () => events.push('done'),
      },
    );

    expect(events).toEqual(['start', 'batch:1', 'done']);
    expect(warnings).toEqual(['timeout']);
    expect(page.items).toHaveLength(1);
    expect(page.items[0]!.title).toBe('三体');

    // EOF without terminal done frame emits interrupted warning
    const truncatedStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('{"type":"start","sourcesTotal":1}\n'));
        controller.close();
      },
    });
    h.tauriFetchMock.mockResolvedValueOnce(
      new Response(truncatedStream, {
        status: 200,
        headers: { 'Content-Type': 'application/x-ndjson' },
      }),
    );
    const truncatedWarnings: string[] = [];
    await searchExternalBooksStream(
      publicSource,
      { q: 'test' },
      { onWarning: (w) => truncatedWarnings.push(w.code) },
    );
    expect(truncatedWarnings).toEqual(['stream_interrupted']);

    // Malformed batch line, unknown frame type, and truncated trailing half-frame emit warnings (CLI-SEARCH-007/020)
    const malformedStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            [
              '{"type":"batch","items":"not-an-array"}',
              '{"type":"mystery","foo":1}',
              '{"type":"done","totalItems":0}',
            ].join('\n') + '\n{"type":"batch","trunc',
          ),
        );
        controller.close();
      },
    });
    h.tauriFetchMock.mockResolvedValueOnce(
      new Response(malformedStream, {
        status: 200,
        headers: { 'Content-Type': 'application/x-ndjson' },
      }),
    );
    const malformedWarnings: string[] = [];
    await searchExternalBooksStream(
      publicSource,
      { q: 'bad-frames' },
      { onWarning: (w) => malformedWarnings.push(w.code) },
    );
    expect(malformedWarnings).toEqual([
      'malformed_frame',
      'unknown_frame_type',
      'truncated_frame',
    ]);

    // Idle stream timeout emits stream_interrupted warning and throws 504 (CLI-SEARCH-007/010)
    const stalledStream = new ReadableStream<Uint8Array>({
      start() {
        // Never enqueue or close
      },
    });
    h.tauriFetchMock.mockResolvedValueOnce(
      new Response(stalledStream, {
        status: 200,
        headers: { 'Content-Type': 'application/x-ndjson' },
      }),
    );
    const idleWarnings: string[] = [];
    await expect(
      searchExternalBooksStream(
        publicSource,
        { q: 'hang', streamIdleTimeoutMs: 25 },
        { onWarning: (w) => idleWarnings.push(w.code) },
      ),
    ).rejects.toMatchObject({ name: 'ExternalSourceError', status: 504 });
    expect(idleWarnings).toEqual(['stream_interrupted']);

    // Backward-compatible application/json fallback
    h.tauriFetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ items: [], total: 0 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    const jsonEvents: string[] = [];
    await searchExternalBooksStream(
      publicSource,
      { q: 'json' },
      {
        onBatch: (b) => jsonEvents.push(`batch:${b.items.length}`),
        onDone: () => jsonEvents.push('done'),
      },
    );
    expect(jsonEvents).toEqual(['batch:0', 'done']);
  });
});

describe('SearchSourceManager JSON import/export helpers', () => {
  test('exportSearchSourcesToJson strips credentials by default and includes when requested', () => {
    const sources: SearchSource[] = [{ ...authedSource, group: 'Private' }, publicSource];
    const safeJson = JSON.parse(exportSearchSourcesToJson(sources, false)) as Array<
      Record<string, unknown>
    >;
    expect(safeJson).toHaveLength(2);
    expect(safeJson[0]!['username']).toBeUndefined();
    expect(safeJson[0]!['password']).toBeUndefined();

    const fullJson = JSON.parse(exportSearchSourcesToJson(sources, true)) as Array<
      Record<string, unknown>
    >;
    expect(fullJson[0]!['username']).toBe('alice');
    expect(fullJson[0]!['password']).toBe('pw');
  });

  test('buildSearchSourceImportPreview classifies new, update, existing, and invalid entries', () => {
    const existing: SearchSource[] = [
      {
        id: 'e1',
        name: 'Existing Same',
        url: 'https://same.example.com',
        enabled: true,
        anonymous: true,
      },
      {
        id: 'e2',
        name: 'Old Name',
        url: 'https://upd.example.com',
        enabled: true,
        anonymous: true,
      },
    ];

    const preview = buildSearchSourceImportPreview(
      JSON.stringify([
        { name: 'Existing Same', url: 'https://same.example.com/' },
        { name: 'New Name', url: 'https://upd.example.com' },
        { name: 'Fresh Source', url: 'fresh.example.com' },
        { name: 'Bad URL', url: 'javascript:alert(1)' },
      ]),
      existing,
    );

    expect(preview.parseError).toBeUndefined();
    expect(preview.items.map((i) => i.status)).toEqual(['existing', 'update', 'new', 'invalid']);
    expect(preview.items[2]?.normalizedUrl).toBe('https://fresh.example.com');
  });

  test('routes Web cross-origin external downloads/covers via /api/opds/proxy when signed in (CLI-P2-11)', async () => {
    h.isWeb = true;
    h.isTauri = false;
    clearExternalCoverNegativeCache();

    h.fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      expect(url).toContain('/api/opds/proxy');
      expect(url).toContain(encodeURIComponent('https://cdn.other.example/cover.jpg'));
      expect((init?.headers as Record<string, string>)['Authorization']).toBe('Bearer main-tok');
      return new Response(new Blob(['img-bytes'], { type: 'image/jpeg' }), { status: 200 });
    });

    const blob = await fetchExternalBookCoverBlob(authedSource, 'b1', {
      coverPath: 'https://cdn.other.example/cover.jpg',
    });
    expect(blob).not.toBeNull();
    expect(h.fetchMock).toHaveBeenCalledTimes(1);
  });

  test('handles short-TTL tokens, server Date skew, and 400/422 refresh errors without storming or wedging (CLI-P2-12)', async () => {
    // 1. Short-TTL token (30s < 60s) should still be treated as fresh immediately after login.
    let loginCalls = 0;
    h.tauriFetchMock.mockImplementation(async (url: string) => {
      if (url.endsWith('/api/v1/auth/login')) {
        loginCalls += 1;
        return new Response(
          JSON.stringify({
            accessToken: 'short-tok',
            refreshToken: 'short-ref',
            expiresAt: new Date(Date.now() + 30_000).toISOString(),
          }),
          { status: 200 },
        );
      }
      return new Response('unexpected', { status: 500 });
    });

    const t1 = await getValidExternalAccessToken(authedSource);
    const t2 = await getValidExternalAccessToken(authedSource);
    expect(t1).toBe('short-tok');
    expect(t2).toBe('short-tok');
    expect(loginCalls).toBe(1);

    // 2. Clock skew adjusted by server Date header: 20 concurrent 401s on short-TTL refresh only once.
    __resetExternalSessionsForTests();
    localStorage.setItem(
      'bookroom:extSession:ext-1',
      JSON.stringify({
        accessToken: 'skew-stale',
        refreshToken: 'skew-ref-1',
        expiresAt: Date.now() + 30_000,
        issuedAt: Date.now(),
      }),
    );
    let skewRefreshCalls = 0;
    h.tauriFetchMock.mockImplementation(async (url: string, init: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      if (url.endsWith('/api/v1/auth/refresh')) {
        skewRefreshCalls += 1;
        await new Promise((r) => setTimeout(r, 15));
        const serverNow = Date.now() - 120_000; // server clock 2 min behind client
        return new Response(
          JSON.stringify({
            accessToken: 'skew-fresh',
            refreshToken: 'skew-ref-2',
            expiresAt: new Date(serverNow + 30_000).toISOString(),
          }),
          {
            status: 200,
            headers: { Date: new Date(serverNow).toUTCString() },
          },
        );
      }
      if (headers['Authorization'] === 'Bearer skew-stale') {
        return new Response('expired', { status: 401 });
      }
      return new Response('ok', { status: 200 });
    });

    const skewResponses = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        sendExternalAuthedRequest(authedSource, `/api/v1/books/s${i}/cover`),
      ),
    );
    expect(skewRefreshCalls).toBe(1);
    expect(skewResponses.every((r) => r.response.status === 200)).toBe(true);

    // 3. Refresh returning 400 or 422 clears wedged refreshToken and falls through to /login.
    for (const badStatus of [400, 422]) {
      __resetExternalSessionsForTests();
      localStorage.setItem(
        'bookroom:extSession:ext-1',
        JSON.stringify({
          accessToken: 'dead-tok',
          refreshToken: 'bad-ref',
          expiresAt: Date.now() - 10_000,
        }),
      );
      let sawLogin = false;
      h.tauriFetchMock.mockImplementation(async (url: string) => {
        if (url.endsWith('/api/v1/auth/refresh')) {
          return new Response(JSON.stringify({ detail: 'invalid refresh' }), { status: badStatus });
        }
        if (url.endsWith('/api/v1/auth/login')) {
          sawLogin = true;
          return new Response(
            JSON.stringify({
              accessToken: `relogged-${badStatus}`,
              refreshToken: 'new-ref',
              expiresAt: new Date(Date.now() + 3600_000).toISOString(),
            }),
            { status: 200 },
          );
        }
        return new Response('unexpected', { status: 500 });
      });

      const tok = await getValidExternalAccessToken(authedSource);
      expect(sawLogin).toBe(true);
      expect(tok).toBe(`relogged-${badStatus}`);
    }
  });

  test('sniffs application/octet-stream leading bytes and rejects HTML error pages with 415 (CLI-P2-13)', async () => {
    h.tauriFetchMock.mockResolvedValueOnce(
      new Response('<!DOCTYPE html><html><body>Cloudflare Challenge</body></html>', {
        status: 200,
        headers: { 'content-type': 'application/octet-stream' },
      }),
    );

    await expect(
      downloadExternalBookResponse(publicSource, { bookId: 'b1' }),
    ).rejects.toMatchObject({ name: 'ExternalSourceError', status: 415 });

    h.tauriFetchMock.mockResolvedValueOnce(
      new Response('PK\u0003\u0004real-epub-zip-bytes', {
        status: 200,
        headers: { 'content-type': 'application/octet-stream' },
      }),
    );
    const validResp = await downloadExternalBookResponse(publicSource, { bookId: 'b2' });
    expect(validResp.status).toBe(200);
    expect(await validResp.text()).toContain('real-epub-zip-bytes');
  });

  test('decouples shared serverCoverInFlight cancellation until all subscribers abort (CLI-P2-14)', async () => {
    clearServerBookCoverCache();
    clearExternalCoverNegativeCache();
    const createSpy = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:shared-cov');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});

    let resolveFetch!: (res: Response) => void;
    let underlyingAborted = false;
    h.tauriFetchMock.mockImplementationOnce(
      (_url: string, init: RequestInit) =>
        new Promise<Response>((resolve, reject) => {
          init.signal?.addEventListener('abort', () => {
            underlyingAborted = true;
            reject(new DOMException('Aborted', 'AbortError'));
          });
          resolveFetch = resolve;
        }),
    );

    const ctrlA = new AbortController();
    const ctrlB = new AbortController();

    const reqA = fetchExternalBookCoverUrl(publicSource, 'cov-shared', {
      signal: ctrlA.signal,
    });
    const reqB = fetchExternalBookCoverUrl(publicSource, 'cov-shared', {
      signal: ctrlB.signal,
    });

    // Unmounting Card A must not abort Card B's shared fetch.
    ctrlA.abort();
    expect(await reqA).toBeNull();
    expect(underlyingAborted).toBe(false);

    resolveFetch(new Response(new Blob(['png'], { type: 'image/png' }), { status: 200 }));
    expect(await reqB).toBe('blob:shared-cov');

    // When all subscribers abort, underlying fetch aborts cleanly.
    clearServerBookCoverCache();
    h.fetchMock.mockClear();
    let allAborted = false;
    let coverCalls = 0;
    h.fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (!String(url).includes('/api/v1/books/pri-cov/cover')) {
        return Promise.resolve(new Response('', { status: 404 }));
      }
      coverCalls += 1;
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          allAborted = true;
          reject(new DOMException('Aborted', 'AbortError'));
        });
      });
    });
    const ctrlC = new AbortController();
    const reqC = fetchServerBookCoverUrl('pri-cov', 'primary', ctrlC.signal);
    await vi.waitFor(() => expect(coverCalls).toBe(1));
    ctrlC.abort();
    expect(await reqC).toBeNull();
    expect(allAborted).toBe(true);
    createSpy.mockRestore();
  });
});
