// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

const sessionMocks = vi.hoisted(() => ({
  getServerUrl: vi.fn(() => 'https://br.example.com'),
  getValidAccessToken: vi.fn(async () => 'tok-123'),
  onAccountReset: vi.fn(),
  getSession: vi.fn(() => ({ user: { id: 'u1' } })),
}));

vi.mock('@/services/bookroom/session', () => sessionMocks);

const resolveMock = vi.hoisted(() => vi.fn());
vi.mock('@/services/bookroom/discoverApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/bookroom/discoverApi')>();
  return {
    ...actual,
    resolveWorkAudioChapter: resolveMock,
  };
});

import {
  abortLegadoAudioDownloads,
  clearLegadoOfflineCache,
  deleteLegadoOfflineChapter,
  downloadLegadoAudioChapter,
  downloadLegadoAudioChapters,
  getLegadoOfflineCachedIndices,
  getLegadoOfflineChapterUrl,
  loadLegadoOfflineIndex,
} from '@/services/bookroom/legadoAudioOffline';

function makeMemoryAppService(appPlatform: 'web' | 'tauri' = 'web', isIOSApp = false) {
  const files = new Map<string, string | ArrayBuffer>();
  return {
    appPlatform,
    isIOSApp,
    files,
    exists: vi.fn(async (path: string) => files.has(path)),
    readFile: vi.fn(async (path: string, _base: string, mode: 'text' | 'binary') => {
      const v = files.get(path);
      if (v === undefined) throw new Error('ENOENT');
      if (mode === 'text') return typeof v === 'string' ? v : new TextDecoder().decode(v);
      return v instanceof ArrayBuffer ? v : new TextEncoder().encode(v).buffer;
    }),
    writeFile: vi.fn(async (path: string, _base: string, content: string | ArrayBuffer) => {
      files.set(path, content);
    }),
    createDir: vi.fn(async () => {}),
    deleteFile: vi.fn(async (path: string) => {
      files.delete(path);
    }),
    deleteDir: vi.fn(async (dir: string) => {
      for (const k of [...files.keys()]) {
        if (k === dir || k.startsWith(`${dir}/`)) files.delete(k);
      }
    }),
    resolveFilePath: vi.fn(async (path: string) => `/data/books/${path}`),
  };
}

describe('legadoAudioOffline', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('falls back to relayUrl on 403 and persists chapter + index.json', async () => {
    const svc = makeMemoryAppService('tauri', true);
    const bytes = new Uint8Array([1, 2, 3, 4]).buffer;
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      if (new URL(String(url)).host === 'cdn.example.com') {
        return new Response('Forbidden', { status: 403 });
      }
      return new Response(bytes, { status: 200, headers: { 'Content-Type': 'audio/mpeg' } });
    });

    const entry = await downloadLegadoAudioChapter(svc as never, {
      bookHash: 'h_1',
      workId: 'wk_1',
      sourceId: 'src_1',
      chapterIndex: 2,
      playback: {
        chapterIndex: 2,
        title: 'Ch 3',
        audioUrl: 'https://cdn.example.com/2.mp3',
        method: 'GET',
        headers: { Referer: 'https://ref.example.com' },
        preferRelay: false,
        relayUrl: '/api/v1/audio/stream/tok-2',
        expiresAt: Date.now() + 300_000,
      },
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(String(fetchImpl.mock.calls[1]![0])).toBe(
      'https://br.example.com/api/v1/audio/stream/tok-2',
    );
    expect(entry.size).toBe(4);

    // Matching sourceId returns cached path on iOS; mismatched sourceId returns null.
    const url = await getLegadoOfflineChapterUrl(svc as never, 'h_1', 2, {
      sourceId: 'src_1',
      preferFilePath: true,
    });
    expect(url?.url).toBe('/data/books/h_1/legado-audio-offline/2.audio');
    expect(
      await getLegadoOfflineChapterUrl(svc as never, 'h_1', 2, { sourceId: 'src_other' }),
    ).toBeNull();
  });

  it('skips direct fetch on Web when custom headers are required', async () => {
    const svc = makeMemoryAppService('web', false);
    const bytes = new Uint8Array([9, 8, 7]).buffer;
    const fetchImpl = vi.fn(
      async (_input: string | URL | Request, _init?: RequestInit) =>
        new Response(bytes, { status: 200, headers: { 'Content-Type': 'audio/mp4' } }),
    );

    await downloadLegadoAudioChapter(svc as never, {
      bookHash: 'h_1',
      workId: 'wk_1',
      chapterIndex: 0,
      playback: {
        chapterIndex: 0,
        title: 'Ch 1',
        audioUrl: 'https://cdn.example.com/0.m4a',
        method: 'GET',
        headers: { Cookie: 'sid=abc' },
        preferRelay: false,
        relayUrl: '/api/v1/audio/stream/tok-0',
        expiresAt: Date.now() + 300_000,
      },
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(String(fetchImpl.mock.calls[0]![0])).toBe(
      'https://br.example.com/api/v1/audio/stream/tok-0',
    );
  });

  it('downloads batches with bounded concurrency, deletes individual chapters, and clears cache', async () => {
    const svc = makeMemoryAppService('web', false);
    let inFlight = 0;
    let maxInFlight = 0;
    resolveMock.mockImplementation(async (_w: string, idx: number) => ({
      chapterIndex: idx,
      title: `Ch ${idx}`,
      audioUrl: `https://cdn.example.com/${idx}.mp3`,
      method: 'GET',
      headers: {},
      preferRelay: false,
      relayUrl: `/api/v1/audio/stream/${idx}`,
      expiresAt: Date.now() + 300_000,
    }));
    const fetchImpl = vi.fn(async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 15));
      inFlight -= 1;
      return new Response(new Uint8Array([1, 2]).buffer, {
        status: 200,
        headers: { 'Content-Type': 'audio/mpeg' },
      });
    });

    const res = await downloadLegadoAudioChapters(svc as never, {
      bookHash: 'h_batch',
      workId: 'wk_1',
      sourceId: 'src_1',
      chapterIndices: [0, 1, 2, 3, 4],
      concurrency: 2,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(res.saved).toHaveLength(5);
    expect(res.failed).toHaveLength(0);
    expect(maxInFlight).toBeLessThanOrEqual(2);

    expect((await getLegadoOfflineCachedIndices(svc as never, 'h_batch', 'src_1')).size).toBe(5);
    await deleteLegadoOfflineChapter(svc as never, 'h_batch', 1);
    const afterDelete = await getLegadoOfflineCachedIndices(svc as never, 'h_batch', 'src_1');
    expect(afterDelete.has(1)).toBe(false);
    expect(afterDelete.size).toBe(4);

    await clearLegadoOfflineCache(svc as never, 'h_batch');
    expect((await getLegadoOfflineCachedIndices(svc as never, 'h_batch', 'src_1')).size).toBe(0);
  });

  it('tracks bookUrl isolation, rejects corrupted size mismatch, and aborts via abortLegadoAudioDownloads (C4-03d, C4-06)', async () => {
    const svc = makeMemoryAppService('web', false);
    const fetchImpl = vi.fn(
      async () =>
        new Response(new Uint8Array([1, 2, 3, 4]).buffer, {
          status: 200,
          headers: { 'Content-Type': 'audio/mpeg' },
        }),
    );

    await downloadLegadoAudioChapter(svc as never, {
      bookHash: 'h_iso',
      workId: 'wk_iso',
      sourceId: 'src_shared',
      bookUrl: 'https://src/book-a',
      chapterIndex: 0,
      playback: {
        chapterIndex: 0,
        title: 'Ch 1',
        audioUrl: 'https://cdn.example.com/0.mp3',
        method: 'GET',
        headers: {},
        preferRelay: false,
        relayUrl: '/api/v1/audio/stream/0',
        expiresAt: Date.now() + 300_000,
      },
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    const idx = await loadLegadoOfflineIndex(svc as never, 'h_iso');
    expect(idx?.bookUrl).toBe('https://src/book-a');
    expect(
      await getLegadoOfflineChapterUrl(svc as never, 'h_iso', 0, {
        sourceId: 'src_shared',
        bookUrl: 'https://src/book-b',
      }),
    ).toBeNull();

    // Corrupt cached file by truncating bytes -> must return null instead of corrupted blob.
    svc.files.set('h_iso/legado-audio-offline/0.audio', new Uint8Array([1]).buffer);
    expect(
      await getLegadoOfflineChapterUrl(svc as never, 'h_iso', 0, {
        sourceId: 'src_shared',
        bookUrl: 'https://src/book-a',
      }),
    ).toBeNull();

    // Active download can be cancelled externally by workId via abortLegadoAudioDownloads.
    const slowFetch = vi.fn(
      (_url: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const err = new Error('Aborted');
            err.name = 'AbortError';
            reject(err);
          });
        }),
    );
    const pending = downloadLegadoAudioChapter(svc as never, {
      bookHash: 'h_abort',
      workId: 'wk_abort',
      sourceId: 'src_1',
      chapterIndex: 0,
      playback: {
        chapterIndex: 0,
        title: 'Ch 1',
        audioUrl: 'https://cdn.example.com/0.mp3',
        method: 'GET',
        headers: {},
        preferRelay: false,
        relayUrl: '/api/v1/audio/stream/0',
        expiresAt: Date.now() + 300_000,
      },
      fetchImpl: slowFetch as unknown as typeof fetch,
    });
    await new Promise((r) => setTimeout(r, 10));
    abortLegadoAudioDownloads('wk_abort');
    await expect(pending).rejects.toThrow();
  });
});
