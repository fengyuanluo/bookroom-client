// Typed client for BookRoom's native API (`/api/v1/*`). Mirrors the authed
// fetch shape in session.ts (plain global fetch, Bearer from the stored
// session); same-origin on web, absolute server origin on native via
// getBaseUrl().
import type { Book, BookFormat, ReadingStatus } from '@/types/book';
import type { DBBook } from '@/types/records';
import { EXTS, type BookMetadata } from '@/libs/document';
import { getBaseUrl } from '@/services/environment';
import { getValidAccessToken } from '@/services/bookroom/session';
import { SERVER_BOOK_SEARCH_MAX_RESULTS, SERVER_BOOK_SEARCH_PAGE_SIZE } from '@/services/constants';
import { getPrimaryLanguage } from '@/utils/book';
import { md5Fingerprint } from '@/utils/md5';
import { transformBookFromDB } from '@/utils/transform';

export const SERVER_BOOK_SEARCH_MAX_QUERY_LENGTH = 200;

const VALID_READING_STATUSES = new Set<ReadingStatus>([
  'unread',
  'reading',
  'finished',
  'abandoned',
]);

// Runtime metadata for synthesized server-search rows without polluting the
// persisted Book schema.
const syntheticServerBooks = new WeakSet<Book>();
const serverCoverAvailability = new Map<string, boolean>();
const MAX_COVER_META_ENTRIES = 10_000;

const SERVER_COVER_CACHE_MAX = 200;
const serverCoverCache = new Map<string, string>();
const serverCoverInFlight = new Map<string, Promise<string | null>>();
let coverCacheEpoch = 0;

export function isSupportedServerFormat(format: string): format is BookFormat {
  return Object.hasOwn(EXTS, format);
}

export function isSyntheticServerBook(book: Book): boolean {
  return syntheticServerBooks.has(book);
}

export function hasServerBookCover(book: Book): boolean {
  return (book.remote ?? 'local') === 'bookroom' && serverCoverAvailability.get(book.hash) === true;
}

export function getCachedServerBookCoverUrl(hash: string): string | null {
  const cached = serverCoverCache.get(hash);
  if (!cached) return null;
  // Refresh LRU order.
  serverCoverCache.delete(hash);
  serverCoverCache.set(hash, cached);
  return cached;
}

/**
 * Fetch a BookRoom book cover using Bearer auth and return a cached Blob URL.
 * Deduplicates concurrent requests per hash and bounds cache size with LRU
 * eviction so Blob URLs never leak unboundedly.
 */
export async function fetchServerBookCoverUrl(hash: string): Promise<string | null> {
  const existing = getCachedServerBookCoverUrl(hash);
  if (existing) return existing;

  const inflight = serverCoverInFlight.get(hash);
  if (inflight) return inflight;

  const epoch = coverCacheEpoch;
  const promise = (async (): Promise<string | null> => {
    const base = getBaseUrl();
    const token = await getValidAccessToken();
    if (!base || !token) return null;

    const response = await fetch(`${base}/api/v1/books/${encodeURIComponent(hash)}/cover`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!response.ok) return null;
    const blob = await response.blob();
    if (!blob.size || epoch !== coverCacheEpoch) return null;

    const url = URL.createObjectURL(blob);
    if (epoch !== coverCacheEpoch) {
      URL.revokeObjectURL(url);
      return null;
    }
    serverCoverCache.delete(hash);
    serverCoverCache.set(hash, url);
    while (serverCoverCache.size > SERVER_COVER_CACHE_MAX) {
      const oldest = serverCoverCache.keys().next().value;
      if (oldest === undefined) break;
      const oldestUrl = serverCoverCache.get(oldest);
      serverCoverCache.delete(oldest);
      if (oldestUrl) {
        try {
          URL.revokeObjectURL(oldestUrl);
        } catch {}
      }
    }
    return url;
  })()
    .catch(() => null)
    .finally(() => {
      if (serverCoverInFlight.get(hash) === promise) {
        serverCoverInFlight.delete(hash);
      }
    });

  serverCoverInFlight.set(hash, promise);
  return promise;
}

/** Revoke and drop all cached server book cover Blob URLs (e.g. on logout). */
export function clearServerBookCoverCache(): void {
  coverCacheEpoch += 1;
  for (const url of serverCoverCache.values()) {
    try {
      URL.revokeObjectURL(url);
    } catch {}
  }
  serverCoverCache.clear();
  serverCoverInFlight.clear();
  serverCoverAvailability.clear();
}

export interface ServerBookState {
  shelf?: string;
  readingStatus?: string;
  progress?: number[];
  lastReadAt?: string;
}

// One item of GET /api/v1/books (api/openapi.yaml schema `Book`).
export interface ServerBook {
  hash: string;
  format: string;
  size: number;
  title: string;
  authors: string[];
  series?: string;
  seriesIndex?: number;
  description?: string;
  publisher?: string;
  published?: string;
  language?: string;
  isbn?: string;
  tags?: string[];
  pageCount?: number;
  workType?: string;
  hasCover: boolean;
  state?: ServerBookState;
  addedAt: string;
  updatedAt: string;
}

export interface ServerBookPage {
  items: ServerBook[];
  total: number;
  nextCursor?: string;
}

export interface ServerSearchResult {
  items: ServerBook[];
  total: number;
  truncated: boolean;
  nextCursor?: string;
}

/**
 * Search the whole BookRoom library server-side, paging through results up to
 * `maxResults` starting from optional `cursor`. Returns null when there is no
 * configured server or token (the caller then falls back to the local filter).
 * Truncates `query` to BookRoom's OpenAPI `maxLength: 200`. Throws on a non-OK
 * response; there is no 401 refresh-and-retry, matching the rest of the app.
 */
export async function searchLibraryBooks(
  query: string,
  opts?: { signal?: AbortSignal; pageSize?: number; maxResults?: number; cursor?: string },
): Promise<ServerSearchResult | null> {
  const base = getBaseUrl();
  const token = await getValidAccessToken();
  if (!base || !token) return null;

  const boundedQuery = query.slice(0, SERVER_BOOK_SEARCH_MAX_QUERY_LENGTH);
  const pageSize = opts?.pageSize ?? SERVER_BOOK_SEARCH_PAGE_SIZE;
  const maxResults = opts?.maxResults ?? SERVER_BOOK_SEARCH_MAX_RESULTS;
  const items: ServerBook[] = [];
  let total = 0;
  let cursor: string | undefined = opts?.cursor;

  for (;;) {
    const remaining = maxResults - items.length;
    const limit = Math.max(1, Math.min(pageSize, remaining));
    let url = `${base}/api/v1/books?q=${encodeURIComponent(boundedQuery)}&limit=${limit}`;
    if (cursor) url += `&cursor=${encodeURIComponent(cursor)}`;
    const response = await fetch(url, {
      method: 'GET',
      headers: { Accept: 'application/json', Authorization: `Bearer ${token}` },
      signal: opts?.signal,
    });
    if (!response.ok) {
      const problem = (await response.json().catch(() => null)) as { detail?: string } | null;
      throw new Error(problem?.detail || response.statusText);
    }
    const page = (await response.json()) as ServerBookPage;
    total = page.total;
    for (const item of page.items) {
      items.push(item);
      if (items.length >= maxResults) {
        const truncated = !!page.nextCursor || items.length < total;
        return { items, total, truncated, nextCursor: page.nextCursor };
      }
    }
    if (!page.nextCursor) break;
    cursor = page.nextCursor;
  }
  return { items, total, truncated: false, nextCursor: undefined };
}

/**
 * Fetch the authoritative BookRoom sync row for a single book hash via
 * `GET /api/sync?since=0&type=books&book=<hash>`. Used before persisting or
 * mutating a synthesized server-search result so incomplete search summaries
 * never overwrite authoritative server fields (coverHash, metadata, status,
 * LWW timestamps).
 */
export async function fetchServerSyncBook(hash: string): Promise<Book | null> {
  const token = await getValidAccessToken();
  const base = getBaseUrl();
  if (!base || !token) return null;
  const apiBase = `${base.replace(/\/+$/, '')}/api`;

  try {
    const url = `${apiBase}/sync?since=0&type=books&book=${encodeURIComponent(hash)}`;
    const response = await fetch(url, {
      method: 'GET',
      headers: { Accept: 'application/json', Authorization: `Bearer ${token}` },
    });
    if (!response.ok) return null;
    const data = (await response.json().catch(() => null)) as { books?: DBBook[] } | null;
    const row = data?.books?.find((b) => b.book_hash === hash) ?? data?.books?.[0];
    if (!row) return null;
    const hydrated = transformBookFromDB(row);
    hydrated.remote = 'bookroom';
    hydrated.syncedAt = Date.now();
    if (hydrated.metadata?.language && !hydrated.primaryLanguage) {
      hydrated.primaryLanguage = getPrimaryLanguage(hydrated.metadata.language);
    }
    return hydrated;
  } catch {
    return null;
  }
}

/**
 * Resolve an authoritative Book row for a synthesized server-search result
 * before inserting it into `libraryStore` or mutating it. Falls back to a
 * non-synthetic clone stamped with `syncedAt` if the sync endpoint cannot be
 * reached, so `getNewBooks()` still does not blindly overwrite server data
 * unless the user explicitly mutated a field.
 */
export async function hydrateServerBook(book: Book): Promise<Book> {
  const authoritative = await fetchServerSyncBook(book.hash);
  if (authoritative) {
    return {
      ...authoritative,
      ...(book.downloadedAt ? { downloadedAt: book.downloadedAt } : {}),
      ...(book.coverImageUrl && !authoritative.coverImageUrl
        ? { coverImageUrl: book.coverImageUrl }
        : {}),
    };
  }
  return {
    ...book,
    remote: 'bookroom',
    syncedAt: book.syncedAt ?? Date.now(),
  };
}

/**
 * A cloud-only Book synthesized from a server result that is not yet in the
 * local library. Marked `uploadedAt` so the tile offers download and never
 * claims a local file; `coverHash` stays null while `hasCover` is tracked
 * separately so BookCover can load the authed cover endpoint on demand.
 */
export function serverBookToBook(item: ServerBook): Book {
  const author = item.authors.join(', ');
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
    format: item.format as BookFormat,
    title: item.title,
    author,
    tags: item.tags ?? [],
    remote: 'bookroom',
    groupName: shelf,
    groupId: shelf ? md5Fingerprint(shelf) : undefined,
    coverHash: null,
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
  if (serverCoverAvailability.size >= MAX_COVER_META_ENTRIES) {
    serverCoverAvailability.clear();
  }
  serverCoverAvailability.set(item.hash, Boolean(item.hasCover));

  return book;
}
