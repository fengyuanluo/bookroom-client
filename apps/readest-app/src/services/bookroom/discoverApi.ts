import type {
  AudioChapterPlayback,
  components,
  DiscoverBookInfo,
  DiscoverBooksResponse,
  DiscoverCatalogResponse,
  DiscoverImportRequest,
  DiscoverImportResponse,
  DiscoverOriginHit,
  DiscoverSource,
  DiscoverSourceKindsResponse,
  DiscoverWork,
  LegadoAffectedResponse,
  LegadoBookSource,
  LegadoExploreKind,
  LegadoFlexChildStyle,
  LegadoGroupCount,
  LegadoGroupListResponse,
  LegadoImportPreviewRequest,
  LegadoImportStatus,
  LegadoLoginActionRequest,
  LegadoLoginActionResponse,
  LegadoLoginUIResult,
  LegadoReplaceRule,
  LegadoReplaceRuleBatchRequest,
  LegadoReplaceRuleImportCommitRequest,
  LegadoReplaceRuleImportPreviewItem,
  LegadoReplaceRuleImportPreviewResponse,
  LegadoReplaceRuleImportResponse,
  LegadoReplaceRuleListResponse,
  LegadoRowUI,
  LegadoRuleSub,
  LegadoRuleSubListResponse,
  LegadoRuleSubRefreshResponse,
  LegadoSkippedImport,
  LegadoSourceBatchRequest,
  LegadoSourceCheckDone,
  LegadoSourceCheckProgress,
  LegadoSourceCheckRequest,
  LegadoSourceCheckResult,
  LegadoSourceImportCommitRequest,
  LegadoSourceImportPreviewItem,
  LegadoSourceImportPreviewResponse,
  LegadoSourceIDListResponse,
  LegadoSourceImportResponse,
  LegadoSourceListFilter,
  LegadoSourcePatch,
  LegadoSourceSort,
  LegadoSourceSummary,
  LegadoSourceSummaryListResponse,
  ResolveAudioChapterRequest,
  SerialCheckUpdateResponse,
  SwitchAudioSourceRequest,
  WorkAudioChapter,
  WorkAudioManifest,
} from './contract.gen';
import { getBaseUrl } from '@/services/environment';
import { fetchWithTimeout } from '@/utils/fetch';
import * as bookroomSession from './session';

// Re-export OpenAPI-generated types (single source of truth from BookRoom/api/openapi.yaml).
export type DiscoverMetadataHint = components['schemas']['DiscoverMetadataHint'];
export type DiscoverMetadataApplied = components['schemas']['DiscoverMetadataApplied'];
export type FlexChildStyle = LegadoFlexChildStyle;
export type ExploreKind = LegadoExploreKind;
export type LoginRowUI = LegadoRowUI;
export type LoginUIResponse = LegadoLoginUIResult;
export type DiscoverSourceSummary = DiscoverSource;
export type DiscoverMergedWork = DiscoverWork;
export type DiscoverImportResult = DiscoverImportResponse;
export type CheckUpdateResult = SerialCheckUpdateResponse;
export type LegadoSourceRecord = LegadoBookSource;
export type LegadoSourceBatchAction = LegadoSourceBatchRequest['action'];
export type LegadoReplaceRuleBatchAction = LegadoReplaceRuleBatchRequest['action'];
export type DiscoverMediaType = 'all' | 'text' | 'audio';
export type LegadoSourceTypeFilter = 0 | 1 | 3;

export type {
  AudioChapterPlayback,
  DiscoverBookInfo,
  DiscoverBooksResponse,
  DiscoverCatalogResponse,
  DiscoverImportRequest,
  DiscoverImportResponse,
  DiscoverOriginHit,
  DiscoverSourceKindsResponse,
  LegadoGroupCount,
  LegadoImportPreviewRequest,
  LegadoImportStatus,
  LegadoLoginActionRequest,
  LegadoLoginActionResponse,
  LegadoReplaceRule,
  LegadoReplaceRuleImportCommitRequest,
  LegadoReplaceRuleImportPreviewItem,
  LegadoReplaceRuleImportPreviewResponse,
  LegadoReplaceRuleImportResponse,
  LegadoRuleSub,
  LegadoSkippedImport,
  LegadoSourceCheckDone,
  LegadoSourceCheckProgress,
  LegadoSourceCheckRequest,
  LegadoSourceCheckResult,
  LegadoSourceImportCommitRequest,
  LegadoSourceImportPreviewItem,
  LegadoSourceImportPreviewResponse,
  LegadoSourceIDListResponse,
  LegadoSourceImportResponse,
  LegadoSourceListFilter,
  LegadoSourcePatch,
  LegadoSourceSort,
  LegadoSourceSummary,
  LegadoSourceSummaryListResponse,
  ResolveAudioChapterRequest,
  SwitchAudioSourceRequest,
  WorkAudioChapter,
  WorkAudioManifest,
};

export interface DiscoverSourceError {
  sourceId: string;
  sourceName: string;
  code: string;
  detail: string;
  remediation?: string;
}

export interface DiscoverImportProgress {
  stage: 'book_info' | 'toc' | 'chapters' | 'download' | 'packaging' | string;
  current: number;
  total: number;
  message: string;
}

const DEFAULT_DISCOVER_TIMEOUT_MS = 30_000;
const SERIAL_WORK_TIMEOUT_MS = 30 * 60_000;
const DEFAULT_SSE_CONNECT_TIMEOUT_MS = 30_000;
const DEFAULT_SSE_IDLE_TIMEOUT_MS = 60_000;

function linkAbortSignals(external?: AbortSignal): {
  controller: AbortController;
  cleanup: () => void;
} {
  const controller = new AbortController();
  const onAbort = () => {
    const abortErr = new Error('Aborted');
    abortErr.name = 'AbortError';
    controller.abort(external?.reason ?? abortErr);
  };
  if (external) {
    if (external.aborted) {
      onAbort();
    } else {
      external.addEventListener('abort', onAbort, { once: true });
    }
  }
  return {
    controller,
    cleanup: () => {
      external?.removeEventListener('abort', onAbort);
    },
  };
}

async function fetchSSEHeaders(
  path: string,
  init: RequestInit,
  streamController: AbortController,
  connectTimeoutMs = DEFAULT_SSE_CONNECT_TIMEOUT_MS,
): Promise<Response> {
  let connectTimedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  if (connectTimeoutMs > 0) {
    timer = setTimeout(() => {
      connectTimedOut = true;
      streamController.abort(new DiscoverApiError('Stream connection timed out', 504, 'timeout'));
    }, connectTimeoutMs);
  }
  try {
    return await authFetch(path, { ...init, signal: streamController.signal }, { timeoutMs: 0 });
  } catch (err) {
    if (connectTimedOut) {
      throw new DiscoverApiError('Stream connection timed out', 504, 'timeout');
    }
    throw err;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function apiBase(): string {
  const configured = bookroomSession.getServerUrl?.();
  const base = configured || getBaseUrl?.() || '';
  return base ? base.replace(/\/+$/, '') : '';
}

export class DiscoverApiError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = 'DiscoverApiError';
    this.status = status;
    this.code = code;
  }
}

async function authFetch(
  path: string,
  init: RequestInit = {},
  options?: { timeoutMs?: number },
): Promise<Response> {
  const token = await bookroomSession.getValidAccessToken();
  const url = `${apiBase()}${path}`;
  const isStream = new Headers(init.headers).get('Accept')?.includes('text/event-stream');
  const timeoutMs = options?.timeoutMs ?? (isStream ? 0 : DEFAULT_DISCOVER_TIMEOUT_MS);

  const sendOnce = (bearer: string | null | undefined) => {
    const headers = new Headers(init.headers);
    if (bearer) {
      headers.set('Authorization', `Bearer ${bearer}`);
    }
    if (init.body && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }
    const reqInit: RequestInit = {
      ...init,
      headers,
      credentials: 'same-origin',
    };
    return timeoutMs > 0 ? fetchWithTimeout(url, reqInit, timeoutMs) : fetch(url, reqInit);
  };

  let res = await sendOnce(token);
  if (
    res.status === 401 &&
    token &&
    !init.signal?.aborted &&
    typeof bookroomSession.refreshSession === 'function'
  ) {
    const refreshed = await bookroomSession.refreshSession(token);
    if (refreshed && !init.signal?.aborted) {
      const nextToken = await bookroomSession.getValidAccessToken();
      if (nextToken && nextToken !== token) {
        await res.body?.cancel?.().catch(() => {});
        res = await sendOnce(nextToken);
      }
    }
  }
  if (!res.ok) {
    const errBody = (await res.json().catch(() => null)) as {
      detail?: string;
      title?: string;
      code?: string;
    } | null;
    throw new DiscoverApiError(
      errBody?.detail || errBody?.title || `HTTP ${res.status}`,
      res.status,
      errBody?.code,
    );
  }
  return res;
}

async function readSSEStream(
  body: ReadableStream<Uint8Array>,
  onFrame: (event: string, data: string) => void | boolean,
  options?: {
    signal?: AbortSignal;
    idleTimeoutMs?: number;
    onIdleTimeout?: () => void;
  },
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const signal = options?.signal;
  const idleTimeoutMs = options?.idleTimeoutMs ?? DEFAULT_SSE_IDLE_TIMEOUT_MS;
  let buffer = '';
  let pendingCR = false;
  let currentEvent = 'message';
  let dataLines: string[] = [];
  let stopEarly = false;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;

  const clearIdleTimer = () => {
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
  };

  const dispatchFrame = () => {
    if (dataLines.length > 0) {
      const res = onFrame(currentEvent, dataLines.join('\n'));
      dataLines = [];
      if (res === false) {
        stopEarly = true;
      }
    }
    currentEvent = 'message';
  };

  const processLine = (line: string) => {
    if (line === '') {
      dispatchFrame();
      return;
    }
    if (line.startsWith(':')) {
      return;
    }
    if (line.startsWith('event:')) {
      currentEvent = line.slice(6).trim() || 'message';
      return;
    }
    if (line.startsWith('data:')) {
      const raw = line.slice(5);
      dataLines.push(raw.startsWith(' ') ? raw.slice(1) : raw);
    }
  };

  const feedText = (chunk: string, flush: boolean) => {
    let text = chunk;
    if (pendingCR) {
      pendingCR = false;
      if (text.startsWith('\n')) {
        text = text.slice(1);
      }
    }
    if (!flush && text.endsWith('\r')) {
      buffer += text.slice(0, -1);
      const parts = buffer.split(/\r\n|\r|\n/);
      buffer = '';
      pendingCR = true;
      for (const line of parts) {
        if (stopEarly) break;
        processLine(line);
      }
      return;
    }
    buffer += text;
    const parts = buffer.split(/\r\n|\r|\n/);
    buffer = flush ? '' : (parts.pop() ?? '');
    for (const line of parts) {
      if (stopEarly) break;
      processLine(line);
    }
  };

  const readNextWithGuard = (): Promise<ReadableStreamReadResult<Uint8Array>> => {
    if (signal?.aborted) {
      const err = new Error('Aborted');
      err.name = 'AbortError';
      return Promise.reject(err);
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        clearIdleTimer();
        signal?.removeEventListener('abort', onAbort);
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        void reader.cancel().catch(() => {});
        const err = new Error('Aborted');
        err.name = 'AbortError';
        reject(err);
      };
      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }
      if (idleTimeoutMs > 0) {
        idleTimer = setTimeout(() => {
          if (settled) return;
          settled = true;
          cleanup();
          options?.onIdleTimeout?.();
          void reader.cancel().catch(() => {});
          reject(new DiscoverApiError('Stream timed out waiting for server data', 504, 'timeout'));
        }, idleTimeoutMs);
      }
      reader.read().then(
        (result) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(result);
        },
        (err) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(err);
        },
      );
    });
  };

  try {
    while (!stopEarly) {
      const { done, value } = await readNextWithGuard();
      if (done) break;
      feedText(decoder.decode(value, { stream: true }), false);
    }
    if (!stopEarly) {
      feedText(decoder.decode(), true);
      if (!stopEarly) {
        dispatchFrame();
      }
    } else {
      await reader.cancel().catch(() => {});
    }
  } finally {
    clearIdleTimer();
    reader.releaseLock();
  }
}

export async function fetchDiscoverCatalog(signal?: AbortSignal): Promise<DiscoverCatalogResponse> {
  const res = await authFetch('/api/v1/discover/catalog', { signal });
  return (await res.json()) as DiscoverCatalogResponse;
}

export async function fetchDiscoverSourceKinds(
  sourceId: string,
  refresh = false,
  signal?: AbortSignal,
): Promise<DiscoverSourceKindsResponse> {
  const qs = refresh ? '?refresh=true' : '';
  const res = await authFetch(
    `/api/v1/discover/sources/${encodeURIComponent(sourceId)}/kinds${qs}`,
    { signal },
  );
  return (await res.json()) as DiscoverSourceKindsResponse;
}

export async function fetchDiscoverBooks(params: {
  source: string;
  url?: string;
  page?: number;
  signal?: AbortSignal;
}): Promise<DiscoverBooksResponse> {
  const qs = new URLSearchParams({ source: params.source });
  if (params.url) qs.set('url', params.url);
  if (params.page) qs.set('page', String(params.page));
  const res = await authFetch(`/api/v1/discover/books?${qs.toString()}`, {
    signal: params.signal,
  });
  return (await res.json()) as DiscoverBooksResponse;
}

export type DiscoverSearchStreamEvent =
  | { type: 'results'; sourceId: string; delta?: boolean; items: DiscoverMergedWork[] }
  | { type: 'progress'; searched: number; total: number; availableTotal?: number; capped?: boolean }
  | { type: 'source_error'; error: DiscoverSourceError }
  | {
      type: 'done';
      total: number;
      searched?: number;
      availableTotal?: number;
      truncated?: boolean;
      /** 1-based result page this stream covered (server echoes the requested page). */
      page?: number;
      /** Whether any upstream source returned hits for this page. */
      hasMore?: boolean;
    };

const isPlaceholderMetadata = (value: string | undefined): boolean => {
  if (!value) return true;
  const trimmed = value.trim();
  return !trimmed || trimmed.toLowerCase() === 'unknown';
};

export const isAudioDiscoverWork = (
  work: Pick<DiscoverMergedWork, 'sourceType' | 'format' | 'origins'>,
): boolean => {
  if (work.sourceType === 1) return true;
  if (work.format?.toUpperCase() === 'LEGADOAUDIO') return true;
  const origins = work.origins ?? [];
  return origins.length > 0 && origins.every((o) => o.sourceType === 1);
};

export const discoverMergeKey = (
  work: Pick<DiscoverMergedWork, 'key' | 'sourceType' | 'format' | 'origins'>,
): string => `${work.key}\0${isAudioDiscoverWork(work) ? 'audio' : 'text'}`;

/**
 * Merges incoming delta work hits with accumulated search works using BookRoom's 4-bucket
 * ranking (tier desc -> inLibrary desc -> origins length desc -> canonical key asc).
 * Audio works (`sourceType === 1`) are kept strictly separate from text works.
 */
export function mergeDiscoverSearchWorks(
  existing: DiscoverMergedWork[],
  incoming: DiscoverMergedWork[],
): DiscoverMergedWork[] {
  const safeExisting = Array.isArray(existing) ? existing : [];
  const safeIncoming = Array.isArray(incoming) ? incoming : [];
  const byKey = new Map<string, DiscoverMergedWork>();
  for (const w of safeExisting) {
    if (!w || typeof w.key !== 'string') continue;
    byKey.set(discoverMergeKey(w), {
      ...w,
      origins: (w.origins ?? []).map((o) => ({ ...o })),
    });
  }
  for (const w of safeIncoming) {
    if (!w || typeof w.key !== 'string') continue;
    const mergeKey = discoverMergeKey(w);
    const cur = byKey.get(mergeKey);
    if (!cur) {
      byKey.set(mergeKey, {
        ...w,
        ...(w.sourceType != null ? { sourceType: w.sourceType } : {}),
        origins: (w.origins ?? []).map((o) => ({ ...o })),
      });
      continue;
    }
    const nextTier = w.tier ?? 0;
    if (nextTier > (cur.tier ?? 0)) {
      cur.tier = nextTier;
    }
    if (cur.sourceType == null && w.sourceType != null) {
      cur.sourceType = w.sourceType;
    }
    if (w.inLibrary) {
      cur.inLibrary = true;
      if (w.bookHash) cur.bookHash = w.bookHash;
      if (w.workId) cur.workId = w.workId;
      if (w.format) cur.format = w.format;
      if (w.isSerial) cur.isSerial = true;
    }
    if (isPlaceholderMetadata(cur.name) && !isPlaceholderMetadata(w.name)) cur.name = w.name;
    if (isPlaceholderMetadata(cur.author) && !isPlaceholderMetadata(w.author))
      cur.author = w.author;
    if (!cur.kind && w.kind) cur.kind = w.kind;
    if (!cur.wordCount && w.wordCount) cur.wordCount = w.wordCount;
    if (!cur.coverUrl && w.coverUrl) cur.coverUrl = w.coverUrl;
    if (!cur.intro && w.intro) cur.intro = w.intro;
    if (!cur.lastChapter && w.lastChapter) cur.lastChapter = w.lastChapter;
    const curIsAudio = isAudioDiscoverWork(cur);
    for (const o of w.origins ?? []) {
      if (o.sourceType != null && (o.sourceType === 1) !== curIsAudio) {
        continue;
      }
      const existingOrigin = cur.origins.find(
        (x) => x.sourceId === o.sourceId && x.bookUrl === o.bookUrl,
      );
      if (!existingOrigin) {
        cur.origins.push({ ...o });
      } else {
        if (existingOrigin.sourceType == null && o.sourceType != null) {
          existingOrigin.sourceType = o.sourceType;
        }
        if (!existingOrigin.name && o.name) existingOrigin.name = o.name;
        if (!existingOrigin.author && o.author) existingOrigin.author = o.author;
        if (!existingOrigin.intro && o.intro) existingOrigin.intro = o.intro;
        if (!existingOrigin.wordCount && o.wordCount) existingOrigin.wordCount = o.wordCount;
        if (!existingOrigin.kind && o.kind) existingOrigin.kind = o.kind;
        if (!existingOrigin.lastChapter && o.lastChapter) {
          existingOrigin.lastChapter = o.lastChapter;
        }
        if (!existingOrigin.coverUrl && o.coverUrl) existingOrigin.coverUrl = o.coverUrl;
      }
    }
  }
  const merged = Array.from(byKey.values());
  merged.sort((a, b) => {
    const tierDiff = (b.tier ?? 0) - (a.tier ?? 0);
    if (tierDiff !== 0) return tierDiff;
    if (Boolean(a.inLibrary) !== Boolean(b.inLibrary)) {
      return a.inLibrary ? -1 : 1;
    }
    const originDiff = (b.origins?.length ?? 0) - (a.origins?.length ?? 0);
    if (originDiff !== 0) return originDiff;
    if (a.key !== b.key) return a.key < b.key ? -1 : 1;
    const mkA = discoverMergeKey(a);
    const mkB = discoverMergeKey(b);
    return mkA < mkB ? -1 : mkA > mkB ? 1 : 0;
  });
  return merged;
}

export async function streamDiscoverSearch(
  query: string,
  options: {
    precision?: boolean;
    scope?: string;
    mediaType?: DiscoverMediaType;
    sourceType?: LegadoSourceTypeFilter;
    page?: number;
    signal?: AbortSignal;
    idleTimeoutMs?: number;
  },
  onEvent: (event: DiscoverSearchStreamEvent) => void,
): Promise<void> {
  const qs = new URLSearchParams({ q: query });
  if (options.precision) qs.set('precision', '1');
  if (options.scope) qs.set('scope', options.scope);
  if (options.mediaType && options.mediaType !== 'all') qs.set('mediaType', options.mediaType);
  if (options.sourceType != null) qs.set('sourceType', String(options.sourceType));
  if (options.page && options.page > 1) qs.set('page', String(options.page));
  const { controller: streamController, cleanup } = linkAbortSignals(options.signal);
  try {
    const res = await fetchSSEHeaders(
      `/api/v1/discover/search?${qs.toString()}`,
      {
        method: 'GET',
        headers: { Accept: 'text/event-stream' },
      },
      streamController,
    );
    const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
    if (!contentType.includes('text/event-stream')) {
      await res.body?.cancel?.().catch(() => {});
      throw new DiscoverApiError(
        'Unexpected response content type for search stream',
        502,
        'invalid_content_type',
      );
    }
    if (!res.body) {
      throw new DiscoverApiError('Empty search response stream', 502, 'incomplete_stream');
    }
    let sawDone = false;
    let streamError: DiscoverApiError | null = null;
    await readSSEStream(
      res.body,
      (event, raw): boolean | undefined => {
        let parsed: Record<string, unknown>;
        try {
          const decoded: unknown = JSON.parse(raw);
          if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
            return undefined;
          }
          parsed = decoded as Record<string, unknown>;
        } catch {
          return undefined; // Ignore SSE heartbeat frames
        }
        if (event === 'results') {
          const rawItems = parsed['items'];
          if (!Array.isArray(rawItems)) {
            return undefined;
          }
          const validItems = rawItems.filter(
            (item): item is DiscoverMergedWork =>
              Boolean(item) &&
              typeof item === 'object' &&
              typeof (item as { key?: unknown }).key === 'string',
          );
          onEvent({
            type: 'results',
            sourceId: String(parsed['sourceId'] ?? ''),
            delta: Boolean(parsed['delta']),
            items: validItems,
          });
        } else if (event === 'progress') {
          onEvent({
            type: 'progress',
            searched: Number(parsed['searched'] ?? 0),
            total: Number(parsed['total'] ?? 0),
            availableTotal:
              parsed['availableTotal'] != null ? Number(parsed['availableTotal']) : undefined,
            capped: Boolean(parsed['capped']),
          });
        } else if (event === 'source_error') {
          onEvent({
            type: 'source_error',
            error: parsed as unknown as DiscoverSourceError,
          });
        } else if (event === 'error') {
          const status = Number(parsed['status'] ?? 0);
          streamError = new DiscoverApiError(
            String(parsed['detail'] || parsed['code'] || 'Search failed'),
            status || 502,
            parsed['code'] ? String(parsed['code']) : 'search_error',
          );
          return false;
        } else if (event === 'done') {
          sawDone = true;
          onEvent({
            type: 'done',
            total: Number(parsed['total'] ?? 0),
            searched: parsed['searched'] != null ? Number(parsed['searched']) : undefined,
            availableTotal:
              parsed['availableTotal'] != null ? Number(parsed['availableTotal']) : undefined,
            truncated: Boolean(parsed['truncated']),
            page: parsed['page'] != null ? Number(parsed['page']) : undefined,
            hasMore: typeof parsed['hasMore'] === 'boolean' ? parsed['hasMore'] : undefined,
          });
        }
        return undefined;
      },
      {
        signal: streamController.signal,
        idleTimeoutMs: options.idleTimeoutMs,
        onIdleTimeout: () => streamController.abort(),
      },
    );
    if (streamError) {
      throw streamError;
    }
    if (!options.signal?.aborted && !sawDone) {
      throw new DiscoverApiError(
        'Search stream ended unexpectedly before completion',
        502,
        'incomplete_stream',
      );
    }
  } finally {
    cleanup();
  }
}

export async function importDiscoverBook(
  req: DiscoverImportRequest,
  options?: {
    onProgress?: (progress: DiscoverImportProgress) => void;
    signal?: AbortSignal;
    idleTimeoutMs?: number;
  },
): Promise<DiscoverImportResult> {
  const wantStream = Boolean(options?.onProgress);
  const path = wantStream ? '/api/v1/discover/import?stream=true' : '/api/v1/discover/import';
  if (!wantStream) {
    const res = await authFetch(path, {
      method: 'POST',
      body: JSON.stringify(req),
      signal: options?.signal,
    });
    return (await res.json()) as DiscoverImportResult;
  }

  const { controller: streamController, cleanup } = linkAbortSignals(options?.signal);
  try {
    const res = await fetchSSEHeaders(
      path,
      {
        method: 'POST',
        headers: { Accept: 'text/event-stream' },
        body: JSON.stringify(req),
      },
      streamController,
    );

    const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
    if (!contentType.includes('text/event-stream')) {
      if (contentType.includes('application/json')) {
        return (await res.json()) as DiscoverImportResult;
      }
      await res.body?.cancel?.().catch(() => {});
      throw new DiscoverApiError(
        'Unexpected response content type for import stream',
        502,
        'invalid_content_type',
      );
    }
    if (!res.body) {
      throw new DiscoverApiError('Empty import response stream', 502, 'incomplete_stream');
    }

    let finalResult: DiscoverImportResult | null = null;
    let streamError: DiscoverApiError | null = null;

    await readSSEStream(
      res.body,
      (event, raw): boolean | undefined => {
        let parsed: Record<string, unknown>;
        try {
          const decoded: unknown = JSON.parse(raw);
          if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
            return undefined;
          }
          parsed = decoded as Record<string, unknown>;
        } catch {
          // Ignore malformed heartbeat frames
          return undefined;
        }
        if (event === 'progress') {
          options?.onProgress?.({
            stage: String(parsed['stage'] ?? ''),
            current: Number(parsed['current'] ?? 0),
            total: Number(parsed['total'] ?? 0),
            message: String(parsed['message'] ?? ''),
          });
        } else if (event === 'done') {
          finalResult = parsed as unknown as DiscoverImportResult;
        } else if (event === 'error') {
          const status = Number(parsed['status'] ?? 0);
          streamError = new DiscoverApiError(
            String(parsed['detail'] || parsed['code'] || 'Import failed'),
            status || 502,
            String(parsed['code'] || 'import_error'),
          );
          return false;
        }
        return undefined;
      },
      {
        signal: streamController.signal,
        idleTimeoutMs: options?.idleTimeoutMs,
        onIdleTimeout: () => streamController.abort(),
      },
    );

    if (streamError) {
      throw streamError;
    }
    if (!finalResult) {
      throw new DiscoverApiError(
        'Import stream ended without a completion result',
        502,
        'incomplete_stream',
      );
    }
    return finalResult;
  } finally {
    cleanup();
  }
}

export async function checkWorkUpdate(
  workId: string,
  signal?: AbortSignal,
): Promise<CheckUpdateResult> {
  const res = await authFetch(
    `/api/v1/works/${encodeURIComponent(workId)}/check-update`,
    {
      method: 'POST',
      signal,
    },
    { timeoutMs: SERIAL_WORK_TIMEOUT_MS },
  );
  return (await res.json()) as CheckUpdateResult;
}

export async function rescrapeWork(
  workId: string,
  signal?: AbortSignal,
): Promise<DiscoverImportResult> {
  const res = await authFetch(
    `/api/v1/works/${encodeURIComponent(workId)}/rescrape`,
    {
      method: 'POST',
      signal,
    },
    { timeoutMs: SERIAL_WORK_TIMEOUT_MS },
  );
  return (await res.json()) as DiscoverImportResult;
}

// ───────────────────────── Legado audio works ─────────────────────────

/**
 * Resolve a server-relative audio relay path (`/api/v1/audio/stream/<token>`)
 * against the active BookRoom server base URL.
 */
export function resolveAbsoluteRelayUrl(relayUrl: string): string {
  const trimmed = relayUrl.trim();
  if (!trimmed) return '';
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  const base =
    apiBase() || (typeof window !== 'undefined' ? window.location.origin.replace(/\/+$/, '') : '');
  const path = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  return base ? `${base}${path}` : path;
}

export async function fetchWorkAudioManifest(
  workId: string,
  signal?: AbortSignal,
): Promise<WorkAudioManifest> {
  const res = await authFetch(`/api/v1/works/${encodeURIComponent(workId)}/audio`, {
    signal,
  });
  return (await res.json()) as WorkAudioManifest;
}

export async function switchWorkAudioSource(
  workId: string,
  body: SwitchAudioSourceRequest,
  signal?: AbortSignal,
): Promise<WorkAudioManifest> {
  const res = await authFetch(`/api/v1/works/${encodeURIComponent(workId)}/audio/switch-source`, {
    method: 'POST',
    body: JSON.stringify(body),
    signal,
  });
  return (await res.json()) as WorkAudioManifest;
}

export async function resolveWorkAudioChapter(
  workId: string,
  chapterIndex: number,
  body?: ResolveAudioChapterRequest,
  signal?: AbortSignal,
): Promise<AudioChapterPlayback> {
  const res = await authFetch(
    `/api/v1/works/${encodeURIComponent(workId)}/audio/chapters/${chapterIndex}/resolve`,
    {
      method: 'POST',
      body: JSON.stringify(body ?? {}),
      signal,
    },
  );
  return (await res.json()) as AudioChapterPlayback;
}

export async function fetchDiscoverBookInfo(
  sourceId: string,
  bookUrl: string,
  signal?: AbortSignal,
): Promise<DiscoverBookInfo> {
  const qs = new URLSearchParams({ source: sourceId, url: bookUrl });
  const res = await authFetch(`/api/v1/discover/book?${qs.toString()}`, { signal });
  return (await res.json()) as DiscoverBookInfo;
}

// ───────────────────────── Legado book sources (admin) ─────────────────────────

export interface LegadoSourceListQuery {
  limit?: number;
  offset?: number;
  q?: string;
  enabledOnly?: boolean;
  subId?: string;
  group?: string;
  filter?: LegadoSourceListFilter;
  sourceType?: LegadoSourceTypeFilter;
  sort?: LegadoSourceSort;
  order?: 'asc' | 'desc';
}

function buildLegadoSourceQuery(options: Omit<LegadoSourceListQuery, 'limit' | 'offset'>): string {
  const qs = new URLSearchParams();
  if (options.q) qs.set('q', options.q);
  if (options.enabledOnly) qs.set('enabledOnly', 'true');
  if (options.subId) qs.set('subId', options.subId);
  if (options.group) qs.set('group', options.group);
  if (options.filter) qs.set('filter', options.filter);
  if (options.sourceType != null) qs.set('sourceType', String(options.sourceType));
  if (options.sort) qs.set('sort', options.sort);
  if (options.order) qs.set('order', options.order);
  return qs.toString();
}

export async function listLegadoSourcesSummary(
  options: LegadoSourceListQuery = {},
): Promise<LegadoSourceSummaryListResponse> {
  const qs = new URLSearchParams();
  if (options.limit != null) qs.set('limit', String(options.limit));
  if (options.offset != null) qs.set('offset', String(options.offset));
  const filters = buildLegadoSourceQuery(options);
  const query = [qs.toString(), filters].filter(Boolean).join('&');
  const res = await authFetch(`/api/v1/legado/sources/summary${query ? `?${query}` : ''}`);
  return (await res.json()) as LegadoSourceSummaryListResponse;
}

/**
 * Every source id matching the current list query, without paging the catalog into the DOM
 * (Legado "select all" over thousands of rows). The server applies the same filters as
 * `/sources/summary` but returns ids only.
 */
export async function listLegadoSourceIds(
  options: Omit<LegadoSourceListQuery, 'limit' | 'offset'> = {},
): Promise<LegadoSourceIDListResponse> {
  const query = buildLegadoSourceQuery(options);
  const res = await authFetch(`/api/v1/legado/sources/ids${query ? `?${query}` : ''}`);
  return (await res.json()) as LegadoSourceIDListResponse;
}

export async function getLegadoSource(sourceId: string): Promise<LegadoSourceRecord> {
  const res = await authFetch(`/api/v1/legado/sources/${encodeURIComponent(sourceId)}`);
  return (await res.json()) as LegadoSourceRecord;
}

export async function patchLegadoSource(
  sourceId: string,
  patch: LegadoSourcePatch,
): Promise<LegadoSourceRecord> {
  const res = await authFetch(`/api/v1/legado/sources/${encodeURIComponent(sourceId)}`, {
    method: 'PATCH',
    body: JSON.stringify(patch),
  });
  return (await res.json()) as LegadoSourceRecord;
}

export async function deleteLegadoSource(sourceId: string): Promise<void> {
  await authFetch(`/api/v1/legado/sources/${encodeURIComponent(sourceId)}`, {
    method: 'DELETE',
  });
}

export async function batchLegadoSources(
  ids: string[],
  action: LegadoSourceBatchAction,
  group?: string,
): Promise<number> {
  const res = await authFetch('/api/v1/legado/sources/batch', {
    method: 'POST',
    body: JSON.stringify({ ids, action, group } satisfies LegadoSourceBatchRequest),
  });
  return ((await res.json()) as LegadoAffectedResponse).affected;
}

/** Legado "export selection": the selected sources as a JSON file body, in the given order. */
export async function exportSelectedLegadoSources(ids: string[]): Promise<string> {
  const res = await authFetch('/api/v1/legado/sources/export', {
    method: 'POST',
    body: JSON.stringify({ ids }),
  });
  return await res.text();
}

export async function listLegadoSourceGroups(): Promise<LegadoGroupCount[]> {
  const res = await authFetch('/api/v1/legado/sources/groups');
  return ((await res.json()) as LegadoGroupListResponse).items ?? [];
}

export async function renameLegadoSourceGroup(from: string, to: string): Promise<number> {
  const res = await authFetch('/api/v1/legado/sources/groups/rename', {
    method: 'POST',
    body: JSON.stringify({ from, to }),
  });
  return ((await res.json()) as LegadoAffectedResponse).affected;
}

export async function removeLegadoSourceGroup(name: string): Promise<number> {
  const res = await authFetch('/api/v1/legado/sources/groups/remove', {
    method: 'POST',
    body: JSON.stringify({ name }),
  });
  return ((await res.json()) as LegadoAffectedResponse).affected;
}

export async function previewLegadoSourceImport(
  req: LegadoImportPreviewRequest,
): Promise<LegadoSourceImportPreviewResponse> {
  const res = await authFetch('/api/v1/legado/sources/import/preview', {
    method: 'POST',
    body: JSON.stringify(req),
  });
  return (await res.json()) as LegadoSourceImportPreviewResponse;
}

export async function commitLegadoSourceImport(
  req: LegadoSourceImportCommitRequest,
): Promise<LegadoSourceImportResponse> {
  const res = await authFetch('/api/v1/legado/sources/import/commit', {
    method: 'POST',
    body: JSON.stringify(req),
  });
  return (await res.json()) as LegadoSourceImportResponse;
}

export type LegadoSourceCheckEvent =
  | ({ type: 'progress' } & LegadoSourceCheckProgress)
  | ({ type: 'result' } & LegadoSourceCheckResult)
  | ({ type: 'done' } & LegadoSourceCheckDone);

/** Legado CheckSourceService over SSE; aborting the signal cancels the remaining checks server-side. */
export async function streamLegadoSourceCheck(
  req: LegadoSourceCheckRequest,
  onEvent: (event: LegadoSourceCheckEvent) => void,
  signal?: AbortSignal,
  options?: { idleTimeoutMs?: number },
): Promise<void> {
  const { controller: streamController, cleanup } = linkAbortSignals(signal);
  try {
    const res = await fetchSSEHeaders(
      '/api/v1/legado/sources/check',
      {
        method: 'POST',
        headers: { Accept: 'text/event-stream' },
        body: JSON.stringify(req),
      },
      streamController,
    );
    const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
    if (!contentType.includes('text/event-stream')) {
      await res.body?.cancel?.().catch(() => {});
      throw new DiscoverApiError(
        'Unexpected response content type for source check stream',
        502,
        'invalid_content_type',
      );
    }
    if (!res.body) {
      throw new DiscoverApiError('Empty check response stream', 502, 'incomplete_stream');
    }
    let sawDone = false;
    let streamError: DiscoverApiError | null = null;
    await readSSEStream(
      res.body,
      (event, raw): boolean | undefined => {
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw);
        } catch {
          return undefined; // heartbeat
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return undefined;
        }
        if (event === 'progress') {
          onEvent({ type: 'progress', ...(parsed as LegadoSourceCheckProgress) });
        } else if (event === 'result') {
          onEvent({ type: 'result', ...(parsed as LegadoSourceCheckResult) });
        } else if (event === 'error') {
          const errObj = parsed as Record<string, unknown>;
          const status = Number(errObj['status'] ?? 0);
          streamError = new DiscoverApiError(
            String(errObj['detail'] || errObj['code'] || 'Source check failed'),
            status || 502,
            errObj['code'] ? String(errObj['code']) : 'check_error',
          );
          return false;
        } else if (event === 'done') {
          sawDone = true;
          onEvent({ type: 'done', ...(parsed as LegadoSourceCheckDone) });
        }
        return undefined;
      },
      {
        signal: streamController.signal,
        idleTimeoutMs: options?.idleTimeoutMs,
        onIdleTimeout: () => streamController.abort(),
      },
    );
    if (streamError) {
      throw streamError;
    }
    if (!signal?.aborted && !sawDone) {
      throw new DiscoverApiError(
        'Source check stream ended unexpectedly before completion',
        502,
        'incomplete_stream',
      );
    }
  } finally {
    cleanup();
  }
}

export async function getLegadoLoginUI(
  sourceId: string,
  signal?: AbortSignal,
): Promise<LoginUIResponse> {
  const res = await authFetch(`/api/v1/legado/sources/${encodeURIComponent(sourceId)}/login-ui`, {
    signal,
  });
  return (await res.json()) as LoginUIResponse;
}

export interface RunLegadoLoginActionOptions {
  action?: string;
  actionIndex?: number;
  signal?: AbortSignal;
}

export async function runLegadoLoginAction(
  sourceId: string,
  infoMap: Record<string, string>,
  actionOrOptions: string | RunLegadoLoginActionOptions = '',
  signal?: AbortSignal,
): Promise<LegadoLoginActionResponse> {
  const opts: RunLegadoLoginActionOptions =
    typeof actionOrOptions === 'string'
      ? { action: actionOrOptions, signal }
      : { ...actionOrOptions, signal: actionOrOptions.signal ?? signal };
  const payload: LegadoLoginActionRequest & { actionIndex?: number } = {
    infoMap,
    action: opts.action ?? '',
    ...(opts.actionIndex !== undefined ? { actionIndex: opts.actionIndex } : {}),
  };
  const res = await authFetch(
    `/api/v1/legado/sources/${encodeURIComponent(sourceId)}/login-action`,
    {
      method: 'POST',
      body: JSON.stringify(payload),
      signal: opts.signal,
    },
  );
  return (await res.json()) as LegadoLoginActionResponse;
}

// ───────────────────────── Rule subscriptions (admin) ─────────────────────────

export async function listRuleSubs(): Promise<LegadoRuleSub[]> {
  const res = await authFetch('/api/v1/legado/rule-subs');
  const data = (await res.json()) as LegadoRuleSubListResponse;
  return data.items ?? [];
}

export async function upsertRuleSub(sub: LegadoRuleSub): Promise<LegadoRuleSub> {
  const res = await authFetch('/api/v1/legado/rule-subs', {
    method: 'POST',
    body: JSON.stringify(sub),
  });
  return (await res.json()) as LegadoRuleSub;
}

export async function refreshRuleSub(
  subId: string,
  options?: { pruneRemoved?: boolean },
): Promise<LegadoRuleSubRefreshResponse> {
  const qs = options?.pruneRemoved ? '?pruneRemoved=true' : '';
  const res = await authFetch(
    `/api/v1/legado/rule-subs/${encodeURIComponent(subId)}/refresh${qs}`,
    {
      method: 'POST',
    },
  );
  return (await res.json()) as LegadoRuleSubRefreshResponse;
}

export async function deleteRuleSub(
  subId: string,
  options?: { cleanupSources?: boolean },
): Promise<void> {
  const qs = options?.cleanupSources ? '?cleanupSources=true' : '';
  await authFetch(`/api/v1/legado/rule-subs/${encodeURIComponent(subId)}${qs}`, {
    method: 'DELETE',
  });
}

// ───────────────────────── Replace rules (admin) ─────────────────────────

export async function listReplaceRules(): Promise<LegadoReplaceRule[]> {
  const res = await authFetch('/api/v1/legado/replace-rules');
  const data = (await res.json()) as LegadoReplaceRuleListResponse;
  return data.items ?? [];
}

export async function patchReplaceRule(
  ruleId: string,
  rule: LegadoReplaceRule,
): Promise<LegadoReplaceRule> {
  const res = await authFetch(`/api/v1/legado/replace-rules/${encodeURIComponent(ruleId)}`, {
    method: 'PATCH',
    body: JSON.stringify(rule),
  });
  return (await res.json()) as LegadoReplaceRule;
}

export async function deleteReplaceRule(ruleId: string): Promise<void> {
  await authFetch(`/api/v1/legado/replace-rules/${encodeURIComponent(ruleId)}`, {
    method: 'DELETE',
  });
}

export async function batchReplaceRules(
  ids: string[],
  action: LegadoReplaceRuleBatchAction,
  group?: string,
): Promise<number> {
  const res = await authFetch('/api/v1/legado/replace-rules/batch', {
    method: 'POST',
    body: JSON.stringify({ ids, action, group } satisfies LegadoReplaceRuleBatchRequest),
  });
  return ((await res.json()) as LegadoAffectedResponse).affected;
}

export async function exportSelectedReplaceRules(ids: string[]): Promise<string> {
  const res = await authFetch('/api/v1/legado/replace-rules/export', {
    method: 'POST',
    body: JSON.stringify({ ids }),
  });
  return await res.text();
}

export async function listReplaceRuleGroups(): Promise<LegadoGroupCount[]> {
  const res = await authFetch('/api/v1/legado/replace-rules/groups');
  return ((await res.json()) as LegadoGroupListResponse).items ?? [];
}

export async function renameReplaceRuleGroup(from: string, to: string): Promise<number> {
  const res = await authFetch('/api/v1/legado/replace-rules/groups/rename', {
    method: 'POST',
    body: JSON.stringify({ from, to }),
  });
  return ((await res.json()) as LegadoAffectedResponse).affected;
}

export async function removeReplaceRuleGroup(name: string): Promise<number> {
  const res = await authFetch('/api/v1/legado/replace-rules/groups/remove', {
    method: 'POST',
    body: JSON.stringify({ name }),
  });
  return ((await res.json()) as LegadoAffectedResponse).affected;
}

export async function previewReplaceRuleImport(
  req: LegadoImportPreviewRequest,
): Promise<LegadoReplaceRuleImportPreviewResponse> {
  const res = await authFetch('/api/v1/legado/replace-rules/import/preview', {
    method: 'POST',
    body: JSON.stringify(req),
  });
  return (await res.json()) as LegadoReplaceRuleImportPreviewResponse;
}

export async function commitReplaceRuleImport(
  req: LegadoReplaceRuleImportCommitRequest,
): Promise<LegadoReplaceRuleImportResponse> {
  const res = await authFetch('/api/v1/legado/replace-rules/import/commit', {
    method: 'POST',
    body: JSON.stringify(req),
  });
  return (await res.json()) as LegadoReplaceRuleImportResponse;
}
