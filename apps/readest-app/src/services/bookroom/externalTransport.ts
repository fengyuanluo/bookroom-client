import { fetch as tauriFetch } from '@tauri-apps/plugin-http';
import { withOriginSuppressed } from '@/app/opds/utils/opdsReq';
import { getAPIBaseUrl, isTauriAppPlatform, isWebAppPlatform } from '@/services/environment';
import { getSession, getValidAccessToken, refreshSession } from '@/services/bookroom/session';
import type { SearchSource } from '@/types/searchSource';
import { allowsSelfSignedCert, tlsFetch } from '@/utils/tls';

export const DEFAULT_EXTERNAL_TIMEOUT_MS = 30_000;

export interface ExternalRequestOptions {
  method?: 'GET' | 'POST';
  headers?: Record<string, string>;
  body?: unknown;
  signal?: AbortSignal;
  /** Request timeout in ms. Defaults to `DEFAULT_EXTERNAL_TIMEOUT_MS`; pass `null` to disable. */
  timeoutMs?: number | null;
}

export interface ExternalTransportResult {
  response: Response;
  /** True when `response.status` was returned by the external upstream via proxy. */
  fromProxy: boolean;
  /** Parsed `X-Proxy-Upstream-Status` header if present. */
  upstreamStatus: number | null;
}

export class ExternalSourceError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly isUpstreamAuthError = false,
  ) {
    super(message);
    this.name = 'ExternalSourceError';
  }
}

export const normalizeExternalBaseUrl = (url: string): string =>
  url
    .trim()
    .replace(/\/+$/, '')
    .replace(/\/api(?:\/v\d+)?$/i, '');

export const normalizeExternalRequestPath = (path: string): string => {
  const withLeadingSlash = path.startsWith('/') ? path : `/${path}`;
  const qIdx = withLeadingSlash.indexOf('?');
  const pathPart = qIdx >= 0 ? withLeadingSlash.slice(0, qIdx) : withLeadingSlash;
  const queryPart = qIdx >= 0 ? withLeadingSlash.slice(qIdx) : '';
  const trimmedPath = pathPart.length > 1 ? pathPart.replace(/\/+$/, '') : pathPart;
  return `${trimmedPath || '/'}${queryPart}`;
};

function createTimeoutCombinedSignal(
  callerSignal: AbortSignal | undefined,
  timeoutMs: number | null | undefined,
): { signal: AbortSignal | undefined; cleanup: () => void } {
  const effectiveTimeout = timeoutMs === undefined ? DEFAULT_EXTERNAL_TIMEOUT_MS : timeoutMs;
  if (!effectiveTimeout || effectiveTimeout <= 0) {
    return { signal: callerSignal, cleanup: () => {} };
  }

  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    const timeoutSignal = AbortSignal.timeout(effectiveTimeout);
    if (!callerSignal) {
      return { signal: timeoutSignal, cleanup: () => {} };
    }
    if (typeof AbortSignal.any === 'function') {
      return { signal: AbortSignal.any([callerSignal, timeoutSignal]), cleanup: () => {} };
    }
  }

  const controller = new AbortController();
  const onCallerAbort = () => controller.abort(callerSignal?.reason);
  if (callerSignal) {
    if (callerSignal.aborted) {
      onCallerAbort();
      return { signal: controller.signal, cleanup: () => {} };
    }
    callerSignal.addEventListener('abort', onCallerAbort, { once: true });
  }
  const timer = setTimeout(() => {
    controller.abort(new DOMException('Request timed out', 'TimeoutError'));
  }, effectiveTimeout);
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      callerSignal?.removeEventListener('abort', onCallerAbort);
    },
  };
}

/**
 * Detect cancellation errors uniformly across standard Fetch (`DOMException('AbortError')`),
 * pre-aborted `AbortSignal`, and Tauri `@tauri-apps/plugin-http` (`'Request cancelled'`).
 */
export const isAbortError = (err: unknown, signal?: AbortSignal): boolean => {
  if (signal?.aborted) return true;
  if (!err) return false;
  if (typeof err === 'string') {
    const lower = err.toLowerCase();
    return (
      lower.includes('request cancelled') ||
      lower.includes('request canceled') ||
      lower === 'aborted'
    );
  }
  if (typeof err === 'object') {
    const record = err as { name?: unknown; message?: unknown };
    if (record.name === 'AbortError') return true;
    if (typeof record.message === 'string') {
      const lower = record.message.toLowerCase();
      if (lower.includes('request cancelled') || lower.includes('request canceled')) {
        return true;
      }
    }
  }
  return false;
};

const isSameOriginAsApp = (url: string): boolean => {
  if (typeof window === 'undefined' || !window.location?.origin) return false;
  try {
    return new URL(url).origin === window.location.origin;
  } catch {
    return false;
  }
};

export const shouldUseSearchSourceProxy = (
  sourceOrUrl: Pick<SearchSource, 'url' | 'viaProxy'> | string,
): boolean => {
  const serverUrl =
    typeof sourceOrUrl === 'string'
      ? normalizeExternalBaseUrl(sourceOrUrl)
      : normalizeExternalBaseUrl(sourceOrUrl.url);
  const viaProxy = typeof sourceOrUrl === 'string' ? false : Boolean(sourceOrUrl.viaProxy);

  if (isSameOriginAsApp(serverUrl)) return false;
  if (isWebAppPlatform()) {
    // Use the main BookRoom proxy whenever signed in on web for cross-origin or HTTP targets.
    return !!getSession();
  }
  // On Tauri Desktop/Android, route through BookRoom proxy only when explicitly requested and signed in.
  return viaProxy && !!getSession();
};

const parseUpstreamStatusHeader = (response: Response): number | null => {
  const raw = response.headers.get('X-Proxy-Upstream-Status');
  if (!raw) return null;
  const parsed = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(parsed) ? parsed : null;
};

/**
 * Low-level HTTP transport for external BookRoom-compatible search sources.
 * - Tauri: `tauriFetch` + `tlsFetch` (per-source `allowSelfSignedCert`) + `withOriginSuppressed`,
 *   or `POST /api/search-source/proxy` when `source.viaProxy === true` and BookRoom session exists.
 * - Web: same-origin direct `fetch`, or `POST /api/search-source/proxy` with main BookRoom Bearer.
 *   Distinguishes main BookRoom 401 (no `X-Proxy-Upstream-Status`) from external source 401
 *   (`X-Proxy-Upstream-Status: 401`) so external 401s never sign out the main account.
 */
export async function sendExternalRawRequest(
  source: Pick<SearchSource, 'url' | 'allowSelfSignedCert' | 'viaProxy'>,
  path: string,
  options: ExternalRequestOptions = {},
): Promise<ExternalTransportResult> {
  const serverUrl = normalizeExternalBaseUrl(source.url);
  const method = options.method ?? 'GET';
  const normalizedPath = normalizeExternalRequestPath(path);
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  const { signal: effectiveSignal, cleanup } = createTimeoutCombinedSignal(
    options.signal,
    options.timeoutMs,
  );

  try {
    if (shouldUseSearchSourceProxy(source)) {
      const proxyUrl = `${getAPIBaseUrl()}/search-source/proxy`;
      const sendViaProxy = async (mainToken: string): Promise<Response> => {
        const payload: Record<string, unknown> = {
          serverUrl,
          path: normalizedPath,
          method,
        };
        if (Object.keys(headers).length > 0) payload['headers'] = headers;
        if (options.body !== undefined) payload['body'] = options.body;

        return fetch(proxyUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${mainToken}`,
          },
          body: JSON.stringify(payload),
          signal: effectiveSignal,
        });
      };

      const mainToken = await getValidAccessToken();
      if (!mainToken) {
        throw new ExternalSourceError('Main BookRoom session required for web proxy', 401, false);
      }
      let response = await sendViaProxy(mainToken);
      let upstreamStatus = parseUpstreamStatusHeader(response);

      // If 401 came from main BookRoom itself (no X-Proxy-Upstream-Status header),
      // try refreshing the main BookRoom session once and retry the proxy call.
      if (response.status === 401 && upstreamStatus === null) {
        const refreshed = await refreshSession(mainToken);
        if (refreshed) {
          const nextMainToken = await getValidAccessToken();
          if (nextMainToken) {
            response = await sendViaProxy(nextMainToken);
            upstreamStatus = parseUpstreamStatusHeader(response);
          }
        }
        if (response.status === 401 && upstreamStatus === null) {
          throw new ExternalSourceError('Main BookRoom authentication failed', 401, false);
        }
      }

      return { response, fromProxy: true, upstreamStatus };
    }

    const fullUrl = `${serverUrl}${normalizedPath}`;
    const reqHeaders = withOriginSuppressed(headers);
    const init: RequestInit = {
      method,
      headers: reqHeaders,
      signal: effectiveSignal,
    };
    if (options.body !== undefined) {
      if (!Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'content-type')) {
        reqHeaders['Content-Type'] = 'application/json';
      }
      init.body = typeof options.body === 'string' ? options.body : JSON.stringify(options.body);
    }

    const fetchImpl = isTauriAppPlatform() ? tauriFetch : fetch;
    const response = await tlsFetch(
      fetchImpl,
      fullUrl,
      init,
      allowsSelfSignedCert({ allowSelfSignedCert: source.allowSelfSignedCert }),
    );
    return {
      response,
      fromProxy: false,
      upstreamStatus: response.status,
    };
  } finally {
    cleanup();
  }
}
