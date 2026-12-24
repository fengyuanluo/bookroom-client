// @vitest-environment happy-dom
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BookRoomApiError,
  fetchServerShelfList,
  listLibraryBooks,
  listServerTags,
  renameServerShelf,
  searchLibraryBooks,
  serverBookToBook,
  setServerBookState,
  setServerShelfVisibility,
  type ServerBook,
} from '@/services/bookroom/api';
import { createCoverQueue } from '@/services/bookroom/coverQueue';
import { friendlyCodeMessage, friendlyErrorMessage } from '@/services/bookroom/friendlyError';
import { WebStreamDownloadError } from '@/services/webAppService';
import { getOrConvertTxtToEpub } from '@/utils/txtEpubCache';

const t = (key: string) => key;

vi.mock('@/services/environment', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/environment')>();
  return {
    ...actual,
    getBaseUrl: () => 'https://br.example',
    isTauriAppPlatform: () => false,
  };
});

vi.mock('@/services/bookroom/session', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/bookroom/session')>();
  return {
    ...actual,
    getValidAccessToken: vi.fn(async () => 'tok-1'),
    refreshSession: vi.fn(async () => false),
    getSession: vi.fn(() => ({
      accessToken: 'tok-1',
      refreshToken: 'rt-1',
      expiresAt: Date.now() + 3600_000,
      user: { id: 'u1', username: 'alice', isAdmin: false, createdAt: '2026-01-01T00:00:00Z' },
    })),
    onAccountReset: vi.fn(() => () => {}),
  };
});

describe('Slice A regressions: API contract, errors, coverQueue, txtEpubCache & script', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('[C1-11] coverQueue removes abort listeners on clearPending() and aborted dequeue', async () => {
    const queue = createCoverQueue(1);
    let releaseActive!: () => void;
    const active = queue.enqueue('s1', undefined, async () => {
      await new Promise<void>((resolve) => {
        releaseActive = resolve;
      });
      return 'done';
    });

    const c1 = new AbortController();
    const removeSpy1 = vi.spyOn(c1.signal, 'removeEventListener');
    const pending1 = queue.enqueue('s1', c1.signal, async () => 'p1');

    queue.clearPending();
    await expect(pending1).rejects.toMatchObject({ name: 'AbortError' });
    expect(removeSpy1).toHaveBeenCalledWith('abort', expect.any(Function));

    // Also verify dequeueing an item whose signal became aborted cleans up listener
    const fakeListeners: Array<() => void> = [];
    const fakeSignal = {
      aborted: false,
      addEventListener: vi.fn((_ev: string, fn: () => void) => fakeListeners.push(fn)),
      removeEventListener: vi.fn(),
    } as unknown as AbortSignal;
    const pending2 = queue.enqueue('s1', fakeSignal, async () => 'p2');
    (fakeSignal as unknown as { aborted: boolean }).aborted = true;
    releaseActive();
    await active;
    await expect(pending2).rejects.toMatchObject({ name: 'AbortError' });
    expect(fakeSignal.removeEventListener).toHaveBeenCalledWith('abort', expect.any(Function));
  });

  it('[C1-12] txtEpubCache OPFS uses unique random .tmp names and preserves existing file on copy failure', async () => {
    const files = new Map<string, Uint8Array>([
      ['txt-epub-v1-h-keep.epub', new Uint8Array([10, 20, 30, 40])],
    ]);
    const openedTmpNames: string[] = [];
    let failFinalCopy = false;

    const makeHandle = (name: string) => ({
      kind: 'file' as const,
      name,
      createWritable: async () => {
        const chunks: Uint8Array[] = [];
        return Object.assign(
          new WritableStream<Uint8Array>({
            write(chunk) {
              if (failFinalCopy && name === 'txt-epub-v1-h-keep.epub') {
                throw new Error('disk full');
              }
              chunks.push(new Uint8Array(chunk));
            },
            close() {
              const total = chunks.reduce((a, b) => a + b.byteLength, 0);
              const out = new Uint8Array(total);
              let offset = 0;
              for (const c of chunks) {
                out.set(c, offset);
                offset += c.byteLength;
              }
              files.set(name, out);
            },
          }),
          {
            write: async (data: Blob | Uint8Array) => {
              const buf =
                data instanceof Uint8Array ? data : new Uint8Array(await data.arrayBuffer());
              chunks.push(buf);
            },
            close: async () => {
              const total = chunks.reduce((a, b) => a + b.byteLength, 0);
              const out = new Uint8Array(total);
              let offset = 0;
              for (const c of chunks) {
                out.set(c, offset);
                offset += c.byteLength;
              }
              files.set(name, out);
            },
            abort: async () => {},
          },
        );
      },
      getFile: async () => new File([(files.get(name) ?? new Uint8Array()) as BlobPart], name),
    });

    const dirHandle = {
      kind: 'directory' as const,
      getDirectoryHandle: async () => dirHandle,
      getFileHandle: async (name: string, opts?: { create?: boolean }) => {
        if (name.endsWith('.tmp')) openedTmpNames.push(name);
        if (!opts?.create && !files.has(name)) {
          throw new DOMException('Not found', 'NotFoundError');
        }
        return makeHandle(name);
      },
      removeEntry: async (name: string) => {
        files.delete(name);
      },
      keys: async function* () {
        for (const k of files.keys()) yield k;
      },
    };

    Object.defineProperty(navigator, 'storage', {
      value: { getDirectory: async () => dirHandle },
      configurable: true,
    });

    // Two writes for different keys must produce unique .tmp names (never bare `${filename}.tmp`)
    await getOrConvertTxtToEpub(
      'h-a',
      async () => new File(['abc'], 'a.epub', { type: 'application/epub+zip' }),
      { version: 1, awaitPersist: true },
    );
    await getOrConvertTxtToEpub(
      'h-b',
      async () => new File(['def'], 'b.epub', { type: 'application/epub+zip' }),
      { version: 1, awaitPersist: true },
    );
    expect(openedTmpNames).toHaveLength(2);
    expect(openedTmpNames[0]).not.toBe('txt-epub-v1-h-a.epub.tmp');
    expect(new Set(openedTmpNames).size).toBe(2);

    // If fallback copy into an existing filename fails (when move() is absent), existing file must survive
    failFinalCopy = true;
    const { storeConvertedTxtEpub } = await import('@/utils/txtEpubCache');
    await storeConvertedTxtEpub(
      'h-keep',
      new File(['different-len-payload'], 'k.epub', { type: 'application/epub+zip' }),
      1,
    );
    expect(files.get('txt-epub-v1-h-keep.epub')).toEqual(new Uint8Array([10, 20, 30, 40]));
  });

  it('[C1-13 / E2-04 / E2-06] listLibraryBooks forwards status/workType/relevance, renameServerShelf posts atomically, and serverBookToBook guards null authors', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ items: [], total: 0 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ moved: 3 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            status: 413,
            code: 'too_large',
            detail: 'Shelf path exceeds 512 bytes',
          }),
          { status: 413, headers: { 'Content-Type': 'application/problem+json' } },
        ),
      );
    vi.stubGlobal('fetch', fetchMock);

    await listLibraryBooks({
      q: 'dune',
      status: 'reading',
      workType: 'published',
      sort: 'relevance',
    });
    const listUrl = String(fetchMock.mock.calls[0]![0]);
    expect(listUrl).toContain('status=reading');
    expect(listUrl).toContain('workType=published');
    expect(listUrl).toContain('sort=relevance');

    const renamed = await renameServerShelf('Old/Shelf', 'New/Shelf');
    expect(renamed).toEqual({ moved: 3 });
    const [renameUrl, renameInit] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(renameUrl).toBe('https://br.example/api/v1/shelves/rename');
    expect(renameInit.method).toBe('POST');
    expect(JSON.parse(String(renameInit.body))).toEqual({ from: 'Old/Shelf', to: 'New/Shelf' });

    await expect(renameServerShelf('A', 'B'.repeat(600))).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof BookRoomApiError &&
        err.status === 413 &&
        err.code === 'too_large' &&
        friendlyErrorMessage(t, err) === 'File or request is too large',
    );

    // E2-06: null/undefined authors must not crash serverBookToBook
    const book = serverBookToBook({
      hash: 'h-no-author',
      format: 'EPUB',
      title: 'Authorless',
      authors: undefined as unknown as string[],
      hasCover: false,
      addedAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
      size: 100,
    } as ServerBook);
    expect(book.author).toBe('');
  });

  it('[E2-02 / E2-03] covers all 31 contract.gen ProblemCodes, hyphenated codes, SSE codes, status fallbacks, and narrows TypeError', () => {
    const contractPath = path.resolve(process.cwd(), 'src/services/bookroom/contract.gen.ts');
    const content = fs.readFileSync(contractPath, 'utf8');
    const match = content.match(/ProblemCode:\s*([^;]+);/);
    expect(match).not.toBeNull();
    const codes = Array.from(match![1]!.matchAll(/"([a-z0-9_]+)"/g)).map((m) => m[1]!);
    expect(codes.length).toBe(31);

    for (const code of codes) {
      expect(friendlyCodeMessage(t, code), `unmapped ProblemCode: ${code}`).not.toBe(
        'Operation failed',
      );
    }

    // Hyphenated apperr slugs and SSE-specific error codes
    expect(friendlyCodeMessage(t, 'bad-request')).toBe('Invalid content');
    expect(friendlyCodeMessage(t, 'too-large')).toBe('File or request is too large');
    expect(friendlyCodeMessage(t, 'ssrf-blocked')).toBe('Website unavailable');
    expect(friendlyCodeMessage(t, 'incomplete_stream', 502)).toBe(
      'Connection interrupted, please try again',
    );
    expect(friendlyCodeMessage(t, 'search_error', 502)).toBe('Search failed, please try again');
    expect(friendlyCodeMessage(t, 'import_error', 502)).toBe('Import failed, please try again');
    expect(friendlyCodeMessage(t, 'check_error', 502)).toBe(
      'Source check failed, please try again',
    );

    // Status fallbacks
    expect(friendlyCodeMessage(t, undefined, 409)).toBe('Conflict with current state');
    expect(friendlyCodeMessage(t, undefined, 413)).toBe('File or request is too large');
    expect(friendlyCodeMessage(t, undefined, 500)).toBe('Server error, please try again later');
    expect(friendlyCodeMessage(t, undefined, 501)).toBe('Feature not supported by server');

    // Narrow TypeError handling
    expect(friendlyErrorMessage(t, new TypeError('Cannot read properties of undefined'))).toBe(
      'Operation failed',
    );
    expect(friendlyErrorMessage(t, new TypeError('Failed to fetch'))).toBe('Network error');
    expect(friendlyErrorMessage(t, new TypeError('Load failed'))).toBe('Network error');

    // BookRoomApiError recognition + WebStreamDownloadError typing
    expect(friendlyErrorMessage(t, new BookRoomApiError('Conflict', 409, 'conflict'))).toBe(
      'Conflict with current state',
    );
    expect(new WebStreamDownloadError('Forbidden', 403).status).toBe(403);
  });

  it('[E2-04] all 6 REST methods throw BookRoomApiError with status and code', async () => {
    const calls: Array<() => Promise<unknown>> = [
      () => listLibraryBooks(),
      () => fetchServerShelfList(),
      () => setServerShelfVisibility('a', true),
      () => listServerTags(),
      () => setServerBookState('h1', { shelf: 'a' }),
      () => searchLibraryBooks('q'),
    ];
    for (const fn of calls) {
      vi.stubGlobal(
        'fetch',
        vi.fn(
          async () =>
            new Response(
              JSON.stringify({ status: 409, code: 'conflict', detail: 'State conflict' }),
              { status: 409, headers: { 'Content-Type': 'application/problem+json' } },
            ),
        ),
      );
      await expect(fn()).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof BookRoomApiError && err.status === 409 && err.code === 'conflict',
      );
    }
  });

  it('[E2-05] generate-bookroom-contract.mjs searches both ../bookroom and ../BookRoom and prefers local binary', () => {
    const scriptPath = path.resolve(process.cwd(), 'scripts/generate-bookroom-contract.mjs');
    const src = fs.readFileSync(scriptPath, 'utf8');
    expect(src).toContain('../bookroom/api/openapi.yaml');
    expect(src).toContain('../BookRoom/api/openapi.yaml');
    expect(src).toContain('node_modules/.bin');
  });
});
