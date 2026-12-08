import { getAccessToken } from './access';

export const fetchWithTimeout = (url: string, options: RequestInit = {}, timeout = 10000) => {
  const controller = new AbortController();
  const id = setTimeout(() => controller.abort('Request timed out'), timeout);

  return fetch(url, {
    ...options,
    signal: controller.signal,
  }).finally(() => clearTimeout(id));
};

export const fetchWithAuth = async (url: string, options: RequestInit) => {
  const token = await getAccessToken();
  if (!token) {
    throw new Error('Not authenticated');
  }
  const headers = {
    ...options.headers,
    Authorization: `Bearer ${token}`,
  };

  const response = await fetch(url, { ...options, headers });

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
