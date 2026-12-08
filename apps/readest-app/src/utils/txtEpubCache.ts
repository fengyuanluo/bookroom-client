import { isTauriAppPlatform } from '@/services/environment';
import { TXT_CONVERTER_VERSION } from '@/utils/txt';

const TXT_EPUB_CACHE_DIR = 'txt-epub-cache';
const CACHE_PREFIX = 'txt-epub-v';

export interface CachedConvertedTxtEpub {
  file: File;
  nativeFilePath?: string;
}

export interface TxtEpubCacheStorage {
  read: (filename: string) => Promise<CachedConvertedTxtEpub | null>;
  write: (
    filename: string,
    epubFile: File,
    stalePrefix: string,
    currentName: string,
  ) => Promise<CachedConvertedTxtEpub | null>;
}

const sanitizeCacheKey = (bookHash: string): string => bookHash.replace(/[^a-zA-Z0-9_-]/g, '_');

export const buildTxtEpubCacheFilename = (
  bookHash: string,
  version: number = TXT_CONVERTER_VERSION,
): string => `${CACHE_PREFIX}${version}-${sanitizeCacheKey(bookHash)}.epub`;

const buildStalePrefix = (bookHash: string): string => `-${sanitizeCacheKey(bookHash)}.epub`;

const inflightConversions = new Map<string, Promise<CachedConvertedTxtEpub>>();

const createOpfsStorage = (): TxtEpubCacheStorage | null => {
  if (typeof navigator === 'undefined' || !navigator.storage?.getDirectory) {
    return null;
  }
  const getCacheDir = async (create: boolean) => {
    const root = await navigator.storage.getDirectory();
    return root.getDirectoryHandle(TXT_EPUB_CACHE_DIR, { create });
  };
  return {
    async read(filename) {
      try {
        const dir = await getCacheDir(false);
        const handle = await dir.getFileHandle(filename, { create: false });
        const file = await handle.getFile();
        if (!file || file.size <= 0) return null;
        return { file };
      } catch {
        return null;
      }
    },
    async write(filename, epubFile, staleSuffix, currentName) {
      try {
        const dir = await getCacheDir(true);
        const tmpName = `${filename}.tmp`;
        const tmpHandle = await dir.getFileHandle(tmpName, { create: true });
        const writable = await tmpHandle.createWritable();
        try {
          await writable.write(epubFile);
          await writable.close();
        } catch (error) {
          await writable.abort?.().catch(() => {});
          throw error;
        }
        // OPFS lacks atomic rename in older engines; write final handle directly if move is absent
        const move = (
          tmpHandle as FileSystemFileHandle & { move?: (name: string) => Promise<void> }
        ).move;
        if (typeof move === 'function') {
          await move.call(tmpHandle, filename);
        } else {
          const finalHandle = await dir.getFileHandle(filename, { create: true });
          const finalWritable = await finalHandle.createWritable();
          try {
            await finalWritable.write(epubFile);
            await finalWritable.close();
          } catch (error) {
            await finalWritable.abort?.().catch(() => {});
            throw error;
          }
          await dir.removeEntry(tmpName).catch(() => {});
        }
        // Best-effort stale version pruning for this bookHash
        const entries = (
          dir as FileSystemDirectoryHandle & {
            keys?: () => AsyncIterable<string>;
          }
        ).keys?.();
        if (entries) {
          for await (const name of entries) {
            if (
              name.startsWith(CACHE_PREFIX) &&
              name.endsWith(staleSuffix) &&
              name !== currentName
            ) {
              await dir.removeEntry(name).catch(() => {});
            }
          }
        }
        const finalHandle = await dir.getFileHandle(filename, { create: false });
        const file = await finalHandle.getFile();
        return file.size > 0 ? { file } : null;
      } catch {
        return null;
      }
    },
  };
};

const createTauriStorage = (): TxtEpubCacheStorage | null => {
  if (!isTauriAppPlatform()) {
    return null;
  }
  const getPaths = async () => {
    const [{ appCacheDir, join }, fs] = await Promise.all([
      import('@tauri-apps/api/path'),
      import('@tauri-apps/plugin-fs'),
    ]);
    const cacheRoot = await appCacheDir();
    const dirPath = await join(cacheRoot, TXT_EPUB_CACHE_DIR);
    return { dirPath, join, fs };
  };
  return {
    async read(filename) {
      try {
        const { dirPath, join, fs } = await getPaths();
        const filePath = await join(dirPath, filename);
        if (!(await fs.exists(filePath))) return null;
        const bytes = await fs.readFile(filePath);
        if (!bytes || bytes.byteLength <= 0) return null;
        const copy = new Uint8Array(bytes.byteLength);
        copy.set(bytes);
        const file = new File([copy], filename, { type: 'application/epub+zip' });
        return { file, nativeFilePath: filePath };
      } catch {
        return null;
      }
    },
    async write(filename, epubFile, staleSuffix, currentName) {
      try {
        const { dirPath, join, fs } = await getPaths();
        await fs.mkdir(dirPath, { recursive: true });
        const filePath = await join(dirPath, filename);
        const tmpPath = await join(dirPath, `${filename}.tmp`);
        const bytes = new Uint8Array(await epubFile.arrayBuffer());
        await fs.writeFile(tmpPath, bytes);
        await fs.rename(tmpPath, filePath);
        const entries = await fs.readDir(dirPath).catch(() => []);
        for (const entry of entries) {
          if (
            entry.name &&
            entry.name.startsWith(CACHE_PREFIX) &&
            entry.name.endsWith(staleSuffix) &&
            entry.name !== currentName
          ) {
            const stalePath = await join(dirPath, entry.name);
            await fs.remove(stalePath).catch(() => {});
          }
        }
        return { file: epubFile, nativeFilePath: filePath };
      } catch {
        return null;
      }
    },
  };
};

const resolveDefaultStorage = (): TxtEpubCacheStorage | null => {
  if (isTauriAppPlatform()) {
    return createTauriStorage();
  }
  return createOpfsStorage();
};

export const getCachedConvertedTxtEpub = async (
  bookHash: string,
  version: number = TXT_CONVERTER_VERSION,
  storage: TxtEpubCacheStorage | null = resolveDefaultStorage(),
): Promise<CachedConvertedTxtEpub | null> => {
  if (!bookHash || !storage) return null;
  const filename = buildTxtEpubCacheFilename(bookHash, version);
  return storage.read(filename);
};

export const storeConvertedTxtEpub = async (
  bookHash: string,
  epubFile: File,
  version: number = TXT_CONVERTER_VERSION,
  storage: TxtEpubCacheStorage | null = resolveDefaultStorage(),
): Promise<CachedConvertedTxtEpub | null> => {
  if (!bookHash || !storage || epubFile.size <= 0) return null;
  const filename = buildTxtEpubCacheFilename(bookHash, version);
  return storage.write(filename, epubFile, buildStalePrefix(bookHash), filename);
};

/**
 * Resolve a converted EPUB for `(bookHash, version)` from OPFS / Tauri AppCache,
 * converting on miss and persisting in-place so repeat opens and searches skip
 * re-converting the TXT and on Tauri immediately hit `tryNativePrefetchEpub`.
 */
export const getOrConvertTxtToEpub = async (
  bookHash: string | undefined,
  convertFn: () => Promise<File>,
  options?: {
    version?: number;
    storage?: TxtEpubCacheStorage | null;
    awaitPersist?: boolean;
  },
): Promise<CachedConvertedTxtEpub> => {
  const version = options?.version ?? TXT_CONVERTER_VERSION;
  const storage = options?.storage !== undefined ? options.storage : resolveDefaultStorage();
  if (!bookHash || !storage) {
    return { file: await convertFn() };
  }

  const inflightKey = `${version}:${bookHash}`;
  const existing = inflightConversions.get(inflightKey);
  if (existing) return existing;

  const task = (async (): Promise<CachedConvertedTxtEpub> => {
    const cached = await getCachedConvertedTxtEpub(bookHash, version, storage).catch(() => null);
    if (cached) {
      return cached;
    }
    const epubFile = await convertFn();
    if (options?.awaitPersist) {
      const persisted = await storeConvertedTxtEpub(bookHash, epubFile, version, storage).catch(
        () => null,
      );
      return persisted ?? { file: epubFile };
    }
    void storeConvertedTxtEpub(bookHash, epubFile, version, storage).catch(() => {});
    return { file: epubFile };
  })().finally(() => {
    if (inflightConversions.get(inflightKey) === task) {
      inflightConversions.delete(inflightKey);
    }
  });

  inflightConversions.set(inflightKey, task);
  return task;
};
