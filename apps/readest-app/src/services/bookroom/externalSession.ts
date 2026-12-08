import { mintDelegatedSearchToken } from '@/services/bookroom/api';
import { BookRoomAuthError } from '@/services/bookroom/session';
import { ExternalSourceError, sendExternalRawRequest } from '@/services/bookroom/externalTransport';
import { resolveSearchSourceAuthMode, type SearchSource } from '@/types/searchSource';

export interface ExternalBookRoomSession {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  issuedAt?: number;
}

interface TokenPairResponse {
  accessToken: string;
  refreshToken: string;
  expiresAt: string;
}

const EXT_SESSION_PREFIX = 'bookroom:extSession:';
const EXT_AUTH_LOCK_PREFIX = 'bookroom:extAuth:';
const REFRESH_MARGIN_MS = 60_000;

const inFlightAuthBySource = new Map<string, Promise<ExternalBookRoomSession | null>>();
const generationBySource = new Map<string, number>();

const withCrossTabAuthLock = async <T>(sourceId: string, task: () => Promise<T>): Promise<T> => {
  const locks = globalThis.navigator?.locks;
  if (!locks || typeof locks.request !== 'function') {
    return task();
  }
  return (await locks.request(`${EXT_AUTH_LOCK_PREFIX}${sourceId}`, () => task())) as T;
};

const storage = (): Storage | null => {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null;
  } catch {
    return null;
  }
};

const sessionKey = (sourceId: string): string => `${EXT_SESSION_PREFIX}${sourceId}`;

const getGeneration = (sourceId: string): number => generationBySource.get(sourceId) ?? 0;

const bumpGeneration = (sourceId: string): number => {
  const next = getGeneration(sourceId) + 1;
  generationBySource.set(sourceId, next);
  return next;
};

export const isAnonymousSearchSource = (
  source: Pick<
    SearchSource,
    'authMode' | 'anonymous' | 'apiToken' | 'username' | 'password' | 'recommendedId'
  >,
): boolean => resolveSearchSourceAuthMode(source) === 'public';

export const getExternalSession = (sourceId: string): ExternalBookRoomSession | null => {
  const key = sessionKey(sourceId);
  const raw = storage()?.getItem(key);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<ExternalBookRoomSession>;
    if (!parsed.accessToken || typeof parsed.expiresAt !== 'number') return null;
    return {
      accessToken: parsed.accessToken,
      refreshToken: parsed.refreshToken ?? '',
      expiresAt: parsed.expiresAt,
      ...(typeof parsed.issuedAt === 'number' ? { issuedAt: parsed.issuedAt } : {}),
    };
  } catch {
    console.warn(`Corrupted external BookRoom session in storage for ${sourceId}; clearing.`);
    storage()?.removeItem(key);
    return null;
  }
};

const saveExternalSession = (sourceId: string, session: ExternalBookRoomSession | null): void => {
  const store = storage();
  if (!store) return;
  if (session) {
    store.setItem(sessionKey(sourceId), JSON.stringify(session));
  } else {
    store.removeItem(sessionKey(sourceId));
  }
};

const toExternalSession = (
  pair: TokenPairResponse,
  serverDateHeader?: string | null,
): ExternalBookRoomSession => {
  const now = Date.now();
  const parsedExpiry = Date.parse(pair.expiresAt);
  let expiresAt = Number.isFinite(parsedExpiry) ? parsedExpiry : now + 3600_000;
  if (Number.isFinite(parsedExpiry) && serverDateHeader) {
    const serverNow = Date.parse(serverDateHeader);
    if (Number.isFinite(serverNow)) {
      expiresAt = now + (parsedExpiry - serverNow);
    }
  }
  return {
    accessToken: pair.accessToken,
    refreshToken: pair.refreshToken ?? '',
    expiresAt,
    issuedAt: now,
  };
};

const postExternalAuth = async (
  source: SearchSource,
  path: '/api/v1/auth/login' | '/api/v1/auth/refresh',
  body: unknown,
): Promise<ExternalBookRoomSession> => {
  const { response } = await sendExternalRawRequest(source, path, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body,
  });
  if (!response.ok) {
    const problem = (await response.json().catch(() => null)) as { detail?: string } | null;
    throw new ExternalSourceError(
      problem?.detail || response.statusText || `Auth failed (${response.status})`,
      response.status,
      true,
    );
  }
  const pair = (await response.json()) as TokenPairResponse;
  return toExternalSession(pair, response.headers.get('date'));
};

/**
 * Clear stored tokens and invalidate any in-flight refresh for one external source.
 * Never touches main BookRoom `bookroom:session`.
 */
export const clearSearchSourceSession = (sourceId: string): void => {
  bumpGeneration(sourceId);
  inFlightAuthBySource.delete(sourceId);
  saveExternalSession(sourceId, null);
};

/**
 * Clear all external search source sessions (e.g. on main BookRoom logout or account switch).
 */
export const clearAllSearchSourceSessions = (): void => {
  for (const sourceId of [...generationBySource.keys(), ...inFlightAuthBySource.keys()]) {
    bumpGeneration(sourceId);
  }
  inFlightAuthBySource.clear();
  const store = storage();
  if (!store) return;
  try {
    const toRemove: string[] = [];
    for (let i = 0; i < store.length; i++) {
      const k = store.key(i);
      if (k && k.startsWith(EXT_SESSION_PREFIX)) {
        toRemove.push(k);
      }
    }
    for (const k of toRemove) {
      store.removeItem(k);
    }
  } catch {
    /* ignore */
  }
};

const effectiveRefreshMargin = (session: ExternalBookRoomSession): number => {
  if (typeof session.issuedAt === 'number' && Number.isFinite(session.issuedAt)) {
    const ttl = session.expiresAt - session.issuedAt;
    if (ttl > 0) {
      return Math.min(REFRESH_MARGIN_MS, Math.floor(ttl / 4));
    }
  }
  return REFRESH_MARGIN_MS;
};

const isSessionFresh = (session: ExternalBookRoomSession): boolean =>
  Number.isFinite(session.expiresAt) &&
  session.expiresAt - Date.now() > effectiveRefreshMargin(session);

const isRecentlyIssued = (session: ExternalBookRoomSession): boolean =>
  typeof session.issuedAt === 'number' && Date.now() - session.issuedAt < 5_000;

const isReusableRotatedSession = (
  session: ExternalBookRoomSession | null,
  failedToken: string | undefined,
): boolean => {
  if (!session || failedToken === undefined || session.accessToken === failedToken) {
    return false;
  }
  return isSessionFresh(session) || isRecentlyIssued(session);
};

/**
 * Checks whether `stored` was rotated or written by another tab/context relative to the
 * session snapshot we started with, so we reuse it rather than clobbering `localStorage`.
 */
const isReusablePeerSession = (
  stored: ExternalBookRoomSession | null,
  attemptedAccessToken: string | undefined,
  attemptedRefreshToken: string | undefined,
  failedToken: string | undefined,
): boolean => {
  if (!stored) return false;
  if (failedToken !== undefined && stored.accessToken === failedToken) {
    return false;
  }
  const refreshRotated =
    Boolean(attemptedRefreshToken) &&
    Boolean(stored.refreshToken) &&
    stored.refreshToken !== attemptedRefreshToken;
  const accessRotated =
    attemptedAccessToken !== undefined
      ? stored.accessToken !== attemptedAccessToken
      : failedToken !== undefined
        ? stored.accessToken !== failedToken
        : true;
  if (!refreshRotated && !accessRotated) {
    return false;
  }
  return refreshRotated || isSessionFresh(stored) || isRecentlyIssued(stored);
};

/**
 * CAS delete guard: only removes the stored session if `localStorage` still holds the exact
 * failed token pair we attempted, never wiping a session freshly rotated by another tab.
 */
const clearExternalSessionIfUnchanged = (
  sourceId: string,
  expectedAccessToken: string | undefined,
  expectedRefreshToken: string | undefined,
): void => {
  const current = getExternalSession(sourceId);
  if (!current) return;
  if (expectedAccessToken === undefined && expectedRefreshToken === undefined) {
    return;
  }
  if (expectedAccessToken !== undefined && current.accessToken !== expectedAccessToken) {
    return;
  }
  if (expectedRefreshToken !== undefined && current.refreshToken !== expectedRefreshToken) {
    return;
  }
  saveExternalSession(sourceId, null);
};

const recoverRotatedOrClearUnchanged = (
  sourceId: string,
  attemptedAccessToken: string | undefined,
  attemptedRefreshToken: string | undefined,
  failedToken: string | undefined,
  shouldClear: boolean,
): ExternalBookRoomSession | null => {
  const stored = getExternalSession(sourceId);
  if (
    stored &&
    isReusablePeerSession(stored, attemptedAccessToken, attemptedRefreshToken, failedToken)
  ) {
    return stored;
  }
  if (shouldClear) {
    clearExternalSessionIfUnchanged(sourceId, attemptedAccessToken, attemptedRefreshToken);
  }
  return null;
};

const isAuthRejection = (err: unknown): boolean =>
  err instanceof ExternalSourceError && (err.status === 401 || err.status === 403);

const isInvalidRefreshError = (err: unknown): boolean =>
  err instanceof ExternalSourceError &&
  (err.status === 400 || err.status === 401 || err.status === 403 || err.status === 422);

const mintDelegatedExternalSession = async (
  source: SearchSource,
): Promise<ExternalBookRoomSession> => {
  const targetId = source.recommendedId?.trim() || source.id;
  try {
    const minted = await mintDelegatedSearchToken(targetId);
    const now = Date.now();
    const parsedExpiry = Date.parse(minted.expiresAt);
    return {
      accessToken: minted.accessToken,
      refreshToken: '',
      expiresAt: Number.isFinite(parsedExpiry) ? parsedExpiry : now + 300_000,
      issuedAt: now,
    };
  } catch (err) {
    if (err instanceof BookRoomAuthError) {
      throw new ExternalSourceError(err.message, err.status, false);
    }
    throw err;
  }
};

const runSingleFlightAuth = (
  source: SearchSource,
  failedToken?: string,
): Promise<ExternalBookRoomSession | null> => {
  const authMode = resolveSearchSourceAuthMode(source);
  if (authMode === 'public') {
    return Promise.resolve(null);
  }
  if (authMode === 'token') {
    const staticToken = source.apiToken?.trim();
    if (!staticToken) return Promise.resolve(null);
    return Promise.resolve({
      accessToken: staticToken,
      refreshToken: '',
      expiresAt: Number.POSITIVE_INFINITY,
    });
  }

  const current = getExternalSession(source.id);
  // If another concurrent request already rotated the token while we waited,
  // reuse the fresh token directly instead of invalidating the single-use refreshToken.
  if (current && isReusableRotatedSession(current, failedToken)) {
    return Promise.resolve(current);
  }

  const existingInFlight = inFlightAuthBySource.get(source.id);
  if (existingInFlight) {
    return existingInFlight;
  }

  const gen = getGeneration(source.id);
  const preLockAccessToken = current?.accessToken;
  const preLockRefreshToken = current?.refreshToken;
  const work = withCrossTabAuthLock(
    source.id,
    async (): Promise<ExternalBookRoomSession | null> => {
      if (gen !== getGeneration(source.id)) return null;

      // Re-check inside the cross-tab Web Lock: if another tab rotated the session while we
      // waited, reuse its fresh/newly issued token instead of invalidating a single-use RT.
      const latest = getExternalSession(source.id);
      if (
        latest &&
        ((failedToken === undefined && isSessionFresh(latest)) ||
          isReusablePeerSession(latest, preLockAccessToken, preLockRefreshToken, failedToken))
      ) {
        return latest;
      }

      const attemptedAccessToken = latest?.accessToken;
      const attemptedRefreshToken = latest?.refreshToken;

      if (authMode === 'delegated') {
        try {
          const delegated = await mintDelegatedExternalSession(source);
          if (gen !== getGeneration(source.id)) return null;
          saveExternalSession(source.id, delegated);
          return delegated;
        } catch (err) {
          if (gen !== getGeneration(source.id)) return null;
          const peer = recoverRotatedOrClearUnchanged(
            source.id,
            attemptedAccessToken,
            attemptedRefreshToken,
            failedToken,
            isAuthRejection(err),
          );
          if (peer) return peer;
          throw err;
        }
      }

      // 1. Try single-use refreshToken if we have one.
      if (attemptedRefreshToken) {
        try {
          const refreshed = await postExternalAuth(source, '/api/v1/auth/refresh', {
            refreshToken: attemptedRefreshToken,
          });
          if (gen !== getGeneration(source.id)) return null;
          saveExternalSession(source.id, refreshed);
          return refreshed;
        } catch (err) {
          if (gen !== getGeneration(source.id)) return null;
          if (!isInvalidRefreshError(err)) {
            throw err;
          }
          const peer = recoverRotatedOrClearUnchanged(
            source.id,
            attemptedAccessToken,
            attemptedRefreshToken,
            failedToken,
            true,
          );
          if (peer) return peer;
        }
      }

      // 2. Re-login using configured username/password.
      if (!source.username?.trim() || !source.password) {
        return recoverRotatedOrClearUnchanged(
          source.id,
          attemptedAccessToken,
          attemptedRefreshToken,
          failedToken,
          true,
        );
      }
      try {
        const loggedIn = await postExternalAuth(source, '/api/v1/auth/login', {
          username: source.username.trim(),
          password: source.password,
        });
        if (gen !== getGeneration(source.id)) return null;
        saveExternalSession(source.id, loggedIn);
        return loggedIn;
      } catch (err) {
        if (gen !== getGeneration(source.id)) return null;
        const peer = recoverRotatedOrClearUnchanged(
          source.id,
          attemptedAccessToken,
          attemptedRefreshToken,
          failedToken,
          isAuthRejection(err),
        );
        if (peer) return peer;
        throw err;
      }
    },
  ).finally(() => {
    if (inFlightAuthBySource.get(source.id) === work) {
      inFlightAuthBySource.delete(source.id);
    }
  });

  inFlightAuthBySource.set(source.id, work);
  return work;
};

/**
 * Get a valid Bearer token for an external SearchSource, or null for anonymous public sources.
 * Supports `public`, static `token`, `account` (login/refresh), and `delegated` (primary SRV mint).
 */
export async function getValidExternalAccessToken(source: SearchSource): Promise<string | null> {
  const authMode = resolveSearchSourceAuthMode(source);
  if (authMode === 'public') return null;
  if (authMode === 'token') return source.apiToken?.trim() || null;
  const current = getExternalSession(source.id);
  if (current && isSessionFresh(current)) {
    return current.accessToken;
  }
  const next = await runSingleFlightAuth(source);
  return next?.accessToken ?? null;
}

/**
 * Handle an HTTP 401 from an external source using single-flight refresh/relogin/re-mint
 * and `usedToken !== currentToken` reuse check to prevent concurrent refresh storms.
 */
export async function refreshExternalTokenOn401(
  source: SearchSource,
  usedToken: string | null,
): Promise<string | null> {
  const authMode = resolveSearchSourceAuthMode(source);
  if (authMode === 'public' || authMode === 'token') return null;
  const current = getExternalSession(source.id);
  if (current && isReusableRotatedSession(current, usedToken ?? undefined)) {
    return current.accessToken;
  }
  const next = await runSingleFlightAuth(source, usedToken ?? undefined);
  return next?.accessToken ?? null;
}

/**
 * Explicitly verify credentials for a SearchSource by logging in, validating
 * static token presence, or minting a delegated search token (used by "Test Connection").
 */
export async function authenticateExternalSource(
  source: SearchSource,
): Promise<ExternalBookRoomSession | null> {
  const authMode = resolveSearchSourceAuthMode(source);
  if (authMode === 'public') return null;
  if (authMode === 'token') {
    const token = source.apiToken?.trim();
    if (!token) {
      throw new ExternalSourceError('Access token is required', 401, true);
    }
    return {
      accessToken: token,
      refreshToken: '',
      expiresAt: Number.POSITIVE_INFINITY,
    };
  }
  clearSearchSourceSession(source.id);
  return runSingleFlightAuth(source);
}

export const __resetExternalSessionsForTests = (): void => {
  clearAllSearchSourceSessions();
  generationBySource.clear();
};
