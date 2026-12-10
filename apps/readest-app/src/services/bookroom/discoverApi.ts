import { getServerUrl, getValidAccessToken } from './session';

export interface FlexChildStyle {
  layout_flexGrow?: number;
  layout_flexShrink?: number;
  layout_alignSelf?: string | number;
  layout_flexBasisPercent?: number;
  layout_wrapBefore?: boolean;
}

export interface ExploreKind {
  title: string;
  url?: string;
  type?: 'url' | 'text' | 'button' | 'toggle' | 'select' | string;
  action?: string;
  chars?: string[];
  default?: string;
  viewName?: string;
  value?: string;
  options?: string[];
  style?: FlexChildStyle;
}

export interface LoginRowUI {
  type: 'text' | 'password' | 'button' | 'toggle' | 'select' | string;
  name: string;
  action?: string;
  chars?: string[];
  default?: string;
  viewName?: string;
  style?: FlexChildStyle;
}

export interface LoginUIResponse {
  rows: LoginRowUI[];
  infoMap: Record<string, string>;
}

export interface DiscoverSourceSummary {
  id: string;
  name: string;
  group?: string;
  sourceType: number;
  builtin?: boolean;
  enabledExplore: boolean;
  kinds?: ExploreKind[];
  exploreScreen?: string;
  hasLoginUi?: boolean;
}

export interface DiscoverOriginHit {
  sourceId: string;
  sourceName: string;
  bookUrl?: string;
  kind?: string;
  lastChapter?: string;
  coverUrl?: string;
}

export interface DiscoverMergedWork {
  key: string;
  name: string;
  author?: string;
  kind?: string;
  intro?: string;
  coverUrl?: string;
  wordCount?: string;
  lastChapter?: string;
  inLibrary: boolean;
  bookHash?: string;
  workId?: string;
  format?: string;
  isSerial?: boolean;
  tier: number;
  origins: DiscoverOriginHit[];
}

export interface DiscoverSourceError {
  sourceId: string;
  sourceName: string;
  code: string;
  detail: string;
  remediation?: string;
}

export interface DiscoverImportResult {
  workId: string;
  hash: string;
  oldHash?: string;
  metaHash?: string;
  format: string;
  chapterCount: number;
  addedCount?: number;
  isSerial: boolean;
}

export interface CheckUpdateResult {
  workId: string;
  updated: boolean;
  hash?: string;
  oldHash?: string;
  metaHash?: string;
  chapterCount: number;
  addedCount: number;
  isSerial?: boolean;
}

export interface LegadoRuleSub {
  id: string;
  name: string;
  url: string;
  type: number;
  js?: string;
  updateInterval?: number;
  silentUpdate?: boolean;
  autoUpdate?: boolean;
  isTrusted?: boolean;
  lastUpdatedAt?: string;
}

export interface LegadoSourceRecord {
  sourceId: string;
  bookSourceUrl: string;
  bookSourceName: string;
  bookSourceGroup?: string;
  bookSourceType: number;
  enabled: boolean;
  enabledExplore?: boolean;
  customOrder?: number;
  weight?: number;
  respondTime?: number;
  loginUi?: string;
  isTrusted?: boolean;
  subId?: string;
}

export interface LegadoSourceTestResult {
  ok: boolean;
  sourceId: string;
  latencyMs: number;
  hitsCount: number;
  sample?: Array<{ name?: string; author?: string; lastChapter?: string }>;
}

export interface LegadoReplaceRule {
  id?: string;
  name: string;
  group?: string;
  pattern: string;
  replacement: string;
  isRegex: boolean;
  scope?: string;
  scopeTitle?: boolean;
  scopeContent?: boolean;
  excludeScope?: string;
  isEnabled: boolean;
  order?: number;
}

function apiBase(): string {
  const stored = getServerUrl();
  return stored ? stored.replace(/\/+$/, '') : '';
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
    throw new Error(errBody?.detail || errBody?.title || `HTTP ${res.status}`);
  }
  return res;
}

export async function fetchDiscoverCatalog(): Promise<{ sources: DiscoverSourceSummary[] }> {
  const res = await authFetch('/api/v1/discover/catalog');
  return (await res.json()) as { sources: DiscoverSourceSummary[] };
}

export async function fetchDiscoverBooks(params: {
  source: string;
  url?: string;
  page?: number;
  q?: string;
}): Promise<{ sourceId: string; page: number; hasMore?: boolean; items: DiscoverMergedWork[] }> {
  const qs = new URLSearchParams({ source: params.source });
  if (params.url) qs.set('url', params.url);
  if (params.page) qs.set('page', String(params.page));
  if (params.q) qs.set('q', params.q);
  const res = await authFetch(`/api/v1/discover/books?${qs.toString()}`);
  return (await res.json()) as {
    sourceId: string;
    page: number;
    hasMore?: boolean;
    items: DiscoverMergedWork[];
  };
}

export type DiscoverSearchStreamEvent =
  | { type: 'results'; sourceId: string; items: DiscoverMergedWork[] }
  | { type: 'progress'; searched: number; total: number }
  | { type: 'source_error'; error: DiscoverSourceError }
  | { type: 'done'; total: number };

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
  const reader = res.body.getReader();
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
      if (!raw) return;
      try {
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        if (currentEvent === 'results') {
          onEvent({
            type: 'results',
            sourceId: String(parsed['sourceId'] ?? ''),
            items: (parsed['items'] as DiscoverMergedWork[]) ?? [],
          });
        } else if (currentEvent === 'progress') {
          onEvent({
            type: 'progress',
            searched: Number(parsed['searched'] ?? 0),
            total: Number(parsed['total'] ?? 0),
          });
        } else if (currentEvent === 'source_error') {
          onEvent({
            type: 'source_error',
            error: parsed as unknown as DiscoverSourceError,
          });
        } else if (currentEvent === 'done') {
          onEvent({ type: 'done', total: Number(parsed['total'] ?? 0) });
        }
      } catch {
        // Ignore SSE heartbeat frames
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

export async function importDiscoverBook(req: {
  sourceId: string;
  bookUrl: string;
  format?: 'epub' | 'txt';
  shelf?: string;
}): Promise<DiscoverImportResult> {
  const res = await authFetch('/api/v1/discover/import', {
    method: 'POST',
    body: JSON.stringify(req),
  });
  return (await res.json()) as DiscoverImportResult;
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
  const data = (await res.json()) as { items?: LegadoSourceRecord[] };
  return data.items ?? [];
}

export async function exportLegadoSources(): Promise<string> {
  const res = await authFetch('/api/v1/legado/sources/export');
  return await res.text();
}

export async function importLegadoSources(sources: unknown[]): Promise<{ imported: number }> {
  const res = await authFetch('/api/v1/legado/sources', {
    method: 'POST',
    body: JSON.stringify(sources),
  });
  return (await res.json()) as { imported: number };
}

export async function patchLegadoSource(
  sourceId: string,
  patch: {
    enabled?: boolean;
    enabledExplore?: boolean;
    bookSourceGroup?: string;
    customOrder?: number;
    weight?: number;
    isTrusted?: boolean;
  },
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
): Promise<{ ok: boolean; message?: string }> {
  const res = await authFetch(
    `/api/v1/legado/sources/${encodeURIComponent(sourceId)}/login-action`,
    {
      method: 'POST',
      body: JSON.stringify({ infoMap, action }),
    },
  );
  return (await res.json()) as { ok: boolean; message?: string };
}

export async function listRuleSubs(): Promise<LegadoRuleSub[]> {
  const res = await authFetch('/api/v1/legado/rule-subs');
  const data = (await res.json()) as { items?: LegadoRuleSub[] };
  return data.items ?? [];
}

export async function upsertRuleSub(sub: {
  id?: string;
  name: string;
  url: string;
  type?: number;
  js?: string;
  updateInterval?: number;
  silentUpdate?: boolean;
  autoUpdate?: boolean;
  isTrusted?: boolean;
}): Promise<LegadoRuleSub> {
  const res = await authFetch('/api/v1/legado/rule-subs', {
    method: 'POST',
    body: JSON.stringify(sub),
  });
  return (await res.json()) as LegadoRuleSub;
}

export async function refreshRuleSub(
  subId: string,
): Promise<{ subId: string; imported: number }> {
  const res = await authFetch(
    `/api/v1/legado/rule-subs/${encodeURIComponent(subId)}/refresh`,
    { method: 'POST' },
  );
  return (await res.json()) as { subId: string; imported: number };
}

export async function deleteRuleSub(subId: string): Promise<void> {
  await authFetch(`/api/v1/legado/rule-subs/${encodeURIComponent(subId)}`, {
    method: 'DELETE',
  });
}

export async function listReplaceRules(): Promise<LegadoReplaceRule[]> {
  const res = await authFetch('/api/v1/legado/replace-rules');
  const data = (await res.json()) as { items?: LegadoReplaceRule[] };
  return data.items ?? [];
}

export async function exportReplaceRules(): Promise<string> {
  const res = await authFetch('/api/v1/legado/replace-rules/export');
  return await res.text();
}

export async function importReplaceRules(
  rules: LegadoReplaceRule[],
): Promise<{ imported: number }> {
  const res = await authFetch('/api/v1/legado/replace-rules', {
    method: 'POST',
    body: JSON.stringify(rules),
  });
  return (await res.json()) as { imported: number };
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
