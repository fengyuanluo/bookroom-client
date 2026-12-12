import { useEffect, useState } from 'react';
import { createCoverQueue, type CoverFetchPriority } from './coverQueue';
import { getServerUrl, getValidAccessToken } from './session';

const CACHE_NAME = 'bookroom-discover-covers-v1';
const DEFAULT_MAX_CACHE_ENTRIES = 2000;
/** Matches the server-side discover cover cap; anything larger is not a book cover. */
const MAX_COVER_BYTES = 8 * 1024 * 1024;
let maxCacheEntries = DEFAULT_MAX_CACHE_ENTRIES;

interface ActiveObjectUrl {
  objectUrl: string;
  refCount: number;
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
const inFlight = new Map<string, Promise<Blob>>();
const pendingCacheOps = new Set<Promise<void>>();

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

function resolveApiOrigin(explicit?: string): string {
  if (explicit !== undefined) return explicit.replace(/\/+$/, '');
  const stored = getServerUrl();
  if (stored) return stored.replace(/\/+$/, '');
  return '';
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

export function makeDiscoverCoverKey(sourceId: string, url: string): string {
  return `${sourceId}\0${url}`;
}

async function openCoverCache(): Promise<Cache | null> {
  if (typeof globalThis.caches === 'undefined') return null;
  try {
    return await globalThis.caches.open(CACHE_NAME);
  } catch {
    return null;
  }
}

async function refreshCacheEntry(
  cache: Cache,
  cacheKey: string,
  blob: Blob,
  contentType: string,
): Promise<void> {
  try {
    await cache.delete(cacheKey);
    await cache.put(
      cacheKey,
      new Response(blob, {
        status: 200,
        headers: {
          'Content-Type': contentType || blob.type || 'image/jpeg',
          'Cross-Origin-Resource-Policy': 'same-origin',
        },
      }),
    );
  } catch {
    // Ignore refresh failures; returning the cached blob is still safe.
  }
}

async function readFromCache(cacheKey: string): Promise<Blob | null> {
  const cache = await openCoverCache();
  if (!cache) return null;
  try {
    const res = await cache.match(cacheKey);
    if (!res || !res.ok) return null;
    const contentType = res.headers.get('content-type') || 'image/jpeg';
    const blob = await res.blob();
    // Refresh LRU recency in the background so cache hits return without stalling the cover queue.
    scheduleCacheOp(refreshCacheEntry(cache, cacheKey, blob, contentType));
    return blob;
  } catch {
    return null;
  }
}

async function writeToCache(cacheKey: string, blob: Blob, contentType: string): Promise<void> {
  const cache = await openCoverCache();
  if (!cache) return;
  try {
    // Delete any existing copy first so reinserted key lands at the MRU tail.
    await cache.delete(cacheKey);
    await cache.put(
      cacheKey,
      new Response(blob, {
        status: 200,
        headers: {
          'Content-Type': contentType || blob.type || 'image/jpeg',
          'Cross-Origin-Resource-Policy': 'same-origin',
        },
      }),
    );
    const keys = await cache.keys();
    if (keys.length > maxCacheEntries) {
      const overflow = keys.length - maxCacheEntries;
      for (let i = 0; i < overflow; i++) {
        const key = keys[i];
        if (key) await cache.delete(key);
      }
    }
  } catch {
    // Ignore CacheStorage quota or opaque storage errors; in-memory object URL still works.
  }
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
  const key = makeDiscoverCoverKey(sourceId, url);

  const existing = activeObjectUrls.get(key);
  if (existing) {
    existing.refCount += 1;
    return { key, objectUrl: existing.objectUrl };
  }

  const proxyUrl = buildDiscoverCoverProxyUrl(sourceId, url, opts.serverUrl);
  const cacheKey = `https://bookroom-cover.local/${encodeURIComponent(sourceId)}/${encodeURIComponent(url)}`;

  let pending = inFlight.get(key);
  if (!pending) {
    pending = coverQueue
      .enqueue(
        sourceId || 'default',
        signal,
        async () => {
          const cached = await readFromCache(cacheKey);
          if (cached) return cached;

          const getToken = opts.getToken ?? getValidAccessToken;
          const token = await getToken();
          const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
          const headers = new Headers();
          if (token) {
            headers.set('Authorization', `Bearer ${token}`);
          }
          const res = await fetchImpl(proxyUrl, {
            method: 'GET',
            headers,
            signal,
          });
          if (!res.ok) {
            throw new Error(`Cover proxy failed with HTTP ${res.status}`);
          }
          const contentType = (res.headers.get('content-type') || 'image/jpeg').toLowerCase();
          // Discovery sources sometimes point coverUrl at a book/search page; the proxy then
          // returns 200 text/html. Blobbing that into <img> shows a broken image + alt text.
          if (!contentType.startsWith('image/')) {
            throw new Error('cover proxy returned non-image content');
          }
          const blob = await res.blob();
          if (blob.size === 0 || blob.size > MAX_COVER_BYTES) {
            throw new Error('cover proxy returned an invalid image size');
          }
          scheduleCacheOp(writeToCache(cacheKey, blob, contentType));
          return blob;
        },
        priority,
      )
      .finally(() => {
        inFlight.delete(key);
      });
    inFlight.set(key, pending);
  }

  const blob = await pending;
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
  for (const entry of activeObjectUrls.values()) {
    URL.revokeObjectURL(entry.objectUrl);
  }
  activeObjectUrls.clear();
  inFlight.clear();
  pendingCacheOps.clear();
  coverQueue.clearPending();
  maxCacheEntries = DEFAULT_MAX_CACHE_ENTRIES;
}

/**
 * React hook that acquires a COEP-safe same-origin cover Blob URL and
 * automatically releases/revokes it when the card unmounts or the URL changes.
 */
export function useDiscoverCover(
  sourceId: string,
  coverUrl: string | undefined,
  priority: CoverFetchPriority = 'normal',
): string | null {
  const [src, setSrc] = useState<string | null>(null);

  useEffect(() => {
    if (!coverUrl) {
      setSrc(null);
      return;
    }
    if (coverUrl.startsWith('data:') || coverUrl.startsWith('blob:') || coverUrl.startsWith('/')) {
      setSrc(coverUrl);
      return;
    }

    const controller = new AbortController();
    let acquiredKey: string | null = null;
    let active = true;

    void acquireDiscoverCover({
      sourceId,
      url: coverUrl,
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
