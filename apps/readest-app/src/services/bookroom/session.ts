// The BookRoom account this client is signed in to: the server origin and the
// token pair issued by `POST /api/v1/auth/login`. Every request to the server
// (the Readest cloud contract under /api, the native /api/v1 API and the
// cross-origin proxies) authenticates with `getValidAccessToken()`.
//
// Both live in localStorage so they survive restarts on every platform and are
// readable synchronously by the many modules that build URLs from the server.

export interface BookRoomUser {
  id: string;
  username: string;
  email?: string;
  isAdmin: boolean;
  createdAt: string;
}

export interface BookRoomSession {
  accessToken: string;
  refreshToken: string;
  /** Epoch ms when the access token expires. */
  expiresAt: number;
  /** Epoch ms when this token pair was stored locally. */
  issuedAt?: number;
  user: BookRoomUser;
}

interface TokenPair {
  accessToken: string;
  refreshToken: string;
  expiresAt: string;
  user: BookRoomUser;
}

const SERVER_KEY = 'bookroom:server';
const SESSION_KEY = 'bookroom:session';
const LAST_ACCOUNT_KEY = 'bookroom:lastAccount';
export const SESSION_CHANGE_EVENT = 'bookroom-session-change';
// Refresh this long before expiry so a request in flight never carries a token
// that lapses on the way.
const REFRESH_MARGIN_MS = 60_000;
// Node/browser timers clamp delays above 2^31 - 1 ms (~24.8 days) to 1ms,
// which would spin-loop refresh requests for long-lived tokens.
const MAX_TIMEOUT_MS = 0x7fffffff;
const AUTH_REQUEST_TIMEOUT_MS = 25_000;
const LOGOUT_REQUEST_TIMEOUT_MS = 2_000;
const MIN_REFRESH_DELAY_MS = 5_000;
const REFRESH_BACKOFF_BASE_MS = 15_000;
const MAX_REFRESH_BACKOFF_MS = 240_000;

export const isLocalHostName = (hostname: string): boolean => {
  const lower = hostname.trim().toLowerCase();
  return lower === 'localhost' || lower === '127.0.0.1' || lower === '[::1]' || lower === '::1';
};

/**
 * True when an address uses unencrypted `http:` for a non-localhost host.
 */
export const isInsecureRemoteHttpUrl = (input: string): boolean => {
  const trimmed = input.trim();
  if (!trimmed) return false;
  try {
    const normalized = normalizeServerUrl(trimmed);
    if (!normalized) return false;
    const parsed = new URL(normalized);
    return parsed.protocol === 'http:' && !isLocalHostName(parsed.hostname);
  } catch {
    return false;
  }
};

export class BookRoomAuthError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

const storage = (): Storage | null => (typeof window === 'undefined' ? null : localStorage);

const accountIdentity = (
  server: string | null,
  userId: string | null | undefined,
): string | null => (server && userId ? `${server}\0${userId}` : null);

const getLastAccountIdentity = (): string | null => storage()?.getItem(LAST_ACCOUNT_KEY) || null;

const setLastAccountIdentity = (identity: string | null) => {
  if (identity) storage()?.setItem(LAST_ACCOUNT_KEY, identity);
  else storage()?.removeItem(LAST_ACCOUNT_KEY);
};

type AccountCleanupHandler = () => void;
const accountCleanupHandlers = new Set<AccountCleanupHandler>();

/**
 * Register a cleanup callback invoked when the user logs out or signs in as a
 * different BookRoom user/server. Keeps low-level session code decoupled from
 * UI stores while guaranteeing cross-account data isolation.
 */
export const onAccountReset = (handler: AccountCleanupHandler): (() => void) => {
  accountCleanupHandlers.add(handler);
  return () => {
    accountCleanupHandlers.delete(handler);
  };
};

const runAccountCleanup = () => {
  for (const handler of accountCleanupHandlers) {
    try {
      handler();
    } catch (error) {
      console.error('BookRoom account cleanup failed:', error);
    }
  }
};

type SessionExpiredHandler = () => void;
const sessionExpiredHandlers = new Set<SessionExpiredHandler>();

/**
 * Register a callback invoked when the active session expires or is rejected
 * by the server (e.g. refresh 401/403). Unlike `onAccountReset`, this keeps
 * `LAST_ACCOUNT_KEY`, cached library metadata, and sync cursors intact so
 * re-signing into the same account resumes incrementally instead of wiping and
 * re-pulling the entire bookshelf; signing into a different account/server
 * still triggers `onAccountReset`.
 */
export const onSessionExpired = (handler: SessionExpiredHandler): (() => void) => {
  sessionExpiredHandlers.add(handler);
  return () => {
    sessionExpiredHandlers.delete(handler);
  };
};

const runSessionExpiredHandlers = () => {
  for (const handler of sessionExpiredHandlers) {
    try {
      handler();
    } catch (error) {
      console.error('BookRoom session-expired handler failed:', error);
    }
  }
};

type PostLoginHandler = (session: BookRoomSession) => void;
const postLoginHandlers = new Set<PostLoginHandler>();

/**
 * Register a callback invoked after a successful primary BookRoom login.
 */
export const onPostLogin = (handler: PostLoginHandler): (() => void) => {
  postLoginHandlers.add(handler);
  return () => {
    postLoginHandlers.delete(handler);
  };
};

const runPostLoginHandlers = (session: BookRoomSession) => {
  for (const handler of postLoginHandlers) {
    try {
      handler(session);
    } catch (error) {
      console.error('BookRoom post-login handler failed:', error);
    }
  }
};

/**
 * `books.example.com`, `https://books.example.com/`, `…/api`, `…/api/v1` all
 * mean the same server: the origin (plus any path prefix) without a trailing
 * slash or the `/api` / `/api/v<N>` suffix the client appends itself.
 */
export const normalizeServerUrl = (input: string): string => {
  let url = input.trim();
  if (!url) return '';
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) {
    if (!/^https?:\/\//i.test(url)) {
      throw new BookRoomAuthError('Invalid server URL', 400);
    }
  } else if (/^(?:javascript|data|vbscript|blob|about|mailto):/i.test(url)) {
    throw new BookRoomAuthError('Invalid server URL', 400);
  } else {
    url = `https://${url}`;
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new BookRoomAuthError('Invalid server URL', 400);
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) {
    throw new BookRoomAuthError('Invalid server URL', 400);
  }
  const path = parsed.pathname.replace(/\/+$/, '').replace(/\/api(?:\/v\d+)?$/i, '');
  return `${parsed.origin}${path}`;
};

/** The configured server, or null before the first sign-in on a native build. */
export const getServerUrl = (): string | null => storage()?.getItem(SERVER_KEY) || null;

export const setServerUrl = (url: string) => {
  storage()?.setItem(SERVER_KEY, normalizeServerUrl(url));
};

const isValidSessionShape = (value: unknown): value is BookRoomSession => {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<BookRoomSession>;
  if (typeof candidate.accessToken !== 'string' || !candidate.accessToken) return false;
  if (typeof candidate.refreshToken !== 'string' || !candidate.refreshToken) return false;
  if (
    candidate.expiresAt !== undefined &&
    candidate.expiresAt !== null &&
    typeof candidate.expiresAt !== 'number'
  ) {
    return false;
  }
  const user = candidate.user as Partial<BookRoomUser> | undefined;
  return Boolean(user && typeof user === 'object' && typeof user.id === 'string' && user.id);
};

export const getSession = (): BookRoomSession | null => {
  const raw = storage()?.getItem(SESSION_KEY);
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isValidSessionShape(parsed)) {
      console.warn('Invalid BookRoom session shape in storage; clearing.');
      storage()?.removeItem(SESSION_KEY);
      return null;
    }
    return parsed;
  } catch {
    console.warn('Corrupted BookRoom session in storage; clearing.');
    storage()?.removeItem(SESSION_KEY);
    return null;
  }
};

const notify = () => {
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(SESSION_CHANGE_EVENT));
};

let refreshTimer: ReturnType<typeof setTimeout> | undefined;
let refreshFailureCount = 0;
let refreshBackoffUntil = 0;
// Monotonic generation bumped on login/logout/session clear/cross-tab change so
// an in-flight refresh or login can never resurrect a logged-out or superseded session.
let sessionGeneration = 0;

const isDocumentHidden = (): boolean =>
  typeof document !== 'undefined' && document.visibilityState === 'hidden';

// Keep the stored access token current while the app runs: proxied URLs (OPDS
// covers in <img>, catalog fetches) embed it synchronously via
// `getCurrentAccessToken()`, so nothing else would refresh it in time.
const scheduleRefresh = (session: BookRoomSession | null, overrideDelayMs?: number) => {
  clearTimeout(refreshTimer);
  refreshTimer = undefined;
  if (!session || typeof window === 'undefined') return;
  if (!Number.isFinite(session.expiresAt)) return;
  const runScheduledRefresh = () => {
    if (isDocumentHidden()) {
      // Defer proactive background rotation until foreground resume so mobile
      // WebViews do not rotate a single-use refresh token right before the OS
      // suspends the process and drops the HTTP 200 response.
      return;
    }
    const latest = getSession();
    if (latest) void refresh(latest);
  };
  if (overrideDelayMs !== undefined) {
    const delay = Math.min(MAX_TIMEOUT_MS, Math.max(MIN_REFRESH_DELAY_MS, overrideDelayMs));
    refreshTimer = setTimeout(runScheduledRefresh, delay);
    return;
  }
  const margin = effectiveRefreshMargin(session);
  const remaining = session.expiresAt - Date.now() - margin;
  if (remaining > MAX_TIMEOUT_MS) {
    refreshTimer = setTimeout(() => scheduleRefresh(getSession()), MAX_TIMEOUT_MS);
    return;
  }
  // Never spin at 0ms for short-TTL or just-expired sessions.
  const delay = remaining > 0 ? remaining : MIN_REFRESH_DELAY_MS;
  refreshTimer = setTimeout(runScheduledRefresh, delay);
};

const saveSession = (session: BookRoomSession | null, notifyChange = true) => {
  if (session) {
    refreshFailureCount = 0;
    refreshBackoffUntil = 0;
    storage()?.setItem(SESSION_KEY, JSON.stringify(session));
  } else {
    refreshFailureCount = 0;
    refreshBackoffUntil = 0;
    sessionGeneration += 1;
    refreshing = null;
    storage()?.removeItem(SESSION_KEY);
  }
  scheduleRefresh(session);
  if (notifyChange) notify();
};

const isSameAccountSession = (
  candidate: BookRoomSession | null,
  candidateServer: string | null,
  expectedServer: string,
  expectedUserId: string | undefined,
): candidate is BookRoomSession =>
  Boolean(
    candidate &&
      candidateServer === expectedServer &&
      expectedUserId &&
      candidate.user?.id === expectedUserId,
  );

let activeAccountIdentity: string | null =
  accountIdentity(getServerUrl(), getSession()?.user?.id) ?? getLastAccountIdentity();

const toSession = (pair: TokenPair): BookRoomSession => ({
  accessToken: pair.accessToken,
  refreshToken: pair.refreshToken,
  expiresAt: Date.parse(pair.expiresAt),
  issuedAt: Date.now(),
  user: pair.user,
});

const effectiveRefreshMargin = (session: BookRoomSession): number => {
  if (typeof session.issuedAt === 'number' && Number.isFinite(session.issuedAt)) {
    const ttl = session.expiresAt - session.issuedAt;
    if (ttl > 0) {
      return Math.min(REFRESH_MARGIN_MS, Math.floor(ttl / 4));
    }
  }
  return REFRESH_MARGIN_MS;
};

const isSessionFresh = (session: BookRoomSession): boolean =>
  Number.isFinite(session.expiresAt) &&
  session.expiresAt - Date.now() > effectiveRefreshMargin(session);

const authRequest = async (
  server: string,
  path: string,
  body: unknown,
  timeoutMs = AUTH_REQUEST_TIMEOUT_MS,
): Promise<Response> => {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    const err = new Error('Authentication request timed out');
    err.name = 'TimeoutError';
    controller.abort(err);
  }, timeoutMs);
  try {
    const response = await fetch(`${server}/api/v1/auth/${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!response.ok) {
      const problem = (await response.json().catch(() => null)) as { detail?: string } | null;
      throw new BookRoomAuthError(problem?.detail || response.statusText, response.status);
    }
    return response;
  } finally {
    clearTimeout(timer);
  }
};

export const login = async (
  serverInput: string,
  username: string,
  password: string,
): Promise<BookRoomSession> => {
  const server = normalizeServerUrl(serverInput);
  if (!server) throw new BookRoomAuthError('Invalid server URL', 400);
  if (isInsecureRemoteHttpUrl(server)) {
    console.warn(`BookRoom login over unencrypted remote HTTP (${server})`);
  }
  const startGen = sessionGeneration;
  const previousIdentity =
    accountIdentity(getServerUrl(), getSession()?.user?.id) ?? getLastAccountIdentity();
  const response = await authRequest(server, 'login', { username, password });
  const pair = (await response.json()) as TokenPair;
  if (startGen !== sessionGeneration) {
    throw new BookRoomAuthError('Session state changed during login', 409);
  }
  const session = toSession(pair);
  if (!isValidSessionShape(session) || !Number.isFinite(session.expiresAt)) {
    throw new BookRoomAuthError('Invalid session payload returned by server', 502);
  }
  const nextIdentity = accountIdentity(server, session.user?.id);
  if (previousIdentity && nextIdentity && previousIdentity !== nextIdentity) {
    runAccountCleanup();
  }
  sessionGeneration += 1;
  refreshing = null;
  storage()?.setItem(SERVER_KEY, server);
  setLastAccountIdentity(nextIdentity);
  activeAccountIdentity = nextIdentity;
  saveSession(session);
  runPostLoginHandlers(session);
  return session;
};

const REFRESH_LOCK_NAME = 'bookroom-auth-refresh';
const REFRESH_LEASE_KEY = 'bookroom:refreshLease';
const REFRESH_LEASE_TTL_MS = 5_000;
const REFRESH_FALLBACK_POLL_MS = 50;
const REFRESH_FALLBACK_MAX_WAIT_MS = 3_000;
const GLOBAL_REFRESH_LOCK_KEY = Symbol.for('bookroom.auth.refreshLockQueue');
const TAB_INSTANCE_ID =
  typeof globalThis.crypto?.randomUUID === 'function'
    ? globalThis.crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

type RefreshLockHost = typeof globalThis & {
  [GLOBAL_REFRESH_LOCK_KEY]?: Promise<void>;
};

const withInProcessRefreshLock = <T>(fn: () => Promise<T>): Promise<T> => {
  const host = globalThis as RefreshLockHost;
  const prev = host[GLOBAL_REFRESH_LOCK_KEY];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prev ? prev.catch(() => {}).then(() => gate) : gate;
  host[GLOBAL_REFRESH_LOCK_KEY] = tail;

  const invoke = (): Promise<T> => {
    let result: Promise<T>;
    try {
      result = fn();
    } catch (err) {
      release();
      if (host[GLOBAL_REFRESH_LOCK_KEY] === tail) {
        delete host[GLOBAL_REFRESH_LOCK_KEY];
      }
      return Promise.reject(err);
    }
    return result.finally(() => {
      release();
      if (host[GLOBAL_REFRESH_LOCK_KEY] === tail) {
        delete host[GLOBAL_REFRESH_LOCK_KEY];
      }
    });
  };

  if (!prev) {
    return invoke();
  }
  return prev.catch(() => {}).then(invoke);
};

const readForeignRefreshLease = (): number | null => {
  const raw = storage()?.getItem(REFRESH_LEASE_KEY);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { owner?: string; expiresAt?: number };
    if (
      parsed &&
      parsed.owner !== TAB_INSTANCE_ID &&
      typeof parsed.expiresAt === 'number' &&
      parsed.expiresAt > Date.now()
    ) {
      return parsed.expiresAt;
    }
  } catch {}
  return null;
};

const withCrossTabRefreshLock = <T>(
  expectedRefreshToken: string,
  fn: () => Promise<T>,
): Promise<T> => {
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
  if (locks && typeof locks.request === 'function') {
    return withInProcessRefreshLock(() => locks.request(REFRESH_LOCK_NAME, fn) as Promise<T>);
  }
  // Fallback when Web Locks API is unavailable: serialize in-process and wait
  // briefly if another tab holds a live localStorage lease.
  return withInProcessRefreshLock(() => {
    const foreignUntil = readForeignRefreshLease();
    if (foreignUntil === null) {
      try {
        storage()?.setItem(
          REFRESH_LEASE_KEY,
          JSON.stringify({ owner: TAB_INSTANCE_ID, expiresAt: Date.now() + REFRESH_LEASE_TTL_MS }),
        );
      } catch {}
      return fn().finally(() => {
        try {
          const raw = storage()?.getItem(REFRESH_LEASE_KEY);
          if (raw && raw.includes(TAB_INSTANCE_ID)) {
            storage()?.removeItem(REFRESH_LEASE_KEY);
          }
        } catch {}
      });
    }
    return (async () => {
      const deadline = Math.min(foreignUntil, Date.now() + REFRESH_FALLBACK_MAX_WAIT_MS);
      while (Date.now() < deadline) {
        const latest = getSession();
        if (!latest || latest.refreshToken !== expectedRefreshToken) {
          break;
        }
        if (readForeignRefreshLease() === null) {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, REFRESH_FALLBACK_POLL_MS));
      }
      try {
        storage()?.setItem(
          REFRESH_LEASE_KEY,
          JSON.stringify({ owner: TAB_INSTANCE_ID, expiresAt: Date.now() + REFRESH_LEASE_TTL_MS }),
        );
      } catch {}
      try {
        return await fn();
      } finally {
        try {
          const raw = storage()?.getItem(REFRESH_LEASE_KEY);
          if (raw && raw.includes(TAB_INSTANCE_ID)) {
            storage()?.removeItem(REFRESH_LEASE_KEY);
          }
        } catch {}
      }
    })();
  });
};

let refreshing: Promise<BookRoomSession | null> | null = null;

const refresh = (current: BookRoomSession): Promise<BookRoomSession | null> => {
  const server = getServerUrl();
  if (!server) return Promise.resolve(null);
  const storedBefore = getSession();
  if (storedBefore && storedBefore.refreshToken !== current.refreshToken) {
    return Promise.resolve(storedBefore);
  }
  if (refreshing) return refreshing;
  const gen = sessionGeneration;
  const inFlight = withCrossTabRefreshLock(current.refreshToken, () => {
    const latestServer = getServerUrl();
    // Re-read persisted session inside the lock: if another tab rotated the
    // single-use refresh token while we waited (even if its storage event
    // already bumped `sessionGeneration`), adopt it without presenting the
    // consumed token again (which would trigger server family revocation).
    const latest = getSession();
    if (gen !== sessionGeneration) {
      if (
        latestServer &&
        isSameAccountSession(latest, latestServer, server, current.user?.id) &&
        latest.refreshToken !== current.refreshToken
      ) {
        scheduleRefresh(latest);
        return Promise.resolve(latest);
      }
      return Promise.resolve(null);
    }
    if (!latestServer || !latest) return Promise.resolve(null);
    if (latest.refreshToken !== current.refreshToken) {
      if (isSameAccountSession(latest, latestServer, server, current.user?.id)) {
        scheduleRefresh(latest);
        return Promise.resolve(latest);
      }
      return Promise.resolve(null);
    }
    const { refreshToken } = latest;
    return authRequest(latestServer, 'refresh', { refreshToken })
      .then(async (response) => {
        const session = toSession((await response.json()) as TokenPair);
        if (gen !== sessionGeneration) {
          const stored = getSession();
          const storedServer = getServerUrl();
          if (
            isSameAccountSession(stored, storedServer, latestServer, current.user?.id) &&
            stored.refreshToken !== latest.refreshToken
          ) {
            scheduleRefresh(stored);
            return stored;
          }
          return null;
        }
        if (!isValidSessionShape(session) || !Number.isFinite(session.expiresAt)) {
          return null;
        }
        saveSession(session);
        return session;
      })
      .catch((error: unknown) => {
        const stored = getSession();
        const storedServer = getServerUrl();
        if (gen !== sessionGeneration) {
          if (
            isSameAccountSession(stored, storedServer, latestServer, current.user?.id) &&
            stored.refreshToken !== latest.refreshToken
          ) {
            scheduleRefresh(stored);
            return stored;
          }
          return null;
        }
        // Refresh tokens are single-use: a 401 after another tab already rotated
        // this one just means that tab's pair is the current one.
        if (
          isSameAccountSession(stored, storedServer, latestServer, current.user?.id) &&
          stored.refreshToken !== latest.refreshToken
        ) {
          scheduleRefresh(stored);
          return stored;
        }
        // A rejected refresh token is final: the session was revoked or expired.
        // Keep LAST_ACCOUNT_KEY and local library/cursors so re-signing into the
        // same account resumes incrementally; switching accounts still runs full
        // cleanup in login().
        if (error instanceof BookRoomAuthError && (error.status === 401 || error.status === 403)) {
          saveSession(null, false);
          runSessionExpiredHandlers();
          notify();
          return null;
        }
        // On transient/network failure keep storage intact and schedule exponential backoff,
        // but never return an already-expired access token as valid.
        refreshFailureCount += 1;
        const backoffMs = Math.min(
          MAX_REFRESH_BACKOFF_MS,
          REFRESH_BACKOFF_BASE_MS * 2 ** Math.min(refreshFailureCount - 1, 4),
        );
        refreshBackoffUntil = Date.now() + backoffMs;
        if (stored) {
          scheduleRefresh(stored, backoffMs);
          if (Number.isFinite(stored.expiresAt) && stored.expiresAt > Date.now()) {
            return stored;
          }
        }
        return null;
      });
  }).finally(() => {
    if (refreshing === inFlight) refreshing = null;
  });
  refreshing = inFlight;
  return inFlight;
};

/** A non-expired access token, refreshing it first when it is about to lapse. */
export const getValidAccessToken = async (): Promise<string | null> => {
  const session = getSession();
  if (!session) return null;
  if (isSessionFresh(session)) {
    return session.accessToken;
  }
  // Honor active post-failure backoff while the existing access token is still
  // valid so callers do not hammer /auth/refresh back-to-back after a timeout.
  if (
    refreshBackoffUntil > Date.now() &&
    Number.isFinite(session.expiresAt) &&
    session.expiresAt > Date.now() + 2_000
  ) {
    return session.accessToken;
  }
  return (await refresh(session))?.accessToken ?? null;
};

/**
 * The stored access token without refreshing, for URLs that must be built
 * synchronously; `scheduleRefresh` keeps it from lapsing while the app runs.
 */
export const getCurrentAccessToken = (): string | null => getSession()?.accessToken ?? null;

/**
 * Refreshes the session after a 401, reusing an already-rotated fresh session
 * when `failedAccessToken` no longer matches the stored token.
 */
export const refreshSession = async (failedAccessToken?: string): Promise<boolean> => {
  const session = getSession();
  if (!session) return false;
  if (
    failedAccessToken !== undefined &&
    session.accessToken !== failedAccessToken &&
    (isSessionFresh(session) ||
      (typeof session.issuedAt === 'number' && Date.now() - session.issuedAt < 5_000))
  ) {
    return true;
  }
  return !!(await refresh(session));
};

export const logout = async () => {
  const session = getSession();
  const server = getServerUrl();
  sessionGeneration += 1;
  refreshFailureCount = 0;
  refreshing = null;
  saveSession(null, false);
  setLastAccountIdentity(null);
  activeAccountIdentity = null;
  runAccountCleanup();
  notify();
  if (session && server) {
    await authRequest(
      server,
      'logout',
      { refreshToken: session.refreshToken },
      LOGOUT_REQUEST_TIMEOUT_MS,
    ).catch(() => {});
  }
};

export const changePassword = async (currentPassword: string, newPassword: string) => {
  const server = getServerUrl();
  const token = await getValidAccessToken();
  if (!server || !token) throw new BookRoomAuthError('Not authenticated', 401);
  const sendChange = async (bearer: string) => {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      const err = new Error('Change password request timed out');
      err.name = 'TimeoutError';
      controller.abort(err);
    }, AUTH_REQUEST_TIMEOUT_MS);
    try {
      return await fetch(`${server}/api/v1/me/password`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bearer}` },
        body: JSON.stringify({ currentPassword, newPassword }),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  };
  let response = await sendChange(token);
  if (response.status === 401 && (await refreshSession(token))) {
    const nextToken = await getValidAccessToken();
    if (nextToken && nextToken !== token) {
      response = await sendChange(nextToken);
    }
  }
  if (!response.ok) {
    const problem = (await response.json().catch(() => null)) as { detail?: string } | null;
    throw new BookRoomAuthError(problem?.detail || response.statusText, response.status);
  }
};

if (typeof window !== 'undefined') {
  window.addEventListener('storage', (event: StorageEvent) => {
    if (event.key === null || event.key === SESSION_KEY || event.key === SERVER_KEY) {
      sessionGeneration += 1;
      refreshFailureCount = 0;
      refreshBackoffUntil = 0;
      refreshing = null;
      const nextSession = getSession();
      const nextIdentity = accountIdentity(getServerUrl(), nextSession?.user?.id);
      if (activeAccountIdentity && activeAccountIdentity !== nextIdentity) {
        activeAccountIdentity = nextIdentity;
        runAccountCleanup();
      } else {
        activeAccountIdentity = nextIdentity;
      }
      scheduleRefresh(nextSession);
    }
  });

  const resumeScheduledRefresh = () => {
    if (isDocumentHidden()) return;
    const current = getSession();
    if (!current) return;
    if (!isSessionFresh(current)) {
      if (refreshBackoffUntil <= Date.now()) {
        void refresh(current);
      } else {
        scheduleRefresh(current, Math.max(MIN_REFRESH_DELAY_MS, refreshBackoffUntil - Date.now()));
      }
    } else {
      scheduleRefresh(current);
    }
  };

  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', resumeScheduledRefresh);
  }
  window.addEventListener('online', () => {
    refreshBackoffUntil = 0;
    resumeScheduledRefresh();
  });
}

scheduleRefresh(getSession());
