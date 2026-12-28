// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Mock the access module before importing fetch utilities
vi.mock('@/utils/access', () => ({
  getAccessToken: vi.fn(),
}));

const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

import { fetchWithTimeout, fetchWithAuth } from '@/utils/fetch';
import { getAccessToken } from '@/utils/access';

describe('fetchWithTimeout', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mockFetch.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('calls fetch with the given URL and options', async () => {
    mockFetch.mockResolvedValueOnce(new Response('OK'));

    const promise = fetchWithTimeout('https://example.com', { method: 'GET' });
    vi.advanceTimersByTime(0);
    await promise;

    expect(mockFetch).toHaveBeenCalledOnce();
    const [url, opts] = mockFetch.mock.calls[0]!;
    expect(url).toBe('https://example.com');
    expect(opts.method).toBe('GET');
    expect(opts.signal).toBeInstanceOf(AbortSignal);
  });

  it('passes an AbortSignal to fetch', async () => {
    mockFetch.mockResolvedValueOnce(new Response('OK'));

    const promise = fetchWithTimeout('https://example.com');
    vi.advanceTimersByTime(0);
    await promise;

    const opts = mockFetch.mock.calls[0]![1];
    expect(opts.signal).toBeDefined();
  });

  it('uses default timeout of 10000ms', async () => {
    // Create a fetch that will hang until aborted
    mockFetch.mockImplementationOnce(
      (_url: string, opts: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          opts.signal.addEventListener('abort', () => {
            reject(new DOMException('The operation was aborted.', 'AbortError'));
          });
        }),
    );

    const promise = fetchWithTimeout('https://slow.example.com');

    // Advance to just before default timeout
    vi.advanceTimersByTime(9999);
    // The promise should still be pending (not rejected yet)

    // Advance past the timeout
    vi.advanceTimersByTime(2);
    await expect(promise).rejects.toThrow();
  });

  it('uses custom timeout value', async () => {
    mockFetch.mockImplementationOnce(
      (_url: string, opts: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          opts.signal.addEventListener('abort', () => {
            reject(new DOMException('The operation was aborted.', 'AbortError'));
          });
        }),
    );

    const promise = fetchWithTimeout('https://slow.example.com', {}, 500);

    vi.advanceTimersByTime(501);
    await expect(promise).rejects.toThrow();
  });

  it('clears timeout when fetch completes before timeout', async () => {
    const clearTimeoutSpy = vi.spyOn(global, 'clearTimeout');
    mockFetch.mockResolvedValueOnce(new Response('OK'));

    const promise = fetchWithTimeout('https://fast.example.com');
    vi.advanceTimersByTime(0);
    await promise;

    expect(clearTimeoutSpy).toHaveBeenCalled();
    clearTimeoutSpy.mockRestore();
  });

  it('merges provided options with signal', async () => {
    mockFetch.mockResolvedValueOnce(new Response('OK'));

    const promise = fetchWithTimeout('https://example.com', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"key": "value"}',
    });
    vi.advanceTimersByTime(0);
    await promise;

    const opts = mockFetch.mock.calls[0]![1];
    expect(opts.method).toBe('POST');
    expect(opts.headers).toEqual({ 'Content-Type': 'application/json' });
    expect(opts.body).toBe('{"key": "value"}');
    expect(opts.signal).toBeDefined();
  });
});

describe('fetchWithAuth', () => {
  beforeEach(() => {
    mockFetch.mockReset();
    vi.mocked(getAccessToken).mockReset();
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('throws when not authenticated (no token)', async () => {
    vi.mocked(getAccessToken).mockResolvedValueOnce(null);

    await expect(fetchWithAuth('https://api.example.com/data', { method: 'GET' })).rejects.toThrow(
      'Not authenticated',
    );

    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('adds Authorization header with Bearer token', async () => {
    vi.mocked(getAccessToken).mockResolvedValueOnce('my-token-123');
    mockFetch.mockResolvedValueOnce(new Response('OK', { status: 200 }));

    await fetchWithAuth('https://api.example.com/data', { method: 'GET' });

    const opts = mockFetch.mock.calls[0]![1];
    expect(opts.headers.Authorization).toBe('Bearer my-token-123');
  });

  it('merges existing headers with Authorization', async () => {
    vi.mocked(getAccessToken).mockResolvedValueOnce('token');
    mockFetch.mockResolvedValueOnce(new Response('OK', { status: 200 }));

    await fetchWithAuth('https://api.example.com', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    });

    const opts = mockFetch.mock.calls[0]![1];
    expect(opts.headers.Authorization).toBe('Bearer token');
    expect(opts.headers['Content-Type']).toBe('application/json');
  });

  it('returns the response on success', async () => {
    vi.mocked(getAccessToken).mockResolvedValueOnce('token');
    const mockResponse = new Response('data', { status: 200 });
    mockFetch.mockResolvedValueOnce(mockResponse);

    const result = await fetchWithAuth('https://api.example.com', { method: 'GET' });
    expect(result).toBe(mockResponse);
  });

  it('throws when response is not ok', async () => {
    vi.mocked(getAccessToken).mockResolvedValueOnce('token');
    mockFetch.mockResolvedValueOnce({
      ok: false,
      statusText: 'Forbidden',
      json: async () => ({ error: 'Access denied' }),
    });

    await expect(fetchWithAuth('https://api.example.com', { method: 'GET' })).rejects.toThrow(
      'Access denied',
    );
  });

  it('uses statusText when error field is missing from response', async () => {
    vi.mocked(getAccessToken).mockResolvedValueOnce('token');
    mockFetch.mockResolvedValueOnce({
      ok: false,
      statusText: 'Internal Server Error',
      json: async () => ({}),
    });

    await expect(fetchWithAuth('https://api.example.com', { method: 'GET' })).rejects.toThrow(
      'Request failed',
    );
  });

  it('surfaces HTTP status when error response body is non-JSON HTML (FN-P2-1)', async () => {
    vi.mocked(getAccessToken).mockResolvedValueOnce('token');
    mockFetch.mockResolvedValueOnce(
      new Response('<html><body>502 Bad Gateway</body></html>', {
        status: 502,
        statusText: 'Bad Gateway',
        headers: { 'Content-Type': 'text/html' },
      }),
    );

    await expect(fetchWithAuth('https://api.example.com', { method: 'GET' })).rejects.toThrow(
      '502 Bad Gateway',
    );
  });

  it('refreshes and retries once on Readest 403 Not authenticated responses', async () => {
    const bookroomSession = await import('@/services/bookroom/session');
    const refreshSpy = vi.spyOn(bookroomSession, 'refreshSession').mockResolvedValueOnce(true);
    vi.mocked(getAccessToken)
      .mockResolvedValueOnce('stale-token')
      .mockResolvedValueOnce('fresh-token');
    mockFetch
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: 'Not authenticated' }), {
          status: 403,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }));

    const res = await fetchWithAuth('https://api.example.com/api/storage/download', {
      method: 'POST',
    });

    expect(res.status).toBe(200);
    expect(refreshSpy).toHaveBeenCalledWith('stale-token');
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(mockFetch.mock.calls[1]![1].headers.Authorization).toBe('Bearer fresh-token');
  });

  it('does not refresh on non-auth 403 Forbidden responses', async () => {
    const bookroomSession = await import('@/services/bookroom/session');
    const refreshSpy = vi.spyOn(bookroomSession, 'refreshSession').mockResolvedValueOnce(true);
    vi.mocked(getAccessToken).mockResolvedValueOnce('valid-token');
    mockFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'Access denied' }), {
        status: 403,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    await expect(
      fetchWithAuth('https://api.example.com/api/v1/admin', { method: 'GET' }),
    ).rejects.toThrow('Access denied');
    expect(refreshSpy).not.toHaveBeenCalled();
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });
});
