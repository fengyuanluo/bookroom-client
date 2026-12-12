// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TranslationFunc } from '@/hooks/useTranslation';
import { sourceDisplayName } from '@/components/legado/invalidGroups';
import {
  acquireDiscoverCover,
  resetDiscoverCoverLoaderForTests,
} from '@/services/bookroom/discoverCoverLoader';
import { importDiscoverBook } from '@/services/bookroom/discoverApi';
import { friendlyCodeMessage } from '@/services/bookroom/friendlyError';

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

describe('sourceDisplayName', () => {
  it('omits a group identical to the source name', () => {
    expect(sourceDisplayName({ bookSourceName: '☁️百度网盘', bookSourceGroup: '☁️百度网盘' })).toBe(
      '☁️百度网盘',
    );
  });

  it('hides check-failure tokens and keeps real groups', () => {
    expect(
      sourceDisplayName({
        bookSourceName: '夜伴书屋',
        bookSourceGroup: '②🌸  常用,搜索失效,发现失效',
      }),
    ).toBe('夜伴书屋 (②🌸  常用)');
    expect(sourceDisplayName({ bookSourceName: '源', bookSourceGroup: '搜索失效,校验超时' })).toBe(
      '源',
    );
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
