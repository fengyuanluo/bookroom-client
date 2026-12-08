import {
  sendAuthedRequest,
  SERVER_BOOK_SEARCH_MAX_QUERY_LENGTH,
  SERVER_CATALOG_PAGE_SIZE,
  type ServerBookPage,
} from '@/services/bookroom/api';
import type {
  ExploreActionRequest as ContractExploreActionRequest,
  ExploreActionResponse as ContractExploreActionResponse,
  ExploreCatalogResponse as ContractExploreCatalogResponse,
  ExploreFilterGroup as ContractExploreFilterGroup,
  ExploreFilterOption as ContractExploreFilterOption,
  ExploreKind as ContractExploreKind,
  ExploreKindsResponse as ContractExploreKindsResponse,
  ExploreKindType,
  ExploreMode,
  ExploreSource as ContractExploreSource,
  FlexChildStyle as ContractFlexChildStyle,
  SubSourceKind,
} from '@/services/bookroom/contract.gen';
import { sendExternalAuthedRequest } from '@/services/bookroom/externalClient';
import { ExternalSourceError } from '@/services/bookroom/externalTransport';
import type { SearchSource } from '@/types/searchSource';

export type { ExploreKindType, ExploreMode, SubSourceKind };

export type FlexChildStyle = Partial<ContractFlexChildStyle>;

export type ExploreKind = Omit<ContractExploreKind, 'style'> & {
  style?: FlexChildStyle;
};

export type ExploreFilterOption = ContractExploreFilterOption;

export type ExploreFilterGroup = ContractExploreFilterGroup;

export type ExploreSource = Omit<ContractExploreSource, 'kind' | 'kinds'> & {
  kind: SubSourceKind | (string & {});
  kinds?: ExploreKind[];
};

export type ExploreCatalogResponse = Omit<ContractExploreCatalogResponse, 'sources'> & {
  sources: ExploreSource[];
};

export type ExploreKindsResponse = Omit<ContractExploreKindsResponse, 'kinds'> & {
  kinds: ExploreKind[];
};

export type ExploreActionRequest = ContractExploreActionRequest;

export type ExploreActionResponse = Omit<ContractExploreActionResponse, 'kinds'> & {
  kinds?: ExploreKind[];
};

export interface ExploreBooksQuery {
  sourceId?: string;
  kindId?: string;
  url?: string;
  q?: string;
  page?: number;
  cursor?: string;
  limit?: number;
  shelf?: string;
  recursive?: boolean;
  status?: string;
  format?: string;
  workType?: string;
  tag?: string;
  sort?: string;
  order?: string;
  filters?: Record<string, string>;
  values?: Record<string, string>;
}

export type ExploreTarget = { kind: 'primary' } | { kind: 'external'; source: SearchSource };

export interface ExploreKindSpan {
  kind: ExploreKind;
  span: number;
}

const EXPLORE_MAX_PAGE_LIMIT = 500;

interface DispatchedExploreResponse {
  response: Response;
  fromProxy: boolean;
  upstreamStatus: number | null;
}

async function dispatchExploreRequest(
  target: ExploreTarget,
  path: string,
  options: {
    method?: 'GET' | 'POST';
    headers?: Record<string, string>;
    body?: unknown;
    signal?: AbortSignal;
  } = {},
): Promise<DispatchedExploreResponse | null> {
  if (target.kind === 'primary') {
    const response = await sendAuthedRequest(path, options);
    if (!response) return null;
    return { response, fromProxy: false, upstreamStatus: response.status };
  }
  return sendExternalAuthedRequest(target.source, path, options);
}

async function parseErrorDetail(response: Response): Promise<string> {
  const problem = (await response.json().catch(() => null)) as {
    detail?: string;
    message?: string;
    title?: string;
  } | null;
  return (
    problem?.detail ||
    problem?.message ||
    problem?.title ||
    response.statusText ||
    `HTTP ${response.status}`
  );
}

function isUnsupportedStatus(status: number | null): boolean {
  return status === 404 || status === 405 || status === 501;
}

function throwExploreHttpError(
  target: ExploreTarget,
  status: number,
  detail: string,
  isUpstreamAuth: boolean,
): never {
  if (target.kind === 'external') {
    throw new ExternalSourceError(detail, status, isUpstreamAuth);
  }
  throw new Error(detail);
}

async function handleNonOkExploreResponse(
  target: ExploreTarget,
  dispatched: DispatchedExploreResponse,
  opts?: { allowProxyInvalidEndpointNull?: boolean },
): Promise<null> {
  const { response, fromProxy, upstreamStatus } = dispatched;
  const effectiveStatus = fromProxy ? upstreamStatus : response.status;
  if (isUnsupportedStatus(effectiveStatus)) {
    return null;
  }
  const detail = await parseErrorDetail(response);
  // Older BookRoom web proxies reject unrecognized /api/v1/explore/* endpoints
  // with HTTP 400 "Invalid endpoint" (without X-Proxy-Upstream-Status).
  // Only treat this as unsupported during catalog discovery; subsequent
  // source-level calls should surface proxy rejections rather than masking them.
  if (
    opts?.allowProxyInvalidEndpointNull &&
    response.status === 400 &&
    upstreamStatus === null &&
    detail === 'Invalid endpoint'
  ) {
    return null;
  }
  const isUpstreamAuth =
    (response.status === 401 || response.status === 403) &&
    (!fromProxy || upstreamStatus === 401 || upstreamStatus === 403);
  throwExploreHttpError(target, response.status, detail, isUpstreamAuth);
}

/**
 * Serialize `ExploreBooksQuery` into query string parameters matching
 * `bookroom-sdk/protocol/query.go` (`filter.*`, `val.*`, `sourceId`, `kindId`, etc.).
 */
export function buildExploreBooksQueryString(query: ExploreBooksQuery = {}): string {
  const params = new URLSearchParams();
  if (query.sourceId?.trim()) params.set('sourceId', query.sourceId.trim());
  if (query.kindId?.trim()) params.set('kindId', query.kindId.trim());
  if (query.url?.trim()) params.set('url', query.url.trim());

  const trimmedQ = query.q?.trim();
  if (trimmedQ) {
    params.set('q', trimmedQ.slice(0, SERVER_BOOK_SEARCH_MAX_QUERY_LENGTH));
  }
  if (typeof query.page === 'number' && Number.isFinite(query.page) && query.page >= 1) {
    params.set('page', String(Math.floor(query.page)));
  }
  if (query.cursor) params.set('cursor', query.cursor);

  const limit = Math.max(
    1,
    Math.min(EXPLORE_MAX_PAGE_LIMIT, query.limit ?? SERVER_CATALOG_PAGE_SIZE),
  );
  params.set('limit', String(limit));

  if (query.shelf !== undefined && query.shelf !== '') params.set('shelf', query.shelf);
  if (query.recursive) params.set('recursive', 'true');
  if (query.status?.trim()) params.set('status', query.status.trim());
  if (query.format?.trim()) params.set('format', query.format.trim().toUpperCase());
  if (query.workType?.trim()) params.set('workType', query.workType.trim());
  if (query.tag?.trim()) params.set('tag', query.tag.trim());
  if (query.sort?.trim()) params.set('sort', query.sort.trim());
  if (query.order?.trim()) params.set('order', query.order.trim());

  if (query.filters) {
    for (const key of Object.keys(query.filters).sort()) {
      const value = query.filters[key];
      if (key && value !== undefined && value !== '') {
        params.set(`filter.${key}`, value);
      }
    }
  }
  if (query.values) {
    for (const key of Object.keys(query.values).sort()) {
      const value = query.values[key];
      if (key && value !== undefined) {
        params.set(`val.${key}`, value);
      }
    }
  }
  return params.toString();
}

/**
 * Fetch `GET /api/v1/explore/catalog`.
 * Returns `null` cleanly on unauthenticated primary targets or 404/405/501 so
 * older servers gracefully fall back to classic `/api/v1/books`.
 */
export async function getExploreCatalog(
  target: ExploreTarget,
  signal?: AbortSignal,
): Promise<ExploreCatalogResponse | null> {
  const dispatched = await dispatchExploreRequest(target, '/api/v1/explore/catalog', {
    method: 'GET',
    headers: { Accept: 'application/json' },
    signal,
  });
  if (!dispatched) return null;
  if (!dispatched.response.ok) {
    return handleNonOkExploreResponse(target, dispatched, { allowProxyInvalidEndpointNull: true });
  }

  const data = (await dispatched.response.json()) as Partial<ExploreCatalogResponse>;
  return {
    protocolVersion: data.protocolVersion ?? 1,
    mode: data.mode ?? 'library',
    sources: Array.isArray(data.sources) ? data.sources : [],
    filters: Array.isArray(data.filters) ? data.filters : undefined,
  };
}

/**
 * Fetch `GET /api/v1/explore/sources/{sourceId}/kinds` (optionally with `?refresh=true`).
 */
export async function getExploreKinds(
  target: ExploreTarget,
  sourceId: string,
  opts?: { refresh?: boolean; signal?: AbortSignal },
): Promise<ExploreKindsResponse | null> {
  const trimmedId = sourceId.trim();
  if (!trimmedId) return null;

  const qs = opts?.refresh ? '?refresh=true' : '';
  const path = `/api/v1/explore/sources/${encodeURIComponent(trimmedId)}/kinds${qs}`;
  const dispatched = await dispatchExploreRequest(target, path, {
    method: 'GET',
    headers: { Accept: 'application/json' },
    signal: opts?.signal,
  });
  if (!dispatched) return null;
  if (!dispatched.response.ok) return handleNonOkExploreResponse(target, dispatched);

  const data = (await dispatched.response.json()) as Partial<ExploreKindsResponse>;
  return {
    sourceId: data.sourceId || trimmedId,
    sourceName: data.sourceName || '',
    kinds: Array.isArray(data.kinds) ? data.kinds : [],
    values: data.values,
  };
}

/**
 * Send `POST /api/v1/explore/sources/{sourceId}/action`.
 */
export async function runExploreAction(
  target: ExploreTarget,
  sourceId: string,
  req: ExploreActionRequest,
  signal?: AbortSignal,
): Promise<ExploreActionResponse | null> {
  const trimmedId = sourceId.trim();
  if (!trimmedId) return null;

  const path = `/api/v1/explore/sources/${encodeURIComponent(trimmedId)}/action`;
  const dispatched = await dispatchExploreRequest(target, path, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
    },
    body: req,
    signal,
  });
  if (!dispatched) return null;
  if (!dispatched.response.ok) return handleNonOkExploreResponse(target, dispatched);

  const data = (await dispatched.response.json()) as Partial<ExploreActionResponse>;
  return {
    sourceId: data.sourceId || trimmedId,
    kinds: Array.isArray(data.kinds) ? data.kinds : undefined,
    values: data.values,
    refreshed: Boolean(data.refreshed),
    message: data.message,
  };
}

/**
 * Fetch `GET /api/v1/explore/books`.
 */
export async function listExploreBooks(
  target: ExploreTarget,
  query: ExploreBooksQuery = {},
  signal?: AbortSignal,
): Promise<ServerBookPage | null> {
  const qs = buildExploreBooksQueryString(query);
  const path = qs ? `/api/v1/explore/books?${qs}` : '/api/v1/explore/books';
  const dispatched = await dispatchExploreRequest(target, path, {
    method: 'GET',
    headers: { Accept: 'application/json' },
    signal,
  });
  if (!dispatched) return null;
  if (!dispatched.response.ok) return handleNonOkExploreResponse(target, dispatched);

  const data = (await dispatched.response.json()) as Partial<ServerBookPage>;
  return {
    items: Array.isArray(data.items) ? data.items : [],
    total: typeof data.total === 'number' ? data.total : 0,
    nextCursor: data.nextCursor,
  };
}

/**
 * Pack `ExploreKind[]` into responsive 6-column rows matching `legado-with-MD3`'s
 * `md3_ExploreKindLayout.kt` (`calculateExploreKindRows`).
 * Uses server-computed `style.span` when present (and `maxSpan === 6`), otherwise
 * computes exact spans from `layout_flexBasisPercent`, `layout_wrapBefore`, and `layout_flexGrow`.
 */
export function calculateExploreKindRows(kinds: ExploreKind[], maxSpan = 6): ExploreKindSpan[][] {
  const effectiveMaxSpan = maxSpan > 0 ? Math.floor(maxSpan) : 6;
  if (!kinds || kinds.length === 0) return [];

  const rows: ExploreKindSpan[][] = [];
  let currentRow: ExploreKindSpan[] = [];
  let currentSpan = 0;

  const fillCurrentRowTail = () => {
    if (currentRow.length === 0) return;
    const remain = effectiveMaxSpan - currentSpan;
    if (remain <= 0) return;

    const firstSpan = currentRow[0]!.span;
    const allSameSpan =
      currentRow.length > 1 && currentRow.every((item) => item.span === firstSpan);

    if (allSameSpan) {
      const addEach = Math.floor(remain / currentRow.length);
      let extra = remain % currentRow.length;
      for (const item of currentRow) {
        const add = addEach + (extra > 0 ? 1 : 0);
        if (extra > 0) extra -= 1;
        item.span += add;
      }
    } else {
      currentRow[currentRow.length - 1]!.span += remain;
    }
    currentSpan += remain;
  };

  for (const kind of kinds) {
    const style = kind.style;
    const flexGrow = style?.layout_flexGrow ?? 0;
    const basisPercent = style?.layout_flexBasisPercent ?? -1;
    const wrapBefore = Boolean(style?.layout_wrapBefore);
    const hasServerSpan =
      effectiveMaxSpan === 6 &&
      typeof style?.span === 'number' &&
      Number.isFinite(style.span) &&
      style.span >= 1;

    let span: number;
    if (hasServerSpan) {
      span = Math.min(effectiveMaxSpan, Math.max(1, Math.round(style!.span!)));
    } else if (wrapBefore || basisPercent >= 1.0) {
      span = effectiveMaxSpan;
    } else if (basisPercent > 0) {
      span = Math.min(effectiveMaxSpan, Math.max(1, Math.round(effectiveMaxSpan * basisPercent)));
    } else if (flexGrow > 0) {
      span = Math.min(effectiveMaxSpan, 3);
    } else {
      span = Math.min(effectiveMaxSpan, 2);
    }

    if ((wrapBefore && currentRow.length > 0) || currentSpan + span > effectiveMaxSpan) {
      fillCurrentRowTail();
      rows.push(currentRow);
      currentRow = [];
      currentSpan = 0;
    }

    currentRow.push({ kind, span });
    currentSpan += span;

    if (currentSpan >= effectiveMaxSpan) {
      rows.push(currentRow);
      currentRow = [];
      currentSpan = 0;
    }
  }

  if (currentRow.length > 0) {
    fillCurrentRowTail();
    rows.push(currentRow);
  }

  return rows;
}
