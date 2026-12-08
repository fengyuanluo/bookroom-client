import { createBasicAuth, fetchWithAuth, upstreamAuthHeader } from '@/app/opds/utils/opdsReq';
import { looksLikeXMLContent, resolveURL } from '@/app/opds/utils/opdsUtils';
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
  applyFormatOverrideToPath,
  downloadExternalBookResponse,
  fetchExternalBookCoverBlob,
  getExternalBook,
  resolveExternalFullUrl,
} from '@/services/bookroom/externalClient';
import { ExternalSourceError } from '@/services/bookroom/externalTransport';
import {
  getValidExternalAccessToken,
  isAnonymousSearchSource,
  refreshExternalTokenOn401,
} from '@/services/bookroom/externalSession';
import { getSession, getValidAccessToken, refreshSession } from '@/services/bookroom/session';
import { getBaseUrl, isTauriAppPlatform, isWebAppPlatform } from '@/services/environment';
import { ingestFile } from '@/services/ingestService';
import {
  getPopularCatalogCredentials,
  POPULAR_OPDS_SOURCE_ID,
} from '@/services/opds/popularCatalogs';
import { getCurrentRemote, importRemote } from '@/services/remote';
import {
  detectOpdsAcquisitionFormat,
  parseOPDSSearchFeed,
  resolveResponseBaseUrl,
} from '@/services/search/providers/opdsSearchProvider';
import type {
  SearchBookAlternate,
  SearchCandidate,
  SearchServerBook,
} from '@/services/search/types';
import { useLibraryStore } from '@/store/libraryStore';
import type { Book, BookFormat, ReadingStatus } from '@/types/book';
import type { OPDSCatalog } from '@/types/opds';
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
  formatOverride?: 'txt' | 'epub';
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

const shouldFallbackPopularOpdsImport = (status?: number): boolean => {
  if (!status || status === 0) return true;
  return status === 403 || status === 404 || status === 422 || status === 502 || status === 504;
};

const extractDirectDownloadFromHtml = (
  html: string,
  baseURL: string,
): { url: string; format: BookFormat } | null => {
  if (typeof DOMParser === 'undefined') return null;
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const anchors = Array.from(doc.querySelectorAll<HTMLAnchorElement>('a[href]'));
  const candidates: Array<{ url: string; format: BookFormat; rank: number }> = [];
  const rankMap: Record<string, number> = {
    EPUB: 0,
    AZW3: 1,
    MOBI: 2,
    AZW: 3,
    FB2: 4,
    FBZ: 5,
    PDF: 6,
    CBZ: 7,
    TXT: 8,
  };

  for (const a of anchors) {
    const rawHref = a.getAttribute('href')?.trim();
    if (!rawHref || rawHref.startsWith('#') || rawHref.startsWith('javascript:')) continue;
    const resolved = resolveURL(rawHref, baseURL);
    if (!resolved) continue;
    const label = `${a.textContent ?? ''} ${a.getAttribute('title') ?? ''}`.trim();
    const fmt = detectOpdsAcquisitionFormat({
      href: resolved,
      type: a.getAttribute('type') ?? undefined,
      title: label,
    });
    if (!fmt || fmt === 'HTML' || fmt === 'MD') continue;

    const looksLikeFileOrDownload =
      /\.(?:epub3?|azw3?|mobi|fb2(?:\.zip)?|fbz|pdf|cbz|txt)(?:[?#]|$)/i.test(resolved) ||
      /[?&]format=/i.test(resolved) ||
      a.hasAttribute('download') ||
      /\/(?:download|get|ebooks)(?:\/|$|[?#])/i.test(resolved);
    if (!looksLikeFileOrDownload) continue;

    candidates.push({ url: resolved, format: fmt, rank: rankMap[fmt] ?? 99 });
  }

  candidates.sort((a, b) => a.rank - b.rank);
  return candidates[0] ? { url: candidates[0].url, format: candidates[0].format } : null;
};

async function resolvePopularOPDSCandidate(
  candidate: SearchCandidate,
  savedCatalogs: OPDSCatalog[] | undefined,
  formatOverride?: 'txt' | 'epub',
  signal?: AbortSignal,
): Promise<SearchCandidate> {
  const detailTarget = candidate.detailPath ?? candidate.detailUrl;
  if (!detailTarget || candidate.directDownload !== false) {
    return candidate;
  }

  if (
    candidate.topSourceId !== POPULAR_OPDS_SOURCE_ID &&
    candidate.source &&
    detailTarget.startsWith('/')
  ) {
    const detailed = (await getExternalBook(
      candidate.source,
      candidate.bookId,
      signal,
    )) as SearchServerBook;
    const alts = (detailed.alternates ?? []) as SearchBookAlternate[];
    const directAlts = alts.filter((a) => a.directDownload !== false && a.filePath);
    const preferredAlt =
      (formatOverride
        ? directAlts.find((a) => a.format?.toUpperCase() === formatOverride.toUpperCase())
        : undefined) ??
      directAlts.find((a) => a.format?.toUpperCase() === candidate.format.toUpperCase()) ??
      directAlts[0];
    const resolvedFilePath = preferredAlt?.filePath ?? detailed.filePath;
    if (resolvedFilePath) {
      return {
        ...candidate,
        format: (
          preferredAlt?.format ??
          detailed.format ??
          candidate.format
        ).toUpperCase() as BookFormat,
        filePath: resolvedFilePath,
        coverPath: candidate.coverPath ?? preferredAlt?.coverPath ?? detailed.coverPath,
        hasCover: Boolean(candidate.coverPath ?? preferredAlt?.coverPath ?? detailed.coverPath),
        directDownload: true,
        detailPath: undefined,
        detailUrl: undefined,
      };
    }
  }

  const detailUrl = detailTarget;
  const creds = getPopularCatalogCredentials(detailUrl, savedCatalogs);
  const useProxy = isWebAppPlatform();
  const extraHeaders: Record<string, string> = {};
  if (creds.username && !creds.password) {
    extraHeaders[upstreamAuthHeader(useProxy)] = createBasicAuth(creds.username, '');
  }

  const res = await fetchWithAuth(
    detailUrl,
    creds.username,
    creds.password,
    useProxy,
    { signal, headers: extraHeaders },
    creds.customHeaders,
    Boolean(creds.allowSelfSignedCert),
  );
  if (!res.ok) {
    throw new BookImportError(
      `Failed to resolve catalog entry (HTTP ${res.status})`,
      res.status === 401 ? 401 : 400,
    );
  }

  const text = await res.text();
  const baseURL = resolveResponseBaseUrl(res, detailUrl);
  const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
  const looksLikeHtmlDoc =
    contentType.includes('text/html') || /^\s*(?:<!doctype\s+html|<html[\s>])/i.test(text);

  if (!looksLikeHtmlDoc && looksLikeXMLContent(text)) {
    const parsed = parseOPDSSearchFeed(text, baseURL, {
      id: candidate.subSourceId || 'opds',
      name: candidate.subSourceName || candidate.topSourceName,
    });
    const item = parsed.items[0];
    const directAlts =
      item?.alternates?.filter((a) => a.directDownload !== false && a.filePath) ?? [];
    if (directAlts.length > 0) {
      const preferredAlt =
        (formatOverride
          ? directAlts.find((a) => a.format?.toUpperCase() === formatOverride.toUpperCase())
          : undefined) ?? directAlts[0]!;
      return {
        ...candidate,
        format: (
          preferredAlt.format ??
          item?.format ??
          candidate.format
        ).toUpperCase() as BookFormat,
        filePath: preferredAlt.filePath,
        coverPath: candidate.coverPath ?? preferredAlt.coverPath ?? item?.coverPath,
        hasCover: Boolean(candidate.coverPath ?? preferredAlt.coverPath ?? item?.coverPath),
        directDownload: true,
        detailPath: undefined,
        detailUrl: undefined,
      };
    }
  }

  const direct = extractDirectDownloadFromHtml(text, baseURL);
  if (direct) {
    return {
      ...candidate,
      format: direct.format,
      filePath: direct.url,
      directDownload: true,
      detailPath: undefined,
      detailUrl: undefined,
    };
  }

  throw new BookImportError(
    'This catalog entry does not provide a direct download link. Please open it in the OPDS browser or publisher website.',
    400,
  );
}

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

const resolveCandidateFormat = (
  candidate: SearchCandidate,
  formatOverride?: 'txt' | 'epub',
): BookFormat => {
  const raw = (formatOverride ?? candidate.format ?? 'EPUB').toUpperCase();
  return raw as BookFormat;
};

const buildCandidateFilename = (
  candidate: SearchCandidate,
  formatOverride?: 'txt' | 'epub',
): string => {
  const fmt = resolveCandidateFormat(candidate, formatOverride);
  const ext = EXTS[fmt] || fmt.toLowerCase() || 'epub';
  const base = makeSafeFilename(candidate.title || candidate.bookId || 'book');
  return `${base}.${ext}`;
};

const isSameUrlOrigin = (a: string, b: string): boolean => {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
};

const computeImportIdempotencyKey = (
  candidate: SearchCandidate,
  url: string,
  filename: string,
  shelfName?: string,
): string =>
  md5Fingerprint(
    [candidate.topSourceId, candidate.bookId, url, filename, shelfName ?? ''].join('\0'),
  );

async function postPrimaryBookImport(
  candidate: SearchCandidate,
  opts: {
    shelfName?: string;
    readingStatus?: ReadingStatus;
    formatOverride?: 'txt' | 'epub';
    savedOpdsCatalogs?: OPDSCatalog[];
    idempotencyKey?: string;
    signal?: AbortSignal;
  },
): Promise<ServerBook> {
  const base = getBaseUrl();
  if (!base) {
    throw new BookImportError('BookRoom server not configured', 0);
  }
  const source = candidate.source;
  if (!source) {
    throw new BookImportError('Missing external search source', 400);
  }

  const rawFilePath = applyFormatOverrideToPath(
    candidate.filePath ?? `/api/v1/books/${encodeURIComponent(candidate.bookId)}/file`,
    opts.formatOverride,
  );
  const fileUrl = resolveExternalFullUrl(source.url, rawFilePath);
  const coverUrl = candidate.hasCover
    ? resolveExternalFullUrl(
        source.url,
        candidate.coverPath ?? `/api/v1/books/${encodeURIComponent(candidate.bookId)}/cover`,
      )
    : undefined;
  const sameFileOrigin = isSameUrlOrigin(fileUrl, source.url);

  let usedExtToken: string | null = null;
  let extHeaders: Record<string, string> | undefined;
  if (candidate.topSourceId === POPULAR_OPDS_SOURCE_ID) {
    const opdsCreds = getPopularCatalogCredentials(fileUrl, opts.savedOpdsCatalogs);
    const merged: Record<string, string> = { ...(opdsCreds.customHeaders ?? {}) };
    if (opdsCreds.username) {
      merged['Authorization'] = createBasicAuth(opdsCreds.username, opdsCreds.password ?? '');
    }
    if (Object.keys(merged).length > 0) {
      extHeaders = merged;
    }
  } else if (!isAnonymousSearchSource(source) && sameFileOrigin) {
    usedExtToken = await getValidExternalAccessToken(source);
    if (usedExtToken) {
      extHeaders = { Authorization: `Bearer ${usedExtToken}` };
    }
  }

  const effectiveFormat = resolveCandidateFormat(candidate, opts.formatOverride);
  const bodyPayload: Record<string, unknown> = {
    url: fileUrl,
    filename: buildCandidateFilename(candidate, opts.formatOverride),
    format: effectiveFormat,
    materialize: true,
    readingStatus: opts.readingStatus ?? 'unread',
  };
  if (coverUrl) bodyPayload['coverUrl'] = coverUrl;
  if (extHeaders) bodyPayload['headers'] = extHeaders;
  if (opts.shelfName) bodyPayload['shelf'] = opts.shelfName;
  const metadata = buildImportMetadataPayload(candidate);
  if (metadata) bodyPayload['metadata'] = metadata;
  // Note: intentionally NEVER send expectedHash because external IDs may not be real partialMD5.

  const idempotencyKey =
    opts.idempotencyKey ??
    computeImportIdempotencyKey(
      candidate,
      fileUrl,
      buildCandidateFilename(candidate, opts.formatOverride),
      opts.shelfName,
    );

  const sendImport = async (mainToken: string): Promise<Response> =>
    fetch(`${base}/api/v1/books/import`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${mainToken}`,
        'Idempotency-Key': idempotencyKey,
      },
      body: JSON.stringify(bodyPayload),
      signal: opts.signal,
    });

  const initialToken = await getValidAccessToken();
  if (!initialToken) {
    throw new BookImportError('Not authenticated to main BookRoom', 401);
  }
  let token: string = initialToken;
  let response = await sendImport(token);
  if (response.status === 401 && response.headers.get('X-Proxy-Upstream-Status') !== '401') {
    const refreshed = await refreshSession();
    if (refreshed) {
      const nextToken = await getValidAccessToken();
      if (nextToken) {
        token = nextToken;
        response = await sendImport(token);
      }
    }
  }

  if (!response.ok) {
    let problem = (await response.json().catch(() => null)) as {
      type?: string;
      detail?: string;
      title?: string;
    } | null;

    // If server import failed with upstream 401, refresh the external source token ONCE
    // and retry server import before considering fallback.
    const msgText = `${problem?.detail ?? ''} ${problem?.title ?? ''}`;
    const isUpstream401 =
      !isAnonymousSearchSource(source) &&
      sameFileOrigin &&
      (response.headers.get('X-Proxy-Upstream-Status') === '401' ||
        ((response.status === 502 || response.status === 401) &&
          (/\b401\b/.test(msgText) || problem?.type?.includes('upstream-auth'))));

    if (isUpstream401) {
      const nextExtToken = await refreshExternalTokenOn401(source, usedExtToken);
      if (nextExtToken) {
        bodyPayload['headers'] = {
          ...(extHeaders ?? {}),
          Authorization: `Bearer ${nextExtToken}`,
        };
        response = await sendImport(token);
        if (!response.ok) {
          problem = (await response.json().catch(() => null)) as {
            type?: string;
            detail?: string;
            title?: string;
          } | null;
        }
      }
    }

    if (!response.ok) {
      const defaultMsg =
        response.status === 502 || response.status === 504 || response.status === 422
          ? 'Upstream source failed or is incomplete. Please try switching to another source.'
          : response.statusText || `Import failed (${response.status})`;
      throw new BookImportError(
        problem?.detail || problem?.title || defaultMsg,
        response.status,
        problem?.type,
      );
    }
  }

  return (await response.json()) as ServerBook;
}

async function uploadBookMultipartToPrimary(opts: {
  file: Blob;
  filename: string;
  metadata?: ImportBookMetadataPayload;
  cover?: Blob | null;
  idempotencyKey?: string;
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
        ...(opts.idempotencyKey ? { 'Idempotency-Key': opts.idempotencyKey } : {}),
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

const UNKNOWN_AUTHOR_PLACEHOLDERS = new Set(['', 'unknown', '未知', '佚名', '匿名']);

const isMissingOrPlaceholderAuthor = (author?: string): boolean =>
  !author || UNKNOWN_AUTHOR_PLACEHOLDERS.has(author.trim().toLowerCase());

function mergeExternalMetadataOntoLocalBook(book: Book, candidate: SearchCandidate): Book {
  const srcMeta = candidate.metadata;
  const nextMeta: BookMetadata = {
    ...(book.metadata ?? { title: book.title, author: book.author, language: '' }),
  };
  const srcTitle = srcMeta?.title ? formatTitle(srcMeta.title) : candidate.title;
  if (srcTitle && (!nextMeta.title || nextMeta.title === book.hash)) {
    nextMeta.title = srcTitle;
    book.title = srcTitle;
  } else if (srcTitle && (!book.title || book.title === book.hash)) {
    book.title = srcTitle;
  }
  const candidateAuthor = srcMeta?.author
    ? String(srcMeta.author)
    : candidate.authors.length
      ? candidate.authors.join(', ')
      : '';
  if (candidateAuthor && isMissingOrPlaceholderAuthor(book.author)) {
    nextMeta.author = candidateAuthor;
    book.author = candidateAuthor;
  } else if (srcMeta?.author && !nextMeta.author) {
    nextMeta.author = srcMeta.author;
  }
  if (srcMeta?.description && !nextMeta.description) nextMeta.description = srcMeta.description;
  if (srcMeta?.series && !nextMeta.series) nextMeta.series = srcMeta.series;
  if (srcMeta?.seriesIndex != null && nextMeta.seriesIndex == null) {
    nextMeta.seriesIndex = srcMeta.seriesIndex;
  }
  if (srcMeta?.publisher && !nextMeta.publisher) nextMeta.publisher = srcMeta.publisher;
  if (srcMeta?.published && !nextMeta.published) nextMeta.published = srcMeta.published;
  if (srcMeta?.language && !nextMeta.language) nextMeta.language = srcMeta.language;
  if (srcMeta?.isbn && !nextMeta.isbn) {
    nextMeta.isbn = srcMeta.isbn;
    nextMeta.identifier = nextMeta.identifier || srcMeta.isbn;
  }
  if (candidate.tags?.length) {
    const mergedTags = [...(book.tags ?? [])];
    for (const t of candidate.tags) {
      if (t && !mergedTags.includes(t)) mergedTags.push(t);
    }
    book.tags = mergedTags;
  }
  book.metadata = nextMeta;
  return book;
}

function mergeServerBookMetadataOntoLocalBook(target: Book, synth: Book): Book {
  const nextMeta: BookMetadata = {
    ...(target.metadata ?? { title: target.title, author: target.author, language: '' }),
  };
  const synthMeta = synth.metadata;
  if (synth.title && (!target.title || target.title === target.hash)) {
    target.title = synth.title;
    nextMeta.title = synth.title;
  }
  if (synth.author && isMissingOrPlaceholderAuthor(target.author)) {
    target.author = synth.author;
    nextMeta.author = synth.author;
  }
  if (synthMeta) {
    if (synthMeta.description && !nextMeta.description)
      nextMeta.description = synthMeta.description;
    if (synthMeta.series && !nextMeta.series) nextMeta.series = synthMeta.series;
    if (synthMeta.seriesIndex != null && nextMeta.seriesIndex == null) {
      nextMeta.seriesIndex = synthMeta.seriesIndex;
    }
    if (synthMeta.publisher && !nextMeta.publisher) nextMeta.publisher = synthMeta.publisher;
    if (synthMeta.published && !nextMeta.published) nextMeta.published = synthMeta.published;
    if (synthMeta.language && !nextMeta.language) nextMeta.language = synthMeta.language;
    if (synthMeta.isbn && !nextMeta.isbn) {
      nextMeta.isbn = synthMeta.isbn;
      nextMeta.identifier = nextMeta.identifier || synthMeta.isbn;
    }
  }
  if (synth.tags?.length) {
    const mergedTags = [...(target.tags ?? [])];
    for (const t of synth.tags) {
      if (t && !mergedTags.includes(t)) mergedTags.push(t);
    }
    target.tags = mergedTags;
  }
  if (!target.pageCount && synth.pageCount) target.pageCount = synth.pageCount;
  if (!target.uploadedAt && synth.uploadedAt) target.uploadedAt = synth.uploadedAt;
  if (!target.syncedAt && synth.syncedAt) target.syncedAt = synth.syncedAt;
  if (!target.coverHash && synth.coverHash) target.coverHash = synth.coverHash;
  target.metadata = nextMeta;
  target.updatedAt = Math.max(target.updatedAt ?? 0, synth.updatedAt ?? 0, Date.now());
  return target;
}

async function streamResponseToCacheFile(
  response: Response,
  appService: AppService,
  filename: string,
  needBlob: boolean,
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

  const buf = await response.arrayBuffer();
  await appService.writeFile(dstPath, 'None', buf);
  return needBlob ? { path: dstPath, blob: new Blob([buf]) } : { path: dstPath };
}

async function finalizePrimaryServerBook(
  returned: ServerBook,
  params: ImportCandidateParams,
  localDownloadedAt?: number,
  localCover?: { coverHash?: string | null; coverImageUrl?: string; coverDownloadedAt?: number },
  clearLocalDownloadState = false,
): Promise<Book> {
  const { appService, envConfig, shelfName, groupId, candidate } = params;
  const synth = serverBookToBook(returned);
  if (localDownloadedAt) {
    synth.downloadedAt = localDownloadedAt;
  }
  const existingLocal = useLibraryStore.getState().getBookByHash(returned.hash);
  let hydrated: Book;
  if (existingLocal && !existingLocal.deletedAt) {
    hydrated = mergeServerBookMetadataOntoLocalBook({ ...existingLocal }, synth);
    mergeExternalMetadataOntoLocalBook(hydrated, candidate);
  } else {
    hydrated = await hydrateServerBook(synth, existingLocal);
    mergeExternalMetadataOntoLocalBook(hydrated, candidate);
  }

  // BookRoom target imports always belong to `bookroom` remote regardless of local settings (`CLI-SEARCH-012`).
  hydrated.remote = 'bookroom';

  if (clearLocalDownloadState) {
    hydrated.downloadedAt = undefined;
  } else if (localDownloadedAt && !hydrated.downloadedAt) {
    hydrated.downloadedAt = localDownloadedAt;
  }
  if (localCover) {
    if (!hydrated.coverHash && localCover.coverHash) hydrated.coverHash = localCover.coverHash;
    if (!hydrated.coverImageUrl && localCover.coverImageUrl) {
      hydrated.coverImageUrl = localCover.coverImageUrl;
    }
    if (!hydrated.coverDownloadedAt && localCover.coverDownloadedAt) {
      hydrated.coverDownloadedAt = localCover.coverDownloadedAt;
    }
  }
  if (shelfName) {
    const resolvedGroupId = groupId ?? md5Fingerprint(shelfName);
    if (hydrated.groupName !== shelfName || hydrated.groupId !== resolvedGroupId) {
      setBookGroup(hydrated, resolvedGroupId, shelfName);
    }
  }
  if (returned.hasCover) {
    const resolvedCoverHash = hydrated.coverHash ?? returned.coverHash ?? null;
    registerBookSourceMeta(hydrated, {
      sourceId: PRIMARY_SOURCE_ID,
      hasCover: returned.hasCover,
      coverHash: resolvedCoverHash,
      size: returned.size,
    });
    void fetchServerBookCoverUrl(returned.hash, PRIMARY_SOURCE_ID, undefined, {
      coverHash: resolvedCoverHash,
    }).catch(() => {});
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
  const { appService, envConfig, settings, shelfName, groupId, readingStatus, signal } = params;
  const effectiveFormatOverride = params.formatOverride ?? params.candidate.formatOverride;
  const candidate = await resolvePopularOPDSCandidate(
    params.candidate,
    settings.opdsCatalogs,
    effectiveFormatOverride,
    signal,
  );
  const source = candidate.source;
  if (!source) {
    throw new BookImportError('Missing external search source', 400);
  }

  const currentRemote = getCurrentRemote(settings);
  const isBookRoomTarget = currentRemote === 'bookroom' && !!getSession();
  const safeFilename = buildCandidateFilename(candidate, effectiveFormatOverride);
  const rawFileUrlForKey = resolveExternalFullUrl(
    source.url,
    applyFormatOverrideToPath(
      candidate.filePath ?? `/api/v1/books/${encodeURIComponent(candidate.bookId)}/file`,
      effectiveFormatOverride,
    ),
  );
  const importIdempotencyKey = computeImportIdempotencyKey(
    candidate,
    rawFileUrlForKey,
    safeFilename,
    shelfName,
  );

  // 1. Primary path: server-side streaming import via POST /api/v1/books/import
  if (isBookRoomTarget) {
    try {
      const returned = await postPrimaryBookImport(candidate, {
        shelfName,
        readingStatus,
        formatOverride: effectiveFormatOverride,
        savedOpdsCatalogs: settings.opdsCatalogs,
        idempotencyKey: importIdempotencyKey,
        signal,
      });
      const book = await finalizePrimaryServerBook(returned, { ...params, candidate });
      return { book, via: 'server-import' };
    } catch (err) {
      if (signal?.aborted) throw err;
      if (err instanceof ExternalSourceError) {
        throw err;
      }
      if (err instanceof BookImportError) {
        const allowFallback =
          candidate.topSourceId === POPULAR_OPDS_SOURCE_ID
            ? shouldFallbackPopularOpdsImport(err.status)
            : shouldFallbackImport(err.status, err.problemType);
        if (!allowFallback) {
          throw err;
        }
      }
      // Network/TypeError or fallback HTTP code -> fall through to client-side transfer.
    }
  }

  // 2. Fallback / Non-BookRoom path: download externally
  const [bookResponse, coverBlob] = await Promise.all([
    downloadExternalBookResponse(source, {
      bookId: candidate.bookId,
      filePath: candidate.filePath,
      formatOverride: effectiveFormatOverride,
      savedOpdsCatalogs: settings.opdsCatalogs,
      signal,
    }),
    candidate.hasCover
      ? fetchExternalBookCoverBlob(source, candidate.bookId, {
          coverPath: candidate.coverPath,
          savedOpdsCatalogs: settings.opdsCatalogs,
          signal,
        }).catch(() => null)
      : Promise.resolve(null),
  ]);

  let tempCachePath: string | null = null;
  try {
    let ingestTarget: File | string;
    let uploadBlob: Blob | undefined;

    if (isTauriAppPlatform()) {
      const streamed = await streamResponseToCacheFile(
        bookResponse,
        appService,
        safeFilename,
        isBookRoomTarget,
      );
      tempCachePath = streamed.path;
      ingestTarget = streamed.path;
      uploadBlob = streamed.blob;
    } else {
      const blob = await bookResponse.blob();
      const file = new File([blob], safeFilename, {
        type: blob.type || 'application/octet-stream',
      });
      ingestTarget = file;
      uploadBlob = isBookRoomTarget ? file : undefined;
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
        idempotencyKey: importIdempotencyKey,
        signal,
      });
      // Release full file buffer reference immediately after upload completes (`CLI-SEARCH-011`).
      uploadBlob = undefined;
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
      let localIngestFailed = false;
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
            currentRemote: 'bookroom',
            syncCategories: { ...settings.syncCategories, book: false },
          },
          isLoggedIn: true,
        },
      ).catch((err) => {
        localIngestFailed = true;
        console.warn(
          '[importPipeline] Local cache ingest failed after BookRoom upload; clearing downloadedAt:',
          err,
        );
        return null;
      });
      if (ingested) {
        ingested.remote = 'bookroom';
      }

      let localCoverMeta:
        | { coverHash?: string | null; coverImageUrl?: string; coverDownloadedAt?: number }
        | undefined;
      if (ingested && coverBlob && coverBlob.size > 0 && !ingested.coverHash) {
        const coverBuf = await coverBlob.arrayBuffer();
        await appService.writeFile(getCoverFilename(ingested), 'Books', coverBuf).catch(() => {});
        const computedHash = await appService.computeCoverHash(ingested).catch(() => null);
        if (computedHash) {
          ingested.coverHash = computedHash;
          ingested.coverImageUrl = await appService
            .generateCoverImageUrl(ingested)
            .catch(() => undefined);
          ingested.coverDownloadedAt = Date.now();
          localCoverMeta = {
            coverHash: ingested.coverHash,
            coverImageUrl: ingested.coverImageUrl,
            coverDownloadedAt: ingested.coverDownloadedAt,
          };
        }
      }

      const book = await finalizePrimaryServerBook(
        returned,
        { ...params, candidate },
        ingested ? (ingested.downloadedAt ?? Date.now()) : undefined,
        localCoverMeta,
        localIngestFailed || !ingested,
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

    ingested.deletedAt = undefined;
    ingested.remote = importRemote(settings);
    mergeExternalMetadataOntoLocalBook(ingested, candidate);

    if (coverBlob && coverBlob.size > 0 && (!ingested.coverHash || !ingested.coverImageUrl)) {
      const coverBuf = await coverBlob.arrayBuffer();
      await appService.writeFile(getCoverFilename(ingested), 'Books', coverBuf);
      ingested.coverHash = await appService.computeCoverHash(ingested);
      ingested.coverImageUrl = await appService.generateCoverImageUrl(ingested);
      ingested.coverDownloadedAt = Date.now();
    } else if (ingested.coverHash && !ingested.coverImageUrl) {
      ingested.coverImageUrl = await appService
        .generateCoverImageUrl(ingested)
        .catch(() => undefined);
    }

    await useLibraryStore.getState().upsertBook(envConfig, ingested);
    return { book: ingested, via: 'local-ingest' };
  } finally {
    if (tempCachePath) {
      await appService.deleteFile(tempCachePath, 'None').catch(() => {});
    }
  }
}
