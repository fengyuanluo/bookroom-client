// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TranslationFunc } from '@/hooks/useTranslation';
import { visibleSourceGroups } from '@/components/legado/invalidGroups';
import {
  acquireDiscoverCover,
  isTrustedLibraryCoverPath,
  resetDiscoverCoverLoaderForTests,
} from '@/services/bookroom/discoverCoverLoader';
import { checkWorkUpdate, importDiscoverBook, rescrapeWork } from '@/services/bookroom/discoverApi';
import { friendlyCodeMessage, friendlyErrorMessage } from '@/services/bookroom/friendlyError';

const translate = ((key: string) => key) as unknown as TranslationFunc;

const sseResponse = (body: string): Response =>
  new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(body));
        controller.close();
      },
    }),
    { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
  );

afterEach(async () => {
  await resetDiscoverCoverLoaderForTests();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('friendlyError codes', () => {
  const cases: Array<[string | undefined, number | undefined, string]> = [
    ['auth_required', undefined, 'Login required'],
    ['session_expired', undefined, 'Login required'],
    ['no_available_credential', undefined, 'Login required'],
    ['permission_denied', undefined, 'Permission required'],
    ['channel_paused', undefined, 'Source is paused'],
    ['source_disabled', undefined, 'This source is disabled'],
    ['challenge_required', undefined, 'Website unavailable'],
    ['upstream', undefined, 'Website unavailable'],
    ['service-unavailable', undefined, 'Website unavailable'],
    ['timeout', undefined, 'Timed out'],
    ['deadline_exceeded', undefined, 'Timed out'],
    ['rate_limited', undefined, 'Too many requests, try again later'],
    ['unsupported-format', undefined, 'Unsupported or invalid file'],
    ['toc_empty', undefined, 'Unsupported or invalid file'],
    ['download_url_missing', undefined, 'Source returned no file'],
    ['not-found', undefined, 'Not found'],
    ['source_error', undefined, 'Source error'],
    [undefined, 401, 'Please sign in again'],
    [undefined, 403, 'Administrator permission required'],
    [undefined, 404, 'Not found'],
    [undefined, 408, 'Timed out'],
    [undefined, 415, 'Unsupported or invalid file'],
    [undefined, 422, 'Unsupported or invalid file'],
    [undefined, 429, 'Too many requests, try again later'],
    [undefined, 502, 'Website unavailable'],
    [undefined, 503, 'Website unavailable'],
    [undefined, 504, 'Timed out'],
  ];

  it.each(cases)('maps code=%s status=%s', (code, status, expected) => {
    expect(friendlyCodeMessage(translate, code, status)).toBe(expected);
  });
});

describe('visibleSourceGroups', () => {
  it('hides check-failure tokens and keeps real groups', () => {
    expect(visibleSourceGroups('②🌸  常用,搜索失效,发现失效')).toEqual(['②🌸  常用']);
    expect(visibleSourceGroups('搜索失效,校验超时')).toEqual([]);
    expect(visibleSourceGroups(null)).toEqual([]);
  });
});

describe('discoverCoverLoader', () => {
  it('rejects a 200 text/html body instead of blobbing it into an <img>', async () => {
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => 'blob:mock');
    const fetchImpl = vi.fn(
      async () =>
        new Response('<html>login</html>', {
          status: 200,
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        }),
    ) as unknown as typeof fetch;

    await expect(
      acquireDiscoverCover({
        sourceId: 's1',
        url: 'https://example.com/book/1',
        serverUrl: 'https://br.example.com',
        getToken: async () => null,
        fetchImpl,
      }),
    ).rejects.toThrow(/non-image/);
  });

  it('still resolves an image/webp cover', async () => {
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => 'blob:webp');
    const fetchImpl = vi.fn(
      async () =>
        new Response(new Uint8Array([1, 2, 3]), {
          status: 200,
          headers: { 'Content-Type': 'image/webp' },
        }),
    ) as unknown as typeof fetch;

    const cover = await acquireDiscoverCover({
      sourceId: 's1',
      url: 'https://example.com/cover.webp',
      serverUrl: 'https://br.example.com',
      getToken: async () => null,
      fetchImpl,
    });
    expect(cover.objectUrl).toBe('blob:webp');
  });

  it('fetches trusted relative library covers directly with Bearer auth and blocks untrusted relative paths (R2-C3-01)', async () => {
    expect(isTrustedLibraryCoverPath('library', '/api/v1/books/abc123/cover')).toBe(true);
    expect(isTrustedLibraryCoverPath('library', '/api/v1/books/abc123/cover?w=320')).toBe(true);
    expect(isTrustedLibraryCoverPath('remote-src', '/api/v1/books/abc123/cover')).toBe(false);
    expect(isTrustedLibraryCoverPath('library', '//evil.example/api/v1/books/abc/cover')).toBe(
      false,
    );
    expect(isTrustedLibraryCoverPath('library', '/api/v1/books/../admin/cover')).toBe(false);
    expect(isTrustedLibraryCoverPath('library', '/api/v1/books/%2e%2e/cover')).toBe(false);
    expect(isTrustedLibraryCoverPath('library', '/other/path.jpg')).toBe(false);

    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => 'blob:lib-cover');
    const fetchImpl = vi.fn(
      async () =>
        new Response(new Uint8Array([9, 8, 7]), {
          status: 200,
          headers: { 'Content-Type': 'image/jpeg' },
        }),
    ) as unknown as typeof fetch;

    const cover = await acquireDiscoverCover({
      sourceId: 'library',
      url: '/api/v1/books/abc123/cover?w=320',
      serverUrl: 'https://br.example.com',
      getToken: async () => 'lib-token',
      fetchImpl,
    });
    expect(cover.objectUrl).toBe('blob:lib-cover');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [calledUrl, calledInit] = (fetchImpl as ReturnType<typeof vi.fn>).mock.calls[0] as [
      string,
      RequestInit,
    ];
    expect(calledUrl).toBe('https://br.example.com/api/v1/books/abc123/cover?w=320');
    expect(new Headers(calledInit.headers).get('Authorization')).toBe('Bearer lib-token');

    await expect(
      acquireDiscoverCover({
        sourceId: 'remote-src',
        url: '/api/v1/books/abc123/cover',
        serverUrl: 'https://br.example.com',
        getToken: async () => 'lib-token',
        fetchImpl,
      }),
    ).rejects.toThrow(/http or https/i);
  });
});

describe('R2-C3-02 TimeoutError formatting and serial work timeouts', () => {
  it('maps Error/DOMException with name=TimeoutError to Timed out', () => {
    const err = new Error('Request timed out');
    err.name = 'TimeoutError';
    expect(friendlyErrorMessage(translate, err)).toBe('Timed out');

    const domErr = new DOMException('signal timed out', 'TimeoutError');
    expect(friendlyErrorMessage(translate, domErr)).toBe('Timed out');
  });

  it('uses a 30-minute timeout for checkWorkUpdate and rescrapeWork', async () => {
    vi.useFakeTimers();
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ workId: 'w1', updated: false }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
      ),
    );
    try {
      await checkWorkUpdate('w1');
      const checkDelay = setTimeoutSpy.mock.calls.find((call) => Number(call[1]) >= 60_000)?.[1];
      expect(checkDelay).toBe(30 * 60_000);

      setTimeoutSpy.mockClear();
      await rescrapeWork('w1');
      const rescrapeDelay = setTimeoutSpy.mock.calls.find((call) => Number(call[1]) >= 60_000)?.[1];
      expect(rescrapeDelay).toBe(30 * 60_000);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('importDiscoverBook SSE errors', () => {
  it('raises a DiscoverApiError carrying the real code and status', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        sseResponse(
          'event: error\ndata: {"code":"unsupported-format","detail":"invalid EPUB archive","status":415}\n\n',
        ),
      ),
    );

    await expect(
      importDiscoverBook(
        { sourceId: 's1', bookUrl: 'https://a/b', format: 'epub' },
        { onProgress: () => {} },
      ),
    ).rejects.toMatchObject({
      name: 'DiscoverApiError',
      code: 'unsupported-format',
      status: 415,
    });
  });
});
