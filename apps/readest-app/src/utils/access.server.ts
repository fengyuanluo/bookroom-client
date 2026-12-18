// Server-only BookRoom token verification shared by Next.js middleware and
// server API routes (e.g. /api/notion/[...path]). Uses only Web Fetch APIs so
// it runs cleanly in both Edge middleware and Node route handlers without
// touching client-side localStorage.

export interface BookRoomVerifiedUser {
  id: string;
  username?: string;
  email?: string;
  isAdmin?: boolean;
}

export interface VerifyTokenOptions {
  serverUrl?: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

const TOKEN_CACHE_TTL_MS = 10_000;
const NEGATIVE_CACHE_TTL_MS = 2_000;
const VERIFY_TIMEOUT_MS = 3_000;
const MAX_CACHE_ENTRIES = 4096;

interface CacheEntry {
  user: BookRoomVerifiedUser | null;
  expiresAt: number;
}

const tokenCache = new Map<string, CacheEntry>();
const inFlightVerifications = new Map<string, Promise<BookRoomVerifiedUser | null>>();

export function clearTokenVerificationCache(): void {
  tokenCache.clear();
  inFlightVerifications.clear();
}

function resolveServerUrl(explicit?: string): string {
  const raw = (explicit ?? process.env['BOOKROOM_SERVER_URL'] ?? 'http://127.0.0.1:8080').trim();
  return raw.replace(/\/+$/, '');
}

function makeTokenCacheKey(baseUrl: string, token: string): string {
  return `${baseUrl}\0${token}`;
}

function pruneCacheIfNeeded(nowMs: number): void {
  if (tokenCache.size < MAX_CACHE_ENTRIES) return;
  for (const [key, entry] of tokenCache.entries()) {
    if (entry.expiresAt <= nowMs) {
      tokenCache.delete(key);
    }
  }
  while (tokenCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = tokenCache.keys().next().value;
    if (oldestKey === undefined) break;
    tokenCache.delete(oldestKey);
  }
}

/**
 * Verifies a BookRoom access JWT against `${BOOKROOM_SERVER_URL}/api/v1/me`
 * with a 10-second positive in-memory cache (scoped by serverUrl), 2-second
 * negative cache on 401/403, 3-second request timeout, and in-flight deduplication.
 */
export async function verifyBookRoomToken(
  token: string | null | undefined,
  options: VerifyTokenOptions = {},
): Promise<BookRoomVerifiedUser | null> {
  const trimmed = token?.trim() ?? '';
  if (!trimmed) return null;

  const baseUrl = resolveServerUrl(options.serverUrl);
  const cacheKey = makeTokenCacheKey(baseUrl, trimmed);
  const now = options.now ?? Date.now;
  const nowMs = now();
  const cached = tokenCache.get(cacheKey);
  if (cached) {
    if (cached.expiresAt > nowMs) {
      return cached.user;
    }
    tokenCache.delete(cacheKey);
  }

  const existing = inFlightVerifications.get(cacheKey);
  if (existing) {
    return existing;
  }

  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  let promise!: Promise<BookRoomVerifiedUser | null>;
  promise = (async (): Promise<BookRoomVerifiedUser | null> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), VERIFY_TIMEOUT_MS);
    try {
      const res = await fetchImpl(`${baseUrl}/api/v1/me`, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${trimmed}`,
          Accept: 'application/json',
        },
        cache: 'no-store',
        signal: controller.signal,
      });
      const currentMs = now();
      if (!res.ok) {
        if (res.status === 401 || res.status === 403) {
          pruneCacheIfNeeded(currentMs);
          tokenCache.set(cacheKey, { user: null, expiresAt: currentMs + NEGATIVE_CACHE_TTL_MS });
        }
        return null;
      }
      const payload = (await res.json()) as Partial<BookRoomVerifiedUser> | null;
      if (!payload || typeof payload.id !== 'string' || !payload.id) {
        return null;
      }
      const user: BookRoomVerifiedUser = {
        id: payload.id,
        username: typeof payload.username === 'string' ? payload.username : undefined,
        email: typeof payload.email === 'string' ? payload.email : undefined,
        isAdmin: Boolean(payload.isAdmin),
      };
      pruneCacheIfNeeded(currentMs);
      tokenCache.set(cacheKey, { user, expiresAt: currentMs + TOKEN_CACHE_TTL_MS });
      return user;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
      if (inFlightVerifications.get(cacheKey) === promise) {
        inFlightVerifications.delete(cacheKey);
      }
    }
  })();

  inFlightVerifications.set(cacheKey, promise);
  return promise;
}

/**
 * Drop-in server replacement for upstream Readest's `validateUserAndToken`
 * used by `src/app/api/notion/[...path]/route.ts`.
 */
export async function validateUserAndToken(
  authHeader: string | null,
  options: VerifyTokenOptions = {},
): Promise<{ user: BookRoomVerifiedUser | null; token: string | null }> {
  if (!authHeader) return { user: null, token: null };
  const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
  if (!match) return { user: null, token: null };
  const token = match[1]!;
  const user = await verifyBookRoomToken(token, options);
  if (!user) return { user: null, token: null };
  return { user, token };
}
