import * as bookroomSession from '@/services/bookroom/session';
import { getAccessToken } from './access';

const DEFAULT_AUTH_FETCH_TIMEOUT_MS = 30_000;

const AUTH_ERROR_PATTERNS = [
  'not authenticated',
  'invalid or expired access token',
  'access token has been revoked',
  'invalid access token',
  'access token missing',
  'token has no subject',
  'user no longer exists',
];

export const isAuthFailureMessage = (message: string | undefined | null): boolean => {
  if (!message) return false;
  const lower = message.trim().toLowerCase();
  return AUTH_ERROR_PATTERNS.some((pattern) => lower.includes(pattern));
};

/**
 * True when an HTTP response indicates an expired/invalid access token.
 * BookRoom returns 401 on `/api/v1/*`, while the Readest-compatible `/api/sync`
 * and `/api/storage/*` routes map auth failures to `403 {"error":"Not authenticated"}`.
 */
export const isAuthFailureResponse = async (
  response: Response,
  parsedError?: { error?: string; detail?: string } | null,
): Promise<boolean> => {
  if (response.status === 401) return true;
  if (response.status !== 403) return false;
  let data = parsedError;
  if (data === undefined) {
    try {
      const target = typeof response.clone === 'function' ? response.clone() : response;
      data = (await target.json()) as { error?: string; detail?: string } | null;
    } catch {
      return false;
    }
  }
  return isAuthFailureMessage(data?.error) || isAuthFailureMessage(data?.detail);
};

export const missingAccessTokenError = (): Error => {
  const hasStoredSession =
    typeof bookroomSession.getSession === 'function' && Boolean(bookroomSession.getSession());
  return new Error(
    hasStoredSession ? 'Authentication temporarily unavailable' : 'Not authenticated',
  );
};

export const fetchWithTimeout = (url: string, options: RequestInit = {}, timeout = 10000) => {
  const controller = new AbortController();
  const externalSignal = options.signal;
  const onExternalAbort = () => {
    const abortErr = new Error('Aborted');
    abortErr.name = 'AbortError';
    controller.abort(externalSignal?.reason ?? abortErr);
  };
  if (externalSignal) {
    if (externalSignal.aborted) {
      onExternalAbort();
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }
  const id = setTimeout(() => {
    const timeoutErr = new Error('Request timed out');
    timeoutErr.name = 'TimeoutError';
    controller.abort(timeoutErr);
  }, timeout);

  return fetch(url, {
    ...options,
    signal: controller.signal,
  }).finally(() => {
    clearTimeout(id);
    externalSignal?.removeEventListener('abort', onExternalAbort);
  });
};

export const fetchWithAuth = async (
  url: string,
  options: RequestInit = {},
  timeout = DEFAULT_AUTH_FETCH_TIMEOUT_MS,
) => {
  const token = await getAccessToken();
  if (!token) {
    throw missingAccessTokenError();
  }
  const send = (bearer: string) =>
    fetchWithTimeout(
      url,
      {
        ...options,
        headers: {
          ...options.headers,
          Authorization: `Bearer ${bearer}`,
        },
      },
      timeout,
    );

  let response = await send(token);
  if (
    !response.ok &&
    typeof bookroomSession.refreshSession === 'function' &&
    (await isAuthFailureResponse(response))
  ) {
    const refreshed = await bookroomSession.refreshSession(token);
    if (refreshed) {
      const nextToken = await getAccessToken();
      if (nextToken && nextToken !== token) {
        response = await send(nextToken);
      }
    }
  }

  if (!response.ok) {
    const errorData = (await response.json().catch(() => null)) as {
      error?: string;
      detail?: string;
    } | null;
    const statusLabel = [response.status, response.statusText].filter(Boolean).join(' ');
    const message =
      errorData?.error ||
      errorData?.detail ||
      (errorData === null ? statusLabel : '') ||
      'Request failed';
    console.error(
      'Error:',
      errorData?.error || errorData?.detail || statusLabel || response.statusText,
    );
    const err = new Error(message);
    if (typeof response.status === 'number') {
      (err as { status?: number }).status = response.status;
    }
    throw err;
  }

  return response;
};
