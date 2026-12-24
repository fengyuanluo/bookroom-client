import { isTauriAppPlatform } from '@/services/environment';
import { NativeFile } from '@/utils/file';
import { TXT_CONVERTER_VERSION } from '@/utils/txt';

const TXT_EPUB_CACHE_DIR = 'txt-epub-cache';
const CACHE_PREFIX = 'txt-epub-v';
const LRU_INDEX_FILENAME = 'lru-index.json';
export const MAX_TXT_EPUB_CACHE_BYTES = 256 * 1024 * 1024; // 256 MiB

let txtCacheTmpSeq = 0;
const makeTmpCacheFilename = (filename: string): string => {
  txtCacheTmpSeq += 1;
  const nonce =
    typeof globalThis.crypto?.randomUUID === 'function'
      ? globalThis.crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  return `${filename}.${nonce}-${txtCacheTmpSeq}.tmp`;
};

export interface CachedConvertedTxtEpub {
  file: File;
  nativeFilePath?: string;
  fromCache?: boolean;
}

export interface TxtEpubCacheStorage {
  read: (filename: string) => Promise<CachedConvertedTxtEpub | null>;
  write: (
    filename: string,
    epubFile: File,
    staleSuffix: string,
    currentName: string,
  ) => Promise<CachedConvertedTxtEpub | null>;
  remove?: (filename: string) => Promise<void>;
}

const sanitizeCacheKey = (bookHash: string): string => bookHash.replace(/[^a-zA-Z0-9_-]/g, '_');

export const buildTxtEpubCacheFilename = (
  bookHash: string,
  version: number = TXT_CONVERTER_VERSION,
  sourceSize?: number,
): string => {
  const safeHash = sanitizeCacheKey(bookHash);
  if (typeof sourceSize === 'number' && Number.isFinite(sourceSize) && sourceSize > 0) {
    return `${CACHE_PREFIX}${version}-s${Math.floor(sourceSize)}-${safeHash}.epub`;
  }
  return `${CACHE_PREFIX}${version}-${safeHash}.epub`;
};

const buildStalePrefix = (bookHash: string): string => `-${sanitizeCacheKey(bookHash)}.epub`;

const inflightConversions = new Map<string, Promise<CachedConvertedTxtEpub>>();
const pendingPersists = new Map<string, Promise<unknown>>();

const opfsAccessOrder = new Map<string, number>();
const tauriAccessOrder = new Map<string, number>();
let tauriLruLoaded = false;

const createOpfsStorage = (): TxtEpubCacheStorage | null => {
  if (typeof navigator === 'undefined' || !navigator.storage?.getDirectory) {
    return null;
  }
  const getCacheDir = async (create: boolean) => {
    const root = await navigator.storage.getDirectory();
    return root.getDirectoryHandle(TXT_EPUB_CACHE_DIR, { create });
  };
  const enforceOpfsCacheLimit = async (
    dir: FileSystemDirectoryHandle,
    keepFilename: string,
  ): Promise<void> => {
    const entriesFn = (
      dir as FileSystemDirectoryHandle & {
        keys?: () => AsyncIterable<string>;
      }
    ).keys?.();
    if (!entriesFn) return;
    const files: Array<{ name: string; size: number; lastUsed: number }> = [];
    let totalBytes = 0;
    for await (const name of entriesFn) {
      if (!name.startsWith(CACHE_PREFIX) || name.endsWith('.tmp')) continue;
      try {
        const handle = await dir.getFileHandle(name, { create: false });
        const f = await handle.getFile();
        totalBytes += f.size;
        files.push({
          name,
          size: f.size,
          lastUsed: opfsAccessOrder.get(name) ?? f.lastModified ?? 0,
        });
      } catch {}
    }
    if (totalBytes <= MAX_TXT_EPUB_CACHE_BYTES) return;
    files.sort((a, b) => a.lastUsed - b.lastUsed);
    for (const entry of files) {
      if (totalBytes <= MAX_TXT_EPUB_CACHE_BYTES) break;
      if (entry.name === keepFilename) continue;
      await dir.removeEntry(entry.name).catch(() => {});
      opfsAccessOrder.delete(entry.name);
      totalBytes -= entry.size;
    }
  };
  return {
    async read(filename) {
      try {
        const dir = await getCacheDir(false);
        const handle = await dir.getFileHandle(filename, { create: false });
        const file = await handle.getFile();
        if (!file || file.size <= 0) return null;
        opfsAccessOrder.set(filename, Date.now());
        return { file, fromCache: true };
      } catch {
        return null;
      }
    },
    async write(filename, epubFile, staleSuffix, currentName) {
      try {
        const dir = await getCacheDir(true);
        const tmpName = makeTmpCacheFilename(filename);
        const tmpHandle = await dir.getFileHandle(tmpName, { create: true });
        const writable = await tmpHandle.createWritable();
        try {
          await writable.write(epubFile);
          await writable.close();
        } catch (error) {
          await writable.abort?.().catch(() => {});
          await dir.removeEntry(tmpName).catch(() => {});
          throw error;
        }
        const tmpFile = await tmpHandle.getFile();
        if (tmpFile.size !== epubFile.size) {
          await dir.removeEntry(tmpName).catch(() => {});
          throw new Error('OPFS temp file size mismatch');
        }
        const move = (
          tmpHandle as FileSystemFileHandle & { move?: (name: string) => Promise<void> }
        ).move;
        if (typeof move === 'function') {
          await move.call(tmpHandle, filename);
        } else {
          // Avoid destructive overwrite when OPFS `move()` is unavailable:
          // if an intact cached file of the exact expected size already exists,
          // keep it in place; otherwise stream through OPFS swap-file writable
          // and never remove a pre-existing valid entry on copy failure.
          let existingSize = -1;
          try {
            const existingHandle = await dir.getFileHandle(filename, { create: false });
            const existingFile = await existingHandle.getFile();
            existingSize = existingFile.size;
          } catch {
            existingSize = -1;
          }
          if (existingSize === epubFile.size && existingSize > 0) {
            await dir.removeEntry(tmpName).catch(() => {});
          } else {
            const existedBefore = existingSize >= 0;
            const finalHandle = await dir.getFileHandle(filename, { create: true });
            const finalWritable = await finalHandle.createWritable();
            try {
              await tmpFile.stream().pipeTo(finalWritable);
            } catch (error) {
              await finalWritable.abort?.().catch(() => {});
              if (!existedBefore) {
                await dir.removeEntry(filename).catch(() => {});
              }
              await dir.removeEntry(tmpName).catch(() => {});
              throw error;
            }
            await dir.removeEntry(tmpName).catch(() => {});
          }
        }
        opfsAccessOrder.set(filename, Date.now());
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
              opfsAccessOrder.delete(name);
            }
          }
        }
        await enforceOpfsCacheLimit(dir, filename);
        const finalHandle = await dir.getFileHandle(filename, { create: false });
        const file = await finalHandle.getFile();
        return file.size > 0 ? { file, fromCache: true } : null;
      } catch {
        return null;
      }
    },
    async remove(filename) {
      try {
        const dir = await getCacheDir(false);
        await dir.removeEntry(filename).catch(() => {});
        opfsAccessOrder.delete(filename);
      } catch {}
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
  const loadTauriLruIndexOnce = async (
    dirPath: string,
    join: (...paths: string[]) => Promise<string>,
    fs: typeof import('@tauri-apps/plugin-fs'),
  ) => {
    if (tauriLruLoaded) return;
    tauriLruLoaded = true;
    try {
      const indexPath = await join(dirPath, LRU_INDEX_FILENAME);
      const bytes = await fs.readFile(indexPath);
      const parsed = JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object') {
        for (const [key, val] of Object.entries(parsed)) {
          if (typeof val === 'number' && Number.isFinite(val)) {
            const existing = tauriAccessOrder.get(key) ?? 0;
            if (val > existing) tauriAccessOrder.set(key, val);
          }
        }
      }
    } catch {}
  };

  const persistTauriLruIndex = async (
    dirPath: string,
    join: (...paths: string[]) => Promise<string>,
    fs: typeof import('@tauri-apps/plugin-fs'),
  ) => {
    try {
      const indexPath = await join(dirPath, LRU_INDEX_FILENAME);
      const tmpPath = await join(dirPath, makeTmpCacheFilename(LRU_INDEX_FILENAME));
      const payload = Object.fromEntries(tauriAccessOrder.entries());
      const encoded = new TextEncoder().encode(JSON.stringify(payload));
      await fs.writeFile(tmpPath, encoded);
      await fs.rename(tmpPath, indexPath);
    } catch {}
  };

  return {
    async read(filename) {
      try {
        const { dirPath, join, fs } = await getPaths();
        const filePath = await join(dirPath, filename);
        const st = await fs.stat(filePath).catch(() => null);
        if (!st || st.size <= 0) return null;
        await loadTauriLruIndexOnce(dirPath, join, fs);
        // Record read access in the persisted LRU index without rewriting multi-MB EPUB bodies.
        const touchLru = () => {
          tauriAccessOrder.set(filename, Date.now());
          void persistTauriLruIndex(dirPath, join, fs);
        };
        try {
          const nativeFile = await new NativeFile(
            filePath,
            filename,
            null,
            'application/epub+zip',
          ).open();
          if (nativeFile.size > 0) {
            touchLru();
            return { file: nativeFile, nativeFilePath: filePath, fromCache: true };
          }
        } catch {}
        const bytes = await fs.readFile(filePath);
        if (!bytes || bytes.byteLength <= 0) return null;
        const copy = new Uint8Array(bytes.byteLength);
        copy.set(bytes);
        const file = new File([copy], filename, { type: 'application/epub+zip' });
        touchLru();
        return { file, nativeFilePath: filePath, fromCache: true };
      } catch {
        return null;
      }
    },
    async write(filename, epubFile, staleSuffix, currentName) {
      try {
        const { dirPath, join, fs } = await getPaths();
        await fs.mkdir(dirPath, { recursive: true });
        await loadTauriLruIndexOnce(dirPath, join, fs);
        const filePath = await join(dirPath, filename);
        const tmpPath = await join(dirPath, makeTmpCacheFilename(filename));
        const bytes = new Uint8Array(await epubFile.arrayBuffer());
        try {
          await fs.writeFile(tmpPath, bytes);
          await fs.rename(tmpPath, filePath);
        } catch (error) {
          await fs.remove(tmpPath).catch(() => {});
          throw error;
        }
        tauriAccessOrder.set(filename, Date.now());
        const entries = await fs.readDir(dirPath).catch(() => []);
        const retained: Array<{ name: string; path: string; size: number; lastUsed: number }> = [];
        let totalBytes = 0;
        for (const entry of entries) {
          if (!entry.name || !entry.name.startsWith(CACHE_PREFIX) || entry.name.endsWith('.tmp')) {
            continue;
          }
          const entryPath = await join(dirPath, entry.name);
          if (entry.name.endsWith(staleSuffix) && entry.name !== currentName) {
            await fs.remove(entryPath).catch(() => {});
            tauriAccessOrder.delete(entry.name);
            continue;
          }
          const st = await fs.stat(entryPath).catch(() => null);
          if (!st) continue;
          totalBytes += st.size;
          const mtimeMs = st.mtime ? new Date(st.mtime).getTime() : 0;
          retained.push({
            name: entry.name,
            path: entryPath,
            size: st.size,
            lastUsed: Math.max(tauriAccessOrder.get(entry.name) ?? 0, mtimeMs),
          });
        }
        if (totalBytes > MAX_TXT_EPUB_CACHE_BYTES) {
          retained.sort((a, b) => a.lastUsed - b.lastUsed);
          for (const item of retained) {
            if (totalBytes <= MAX_TXT_EPUB_CACHE_BYTES) break;
            if (item.name === currentName) continue;
            await fs.remove(item.path).catch(() => {});
            tauriAccessOrder.delete(item.name);
            totalBytes -= item.size;
          }
        }
        void persistTauriLruIndex(dirPath, join, fs);
        return { file: epubFile, nativeFilePath: filePath, fromCache: true };
      } catch {
        return null;
      }
    },
    async remove(filename) {
      try {
        const { dirPath, join, fs } = await getPaths();
        const filePath = await join(dirPath, filename);
        await fs.remove(filePath).catch(() => {});
        tauriAccessOrder.delete(filename);
        void persistTauriLruIndex(dirPath, join, fs);
      } catch {}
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
  sourceSize?: number,
): Promise<CachedConvertedTxtEpub | null> => {
  if (!bookHash || !storage) return null;
  const filename = buildTxtEpubCacheFilename(bookHash, version, sourceSize);
  const inflightPersist = pendingPersists.get(filename);
  if (inflightPersist) {
    await inflightPersist.catch(() => null);
  }
  return storage.read(filename);
};

export const deleteCachedConvertedTxtEpub = async (
  bookHash: string,
  version: number = TXT_CONVERTER_VERSION,
  storage: TxtEpubCacheStorage | null = resolveDefaultStorage(),
  sourceSize?: number,
): Promise<void> => {
  if (!bookHash || !storage?.remove) return;
  const filename = buildTxtEpubCacheFilename(bookHash, version, sourceSize);
  await storage.remove(filename).catch(() => {});
};

export const storeConvertedTxtEpub = async (
  bookHash: string,
  epubFile: File,
  version: number = TXT_CONVERTER_VERSION,
  storage: TxtEpubCacheStorage | null = resolveDefaultStorage(),
  sourceSize?: number,
): Promise<CachedConvertedTxtEpub | null> => {
  if (!bookHash || !storage || epubFile.size <= 0) return null;
  const filename = buildTxtEpubCacheFilename(bookHash, version, sourceSize);
  const writePromise = storage.write(filename, epubFile, buildStalePrefix(bookHash), filename);
  pendingPersists.set(filename, writePromise);
  try {
    return await writePromise;
  } finally {
    if (pendingPersists.get(filename) === writePromise) {
      pendingPersists.delete(filename);
    }
  }
};

/**
 * Resolve a converted EPUB for `(bookHash, version[, sourceSize])` from OPFS / Tauri AppCache,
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
    sourceSize?: number;
  },
): Promise<CachedConvertedTxtEpub> => {
  const version = options?.version ?? TXT_CONVERTER_VERSION;
  const sourceSize = options?.sourceSize;
  const storage = options?.storage !== undefined ? options.storage : resolveDefaultStorage();
  if (!bookHash || !storage) {
    return { file: await convertFn() };
  }

  const inflightKey = `${version}:${sourceSize ?? ''}:${bookHash}`;
  const existing = inflightConversions.get(inflightKey);
  if (existing) return existing;

  const task = (async (): Promise<CachedConvertedTxtEpub> => {
    const cached = await getCachedConvertedTxtEpub(bookHash, version, storage, sourceSize).catch(
      () => null,
    );
    if (cached) {
      return cached;
    }
    const epubFile = await convertFn();
    const persistPromise = storeConvertedTxtEpub(
      bookHash,
      epubFile,
      version,
      storage,
      sourceSize,
    ).catch(() => null);
    if (options?.awaitPersist) {
      const persisted = await persistPromise;
      return persisted ?? { file: epubFile, fromCache: false };
    }
    return { file: epubFile, fromCache: false };
  })().finally(() => {
    const filename = buildTxtEpubCacheFilename(bookHash, version, sourceSize);
    const activePersist = pendingPersists.get(filename);
    if (activePersist) {
      void activePersist
        .catch(() => null)
        .finally(() => {
          if (inflightConversions.get(inflightKey) === task) {
            inflightConversions.delete(inflightKey);
          }
        });
      return;
    }
    if (inflightConversions.get(inflightKey) === task) {
      inflightConversions.delete(inflightKey);
    }
  });

  inflightConversions.set(inflightKey, task);
  return task;
};
