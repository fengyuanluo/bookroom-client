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

import {
  __resetExternalSessionsForTests,
  getExternalSession,
} from '@/services/bookroom/externalSession';
import {
  enqueueExternalCoverTask,
  getExternalBookSources,
  sendExternalAuthedRequest,
} from '@/services/bookroom/externalClient';
import { ExternalSourceError } from '@/services/bookroom/externalTransport';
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
    expect(res.status).toBe(200);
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
    expect(results.every((r) => r.status === 200)).toBe(true);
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
      return new Response(JSON.stringify({ items: [], total: 0 }), { status: 200 });
    });

    const res = await sendExternalAuthedRequest(authedSource, '/api/v1/books?q=dune');
    expect(res.status).toBe(200);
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
      return new Response(JSON.stringify({ items: [], total: 0 }), { status: 200 });
    });

    const res2 = await sendExternalAuthedRequest(authedSource, '/api/v1/books?q=dune');
    expect(res2.status).toBe(200);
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
});
