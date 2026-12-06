import { EXTS, type BookMetadata } from '@/libs/document';
import {
  fetchServerBookCoverUrl,
  hydrateServerBook,
  PRIMARY_SOURCE_ID,
  registerBookSourceMeta,
  serverBookToBook,
  setServerBookState,
  type ServerBook,
} from '@/services/bookroom/api';
import {
  downloadExternalBookResponse,
  fetchExternalBookCoverBlob,
  resolveExternalFullUrl,
} from '@/services/bookroom/externalClient';
import {
  getValidExternalAccessToken,
  isAnonymousSearchSource,
} from '@/services/bookroom/externalSession';
import { getSession, getValidAccessToken, refreshSession } from '@/services/bookroom/session';
import { getBaseUrl, isTauriAppPlatform } from '@/services/environment';
import { ingestFile } from '@/services/ingestService';
import { getCurrentRemote, importRemote } from '@/services/remote';
import type { SearchCandidate } from '@/services/search/types';
import { useLibraryStore } from '@/store/libraryStore';
import type { Book, ReadingStatus } from '@/types/book';
import type { SystemSettings } from '@/types/settings';
import type { AppService } from '@/types/system';
import { getCoverFilename, formatTitle, setBookGroup } from '@/utils/book';
import { makeSafeFilename, uniqueId } from '@/utils/misc';
import { md5Fingerprint } from '@/utils/md5';

export interface ImportBookMetadataPayload {
  title?: string;
  authors?: string[];
  series?: string;
  seriesIndex?: number;
  description?: string;
  publisher?: string;
  published?: string;
  language?: string;
  isbn?: string;
  tags?: string[];
  workType?: string;
  webnovel?: unknown;
}

export class BookImportError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly problemType?: string,
  ) {
    super(message);
    this.name = 'BookImportError';
  }
}

export interface ImportCandidateParams {
  candidate: SearchCandidate;
  appService: AppService;
  envConfig: Parameters<typeof useLibraryStore.getState> extends never
    ? never
    : import('@/services/environment').EnvConfigType;
  settings: SystemSettings;
  shelfName?: string;
  groupId?: string;
  readingStatus?: ReadingStatus;
  signal?: AbortSignal;
}

export interface ImportCandidateResult {
  book: Book;
  via: 'server-import' | 'client-upload' | 'local-ingest';
}

export const shouldFallbackImport = (status?: number, problemType?: string): boolean => {
  if (!status || status === 0) return true;
  if (status === 404 || status === 502 || status === 504) return true;
  if (status === 422 && problemType?.includes('ssrf-blocked')) return true;
  return false;
};

export function buildImportMetadataPayload(
  candidate: SearchCandidate,
): ImportBookMetadataPayload | undefined {
  const meta = candidate.metadata;
  const sb = candidate.serverBook;
  const title = meta?.title ? formatTitle(meta.title) : candidate.title;
  const authors = candidate.authors.length
    ? candidate.authors
    : meta?.author
      ? [String(meta.author)]
      : undefined;
  const tags = candidate.tags?.length ? candidate.tags : sb?.tags;

  const payload: ImportBookMetadataPayload = {};
  if (title) payload.title = title;
  if (authors?.length) payload.authors = authors;
  if (meta?.series || sb?.series) payload.series = meta?.series || sb?.series;
  if (meta?.seriesIndex != null) payload.seriesIndex = Number(meta.seriesIndex);
  else if (sb?.seriesIndex != null) payload.seriesIndex = sb.seriesIndex;
  if (meta?.description || sb?.description) {
    payload.description = meta?.description || sb?.description;
  }
  if (meta?.publisher || sb?.publisher) {
    payload.publisher = meta?.publisher || sb?.publisher;
  }
  if (meta?.published || sb?.published) {
    payload.published = meta?.published || sb?.published;
  }
  const rawLang = meta?.language || sb?.language;
  const language = Array.isArray(rawLang) ? rawLang[0] : rawLang;
  if (language) {
    payload.language = language;
  }
  if (meta?.isbn || sb?.isbn) {
    payload.isbn = meta?.isbn || sb?.isbn;
  }
  if (tags?.length) payload.tags = tags;
  if (sb?.workType) payload.workType = sb.workType;
  const rawWebnovel = (sb as unknown as Record<string, unknown> | undefined)?.['webnovel'];
  if (rawWebnovel && typeof rawWebnovel === 'object') {
    payload.webnovel = rawWebnovel;
  }

  return Object.keys(payload).length > 0 ? payload : undefined;
}

const buildCandidateFilename = (candidate: SearchCandidate): string => {
  const ext = EXTS[candidate.format] || candidate.format.toLowerCase() || 'epub';
  const base = makeSafeFilename(candidate.title || candidate.bookId || 'book');
  return `${base}.${ext}`;
};

async function postPrimaryBookImport(
  candidate: SearchCandidate,
  opts: { shelfName?: string; readingStatus?: ReadingStatus; signal?: AbortSignal },
): Promise<ServerBook> {
  const base = getBaseUrl();
  if (!base) {
    throw new BookImportError('BookRoom server not configured', 0);
  }
  const source = candidate.source;
  if (!source) {
    throw new BookImportError('Missing external search source', 400);
  }

  const fileUrl = resolveExternalFullUrl(
    source.url,
    candidate.filePath ?? `/api/v1/books/${encodeURIComponent(candidate.bookId)}/file`,
  );
  const coverUrl = candidate.hasCover
    ? resolveExternalFullUrl(
        source.url,
        candidate.coverPath ?? `/api/v1/books/${encodeURIComponent(candidate.bookId)}/cover`,
      )
    : undefined;

  let extHeaders: Record<string, string> | undefined;
  if (!isAnonymousSearchSource(source)) {
    const extToken = await getValidExternalAccessToken(source);
    if (extToken) {
      extHeaders = { Authorization: `Bearer ${extToken}` };
    }
  }

  const bodyPayload: Record<string, unknown> = {
    url: fileUrl,
    filename: buildCandidateFilename(candidate),
    format: candidate.format,
    materialize: true,
    readingStatus: opts.readingStatus ?? 'unread',
  };
  if (coverUrl) bodyPayload['coverUrl'] = coverUrl;
  if (extHeaders) bodyPayload['headers'] = extHeaders;
  if (opts.shelfName) bodyPayload['shelf'] = opts.shelfName;
  const metadata = buildImportMetadataPayload(candidate);
  if (metadata) bodyPayload['metadata'] = metadata;
  // Note: intentionally NEVER send expectedHash because external IDs may not be real partialMD5.

  const sendImport = async (mainToken: string): Promise<Response> =>
    fetch(`${base}/api/v1/books/import`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${mainToken}`,
      },
      body: JSON.stringify(bodyPayload),
      signal: opts.signal,
    });

  let token = await getValidAccessToken();
  if (!token) {
    throw new BookImportError('Not authenticated to main BookRoom', 401);
  }
  let response = await sendImport(token);
  if (response.status === 401) {
    const refreshed = await refreshSession();
    if (refreshed) {
      token = await getValidAccessToken();
      if (token) {
        response = await sendImport(token);
      }
    }
  }

  if (!response.ok) {
    const problem = (await response.json().catch(() => null)) as {
      type?: string;
      detail?: string;
      title?: string;
    } | null;
    throw new BookImportError(
      problem?.detail ||
        problem?.title ||
        response.statusText ||
        `Import failed (${response.status})`,
      response.status,
      problem?.type,
    );
  }

  return (await response.json()) as ServerBook;
}

async function uploadBookMultipartToPrimary(opts: {
  file: Blob;
  filename: string;
  metadata?: ImportBookMetadataPayload;
  cover?: Blob | null;
  signal?: AbortSignal;
}): Promise<ServerBook> {
  const base = getBaseUrl();
  if (!base) {
    throw new BookImportError('BookRoom server not configured', 0);
  }

  const buildForm = () => {
    const form = new FormData();
    form.append('file', opts.file, opts.filename);
    if (opts.metadata) {
      form.append('metadata', JSON.stringify(opts.metadata));
    }
    if (opts.cover && opts.cover.size > 0) {
      form.append('cover', opts.cover, 'cover.jpg');
    }
    return form;
  };

  const sendUpload = async (token: string): Promise<Response> =>
    fetch(`${base}/api/v1/books`, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: buildForm(),
      signal: opts.signal,
    });

  let token = await getValidAccessToken();
  if (!token) {
    throw new BookImportError('Not authenticated to main BookRoom', 401);
  }
  let response = await sendUpload(token);
  if (response.status === 401) {
    const refreshed = await refreshSession();
    if (refreshed) {
      token = await getValidAccessToken();
      if (token) {
        response = await sendUpload(token);
      }
    }
  }
  if (!response.ok) {
    const problem = (await response.json().catch(() => null)) as {
      type?: string;
      detail?: string;
      title?: string;
    } | null;
    throw new BookImportError(
      problem?.detail ||
        problem?.title ||
        response.statusText ||
        `Upload failed (${response.status})`,
      response.status,
      problem?.type,
    );
  }
  return (await response.json()) as ServerBook;
}

function mergeExternalMetadataOntoLocalBook(book: Book, candidate: SearchCandidate): Book {
  const srcMeta = candidate.metadata;
  if (!srcMeta) return book;
  const nextMeta: BookMetadata = {
    ...(book.metadata ?? { title: book.title, author: book.author, language: '' }),
  };
  const srcTitle = srcMeta.title ? formatTitle(srcMeta.title) : '';
  if (srcTitle && (!nextMeta.title || nextMeta.title === book.hash)) {
    nextMeta.title = srcTitle;
    book.title = srcTitle;
  }
  if (srcMeta.author && !nextMeta.author) {
    nextMeta.author = srcMeta.author;
    book.author = typeof srcMeta.author === 'string' ? srcMeta.author : book.author;
  }
  if (srcMeta.description && !nextMeta.description) nextMeta.description = srcMeta.description;
  if (srcMeta.series && !nextMeta.series) nextMeta.series = srcMeta.series;
  if (srcMeta.seriesIndex != null && nextMeta.seriesIndex == null) {
    nextMeta.seriesIndex = srcMeta.seriesIndex;
  }
  if (srcMeta.publisher && !nextMeta.publisher) nextMeta.publisher = srcMeta.publisher;
  if (srcMeta.published && !nextMeta.published) nextMeta.published = srcMeta.published;
  if (srcMeta.language && !nextMeta.language) nextMeta.language = srcMeta.language;
  if (srcMeta.isbn && !nextMeta.isbn) {
    nextMeta.isbn = srcMeta.isbn;
    nextMeta.identifier = nextMeta.identifier || srcMeta.isbn;
  }
  if (candidate.tags?.length && (!book.tags || book.tags.length === 0)) {
    book.tags = [...candidate.tags];
  }
  book.metadata = nextMeta;
  return book;
}

async function streamResponseToCacheFile(
  response: Response,
  appService: AppService,
  filename: string,
): Promise<{ path: string; blob?: Blob }> {
  const cacheFilename = `ext_import_${uniqueId()}_${filename}`;
  const dstPath = await appService.resolveFilePath(cacheFilename, 'Cache');

  if (isTauriAppPlatform() && response.body) {
    try {
      const { writeFile } = await import('@tauri-apps/plugin-fs');
      await writeFile(dstPath, response.body);
      return { path: dstPath };
    } catch {
      // Fallback to writeFile via appService if plugin-fs stream is unavailable in test/mock env
    }
  }

  const blob = await response.blob();
  const buf = await blob.arrayBuffer();
  await appService.writeFile(dstPath, 'None', buf);
  return { path: dstPath, blob };
}

async function finalizePrimaryServerBook(
  returned: ServerBook,
  params: ImportCandidateParams,
  localDownloadedAt?: number,
): Promise<Book> {
  const { appService, envConfig, shelfName, groupId } = params;
  const synth = serverBookToBook(returned);
  if (localDownloadedAt) {
    synth.downloadedAt = localDownloadedAt;
  }
  const existingLocal = useLibraryStore.getState().getBookByHash(returned.hash);
  const hydrated =
    existingLocal && !existingLocal.deletedAt
      ? { ...existingLocal }
      : await hydrateServerBook(synth, existingLocal);

  if (localDownloadedAt && !hydrated.downloadedAt) {
    hydrated.downloadedAt = localDownloadedAt;
  }
  if (shelfName) {
    const resolvedGroupId = groupId ?? md5Fingerprint(shelfName);
    if (hydrated.groupName !== shelfName || hydrated.groupId !== resolvedGroupId) {
      setBookGroup(hydrated, resolvedGroupId, shelfName);
    }
  }
  if (returned.hasCover) {
    registerBookSourceMeta(hydrated, {
      sourceId: PRIMARY_SOURCE_ID,
      hasCover: returned.hasCover,
      size: returned.size,
    });
    void fetchServerBookCoverUrl(returned.hash).catch(() => {});
    if (hydrated.coverHash && !hydrated.coverDownloadedAt) {
      await appService.downloadBookCovers([hydrated]).catch(() => {});
      hydrated.coverImageUrl = await appService.generateCoverImageUrl(hydrated);
    }
  }
  await useLibraryStore.getState().upsertBook(envConfig, hydrated);
  return hydrated;
}

/**
 * Unified import pipeline for external search candidates:
 * 1. If current remote is `bookroom` and user is signed in, try server-side pull
 *    (`POST /api/v1/books/import` with metadata & coverUrl, NO expectedHash).
 * 2. Automatically fall back on 404 / 422 ssrf-blocked / 502 / 504 / network failure,
 *    or when current remote is not BookRoom / not signed in:
 *    - Download external file (streaming to Cache on Tauri to prevent OOM) + cover
 *    - If BookRoom remote: upload via `POST /api/v1/books` (with metadata + cover parts)
 *      and ingest locally so reading doesn't re-download
 *    - If local/file-sync remote: `ingestFile` into current remote with metadata & cover.
 */
export async function importExternalCandidate(
  params: ImportCandidateParams,
): Promise<ImportCandidateResult> {
  const { candidate, appService, envConfig, settings, shelfName, groupId, readingStatus, signal } =
    params;
  const source = candidate.source;
  if (!source) {
    throw new BookImportError('Missing external search source', 400);
  }

  const currentRemote = getCurrentRemote(settings);
  const isBookRoomTarget = currentRemote === 'bookroom' && !!getSession();

  // 1. Primary path: server-side streaming import via POST /api/v1/books/import
  if (isBookRoomTarget) {
    try {
      const returned = await postPrimaryBookImport(candidate, {
        shelfName,
        readingStatus,
        signal,
      });
      const book = await finalizePrimaryServerBook(returned, params);
      return { book, via: 'server-import' };
    } catch (err) {
      if (signal?.aborted) throw err;
      if (err instanceof BookImportError) {
        if (!shouldFallbackImport(err.status, err.problemType)) {
          throw err;
        }
      }
      // Network/TypeError or fallback HTTP code -> fall through to client-side transfer.
    }
  }

  // 2. Fallback / Non-BookRoom path: download externally
  const safeFilename = buildCandidateFilename(candidate);
  const [bookResponse, coverBlob] = await Promise.all([
    downloadExternalBookResponse(source, {
      bookId: candidate.bookId,
      filePath: candidate.filePath,
      signal,
    }),
    candidate.hasCover
      ? fetchExternalBookCoverBlob(source, candidate.bookId, {
          coverPath: candidate.coverPath,
          signal,
        }).catch(() => null)
      : Promise.resolve(null),
  ]);

  let tempCachePath: string | null = null;
  try {
    let ingestTarget: File | string;
    let uploadBlob: Blob | undefined;

    if (isTauriAppPlatform()) {
      const streamed = await streamResponseToCacheFile(bookResponse, appService, safeFilename);
      tempCachePath = streamed.path;
      ingestTarget = streamed.path;
      uploadBlob = streamed.blob;
    } else {
      const blob = await bookResponse.blob();
      const file = new File([blob], safeFilename, {
        type: blob.type || 'application/octet-stream',
      });
      ingestTarget = file;
      uploadBlob = file;
    }

    if (isBookRoomTarget) {
      // Read bytes only if Tauri streamed to disk and we need to upload multipart.
      if (!uploadBlob && tempCachePath) {
        const data = (await appService.readFile(tempCachePath, 'None', 'binary')) as ArrayBuffer;
        uploadBlob = new Blob([data]);
      }
      const returned = await uploadBookMultipartToPrimary({
        file: uploadBlob!,
        filename: safeFilename,
        metadata: buildImportMetadataPayload(candidate),
        cover: coverBlob,
        signal,
      });
      if (shelfName || readingStatus) {
        await setServerBookState(
          returned.hash,
          {
            ...(shelfName ? { shelf: shelfName } : {}),
            ...(readingStatus ? { readingStatus } : {}),
          },
          { signal },
        ).catch(() => {});
      }

      // Also persist locally so opening to read reuses the downloaded copy without a second fetch.
      const currentBooks = [...useLibraryStore.getState().library];
      const ingested = await ingestFile(
        {
          file: ingestTarget,
          books: currentBooks,
          groupId: shelfName ? (groupId ?? md5Fingerprint(shelfName)) : groupId,
          groupName: shelfName,
          forceUpload: false,
        },
        {
          appService,
          settings: {
            ...settings,
            syncCategories: { ...settings.syncCategories, book: false },
          },
          isLoggedIn: true,
        },
      ).catch(() => null);

      if (ingested && coverBlob && coverBlob.size > 0 && !ingested.coverHash) {
        const coverBuf = await coverBlob.arrayBuffer();
        await appService.writeFile(getCoverFilename(ingested), 'Books', coverBuf).catch(() => {});
      }

      const book = await finalizePrimaryServerBook(
        returned,
        params,
        ingested?.downloadedAt ?? Date.now(),
      );
      return { book, via: 'client-upload' };
    }

    // Non-BookRoom remote (local / webdav / s3 / gdrive / onedrive / icloud / opds)
    const currentBooks = [...useLibraryStore.getState().library];
    const resolvedGroupId = shelfName ? (groupId ?? md5Fingerprint(shelfName)) : groupId;
    const ingested = await ingestFile(
      {
        file: ingestTarget,
        books: currentBooks,
        groupId: resolvedGroupId,
        groupName: shelfName,
      },
      {
        appService,
        settings,
        isLoggedIn: !!getSession(),
      },
    );
    if (!ingested) {
      throw new BookImportError('Failed to import downloaded book', 500);
    }

    ingested.remote = importRemote(settings);
    mergeExternalMetadataOntoLocalBook(ingested, candidate);

    if (coverBlob && coverBlob.size > 0 && !ingested.coverHash) {
      const coverBuf = await coverBlob.arrayBuffer();
      await appService.writeFile(getCoverFilename(ingested), 'Books', coverBuf);
      ingested.coverHash = await appService.computeCoverHash(ingested);
      ingested.coverImageUrl = await appService.generateCoverImageUrl(ingested);
      ingested.coverDownloadedAt = Date.now();
    }

    await useLibraryStore.getState().upsertBook(envConfig, ingested);
    return { book: ingested, via: 'local-ingest' };
  } finally {
    if (tempCachePath) {
      await appService.deleteFile(tempCachePath, 'None').catch(() => {});
    }
  }
}
