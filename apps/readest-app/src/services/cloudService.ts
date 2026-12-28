import { AppService, FileSystem, BaseDir, DeleteAction } from '@/types/system';
import { Book } from '@/types/book';
import {
  getDir,
  getLocalBookFilename,
  getRemoteBookFilename,
  getCoverFilename,
} from '@/utils/book';
import {
  downloadFile,
  uploadFile,
  uploadReplicaFile,
  deleteFile as deleteCloudFile,
  deleteFileByKey,
  listAllFiles,
  createProgressHandler,
  batchGetDownloadUrls,
} from '@/libs/storage';
import { ClosableFile } from '@/utils/file';
import { partialMD5 } from '@/utils/md5';
import { ProgressHandler } from '@/utils/transfer';
import { CLOUD_BOOKS_SUBDIR, CLOUD_REPLICAS_SUBDIR } from './constants';
import { isBookFileContentSource, resolveBookContentSource } from './bookContent';
import {
  getAbsOfflineDir,
  getLegadoAudioOfflineDir,
  getLegadoAudioWorkId,
} from '@/utils/audiobook';
import { isBookDataFileKey } from '@/utils/bookDataKey';
import { getBaseUrl } from '@/services/environment';
import { getServerBookSize, isServerBookCoverKnownAbsent } from '@/services/bookroom/api';
import * as bookroomSession from '@/services/bookroom/session';
import { getBookTranslationsDir } from '@/services/translators/bookSync';

const SINGLE_THREADED_TEXT_FORMATS = new Set(['TXT', 'MD', 'FB2']);
const SINGLE_THREADED_SIZE_THRESHOLD_BYTES = 8 * 1024 * 1024;
const COVER_SYNC_CONCURRENCY = 6;

let activeForegroundDownloads = 0;
const foregroundIdleWaiters: Array<() => void> = [];

const beginForegroundDownload = () => {
  activeForegroundDownloads += 1;
};

const endForegroundDownload = () => {
  activeForegroundDownloads = Math.max(0, activeForegroundDownloads - 1);
  if (activeForegroundDownloads === 0 && foregroundIdleWaiters.length > 0) {
    const waiters = foregroundIdleWaiters.splice(0, foregroundIdleWaiters.length);
    for (const resolve of waiters) resolve();
  }
};

const waitForForegroundDownloadsIdle = (): Promise<void> => {
  if (activeForegroundDownloads === 0) return Promise.resolve();
  return new Promise<void>((resolve) => {
    foregroundIdleWaiters.push(resolve);
  });
};

let coverSyncInFlight = 0;
const coverSyncQueue: Array<() => void> = [];

const withBoundedCoverSlot = async <T>(task: () => Promise<T>): Promise<T> => {
  if (activeForegroundDownloads > 0) {
    await waitForForegroundDownloadsIdle();
  }
  if (coverSyncInFlight >= COVER_SYNC_CONCURRENCY) {
    await new Promise<void>((resolve) => {
      coverSyncQueue.push(resolve);
    });
  }
  if (activeForegroundDownloads > 0) {
    await waitForForegroundDownloadsIdle();
  }
  coverSyncInFlight += 1;
  try {
    return await task();
  } finally {
    coverSyncInFlight = Math.max(0, coverSyncInFlight - 1);
    const next = coverSyncQueue.shift();
    if (next) next();
  }
};

const isAbortError = (error: unknown): boolean =>
  error instanceof Error &&
  (error.name === 'AbortError' || error.message.toLowerCase().includes('aborted'));

const makeAbortError = () => {
  const err = new Error('Aborted');
  err.name = 'AbortError';
  return err;
};

/**
 * Extract an explicit HTTP status code from a typed download error (`status` property)
 * or a Tauri `transfer_file::Error::HttpErrorCode` string ("request failed with status code NNN").
 * Avoids substring false positives such as byte counts containing "401".
 */
const extractDownloadHttpStatus = (error: unknown): number | null => {
  if (error && typeof error === 'object' && 'status' in error) {
    const status = (error as { status?: unknown }).status;
    if (typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599) {
      return status;
    }
  }
  const message = typeof error === 'string' ? error : error instanceof Error ? error.message : '';
  const tauriMatch = /\bstatus code (\d{3})\b/i.exec(message);
  if (tauriMatch) {
    const parsed = Number(tauriMatch[1]);
    if (parsed >= 100 && parsed <= 599) return parsed;
  }
  return null;
};

const shouldUseSingleThreadedDownload = (book: Book): boolean => {
  if (SINGLE_THREADED_TEXT_FORMATS.has(book.format)) return true;
  const knownSize = getServerBookSize(book);
  return knownSize !== null && knownSize > 0 && knownSize < SINGLE_THREADED_SIZE_THRESHOLD_BYTES;
};

const getHeaderValue = (
  headers: Record<string, string> | undefined,
  lowerName: string,
): string | undefined => {
  if (!headers) return undefined;
  if (Object.hasOwn(headers, lowerName)) return headers[lowerName];
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lowerName) {
      return value;
    }
  }
  return undefined;
};

/**
 * Resolve the expected complete-entity byte length from download response headers.
 * When `Content-Range` is present (e.g. a `206 Partial Content` probe response
 * carrying `bytes 0-0/<total>` and `Content-Length: 1`), `Content-Length` only
 * describes the range slice, so we take the total after `/` (or return `null`
 * when unknown `*`). Otherwise we fall back to `Content-Length`.
 */
export function parseExpectedEntityLength(
  responseHeaders: Record<string, string> | undefined,
): number | null {
  if (!responseHeaders) return null;

  const rawContentRange = getHeaderValue(responseHeaders, 'content-range')?.trim();
  if (rawContentRange) {
    const sizedMatch = /^bytes\s+\d+-\d+\/(\d+)$/i.exec(rawContentRange);
    if (sizedMatch) {
      const total = Number(sizedMatch[1]);
      return Number.isSafeInteger(total) && total > 0 ? total : null;
    }
    if (/^bytes\s+\d+-\d+\/\*$/i.test(rawContentRange)) {
      return null;
    }
    return null;
  }

  const rawLength = getHeaderValue(responseHeaders, 'content-length')?.trim();
  if (!rawLength || !/^\d+$/.test(rawLength)) return null;
  const length = Number(rawLength);
  return Number.isSafeInteger(length) && length > 0 ? length : null;
}

// A book's synced data (downloaded TTS packs) sits under its cloud folder by
// content name, so it is found by listing, not by name. Best-effort.
const purgeCloudBookData = async (bookHash: string): Promise<void> => {
  try {
    const files = await listAllFiles({ bookHash, search: `/${bookHash}/` });
    const keys = files.map((f) => f.file_key).filter(isBookDataFileKey);
    const results = await Promise.allSettled(keys.map(deleteFileByKey));
    const failed = results.filter((r) => r.status === 'rejected').length;
    if (failed) console.warn(`Failed to delete ${failed} synced book data file(s)`);
  } catch (error) {
    console.warn('Failed to delete synced book data:', error);
  }
};

export async function deleteBook(
  fs: FileSystem,
  book: Book,
  deleteAction: DeleteAction,
): Promise<void> {
  if (deleteAction === 'local' || deleteAction === 'both' || deleteAction === 'purge') {
    // Cancel any in-flight Legado offline audio downloads before deleting the book
    // or wiping its offline cache directory so an active download cannot recreate files.
    if (book.format === 'LEGADOAUDIO') {
      try {
        const mod = (await import('@/services/bookroom/legadoAudioOffline')) as {
          abortLegadoAudioDownloads?: (key: string) => void;
        };
        const workId = getLegadoAudioWorkId(book);
        if (workId) mod.abortLegadoAudioDownloads?.(workId);
        if (book.hash && book.hash !== workId) mod.abortLegadoAudioDownloads?.(book.hash);
      } catch {
        // Best-effort abort; ignore if module cannot load in isolated test environments.
      }
    }

    // Purge removes the whole folder below. For other deletions, remove only
    // Readest's copy, never the user's original file opened in place.
    const source = deleteAction === 'purge' ? null : await resolveBookContentSource(fs, book);
    if (source?.kind === 'managed' && (await fs.exists(source.path, source.base))) {
      await fs.removeFile(source.path, source.base);
    }

    // Purge erases the entire app-generated Books/<hash>/ directory — the
    // managed book file, cover.png, and (the reason for issue #4615)
    // config.json (reading progress, notes, bookmarks) + nav.json that the
    // other delete actions leave behind. In-place books keep their external
    // source file untouched; this only clears Readest's own sidecar dir.
    if (deleteAction === 'purge') {
      const dir = getDir(book);
      if (await fs.exists(dir, 'Books')) {
        await fs.removeDir(dir, 'Books', true);
      }
      // The per-book TTS audio cache lives under Cache (kept out of Books/
      // so backups and sync never pick it up); purge erases every trace of
      // the book, so drop it too. Non-purge deletes leave it: like
      // config.json, a re-downloaded book resumes with a warm audio cache.
      // The same goes for its synced translation batches.
      for (const cacheDir of [`tts-cache/${book.hash}`, getBookTranslationsDir(book.hash)]) {
        if (await fs.exists(cacheDir, 'Cache')) {
          await fs.removeDir(cacheDir, 'Cache', true);
        }
      }
    }

    // An offline Audiobookshelf or Legado audio download keeps its tracks
    // beside the book; purge already wiped the whole directory above.
    if (book.format === 'ABS' && deleteAction !== 'purge') {
      const offlineDir = getAbsOfflineDir(book.hash);
      if (await fs.exists(offlineDir, 'Books')) {
        await fs.removeDir(offlineDir, 'Books', true);
      }
    }
    if (book.format === 'LEGADOAUDIO' && deleteAction !== 'purge') {
      const offlineDir = getLegadoAudioOfflineDir(book.hash);
      if (await fs.exists(offlineDir, 'Books')) {
        await fs.removeDir(offlineDir, 'Books', true);
      }
    }
    book.absDownloadedAt = null;

    if (deleteAction === 'both' && (await fs.exists(getCoverFilename(book), 'Books'))) {
      await fs.removeFile(getCoverFilename(book), 'Books');
    }
    if (deleteAction === 'local' || deleteAction === 'purge') {
      // Mirror 'local': mark not-downloaded but leave the tombstone (deletedAt)
      // to the caller. The page's handleBookDelete sets deletedAt and queues the
      // cloud deletion for purge, exactly as it does for the 'both' action.
      book.downloadedAt = null;
    } else {
      book.deletedAt = Date.now();
      book.downloadedAt = null;
      book.coverDownloadedAt = null;
    }
  }
  if ((deleteAction === 'cloud' || deleteAction === 'both') && book.uploadedAt) {
    const fps = [getRemoteBookFilename(book), getCoverFilename(book)];
    for (const fp of fps) {
      const cfp = `${CLOUD_BOOKS_SUBDIR}/${fp}`;
      try {
        deleteCloudFile(cfp);
      } catch (error) {
        console.log('Failed to delete uploaded file:', error);
      }
    }
    void purgeCloudBookData(book.hash);
    book.uploadedAt = null;
    // The cloud row keeps `uploaded_at` until a newer row replaces it: stamp
    // the removal the way uploadBook stamps an upload, or it is never pushed
    // and the next pull marks the book uploaded again (#8352).
    book.updatedAt = Math.max(Date.now(), book.updatedAt + 1);
  }
}

export async function uploadFileToCloud(
  fs: FileSystem,
  resolveFilePath: (path: string, base: BaseDir) => Promise<string>,
  lfp: string,
  cfp: string,
  base: BaseDir,
  handleProgress: ProgressHandler,
  hash: string,
  temp: boolean = false,
  media?: string,
): Promise<string | undefined> {
  console.log('Uploading file:', lfp, 'to', cfp);
  const file = await fs.openFile(lfp, base, cfp);
  const localFullpath = await resolveFilePath(lfp, base);
  const downloadUrl = await uploadFile(file, localFullpath, handleProgress, hash, temp, media);
  const f = file as ClosableFile;
  if (f && f.close) {
    await f.close();
  }
  return downloadUrl;
}

// Upload a single replica binary to the cloud under
// CLOUD_REPLICAS_SUBDIR/<kind>/<replicaId>/<filename>. Filename is the
// caller-supplied logical name (server-validated; see replicaSchemas.ts).
export async function uploadReplicaFileToCloud(
  fs: FileSystem,
  resolveFilePath: (path: string, base: BaseDir) => Promise<string>,
  opts: {
    kind: string;
    replicaId: string;
    filename: string;
    lfp: string;
    base: BaseDir;
    onProgress: ProgressHandler;
  },
): Promise<void> {
  const cfp = `${CLOUD_REPLICAS_SUBDIR}/${opts.kind}/${opts.replicaId}/${opts.filename}`;
  console.log('Uploading replica file:', opts.lfp, 'to', cfp);
  const file = await fs.openFile(opts.lfp, opts.base, opts.filename);
  const localFullpath = await resolveFilePath(opts.lfp, opts.base);
  await uploadReplicaFile(file, localFullpath, cfp, opts.kind, opts.replicaId, opts.onProgress);
  const f = file as ClosableFile;
  if (f && f.close) {
    await f.close();
  }
}

// Cloud key for a replica binary. Centralized so adapters and the
// download path share the same path-construction rule.
export const replicaCloudKey = (kind: string, replicaId: string, filename: string): string =>
  `${CLOUD_REPLICAS_SUBDIR}/${kind}/${replicaId}/${filename}`;

export async function downloadReplicaFileFromCloud(
  appService: AppService,
  opts: {
    kind: string;
    replicaId: string;
    filename: string;
    dst: string;
    onProgress?: ProgressHandler;
  },
): Promise<void> {
  const cfp = replicaCloudKey(opts.kind, opts.replicaId, opts.filename);
  await downloadFile({
    appService,
    cfp,
    dst: opts.dst,
    onProgress: opts.onProgress,
  });
}

export async function deleteReplicaBundleFromCloud(
  kind: string,
  replicaId: string,
  filenames: string[],
): Promise<void> {
  for (const filename of filenames) {
    const cfp = replicaCloudKey(kind, replicaId, filename);
    try {
      await deleteCloudFile(cfp);
    } catch (error) {
      console.log(`Failed to delete replica file ${cfp}:`, error);
    }
  }
}

export async function uploadBook(
  fs: FileSystem,
  resolveFilePath: (path: string, base: BaseDir) => Promise<string>,
  book: Book,
  onProgress?: ProgressHandler,
): Promise<void> {
  const completedFiles = { count: 0 };
  const coverExist = await fs.exists(getCoverFilename(book), 'Books');

  let bookSource = await resolveBookContentSource(fs, book);
  if (bookSource.kind === 'url') {
    const fileobj = await fs.openFile(bookSource.path, bookSource.base);
    await fs.writeFile(getLocalBookFilename(book), 'Books', await fileobj.arrayBuffer());
    const f = fileobj as ClosableFile;
    if (f && f.close) {
      await f.close();
    }
    bookSource = { kind: 'managed', path: getLocalBookFilename(book), base: 'Books' };
  }

  if (!isBookFileContentSource(bookSource)) {
    throw new Error('Book file not uploaded');
  }

  const toUploadFpCount = coverExist ? 2 : 1;
  const handleProgress = createProgressHandler(toUploadFpCount, completedFiles, onProgress);

  if (coverExist) {
    const lfp = getCoverFilename(book);
    const cfp = `${CLOUD_BOOKS_SUBDIR}/${getCoverFilename(book)}`;
    await uploadFileToCloud(fs, resolveFilePath, lfp, cfp, 'Books', handleProgress, book.hash);
    completedFiles.count++;
  }

  const cfp = `${CLOUD_BOOKS_SUBDIR}/${getRemoteBookFilename(book)}`;
  await uploadFileToCloud(
    fs,
    resolveFilePath,
    bookSource.path,
    cfp,
    bookSource.base,
    handleProgress,
    book.hash,
  );
  completedFiles.count++;

  book.deletedAt = null;
  book.fileSyncDeletionRequestedAt = null;
  book.updatedAt = Date.now();
  book.uploadedAt = Date.now();
  book.downloadedAt = Date.now();
  book.coverDownloadedAt = Date.now();
}

// Re-upload only the cover (books/<hash>/cover.png), overwriting the cloud
// copy. Used after a cover edit (issue #4544) so peers can re-download it.
// Deliberately does NOT touch book.uploadedAt — that marker means "the book
// file is in cloud as of T"; a cover-only change must not trigger a file
// re-download on peers.
export async function uploadBookCover(
  fs: FileSystem,
  resolveFilePath: (path: string, base: BaseDir) => Promise<string>,
  book: Book,
  onProgress?: ProgressHandler,
): Promise<void> {
  if (!(await fs.exists(getCoverFilename(book), 'Books'))) return;
  const completedFiles = { count: 0 };
  const handleProgress = createProgressHandler(1, completedFiles, onProgress);
  const lfp = getCoverFilename(book);
  const cfp = `${CLOUD_BOOKS_SUBDIR}/${getCoverFilename(book)}`;
  await uploadFileToCloud(fs, resolveFilePath, lfp, cfp, 'Books', handleProgress, book.hash);
}

export async function downloadCloudFile(
  appService: AppService,
  localBooksDir: string,
  lfp: string,
  cfp: string,
  onProgress?: ProgressHandler,
  signal?: AbortSignal,
  singleThreaded?: boolean,
): Promise<Record<string, string> | undefined> {
  console.log('Downloading file:', cfp, 'to', lfp);
  const dstPath = `${localBooksDir}/${lfp}`;
  return await downloadFile({
    appService,
    cfp,
    dst: dstPath,
    onProgress,
    signal,
    singleThreaded,
  });
}

export async function downloadBookCovers(
  appService: AppService,
  fs: FileSystem,
  localBooksDir: string,
  books: Book[],
): Promise<void> {
  if (books.length === 0) return;

  // Skip books whose server metadata explicitly says no cover exists, and for
  // never-downloaded entries skip network transfers when the exact cover file
  // (matching remote coverHash) is already present on disk.
  const booksToDownload: Book[] = [];
  for (const book of books) {
    if (isServerBookCoverKnownAbsent(book)) continue;
    if (
      !book.coverDownloadedAt &&
      typeof book.coverHash === 'string' &&
      book.coverHash.length > 0
    ) {
      try {
        const lfp = getCoverFilename(book);
        if (await fs.exists(lfp, 'Books')) {
          const coverFile = await fs.openFile(lfp, 'Books');
          try {
            const localHash = await partialMD5(coverFile);
            if (localHash && localHash === book.coverHash) {
              book.coverDownloadedAt = Date.now();
              continue;
            }
          } finally {
            const closable = coverFile as ClosableFile;
            if (closable && closable.close) {
              await closable.close().catch(() => {});
            }
          }
        }
      } catch {
        // Fall through to remote download if local hash check fails.
      }
    }
    booksToDownload.push(book);
  }
  if (booksToDownload.length === 0) return;

  const booksLfps = new Map(
    booksToDownload.map((book) => {
      const lfp = getCoverFilename(book);
      return [lfp, book];
    }),
  );
  const filePaths = booksToDownload.map((book) => ({
    lfp: getCoverFilename(book),
    cfp: `${CLOUD_BOOKS_SUBDIR}/${getCoverFilename(book)}`,
  }));
  const downloadUrls = await batchGetDownloadUrls(filePaths);
  const knownDirs = new Set<string>();
  await Promise.all(
    downloadUrls.map((file) =>
      withBoundedCoverSlot(async () => {
        try {
          if (!file.downloadUrl) return;
          const book = booksLfps.get(file.lfp);
          if (book) {
            const dir = getDir(book);
            if (!knownDirs.has(dir)) {
              knownDirs.add(dir);
              if (!(await fs.exists(dir, 'Books'))) {
                await fs.createDir(dir, 'Books');
              }
            }
          }
          const dst = `${localBooksDir}/${file.lfp}`;
          await downloadFile({
            appService,
            dst,
            cfp: file.cfp,
            url: file.downloadUrl,
            singleThreaded: true,
          });
          if (book && !book.coverDownloadedAt) {
            book.coverDownloadedAt = Date.now();
          }
        } catch (error) {
          console.log(`Failed to download cover file for book: '${file.lfp}'`, error);
          // The sync still adopts the new cover hash, so mark the cover as not
          // downloaded or it is never fetched again (#6816).
          const book = booksLfps.get(file.lfp);
          if (book) book.coverDownloadedAt = null;
        }
      }),
    ),
  );
}

const downloadDirectBookRoomPath = async (
  appService: AppService,
  dst: string,
  cfp: string,
  path: string,
  singleThreaded: boolean,
  onProgress?: ProgressHandler,
  signal?: AbortSignal,
): Promise<Record<string, string> | undefined> => {
  const base = getBaseUrl?.();
  const token = await bookroomSession.getValidAccessToken?.();
  if (!base || !token) {
    throw new Error('BookRoom session unavailable for direct download');
  }
  const url = `${base.replace(/\/+$/, '')}${path}`;
  try {
    return await downloadFile({
      appService,
      dst,
      cfp,
      url,
      headers: { Authorization: `Bearer ${token}` },
      singleThreaded,
      onProgress,
      signal,
    });
  } catch (error) {
    if (isAbortError(error) || signal?.aborted) throw error;
    const isUnauthorized = extractDownloadHttpStatus(error) === 401;
    if (isUnauthorized && typeof bookroomSession.refreshSession === 'function') {
      const refreshed = await bookroomSession.refreshSession(token);
      if (refreshed && !signal?.aborted) {
        const nextToken = await bookroomSession.getValidAccessToken?.();
        if (nextToken && nextToken !== token) {
          return await downloadFile({
            appService,
            dst,
            cfp,
            url,
            headers: { Authorization: `Bearer ${nextToken}` },
            singleThreaded,
            onProgress,
            signal,
          });
        }
      }
    }
    throw error;
  }
};

export async function downloadBook(
  appService: AppService,
  fs: FileSystem,
  localBooksDir: string,
  book: Book,
  onlyCover: boolean = false,
  redownload: boolean = false,
  onProgress?: ProgressHandler,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) {
    throw makeAbortError();
  }

  let bookDownloaded = false;
  let bookCoverDownloaded = false;
  const completedFiles = { count: 0 };
  const needDownCover =
    !isServerBookCoverKnownAbsent(book) &&
    (!(await fs.exists(getCoverFilename(book), 'Books')) || redownload);
  const hasExistingBookFile =
    book.format !== 'LEGADOAUDIO' && (await fs.exists(getLocalBookFilename(book), 'Books'));
  const needDownBook =
    book.format === 'LEGADOAUDIO' ? false : (!onlyCover && !hasExistingBookFile) || redownload;
  const progressFilesCount = needDownBook ? 1 : needDownCover && onlyCover ? 1 : 0;
  const handleProgress = createProgressHandler(
    Math.max(1, progressFilesCount),
    completedFiles,
    onProgress,
  );

  if (!(await fs.exists(getDir(book), 'Books'))) {
    await fs.createDir(getDir(book), 'Books');
  }

  const isBookRoomBook = (book.remote ?? 'bookroom') === 'bookroom' || book.remote === 'bookroom';

  if (needDownBook) {
    const lfp = getLocalBookFilename(book);
    const cfp = `${CLOUD_BOOKS_SUBDIR}/${getRemoteBookFilename(book)}`;
    const dst = `${localBooksDir}/${lfp}`;
    const singleThreaded = shouldUseSingleThreadedDownload(book);
    let hadExistingFile = hasExistingBookFile;
    let responseHeaders: Record<string, string> | undefined;
    beginForegroundDownload();
    try {
      hadExistingFile = hasExistingBookFile || (await fs.exists(dst, 'None'));
      if (isBookRoomBook && getBaseUrl?.() && (await bookroomSession.getValidAccessToken?.())) {
        try {
          responseHeaders = await downloadDirectBookRoomPath(
            appService,
            dst,
            cfp,
            `/api/v1/books/${encodeURIComponent(book.hash)}/file`,
            singleThreaded,
            handleProgress,
            signal,
          );
        } catch (directError) {
          if (isAbortError(directError) || signal?.aborted) {
            throw directError;
          }
          // Fall back to storage signed URL ONLY on 404 (e.g., per-user uploaded objects).
          if (extractDownloadHttpStatus(directError) !== 404) {
            throw directError;
          }
          responseHeaders = await downloadCloudFile(
            appService,
            localBooksDir,
            lfp,
            cfp,
            handleProgress,
            signal,
            singleThreaded,
          );
        }
      } else {
        responseHeaders = await downloadCloudFile(
          appService,
          localBooksDir,
          lfp,
          cfp,
          handleProgress,
          signal,
          singleThreaded,
        );
      }

      if (signal?.aborted) {
        throw makeAbortError();
      }

      const exists = await fs.exists(dst, 'None');
      if (!exists) {
        throw new Error(`Downloaded book file missing at '${dst}'`);
      }
      const stat = await fs.stats(dst, 'None').catch(() => null);
      if (stat && (!stat.isFile || stat.size <= 0)) {
        await fs.removeFile(dst, 'None').catch(() => {});
        throw new Error(`Downloaded book file is empty at '${dst}'`);
      }
      const contentEncoding =
        getHeaderValue(responseHeaders, 'content-encoding')?.trim().toLowerCase() || '';
      const expectedLength = parseExpectedEntityLength(responseHeaders);
      const isIdentity = contentEncoding === 'identity';
      // Cross-origin CORS safelists Content-Length but hides Content-Encoding, so
      // when Content-Encoding is absent the downloaded file may be transparently
      // decompressed and larger than Content-Length. Only require exact equality
      // when identity encoding is explicitly declared.
      const isTruncated =
        stat &&
        (!contentEncoding || isIdentity) &&
        expectedLength !== null &&
        (isIdentity ? stat.size !== expectedLength : stat.size < expectedLength);
      if (isTruncated) {
        await fs.removeFile(dst, 'None').catch(() => {});
        throw new Error(
          `Downloaded book file truncated (${stat.size} != ${expectedLength}) at '${dst}'`,
        );
      }
      bookDownloaded = true;
      completedFiles.count++;
    } catch (error) {
      if ((isAbortError(error) || signal?.aborted) && !hadExistingFile) {
        await fs.removeFile(dst, 'None').catch(() => {});
      }
      throw error;
    } finally {
      endForegroundDownload();
    }
  } else if (!onlyCover && !needDownBook) {
    const localFullpath = `${localBooksDir}/${getLocalBookFilename(book)}`;
    bookDownloaded = await fs.exists(localFullpath, 'None');
  }

  if (bookDownloaded && !signal?.aborted) {
    book.downloadedAt = Date.now();
  }

  // Defer cover download after content so missing/404 covers never delay opening.
  if (needDownCover && !signal?.aborted) {
    try {
      const lfp = getCoverFilename(book);
      const cfp = `${CLOUD_BOOKS_SUBDIR}/${lfp}`;
      const dst = `${localBooksDir}/${lfp}`;
      const coverProgress = onlyCover ? handleProgress : undefined;
      if (isBookRoomBook && getBaseUrl?.() && (await bookroomSession.getValidAccessToken?.())) {
        const qs = book.coverHash ? `?v=${encodeURIComponent(book.coverHash)}` : '';
        await downloadDirectBookRoomPath(
          appService,
          dst,
          cfp,
          `/api/v1/books/${encodeURIComponent(book.hash)}/cover${qs}`,
          true,
          coverProgress,
          signal,
        );
      } else {
        await downloadCloudFile(appService, localBooksDir, lfp, cfp, coverProgress, signal, true);
      }
      bookCoverDownloaded = true;
    } catch (error) {
      if (isAbortError(error) || signal?.aborted) throw error;
      console.log(`Failed to download cover file for book: '${book.title}'`, error);
    } finally {
      if (onlyCover) {
        completedFiles.count++;
      }
    }
  }

  if ((bookCoverDownloaded || !needDownCover) && !book.coverDownloadedAt && !signal?.aborted) {
    book.coverDownloadedAt = Date.now();
  }
}
