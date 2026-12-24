// Typed client for BookRoom's native API (`/api/v1/*`). Mirrors the authed
// fetch shape in session.ts (plain global fetch, Bearer from the stored
// session); same-origin on web, absolute server origin on native via
// getBaseUrl().
import type { Book, BookFormat, ReadingStatus } from '@/types/book';
import type { DBBook } from '@/types/records';
import { EXTS, type BookMetadata } from '@/libs/document';
import { getBaseUrl } from '@/services/environment';
import { createCoverQueue, type CoverFetchPriority } from '@/services/bookroom/coverQueue';
import * as bookroomSession from '@/services/bookroom/session';
import type {
  Book as ContractBook,
  BookAlternate as ContractBookAlternate,
  BookFile,
  BookPage as ContractBookPage,
  BookSourceLabel as ContractBookSourceLabel,
  BookState as ContractBookState,
  components,
  Problem,
  ProblemCode,
  WorkId,
  WorkType,
} from '@/services/bookroom/contract.gen';

type ContractShelf = components['schemas']['Shelf'];
type ContractTag = components['schemas']['Tag'];
import { SERVER_BOOK_SEARCH_MAX_RESULTS, SERVER_BOOK_SEARCH_PAGE_SIZE } from '@/services/constants';
import { getPrimaryLanguage } from '@/utils/book';
import { fetchWithTimeout } from '@/utils/fetch';
import { md5Fingerprint } from '@/utils/md5';
import { transformBookFromDB } from '@/utils/transform';

export const SERVER_BOOK_SEARCH_MAX_QUERY_LENGTH = 200;
export const PRIMARY_SOURCE_ID = 'primary';

const VALID_READING_STATUSES = new Set<ReadingStatus>([
  'unread',
  'reading',
  'finished',
  'abandoned',
]);

// Runtime metadata for synthesized server-search rows without polluting the
// persisted Book schema. All cover/size tables are keyed by `${sourceId}:${hash}`
// so identical hashes across primary and external sources never collide.
const syntheticServerBooks = new WeakSet<Book>();
const bookSourceIdMap = new WeakMap<Book, string>();
const serverCoverAvailability = new Map<string, boolean>();
const serverCoverHashes = new Map<string, string>();
const serverBookSizes = new Map<string, number>();
const MAX_COVER_META_ENTRIES = 10_000;

interface InFlightCoverEntry {
  promise: Promise<string | null>;
  controller: AbortController;
  subscribers: number;
}

interface CachedCoverEntry {
  url: string;
  coverHash: string | null;
  width: number;
}

export const DEFAULT_THUMBNAIL_COVER_WIDTH = 320;
export const SERVER_COVER_CACHE_MAX = 2_000;
export const COVER_CACHE_STORAGE_NAME = 'readest-covers-v1';
const MAX_PRIMARY_COVER_CONCURRENCY = 6;
const DEFAULT_API_TIMEOUT_MS = 20_000;
const COVER_FETCH_TIMEOUT_MS = 15_000;
const NEGATIVE_COVER_TTL_MS = 30_000;
const SYNC_BOOK_CACHE_TTL_MS = 5_000;

interface InFlightSyncBookEntry {
  promise: Promise<ServerSyncBookFetchResult>;
  controller: AbortController;
  subscribers: number;
}

const serverCoverCache = new Map<string, CachedCoverEntry>();
const serverCoverInFlight = new Map<string, InFlightCoverEntry>();
const serverCoverNegativeCache = new Map<string, number>();
const primaryCoverQueue = createCoverQueue(MAX_PRIMARY_COVER_CONCURRENCY);
let coverCacheEpoch = 0;
let cacheStorageEstimatedCount: number | null = null;
let syncBookCacheEpoch = 0;
const syncBookStatusCache = new Map<
  string,
  { result: ServerSyncBookFetchResult; expiresAt: number }
>();
const syncBookStatusInFlight = new Map<string, InFlightSyncBookEntry>();

try {
  if (typeof bookroomSession.onAccountReset === 'function') {
    bookroomSession.onAccountReset(() => {
      clearServerBookCoverCache();
      syncBookCacheEpoch += 1;
      syncBookStatusCache.clear();
      for (const entry of syncBookStatusInFlight.values()) {
        entry.controller.abort();
      }
      syncBookStatusInFlight.clear();
    });
  }
} catch {
  // Partial unit-test mocks may omit onAccountReset.
}

const getCoverAccountScope = (): string => {
  const session = bookroomSession.getSession?.();
  const userScope = session?.user?.id || 'anon';
  const base = getBaseUrl() || 'local';
  return `${userScope}@${base}`;
};

const makeCoverRamCacheKey = (
  hash: string,
  sourceId: string,
  coverHash: string | null,
  width: number,
): string => `${makeSourceCacheKey(hash, sourceId)}:${coverHash ?? ''}:${width}`;

const buildCoverCacheStorageUrl = (
  hash: string,
  sourceId: string,
  coverHash: string | null,
  width: number,
  accountScope = getCoverAccountScope(),
): string =>
  `https://cover-cache.local/${encodeURIComponent(accountScope)}/${encodeURIComponent(sourceId)}/${encodeURIComponent(hash)}?v=${encodeURIComponent(coverHash ?? '0')}&w=${width}`;

const readCoverFromCacheStorage = async (cacheUrl: string): Promise<Blob | null> => {
  if (typeof caches === 'undefined') return null;
  try {
    const cache = await caches.open(COVER_CACHE_STORAGE_NAME);
    const hit = await cache.match(cacheUrl);
    if (!hit || !hit.ok) return null;
    const blob = await hit.blob();
    return blob.size > 0 ? blob : null;
  } catch {
    return null;
  }
};

const writeCoverToCacheStorage = async (
  cacheUrl: string,
  blob: Blob,
  epoch: number,
): Promise<void> => {
  if (typeof caches === 'undefined' || !blob.size || epoch !== coverCacheEpoch) return;
  try {
    const cache = await caches.open(COVER_CACHE_STORAGE_NAME);
    if (epoch !== coverCacheEpoch) return;
    const headers = new Headers({
      'Content-Type': blob.type || 'image/jpeg',
      'Cache-Control': 'private, max-age=31536000, immutable',
    });
    await cache.put(cacheUrl, new Response(blob, { status: 200, headers }));
    if (epoch !== coverCacheEpoch) return;
    if (cacheStorageEstimatedCount === null) {
      const keys = await cache.keys();
      if (epoch !== coverCacheEpoch) return;
      cacheStorageEstimatedCount = keys.length;
    } else {
      cacheStorageEstimatedCount += 1;
    }
    // Bound CacheStorage size to SERVER_COVER_CACHE_MAX (2,000 entries FIFO) without O(N) scans on every put.
    if (cacheStorageEstimatedCount > SERVER_COVER_CACHE_MAX) {
      const keys = await cache.keys();
      if (epoch !== coverCacheEpoch) return;
      cacheStorageEstimatedCount = keys.length;
      if (keys.length > SERVER_COVER_CACHE_MAX) {
        const excess = keys.slice(0, keys.length - SERVER_COVER_CACHE_MAX);
        await Promise.all(excess.map((req) => cache.delete(req)));
        if (epoch === coverCacheEpoch) {
          cacheStorageEstimatedCount = SERVER_COVER_CACHE_MAX;
        }
      }
    }
  } catch {}
};

export function makeSourceCacheKey(hash: string, sourceId = PRIMARY_SOURCE_ID): string {
  return `${sourceId}:${hash}`;
}

export function getBookRuntimeSourceId(book: Book): string {
  return bookSourceIdMap.get(book) ?? PRIMARY_SOURCE_ID;
}

export function setBookRuntimeSourceId(book: Book, sourceId: string): void {
  bookSourceIdMap.set(book, sourceId);
}

export function registerBookSourceMeta(
  book: Book,
  opts: { sourceId: string; hasCover?: boolean; coverHash?: string | null; size?: number | null },
): void {
  bookSourceIdMap.set(book, opts.sourceId);
  const key = makeSourceCacheKey(book.hash, opts.sourceId);
  if (opts.hasCover !== undefined) {
    if (serverCoverAvailability.size >= MAX_COVER_META_ENTRIES) {
      serverCoverAvailability.clear();
    }
    serverCoverAvailability.set(key, Boolean(opts.hasCover));
  }
  const resolvedCoverHash = opts.coverHash ?? book.coverHash ?? null;
  if (resolvedCoverHash) {
    if (serverCoverHashes.size >= MAX_COVER_META_ENTRIES) {
      serverCoverHashes.clear();
    }
    serverCoverHashes.set(key, resolvedCoverHash);
  }
  if (typeof opts.size === 'number' && Number.isFinite(opts.size) && opts.size > 0) {
    if (serverBookSizes.size >= MAX_COVER_META_ENTRIES) {
      serverBookSizes.clear();
    }
    serverBookSizes.set(key, opts.size);
  }
}

export function isSupportedServerFormat(format: string): format is BookFormat {
  return Object.hasOwn(EXTS, format);
}

export function isSyntheticServerBook(book: Book): boolean {
  return syntheticServerBooks.has(book);
}

export function markSyntheticServerBook(book: Book): void {
  syntheticServerBooks.add(book);
}

export function hasServerBookCover(book: Book): boolean {
  const explicitSourceId = bookSourceIdMap.get(book);
  if (explicitSourceId) {
    return (
      serverCoverAvailability.get(makeSourceCacheKey(book.hash, explicitSourceId)) === true ||
      Boolean(book.coverHash)
    );
  }
  return (
    (book.remote ?? 'local') === 'bookroom' &&
    (serverCoverAvailability.get(makeSourceCacheKey(book.hash, PRIMARY_SOURCE_ID)) === true ||
      Boolean(book.coverHash))
  );
}

/**
 * True when server metadata explicitly reported this book has no cover (`hasCover === false` or `coverHash === null`).
 */
export function isServerBookCoverKnownAbsent(book: Book): boolean {
  if (book.coverHash === null) return true;
  const sourceId = bookSourceIdMap.get(book) ?? PRIMARY_SOURCE_ID;
  return serverCoverAvailability.get(makeSourceCacheKey(book.hash, sourceId)) === false;
}

export function getServerBookSize(book: Book): number | null {
  const explicitSourceId = bookSourceIdMap.get(book);
  if (explicitSourceId) {
    return serverBookSizes.get(makeSourceCacheKey(book.hash, explicitSourceId)) ?? null;
  }
  if ((book.remote ?? 'local') !== 'bookroom') return null;
  return serverBookSizes.get(makeSourceCacheKey(book.hash, PRIMARY_SOURCE_ID)) ?? null;
}

export function getCachedServerBookCoverUrl(
  hash: string,
  sourceId = PRIMARY_SOURCE_ID,
  expectedCoverHash?: string | null,
  expectedWidth?: number,
): string | null {
  if (expectedCoverHash !== undefined && expectedWidth !== undefined) {
    const exactKey = makeCoverRamCacheKey(hash, sourceId, expectedCoverHash, expectedWidth);
    const exact = serverCoverCache.get(exactKey);
    if (exact) {
      serverCoverCache.delete(exactKey);
      serverCoverCache.set(exactKey, exact);
      return exact.url;
    }
    if (expectedWidth !== 0) {
      const fullKey = makeCoverRamCacheKey(hash, sourceId, expectedCoverHash, 0);
      const full = serverCoverCache.get(fullKey);
      if (full) {
        serverCoverCache.delete(fullKey);
        serverCoverCache.set(fullKey, full);
        return full.url;
      }
    }
    return null;
  }

  const prefix = `${makeSourceCacheKey(hash, sourceId)}:`;
  let matchedKey: string | null = null;
  let matchedEntry: CachedCoverEntry | null = null;
  for (const [key, entry] of serverCoverCache) {
    if (!key.startsWith(prefix)) continue;
    if (expectedCoverHash !== undefined && expectedCoverHash !== entry.coverHash) continue;
    if (expectedWidth !== undefined && entry.width !== expectedWidth && entry.width !== 0) {
      continue;
    }
    matchedKey = key;
    matchedEntry = entry;
  }
  if (!matchedKey || !matchedEntry) return null;
  serverCoverCache.delete(matchedKey);
  serverCoverCache.set(matchedKey, matchedEntry);
  return matchedEntry.url;
}

export function storeServerBookCoverBlob(
  hash: string,
  blob: Blob,
  sourceId = PRIMARY_SOURCE_ID,
  epoch = coverCacheEpoch,
  meta?: { coverHash?: string | null; width?: number },
): string | null {
  if (!blob.size || epoch !== coverCacheEpoch) return null;
  const coverHash = meta?.coverHash ?? null;
  const width = meta?.width ?? DEFAULT_THUMBNAIL_COVER_WIDTH;
  const key = makeCoverRamCacheKey(hash, sourceId, coverHash, width);
  const url = URL.createObjectURL(blob);
  if (epoch !== coverCacheEpoch) {
    URL.revokeObjectURL(url);
    return null;
  }
  const prev = serverCoverCache.get(key);
  if (prev && prev.url !== url) {
    try {
      URL.revokeObjectURL(prev.url);
    } catch {}
  }
  serverCoverCache.delete(key);
  serverCoverCache.set(key, {
    url,
    coverHash,
    width,
  });
  while (serverCoverCache.size > SERVER_COVER_CACHE_MAX) {
    const oldest = serverCoverCache.keys().next().value;
    if (oldest === undefined) break;
    const oldestEntry = serverCoverCache.get(oldest);
    serverCoverCache.delete(oldest);
    if (oldestEntry) {
      try {
        URL.revokeObjectURL(oldestEntry.url);
      } catch {}
    }
  }
  return url;
}

export function getCoverCacheEpoch(): number {
  return coverCacheEpoch;
}

export function getOrCreateInFlightCoverFetch(
  hash: string,
  sourceId: string,
  fetcher: (signal: AbortSignal) => Promise<string | null>,
  signal?: AbortSignal,
  meta?: { coverHash?: string | null; width?: number },
): Promise<string | null> {
  const existing = getCachedServerBookCoverUrl(hash, sourceId, meta?.coverHash, meta?.width);
  if (existing) return Promise.resolve(existing);
  if (signal?.aborted) return Promise.resolve(null);

  const key = `${makeSourceCacheKey(hash, sourceId)}:${meta?.coverHash ?? ''}:${meta?.width ?? ''}`;
  let entry = serverCoverInFlight.get(key);
  if (!entry) {
    const controller = new AbortController();
    const created: InFlightCoverEntry = {
      promise: Promise.resolve(null),
      controller,
      subscribers: 0,
    };
    const promise = fetcher(controller.signal)
      .catch(() => null)
      .finally(() => {
        if (serverCoverInFlight.get(key) === created) {
          serverCoverInFlight.delete(key);
        }
      });
    created.promise = promise;
    serverCoverInFlight.set(key, created);
    entry = created;
  }

  entry.subscribers += 1;
  if (!signal) {
    return entry.promise.finally(() => {
      if (entry.subscribers > 0) entry.subscribers -= 1;
    });
  }

  return new Promise<string | null>((resolve) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      entry.subscribers -= 1;
      if (entry.subscribers <= 0) {
        entry.controller.abort();
        if (serverCoverInFlight.get(key) === entry) {
          serverCoverInFlight.delete(key);
        }
      }
      resolve(null);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    void entry.promise.then((url) => {
      signal.removeEventListener('abort', onAbort);
      if (settled) return;
      settled = true;
      if (entry.subscribers > 0) entry.subscribers -= 1;
      resolve(url);
    });
  });
}

export interface FetchServerCoverOptions {
  coverHash?: string | null;
  width?: number;
  priority?: CoverFetchPriority;
}

/**
 * Fetch a BookRoom book cover using Bearer auth and return a cached Blob URL.
 * - Uses `?v=<coverHash>&w=320` immutable thumbnail cache-busting when available.
 * - Checks RAM LRU (2,000 cap) -> per-account `CacheStorage` (`readest-covers-v1`, 2,000 cap)
 *   -> 6-slot abortable priority fetch queue.
 */
export async function fetchServerBookCoverUrl(
  hash: string,
  sourceId = PRIMARY_SOURCE_ID,
  signal?: AbortSignal,
  opts?: FetchServerCoverOptions,
): Promise<string | null> {
  const metaKey = makeSourceCacheKey(hash, sourceId);
  const coverHash =
    opts?.coverHash !== undefined ? opts.coverHash : (serverCoverHashes.get(metaKey) ?? null);
  const width = opts?.width ?? DEFAULT_THUMBNAIL_COVER_WIDTH;
  const existing = getCachedServerBookCoverUrl(hash, sourceId, coverHash, width);
  if (existing) return existing;

  const epoch = coverCacheEpoch;
  const accountScope = getCoverAccountScope();
  const negativeKey = `${accountScope}:${makeCoverRamCacheKey(hash, sourceId, coverHash, width)}`;
  const negativeUntil = serverCoverNegativeCache.get(negativeKey);
  if (negativeUntil !== undefined) {
    if (negativeUntil > Date.now()) {
      return null;
    }
    serverCoverNegativeCache.delete(negativeKey);
  }
  const cacheStorageUrl = buildCoverCacheStorageUrl(hash, sourceId, coverHash, width, accountScope);

  return getOrCreateInFlightCoverFetch(
    hash,
    sourceId,
    async (sharedSignal) => {
      if (coverHash) {
        const cachedBlob = await readCoverFromCacheStorage(cacheStorageUrl);
        if (cachedBlob && !sharedSignal.aborted) {
          return storeServerBookCoverBlob(hash, cachedBlob, sourceId, epoch, { coverHash, width });
        }
      }

      return primaryCoverQueue
        .enqueue(
          sourceId,
          sharedSignal,
          async () => {
            if (sharedSignal.aborted) return null;
            const qs = new URLSearchParams();
            if (coverHash) qs.set('v', coverHash);
            if (width > 0) qs.set('w', String(width));
            const query = qs.toString();
            const path = `/api/v1/books/${encodeURIComponent(hash)}/cover${query ? `?${query}` : ''}`;

            const response = await sendAuthedRequest(path, {
              method: 'GET',
              signal: sharedSignal,
              timeoutMs: COVER_FETCH_TIMEOUT_MS,
            });
            if (!response) return null;
            if (!response.ok) {
              // Never negatively cache transient 401 responses (e.g. token rotation races).
              if (
                (response.status === 404 || response.status === 403) &&
                epoch === coverCacheEpoch
              ) {
                serverCoverNegativeCache.set(negativeKey, Date.now() + NEGATIVE_COVER_TTL_MS);
              }
              return null;
            }
            serverCoverNegativeCache.delete(negativeKey);
            const blob = await response.blob();
            if (blob.size > 0 && coverHash) {
              void writeCoverToCacheStorage(cacheStorageUrl, blob, epoch);
            }
            return storeServerBookCoverBlob(hash, blob, sourceId, epoch, { coverHash, width });
          },
          opts?.priority ?? 'normal',
        )
        .catch(() => null);
    },
    signal,
    { coverHash, width },
  );
}

/** Revoke and drop all cached server book cover Blob URLs (e.g. on logout). */
export function clearServerBookCoverCache(): void {
  coverCacheEpoch += 1;
  cacheStorageEstimatedCount = null;
  serverCoverNegativeCache.clear();
  primaryCoverQueue.clearPending();
  for (const entry of serverCoverCache.values()) {
    try {
      URL.revokeObjectURL(entry.url);
    } catch {}
  }
  serverCoverCache.clear();
  for (const entry of serverCoverInFlight.values()) {
    entry.controller.abort();
  }
  serverCoverInFlight.clear();
  serverCoverAvailability.clear();
  serverCoverHashes.clear();
  serverBookSizes.clear();
}

export type { BookFile, Problem, ProblemCode, WorkId, WorkType };

export type ServerBookState = Omit<ContractBookState, 'readingStatus'> & {
  readingStatus?: ContractBookState['readingStatus'] | (string & {});
};

export type ServerBookSource = ContractBookSourceLabel;

export type BookAlternate = Omit<
  ContractBookAlternate,
  'id' | 'sourceId' | 'sourceName' | 'hash' | 'format' | 'filePath' | 'directDownload'
> &
  Partial<
    Pick<
      ContractBookAlternate,
      'id' | 'sourceId' | 'sourceName' | 'hash' | 'filePath' | 'directDownload'
    >
  > & {
    format?: ContractBookAlternate['format'] | (string & {});
    upstreamSourceName?: string;
  };

// One item of GET /api/v1/books (derived from contract.gen `Book`).
export type ServerBook = Omit<
  ContractBook,
  'format' | 'tags' | 'workType' | 'lockedFields' | 'state' | 'alternates'
> & {
  format: ContractBook['format'] | (string & {});
  tags?: ContractBook['tags'];
  workType?: ContractBook['workType'] | (string & {});
  lockedFields?: ContractBook['lockedFields'];
  state?: ServerBookState;
  alternates?: BookAlternate[];
};

export type ServerShelf = ContractShelf & {
  hidden?: boolean;
  hiddenDirectly?: boolean;
};

export interface ServerShelfList {
  items: ServerShelf[];
  hiddenPaths: string[];
  /** False when talking to an older server that omits `hiddenPaths` from `/api/v1/shelves`. */
  serverSupportsHiddenShelves?: boolean;
}

export interface ServerShelfVisibilityResult {
  path: string;
  hidden: boolean;
  hiddenPaths: string[];
}

export class BookRoomApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message);
    this.name = 'BookRoomApiError';
  }
}

async function throwBookRoomApiError(response: Response): Promise<never> {
  const problem = (await response.json().catch(() => null)) as Partial<Problem> | null;
  const detail =
    (typeof problem?.detail === 'string' && problem.detail.trim()) ||
    (typeof problem?.title === 'string' && problem.title.trim()) ||
    response.statusText ||
    `HTTP ${response.status}`;
  const code = typeof problem?.code === 'string' && problem.code ? problem.code : undefined;
  throw new BookRoomApiError(detail, response.status, code);
}

export type ServerTag = ContractTag;

export type ServerLibrarySort = 'added' | 'updated' | 'title' | 'author' | 'lastRead' | 'relevance';
export type ServerLibraryOrder = 'asc' | 'desc';

export interface LibraryBooksQuery {
  q?: string;
  precision?: boolean;
  shelf?: string;
  recursive?: boolean;
  tag?: string;
  format?: string;
  status?: ReadingStatus;
  workType?: WorkType;
  sort?: ServerLibrarySort;
  order?: ServerLibraryOrder;
  cursor?: string;
  limit?: number;
  signal?: AbortSignal;
}

export type ServerBookPage = Omit<ContractBookPage, 'items'> & {
  items: ServerBook[];
};

export interface ServerSearchResult {
  items: ServerBook[];
  total: number;
  truncated: boolean;
  nextCursor?: string;
}

export interface BookRoomRequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
  headers?: Record<string, string>;
  body?: unknown;
  signal?: AbortSignal;
  timeoutMs?: number;
}

/**
 * Send an authenticated request to the configured primary BookRoom server.
 * Returns null when no server URL or active access token is available.
 * Enforces a bounded request timeout and retries once on 401 when session refresh succeeds.
 */
export async function sendAuthedRequest(
  path: string,
  options: BookRoomRequestOptions = {},
): Promise<Response | null> {
  const base = getBaseUrl();
  if (!base) return null;
  const token = await bookroomSession.getValidAccessToken();
  if (!token) return null;

  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  const url = `${base.replace(/\/+$/, '')}${normalizedPath}`;
  const timeoutMs = options.timeoutMs ?? DEFAULT_API_TIMEOUT_MS;

  const sendOnce = async (bearer: string): Promise<Response> => {
    const headers: Record<string, string> = {
      ...(options.headers ?? {}),
      Authorization: `Bearer ${bearer}`,
    };
    const init: RequestInit = {
      method: options.method ?? 'GET',
      headers,
      signal: options.signal,
    };
    if (options.body !== undefined) {
      if (!Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) {
        headers['Content-Type'] = 'application/json';
      }
      init.body = typeof options.body === 'string' ? options.body : JSON.stringify(options.body);
    }
    return timeoutMs > 0 ? fetchWithTimeout(url, init, timeoutMs) : fetch(url, init);
  };

  let response = await sendOnce(token);
  if (
    response.status === 401 &&
    !options.signal?.aborted &&
    typeof bookroomSession.refreshSession === 'function'
  ) {
    const refreshed = await bookroomSession.refreshSession(token);
    if (refreshed && !options.signal?.aborted) {
      const nextToken = await bookroomSession.getValidAccessToken();
      if (nextToken && nextToken !== token) {
        response = await sendOnce(nextToken);
      }
    }
  }
  return response;
}

export const SERVER_CATALOG_PAGE_SIZE = 40;

/**
 * Fetch a single bounded page of the shared BookRoom library (`GET /api/v1/books`).
 * Used by the paginated Server Library Browser (ADR 0014) so clients can browse
 * tens of thousands of books without syncing the full library locally.
 */
export async function listLibraryBooks(opts?: LibraryBooksQuery): Promise<ServerBookPage | null> {
  const params = new URLSearchParams();
  const trimmedQ = opts?.q?.trim();
  if (trimmedQ) {
    params.set('q', trimmedQ.slice(0, SERVER_BOOK_SEARCH_MAX_QUERY_LENGTH));
  }
  if (typeof opts?.precision === 'boolean') {
    params.set('precision', String(opts.precision));
  }
  if (opts?.shelf !== undefined) {
    params.set('shelf', opts.shelf);
  }
  if (opts?.recursive) {
    params.set('recursive', 'true');
  }
  if (opts?.tag) {
    params.set('tag', opts.tag);
  }
  if (opts?.format) {
    params.set('format', opts.format);
  }
  if (opts?.status) {
    params.set('status', opts.status);
  }
  if (opts?.workType) {
    params.set('workType', opts.workType);
  }
  if (opts?.sort) {
    params.set('sort', opts.sort);
  }
  if (opts?.order) {
    params.set('order', opts.order);
  }
  if (opts?.cursor) {
    params.set('cursor', opts.cursor);
  }
  const limit = Math.max(1, Math.min(200, opts?.limit ?? SERVER_CATALOG_PAGE_SIZE));
  params.set('limit', String(limit));

  const response = await sendAuthedRequest(`/api/v1/books?${params.toString()}`, {
    method: 'GET',
    headers: { Accept: 'application/json' },
    signal: opts?.signal,
  });
  if (!response) return null;
  if (!response.ok) {
    await throwBookRoomApiError(response);
  }
  return (await response.json()) as ServerBookPage;
}

/**
 * Fetch the signed-in user's shelves and explicitly hidden shelf paths on BookRoom (`GET /api/v1/shelves`).
 */
export async function fetchServerShelfList(signal?: AbortSignal): Promise<ServerShelfList | null> {
  const response = await sendAuthedRequest('/api/v1/shelves', {
    method: 'GET',
    headers: { Accept: 'application/json' },
    signal,
  });
  if (!response) return null;
  if (!response.ok) {
    await throwBookRoomApiError(response);
  }
  const data = (await response.json()) as { items?: ServerShelf[]; hiddenPaths?: string[] };
  const hasHiddenPaths = Array.isArray(data.hiddenPaths);
  return {
    items: Array.isArray(data.items) ? data.items : [],
    hiddenPaths: hasHiddenPaths ? data.hiddenPaths! : [],
    ...(hasHiddenPaths ? {} : { serverSupportsHiddenShelves: false }),
  };
}

/**
 * List the signed-in user's shelves on BookRoom (`GET /api/v1/shelves`).
 */
export async function listServerShelves(signal?: AbortSignal): Promise<ServerShelf[] | null> {
  const data = await fetchServerShelfList(signal);
  return data ? data.items : null;
}

/**
 * Hide or unhide a shelf path on BookRoom (`PUT /api/v1/shelves/visibility`).
 */
export async function setServerShelfVisibility(
  path: string,
  hidden: boolean,
  signal?: AbortSignal,
): Promise<ServerShelfVisibilityResult | null> {
  const response = await sendAuthedRequest('/api/v1/shelves/visibility', {
    method: 'PUT',
    headers: { Accept: 'application/json' },
    body: { path, hidden },
    signal,
  });
  if (!response) return null;
  if (!response.ok) {
    await throwBookRoomApiError(response);
  }
  const data = (await response.json()) as {
    path?: string;
    hidden?: boolean;
    hiddenPaths?: string[];
  };
  return {
    path: typeof data.path === 'string' ? data.path : path,
    hidden: typeof data.hidden === 'boolean' ? data.hidden : hidden,
    hiddenPaths: Array.isArray(data.hiddenPaths) ? data.hiddenPaths : [],
  };
}

/**
 * Atomically rename or move a shelf (and all nested sub-shelves) on BookRoom (`POST /api/v1/shelves/rename`).
 * Passing an empty `to` unshelves matching works.
 */
export async function renameServerShelf(
  from: string,
  to: string,
  signal?: AbortSignal,
): Promise<{ moved: number } | null> {
  const response = await sendAuthedRequest('/api/v1/shelves/rename', {
    method: 'POST',
    headers: { Accept: 'application/json' },
    body: { from, to },
    signal,
  });
  if (!response) return null;
  if (!response.ok) {
    await throwBookRoomApiError(response);
  }
  const data = (await response.json().catch(() => null)) as { moved?: unknown } | null;
  const moved = typeof data?.moved === 'number' && Number.isFinite(data.moved) ? data.moved : 0;
  return { moved };
}

/**
 * List the shared library's tags with work counts on BookRoom (`GET /api/v1/tags`).
 */
export async function listServerTags(signal?: AbortSignal): Promise<ServerTag[] | null> {
  const response = await sendAuthedRequest('/api/v1/tags', {
    method: 'GET',
    headers: { Accept: 'application/json' },
    signal,
  });
  if (!response) return null;
  if (!response.ok) {
    await throwBookRoomApiError(response);
  }
  const data = (await response.json()) as { items?: ServerTag[] };
  return data.items ?? [];
}

/**
 * Update a book's shelf and/or reading status on BookRoom (`PUT /api/v1/books/{hash}/state`).
 * Under ADR 0014, assigning a non-empty shelf or reading status atomically materializes
 * (or revives) the user's authoritative `books` sync row on the server.
 * Only keys present on `state` are sent (absent keys are left untouched by the server).
 */
export async function setServerBookState(
  hash: string,
  state: { shelf?: string | null; readingStatus?: ReadingStatus | null },
  opts?: { signal?: AbortSignal },
): Promise<ServerBook | null> {
  const payload: { shelf?: string | null; readingStatus?: ReadingStatus | null } = {};
  if ('shelf' in state) {
    payload.shelf = state.shelf ?? null;
  }
  if ('readingStatus' in state) {
    payload.readingStatus = state.readingStatus ?? null;
  }
  if (Object.keys(payload).length === 0) return null;

  const response = await sendAuthedRequest(`/api/v1/books/${encodeURIComponent(hash)}/state`, {
    method: 'PUT',
    headers: { Accept: 'application/json' },
    body: payload,
    signal: opts?.signal,
  });
  if (!response) return null;
  if (!response.ok) {
    await throwBookRoomApiError(response);
  }
  return (await response.json()) as ServerBook;
}

/**
 * Search the whole BookRoom library server-side, paging through results up to
 * `maxResults` starting from optional `cursor`. Returns null when there is no
 * configured server or token (the caller then falls back to the local filter).
 * Truncates `query` to BookRoom's OpenAPI `maxLength: 200`.
 */
export async function searchLibraryBooks(
  query: string,
  opts?: {
    signal?: AbortSignal;
    pageSize?: number;
    maxResults?: number;
    cursor?: string;
    precision?: boolean;
    onPage?: (page: ServerBookPage) => void;
  },
): Promise<ServerSearchResult | null> {
  const boundedQuery = query.slice(0, SERVER_BOOK_SEARCH_MAX_QUERY_LENGTH);
  const pageSize = opts?.pageSize ?? SERVER_BOOK_SEARCH_PAGE_SIZE;
  const maxResults = opts?.maxResults ?? SERVER_BOOK_SEARCH_MAX_RESULTS;
  const items: ServerBook[] = [];
  let total = 0;
  let cursor: string | undefined = opts?.cursor;
  const seenCursors = new Set<string>();
  if (cursor) seenCursors.add(cursor);

  for (;;) {
    const remaining = maxResults - items.length;
    const limit = Math.max(1, Math.min(pageSize, remaining));
    let path = `/api/v1/books?q=${encodeURIComponent(boundedQuery)}&limit=${limit}`;
    if (typeof opts?.precision === 'boolean') {
      path += `&precision=${opts.precision ? 'true' : 'false'}`;
    }
    if (cursor) path += `&cursor=${encodeURIComponent(cursor)}`;
    const response = await sendAuthedRequest(path, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: opts?.signal,
    });
    if (!response) return null;
    if (!response.ok) {
      await throwBookRoomApiError(response);
    }
    const page = (await response.json()) as ServerBookPage;
    total = page.total;
    const pageItems: ServerBook[] = [];
    for (const item of page.items) {
      items.push(item);
      pageItems.push(item);
      if (items.length >= maxResults) {
        const truncated = !!page.nextCursor || items.length < total;
        opts?.onPage?.({ items: pageItems, total, nextCursor: page.nextCursor });
        return { items, total, truncated, nextCursor: page.nextCursor };
      }
    }
    opts?.onPage?.({ items: pageItems, total, nextCursor: page.nextCursor });
    if (
      !page.nextCursor ||
      page.items.length === 0 ||
      page.nextCursor === cursor ||
      seenCursors.has(page.nextCursor)
    ) {
      break;
    }
    seenCursors.add(page.nextCursor);
    cursor = page.nextCursor;
  }
  return { items, total, truncated: false, nextCursor: undefined };
}

export function invalidateServerSyncBookCache(hash?: string): void {
  if (!hash) {
    syncBookCacheEpoch += 1;
    syncBookStatusCache.clear();
    return;
  }
  const suffix = `:${hash}`;
  for (const key of syncBookStatusCache.keys()) {
    if (key.endsWith(suffix)) {
      syncBookStatusCache.delete(key);
    }
  }
}

type ServerSyncBookFetchResult =
  | { status: 'found'; book: Book }
  | { status: 'not_found' }
  | { status: 'error' };

async function fetchServerSyncBookWithStatus(
  hash: string,
  signal?: AbortSignal,
): Promise<ServerSyncBookFetchResult> {
  if (signal?.aborted) return { status: 'error' };
  const cacheKey = `${getCoverAccountScope()}:${hash}`;
  const cached = syncBookStatusCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.result;
  }

  let entry = syncBookStatusInFlight.get(cacheKey);
  if (!entry) {
    const controller = new AbortController();
    const epoch = syncBookCacheEpoch;
    const created: InFlightSyncBookEntry = {
      promise: Promise.resolve({ status: 'error' }),
      controller,
      subscribers: 0,
    };
    const promise = (async (): Promise<ServerSyncBookFetchResult> => {
      try {
        const response = await sendAuthedRequest(
          `/api/sync?since=0&type=books&book=${encodeURIComponent(hash)}`,
          {
            method: 'GET',
            headers: { Accept: 'application/json' },
            signal: controller.signal,
          },
        );
        if (epoch !== syncBookCacheEpoch || controller.signal.aborted) {
          return { status: 'error' };
        }
        if (!response || !response.ok) return { status: 'error' };
        const data = (await response.json().catch(() => null)) as { books?: DBBook[] } | null;
        if (epoch !== syncBookCacheEpoch || controller.signal.aborted) {
          return { status: 'error' };
        }
        if (!data || !Array.isArray(data.books)) return { status: 'error' };
        const row = data.books.find((b) => b.book_hash === hash);
        if (!row) {
          const notFound: ServerSyncBookFetchResult = { status: 'not_found' };
          if (epoch === syncBookCacheEpoch) {
            syncBookStatusCache.set(cacheKey, {
              result: notFound,
              expiresAt: Date.now() + SYNC_BOOK_CACHE_TTL_MS,
            });
          }
          return notFound;
        }
        const hydrated = transformBookFromDB(row);
        hydrated.remote = 'bookroom';
        hydrated.syncedAt = Date.now();
        if (hydrated.metadata?.language && !hydrated.primaryLanguage) {
          hydrated.primaryLanguage = getPrimaryLanguage(hydrated.metadata.language);
        }
        const found: ServerSyncBookFetchResult = { status: 'found', book: hydrated };
        if (epoch === syncBookCacheEpoch) {
          syncBookStatusCache.set(cacheKey, {
            result: found,
            expiresAt: Date.now() + SYNC_BOOK_CACHE_TTL_MS,
          });
        }
        return found;
      } catch {
        return { status: 'error' };
      } finally {
        if (syncBookStatusInFlight.get(cacheKey) === created) {
          syncBookStatusInFlight.delete(cacheKey);
        }
      }
    })();
    created.promise = promise;
    syncBookStatusInFlight.set(cacheKey, created);
    entry = created;
  }

  entry.subscribers += 1;
  if (!signal) {
    return entry.promise.finally(() => {
      if (entry.subscribers > 0) entry.subscribers -= 1;
    });
  }
  return new Promise<ServerSyncBookFetchResult>((resolve) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      entry.subscribers = Math.max(0, entry.subscribers - 1);
      if (entry.subscribers <= 0) {
        entry.controller.abort();
        if (syncBookStatusInFlight.get(cacheKey) === entry) {
          syncBookStatusInFlight.delete(cacheKey);
        }
      }
      resolve({ status: 'error' });
    };
    signal.addEventListener('abort', onAbort, { once: true });
    void entry.promise.then((res) => {
      signal.removeEventListener('abort', onAbort);
      if (settled) return;
      settled = true;
      entry.subscribers = Math.max(0, entry.subscribers - 1);
      resolve(res);
    });
  });
}

/**
 * Fetch the authoritative BookRoom sync row for a single book hash via
 * `GET /api/sync?since=0&type=books&book=<hash>`. Used before persisting or
 * mutating a synthesized server-search result so incomplete search summaries
 * never overwrite authoritative server fields (coverHash, metadata, status,
 * LWW timestamps).
 */
export async function fetchServerSyncBook(
  hash: string,
  signal?: AbortSignal,
): Promise<Book | null> {
  const result = await fetchServerSyncBookWithStatus(hash, signal);
  return result.status === 'found' ? result.book : null;
}

/**
 * Resolve an authoritative Book row for a synthesized server-search result
 * before inserting it into `libraryStore` or mutating it.
 * - Live server row -> returns authoritative row stamped with `syncedAt`.
 * - Tombstoned server row -> revives it (clears `deletedAt`, advances `updatedAt`
 *   past the tombstone, leaves `syncedAt` undefined so the next push resurrects it).
 * - Confirmed absent on server (ADR 0014 unshelved library book) -> strips
 *   synthetic marker and leaves `syncedAt` undefined so opening/mutating pushes
 *   and materializes the row on BookRoom.
 * - Unreachable server -> keeps `book.syncedAt` unchanged without forging a new timestamp.
 */
export async function hydrateServerBook(
  book: Book,
  priorLocal?: Book,
  signal?: AbortSignal,
): Promise<Book> {
  const result = await fetchServerSyncBookWithStatus(book.hash, signal);
  const reviveFloor = Math.max(
    Date.now(),
    (book.updatedAt ?? 0) + 1,
    (priorLocal?.updatedAt ?? 0) + 1,
    (priorLocal?.deletedAt ?? 0) + 1,
  );
  if (result.status === 'found') {
    const authoritative = result.book;
    if (authoritative.deletedAt) {
      const revivedAt = Math.max(
        reviveFloor,
        (authoritative.updatedAt ?? 0) + 1,
        authoritative.deletedAt + 1,
      );
      return {
        ...authoritative,
        deletedAt: undefined,
        updatedAt: revivedAt,
        syncedAt: undefined,
        ...(book.downloadedAt ? { downloadedAt: book.downloadedAt } : {}),
        ...(book.coverImageUrl && !authoritative.coverImageUrl
          ? { coverImageUrl: book.coverImageUrl }
          : {}),
      };
    }
    return {
      ...authoritative,
      ...(book.downloadedAt ? { downloadedAt: book.downloadedAt } : {}),
      ...(book.coverImageUrl && !authoritative.coverImageUrl
        ? { coverImageUrl: book.coverImageUrl }
        : {}),
    };
  }
  if (result.status === 'not_found') {
    return {
      ...book,
      remote: 'bookroom',
      deletedAt: undefined,
      updatedAt: reviveFloor,
      syncedAt: undefined,
    };
  }
  return {
    ...book,
    remote: 'bookroom',
    deletedAt: undefined,
    syncedAt: book.syncedAt,
  };
}

/**
 * A cloud-only Book synthesized from a server result that is not yet in the
 * local library. Marked `uploadedAt` so the tile offers download and never
 * claims a local file; `coverHash` stays null while `hasCover` is tracked
 * separately so BookCover can load the authed cover endpoint on demand.
 */
export function serverBookToBook(item: ServerBook): Book {
  const author = Array.isArray(item.authors) ? item.authors.join(', ') : '';
  const metadata: BookMetadata = {
    title: item.title,
    author,
    language: item.language ?? '',
  };
  if (item.description) metadata.description = item.description;
  if (item.series) metadata.series = item.series;
  if (item.seriesIndex != null) metadata.seriesIndex = item.seriesIndex;
  if (item.publisher) metadata.publisher = item.publisher;
  if (item.published) metadata.published = item.published;
  if (item.isbn) {
    metadata.isbn = item.isbn;
    metadata.identifier = item.isbn;
  }
  if (item.tags?.length) metadata.subject = item.tags;

  const shelf = item.state?.shelf || undefined;
  const addedAtMs = Date.parse(item.addedAt);
  const updatedAtMs = Date.parse(item.updatedAt);
  const lastReadAtMs = item.state?.lastReadAt ? Date.parse(item.state.lastReadAt) : NaN;
  const resolvedUpdatedAt = Math.max(
    Number.isFinite(updatedAtMs) ? updatedAtMs : 0,
    Number.isFinite(lastReadAtMs) ? lastReadAtMs : 0,
  );
  const readingStatus =
    item.state?.readingStatus &&
    VALID_READING_STATUSES.has(item.state.readingStatus as ReadingStatus)
      ? (item.state.readingStatus as ReadingStatus)
      : undefined;
  const progress =
    Array.isArray(item.state?.progress) &&
    item.state.progress.length >= 2 &&
    Number.isFinite(item.state.progress[0]) &&
    Number.isFinite(item.state.progress[1])
      ? ([item.state.progress[0]!, item.state.progress[1]!] as [number, number])
      : undefined;

  const book: Book = {
    hash: item.hash,
    format: ((item.format ?? '').toUpperCase() || item.format) as BookFormat,
    title: item.title,
    author,
    tags: item.tags ?? [],
    remote: 'bookroom',
    groupName: shelf,
    groupId: shelf ? md5Fingerprint(shelf) : undefined,
    coverHash: item.coverHash || null,
    uploadedAt: Date.now(),
    syncedAt: Date.now(),
    createdAt: Number.isFinite(addedAtMs) ? addedAtMs : 0,
    updatedAt: resolvedUpdatedAt,
    metadata,
  };
  if (item.pageCount != null) book.pageCount = item.pageCount;
  if (Number.isFinite(lastReadAtMs)) book.lastUpdated = lastReadAtMs;
  if (readingStatus) book.readingStatus = readingStatus;
  if (progress) book.progress = progress;

  syntheticServerBooks.add(book);
  registerBookSourceMeta(book, {
    sourceId: PRIMARY_SOURCE_ID,
    hasCover: item.hasCover || Boolean(item.coverHash),
    coverHash: item.coverHash ?? null,
    size: item.size,
  });

  return book;
}
