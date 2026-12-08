// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { Book } from '@/types/book';
import type { SearchSource } from '@/types/searchSource';
import type { SystemSettings } from '@/types/settings';
import type { AppService } from '@/types/system';
import type { EnvConfigType } from '@/services/environment';
import type { SearchCandidate } from '@/services/search/types';

const h = vi.hoisted(() => ({
  isTauri: false,
  mainSession: {
    accessToken: 'main-tok',
    refreshToken: 'main-ref',
    expiresAt: Date.now() + 3600_000,
    user: { id: 'u1', username: 'u1', isAdmin: false, createdAt: '' },
  } as { accessToken: string; refreshToken: string; expiresAt: number; user: unknown } | null,
  currentRemote: 'bookroom' as string,
  library: [] as Book[],
  upsertBook: vi.fn(),
  ingestFile: vi.fn(),
  fetchMock: vi.fn(),
  extFetchMock: vi.fn(),
  writeFileMock: vi.fn(async () => {}),
  downloadBookCoversMock: vi.fn(async () => {}),
  generateCoverImageUrlMock: vi.fn(async () => 'blob:local-cov'),
  computeCoverHashMock: vi.fn(async () => 'cov-hash-1'),
}));

vi.mock('@/services/environment', () => ({
  getBaseUrl: () => 'https://main.example.com',
  getAPIBaseUrl: () => 'https://main.example.com/api',
  isTauriAppPlatform: () => h.isTauri,
  isWebAppPlatform: () => !h.isTauri,
}));

vi.mock('@/services/bookroom/session', async (importOriginal) => {
  const orig = await importOriginal<typeof import('@/services/bookroom/session')>();
  return {
    ...orig,
    getSession: () => h.mainSession,
    getValidAccessToken: async () => h.mainSession?.accessToken ?? null,
    refreshSession: vi.fn(async () => true),
  };
});

vi.mock('@/services/remote', async (importOriginal) => {
  const orig = await importOriginal<typeof import('@/services/remote')>();
  return {
    ...orig,
    getCurrentRemote: () => h.currentRemote,
    importRemote: () => h.currentRemote,
  };
});

vi.mock('@/services/ingestService', () => ({
  ingestFile: (...args: unknown[]) => h.ingestFile(...args),
}));

vi.mock('@/store/libraryStore', () => ({
  useLibraryStore: {
    getState: () => ({
      library: h.library,
      getBookByHash: (hash: string) => h.library.find((b) => b.hash === hash),
      upsertBook: h.upsertBook,
    }),
  },
}));

vi.mock('@tauri-apps/plugin-http', () => ({
  fetch: (...args: unknown[]) => h.extFetchMock(...args),
}));

import { BookImportError, importExternalCandidate } from '@/services/search/importPipeline';
import { ExternalSourceError } from '@/services/bookroom/externalTransport';
import { POPULAR_OPDS_SOURCE_ID } from '@/services/opds/popularCatalogs';

const extSource: SearchSource = {
  id: 'ext-1',
  name: 'AggSource',
  url: 'https://ext.example.com',
  enabled: true,
  anonymous: false,
  username: 'alice',
  password: 'pw',
};

const makeCandidate = (over: Partial<SearchCandidate> = {}): SearchCandidate => ({
  candidateId: 'ext-1::fake-id:TXT',
  origin: 'external',
  topSourceId: 'ext-1',
  topSourceName: 'AggSource',
  bookId: 'fake-id-1',
  hash: 'fake-id-1',
  format: 'TXT',
  size: 1234,
  title: '三体',
  authors: ['刘慈欣'],
  hasCover: true,
  filePath: '/api/v1/books/fake-id-1/file',
  coverPath: '/api/v1/books/fake-id-1/cover',
  metadata: {
    title: '三体',
    author: '刘慈欣',
    description: '科幻小说',
    series: '地球往事',
    seriesIndex: 1,
    language: 'zh',
  },
  tags: ['科幻'],
  source: extSource,
  ...over,
});

const makeAppService = (): AppService =>
  ({
    resolveFilePath: async (p: string) => `/cache/${p}`,
    writeFile: h.writeFileMock,
    readFile: async () => new Uint8Array([1, 2, 3]).buffer,
    deleteFile: async () => {},
    downloadBookCovers: h.downloadBookCoversMock,
    generateCoverImageUrl: h.generateCoverImageUrlMock,
    computeCoverHash: h.computeCoverHashMock,
  }) as unknown as AppService;

const makeEnvConfig = (): EnvConfigType =>
  ({
    getAppService: async () => makeAppService(),
  }) as unknown as EnvConfigType;

const baseSettings = {
  version: 1,
  syncCategories: { book: true },
} as unknown as SystemSettings;

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem(
    'bookroom:extSession:ext-1',
    JSON.stringify({
      accessToken: 'ext-tok',
      refreshToken: 'ext-ref',
      expiresAt: Date.now() + 3600_000,
    }),
  );
  h.isTauri = false;
  h.mainSession = {
    accessToken: 'main-tok',
    refreshToken: 'main-ref',
    expiresAt: Date.now() + 3600_000,
    user: { id: 'u1', username: 'u1', isAdmin: false, createdAt: '' },
  };
  h.currentRemote = 'bookroom';
  h.library = [];
  h.upsertBook.mockReset();
  h.ingestFile.mockReset();
  h.fetchMock.mockReset();
  h.extFetchMock.mockReset();
  h.writeFileMock.mockClear();
  vi.stubGlobal('fetch', h.fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe('importExternalCandidate pipeline', () => {
  test('primary path calls POST /api/v1/books/import without expectedHash, preserves metadata & coverUrl, and remaps to real partialMD5', async () => {
    const realHash = 'a'.repeat(32);
    h.fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === 'https://main.example.com/api/v1/books/import') {
        const headers = init!.headers as Record<string, string>;
        expect(headers['Idempotency-Key']).toMatch(/^[0-9a-f]{32}$/);
        const body = JSON.parse(init!.body as string) as Record<string, unknown>;
        expect(body['expectedHash']).toBeUndefined();
        expect(body['url']).toBe('https://ext.example.com/api/v1/books/fake-id-1/file');
        expect(body['coverUrl']).toBe('https://ext.example.com/api/v1/books/fake-id-1/cover');
        expect(body['headers']).toEqual({ Authorization: 'Bearer ext-tok' });
        expect(body['shelf']).toBe('科幻书单');
        expect(body['materialize']).toBe(true);
        expect(body['metadata']).toMatchObject({
          title: '三体',
          authors: ['刘慈欣'],
          series: '地球往事',
          seriesIndex: 1,
          tags: ['科幻'],
        });
        return new Response(
          JSON.stringify({
            hash: realHash,
            format: 'TXT',
            size: 1234,
            title: '三体',
            authors: ['刘慈欣'],
            hasCover: true,
            state: { shelf: '科幻书单', readingStatus: 'unread' },
            addedAt: '2026-01-01T00:00:00Z',
            updatedAt: '2026-01-01T00:00:00Z',
          }),
          { status: 201 },
        );
      }
      if (url.includes('/api/sync')) {
        return new Response(JSON.stringify({ books: [] }), { status: 200 });
      }
      return new Response('ok', { status: 200 });
    });

    const result = await importExternalCandidate({
      candidate: makeCandidate(),
      appService: makeAppService(),
      envConfig: makeEnvConfig(),
      settings: baseSettings,
      shelfName: '科幻书单',
    });

    expect(result.via).toBe('server-import');
    expect(result.book.hash).toBe(realHash);
    expect(result.book.groupName).toBe('科幻书单');
    expect(h.upsertBook).toHaveBeenCalledTimes(1);
    expect(h.upsertBook.mock.calls[0]![1].hash).toBe(realHash);
  });

  test.each([
    [404, undefined],
    [422, '/problems/ssrf-blocked'],
    [502, '/problems/upstream'],
    [504, '/problems/upstream-timeout'],
  ])('falls back to client download + POST /api/v1/books multipart with metadata and cover on HTTP %i (%s)', async (status, problemType) => {
    const realHash = 'b'.repeat(32);
    // Enable Tauri mode here so external requests route directly through mocked tauriFetch without web proxy
    h.isTauri = true;
    let uploadedForm: FormData | undefined;

    h.fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === 'https://main.example.com/api/v1/books/import') {
        return new Response(JSON.stringify({ type: problemType, detail: 'fallback' }), {
          status,
        });
      }
      if (url === 'https://main.example.com/api/v1/books' && init?.method === 'POST') {
        uploadedForm = init.body as FormData;
        return new Response(
          JSON.stringify({
            hash: realHash,
            format: 'TXT',
            size: 50,
            title: '三体',
            authors: ['刘慈欣'],
            hasCover: true,
            addedAt: '2026-01-01T00:00:00Z',
            updatedAt: '2026-01-01T00:00:00Z',
          }),
          { status: 201 },
        );
      }
      if (url.includes('/api/sync')) {
        return new Response(JSON.stringify({ books: [] }), { status: 200 });
      }
      return new Response('ok', { status: 200 });
    });

    h.extFetchMock.mockImplementation(async (url: string) => {
      if (url.endsWith('/file')) {
        return new Response(new Blob(['txt-content'], { type: 'text/plain' }), { status: 200 });
      }
      if (url.endsWith('/cover')) {
        return new Response(new Blob(['cover-bytes'], { type: 'image/jpeg' }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    });

    h.ingestFile.mockResolvedValueOnce({
      hash: realHash,
      format: 'TXT',
      title: '三体',
      author: '刘慈欣',
      downloadedAt: 12345,
      createdAt: 1,
      updatedAt: 1,
    });

    const result = await importExternalCandidate({
      candidate: makeCandidate(),
      appService: makeAppService(),
      envConfig: makeEnvConfig(),
      settings: baseSettings,
    });

    expect(result.via).toBe('client-upload');
    expect(result.book.hash).toBe(realHash);
    expect(uploadedForm).toBeInstanceOf(FormData);
    expect(uploadedForm?.get('file')).toBeTruthy();
    expect(uploadedForm?.get('cover')).toBeTruthy();
    expect(JSON.parse(String(uploadedForm?.get('metadata')))).toMatchObject({
      title: '三体',
      authors: ['刘慈欣'],
    });
  });

  test.each([
    [409, undefined],
    [410, undefined],
    [413, undefined],
    [415, undefined],
    [422, '/problems/validation'],
    [429, undefined],
    [503, undefined],
  ])('does NOT fall back on HTTP %i (%s) and throws BookImportError', async (status, problemType) => {
    h.fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ type: problemType, detail: 'Non-fallback error' }), {
        status,
      }),
    );

    await expect(
      importExternalCandidate({
        candidate: makeCandidate(),
        appService: makeAppService(),
        envConfig: makeEnvConfig(),
        settings: baseSettings,
      }),
    ).rejects.toBeInstanceOf(BookImportError);
    expect(h.extFetchMock).not.toHaveBeenCalled();
  });

  test('refreshes external token ONCE on upstream 401 and supports formatOverride + cbz filename', async () => {
    h.isTauri = true;
    const realHash = 'd'.repeat(32);
    let importCalls = 0;

    h.fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === 'https://main.example.com/api/v1/books/import') {
        importCalls += 1;
        const body = JSON.parse(init!.body as string) as Record<string, unknown>;
        if (importCalls === 1) {
          expect(body['url']).toBe(
            'https://ext.example.com/api/v1/books/fake-id-1/file?format=epub',
          );
          expect(body['filename']).toBe('三体.epub');
          expect(body['format']).toBe('EPUB');
          return new Response(
            JSON.stringify({ type: '/problems/upstream', detail: 'upstream returned HTTP 401' }),
            { status: 502 },
          );
        }
        expect(body['headers']).toEqual({ Authorization: 'Bearer ext-fresh-tok' });
        return new Response(
          JSON.stringify({
            hash: realHash,
            format: 'EPUB',
            size: 2048,
            title: '三体',
            authors: ['刘慈欣'],
            hasCover: false,
            addedAt: '2026-01-01T00:00:00Z',
            updatedAt: '2026-01-01T00:00:00Z',
          }),
          { status: 201 },
        );
      }
      return new Response('ok', { status: 200 });
    });

    h.extFetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          accessToken: 'ext-fresh-tok',
          refreshToken: 'ext-ref-2',
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        }),
        { status: 200 },
      ),
    );

    const result = await importExternalCandidate({
      candidate: makeCandidate(),
      appService: makeAppService(),
      envConfig: makeEnvConfig(),
      settings: baseSettings,
      formatOverride: 'epub',
    });

    expect(importCalls).toBe(2);
    expect(result.via).toBe('server-import');
    expect(result.book.format).toBe('EPUB');
  });

  test('non-BookRoom remote (local) skips server import and ingests directly with external metadata & cover', async () => {
    h.currentRemote = 'local';
    h.isTauri = true;

    h.extFetchMock.mockImplementation(async (url: string) => {
      if (url.endsWith('/file')) {
        return new Response(new Blob(['txt-content'], { type: 'text/plain' }), { status: 200 });
      }
      return new Response(new Blob(['cover-bytes'], { type: 'image/jpeg' }), { status: 200 });
    });

    const localHash = 'c'.repeat(32);
    h.ingestFile.mockResolvedValueOnce({
      hash: localHash,
      format: 'TXT',
      title: localHash,
      author: '',
      createdAt: 1,
      updatedAt: 1,
    });

    const result = await importExternalCandidate({
      candidate: makeCandidate(),
      appService: makeAppService(),
      envConfig: makeEnvConfig(),
      settings: baseSettings,
      shelfName: 'LocalShelf',
    });

    expect(result.via).toBe('local-ingest');
    expect(h.fetchMock).not.toHaveBeenCalled();
    expect(result.book.title).toBe('三体');
    expect(result.book.author).toBe('刘慈欣');
    expect(result.book.metadata?.description).toBe('科幻小说');
    expect(result.book.coverHash).toBe('cov-hash-1');
    expect(h.upsertBook).toHaveBeenCalledTimes(1);
  });

  test('rethrows ExternalSourceError from postPrimaryBookImport without duplicate fallback auth (CLI-P1-08)', async () => {
    h.isTauri = true;
    localStorage.removeItem('bookroom:extSession:ext-1');
    let loginAttempts = 0;
    h.extFetchMock.mockImplementation(async (url: string) => {
      if (url.endsWith('/api/v1/auth/login')) {
        loginAttempts += 1;
        return new Response(JSON.stringify({ detail: 'Invalid credentials' }), { status: 401 });
      }
      return new Response('unexpected', { status: 500 });
    });

    await expect(
      importExternalCandidate({
        candidate: makeCandidate(),
        appService: makeAppService(),
        envConfig: makeEnvConfig(),
        settings: baseSettings,
      }),
    ).rejects.toBeInstanceOf(ExternalSourceError);
    expect(loginAttempts).toBe(1);
    expect(h.fetchMock).not.toHaveBeenCalled();
  });

  test('does not send external Bearer JWT to cross-origin filePath URLs in postPrimaryBookImport (CLI-P2-11)', async () => {
    const realHash = 'e'.repeat(32);
    h.fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === 'https://main.example.com/api/v1/books/import') {
        const headers = init!.headers as Record<string, string>;
        expect(headers['Idempotency-Key']).toMatch(/^[0-9a-f]{32}$/);
        const body = JSON.parse(init!.body as string) as Record<string, unknown>;
        expect(body['url']).toBe('https://cdn.other.example/books/book-1.epub');
        expect(body['headers']).toBeUndefined();
        return new Response(
          JSON.stringify({
            hash: realHash,
            format: 'EPUB',
            size: 1000,
            title: '三体',
            authors: ['刘慈欣'],
            hasCover: false,
            addedAt: '2026-01-01T00:00:00Z',
            updatedAt: '2026-01-01T00:00:00Z',
          }),
          { status: 201 },
        );
      }
      return new Response('ok', { status: 200 });
    });

    const result = await importExternalCandidate({
      candidate: makeCandidate({
        filePath: 'https://cdn.other.example/books/book-1.epub',
        hasCover: false,
        coverPath: undefined,
      }),
      appService: makeAppService(),
      envConfig: makeEnvConfig(),
      settings: baseSettings,
    });
    expect(result.via).toBe('server-import');
  });

  test('extracts ManyBooks /download links without trailing slash from detail HTML (CLI-P2-13)', async () => {
    h.isTauri = true;
    h.currentRemote = 'local';
    const localHash = 'f'.repeat(32);

    h.extFetchMock.mockImplementation(async (url: string) => {
      if (url === 'https://manybooks.net/titles/sample') {
        return new Response(
          '<html><body><a href="/book/12345/download?format=epub">Download EPUB</a></body></html>',
          { status: 200, headers: { 'content-type': 'text/html' } },
        );
      }
      if (url === 'https://manybooks.net/book/12345/download?format=epub') {
        return new Response(new Blob(['PK-epub-bytes'], { type: 'application/epub+zip' }), {
          status: 200,
        });
      }
      return new Response('not found', { status: 404 });
    });
    h.ingestFile.mockResolvedValueOnce({
      hash: localHash,
      format: 'EPUB',
      title: 'Sample',
      author: 'Author',
      createdAt: 1,
      updatedAt: 1,
    });

    const result = await importExternalCandidate({
      candidate: makeCandidate({
        topSourceId: POPULAR_OPDS_SOURCE_ID,
        subSourceId: 'manybooks',
        detailUrl: 'https://manybooks.net/titles/sample',
        directDownload: false,
        hasCover: false,
        coverPath: undefined,
        source: {
          id: POPULAR_OPDS_SOURCE_ID,
          name: 'Online Catalogs',
          url: 'https://opds.readest.local',
          enabled: true,
          anonymous: true,
        },
      }),
      appService: makeAppService(),
      envConfig: makeEnvConfig(),
      settings: baseSettings,
    });

    expect(result.via).toBe('local-ingest');
    expect(
      h.extFetchMock.mock.calls.some(
        (c) => c[0] === 'https://manybooks.net/book/12345/download?format=epub',
      ),
    ).toBe(true);
  });

  test('enforces remote=bookroom and clears downloadedAt on ingestFile failure during client-upload fallback (CLI-SEARCH-012/016/017)', async () => {
    h.isTauri = true;
    const realHash = '9'.repeat(32);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const seenKeys: string[] = [];

    h.fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      if (url === 'https://main.example.com/api/v1/books/import') {
        if (headers['Idempotency-Key']) seenKeys.push(headers['Idempotency-Key']);
        return new Response(JSON.stringify({ detail: 'fallback' }), { status: 404 });
      }
      if (url === 'https://main.example.com/api/v1/books' && init?.method === 'POST') {
        if (headers['Idempotency-Key']) seenKeys.push(headers['Idempotency-Key']);
        return new Response(
          JSON.stringify({
            hash: realHash,
            format: 'TXT',
            size: 50,
            title: '三体',
            authors: ['刘慈欣'],
            hasCover: false,
            addedAt: '2026-01-01T00:00:00Z',
            updatedAt: '2026-01-01T00:00:00Z',
          }),
          { status: 201 },
        );
      }
      if (url.includes('/api/sync')) {
        return new Response(JSON.stringify({ books: [] }), { status: 200 });
      }
      return new Response('ok', { status: 200 });
    });

    h.extFetchMock.mockResolvedValueOnce(
      new Response(new Blob(['txt-content'], { type: 'text/plain' }), { status: 200 }),
    );
    h.ingestFile.mockRejectedValueOnce(new Error('disk full'));

    const result = await importExternalCandidate({
      candidate: makeCandidate({ hasCover: false, coverPath: undefined }),
      appService: makeAppService(),
      envConfig: makeEnvConfig(),
      settings: { ...baseSettings, currentRemote: 'local' } as unknown as SystemSettings,
    });

    expect(result.via).toBe('client-upload');
    expect(result.book.remote).toBe('bookroom');
    expect(result.book.downloadedAt).toBeUndefined();
    expect(seenKeys).toHaveLength(2);
    expect(seenKeys[0]).toBe(seenKeys[1]);
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  test('resolves external BookRoom detailPath when directDownload is false (ARCH-004, SDK-WIRE-005)', async () => {
    h.isTauri = true;
    const realHash = '8'.repeat(32);

    h.extFetchMock.mockImplementation(async (url: string) => {
      if (url === 'https://ext.example.com/api/v1/books/fake-id-1') {
        return new Response(
          JSON.stringify({
            hash: 'fake-id-1',
            format: 'EPUB',
            size: 1024,
            title: '三体',
            authors: ['刘慈欣'],
            hasCover: false,
            filePath: '/api/v1/books/fake-id-1/resolved.epub',
            addedAt: '2026-01-01T00:00:00Z',
            updatedAt: '2026-01-01T00:00:00Z',
          }),
          { status: 200 },
        );
      }
      return new Response('not found', { status: 404 });
    });

    h.fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === 'https://main.example.com/api/v1/books/import') {
        const body = JSON.parse(init!.body as string) as Record<string, unknown>;
        expect(body['url']).toBe('https://ext.example.com/api/v1/books/fake-id-1/resolved.epub');
        return new Response(
          JSON.stringify({
            hash: realHash,
            format: 'EPUB',
            size: 1024,
            title: '三体',
            authors: ['刘慈欣'],
            hasCover: false,
            addedAt: '2026-01-01T00:00:00Z',
            updatedAt: '2026-01-01T00:00:00Z',
          }),
          { status: 201 },
        );
      }
      if (url.includes('/api/sync')) {
        return new Response(JSON.stringify({ books: [] }), { status: 200 });
      }
      return new Response('ok', { status: 200 });
    });

    const result = await importExternalCandidate({
      candidate: makeCandidate({
        filePath: undefined,
        detailPath: '/api/v1/books/fake-id-1',
        directDownload: false,
        hasCover: false,
        coverPath: undefined,
      }),
      appService: makeAppService(),
      envConfig: makeEnvConfig(),
      settings: baseSettings,
    });

    expect(result.via).toBe('server-import');
    expect(result.book.hash).toBe(realHash);
  });
});
