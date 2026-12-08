import { fetch as tauriFetch } from '@tauri-apps/plugin-http';
import {
  createBasicAuth,
  fetchWithAuth,
  needsImageProxy,
  upstreamAuthHeader,
  withOriginSuppressed,
} from '@/app/opds/utils/opdsReq';
import { isTauriAppPlatform, isWebAppPlatform } from '@/services/environment';
import {
  getPopularCatalogCredentials,
  POPULAR_OPDS_SOURCE_ID,
} from '@/services/opds/popularCatalogs';
import type { OPDSCatalog } from '@/types/opds';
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
import type {
  ProblemCode,
  StreamFrame as ContractStreamFrame,
} from '@/services/bookroom/contract.gen';
import {
  authenticateExternalSource,
  getValidExternalAccessToken,
  isAnonymousSearchSource,
  refreshExternalTokenOn401,
} from '@/services/bookroom/externalSession';
import { getSession, refreshSession } from '@/services/bookroom/session';
import {
  DEFAULT_EXTERNAL_TIMEOUT_MS,
  ExternalSourceError,
  isAbortError,
  normalizeExternalBaseUrl,
  sendExternalRawRequest,
  type ExternalRequestOptions,
  type ExternalTransportResult,
} from '@/services/bookroom/externalTransport';
import type { RemoteSubSourceList, SearchSource } from '@/types/searchSource';
import { tlsFetch } from '@/utils/tls';

const MAX_COVER_CONCURRENCY_PER_SOURCE = 5;
const NEGATIVE_COVER_CACHE_TTL_MS = 5 * 60 * 1000;
const NEGATIVE_COVER_CACHE_MAX = 2000;

const negativeCoverCache = new Map<string, number>();

const makeNegativeCoverKey = (sourceId: string, bookId: string, coverPath?: string): string =>
  `${sourceId}\0${bookId}\0${coverPath ?? ''}`;

const isCoverNegativelyCached = (key: string): boolean => {
  const expiresAt = negativeCoverCache.get(key);
  if (expiresAt === undefined) return false;
  if (expiresAt > Date.now()) return true;
  negativeCoverCache.delete(key);
  return false;
};

const markCoverNegativeCache = (key: string): void => {
  if (negativeCoverCache.size >= NEGATIVE_COVER_CACHE_MAX) {
    const oldest = negativeCoverCache.keys().next().value;
    if (oldest !== undefined) negativeCoverCache.delete(oldest);
  }
  negativeCoverCache.set(key, Date.now() + NEGATIVE_COVER_CACHE_TTL_MS);
};

export const clearExternalCoverNegativeCache = (): void => {
  negativeCoverCache.clear();
};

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

export const DEFAULT_EXTERNAL_STREAM_IDLE_TIMEOUT_MS = 45_000;

const isGenuineUpstreamUnsupported = (
  result: Pick<ExternalTransportResult, 'response' | 'fromProxy' | 'upstreamStatus'>,
): boolean => {
  const status = result.fromProxy ? result.upstreamStatus : result.response.status;
  return status !== null && (status === 404 || status === 405 || status === 501);
};

const buildExternalHttpError = async (
  result: ExternalTransportResult,
): Promise<ExternalSourceError> => {
  const { response, fromProxy, upstreamStatus } = result;
  const problem = (await response.json().catch(() => null)) as {
    detail?: string;
    title?: string;
  } | null;
  const isUpstreamAuth =
    (response.status === 401 || response.status === 403) &&
    (!fromProxy || upstreamStatus === 401 || upstreamStatus === 403);
  return new ExternalSourceError(
    problem?.detail || problem?.title || response.statusText || `HTTP ${response.status}`,
    response.status,
    isUpstreamAuth,
  );
};

/**
 * Send an authenticated (or anonymous) request to an external SearchSource,
 * preserving `{ response, fromProxy, upstreamStatus }`.
 * On 401, inspects `upstreamStatus` vs `fromProxy` so a BookRoom web proxy 401
 * refreshes the primary BookRoom session while an upstream 401 refreshes the
 * external source session.
 */
export async function sendExternalAuthedRequest(
  source: SearchSource,
  path: string,
  options: ExternalRequestOptions = {},
): Promise<ExternalTransportResult> {
  const sendOnce = async (token: string | null): Promise<ExternalTransportResult> => {
    const headers: Record<string, string> = { ...(options.headers ?? {}) };
    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
    }
    return sendExternalRawRequest(source, path, {
      ...options,
      headers,
    });
  };

  const usedToken = await getValidExternalAccessToken(source);
  let result = await sendOnce(usedToken);

  if (result.response.status === 401) {
    if (result.fromProxy && result.upstreamStatus === null) {
      const refreshed = await refreshSession();
      if (refreshed) {
        result = await sendOnce(usedToken);
      }
    } else if (
      (result.upstreamStatus === 401 || !result.fromProxy) &&
      !isAnonymousSearchSource(source)
    ) {
      const nextToken = await refreshExternalTokenOn401(source, usedToken);
      if (nextToken) {
        result = await sendOnce(nextToken);
      }
    }
  }

  return result;
}

export interface ExternalBooksQuery extends LibraryBooksQuery {
  sources?: string[];
  streamIdleTimeoutMs?: number;
}

const buildBooksQueryString = (opts?: ExternalBooksQuery): string => {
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
  if (opts?.sort) {
    params.set('sort', opts.sort);
  }
  if (opts?.order) {
    params.set('order', opts.order);
  }
  const sources = opts?.sources?.map((s) => s.trim()).filter(Boolean);
  if (sources && sources.length > 0) {
    params.set('sources', sources.join(','));
  }
  if (opts?.cursor) {
    params.set('cursor', opts.cursor);
  }
  const limit = Math.max(1, Math.min(200, opts?.limit ?? SERVER_CATALOG_PAGE_SIZE));
  params.set('limit', String(limit));
  return params.toString();
};

export type ExternalStreamStartFrame = {
  type: 'start';
} & Pick<ContractStreamFrame, 'protocolVersion' | 'query' | 'sourcesTotal' | 'fastPhaseMs'>;

export type ExternalStreamBatchFrame = {
  type: 'batch';
  items: ServerBook[];
} & Pick<
  ContractStreamFrame,
  'phase' | 'provider' | 'providerName' | 'sourcesDone' | 'sourcesTotal'
>;

export type ExternalStreamProgressFrame = {
  type: 'progress';
} & Pick<ContractStreamFrame, 'provider' | 'providerName' | 'sourcesDone' | 'sourcesTotal'>;

export type ExternalStreamWarningFrame = {
  type: 'warning';
  code: ProblemCode | (string & {});
  message: string;
} & Pick<
  ContractStreamFrame,
  'provider' | 'providerName' | 'sourcesDone' | 'sourcesTotal' | 'challengeKind' | 'retryAfterSeconds'
>;

export type ExternalStreamDoneFrame = {
  type: 'done';
  nextCursor?: string | null;
} & Pick<ContractStreamFrame, 'sourcesDone' | 'sourcesTotal' | 'totalItems' | 'elapsedMs'>;

export type ExternalStreamErrorFrame = {
  type: 'error';
  message: string;
} & Pick<ContractStreamFrame, 'code' | 'challengeKind' | 'retryAfterSeconds'>;

export interface ExternalStreamCallbacks {
  onStart?: (frame: ExternalStreamStartFrame) => void;
  onBatch?: (frame: ExternalStreamBatchFrame) => void;
  onProgress?: (frame: ExternalStreamProgressFrame) => void;
  onWarning?: (frame: ExternalStreamWarningFrame) => void;
  onDone?: (frame: ExternalStreamDoneFrame) => void;
  onError?: (frame: ExternalStreamErrorFrame) => void;
}

const dispatchNdjsonLine = (
  rawLine: string,
  callbacks: ExternalStreamCallbacks,
  sourceMeta: { id: string; name: string },
  state: {
    accumulated: ServerBook[];
    total?: number;
    nextCursor?: string;
    sawDone: boolean;
    sawError: boolean;
  },
): void => {
  const trimmed = rawLine.trim();
  if (!trimmed) return;
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    callbacks.onWarning?.({
      type: 'warning',
      provider: sourceMeta.id,
      providerName: sourceMeta.name,
      code: 'malformed_frame',
      message: 'Malformed NDJSON frame in search stream',
    });
    return;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    callbacks.onWarning?.({
      type: 'warning',
      provider: sourceMeta.id,
      providerName: sourceMeta.name,
      code: 'malformed_frame',
      message: 'Malformed NDJSON frame in search stream',
    });
    return;
  }
  const type = parsed['type'];
  switch (type) {
    case 'start': {
      callbacks.onStart?.(parsed as unknown as ExternalStreamStartFrame);
      break;
    }
    case 'batch': {
      if (!Array.isArray(parsed['items'])) {
        callbacks.onWarning?.({
          type: 'warning',
          provider:
            typeof parsed['provider'] === 'string' ? parsed['provider'] : sourceMeta.id,
          providerName:
            typeof parsed['providerName'] === 'string'
              ? parsed['providerName']
              : sourceMeta.name,
          code: 'malformed_frame',
          message: 'Malformed batch frame in search stream',
        });
        return;
      }
      const items = parsed['items'] as ServerBook[];
      state.accumulated.push(...items);
      callbacks.onBatch?.({
        ...(parsed as unknown as ExternalStreamBatchFrame),
        items,
      });
      break;
    }
    case 'progress': {
      callbacks.onProgress?.(parsed as unknown as ExternalStreamProgressFrame);
      break;
    }
    case 'warning': {
      callbacks.onWarning?.({
        type: 'warning',
        provider: typeof parsed['provider'] === 'string' ? parsed['provider'] : undefined,
        providerName:
          typeof parsed['providerName'] === 'string' ? parsed['providerName'] : undefined,
        code: typeof parsed['code'] === 'string' ? parsed['code'] : 'warning',
        message: typeof parsed['message'] === 'string' ? parsed['message'] : '',
        sourcesDone: typeof parsed['sourcesDone'] === 'number' ? parsed['sourcesDone'] : undefined,
        sourcesTotal:
          typeof parsed['sourcesTotal'] === 'number' ? parsed['sourcesTotal'] : undefined,
        challengeKind:
          typeof parsed['challengeKind'] === 'string'
            ? (parsed['challengeKind'] as ExternalStreamWarningFrame['challengeKind'])
            : undefined,
        retryAfterSeconds:
          typeof parsed['retryAfterSeconds'] === 'number'
            ? parsed['retryAfterSeconds']
            : undefined,
      });
      break;
    }
    case 'ping': {
      break;
    }
    case 'done': {
      state.sawDone = true;
      const doneFrame = parsed as unknown as ExternalStreamDoneFrame;
      if (typeof doneFrame.totalItems === 'number') {
        state.total = doneFrame.totalItems;
      }
      if (typeof doneFrame.nextCursor === 'string' && doneFrame.nextCursor) {
        state.nextCursor = doneFrame.nextCursor;
      } else if (doneFrame.nextCursor === null) {
        state.nextCursor = undefined;
      }
      callbacks.onDone?.(doneFrame);
      break;
    }
    case 'error': {
      state.sawError = true;
      callbacks.onError?.({
        type: 'error',
        code: typeof parsed['code'] === 'string' ? (parsed['code'] as ProblemCode) : undefined,
        message:
          typeof parsed['message'] === 'string' && parsed['message']
            ? parsed['message']
            : 'Stream error',
        challengeKind:
          typeof parsed['challengeKind'] === 'string'
            ? (parsed['challengeKind'] as ExternalStreamErrorFrame['challengeKind'])
            : undefined,
        retryAfterSeconds:
          typeof parsed['retryAfterSeconds'] === 'number'
            ? parsed['retryAfterSeconds']
            : undefined,
      });
      break;
    }
    default: {
      callbacks.onWarning?.({
        type: 'warning',
        provider: sourceMeta.id,
        providerName: sourceMeta.name,
        code: 'unknown_frame_type',
        message: `Unknown stream frame type: ${String(type ?? 'missing')}`,
      });
      break;
    }
  }
};

const readChunkWithIdleTimeout = async (
  reader: ReadableStreamDefaultReader<Uint8Array>,
  idleTimeoutMs: number,
  signal?: AbortSignal,
): Promise<{ result: ReadableStreamReadResult<Uint8Array>; timedOut: boolean }> => {
  if (!idleTimeoutMs || idleTimeoutMs <= 0) {
    return { result: await reader.read(), timedOut: false };
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      reject(new ExternalSourceError('Search stream timed out waiting for data', 504));
    }, idleTimeoutMs);
  });
  const onAbort = () => {
    if (timer) clearTimeout(timer);
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const result = await Promise.race([reader.read(), timeoutPromise]);
    return { result, timedOut: false };
  } catch (err) {
    if (timedOut) {
      return {
        result: { value: undefined, done: true },
        timedOut: true,
      };
    }
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
};

/**
 * Search an external BookRoom-compatible server using NDJSON streaming negotiation
 * (`Accept: application/x-ndjson, application/json;q=0.9` + `?stream=1`), falling
 * back seamlessly to standard `application/json` `ServerBookPage` responses.
 */
export async function searchExternalBooksStream(
  source: SearchSource,
  opts: ExternalBooksQuery | undefined,
  callbacks: ExternalStreamCallbacks,
): Promise<ServerBookPage> {
  const qs = buildBooksQueryString(opts);
  const streamQs = qs ? `${qs}&stream=1` : 'stream=1';
  const connectController = new AbortController();
  const onCallerAbort = () => connectController.abort(opts?.signal?.reason);
  if (opts?.signal) {
    if (opts.signal.aborted) {
      onCallerAbort();
    } else {
      opts.signal.addEventListener('abort', onCallerAbort, { once: true });
    }
  }
  let connectTimedOut = false;
  const connectTimer = setTimeout(() => {
    connectTimedOut = true;
    connectController.abort(new DOMException('Search request timed out', 'TimeoutError'));
  }, DEFAULT_EXTERNAL_TIMEOUT_MS);

  let transportResult: ExternalTransportResult;
  try {
    transportResult = await sendExternalAuthedRequest(source, `/api/v1/books?${streamQs}`, {
      method: 'GET',
      headers: { Accept: 'application/x-ndjson, application/json;q=0.9' },
      signal: connectController.signal,
      timeoutMs: null,
    });
  } catch (err) {
    if (connectTimedOut && !opts?.signal?.aborted) {
      callbacks.onWarning?.({
        type: 'warning',
        provider: source.id,
        providerName: source.name,
        code: 'stream_interrupted',
        message: 'Search request timed out',
      });
      throw new ExternalSourceError('Search request timed out', 504);
    }
    throw err;
  } finally {
    clearTimeout(connectTimer);
    opts?.signal?.removeEventListener('abort', onCallerAbort);
  }

  const { response } = transportResult;
  if (!response.ok) {
    throw await buildExternalHttpError(transportResult);
  }

  const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
  const isNdjson =
    contentType.includes('application/x-ndjson') || contentType.includes('application/ndjson');

  if (!isNdjson) {
    const page = (await response.json()) as ServerBookPage;
    const items = Array.isArray(page.items) ? page.items : [];
    const total = page.total ?? items.length;
    callbacks.onBatch?.({
      type: 'batch',
      phase: 'fast',
      provider: source.id,
      providerName: source.name,
      sourcesDone: 1,
      sourcesTotal: 1,
      items,
    });
    callbacks.onDone?.({
      type: 'done',
      sourcesDone: 1,
      sourcesTotal: 1,
      totalItems: total,
      elapsedMs: 0,
      nextCursor: page.nextCursor ?? null,
    });
    return { items, total, nextCursor: page.nextCursor };
  }

  const state = {
    accumulated: [] as ServerBook[],
    total: undefined as number | undefined,
    nextCursor: undefined as string | undefined,
    sawDone: false,
    sawError: false,
  };
  const sourceMeta = { id: source.id, name: source.name };

  if (!response.body) {
    const text = await response.text();
    for (const line of text.split('\n')) {
      dispatchNdjsonLine(line, callbacks, sourceMeta, state);
    }
    if (!state.sawDone && !state.sawError && !opts?.signal?.aborted) {
      callbacks.onWarning?.({
        type: 'warning',
        provider: source.id,
        providerName: source.name,
        code: 'stream_interrupted',
        message: 'Search stream interrupted before completion',
      });
    }
    return {
      items: state.accumulated,
      total: state.total ?? state.accumulated.length,
      nextCursor: state.nextCursor,
    };
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  const idleTimeoutMs = opts?.streamIdleTimeoutMs ?? DEFAULT_EXTERNAL_STREAM_IDLE_TIMEOUT_MS;
  let buffer = '';

  try {
    for (;;) {
      const { result, timedOut } = await readChunkWithIdleTimeout(
        reader,
        idleTimeoutMs,
        opts?.signal,
      );
      if (timedOut) {
        callbacks.onWarning?.({
          type: 'warning',
          provider: source.id,
          providerName: source.name,
          code: 'stream_interrupted',
          message: 'Search stream timed out waiting for data',
        });
        throw new ExternalSourceError('Search stream timed out', 504);
      }
      const { value, done } = result;
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let nlIdx = buffer.indexOf('\n');
      while (nlIdx >= 0) {
        const line = buffer.slice(0, nlIdx);
        buffer = buffer.slice(nlIdx + 1);
        dispatchNdjsonLine(line, callbacks, sourceMeta, state);
        nlIdx = buffer.indexOf('\n');
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) {
      let trailingValid = false;
      try {
        JSON.parse(buffer.trim());
        trailingValid = true;
      } catch {
        trailingValid = false;
      }
      if (trailingValid) {
        dispatchNdjsonLine(buffer, callbacks, sourceMeta, state);
      } else {
        callbacks.onWarning?.({
          type: 'warning',
          provider: source.id,
          providerName: source.name,
          code: 'truncated_frame',
          message: 'Truncated NDJSON frame at end of search stream',
        });
      }
    }
    if (!state.sawDone && !state.sawError && !opts?.signal?.aborted) {
      callbacks.onWarning?.({
        type: 'warning',
        provider: source.id,
        providerName: source.name,
        code: 'stream_interrupted',
        message: 'Search stream interrupted before completion',
      });
    }
  } finally {
    await reader.cancel().catch(() => {});
  }

  return {
    items: state.accumulated,
    total: state.total ?? state.accumulated.length,
    nextCursor: state.nextCursor,
  };
}

export async function listExternalBooks(
  source: SearchSource,
  opts?: ExternalBooksQuery,
): Promise<ServerBookPage> {
  const qs = buildBooksQueryString(opts);
  const result = await sendExternalAuthedRequest(source, `/api/v1/books?${qs}`, {
    method: 'GET',
    headers: { Accept: 'application/json' },
    signal: opts?.signal,
  });
  if (!result.response.ok) {
    throw await buildExternalHttpError(result);
  }
  return (await result.response.json()) as ServerBookPage;
}

export async function getExternalBook(
  source: SearchSource,
  bookId: string,
  signal?: AbortSignal,
): Promise<ServerBook> {
  const result = await sendExternalAuthedRequest(
    source,
    `/api/v1/books/${encodeURIComponent(bookId)}`,
    {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal,
    },
  );
  if (!result.response.ok) {
    throw await buildExternalHttpError(result);
  }
  return (await result.response.json()) as ServerBook;
}

/**
 * Optional on-demand endpoint (`GET /api/v1/books/{id}/sources`).
 * Genuine upstream 404/405/501 responses are silently ignored as `[]`.
 */
export async function getExternalBookSources(
  source: SearchSource,
  bookId: string,
  signal?: AbortSignal,
): Promise<BookAlternate[]> {
  const result = await sendExternalAuthedRequest(
    source,
    `/api/v1/books/${encodeURIComponent(bookId)}/sources`,
    {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal,
    },
  );
  if (isGenuineUpstreamUnsupported(result)) {
    return [];
  }
  if (!result.response.ok) {
    throw await buildExternalHttpError(result);
  }
  const data = (await result.response.json().catch(() => null)) as {
    items?: BookAlternate[];
  } | null;
  return Array.isArray(data?.items) ? data.items : [];
}

/**
 * List available sub-sources on an external BookRoom-compatible server (`GET /api/v1/sources`).
 * Returns `null` ONLY on genuine upstream 404/405/501 so proxy/auth errors always surface.
 */
export async function listExternalSubSources(
  source: SearchSource,
  signal?: AbortSignal,
): Promise<RemoteSubSourceList | null> {
  const result = await sendExternalAuthedRequest(source, '/api/v1/sources', {
    method: 'GET',
    headers: { Accept: 'application/json' },
    signal,
  });
  if (isGenuineUpstreamUnsupported(result)) {
    return null;
  }
  if (!result.response.ok) {
    throw await buildExternalHttpError(result);
  }
  const data = (await result.response.json().catch(() => null)) as Partial<RemoteSubSourceList> | null;
  const items = Array.isArray(data?.items) ? data.items : [];
  return {
    items,
    groups: Array.isArray(data?.groups) ? data.groups : undefined,
    total: typeof data?.total === 'number' ? data.total : items.length,
  };
}

/**
 * Resolve a relative or same-origin path against an external SearchSource URL,
 * stripping `baseObj.pathname` on same-origin URLs so subpaths are never doubled.
 * Returns null if `rawPath` points to a different origin (e.g. external CDN) or
 * sits outside a configured subpath on the same origin.
 */
export function resolveExternalPath(sourceUrl: string, rawPath: string): string | null {
  const base = normalizeExternalBaseUrl(sourceUrl);
  if (!rawPath) return null;
  let basePath = '';
  let baseOrigin = '';
  try {
    const baseObj = new URL(base);
    baseOrigin = baseObj.origin;
    basePath = baseObj.pathname.replace(/\/+$/, '');
  } catch {
    basePath = '';
  }

  if (rawPath.startsWith('/')) {
    if (basePath && (rawPath === basePath || rawPath.startsWith(`${basePath}/`))) {
      const stripped = rawPath.slice(basePath.length);
      return stripped || '/';
    }
    return rawPath;
  }

  try {
    const targetObj = new URL(rawPath, base);
    if (baseOrigin && targetObj.origin === baseOrigin) {
      if (basePath) {
        if (targetObj.pathname === basePath) {
          return `/${targetObj.search}`;
        }
        if (targetObj.pathname.startsWith(`${basePath}/`)) {
          return `${targetObj.pathname.slice(basePath.length)}${targetObj.search}`;
        }
        return null;
      }
      return `${targetObj.pathname}${targetObj.search}`;
    }
    return null;
  } catch {
    return null;
  }
}

export function applyFormatOverrideToPath(
  rawPath: string,
  formatOverride?: 'txt' | 'epub',
): string {
  if (!formatOverride) return rawPath;
  try {
    const isAbsolute = rawPath.includes('://');
    const urlObj = new URL(rawPath, 'https://placeholder.local');
    urlObj.searchParams.set('format', formatOverride);
    return isAbsolute ? urlObj.href : `${urlObj.pathname}${urlObj.search}`;
  } catch {
    const sep = rawPath.includes('?') ? '&' : '?';
    return `${rawPath}${sep}format=${encodeURIComponent(formatOverride)}`;
  }
}

async function getSavedOpdsCatalogsLazy(): Promise<OPDSCatalog[]> {
  try {
    const mod = await import('@/store/settingsStore');
    return mod.useSettingsStore.getState().settings?.opdsCatalogs ?? [];
  } catch {
    return [];
  }
}

async function fetchPopularOpdsAsset(
  url: string,
  opts: { isImage: boolean; signal?: AbortSignal; savedCatalogs?: OPDSCatalog[] },
): Promise<Response> {
  const savedCatalogs = opts.savedCatalogs ?? (await getSavedOpdsCatalogsLazy());
  const creds = getPopularCatalogCredentials(url, savedCatalogs);
  const useProxy = opts.isImage ? needsImageProxy(url) : isWebAppPlatform();

  if (opts.isImage && isWebAppPlatform() && !useProxy) {
    return fetch(url, {
      method: 'GET',
      mode: 'cors',
      credentials: 'omit',
      signal: opts.signal,
    });
  }

  const extraHeaders: Record<string, string> = {
    Accept: opts.isImage ? 'image/*, */*' : '*/*',
  };
  if (creds.username && !creds.password) {
    extraHeaders[upstreamAuthHeader(useProxy)] = createBasicAuth(creds.username, '');
  }

  return fetchWithAuth(
    url,
    creds.username,
    creds.password,
    useProxy,
    { signal: opts.signal, headers: extraHeaders },
    creds.customHeaders,
    Boolean(creds.allowSelfSignedCert),
  );
}

async function fetchCrossOriginExternal(url: string, signal?: AbortSignal): Promise<Response> {
  if (isWebAppPlatform() && getSession()) {
    return fetchWithAuth(url, undefined, undefined, true, { signal });
  }
  const fetchImpl = isTauriAppPlatform() ? tauriFetch : fetch;
  return tlsFetch(
    fetchImpl,
    url,
    {
      method: 'GET',
      headers: withOriginSuppressed({}),
      signal,
    },
    false,
  );
}

export function resolveExternalFullUrl(sourceUrl: string, rawPath?: string): string {
  const base = normalizeExternalBaseUrl(sourceUrl);
  if (!rawPath) return base;
  if (rawPath.startsWith('/')) {
    const rel = resolveExternalPath(base, rawPath);
    return rel ? `${base}${rel}` : `${base}${rawPath}`;
  }
  try {
    return new URL(rawPath, base).href;
  } catch {
    return `${base}/${rawPath.replace(/^\/+/, '')}`;
  }
}

export async function fetchExternalBookCoverBlob(
  source: SearchSource,
  bookId: string,
  opts?: { coverPath?: string; savedOpdsCatalogs?: OPDSCatalog[]; signal?: AbortSignal },
): Promise<Blob | null> {
  const negKey = makeNegativeCoverKey(source.id, bookId, opts?.coverPath);
  if (isCoverNegativelyCached(negKey)) {
    return null;
  }

  return enqueueExternalCoverTask(source.id, opts?.signal, async () => {
    if (isCoverNegativelyCached(negKey)) {
      return null;
    }
    const defaultPath = `/api/v1/books/${encodeURIComponent(bookId)}/cover`;
    const relativePath = opts?.coverPath
      ? resolveExternalPath(source.url, opts.coverPath)
      : defaultPath;

    let response: Response;
    try {
      if (source.id === POPULAR_OPDS_SOURCE_ID && opts?.coverPath) {
        response = await fetchPopularOpdsAsset(opts.coverPath, {
          isImage: true,
          signal: opts.signal,
          savedCatalogs: opts.savedOpdsCatalogs,
        });
      } else if (relativePath) {
        ({ response } = await sendExternalAuthedRequest(source, relativePath, {
          method: 'GET',
          signal: opts?.signal,
        }));
      } else if (opts?.coverPath) {
        response = await fetchCrossOriginExternal(opts.coverPath, opts?.signal);
      } else {
        return null;
      }
    } catch (err) {
      if (isAbortError(err, opts?.signal)) {
        throw err;
      }
      return null;
    }

    if (!response.ok) {
      if (
        response.status === 404 ||
        response.status === 410 ||
        response.status === 400 ||
        response.status === 422
      ) {
        markCoverNegativeCache(negKey);
      }
      return null;
    }

    const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
    if (contentType.includes('text/html') || contentType.includes('application/xhtml+xml')) {
      markCoverNegativeCache(negKey);
      return null;
    }

    const blob = await response.blob();
    if (blob.size <= 0) {
      markCoverNegativeCache(negKey);
      return null;
    }
    return blob;
  });
}

export async function fetchExternalBookCoverUrl(
  source: SearchSource,
  bookId: string,
  opts?: { cacheKeyId?: string; coverPath?: string; signal?: AbortSignal },
): Promise<string | null> {
  const negKey = makeNegativeCoverKey(source.id, bookId, opts?.coverPath);
  if (isCoverNegativelyCached(negKey)) {
    return null;
  }
  const cacheHash = opts?.cacheKeyId ?? bookId;
  const epoch = getCoverCacheEpoch();
  return getOrCreateInFlightCoverFetch(
    cacheHash,
    source.id,
    async (sharedSignal) => {
      const blob = await fetchExternalBookCoverBlob(source, bookId, {
        coverPath: opts?.coverPath,
        signal: sharedSignal,
      });
      if (!blob) return null;
      return storeServerBookCoverBlob(cacheHash, blob, source.id, epoch);
    },
    opts?.signal,
  );
}

export async function downloadExternalBookResponse(
  source: SearchSource,
  opts: {
    bookId: string;
    filePath?: string;
    formatOverride?: 'txt' | 'epub';
    savedOpdsCatalogs?: OPDSCatalog[];
    signal?: AbortSignal;
  },
): Promise<Response> {
  const defaultPath = `/api/v1/books/${encodeURIComponent(opts.bookId)}/file`;
  const effectiveRawPath = applyFormatOverrideToPath(
    opts.filePath || defaultPath,
    opts.formatOverride,
  );
  const relativePath = resolveExternalPath(source.url, effectiveRawPath);

  let response: Response;
  if (source.id === POPULAR_OPDS_SOURCE_ID) {
    if (!effectiveRawPath) {
      throw new ExternalSourceError('Missing file path', 400);
    }
    response = await fetchPopularOpdsAsset(effectiveRawPath, {
      isImage: false,
      signal: opts.signal,
      savedCatalogs: opts.savedOpdsCatalogs,
    });
    if (!response.ok) {
      const problem = (await response.json().catch(() => null)) as { detail?: string } | null;
      throw new ExternalSourceError(
        problem?.detail || response.statusText || `HTTP ${response.status}`,
        response.status,
        response.status === 401,
      );
    }
  } else if (relativePath) {
    const result = await sendExternalAuthedRequest(source, relativePath, {
      method: 'GET',
      signal: opts.signal,
    });
    if (!result.response.ok) {
      throw await buildExternalHttpError(result);
    }
    response = result.response;
  } else if (effectiveRawPath) {
    response = await fetchCrossOriginExternal(effectiveRawPath, opts.signal);
    if (!response.ok) {
      const problem = (await response.json().catch(() => null)) as { detail?: string } | null;
      throw new ExternalSourceError(
        problem?.detail || response.statusText || `HTTP ${response.status}`,
        response.status,
        response.status === 401,
      );
    }
  } else {
    throw new ExternalSourceError('Missing file path', 400);
  }

  const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
  if (contentType.includes('text/html') || contentType.includes('application/xhtml+xml')) {
    throw new ExternalSourceError('Upstream returned HTML instead of a book file', 415);
  }
  // BookRoom's /api/opds/proxy sanitizes text/html responses to application/octet-stream.
  // Sniff the leading bytes of a cloned stream so HTML interstitials never ingest as ebooks.
  if (
    (!contentType || contentType.includes('application/octet-stream')) &&
    typeof response.clone === 'function'
  ) {
    try {
      const cloned = response.clone();
      let headText = '';
      if (cloned.body && typeof cloned.body.getReader === 'function') {
        const reader = cloned.body.getReader();
        const chunks: Uint8Array[] = [];
        let total = 0;
        try {
          while (total < 512) {
            const { value, done } = await reader.read();
            if (done || !value) break;
            const remaining = 512 - total;
            chunks.push(value.byteLength > remaining ? value.subarray(0, remaining) : value);
            total += Math.min(value.byteLength, remaining);
          }
        } finally {
          await reader.cancel().catch(() => {});
        }
        const merged = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) {
          merged.set(chunk, offset);
          offset += chunk.byteLength;
        }
        headText = new TextDecoder('utf-8', { fatal: false }).decode(merged);
      } else {
        const blob = await cloned.blob();
        headText = await blob.slice(0, 512).text();
      }
      const trimmedHead = headText
        .replace(/^\uFEFF/, '')
        .trimStart()
        .toLowerCase();
      if (
        trimmedHead.startsWith('<') &&
        (trimmedHead.startsWith('<!doctype html') ||
          /^<html[\s>]/i.test(trimmedHead) ||
          /<(?:!doctype\s+html|html[\s>])/i.test(trimmedHead))
      ) {
        throw new ExternalSourceError('Upstream returned HTML instead of a book file', 415);
      }
    } catch (err) {
      if (err instanceof ExternalSourceError) throw err;
    }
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
    let errorMessage = err instanceof Error ? err.message : String(err);
    if (err instanceof ExternalSourceError && (err.status === 401 || err.status === 403)) {
      errorMessage = 'Authentication required — configure access token or login credentials';
    }
    return {
      ok: false,
      latencyMs: Math.max(1, Date.now() - startedAt),
      error: errorMessage,
    };
  }
}
