import { useEffect, useState } from 'react';
import { getBaseUrl } from '@/services/environment';
import { createCoverQueue, type CoverFetchPriority } from './coverQueue';
import * as bookroomSession from './session';

const CACHE_NAME = 'bookroom-discover-covers-v1';
const DEFAULT_MAX_CACHE_ENTRIES = 2000;
/** Matches the server-side discover cover cap; anything larger is not a book cover. */
const MAX_COVER_BYTES = 8 * 1024 * 1024;
/** Maximum inline raster data URL length permitted for remote covers (256 KiB). */
const MAX_INLINE_DATA_URL_LENGTH = 256 * 1024;
/** Re-sync CacheStorage entry count periodically to bound drift from other tabs. */
const EVICTION_RESYNC_INTERVAL = 64;
const SAFE_INLINE_RASTER_DATA_RE =
  /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=\s]+$/i;
let maxCacheEntries = DEFAULT_MAX_CACHE_ENTRIES;

interface ActiveObjectUrl {
  objectUrl: string;
  refCount: number;
}

interface InFlightDiscoverCover {
  promise: Promise<Blob>;
  controller: AbortController;
  subscribers: number;
}

export interface AcquireDiscoverCoverOptions {
  sourceId: string;
  url: string;
  priority?: CoverFetchPriority;
  signal?: AbortSignal;
  serverUrl?: string;
  getToken?: () => Promise<string | null>;
  fetchImpl?: typeof fetch;
}

export interface AcquiredDiscoverCover {
  key: string;
  objectUrl: string;
}

const coverQueue = createCoverQueue(6);
const activeObjectUrls = new Map<string, ActiveObjectUrl>();
const inFlight = new Map<string, InFlightDiscoverCover>();
const pendingCacheOps = new Set<Promise<void>>();
const perKeyCacheChains = new Map<string, Promise<void>>();
let accountEpoch = 0;
let cacheEstimatedCount: number | null = null;
let writesSinceResync = 0;

function scheduleCacheOp(task: Promise<void>): void {
  const tracked = task
    .catch(() => {
      // Background CacheStorage maintenance never blocks cover rendering.
    })
    .finally(() => {
      pendingCacheOps.delete(tracked);
    });
  pendingCacheOps.add(tracked);
}

function enqueueKeyCacheOp(cacheKey: string, task: () => Promise<void>): void {
  const prev = perKeyCacheChains.get(cacheKey) ?? Promise.resolve();
  const next = prev
    .catch(() => {})
    .then(task)
    .catch(() => {
      // Background CacheStorage maintenance never blocks cover rendering.
    });
  const tracked = next.finally(() => {
    if (perKeyCacheChains.get(cacheKey) === tracked) {
      perKeyCacheChains.delete(cacheKey);
    }
    pendingCacheOps.delete(tracked);
  });
  perKeyCacheChains.set(cacheKey, tracked);
  pendingCacheOps.add(tracked);
}

function resolveApiOrigin(explicit?: string): string {
  if (explicit !== undefined) return explicit.trim().replace(/\/+$/, '');
  const stored = bookroomSession.getServerUrl?.();
  if (stored) return stored.trim().replace(/\/+$/, '');
  return (getBaseUrl?.() || '').trim().replace(/\/+$/, '');
}

function resolveCoverAccountScope(explicitServerUrl?: string): string {
  const origin = resolveApiOrigin(explicitServerUrl) || 'local';
  const userId = bookroomSession.getSession?.()?.user?.id || 'anon';
  return `${origin}\0${userId}`;
}

function isAllowedCoverImageType(contentType: string): boolean {
  const lower = contentType.toLowerCase().trim();
  return lower.startsWith('image/') && !lower.startsWith('image/svg');
}

function isSafeInlineRasterDataUrl(url: string): boolean {
  return url.length <= MAX_INLINE_DATA_URL_LENGTH && SAFE_INLINE_RASTER_DATA_RE.test(url);
}

const TRUSTED_LIBRARY_COVER_PATH_RE = /^\/api\/v1\/books\/([^/?#]+)\/cover(?:\?[^#]*)?$/;

function isHttpOrHttpsUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function isTrustedLibraryCoverPath(sourceId: string, url: string): boolean {
  if (sourceId !== 'library') return false;
  const trimmed = url.trim();
  const match = TRUSTED_LIBRARY_COVER_PATH_RE.exec(trimmed);
  if (!match) return false;
  const bookId = match[1]!;
  const lower = bookId.toLowerCase();
  return (
    bookId !== '.' &&
    bookId !== '..' &&
    !lower.includes('%2e') &&
    !lower.includes('%2f') &&
    !lower.includes('%5c')
  );
}

export function buildDiscoverCoverProxyUrl(
  sourceId: string,
  url: string,
  serverUrl?: string,
): string {
  const origin = resolveApiOrigin(serverUrl);
  const qs = new URLSearchParams({ source: sourceId, url });
  return `${origin}/api/v1/discover/cover?${qs.toString()}`;
}

export function makeDiscoverCoverKey(sourceId: string, url: string, serverUrl?: string): string {
  const scope = resolveCoverAccountScope(serverUrl);
  return `${scope}\0${sourceId}\0${url}`;
}

async function openCoverCache(): Promise<Cache | null> {
  if (typeof globalThis.caches === 'undefined') return null;
  try {
    return await globalThis.caches.open(CACHE_NAME);
  } catch {
    return null;
  }
}

async function readBoundedImageBlob(res: Response, contentType: string): Promise<Blob> {
  const rawLen = res.headers.get('content-length');
  const declaredLen = rawLen ? Number.parseInt(rawLen, 10) : NaN;
  if (Number.isFinite(declaredLen) && declaredLen > MAX_COVER_BYTES) {
    await res.body?.cancel?.().catch(() => {});
    throw new Error('cover proxy returned an oversized Content-Length');
  }
  let blob: Blob;
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > MAX_COVER_BYTES) {
          await reader.cancel().catch(() => {});
          throw new Error('cover proxy exceeded maximum cover size');
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock?.();
    }
    blob = new Blob(chunks as BlobPart[], { type: contentType });
  } else {
    blob = await res.blob();
  }
  if (blob.size === 0 || blob.size > MAX_COVER_BYTES) {
    throw new Error('cover proxy returned an invalid image size');
  }
  return blob;
}

async function refreshCacheEntry(
  cache: Cache,
  cacheKey: string,
  blob: Blob,
  contentType: string,
  epoch: number,
): Promise<void> {
  if (epoch !== accountEpoch || blob.size === 0 || blob.size > MAX_COVER_BYTES) return;
  try {
    await cache.delete(cacheKey);
    if (epoch !== accountEpoch) return;
    await cache.put(
      cacheKey,
      new Response(blob, {
        status: 200,
        headers: {
          'Content-Type': contentType || blob.type || 'image/jpeg',
          'Content-Length': String(blob.size),
          'Cross-Origin-Resource-Policy': 'same-origin',
        },
      }),
    );
  } catch {
    // Ignore refresh failures; returning the cached blob is still safe.
  }
}

async function readFromCache(cacheKey: string, epoch: number): Promise<Blob | null> {
  if (epoch !== accountEpoch) return null;
  const cache = await openCoverCache();
  if (!cache || epoch !== accountEpoch) return null;
  try {
    const res = await cache.match(cacheKey);
    if (!res || !res.ok) return null;
    const contentType = (res.headers.get('content-type') || 'image/jpeg').toLowerCase();
    if (!isAllowedCoverImageType(contentType)) {
      await cache.delete(cacheKey).catch(() => {});
      return null;
    }
    let blob: Blob;
    try {
      blob = await readBoundedImageBlob(res, contentType);
    } catch {
      await cache.delete(cacheKey).catch(() => {});
      return null;
    }
    if (epoch !== accountEpoch) return null;
    // Refresh LRU recency in the background, serialized per key so concurrent writes cannot race.
    enqueueKeyCacheOp(cacheKey, () => refreshCacheEntry(cache, cacheKey, blob, contentType, epoch));
    return blob;
  } catch {
    return null;
  }
}

async function writeToCache(
  cacheKey: string,
  blob: Blob,
  contentType: string,
  epoch: number,
): Promise<void> {
  if (epoch !== accountEpoch || blob.size === 0 || blob.size > MAX_COVER_BYTES) return;
  const cache = await openCoverCache();
  if (!cache || epoch !== accountEpoch) return;
  try {
    // Delete any existing copy first so reinserted key lands at the MRU tail.
    const existed = await cache.delete(cacheKey);
    if (epoch !== accountEpoch) return;
    await cache.put(
      cacheKey,
      new Response(blob, {
        status: 200,
        headers: {
          'Content-Type': contentType || blob.type || 'image/jpeg',
          'Content-Length': String(blob.size),
          'Cross-Origin-Resource-Policy': 'same-origin',
        },
      }),
    );
    if (epoch !== accountEpoch) return;
    writesSinceResync += 1;
    if (cacheEstimatedCount === null) {
      const keys = await cache.keys();
      cacheEstimatedCount = keys.length;
      writesSinceResync = 0;
      if (keys.length > maxCacheEntries) {
        const overflow = keys.length - maxCacheEntries;
        for (let i = 0; i < overflow; i++) {
          const key = keys[i];
          if (key) await cache.delete(key);
        }
        cacheEstimatedCount = maxCacheEntries;
      }
      return;
    }
    if (!existed) {
      cacheEstimatedCount += 1;
    }
    if (cacheEstimatedCount > maxCacheEntries || writesSinceResync >= EVICTION_RESYNC_INTERVAL) {
      const keys = await cache.keys();
      writesSinceResync = 0;
      if (keys.length > maxCacheEntries) {
        const overflow = keys.length - maxCacheEntries;
        for (let i = 0; i < overflow; i++) {
          const key = keys[i];
          if (key) await cache.delete(key);
        }
        cacheEstimatedCount = maxCacheEntries;
      } else {
        cacheEstimatedCount = keys.length;
      }
    }
  } catch {
    // Ignore CacheStorage quota or opaque storage errors; in-memory object URL still works.
  }
}

function resetDiscoverCoverAccountState(purgeCache: boolean): void {
  accountEpoch += 1;
  coverQueue.clearPending();
  for (const entry of inFlight.values()) {
    entry.controller.abort();
  }
  inFlight.clear();
  for (const entry of activeObjectUrls.values()) {
    URL.revokeObjectURL(entry.objectUrl);
  }
  activeObjectUrls.clear();
  cacheEstimatedCount = null;
  writesSinceResync = 0;
  if (
    purgeCache &&
    typeof globalThis.caches !== 'undefined' &&
    typeof globalThis.caches.delete === 'function'
  ) {
    scheduleCacheOp(globalThis.caches.delete(CACHE_NAME).then(() => undefined));
  }
}

try {
  if (typeof bookroomSession.onAccountReset === 'function') {
    bookroomSession.onAccountReset(() => {
      resetDiscoverCoverAccountState(true);
    });
  }
} catch {
  // Partial unit-test mocks may omit onAccountReset.
}

/**
 * Fetches an external book cover through BookRoom's same-origin COEP-safe
 * proxy (`/api/v1/discover/cover`) with Bearer authentication, caches the blob
 * in CacheStorage (LRU capped at 2,000), and returns a reference-counted
 * `blob:` URL. Call `releaseDiscoverCover(key)` on unmount to revoke unused
 * Blob URLs and prevent memory leaks during infinite scrolling.
 */
export async function acquireDiscoverCover(
  opts: AcquireDiscoverCoverOptions,
): Promise<AcquiredDiscoverCover> {
  const { sourceId, url, priority = 'normal', signal } = opts;
  const trimmedUrl = url.trim();
  const isLibraryCover = isTrustedLibraryCoverPath(sourceId, trimmedUrl);
  if (!isHttpOrHttpsUrl(trimmedUrl) && !isLibraryCover) {
    throw new Error('cover URL must be http or https');
  }
  const scope = resolveCoverAccountScope(opts.serverUrl);
  const key = makeDiscoverCoverKey(sourceId, trimmedUrl, opts.serverUrl);
  const startEpoch = accountEpoch;

  const existing = activeObjectUrls.get(key);
  if (existing) {
    existing.refCount += 1;
    return { key, objectUrl: existing.objectUrl };
  }

  if (signal?.aborted) {
    const err = new Error('Aborted');
    err.name = 'AbortError';
    throw err;
  }

  const fetchUrl = isLibraryCover
    ? `${resolveApiOrigin(opts.serverUrl)}${trimmedUrl}`
    : buildDiscoverCoverProxyUrl(sourceId, trimmedUrl, opts.serverUrl);
  const cacheKey = `https://bookroom-cover.local/${encodeURIComponent(scope)}/${encodeURIComponent(sourceId)}/${encodeURIComponent(trimmedUrl)}`;

  let entry = inFlight.get(key);
  if (!entry) {
    const sharedController = new AbortController();
    const created: InFlightDiscoverCover = {
      promise: Promise.resolve(new Blob()),
      controller: sharedController,
      subscribers: 0,
    };
    const promise = coverQueue
      .enqueue(
        sourceId || 'default',
        sharedController.signal,
        async () => {
          if (startEpoch !== accountEpoch) {
            const err = new Error('Aborted');
            err.name = 'AbortError';
            throw err;
          }
          const cached = await readFromCache(cacheKey, startEpoch);
          if (cached) return cached;

          const getToken = opts.getToken ?? bookroomSession.getValidAccessToken;
          const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
          const sendOnce = (bearer: string | null | undefined) => {
            const headers = new Headers();
            if (bearer) {
              headers.set('Authorization', `Bearer ${bearer}`);
            }
            return fetchImpl(fetchUrl, {
              method: 'GET',
              headers,
              signal: sharedController.signal,
            });
          };

          const token = await getToken();
          let res = await sendOnce(token);
          if (
            res.status === 401 &&
            token &&
            !sharedController.signal.aborted &&
            startEpoch === accountEpoch &&
            typeof bookroomSession.refreshSession === 'function'
          ) {
            const refreshed = await bookroomSession.refreshSession(token);
            if (refreshed && !sharedController.signal.aborted && startEpoch === accountEpoch) {
              const nextToken = await getToken();
              if (nextToken && nextToken !== token) {
                await res.body?.cancel?.().catch(() => {});
                res = await sendOnce(nextToken);
              }
            }
          }
          if (!res.ok) {
            await res.body?.cancel?.().catch(() => {});
            throw new Error(`Cover proxy failed with HTTP ${res.status}`);
          }
          const contentType = (res.headers.get('content-type') || 'image/jpeg').toLowerCase();
          // Discovery sources sometimes point coverUrl at a book/search page; the proxy then
          // returns 200 text/html. Blobbing that into <img> shows a broken image + alt text.
          if (!isAllowedCoverImageType(contentType)) {
            await res.body?.cancel?.().catch(() => {});
            throw new Error('cover proxy returned non-image content');
          }
          const blob = await readBoundedImageBlob(res, contentType);
          if (startEpoch === accountEpoch) {
            enqueueKeyCacheOp(cacheKey, () =>
              writeToCache(cacheKey, blob, contentType, startEpoch),
            );
          }
          return blob;
        },
        priority,
      )
      .finally(() => {
        if (inFlight.get(key) === created) {
          inFlight.delete(key);
        }
      });
    created.promise = promise;
    inFlight.set(key, created);
    entry = created;
  }

  entry.subscribers += 1;
  let blob: Blob;
  try {
    if (!signal) {
      blob = await entry.promise;
    } else {
      blob = await new Promise<Blob>((resolve, reject) => {
        let settled = false;
        const onAbort = () => {
          if (settled) return;
          settled = true;
          const err = new Error('Aborted');
          err.name = 'AbortError';
          reject(err);
        };
        signal.addEventListener('abort', onAbort, { once: true });
        entry.promise.then(
          (b) => {
            signal.removeEventListener('abort', onAbort);
            if (settled) return;
            settled = true;
            resolve(b);
          },
          (err) => {
            signal.removeEventListener('abort', onAbort);
            if (settled) return;
            settled = true;
            reject(err);
          },
        );
      });
    }
  } finally {
    entry.subscribers = Math.max(0, entry.subscribers - 1);
    if (entry.subscribers === 0 && signal?.aborted) {
      entry.controller.abort();
      if (inFlight.get(key) === entry) {
        inFlight.delete(key);
      }
    }
  }
  if (startEpoch !== accountEpoch) {
    const err = new Error('Aborted');
    err.name = 'AbortError';
    throw err;
  }
  const after = activeObjectUrls.get(key);
  if (after) {
    after.refCount += 1;
    return { key, objectUrl: after.objectUrl };
  }
  const objectUrl = URL.createObjectURL(blob);
  activeObjectUrls.set(key, { objectUrl, refCount: 1 });
  return { key, objectUrl };
}

/**
 * Decrements the reference count for a cover key and immediately revokes its
 * `blob:` URL via `URL.revokeObjectURL` once no mounted component holds it.
 */
export function releaseDiscoverCover(key: string): void {
  const entry = activeObjectUrls.get(key);
  if (!entry) return;
  entry.refCount -= 1;
  if (entry.refCount <= 0) {
    activeObjectUrls.delete(key);
    URL.revokeObjectURL(entry.objectUrl);
  }
}

export function getActiveDiscoverCoverCount(): number {
  return activeObjectUrls.size;
}

export function setDiscoverCoverCacheLimitForTests(limit: number): void {
  maxCacheEntries = limit > 0 ? limit : DEFAULT_MAX_CACHE_ENTRIES;
}

export async function flushDiscoverCoverCacheWritesForTests(): Promise<void> {
  while (pendingCacheOps.size > 0) {
    await Promise.all(Array.from(pendingCacheOps));
  }
}

export async function resetDiscoverCoverLoaderForTests(): Promise<void> {
  await flushDiscoverCoverCacheWritesForTests();
  accountEpoch += 1;
  for (const entry of activeObjectUrls.values()) {
    URL.revokeObjectURL(entry.objectUrl);
  }
  for (const entry of inFlight.values()) {
    entry.controller.abort();
  }
  activeObjectUrls.clear();
  inFlight.clear();
  pendingCacheOps.clear();
  perKeyCacheChains.clear();
  coverQueue.clearPending();
  cacheEstimatedCount = null;
  writesSinceResync = 0;
  maxCacheEntries = DEFAULT_MAX_CACHE_ENTRIES;
}

/**
 * React hook that acquires a COEP-safe same-origin cover Blob URL and
 * automatically releases/revokes it when the card unmounts or the URL changes.
 * Only allows `http(s):` URLs (through the authenticated cover proxy),
 * relative `/api/v1/books/<id>/cover` paths from the trusted `'library'`
 * source (fetched directly with Bearer auth), or small inline raster
 * `data:image/(png|jpeg|webp|gif)` payloads; blocks untrusted `/`, `blob:`,
 * and `data:image/svg+xml` passthrough from remote sources.
 */
export function useDiscoverCover(
  sourceId: string,
  coverUrl: string | undefined,
  priority: CoverFetchPriority = 'normal',
): string | null {
  const [src, setSrc] = useState<string | null>(null);

  useEffect(() => {
    setSrc(null);
    const trimmed = coverUrl?.trim();
    if (!trimmed) {
      return;
    }
    if (isSafeInlineRasterDataUrl(trimmed)) {
      setSrc(trimmed);
      return;
    }
    if (
      !sourceId ||
      (!isHttpOrHttpsUrl(trimmed) && !isTrustedLibraryCoverPath(sourceId, trimmed))
    ) {
      return;
    }

    const controller = new AbortController();
    let acquiredKey: string | null = null;
    let active = true;

    void acquireDiscoverCover({
      sourceId,
      url: trimmed,
      priority,
      signal: controller.signal,
    })
      .then((res) => {
        if (!active) {
          releaseDiscoverCover(res.key);
          return;
        }
        acquiredKey = res.key;
        setSrc(res.objectUrl);
      })
      .catch(() => {
        if (active) setSrc(null);
      });

    return () => {
      active = false;
      controller.abort();
      if (acquiredKey) {
        releaseDiscoverCover(acquiredKey);
      }
    };
  }, [sourceId, coverUrl, priority]);

  return src;
}
