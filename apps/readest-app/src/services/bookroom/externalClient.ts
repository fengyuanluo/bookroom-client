import {
  getCoverCacheEpoch,
  getOrCreateInFlightCoverFetch,
  SERVER_BOOK_SEARCH_MAX_QUERY_LENGTH,
  SERVER_CATALOG_PAGE_SIZE,
  storeServerBookCoverBlob,
  type BookAlternate,
  type LibraryBooksQuery,
  type ServerBook,
  type ServerBookPage,
} from '@/services/bookroom/api';
import {
  authenticateExternalSource,
  getValidExternalAccessToken,
  isAnonymousSearchSource,
  refreshExternalTokenOn401,
} from '@/services/bookroom/externalSession';
import {
  ExternalSourceError,
  normalizeExternalBaseUrl,
  sendExternalRawRequest,
  type ExternalRequestOptions,
} from '@/services/bookroom/externalTransport';
import type { SearchSource } from '@/types/searchSource';

const MAX_COVER_CONCURRENCY_PER_SOURCE = 5;

interface CoverQueueItem {
  signal?: AbortSignal;
  run: () => Promise<void>;
  reject: (err: unknown) => void;
}

interface SourceCoverQueueState {
  active: number;
  pending: CoverQueueItem[];
}

const coverQueues = new Map<string, SourceCoverQueueState>();

const getQueue = (sourceId: string): SourceCoverQueueState => {
  let q = coverQueues.get(sourceId);
  if (!q) {
    q = { active: 0, pending: [] };
    coverQueues.set(sourceId, q);
  }
  return q;
};

const pumpCoverQueue = (sourceId: string): void => {
  const q = coverQueues.get(sourceId);
  if (!q) return;
  while (q.active < MAX_COVER_CONCURRENCY_PER_SOURCE && q.pending.length > 0) {
    const next = q.pending.shift()!;
    if (next.signal?.aborted) {
      next.reject(new DOMException('Aborted', 'AbortError'));
      continue;
    }
    q.active += 1;
    void next.run().finally(() => {
      q.active -= 1;
      if (q.active === 0 && q.pending.length === 0) {
        coverQueues.delete(sourceId);
      } else {
        pumpCoverQueue(sourceId);
      }
    });
  }
};

export function enqueueExternalCoverTask<T>(
  sourceId: string,
  signal: AbortSignal | undefined,
  task: () => Promise<T>,
): Promise<T> {
  if (signal?.aborted) {
    return Promise.reject(new DOMException('Aborted', 'AbortError'));
  }
  return new Promise<T>((resolve, reject) => {
    const q = getQueue(sourceId);
    let settled = false;
    const onAbort = () => {
      const idx = q.pending.indexOf(item);
      if (idx >= 0) {
        q.pending.splice(idx, 1);
      }
      if (!settled) {
        settled = true;
        reject(new DOMException('Aborted', 'AbortError'));
      }
    };
    const item: CoverQueueItem = {
      signal,
      reject,
      run: async () => {
        signal?.removeEventListener('abort', onAbort);
        if (signal?.aborted) {
          if (!settled) {
            settled = true;
            reject(new DOMException('Aborted', 'AbortError'));
          }
          return;
        }
        try {
          const res = await task();
          if (!settled) {
            settled = true;
            resolve(res);
          }
        } catch (err) {
          if (!settled) {
            settled = true;
            reject(err);
          }
        }
      },
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    q.pending.push(item);
    pumpCoverQueue(sourceId);
  });
}

/**
 * Send an authenticated (or anonymous) request to an external SearchSource.
 * Retries ONCE on external 401 via per-source single-flight token refresh/relogin.
 */
export async function sendExternalAuthedRequest(
  source: SearchSource,
  path: string,
  options: ExternalRequestOptions = {},
): Promise<Response> {
  const sendOnce = async (token: string | null): Promise<Response> => {
    const headers: Record<string, string> = { ...(options.headers ?? {}) };
    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
    }
    const { response } = await sendExternalRawRequest(source, path, {
      ...options,
      headers,
    });
    return response;
  };

  const usedToken = await getValidExternalAccessToken(source);
  let response = await sendOnce(usedToken);

  if (response.status === 401 && !isAnonymousSearchSource(source)) {
    const nextToken = await refreshExternalTokenOn401(source, usedToken);
    if (nextToken) {
      response = await sendOnce(nextToken);
    }
  }

  return response;
}

const buildBooksQueryString = (opts?: LibraryBooksQuery): string => {
  const params = new URLSearchParams();
  const trimmedQ = opts?.q?.trim();
  if (trimmedQ) {
    params.set('q', trimmedQ.slice(0, SERVER_BOOK_SEARCH_MAX_QUERY_LENGTH));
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
  return params.toString();
};

export async function listExternalBooks(
  source: SearchSource,
  opts?: LibraryBooksQuery,
): Promise<ServerBookPage> {
  const qs = buildBooksQueryString(opts);
  const response = await sendExternalAuthedRequest(source, `/api/v1/books?${qs}`, {
    method: 'GET',
    headers: { Accept: 'application/json' },
    signal: opts?.signal,
  });
  if (!response.ok) {
    const problem = (await response.json().catch(() => null)) as { detail?: string } | null;
    throw new ExternalSourceError(
      problem?.detail || response.statusText || `HTTP ${response.status}`,
      response.status,
      response.status === 401,
    );
  }
  return (await response.json()) as ServerBookPage;
}

export async function getExternalBook(
  source: SearchSource,
  bookId: string,
  signal?: AbortSignal,
): Promise<ServerBook> {
  const response = await sendExternalAuthedRequest(
    source,
    `/api/v1/books/${encodeURIComponent(bookId)}`,
    {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal,
    },
  );
  if (!response.ok) {
    const problem = (await response.json().catch(() => null)) as { detail?: string } | null;
    throw new ExternalSourceError(
      problem?.detail || response.statusText || `HTTP ${response.status}`,
      response.status,
      response.status === 401,
    );
  }
  return (await response.json()) as ServerBook;
}

/**
 * Optional on-demand endpoint (`GET /api/v1/books/{id}/sources`).
 * Standard BookRoom servers return 404, which is silently ignored as `[]`.
 */
export async function getExternalBookSources(
  source: SearchSource,
  bookId: string,
  signal?: AbortSignal,
): Promise<BookAlternate[]> {
  const response = await sendExternalAuthedRequest(
    source,
    `/api/v1/books/${encodeURIComponent(bookId)}/sources`,
    {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal,
    },
  );
  if (response.status === 404 || response.status === 405 || response.status === 501) {
    return [];
  }
  if (!response.ok) {
    const problem = (await response.json().catch(() => null)) as { detail?: string } | null;
    throw new ExternalSourceError(
      problem?.detail || response.statusText || `HTTP ${response.status}`,
      response.status,
      response.status === 401,
    );
  }
  const data = (await response.json().catch(() => null)) as { items?: BookAlternate[] } | null;
  return Array.isArray(data?.items) ? data.items : [];
}

/**
 * Resolve a relative or same-origin path against an external SearchSource URL.
 * Returns null if `rawPath` points to a different origin (e.g. external CDN).
 */
export function resolveExternalPath(sourceUrl: string, rawPath: string): string | null {
  const base = normalizeExternalBaseUrl(sourceUrl);
  if (!rawPath) return null;
  if (rawPath.startsWith('/')) return rawPath;
  try {
    const baseObj = new URL(base);
    const targetObj = new URL(rawPath, base);
    if (targetObj.origin === baseObj.origin) {
      return `${targetObj.pathname}${targetObj.search}`;
    }
    return null;
  } catch {
    return null;
  }
}

export function resolveExternalFullUrl(sourceUrl: string, rawPath?: string): string {
  const base = normalizeExternalBaseUrl(sourceUrl);
  if (!rawPath) return base;
  if (rawPath.startsWith('/')) return `${base}${rawPath}`;
  try {
    return new URL(rawPath, base).href;
  } catch {
    return `${base}/${rawPath.replace(/^\/+/, '')}`;
  }
}

export async function fetchExternalBookCoverBlob(
  source: SearchSource,
  bookId: string,
  opts?: { coverPath?: string; signal?: AbortSignal },
): Promise<Blob | null> {
  return enqueueExternalCoverTask(source.id, opts?.signal, async () => {
    const defaultPath = `/api/v1/books/${encodeURIComponent(bookId)}/cover`;
    const relativePath = opts?.coverPath
      ? resolveExternalPath(source.url, opts.coverPath)
      : defaultPath;

    let response: Response;
    if (relativePath) {
      response = await sendExternalAuthedRequest(source, relativePath, {
        method: 'GET',
        signal: opts?.signal,
      });
    } else if (opts?.coverPath) {
      response = await fetch(opts.coverPath, { method: 'GET', signal: opts?.signal });
    } else {
      return null;
    }
    if (!response.ok) return null;
    const blob = await response.blob();
    return blob.size > 0 ? blob : null;
  });
}

export async function fetchExternalBookCoverUrl(
  source: SearchSource,
  bookId: string,
  opts?: { cacheKeyId?: string; coverPath?: string; signal?: AbortSignal },
): Promise<string | null> {
  const cacheHash = opts?.cacheKeyId ?? bookId;
  const epoch = getCoverCacheEpoch();
  return getOrCreateInFlightCoverFetch(cacheHash, source.id, async () => {
    const blob = await fetchExternalBookCoverBlob(source, bookId, {
      coverPath: opts?.coverPath,
      signal: opts?.signal,
    });
    if (!blob) return null;
    return storeServerBookCoverBlob(cacheHash, blob, source.id, epoch);
  });
}

export async function downloadExternalBookResponse(
  source: SearchSource,
  opts: { bookId: string; filePath?: string; signal?: AbortSignal },
): Promise<Response> {
  const defaultPath = `/api/v1/books/${encodeURIComponent(opts.bookId)}/file`;
  const relativePath = opts.filePath ? resolveExternalPath(source.url, opts.filePath) : defaultPath;

  let response: Response;
  if (relativePath) {
    response = await sendExternalAuthedRequest(source, relativePath, {
      method: 'GET',
      signal: opts.signal,
    });
  } else if (opts.filePath) {
    response = await fetch(opts.filePath, { method: 'GET', signal: opts.signal });
  } else {
    throw new ExternalSourceError('Missing file path', 400);
  }

  if (!response.ok) {
    const problem = (await response.json().catch(() => null)) as { detail?: string } | null;
    throw new ExternalSourceError(
      problem?.detail || response.statusText || `HTTP ${response.status}`,
      response.status,
      response.status === 401,
    );
  }

  const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
  if (contentType.includes('text/html') || contentType.includes('application/xhtml+xml')) {
    throw new ExternalSourceError('Upstream returned HTML instead of a book file', 415);
  }

  return response;
}

export interface ExternalConnectionTestResult {
  ok: boolean;
  latencyMs: number;
  totalBooks?: number;
  error?: string;
}

export async function testExternalSourceConnection(
  source: SearchSource,
  signal?: AbortSignal,
): Promise<ExternalConnectionTestResult> {
  const startedAt = Date.now();
  try {
    if (!isAnonymousSearchSource(source)) {
      await authenticateExternalSource(source);
    }
    const page = await listExternalBooks(source, { limit: 1, signal });
    return {
      ok: true,
      latencyMs: Math.max(1, Date.now() - startedAt),
      totalBooks: page.total,
    };
  } catch (err) {
    return {
      ok: false,
      latencyMs: Math.max(1, Date.now() - startedAt),
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
