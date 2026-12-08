// @vitest-environment jsdom
// regression: INV-3.2
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { SearchSource } from '@/types/searchSource';

const h = vi.hoisted(() => ({
  tauriFetchMock: vi.fn(),
  mainSession: {
    accessToken: 'main-tok',
    refreshToken: 'main-ref',
    expiresAt: Date.now() + 3600_000,
    user: { id: 'u1', username: 'u', isAdmin: false, createdAt: '' },
  },
}));

vi.mock('@/services/environment', () => ({
  isTauriAppPlatform: () => true,
  isWebAppPlatform: () => false,
  getAPIBaseUrl: () => 'https://main.example.com/api',
  getBaseUrl: () => 'https://main.example.com',
}));

vi.mock('@/services/bookroom/session', async (importOriginal) => {
  const orig = await importOriginal<typeof import('@/services/bookroom/session')>();
  return {
    ...orig,
    getSession: () => h.mainSession,
    getValidAccessToken: async () => h.mainSession.accessToken,
    refreshSession: async () => true,
  };
});

vi.mock('@tauri-apps/plugin-http', () => ({
  fetch: (...args: unknown[]) => h.tauriFetchMock(...args),
}));

type ExternalSessionModule = typeof import('@/services/bookroom/externalSession');

const loadIndependentTabModule = async (): Promise<ExternalSessionModule> => {
  vi.resetModules();
  return import('@/services/bookroom/externalSession');
};

const authedSource: SearchSource = {
  id: 'ext-1',
  name: 'Ext 1',
  url: 'https://ext1.example.com',
  enabled: true,
  anonymous: false,
  username: 'alice',
  password: 'pw',
  allowSelfSignedCert: true,
};

const createDeferred = <T>() => {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const createMutexLocks = () => {
  const queues = new Map<string, Promise<unknown>>();
  const acquiredNames: string[] = [];

  const locks = {
    request: async <T>(name: string, callback: () => Promise<T>): Promise<T> => {
      acquiredNames.push(name);
      const prev = queues.get(name) ?? Promise.resolve();
      let release!: () => void;
      const gate = new Promise<void>((res) => {
        release = res;
      });
      queues.set(
        name,
        prev.then(() => gate),
      );
      await prev;
      try {
        return await callback();
      } finally {
        release();
      }
    },
  };

  return { locks, acquiredNames };
};

const jsonResponse = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

const seedStoredSession = (
  sourceId: string,
  accessToken: string,
  refreshToken: string,
  expiresAt = Date.now() + 3600_000,
) => {
  localStorage.setItem(
    `bookroom:extSession:${sourceId}`,
    JSON.stringify({ accessToken, refreshToken, expiresAt }),
  );
};

let originalLocksDescriptor: PropertyDescriptor | undefined;

const setNavigatorLocks = (value: unknown) => {
  Object.defineProperty(globalThis.navigator, 'locks', {
    value,
    configurable: true,
    writable: true,
  });
};

beforeEach(() => {
  originalLocksDescriptor = Object.getOwnPropertyDescriptor(globalThis.navigator, 'locks');
  localStorage.clear();
  h.tauriFetchMock.mockReset();
});

afterEach(() => {
  if (originalLocksDescriptor) {
    Object.defineProperty(globalThis.navigator, 'locks', originalLocksDescriptor);
  } else {
    setNavigatorLocks(undefined);
  }
  vi.restoreAllMocks();
});

describe('externalSession cross-tab refresh serialization & CAS guard (INV-3.2)', () => {
  test('serializes concurrent 401 refresh across two tabs via navigator.locks', async () => {
    const { locks, acquiredNames } = createMutexLocks();
    setNavigatorLocks(locks);

    seedStoredSession(authedSource.id, 'AT1', 'RT1');
    const tab1 = await loadIndependentTabModule();
    const tab2 = await loadIndependentTabModule();

    const gate = createDeferred<void>();
    let refreshCalls = 0;
    let loginCalls = 0;

    h.tauriFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/api/v1/auth/refresh')) {
        refreshCalls += 1;
        const payload = JSON.parse(String(init?.body ?? '{}')) as { refreshToken?: string };
        await gate.promise;
        if (payload.refreshToken !== 'RT1') {
          return jsonResponse({ detail: 'stale refresh' }, 401);
        }
        return jsonResponse({
          accessToken: 'AT2',
          refreshToken: 'RT2',
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        });
      }
      if (url.endsWith('/api/v1/auth/login')) {
        loginCalls += 1;
      }
      return jsonResponse({ detail: 'unexpected' }, 500);
    });

    const p1 = tab1.refreshExternalTokenOn401(authedSource, 'AT1');
    const p2 = tab2.refreshExternalTokenOn401(authedSource, 'AT1');
    // Allow Tab 1 to enter /refresh before resolving the server response.
    await vi.waitFor(() => expect(refreshCalls).toBe(1));
    gate.resolve();

    const [tok1, tok2] = await Promise.all([p1, p2]);
    expect(tok1).toBe('AT2');
    expect(tok2).toBe('AT2');
    expect(refreshCalls).toBe(1);
    expect(loginCalls).toBe(0);
    expect(acquiredNames).toEqual(['bookroom:extAuth:ext-1', 'bookroom:extAuth:ext-1']);
    expect(tab1.getExternalSession(authedSource.id)?.refreshToken).toBe('RT2');
    expect(tab2.getExternalSession(authedSource.id)?.accessToken).toBe('AT2');
  });

  test('serializes concurrent near-expiry getValidExternalAccessToken across tabs', async () => {
    const { locks } = createMutexLocks();
    setNavigatorLocks(locks);

    // Near expiry (within 60s refresh margin), so failedToken is undefined on both calls.
    seedStoredSession(authedSource.id, 'AT1', 'RT1', Date.now() + 10_000);
    const tab1 = await loadIndependentTabModule();
    const tab2 = await loadIndependentTabModule();

    const gate = createDeferred<void>();
    let refreshCalls = 0;

    h.tauriFetchMock.mockImplementation(async (url: string) => {
      if (url.endsWith('/api/v1/auth/refresh')) {
        refreshCalls += 1;
        await gate.promise;
        return jsonResponse({
          accessToken: 'AT2',
          refreshToken: 'RT2',
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        });
      }
      return jsonResponse({ detail: 'unexpected' }, 500);
    });

    const p1 = tab1.getValidExternalAccessToken(authedSource);
    const p2 = tab2.getValidExternalAccessToken(authedSource);
    await vi.waitFor(() => expect(refreshCalls).toBe(1));
    gate.resolve();

    const [tok1, tok2] = await Promise.all([p1, p2]);
    expect(tok1).toBe('AT2');
    expect(tok2).toBe('AT2');
    expect(refreshCalls).toBe(1);
    expect(tab2.getExternalSession(authedSource.id)?.refreshToken).toBe('RT2');
  });

  test('fallback without Web Locks preserves (AT2, RT2) on Tab 2 stale RT1 401', async () => {
    setNavigatorLocks(undefined);

    seedStoredSession(authedSource.id, 'AT1', 'RT1', Date.now() - 1_000);
    const tab1 = await loadIndependentTabModule();
    const tab2 = await loadIndependentTabModule();

    const bothStartedGate = createDeferred<void>();
    const tab1StoredGate = createDeferred<void>();
    let refreshCalls = 0;
    let loginCalls = 0;

    h.tauriFetchMock.mockImplementation(async (url: string) => {
      if (url.endsWith('/api/v1/auth/refresh')) {
        const callIndex = ++refreshCalls;
        if (callIndex === 1) {
          // Wait until Tab 2 has also read RT1 and entered /refresh.
          await bothStartedGate.promise;
          return jsonResponse({
            accessToken: 'AT2',
            refreshToken: 'RT2',
            expiresAt: new Date(Date.now() + 3600_000).toISOString(),
          });
        }
        // Tab 2 arrives after Tab 1 already persisted (AT2, RT2) -> server rejects single-use RT1.
        await tab1StoredGate.promise;
        return jsonResponse({ detail: 'refresh token already used' }, 401);
      }
      if (url.endsWith('/api/v1/auth/login')) {
        loginCalls += 1;
      }
      return jsonResponse({ detail: 'unexpected' }, 500);
    });

    const p1 = tab1.refreshExternalTokenOn401(authedSource, 'AT1');
    const p2 = tab2.refreshExternalTokenOn401(authedSource, 'AT1');
    await vi.waitFor(() => expect(refreshCalls).toBe(2));
    bothStartedGate.resolve();

    const tok1 = await p1;
    expect(tok1).toBe('AT2');
    expect(tab1.getExternalSession(authedSource.id)?.refreshToken).toBe('RT2');
    tab1StoredGate.resolve();

    const tok2 = await p2;
    expect(tok2).toBe('AT2');
    expect(loginCalls).toBe(0);

    // Crucial CAS invariant: Tab 2's stale 401 MUST NOT wipe (AT2, RT2) from localStorage.
    const persisted = tab1.getExternalSession(authedSource.id);
    expect(persisted?.accessToken).toBe('AT2');
    expect(persisted?.refreshToken).toBe('RT2');
  });

  test('fallback clears revoked RT1 and re-logs in when storage did not rotate', async () => {
    setNavigatorLocks(undefined);

    seedStoredSession(authedSource.id, 'AT1', 'RT1', Date.now() - 1_000);
    const tab = await loadIndependentTabModule();

    let refreshCalls = 0;
    let loginCalls = 0;

    h.tauriFetchMock.mockImplementation(async (url: string) => {
      if (url.endsWith('/api/v1/auth/refresh')) {
        refreshCalls += 1;
        return jsonResponse({ detail: 'revoked' }, 401);
      }
      if (url.endsWith('/api/v1/auth/login')) {
        loginCalls += 1;
        return jsonResponse({
          accessToken: 'AT-relog',
          refreshToken: 'RT-relog',
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        });
      }
      return jsonResponse({ detail: 'unexpected' }, 500);
    });

    const tok = await tab.refreshExternalTokenOn401(authedSource, 'AT1');
    expect(tok).toBe('AT-relog');
    expect(refreshCalls).toBe(1);
    expect(loginCalls).toBe(1);
    expect(tab.getExternalSession(authedSource.id)?.refreshToken).toBe('RT-relog');
  });

  test('clearSearchSourceSession aborts queued Web Lock refresh cleanly', async () => {
    const { locks } = createMutexLocks();
    setNavigatorLocks(locks);

    seedStoredSession(authedSource.id, 'AT1', 'RT1');
    const tab = await loadIndependentTabModule();

    const holdGate = createDeferred<void>();
    let refreshCalls = 0;

    h.tauriFetchMock.mockImplementation(async (url: string) => {
      if (url.endsWith('/api/v1/auth/refresh')) {
        refreshCalls += 1;
        return jsonResponse({
          accessToken: 'AT2',
          refreshToken: 'RT2',
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        });
      }
      return jsonResponse({ detail: 'unexpected' }, 500);
    });

    // Hold the cross-tab lock externally (simulating another tab holding the lock).
    const lockHolder = locks.request('bookroom:extAuth:ext-1', async () => {
      await holdGate.promise;
    });

    const queuedRefresh = tab.refreshExternalTokenOn401(authedSource, 'AT1');
    // Explicitly sign out / clear source session while queued on the Web Lock.
    tab.clearSearchSourceSession(authedSource.id);
    holdGate.resolve();

    await lockHolder;
    const tok = await queuedRefresh;
    expect(tok).toBeNull();
    expect(refreshCalls).toBe(0);
    expect(tab.getExternalSession(authedSource.id)).toBeNull();
  });
});
