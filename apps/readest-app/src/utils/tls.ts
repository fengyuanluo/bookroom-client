import type { ClientOptions } from '@tauri-apps/plugin-http';

/**
 * Per-server choice to accept self-signed or mismatched TLS certificates on
 * native requests (KOSync, BookOrbit, OPDS, Audiobookshelf). It is on unless
 * the user turns it off, as every server was before the option existed, so an
 * upgrade doesn't cut off a working self-hosted setup.
 */
export interface SelfSignedCertOption {
  allowSelfSignedCert?: boolean;
}

export const allowsSelfSignedCert = (server: SelfSignedCertOption): boolean =>
  server.allowSelfSignedCert !== false;

/**
 * Whether a request to `url` may accept a self-signed certificate under the
 * choice of the server or catalog at `owner.url`. The choice covers that
 * origin only, like its credentials: a link its content points at on another
 * origin is verified. Without an owner URL (a feed opened without a saved
 * catalog) the default applies to every origin.
 */
export const allowsSelfSignedCertAt = (
  owner: SelfSignedCertOption & { url?: string },
  url: string,
): boolean => {
  if (!allowsSelfSignedCert(owner)) return false;
  if (!owner.url) return true;
  try {
    return new URL(url, owner.url).origin === new URL(owner.url).origin;
  } catch {
    return false;
  }
};

/** Tauri HTTP plugin options for a request to a server with this choice. */
export const tlsFetchOptions = (allowSelfSigned: boolean) =>
  allowSelfSigned ? { danger: { acceptInvalidCerts: true, acceptInvalidHostnames: true } } : {};

type TlsAwareFetch = (url: string, init: RequestInit & ClientOptions) => Promise<Response>;

const MAX_REDIRECTS = 10;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const SAFE_REDIRECT_HEADERS = new Set([
  'accept',
  'accept-language',
  'range',
  'user-agent',
  'if-modified-since',
  'if-none-match',
  'content-type',
]);

const tryParseHttpUrl = (raw: string): URL | null => {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed : null;
  } catch {
    return null;
  }
};

const isSafeRedirectHeader = (name: string, value: string): boolean => {
  const lower = name.toLowerCase();
  // `withOriginSuppressed` sets `Origin: ''` on Tauri so the plugin drops the
  // WebView Origin header; keep that suppression while stripping any non-empty Origin.
  return SAFE_REDIRECT_HEADERS.has(lower) || (lower === 'origin' && value === '');
};

const hasUnsafeRedirectHeaders = (rawHeaders: HeadersInit | undefined): boolean => {
  if (!rawHeaders) return false;
  let unsafe = false;
  new Headers(rawHeaders).forEach((value, name) => {
    if (!isSafeRedirectHeader(name, value)) {
      unsafe = true;
    }
  });
  return unsafe;
};

const stripUnsafeRedirectHeaders = (
  rawHeaders: HeadersInit | undefined,
): Record<string, string> => {
  const headers: Record<string, string> = {};
  new Headers(rawHeaders).forEach((value, name) => {
    if (isSafeRedirectHeader(name, value)) {
      headers[name.toLowerCase()] = value;
    }
  });
  return headers;
};

/**
 * Fetches `url` under a server's certificate choice. An accepted self-signed
 * certificate covers the request's own origin only, and caller credentials or
 * custom headers are confined to the starting origin. Redirects are followed
 * here hop by hop with `maxRedirections: 0`: crossing to another origin disables
 * invalid-cert acceptance and strips all headers outside the safe allowlist.
 */
export const tlsFetch = async (
  fetch: TlsAwareFetch,
  url: string,
  init: RequestInit,
  allowSelfSigned: boolean,
): Promise<Response> => {
  const startUrl = tryParseHttpUrl(url);
  if (!startUrl) {
    return fetch(url, init);
  }
  if (!allowSelfSigned && !hasUnsafeRedirectHeaders(init.headers)) {
    return fetch(url, init);
  }

  let currentHref = url;
  let request: RequestInit = init;
  let crossedOrigin = false;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const useSelfSigned = allowSelfSigned && !crossedOrigin;
    const res = await fetch(currentHref, {
      ...request,
      ...tlsFetchOptions(useSelfSigned),
      maxRedirections: 0,
    });
    if (!REDIRECT_STATUSES.has(res.status)) return res;
    const location = res.headers.get('Location');
    if (!location) return res;

    let nextUrl: URL;
    try {
      nextUrl = new URL(location, currentHref);
    } catch {
      return res;
    }
    if (nextUrl.protocol !== 'http:' && nextUrl.protocol !== 'https:') {
      return res;
    }

    await res.body?.cancel();
    currentHref = nextUrl.href;
    if (res.status !== 307 && res.status !== 308 && request.method !== 'HEAD') {
      request = { ...request, method: 'GET', body: undefined };
    }
    if (nextUrl.origin !== startUrl.origin && !crossedOrigin) {
      crossedOrigin = true;
      request = {
        ...request,
        headers: stripUnsafeRedirectHeaders(request.headers),
      };
    }
  }
  throw new Error('Too many redirects');
};
