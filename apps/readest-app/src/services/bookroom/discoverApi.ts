import type {
  DiscoverBooksResponse,
  DiscoverCatalogResponse,
  DiscoverImportRequest,
  DiscoverImportResponse,
  DiscoverOriginHit,
  DiscoverSource,
  DiscoverSourceKindsResponse,
  DiscoverWork,
  LegadoBookSource,
  LegadoExploreKind,
  LegadoFlexChildStyle,
  LegadoLoginActionRequest,
  LegadoLoginActionResponse,
  LegadoLoginUIResult,
  LegadoReplaceRule,
  LegadoReplaceRuleImportResponse,
  LegadoReplaceRuleListResponse,
  LegadoRowUI,
  LegadoRuleSub,
  LegadoRuleSubListResponse,
  LegadoRuleSubRefreshResponse,
  LegadoSourceImportResponse,
  LegadoSourceListResponse,
  LegadoSourcePatch,
  LegadoSourceSummary,
  LegadoSourceSummaryListResponse,
  LegadoSourceTestResponse,
  SerialCheckUpdateResponse,
} from './contract.gen';
import { getServerUrl, getValidAccessToken } from './session';

// Re-export OpenAPI-generated types (single source of truth from BookRoom/api/openapi.yaml).
export type FlexChildStyle = LegadoFlexChildStyle;
export type ExploreKind = LegadoExploreKind;
export type LoginRowUI = LegadoRowUI;
export type LoginUIResponse = LegadoLoginUIResult;
export type DiscoverSourceSummary = DiscoverSource;
export type DiscoverMergedWork = DiscoverWork;
export type DiscoverImportResult = DiscoverImportResponse;
export type CheckUpdateResult = SerialCheckUpdateResponse;
export type LegadoSourceRecord = LegadoBookSource;
export type LegadoSourceTestResult = LegadoSourceTestResponse;
export type {
  DiscoverBooksResponse,
  DiscoverCatalogResponse,
  DiscoverImportRequest,
  DiscoverOriginHit,
  DiscoverSourceKindsResponse,
  LegadoLoginActionRequest,
  LegadoLoginActionResponse,
  LegadoReplaceRule,
  LegadoRuleSub,
  LegadoSourcePatch,
  LegadoSourceSummary,
  LegadoSourceSummaryListResponse,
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

function apiBase(): string {
  const stored = getServerUrl();
  return stored ? stored.replace(/\/+$/, '') : '';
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

async function authFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const token = await getValidAccessToken();
  const headers = new Headers(init.headers);
  if (token) {
    headers.set('Authorization', `Bearer ${token}`);
  }
  if (init.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  const res = await fetch(`${apiBase()}${path}`, {
    ...init,
    headers,
    credentials: 'same-origin',
  });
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
  onFrame: (event: string, data: string) => void,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let currentEvent = 'message';

  const flushLine = (line: string) => {
    if (line === '') {
      currentEvent = 'message';
      return;
    }
    if (line.startsWith('event:')) {
      currentEvent = line.slice(6).trim();
      return;
    }
    if (line.startsWith('data:')) {
      const raw = line.slice(5).trim();
      if (raw) {
        onFrame(currentEvent, raw);
      }
    }
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let idx = buffer.indexOf('\n');
    while (idx >= 0) {
      const line = buffer.slice(0, idx).replace(/\r$/, '');
      buffer = buffer.slice(idx + 1);
      flushLine(line);
      idx = buffer.indexOf('\n');
    }
  }
  if (buffer.trim()) flushLine(buffer.trim());
}

export async function fetchDiscoverCatalog(): Promise<DiscoverCatalogResponse> {
  const res = await authFetch('/api/v1/discover/catalog');
  return (await res.json()) as DiscoverCatalogResponse;
}

export async function fetchDiscoverSourceKinds(
  sourceId: string,
  refresh = false,
): Promise<DiscoverSourceKindsResponse> {
  const qs = refresh ? '?refresh=true' : '';
  const res = await authFetch(
    `/api/v1/discover/sources/${encodeURIComponent(sourceId)}/kinds${qs}`,
  );
  return (await res.json()) as DiscoverSourceKindsResponse;
}

export async function fetchDiscoverBooks(params: {
  source: string;
  url?: string;
  page?: number;
  q?: string;
}): Promise<DiscoverBooksResponse> {
  const qs = new URLSearchParams({ source: params.source });
  if (params.url) qs.set('url', params.url);
  if (params.page) qs.set('page', String(params.page));
  if (params.q) qs.set('q', params.q);
  const res = await authFetch(`/api/v1/discover/books?${qs.toString()}`);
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
    };

/**
 * Merges incoming delta work hits with accumulated search works using BookRoom's 4-bucket
 * ranking (tier desc -> inLibrary desc -> origins length desc -> canonical key asc).
 */
export function mergeDiscoverSearchWorks(
  existing: DiscoverMergedWork[],
  incoming: DiscoverMergedWork[],
): DiscoverMergedWork[] {
  const byKey = new Map<string, DiscoverMergedWork>();
  for (const w of existing) {
    byKey.set(w.key, {
      ...w,
      origins: [...(w.origins ?? [])],
    });
  }
  for (const w of incoming) {
    const cur = byKey.get(w.key);
    if (!cur) {
      byKey.set(w.key, {
        ...w,
        origins: [...(w.origins ?? [])],
      });
      continue;
    }
    const nextTier = w.tier ?? 0;
    if (nextTier > (cur.tier ?? 0)) {
      cur.tier = nextTier;
    }
    if (w.inLibrary) {
      cur.inLibrary = true;
      if (w.bookHash) cur.bookHash = w.bookHash;
      if (w.workId) cur.workId = w.workId;
      if (w.format) cur.format = w.format;
      if (w.isSerial) cur.isSerial = true;
    }
    if (!cur.coverUrl && w.coverUrl) cur.coverUrl = w.coverUrl;
    if (!cur.intro && w.intro) cur.intro = w.intro;
    if (!cur.lastChapter && w.lastChapter) cur.lastChapter = w.lastChapter;
    for (const o of w.origins ?? []) {
      const dup = cur.origins.some((x) => x.sourceId === o.sourceId && x.bookUrl === o.bookUrl);
      if (!dup) {
        cur.origins.push(o);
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
    return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
  });
  return merged;
}

export async function streamDiscoverSearch(
  query: string,
  options: { precision?: boolean; scope?: string; signal?: AbortSignal },
  onEvent: (event: DiscoverSearchStreamEvent) => void,
): Promise<void> {
  const qs = new URLSearchParams({ q: query });
  if (options.precision) qs.set('precision', '1');
  if (options.scope) qs.set('scope', options.scope);
  const res = await authFetch(`/api/v1/discover/search?${qs.toString()}`, {
    method: 'GET',
    headers: { Accept: 'text/event-stream' },
    signal: options.signal,
  });
  if (!res.body) return;
  await readSSEStream(res.body, (event, raw) => {
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (event === 'results') {
        onEvent({
          type: 'results',
          sourceId: String(parsed['sourceId'] ?? ''),
          delta: Boolean(parsed['delta']),
          items: (parsed['items'] as DiscoverMergedWork[]) ?? [],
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
      } else if (event === 'done') {
        onEvent({
          type: 'done',
          total: Number(parsed['total'] ?? 0),
          searched: parsed['searched'] != null ? Number(parsed['searched']) : undefined,
          availableTotal:
            parsed['availableTotal'] != null ? Number(parsed['availableTotal']) : undefined,
          truncated: Boolean(parsed['truncated']),
        });
      }
    } catch {
      // Ignore SSE heartbeat frames
    }
  });
}

export async function importDiscoverBook(
  req: DiscoverImportRequest,
  options?: {
    onProgress?: (progress: DiscoverImportProgress) => void;
    signal?: AbortSignal;
  },
): Promise<DiscoverImportResult> {
  const wantStream = Boolean(options?.onProgress);
  const path = wantStream ? '/api/v1/discover/import?stream=true' : '/api/v1/discover/import';
  const res = await authFetch(path, {
    method: 'POST',
    headers: wantStream ? { Accept: 'text/event-stream' } : undefined,
    body: JSON.stringify(req),
    signal: options?.signal,
  });

  const contentType = res.headers.get('content-type') ?? '';
  if (!wantStream || !contentType.includes('text/event-stream') || !res.body) {
    return (await res.json()) as DiscoverImportResult;
  }

  let finalResult: DiscoverImportResult | null = null;
  let streamError: Error | null = null;

  await readSSEStream(res.body, (event, raw) => {
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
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
        streamError = new Error(String(parsed['detail'] || parsed['code'] || 'Import failed'));
      }
    } catch {
      // Ignore malformed heartbeat frames
    }
  });

  if (streamError) {
    throw streamError;
  }
  if (!finalResult) {
    throw new Error('Import stream ended without a completion result');
  }
  return finalResult;
}

export async function checkWorkUpdate(workId: string): Promise<CheckUpdateResult> {
  const res = await authFetch(`/api/v1/works/${encodeURIComponent(workId)}/check-update`, {
    method: 'POST',
  });
  return (await res.json()) as CheckUpdateResult;
}

export async function rescrapeWork(workId: string): Promise<DiscoverImportResult> {
  const res = await authFetch(`/api/v1/works/${encodeURIComponent(workId)}/rescrape`, {
    method: 'POST',
  });
  return (await res.json()) as DiscoverImportResult;
}

export async function listLegadoSources(): Promise<LegadoSourceRecord[]> {
  const res = await authFetch('/api/v1/legado/sources');
  const data = (await res.json()) as LegadoSourceListResponse;
  return data.items ?? [];
}

export async function listLegadoSourcesSummary(options?: {
  limit?: number;
  offset?: number;
  q?: string;
  enabledOnly?: boolean;
  subId?: string;
}): Promise<LegadoSourceSummaryListResponse> {
  const qs = new URLSearchParams();
  if (options?.limit != null) qs.set('limit', String(options.limit));
  if (options?.offset != null) qs.set('offset', String(options.offset));
  if (options?.q) qs.set('q', options.q);
  if (options?.enabledOnly) qs.set('enabledOnly', 'true');
  if (options?.subId) qs.set('subId', options.subId);
  const query = qs.toString();
  const res = await authFetch(`/api/v1/legado/sources/summary${query ? `?${query}` : ''}`);
  return (await res.json()) as LegadoSourceSummaryListResponse;
}

export async function getLegadoSource(sourceId: string): Promise<LegadoSourceRecord> {
  const res = await authFetch(`/api/v1/legado/sources/${encodeURIComponent(sourceId)}`);
  return (await res.json()) as LegadoSourceRecord;
}

export async function exportLegadoSources(): Promise<string> {
  const res = await authFetch('/api/v1/legado/sources/export');
  return await res.text();
}

export async function importLegadoSources(
  sources: LegadoBookSource[],
): Promise<LegadoSourceImportResponse> {
  const res = await authFetch('/api/v1/legado/sources', {
    method: 'POST',
    body: JSON.stringify(sources),
  });
  return (await res.json()) as LegadoSourceImportResponse;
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

export async function testLegadoSource(
  sourceId: string,
  query = '三体',
): Promise<LegadoSourceTestResult> {
  const res = await authFetch(`/api/v1/legado/sources/${encodeURIComponent(sourceId)}/test`, {
    method: 'POST',
    body: JSON.stringify({ query }),
  });
  return (await res.json()) as LegadoSourceTestResult;
}

export async function getLegadoLoginUI(sourceId: string): Promise<LoginUIResponse> {
  const res = await authFetch(`/api/v1/legado/sources/${encodeURIComponent(sourceId)}/login-ui`);
  return (await res.json()) as LoginUIResponse;
}

export async function runLegadoLoginAction(
  sourceId: string,
  infoMap: Record<string, string>,
  action = '',
): Promise<LegadoLoginActionResponse> {
  const res = await authFetch(
    `/api/v1/legado/sources/${encodeURIComponent(sourceId)}/login-action`,
    {
      method: 'POST',
      body: JSON.stringify({ infoMap, action } satisfies LegadoLoginActionRequest),
    },
  );
  return (await res.json()) as LegadoLoginActionResponse;
}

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

export async function listReplaceRules(): Promise<LegadoReplaceRule[]> {
  const res = await authFetch('/api/v1/legado/replace-rules');
  const data = (await res.json()) as LegadoReplaceRuleListResponse;
  return data.items ?? [];
}

export async function exportReplaceRules(): Promise<string> {
  const res = await authFetch('/api/v1/legado/replace-rules/export');
  return await res.text();
}

export async function importReplaceRules(
  rules: LegadoReplaceRule[],
): Promise<LegadoReplaceRuleImportResponse> {
  const res = await authFetch('/api/v1/legado/replace-rules', {
    method: 'POST',
    body: JSON.stringify(rules),
  });
  return (await res.json()) as LegadoReplaceRuleImportResponse;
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
