import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildTxtEpubCacheFilename,
  getOrConvertTxtToEpub,
  type CachedConvertedTxtEpub,
  type TxtEpubCacheStorage,
} from '@/utils/txtEpubCache';

const createMemoryStorage = (): TxtEpubCacheStorage & {
  entries: Map<string, CachedConvertedTxtEpub>;
} => {
  const entries = new Map<string, CachedConvertedTxtEpub>();
  return {
    entries,
    async read(filename) {
      return entries.get(filename) ?? null;
    },
    async write(filename, epubFile, staleSuffix, currentName) {
      for (const existing of [...entries.keys()]) {
        if (
          existing.startsWith('txt-epub-v') &&
          existing.endsWith(staleSuffix) &&
          existing !== currentName
        ) {
          entries.delete(existing);
        }
      }
      const entry = {
        file: epubFile,
        nativeFilePath: `/cache/txt-epub-cache/${filename}`,
      };
      entries.set(filename, entry);
      return entry;
    },
  };
};

describe('TXT -> EPUB persistent cache (A3 Stage 1)', () => {
  let storage: ReturnType<typeof createMemoryStorage>;

  beforeEach(() => {
    storage = createMemoryStorage();
  });

  it('converts once on miss, caches by (bookHash, TXT_CONVERTER_VERSION), and returns nativeFilePath on hit', async () => {
    const convertFn = vi.fn(
      async () => new File(['epub-bytes'], 'converted.epub', { type: 'application/epub+zip' }),
    );

    const first = await getOrConvertTxtToEpub('hash-123', convertFn, {
      version: 1,
      storage,
      awaitPersist: true,
    });
    expect(convertFn).toHaveBeenCalledTimes(1);
    expect(first.nativeFilePath).toBe('/cache/txt-epub-cache/txt-epub-v1-hash-123.epub');

    const second = await getOrConvertTxtToEpub('hash-123', convertFn, {
      version: 1,
      storage,
    });
    expect(convertFn).toHaveBeenCalledTimes(1);
    expect(second.file.size).toBe(first.file.size);
    expect(second.nativeFilePath).toBe('/cache/txt-epub-cache/txt-epub-v1-hash-123.epub');
  });

  it('invalidates cached EPUB and prunes prior version when TXT_CONVERTER_VERSION increments', async () => {
    const convertV1 = vi.fn(
      async () => new File(['v1-epub'], 'v1.epub', { type: 'application/epub+zip' }),
    );
    const convertV2 = vi.fn(
      async () => new File(['v2-epub-updated'], 'v2.epub', { type: 'application/epub+zip' }),
    );

    await getOrConvertTxtToEpub('hash-ver', convertV1, {
      version: 1,
      storage,
      awaitPersist: true,
    });
    expect(storage.entries.has(buildTxtEpubCacheFilename('hash-ver', 1))).toBe(true);

    const upgraded = await getOrConvertTxtToEpub('hash-ver', convertV2, {
      version: 2,
      storage,
      awaitPersist: true,
    });
    expect(convertV2).toHaveBeenCalledTimes(1);
    expect(upgraded.file.size).toBe('v2-epub-updated'.length);
    expect(storage.entries.has(buildTxtEpubCacheFilename('hash-ver', 1))).toBe(false);
    expect(storage.entries.has(buildTxtEpubCacheFilename('hash-ver', 2))).toBe(true);
  });

  it('isolates cache keys by sourceSize when provided and keeps concurrent persist safe', async () => {
    expect(buildTxtEpubCacheFilename('h1', 1, 1024)).toBe('txt-epub-v1-s1024-h1.epub');
    expect(buildTxtEpubCacheFilename('h1', 1)).toBe('txt-epub-v1-h1.epub');

    let resolveWrite!: (v: CachedConvertedTxtEpub | null) => void;
    const delayedStorage: TxtEpubCacheStorage = {
      read: vi.fn(async () => null),
      write: vi.fn(
        () =>
          new Promise<CachedConvertedTxtEpub | null>((resolve) => {
            resolveWrite = resolve;
          }),
      ),
    };
    const convertFn = vi.fn(
      async () => new File(['bytes'], 'out.epub', { type: 'application/epub+zip' }),
    );
    const p1 = getOrConvertTxtToEpub('h-conc', convertFn, {
      version: 1,
      storage: delayedStorage,
      sourceSize: 2048,
      awaitPersist: false,
    });
    const p2 = getOrConvertTxtToEpub('h-conc', convertFn, {
      version: 1,
      storage: delayedStorage,
      sourceSize: 2048,
      awaitPersist: false,
    });

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(convertFn).toHaveBeenCalledTimes(1);
    expect(r1.file).toBe(r2.file);
    resolveWrite?.({ file: r1.file, fromCache: true });
  });
});
