import { FileSystem, BaseDir, AppPlatform, ResolvedPath, FileItem } from '@/types/system';
import { DatabaseOpts, DatabaseService } from '@/types/database';
import type { Book } from '@/types/book';
import { SchemaType } from '@/services/database/migrate';
import { getOSPlatform, isValidURL } from '@/utils/misc';
import { isSafariBrowser } from '@/utils/ua';
import { getPathFilename, getURLFilename } from '@/utils/path';
import { RemoteFile } from '@/utils/file';
import { detectViewTransitionGroup, detectViewTransitionsAPI } from '@/utils/viewTransition';
import { isPWA } from './environment';
import { openBookExport } from './bookService';
import { BaseAppService, type SaveFileOptions } from './appService';
import {
  DATA_SUBDIR,
  LOCAL_BOOKS_SUBDIR,
  LOCAL_DICTIONARIES_SUBDIR,
  LOCAL_FONTS_SUBDIR,
  LOCAL_IMAGES_SUBDIR,
} from './constants';

const basePrefix = async () => '';

const resolvePath = (path: string, base: BaseDir): ResolvedPath => {
  switch (base) {
    case 'Data':
      return { baseDir: 0, basePrefix, fp: `${DATA_SUBDIR}/${path}`, base };
    case 'Books':
      return { baseDir: 0, basePrefix, fp: `${LOCAL_BOOKS_SUBDIR}/${path}`, base };
    case 'Fonts':
      return { baseDir: 0, basePrefix, fp: `${LOCAL_FONTS_SUBDIR}/${path}`, base };
    case 'Images':
      return { baseDir: 0, basePrefix, fp: `${LOCAL_IMAGES_SUBDIR}/${path}`, base };
    case 'Dictionaries':
      return { baseDir: 0, basePrefix, fp: `${LOCAL_DICTIONARIES_SUBDIR}/${path}`, base };
    case 'None':
      return { baseDir: 0, basePrefix, fp: path, base };
    default:
      return { baseDir: 0, basePrefix, fp: `${base}/${path}`, base };
  }
};

const dbName = 'AppFileSystem';
const dbVersion = 1;
const OPFS_ROOT_DIR = 'readest-fs';

interface OpfsFileRef {
  __opfs: true;
  size: number;
}

const isOpfsRef = (value: unknown): value is OpfsFileRef =>
  Boolean(value && typeof value === 'object' && (value as OpfsFileRef).__opfs === true);

const supportsOpfsWritable = (): boolean =>
  typeof navigator !== 'undefined' &&
  typeof navigator.storage?.getDirectory === 'function' &&
  typeof FileSystemFileHandle !== 'undefined' &&
  typeof FileSystemFileHandle.prototype?.createWritable === 'function';

const normalizeOpfsPathSegments = (fp: string): string[] =>
  fp
    .split('/')
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && s !== '.' && s !== '..');

async function getOpfsFileHandle(
  fp: string,
  create: boolean,
): Promise<FileSystemFileHandle | null> {
  if (typeof navigator === 'undefined' || typeof navigator.storage?.getDirectory !== 'function') {
    return null;
  }
  const parts = normalizeOpfsPathSegments(fp);
  if (parts.length === 0) return null;
  try {
    const root = await navigator.storage.getDirectory();
    let dir = await root.getDirectoryHandle(OPFS_ROOT_DIR, { create });
    for (let i = 0; i < parts.length - 1; i++) {
      dir = await dir.getDirectoryHandle(parts[i]!, { create });
    }
    return await dir.getFileHandle(parts[parts.length - 1]!, { create });
  } catch {
    return null;
  }
}

async function readOpfsFile(fp: string): Promise<File | null> {
  const handle = await getOpfsFileHandle(fp, false);
  if (!handle) return null;
  try {
    return await handle.getFile();
  } catch {
    return null;
  }
}

async function removeOpfsEntry(fp: string, recursive = false): Promise<void> {
  if (typeof navigator === 'undefined' || typeof navigator.storage?.getDirectory !== 'function') {
    return;
  }
  const parts = normalizeOpfsPathSegments(fp);
  if (parts.length === 0) return;
  try {
    const root = await navigator.storage.getDirectory();
    let dir = await root.getDirectoryHandle(OPFS_ROOT_DIR, { create: false });
    for (let i = 0; i < parts.length - 1; i++) {
      dir = await dir.getDirectoryHandle(parts[i]!, { create: false });
    }
    await dir.removeEntry(parts[parts.length - 1]!, { recursive });
  } catch {}
}

export class WebStreamDownloadError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = 'WebStreamDownloadError';
  }
}

let webStreamTempSeq = 0;

const createTempPartSuffix = (): string => {
  webStreamTempSeq += 1;
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return `${globalThis.crypto.randomUUID()}-${webStreamTempSeq}`;
  }
  return `${Date.now()}-${webStreamTempSeq}-${Math.random().toString(36).slice(2, 10)}`;
};

/**
 * Stream a Web download straight into OPFS chunk-by-chunk (bypassing giant JS
 * Blob / ArrayBuffer buffering), committing an `{ __opfs: true, size }` index
 * record in IndexedDB only once the stream has completed intact. Returns null
 * when OPFS streaming writes are unavailable so caller falls back to `webDownload`.
 */
export async function writeWebStreamToFile(
  downloadUrl: string,
  fp: string,
  onProgress?: (progress: { progress: number; total: number; transferSpeed: number }) => void,
  headers?: Record<string, string>,
  signal?: AbortSignal,
): Promise<{ headers: Record<string, string> } | null> {
  if (!supportsOpfsWritable()) return null;
  if (signal?.aborted) {
    const err = new Error('Aborted');
    err.name = 'AbortError';
    throw err;
  }

  let response: Response;
  try {
    response = await fetch(downloadUrl, {
      method: 'GET',
      headers: headers ? headers : undefined,
      cache: 'no-store',
      signal,
    });
  } catch (err) {
    throw err;
  }
  if (!response.ok) {
    if (response.status === 401) {
      throw new WebStreamDownloadError('Unauthorized access', 401);
    }
    if (response.status === 403) {
      throw new WebStreamDownloadError('Forbidden', 403);
    }
    throw new WebStreamDownloadError(`File download failed (${response.status})`, response.status);
  }
  if (!response.body) return null;

  const responseHeaders = Object.fromEntries(response.headers.entries());
  const contentEncoding = (response.headers.get('Content-Encoding') || '').trim().toLowerCase();
  const isCompressed = Boolean(contentEncoding && contentEncoding !== 'identity');
  const contentLength =
    response.headers.get('Content-Length') || response.headers.get('X-Content-Length');
  const parsedLength = parseInt(contentLength || '0', 10);
  const totalSize = Number.isFinite(parsedLength) && parsedLength > 0 ? parsedLength : 0;

  let writable: FileSystemWritableFileStream;
  const tmpFp = `${fp}.part-${createTempPartSuffix()}`;
  const tmpHandle = await getOpfsFileHandle(tmpFp, true);
  if (!tmpHandle) return null;
  try {
    writable = await tmpHandle.createWritable();
  } catch {
    await removeOpfsEntry(tmpFp);
    return null;
  }

  let receivedSize = 0;
  const startTime = Date.now();
  const reader = response.body.getReader();
  try {
    while (true) {
      if (signal?.aborted) {
        const abortErr = new Error('Aborted');
        abortErr.name = 'AbortError';
        throw abortErr;
      }
      const { done, value } = await reader.read();
      if (done) break;
      await writable.write(value as BufferSource);
      receivedSize += value.byteLength;
      if (onProgress) {
        const elapsedSec = Math.max(0.001, (Date.now() - startTime) / 1000);
        onProgress({
          progress: receivedSize,
          total: totalSize,
          transferSpeed: receivedSize / elapsedSec,
        });
      }
    }
    await writable.close();

    if (signal?.aborted) {
      const abortErr = new Error('Aborted');
      abortErr.name = 'AbortError';
      throw abortErr;
    }

    // Verify full entity transfer BEFORE replacing dst or writing the IDB OPFS pointer.
    // Cross-origin CORS safelists Content-Length but hides Content-Encoding, so
    // when Content-Encoding is absent the stream may be transparently decompressed
    // and larger than Content-Length. Only require exact equality for explicit identity.
    if (!isCompressed && totalSize > 0) {
      const lengthMismatch =
        contentEncoding === 'identity' ? receivedSize !== totalSize : receivedSize < totalSize;
      if (lengthMismatch) {
        throw new Error(
          `Downloaded stream truncated (${receivedSize} != ${totalSize}) for '${fp}'`,
        );
      }
    }

    const writtenFile = await tmpHandle.getFile();
    if (writtenFile.size !== receivedSize) {
      throw new Error(
        `Staged OPFS file size mismatch (${writtenFile.size} != ${receivedSize}) for '${fp}'`,
      );
    }

    const move = (
      tmpHandle as FileSystemFileHandle & { move?: (dst: unknown, name?: string) => Promise<void> }
    ).move;
    const parts = normalizeOpfsPathSegments(fp);
    const leafName = parts[parts.length - 1];
    let committed = false;
    if (typeof move === 'function' && leafName) {
      try {
        const root = await navigator.storage.getDirectory();
        let dir = await root.getDirectoryHandle(OPFS_ROOT_DIR, { create: true });
        for (let i = 0; i < parts.length - 1; i++) {
          dir = await dir.getDirectoryHandle(parts[i]!, { create: true });
        }
        await move.call(tmpHandle, dir, leafName);
        committed = true;
      } catch {
        committed = false;
      }
    }
    if (!committed) {
      const finalHandle = await getOpfsFileHandle(fp, true);
      if (!finalHandle) throw new Error('Failed to open OPFS destination file');
      // FileSystemWritableFileStream stages into a browser-managed swap file and
      // only swaps onto `fp` on close; aborting on error preserves any prior `fp`.
      const dstWritable = await finalHandle.createWritable();
      try {
        await writtenFile.stream().pipeTo(dstWritable);
      } catch (err) {
        await dstWritable.abort?.().catch(() => {});
        throw err;
      }
      await removeOpfsEntry(tmpFp);
    }

    const db = await openIndexedDB();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('files', 'readwrite');
      const store = tx.objectStore('files');
      store.put({ path: fp, content: { __opfs: true, size: receivedSize } satisfies OpfsFileRef });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });

    return { headers: responseHeaders };
  } catch (error) {
    await reader.cancel().catch(() => {});
    await writable.abort?.().catch(() => {});
    await removeOpfsEntry(tmpFp);
    throw error;
  }
}

// Share the pending open too: a shelf requests many covers in the same turn.
let connection: Promise<IDBDatabase> | undefined;

function openIndexedDB(): Promise<IDBDatabase> {
  if (connection) return connection;
  const opening = new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(dbName, dbVersion);

    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains('files')) {
        db.createObjectStore('files', { keyPath: 'path' });
      }
    };

    request.onsuccess = () => {
      const db = request.result;
      const release = () => {
        if (connection === opening) connection = undefined;
      };
      db.onclose = release;
      db.onversionchange = () => {
        release();
        db.close();
      };
      resolve(db);
    };
    request.onerror = () => reject(request.error);
  });
  connection = opening;
  opening.catch(() => {
    if (connection === opening) connection = undefined;
  });
  return opening;
}

// Imports save several books at once: a request already open is shared.
let persistRequest: Promise<boolean> | null = null;
/** Whether the site has persistent storage, asking for it when it has not. */
const requestPersistence = async (): Promise<boolean> => {
  if (
    typeof navigator === 'undefined' ||
    !navigator.storage?.persisted ||
    !navigator.storage?.persist
  ) {
    return false;
  }
  if (await navigator.storage.persisted().catch(() => false)) return true;
  persistRequest ??= navigator.storage
    .persist()
    .catch(() => false)
    .finally(() => {
      persistRequest = null;
    });
  return persistRequest;
};

async function readFiles<T>(read: (store: IDBObjectStore) => IDBRequest<T>) {
  const db = await openIndexedDB();
  return new Promise<T>((resolve, reject) => {
    const tx = db.transaction('files');
    const request = read(tx.objectStore('files'));
    tx.oncomplete = () => resolve(request.result);
    tx.onabort = () => reject(tx.error);
  });
}

function storedFolder(fp: string) {
  const dir = fp.replace(/\/$/, '');
  const prefix = `${dir}/`;
  return { prefix, range: IDBKeyRange.bound(prefix, `${dir}0`, false, true) };
}

async function updateStoredFiles(write: (store: IDBObjectStore) => void) {
  const db = await openIndexedDB();
  return new Promise<void>((resolve, reject) => {
    const transaction = db.transaction('files', 'readwrite');
    write(transaction.objectStore('files'));
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error);
    transaction.onerror = () => reject(transaction.error);
  });
}

function deleteStoredFiles(...keys: (string | IDBKeyRange)[]) {
  return updateStoredFiles((store) => {
    for (const key of keys) store.delete(key);
  });
}

function writeIndexedDBEntry(fp: string, content: string | ArrayBuffer | Blob | File) {
  return updateStoredFiles((store) => store.put({ path: fp, content }));
}

const indexedDBFileSystem: FileSystem = {
  resolvePath,
  async getPrefix(base: BaseDir) {
    const { basePrefix, fp } = this.resolvePath('', base);
    const basePath = await basePrefix();
    const prefix = fp ? (basePath ? `${basePath}/${fp}` : fp) : basePath;
    return prefix.replace(/\/+$/, '');
  },
  getURL(path: string) {
    if (isValidURL(path)) {
      return path;
    } else {
      return URL.createObjectURL(new Blob([path]));
    }
  },
  async getBlobURL(path: string, base: BaseDir) {
    try {
      const content = await this.readFile(path, base, 'binary');
      return URL.createObjectURL(new Blob([content]));
    } catch {
      return path;
    }
  },
  async getImageURL(path: string) {
    return await this.getBlobURL(path, 'None');
  },
  async openFile(path: string, base: BaseDir, filename?: string, fetcher?: typeof fetch) {
    if (isValidURL(path)) {
      return await new RemoteFile(
        path,
        filename || getURLFilename(path),
        '',
        Date.now(),
        fetcher,
      ).open();
    } else {
      const { fp } = this.resolvePath(path, base);
      const opfsFile = await readOpfsFile(fp);
      if (opfsFile) {
        return new File([opfsFile], filename || getPathFilename(path), {
          type: opfsFile.type,
          lastModified: opfsFile.lastModified,
        });
      }
      const content = await this.readFile(path, base, 'binary');
      return new File([content], filename || getPathFilename(path));
    }
  },
  async copyFile(srcPath: string, srcBase: BaseDir, dstPath: string, dstBase: BaseDir) {
    const { fp: srcFp } = this.resolvePath(srcPath, srcBase);
    const { fp: dstFp } = this.resolvePath(dstPath, dstBase);
    const db = await openIndexedDB();

    return new Promise<void>((resolve, reject) => {
      const transaction = db.transaction('files', 'readwrite');
      const store = transaction.objectStore('files');
      const getRequest = store.get(srcFp);

      getRequest.onsuccess = () => {
        const data = getRequest.result;
        if (data) {
          store.put({ path: dstFp, content: data.content });
          resolve();
        } else {
          reject(new Error(`File not found: ${srcFp}`));
        }
      };

      getRequest.onerror = () => reject(getRequest.error);
    });
  },
  async readFile(path: string, base: BaseDir, mode: 'text' | 'binary') {
    const { fp } = this.resolvePath(path, base);
    const db = await openIndexedDB();

    return new Promise<string | ArrayBuffer>((resolve, reject) => {
      const transaction = db.transaction('files', 'readonly');
      const store = transaction.objectStore('files');
      const request = store.get(fp);

      request.onsuccess = async () => {
        if (request.result) {
          const content = request.result.content;
          if (isOpfsRef(content)) {
            const opfsFile = await readOpfsFile(fp);
            if (!opfsFile) {
              reject(new Error(`File not found: ${fp}`));
              return;
            }
            resolve(mode === 'text' ? await opfsFile.text() : await opfsFile.arrayBuffer());
            return;
          }
          if (mode === 'text') {
            if (content instanceof Blob) {
              resolve(await content.text());
            } else if (content instanceof ArrayBuffer) {
              resolve(new TextDecoder().decode(content));
            } else {
              resolve(content);
            }
          } else {
            if (content instanceof Blob) {
              const arrayBuffer = await content.arrayBuffer();
              resolve(arrayBuffer);
            } else if (content instanceof ArrayBuffer) {
              resolve(content);
            } else if (typeof content === 'string') {
              resolve(new TextEncoder().encode(content).buffer as ArrayBuffer);
            } else {
              reject(new Error('Unsupported content type in IndexedDB'));
            }
          }
        } else {
          reject(new Error(`File not found: ${fp}`));
        }
      };

      request.onerror = () => reject(request.error);
    });
  },
  async writeFile(path: string, base: BaseDir, content: string | ArrayBuffer | Blob | File) {
    const { fp } = this.resolvePath(path, base);

    // Store Blobs/Files directly in IndexedDB without an extra arrayBuffer copy,
    // and remove any prior OPFS shadow file at this path.
    await removeOpfsEntry(fp);
    try {
      await writeIndexedDBEntry(fp, content);
    } catch (error) {
      // Firefox holds a site to 10 GB until it has persistent storage: ask for
      // it when a write runs out of room, and write once more if it is granted.
      if ((error as DOMException | null)?.name !== 'QuotaExceededError') throw error;
      if (!(await requestPersistence())) throw error;
      await writeIndexedDBEntry(fp, content);
    }
  },
  async removeFile(path: string, base: BaseDir) {
    const { fp } = this.resolvePath(path, base);
    await removeOpfsEntry(fp);
    return deleteStoredFiles(fp);
  },
  async createDir(path: string, base: BaseDir) {
    return await this.writeFile(path, base, '');
  },
  async removeDir(path: string, base: BaseDir) {
    const { fp } = this.resolvePath(path, base);
    await removeOpfsEntry(fp, true);
    if (!fp) return deleteStoredFiles(IDBKeyRange.lowerBound(''));
    const dir = fp.replace(/\/$/, '');
    // Delete the marker and its descendants without reading any book bytes.
    // '0' immediately follows '/' in key order, so a sibling like book0 survives.
    return deleteStoredFiles(fp, IDBKeyRange.bound(`${dir}/`, `${dir}0`, false, true));
  },
  async readDir(path: string, base: BaseDir) {
    const { fp } = this.resolvePath(path, base);
    const prefix = fp.endsWith('/') ? fp : `${fp}/`;
    const db = await openIndexedDB();

    return new Promise<FileItem[]>((resolve, reject) => {
      const transaction = db.transaction('files', 'readonly');
      const store = transaction.objectStore('files');
      // Keys are file paths: constrain to the directory prefix instead of
      // materializing the whole store (every book blob) per listing — an
      // unbounded getAll() here cost seconds per call on large libraries.
      const request = store.getAll(IDBKeyRange.bound(prefix, `${prefix}\uffff`, false, true));

      request.onsuccess = () => {
        const files = request.result as {
          path: string;
          content: string | ArrayBuffer | Blob | OpfsFileRef;
        }[];
        resolve(
          files
            .filter((file) => file.path.startsWith(prefix))
            .map((file) => ({
              path: file.path.slice(prefix.length),
              size: isOpfsRef(file.content)
                ? file.content.size
                : file.content instanceof Blob
                  ? file.content.size
                  : typeof file.content === 'string'
                    ? file.content.length
                    : file.content instanceof ArrayBuffer
                      ? file.content.byteLength
                      : 0,
            })),
        );
      };

      request.onerror = () => reject(request.error);
    });
  },
  async findFileByExtension(path: string, base: BaseDir, extension: string) {
    // Both IndexedDB files and OPFS files (via OpfsFileRef) are indexed in
    // `files` by path, so a key-only range scan finds legacy books without
    // reading any book bytes.
    const { prefix, range } = storedFolder(this.resolvePath(path, base).fp);
    const keys = await readFiles((store) => store.getAllKeys(range));
    const key = keys.find(
      (entry): entry is string => typeof entry === 'string' && entry.endsWith(extension),
    );
    return key?.slice(prefix.length);
  },
  async exists(path: string, base: BaseDir) {
    const { fp } = this.resolvePath(path, base);
    const db = await openIndexedDB();

    return new Promise<boolean>((resolve, reject) => {
      const transaction = db.transaction('files', 'readonly');
      const store = transaction.objectStore('files');
      const request = store.getKey(fp);

      request.onsuccess = () => resolve(request.result !== undefined);
      request.onerror = () => reject(request.error);
    });
  },
  async stats(path: string, base: BaseDir) {
    const { fp } = this.resolvePath(path, base);
    const db = await openIndexedDB();

    return new Promise((resolve, reject) => {
      const transaction = db.transaction('files', 'readonly');
      const store = transaction.objectStore('files');
      const request = store.get(fp);

      request.onsuccess = () => {
        const result = request.result;
        if (result) {
          const content = result.content;
          const size = isOpfsRef(content)
            ? content.size
            : content instanceof Blob
              ? content.size
              : typeof content === 'string'
                ? content.length
                : content instanceof ArrayBuffer
                  ? content.byteLength
                  : 0;
          resolve({
            isFile: true,
            isDirectory: false,
            size,
            mtime: null,
            atime: null,
            birthtime: null,
          });
        } else {
          reject(new Error(`File not found: ${fp}`));
        }
      };

      request.onerror = () => reject(request.error);
    });
  },
};

export class WebAppService extends BaseAppService {
  fs = indexedDBFileSystem;
  override isMobile = ['android', 'ios'].includes(getOSPlatform());
  override appPlatform = 'web' as AppPlatform;
  override supportsCanvasContext2DFilter = !isSafariBrowser();
  override supportsViewTransitionsAPI = detectViewTransitionsAPI();
  override supportsViewTransitionGroup = detectViewTransitionGroup();
  override hasSafeAreaInset = isPWA();

  override async init() {
    const settings = await this.loadSettings();
    try {
      const lastMigrationVersion = settings.migrationVersion || 0;

      await super.runMigrations(lastMigrationVersion, settings);

      if (lastMigrationVersion < this.CURRENT_MIGRATION_VERSION) {
        await this.saveSettings({
          ...settings,
          migrationVersion: this.CURRENT_MIGRATION_VERSION,
        });
      }
    } catch (error) {
      console.error('Failed to run migrations:', error);
    }
  }

  override resolvePath(fp: string, base: BaseDir): ResolvedPath {
    return this.fs.resolvePath(fp, base);
  }

  async setCustomRootDir() {
    // No-op in web environment
  }

  async selectDirectory(): Promise<string> {
    throw new Error('selectDirectory is not supported in browser');
  }

  async selectFiles(): Promise<string[]> {
    throw new Error('selectFiles is not supported in browser');
  }

  override async exportBook(book: Book) {
    const { source, file, filename, mimeType } = await openBookExport(this.fs, book);
    // RemoteFile fetches its contents on demand. A local File is already a Blob.
    const content = source.kind === 'url' ? await file.arrayBuffer() : file;
    return this.saveFile(filename, content, { mimeType });
  }

  async saveFile(
    filename: string,
    content: string | ArrayBuffer | File | null,
    options?: SaveFileOptions,
  ): Promise<boolean> {
    const mimeType = options?.mimeType || 'application/octet-stream';
    // Web has no filesystem path to read from, so `null` content (only the
    // native-only "Send" flow passes it) degrades to an empty body.
    const body = content ?? '';
    if (
      options?.share &&
      typeof navigator !== 'undefined' &&
      typeof navigator.share === 'function'
    ) {
      let shareData: ShareData | null = null;
      try {
        const file = new File([body], filename, { type: mimeType });
        const candidate: ShareData = { files: [file], title: filename };
        if (typeof navigator.canShare !== 'function' || navigator.canShare(candidate)) {
          shareData = candidate;
        }
      } catch (error) {
        // File constructor unavailable or rejected the input; fall through to download.
        console.warn('Failed to build share file; falling back to download:', error);
      }
      if (shareData) {
        try {
          await navigator.share(shareData);
          return true;
        } catch (error) {
          // AbortError = user dismissed the sheet; respect that as an explicit
          // "don't share" choice. Any other error (e.g., NotAllowedError on
          // desktop Chrome where canShare lies about file support) means the
          // share never happened — fall through to the download fallback.
          if ((error as DOMException)?.name === 'AbortError') {
            return true;
          }
          console.warn('navigator.share failed; falling back to download:', error);
        }
      }
    }
    try {
      const blob = new Blob([body], { type: mimeType });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      return true;
    } catch (error) {
      console.error('Failed to save file:', error);
      return false;
    }
  }

  // No system photo gallery on the web; callers fall back to the saveFile flow.
  async saveImageToGallery(): Promise<boolean> {
    return false;
  }

  async ask(message: string): Promise<boolean> {
    return window.confirm(message);
  }

  async openDatabase(
    schema: SchemaType,
    path: string,
    base: BaseDir,
    opts?: DatabaseOpts,
  ): Promise<DatabaseService> {
    const fullPath = await this.resolveFilePath(path, base);
    // OPFS `getFileHandle` rejects names containing path separators, and the
    // Turso WASM connector passes the whole string as a single OPFS handle
    // name without traversing directories. Flatten to a safe single segment.
    const opfsName = fullPath.replace(/[/\\]+/g, '_').replace(/^_+/, '');
    const { WebDatabaseService } = await import('./database/webDatabaseService');
    const db = await WebDatabaseService.open(opfsName, opts);
    const { migrate } = await import('./database/migrate');
    const { getMigrations } = await import('./database/migrations');
    await migrate(db, getMigrations(schema));
    return db;
  }

  override async installDatabase(path: string, base: BaseDir, source: File): Promise<void> {
    const root = await navigator.storage.getDirectory();
    const handle = await root.getFileHandle(await this.opfsDatabaseName(path, base), {
      create: true,
    });
    const writable = await handle.createWritable();
    await source.stream().pipeTo(writable);
  }

  private async opfsDatabaseName(path: string, base: BaseDir): Promise<string> {
    const fullPath = await this.resolveFilePath(path, base);
    return fullPath.replace(/[/\\]+/g, '_').replace(/^_+/, '');
  }

  override async databaseExists(path: string, base: BaseDir): Promise<boolean> {
    try {
      const root = await navigator.storage.getDirectory();
      await root.getFileHandle(await this.opfsDatabaseName(path, base));
      return true;
    } catch {
      return false;
    }
  }

  override async deleteDatabase(path: string, base: BaseDir): Promise<void> {
    const name = await this.opfsDatabaseName(path, base);
    const root = await navigator.storage.getDirectory();
    await root.removeEntry(name).catch(() => {});
    await root.removeEntry(`${name}-wal`).catch(() => {});
  }
}
