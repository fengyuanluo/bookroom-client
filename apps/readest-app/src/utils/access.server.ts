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
const MAX_CACHE_ENTRIES = 4096;

interface CacheEntry {
  user: BookRoomVerifiedUser;
  expiresAt: number;
}

const tokenCache = new Map<string, CacheEntry>();

export function clearTokenVerificationCache(): void {
  tokenCache.clear();
}

function resolveServerUrl(explicit?: string): string {
  const raw = (explicit ?? process.env['BOOKROOM_SERVER_URL'] ?? 'http://127.0.0.1:8080').trim();
  return raw.replace(/\/+$/, '');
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
 * with a 10-second positive in-memory cache. Revoked/logged-out tokens expire
 * from this cache within at most 10 seconds.
 */
export async function verifyBookRoomToken(
  token: string | null | undefined,
  options: VerifyTokenOptions = {},
): Promise<BookRoomVerifiedUser | null> {
  const trimmed = token?.trim() ?? '';
  if (!trimmed) return null;

  const now = options.now ?? Date.now;
  const nowMs = now();
  const cached = tokenCache.get(trimmed);
  if (cached) {
    if (cached.expiresAt > nowMs) {
      return cached.user;
    }
    tokenCache.delete(trimmed);
  }

  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const baseUrl = resolveServerUrl(options.serverUrl);
  try {
    const res = await fetchImpl(`${baseUrl}/api/v1/me`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${trimmed}`,
        Accept: 'application/json',
      },
      cache: 'no-store',
    });
    if (!res.ok) {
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
    pruneCacheIfNeeded(nowMs);
    tokenCache.set(trimmed, { user, expiresAt: nowMs + TOKEN_CACHE_TTL_MS });
    return user;
  } catch {
    return null;
  }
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
