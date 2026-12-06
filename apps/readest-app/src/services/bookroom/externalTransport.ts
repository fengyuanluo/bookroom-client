import { fetch as tauriFetch } from '@tauri-apps/plugin-http';
import { withOriginSuppressed } from '@/app/opds/utils/opdsReq';
import { getAPIBaseUrl, isTauriAppPlatform, isWebAppPlatform } from '@/services/environment';
import { getSession, getValidAccessToken, refreshSession } from '@/services/bookroom/session';
import type { SearchSource } from '@/types/searchSource';
import { allowsSelfSignedCert, tlsFetch } from '@/utils/tls';

export interface ExternalRequestOptions {
  method?: 'GET' | 'POST';
  headers?: Record<string, string>;
  body?: unknown;
  signal?: AbortSignal;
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

export const normalizeExternalBaseUrl = (url: string): string => url.trim().replace(/\/+$/, '');

const isSameOriginAsApp = (url: string): boolean => {
  if (typeof window === 'undefined' || !window.location?.origin) return false;
  try {
    return new URL(url).origin === window.location.origin;
  } catch {
    return false;
  }
};

export const shouldUseSearchSourceProxy = (serverUrl: string): boolean => {
  if (!isWebAppPlatform()) return false;
  if (isSameOriginAsApp(serverUrl)) return false;
  // Use the main BookRoom proxy whenever signed in on web for cross-origin or HTTP targets.
  return !!getSession();
};

const parseUpstreamStatusHeader = (response: Response): number | null => {
  const raw = response.headers.get('X-Proxy-Upstream-Status');
  if (!raw) return null;
  const parsed = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(parsed) ? parsed : null;
};

/**
 * Low-level HTTP transport for external BookRoom-compatible search sources.
 * - Tauri: `tauriFetch` + `tlsFetch` (per-source `allowSelfSignedCert`) + `withOriginSuppressed`.
 * - Web: same-origin direct `fetch`, or `POST /api/search-source/proxy` with main BookRoom Bearer.
 *   Distinguishes main BookRoom 401 (no `X-Proxy-Upstream-Status`) from external source 401
 *   (`X-Proxy-Upstream-Status: 401`) so external 401s never sign out the main account.
 */
export async function sendExternalRawRequest(
  source: Pick<SearchSource, 'url' | 'allowSelfSignedCert'>,
  path: string,
  options: ExternalRequestOptions = {},
): Promise<ExternalTransportResult> {
  const serverUrl = normalizeExternalBaseUrl(source.url);
  const method = options.method ?? 'GET';
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  const headers: Record<string, string> = { ...(options.headers ?? {}) };

  if (shouldUseSearchSourceProxy(serverUrl)) {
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
        signal: options.signal,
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
      const refreshed = await refreshSession();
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
    signal: options.signal,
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
}
