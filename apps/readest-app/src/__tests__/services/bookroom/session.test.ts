// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BookRoomAuthError,
  getSession,
  getValidAccessToken,
  login,
  logout,
  normalizeServerUrl,
  onAccountReset,
  onSessionExpired,
  refreshSession,
} from '@/services/bookroom/session';

const mockFetch = vi.fn();

const authPayload = (overrides: Record<string, unknown> = {}) =>
  new Response(
    JSON.stringify({
      accessToken: 'access-1',
      refreshToken: 'refresh-1',
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      user: { id: 'u1', username: 'alice' },
      ...overrides,
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );

describe('bookroom/session hardening (SEC-P1-5 & FN-P1-2)', () => {
  beforeEach(() => {
    localStorage.clear();
    mockFetch.mockReset();
    vi.stubGlobal('fetch', mockFetch);
  });

  afterEach(async () => {
    mockFetch.mockResolvedValue(new Response(null, { status: 204 }));
    await logout().catch(() => {});
    localStorage.clear();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('normalizes valid http/https server URLs and rejects invalid or unsafe schemes', () => {
    expect(normalizeServerUrl('')).toBe('');
    expect(normalizeServerUrl('https://books.example.com///')).toBe('https://books.example.com');
    expect(normalizeServerUrl('  http://localhost:8080/sub/api  ')).toBe(
      'http://localhost:8080/sub',
    );
    expect(normalizeServerUrl('https://books.example.com/api/v1/')).toBe(
      'https://books.example.com',
    );
    expect(normalizeServerUrl('https://books.example.com/sub/api/v2')).toBe(
      'https://books.example.com/sub',
    );
    expect(() => normalizeServerUrl('not a url')).toThrow(BookRoomAuthError);
    expect(() => normalizeServerUrl('javascript:alert(1)')).toThrow(BookRoomAuthError);
    expect(() => normalizeServerUrl('ftp://books.example.com')).toThrow(BookRoomAuthError);
  });

  it('reuses already-rotated fresh tokens across concurrent refreshSession(failedToken) waves without logging out (CLI-SEARCH-006)', async () => {
    mockFetch.mockResolvedValueOnce(
      authPayload({
        accessToken: 'tok-1',
        refreshToken: 'ref-1',
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      }),
    );
    await login('https://books.example.com', 'alice', 'pw');

    // Wave 1 receives 401 on tok-1 and refreshes to tok-2 / ref-2.
    mockFetch.mockResolvedValueOnce(
      authPayload({
        accessToken: 'tok-2',
        refreshToken: 'ref-2',
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      }),
    );
    const wave1 = await refreshSession('tok-1');
    expect(wave1).toBe(true);
    expect(getSession()?.accessToken).toBe('tok-2');

    // Wave 2 (which failed with the same stale tok-1 just after wave 1 finished)
    // must reuse tok-2 WITHOUT sending a second /auth/refresh request.
    const wave2 = await refreshSession('tok-1');
    expect(wave2).toBe(true);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(getSession()?.accessToken).toBe('tok-2');
  });

  it('discards an in-flight refresh result if logout happens before it resolves', async () => {
    mockFetch.mockResolvedValueOnce(
      authPayload({ expiresAt: new Date(Date.now() + 30_000).toISOString() }),
    );
    await login('https://books.example.com', 'alice', 'pw');
    expect(getSession()?.accessToken).toBe('access-1');

    let resolveRefresh!: (resp: Response) => void;
    mockFetch.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          resolveRefresh = resolve;
        }),
    );

    const refreshPromise = refreshSession();
    // Simulate user logging out while refresh request is in flight.
    mockFetch.mockResolvedValueOnce(new Response(null, { status: 204 }));
    await logout();
    expect(getSession()).toBeNull();

    // Now the stale refresh resolves with new tokens — it MUST NOT resurrect the session!
    resolveRefresh(
      authPayload({
        accessToken: 'resurrected-token',
        refreshToken: 'resurrected-refresh',
      }),
    );

    const refreshed = await refreshPromise;
    expect(refreshed).toBe(false);
    expect(getSession()).toBeNull();
    expect(await getValidAccessToken()).toBeNull();
  });

  it('clamps setTimeout delay to 32-bit max and skips scheduling for non-finite expiresAt', async () => {
    vi.useFakeTimers();
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');

    // Non-finite expiresAt in stored session must not schedule a 0ms spin loop on storage sync.
    localStorage.setItem(
      'bookroom:session',
      JSON.stringify({
        accessToken: 'a',
        refreshToken: 'r',
        expiresAt: null,
        user: { id: 'u1', username: 'alice' },
      }),
    );
    window.dispatchEvent(new StorageEvent('storage', { key: 'bookroom:session' }));
    expect(setTimeoutSpy).not.toHaveBeenCalled();

    // Far-future expiresAt (> 24.8 days) must clamp setTimeout delay to <= 0x7fffffff.
    const farFuture = new Date(Date.now() + 60 * 24 * 60 * 60 * 1000).toISOString();
    mockFetch.mockResolvedValueOnce(authPayload({ expiresAt: farFuture }));
    await login('https://books.example.com', 'alice', 'pw');
    expect(setTimeoutSpy).toHaveBeenCalled();
    const delay = setTimeoutSpy.mock.calls.at(-1)?.[1] as number;
    expect(delay).toBeLessThanOrEqual(0x7fffffff);
    expect(delay).toBeGreaterThan(0);
  });

  it('invokes account reset callbacks on logout and when logging into a different account or server', async () => {
    const resetSpy = vi.fn();
    const unsub = onAccountReset(resetSpy);

    try {
      // First login (fresh state): no prior account to clean up.
      mockFetch.mockResolvedValueOnce(authPayload({ user: { id: 'u1', username: 'alice' } }));
      await login('https://a.example.com', 'alice', 'pw');
      expect(resetSpy).not.toHaveBeenCalled();

      // Re-login to the exact same account & server: no cleanup needed.
      mockFetch.mockResolvedValueOnce(authPayload({ user: { id: 'u1', username: 'alice' } }));
      await login('https://a.example.com', 'alice', 'pw');
      expect(resetSpy).not.toHaveBeenCalled();

      // Switching to a different user on the same server triggers cleanup.
      mockFetch.mockResolvedValueOnce(authPayload({ user: { id: 'u2', username: 'bob' } }));
      await login('https://a.example.com', 'bob', 'pw');
      expect(resetSpy).toHaveBeenCalledTimes(1);

      // Switching to a different server triggers cleanup.
      mockFetch.mockResolvedValueOnce(authPayload({ user: { id: 'u2', username: 'bob' } }));
      await login('https://b.example.com', 'bob', 'pw');
      expect(resetSpy).toHaveBeenCalledTimes(2);

      // Logout triggers cleanup.
      mockFetch.mockResolvedValueOnce(new Response(null, { status: 204 }));
      await logout();
      expect(resetSpy).toHaveBeenCalledTimes(3);
    } finally {
      unsub();
    }
  });

  it('adopts a cross-tab rotated refresh token inside the lock even after storage bumps sessionGeneration (R2-C1-02)', async () => {
    const exp1 = new Date(Date.now() + 30_000).toISOString();
    mockFetch.mockResolvedValueOnce(
      authPayload({
        accessToken: 'acc-1',
        refreshToken: 'ref-1',
        expiresAt: exp1,
        user: { id: 'u1', username: 'alice' },
      }),
    );
    await login('https://a.example.com', 'alice', 'pw');

    const origLocks = navigator.locks;
    let releaseLock!: () => void;
    Object.defineProperty(navigator, 'locks', {
      configurable: true,
      value: {
        request: (_name: string, fn: () => Promise<unknown>) =>
          new Promise((resolve) => {
            releaseLock = () => {
              resolve(fn());
            };
          }),
      },
    });

    try {
      const refreshPromise = refreshSession();
      // Simulate Tab A rotating the token for the same account and firing storage event.
      const rotated = {
        accessToken: 'acc-2',
        refreshToken: 'ref-2',
        expiresAt: Date.now() + 3600_000,
        issuedAt: Date.now(),
        user: { id: 'u1', username: 'alice' },
      };
      localStorage.setItem('bookroom:session', JSON.stringify(rotated));
      window.dispatchEvent(new StorageEvent('storage', { key: 'bookroom:session' }));

      // Now Tab B enters the lock callback after sessionGeneration was bumped.
      releaseLock();
      const ok = await refreshPromise;
      expect(ok).toBe(true);
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(getSession()?.accessToken).toBe('acc-2');
      expect(getSession()?.refreshToken).toBe('ref-2');
    } finally {
      Object.defineProperty(navigator, 'locks', { configurable: true, value: origLocks });
    }
  });

  it('invokes onAccountReset on cross-tab logout or switch but NOT on same-account rotation (R2-C1-04)', async () => {
    const resetSpy = vi.fn();
    const unsub = onAccountReset(resetSpy);
    try {
      mockFetch.mockResolvedValueOnce(authPayload({ user: { id: 'u1', username: 'alice' } }));
      await login('https://a.example.com', 'alice', 'pw');
      expect(resetSpy).not.toHaveBeenCalled();

      // Same-account token rotation via storage event must NOT trigger cleanup.
      localStorage.setItem(
        'bookroom:session',
        JSON.stringify({
          accessToken: 'acc-rot',
          refreshToken: 'ref-rot',
          expiresAt: Date.now() + 3600_000,
          user: { id: 'u1', username: 'alice' },
        }),
      );
      window.dispatchEvent(new StorageEvent('storage', { key: 'bookroom:session' }));
      expect(resetSpy).not.toHaveBeenCalled();

      // Cross-tab switch to another user must trigger cleanup.
      localStorage.setItem(
        'bookroom:session',
        JSON.stringify({
          accessToken: 'acc-u2',
          refreshToken: 'ref-u2',
          expiresAt: Date.now() + 3600_000,
          user: { id: 'u2', username: 'bob' },
        }),
      );
      window.dispatchEvent(new StorageEvent('storage', { key: 'bookroom:session' }));
      expect(resetSpy).toHaveBeenCalledTimes(1);

      // Cross-tab logout must trigger cleanup.
      localStorage.removeItem('bookroom:session');
      window.dispatchEvent(new StorageEvent('storage', { key: 'bookroom:session' }));
      expect(resetSpy).toHaveBeenCalledTimes(2);
    } finally {
      unsub();
    }
  });

  it('honors post-failure backoff in getValidAccessToken while the access token is still valid', async () => {
    vi.useFakeTimers();
    const now = Date.now();
    // 1h TTL token -> refresh margin is 60s.
    mockFetch.mockResolvedValueOnce(
      authPayload({
        accessToken: 'acc-old',
        refreshToken: 'ref-1',
        expiresAt: new Date(now + 3600_000).toISOString(),
      }),
    );
    await login('https://books.example.com', 'alice', 'pw');

    // Advance into the final 40s before expiry (inside the 60s proactive margin).
    vi.setSystemTime(now + 3560_000);

    // First proactive refresh fails transiently (network/timeout).
    mockFetch.mockRejectedValueOnce(new Error('network timeout'));
    const tok1 = await getValidAccessToken();
    expect(tok1).toBe('acc-old');
    expect(mockFetch).toHaveBeenCalledTimes(2);

    // Immediate subsequent call 1s later must reuse the still-valid access token
    // instead of hammering /auth/refresh while backoff (15s) is active.
    vi.advanceTimersByTime(1_000);
    const tok2 = await getValidAccessToken();
    expect(tok2).toBe('acc-old');
    expect(mockFetch).toHaveBeenCalledTimes(2);

    // Once the 15s backoff elapses, scheduled refresh retries and rotates the session.
    mockFetch.mockResolvedValueOnce(
      authPayload({
        accessToken: 'acc-2',
        refreshToken: 'ref-2',
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      }),
    );
    await vi.advanceTimersByTimeAsync(15_000);
    expect(getSession()?.accessToken).toBe('acc-2');
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });

  it('skips proactive refresh timer while document is hidden and refreshes on visibility resume', async () => {
    vi.useFakeTimers();
    let visibility: DocumentVisibilityState = 'hidden';
    const origDesc = Object.getOwnPropertyDescriptor(document, 'visibilityState');
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => visibility,
    });

    try {
      // Short-lived token (40s TTL -> margin 10s -> scheduled at 30s).
      mockFetch.mockResolvedValueOnce(
        authPayload({
          accessToken: 'acc-1',
          refreshToken: 'ref-1',
          expiresAt: new Date(Date.now() + 40_000).toISOString(),
        }),
      );
      await login('https://books.example.com', 'alice', 'pw');
      expect(mockFetch).toHaveBeenCalledTimes(1);

      // Timer fires while hidden -> must NOT rotate single-use refresh token in background.
      await vi.advanceTimersByTimeAsync(35_000);
      expect(mockFetch).toHaveBeenCalledTimes(1);

      // Returning to foreground immediately refreshes the expiring session.
      mockFetch.mockResolvedValueOnce(
        authPayload({
          accessToken: 'acc-2',
          refreshToken: 'ref-2',
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        }),
      );
      visibility = 'visible';
      document.dispatchEvent(new Event('visibilitychange'));
      await Promise.resolve();
      await Promise.resolve();
      await vi.waitFor(() => expect(getSession()?.accessToken).toBe('acc-2'));
      expect(mockFetch).toHaveBeenCalledTimes(2);
    } finally {
      if (origDesc) Object.defineProperty(document, 'visibilityState', origDesc);
      else
        Object.defineProperty(document, 'visibilityState', {
          configurable: true,
          value: 'visible',
        });
    }
  });

  it('invokes onSessionExpired (not onAccountReset) on refresh 401 so same-account re-login preserves library, while cross-account login still resets', async () => {
    const resetSpy = vi.fn();
    const expiredSpy = vi.fn();
    const unsubReset = onAccountReset(resetSpy);
    const unsubExpired = onSessionExpired(expiredSpy);

    try {
      mockFetch.mockResolvedValueOnce(authPayload({ user: { id: 'u1', username: 'alice' } }));
      await login('https://a.example.com', 'alice', 'pw');

      // Server rejects refresh token with 401.
      mockFetch.mockResolvedValueOnce(
        new Response(JSON.stringify({ detail: 'refresh token expired' }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
      const ok = await refreshSession();
      expect(ok).toBe(false);
      expect(getSession()).toBeNull();
      expect(expiredSpy).toHaveBeenCalledTimes(1);
      expect(resetSpy).not.toHaveBeenCalled();

      // Re-login to the SAME account keeps local library/cursors intact.
      mockFetch.mockResolvedValueOnce(authPayload({ user: { id: 'u1', username: 'alice' } }));
      await login('https://a.example.com', 'alice', 'pw');
      expect(resetSpy).not.toHaveBeenCalled();

      // Expire again, then log in as a DIFFERENT account -> full reset MUST run.
      mockFetch.mockResolvedValueOnce(
        new Response(JSON.stringify({ detail: 'revoked' }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
      await refreshSession();
      expect(expiredSpy).toHaveBeenCalledTimes(2);
      expect(resetSpy).not.toHaveBeenCalled();

      mockFetch.mockResolvedValueOnce(authPayload({ user: { id: 'u2', username: 'bob' } }));
      await login('https://a.example.com', 'bob', 'pw');
      expect(resetSpy).toHaveBeenCalledTimes(1);
    } finally {
      unsubReset();
      unsubExpired();
    }
  });
});
