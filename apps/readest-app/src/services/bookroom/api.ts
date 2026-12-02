// Typed client for BookRoom's native API (`/api/v1/*`). Mirrors the authed
// fetch shape in session.ts (plain global fetch, Bearer from the stored
// session); same-origin on web, absolute server origin on native via
// getBaseUrl().
import type { Book, BookFormat } from '@/types/book';
import { EXTS, type BookMetadata } from '@/libs/document';
import { getBaseUrl } from '@/services/environment';
import { getValidAccessToken } from '@/services/bookroom/session';
import { SERVER_BOOK_SEARCH_MAX_RESULTS, SERVER_BOOK_SEARCH_PAGE_SIZE } from '@/services/constants';
import { md5Fingerprint } from '@/utils/md5';

export function isSupportedServerFormat(format: string): format is BookFormat {
  return Object.hasOwn(EXTS, format);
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
}

/**
 * Search the whole BookRoom library server-side, paging through every result
 * up to `maxResults`. Returns null when there is no configured server or token
 * (the caller then falls back to the local filter). Throws on a non-OK
 * response; there is no 401 refresh-and-retry, matching the rest of the app.
 */
export async function searchLibraryBooks(
  query: string,
  opts?: { signal?: AbortSignal; pageSize?: number; maxResults?: number },
): Promise<ServerSearchResult | null> {
  const base = getBaseUrl();
  const token = await getValidAccessToken();
  if (!base || !token) return null;

  const pageSize = opts?.pageSize ?? SERVER_BOOK_SEARCH_PAGE_SIZE;
  const maxResults = opts?.maxResults ?? SERVER_BOOK_SEARCH_MAX_RESULTS;
  const items: ServerBook[] = [];
  let total = 0;
  let truncated = false;
  let cursor: string | undefined;

  for (;;) {
    let url = `${base}/api/v1/books?q=${encodeURIComponent(query)}&limit=${pageSize}`;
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
        truncated = !!page.nextCursor || items.length < total;
        return { items, total, truncated };
      }
    }
    if (!page.nextCursor) break;
    cursor = page.nextCursor;
  }
  return { items, total, truncated };
}

/**
 * A cloud-only Book synthesized from a server result that is not yet in the
 * local library. Marked `uploadedAt` so the tile offers download and never
 * claims a local file; no cover (the authed cover endpoint cannot be an
 * `<img src>`), so the lettered placeholder shows until a normal pull brings
 * the real row.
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
    createdAt: Date.parse(item.addedAt),
    updatedAt: Date.parse(item.updatedAt),
    metadata,
  };
  if (item.pageCount != null) book.pageCount = item.pageCount;
  return book;
}
