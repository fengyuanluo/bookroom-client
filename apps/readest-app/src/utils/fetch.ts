import * as bookroomSession from '@/services/bookroom/session';
import { getAccessToken } from './access';

const DEFAULT_AUTH_FETCH_TIMEOUT_MS = 30_000;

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
    throw new Error('Not authenticated');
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
  if (response.status === 401 && typeof bookroomSession.refreshSession === 'function') {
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
