// Client-side offline chapter cache for BookRoom Legado streaming audiobooks.
//
// Files live under Books/<bookHash>/legado-audio-offline/<chapterIndex>.audio
// alongside an index.json tracking sourceId, mimeType, size, and timestamp.
// Works on both Tauri (plugin-fs + plugin-http) and Web (OPFS/IndexedDB via
// appService), and is excluded from cloud library backup zips.

import { fetch as tauriFetch } from '@tauri-apps/plugin-http';
import {
  resolveAbsoluteRelayUrl,
  resolveWorkAudioChapter,
  type AudioChapterPlayback,
} from '@/services/bookroom/discoverApi';
import { getLocalMediaUrl } from '@/services/audiobook/mediaProxy';
import { isTauriAppPlatform } from '@/services/environment';
import type { AppService } from '@/types/system';
import { getLegadoAudioOfflineDir } from '@/utils/audiobook';

export interface LegadoOfflineChapterEntry {
  chapterIndex: number;
  mimeType?: string;
  size: number;
  sourceId?: string;
  bookUrl?: string;
  savedAt: number;
}

export interface LegadoOfflineIndex {
  version: 1;
  workId: string;
  sourceId?: string;
  bookUrl: string;
  chapters: Record<string, LegadoOfflineChapterEntry>;
}

export interface LegadoOfflineBatchProgress {
  completed: number;
  total: number;
  failed: number;
  currentChapter: number;
}

const OFFLINE_DOWNLOAD_CONCURRENCY = 2;

// Serialize index.json writes per bookHash so concurrent chapter downloads
// never overwrite each other's updates.
const indexWriteQueues = new Map<string, Promise<unknown>>();
const activeDownloadsByWorkId = new Map<string, Set<AbortController>>();
const activeDownloadsByBookHash = new Map<string, Set<AbortController>>();
const activeDownloadTasksByBookHash = new Map<string, Set<Promise<unknown>>>();

const getIndexPath = (bookHash: string): string =>
  `${getLegadoAudioOfflineDir(bookHash)}/index.json`;

export const getLegadoOfflineChapterPath = (bookHash: string, chapterIndex: number): string =>
  `${getLegadoAudioOfflineDir(bookHash)}/${chapterIndex}.audio`;

const registerController = (
  map: Map<string, Set<AbortController>>,
  key: string,
  controller: AbortController,
): void => {
  if (!key) return;
  let set = map.get(key);
  if (!set) {
    set = new Set();
    map.set(key, set);
  }
  set.add(controller);
};

const unregisterController = (
  map: Map<string, Set<AbortController>>,
  key: string,
  controller: AbortController,
): void => {
  if (!key) return;
  const set = map.get(key);
  if (!set) return;
  set.delete(controller);
  if (set.size === 0) map.delete(key);
};

const abortControllersInMap = (map: Map<string, Set<AbortController>>, key: string): void => {
  const set = map.get(key);
  if (!set) return;
  for (const controller of [...set]) {
    try {
      controller.abort();
    } catch {}
  }
};

/**
 * Aborts all in-flight offline audio chapter downloads associated with `workId`
 * (or `bookHash` when invoked with a book hash).
 */
export function abortLegadoAudioDownloads(workId: string): void {
  if (!workId) return;
  abortControllersInMap(activeDownloadsByWorkId, workId);
  abortControllersInMap(activeDownloadsByBookHash, workId);
}

const waitForBookHashDownloads = async (bookHash: string): Promise<void> => {
  abortControllersInMap(activeDownloadsByBookHash, bookHash);
  const tasks = activeDownloadTasksByBookHash.get(bookHash);
  if (!tasks || tasks.size === 0) return;
  await Promise.allSettled([...tasks]);
};

const withIndexLock = <T>(bookHash: string, fn: () => Promise<T>): Promise<T> => {
  const prev = indexWriteQueues.get(bookHash) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(fn);
  indexWriteQueues.set(bookHash, next);
  next.finally(() => {
    if (indexWriteQueues.get(bookHash) === next) {
      indexWriteQueues.delete(bookHash);
    }
  });
  return next;
};

const emptyIndex = (workId = '', sourceId?: string, bookUrl = ''): LegadoOfflineIndex => ({
  version: 1,
  workId,
  ...(sourceId ? { sourceId } : {}),
  bookUrl,
  chapters: {},
});

const makeAbortError = (): Error => {
  const err = new Error('Aborted');
  err.name = 'AbortError';
  return err;
};

const isTauriNativeRuntime = (): boolean =>
  typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;

async function writeFileAtomically(
  appService: Pick<AppService, 'writeFile' | 'appPlatform'> &
    Partial<Pick<AppService, 'resolveFilePath' | 'deleteFile'>>,
  relPath: string,
  content: string | ArrayBuffer,
  signal?: AbortSignal,
): Promise<void> {
  if (
    appService.appPlatform === 'tauri' &&
    isTauriNativeRuntime() &&
    typeof appService.resolveFilePath === 'function'
  ) {
    const tmpPath = `${relPath}.tmp`;
    try {
      await appService.writeFile(tmpPath, 'Books', content);
      if (signal?.aborted) {
        await appService.deleteFile?.(tmpPath, 'Books').catch(() => {});
        throw makeAbortError();
      }
      const { rename } = await import('@tauri-apps/plugin-fs');
      const tmpAbs = await appService.resolveFilePath(tmpPath, 'Books');
      const finalAbs = await appService.resolveFilePath(relPath, 'Books');
      await rename(tmpAbs, finalAbs);
      return;
    } catch (error) {
      await appService.deleteFile?.(tmpPath, 'Books').catch(() => {});
      if (signal?.aborted || (error as Error)?.name === 'AbortError') {
        throw makeAbortError();
      }
      throw error;
    }
  }
  await appService.writeFile(relPath, 'Books', content);
}

const matchesExpectedOrigin = (
  index: LegadoOfflineIndex,
  entry: LegadoOfflineChapterEntry,
  expectedSourceId?: string,
  expectedBookUrl?: string,
): boolean => {
  if (expectedSourceId && entry.sourceId && entry.sourceId !== expectedSourceId) {
    return false;
  }
  if (expectedBookUrl) {
    const actualBookUrl = entry.bookUrl || index.bookUrl || '';
    if (actualBookUrl && actualBookUrl !== expectedBookUrl) {
      return false;
    }
  }
  return true;
};

export async function loadLegadoOfflineIndex(
  appService: Pick<AppService, 'exists' | 'readFile'>,
  bookHash: string,
): Promise<LegadoOfflineIndex | null> {
  const indexPath = getIndexPath(bookHash);
  try {
    if (!(await appService.exists(indexPath, 'Books'))) return null;
    const raw = await appService.readFile(indexPath, 'Books', 'text');
    if (typeof raw !== 'string' || !raw.trim()) return null;
    const parsed = JSON.parse(raw) as Partial<LegadoOfflineIndex>;
    if (parsed && parsed.version === 1 && parsed.chapters && typeof parsed.chapters === 'object') {
      return {
        version: 1,
        workId: typeof parsed.workId === 'string' ? parsed.workId : '',
        ...(typeof parsed.sourceId === 'string' ? { sourceId: parsed.sourceId } : {}),
        bookUrl: typeof parsed.bookUrl === 'string' ? parsed.bookUrl : '',
        chapters: parsed.chapters,
      };
    }
  } catch {
    return null;
  }
  return null;
}

async function saveLegadoOfflineIndex(
  appService: Pick<AppService, 'createDir' | 'writeFile'> &
    Partial<Pick<AppService, 'appPlatform' | 'resolveFilePath' | 'deleteFile'>>,
  bookHash: string,
  index: LegadoOfflineIndex,
): Promise<void> {
  const dir = getLegadoAudioOfflineDir(bookHash);
  await appService.createDir(dir, 'Books', true);
  await writeFileAtomically(
    {
      ...appService,
      appPlatform: appService.appPlatform ?? 'web',
    },
    getIndexPath(bookHash),
    JSON.stringify(index),
  );
}

export async function getLegadoOfflineCachedIndices(
  appService: Pick<AppService, 'exists' | 'readFile'>,
  bookHash: string,
  expectedSourceId?: string,
  expectedBookUrl?: string,
): Promise<Set<number>> {
  const index = await loadLegadoOfflineIndex(appService, bookHash);
  const result = new Set<number>();
  if (!index) return result;
  for (const entry of Object.values(index.chapters)) {
    if (!Number.isFinite(entry.size) || entry.size <= 0) continue;
    if (!matchesExpectedOrigin(index, entry, expectedSourceId, expectedBookUrl)) continue;
    if (Number.isInteger(entry.chapterIndex) && entry.chapterIndex >= 0) {
      result.add(entry.chapterIndex);
    }
  }
  return result;
}

export async function isLegadoChapterCached(
  appService: Pick<AppService, 'exists' | 'readFile'> & Partial<Pick<AppService, 'stats'>>,
  bookHash: string,
  chapterIndex: number,
  expectedSourceId?: string,
  expectedBookUrl?: string,
): Promise<boolean> {
  const index = await loadLegadoOfflineIndex(appService, bookHash);
  const entry = index?.chapters[String(chapterIndex)];
  if (!index || !entry) return false;
  if (!Number.isFinite(entry.size) || entry.size <= 0) return false;
  if (!matchesExpectedOrigin(index, entry, expectedSourceId, expectedBookUrl)) return false;
  const relPath = getLegadoOfflineChapterPath(bookHash, chapterIndex);
  if (!(await appService.exists(relPath, 'Books'))) return false;
  if (typeof appService.stats === 'function') {
    const stat = await appService.stats(relPath, 'Books').catch(() => null);
    if (stat && (!Number.isFinite(stat.size) || stat.size <= 0 || stat.size !== entry.size)) {
      return false;
    }
  }
  return true;
}

export interface LegadoOfflineChapterUrl {
  url: string;
  mimeType?: string;
  revoke?: () => void;
}

/**
 * Returns a playable local URL for a cached `LEGADOAUDIO` chapter, or null
 * when not cached (or cached for a different sourceId / bookUrl, or corrupted).
 */
export async function getLegadoOfflineChapterUrl(
  appService: Pick<
    AppService,
    'exists' | 'readFile' | 'resolveFilePath' | 'appPlatform' | 'isIOSApp'
  > &
    Partial<Pick<AppService, 'stats'>>,
  bookHash: string,
  chapterIndex: number,
  options?: { sourceId?: string; bookUrl?: string; preferFilePath?: boolean },
): Promise<LegadoOfflineChapterUrl | null> {
  const index = await loadLegadoOfflineIndex(appService, bookHash);
  const entry = index?.chapters[String(chapterIndex)];
  if (!index || !entry) return null;
  if (!Number.isFinite(entry.size) || entry.size <= 0) return null;
  if (!matchesExpectedOrigin(index, entry, options?.sourceId, options?.bookUrl)) {
    return null;
  }
  const relPath = getLegadoOfflineChapterPath(bookHash, chapterIndex);
  if (!(await appService.exists(relPath, 'Books'))) return null;

  if (typeof appService.stats === 'function') {
    const stat = await appService.stats(relPath, 'Books').catch(() => null);
    if (stat && (!Number.isFinite(stat.size) || stat.size <= 0 || stat.size !== entry.size)) {
      return null;
    }
  }

  const mimeType = entry.mimeType || 'audio/mpeg';
  if (appService.appPlatform === 'tauri') {
    const absPath = await appService.resolveFilePath(relPath, 'Books');
    if (options?.preferFilePath || appService.isIOSApp) {
      return { url: absPath, mimeType };
    }
    const proxyUrl = await getLocalMediaUrl(absPath, mimeType);
    if (proxyUrl) {
      return { url: proxyUrl, mimeType };
    }
  }

  const raw = await appService.readFile(relPath, 'Books', 'binary');
  const bytes = raw instanceof ArrayBuffer ? raw : new TextEncoder().encode(String(raw)).buffer;
  if (bytes.byteLength <= 0 || bytes.byteLength !== entry.size) {
    return null;
  }
  const blob = new Blob([bytes], { type: mimeType });
  const objectUrl = URL.createObjectURL(blob);
  return {
    url: objectUrl,
    mimeType,
    revoke: () => {
      try {
        URL.revokeObjectURL(objectUrl);
      } catch {}
    },
  };
}

const isValidAudioResponse = (res: Response): boolean => {
  if (!res.ok) return false;
  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  if (contentType.startsWith('text/html')) return false;
  return true;
};

const hasCustomHeaders = (headers?: Record<string, string>): boolean =>
  !!headers && Object.keys(headers).length > 0;

/**
 * Fetches audio bytes for a resolved chapter using Tauri HTTP (with upstream
 * headers) when available, falling back automatically to `relayUrl` on CORS,
 * custom-header restrictions on Web, or non-2xx upstream responses.
 */
async function fetchChapterAudioBytes(
  playback: AudioChapterPlayback,
  options?: {
    signal?: AbortSignal;
    fetchImpl?: typeof fetch;
    useTauriHttp?: boolean;
  },
): Promise<{ bytes: ArrayBuffer; mimeType: string; usedRelay: boolean }> {
  const signal = options?.signal;
  const useTauriHttp = options?.useTauriHttp ?? isTauriAppPlatform();
  const fetchFn: typeof fetch =
    options?.fetchImpl ??
    (useTauriHttp ? (tauriFetch as unknown as typeof fetch) : globalThis.fetch);
  const relayUrl = resolveAbsoluteRelayUrl(playback.relayUrl);
  const method = (playback.method || 'GET').toUpperCase();
  const canTryDirect =
    !playback.preferRelay &&
    method === 'GET' &&
    Boolean(playback.audioUrl) &&
    (useTauriHttp || !hasCustomHeaders(playback.headers));

  if (canTryDirect) {
    try {
      const res = await fetchFn(playback.audioUrl, {
        method: 'GET',
        ...(playback.headers && hasCustomHeaders(playback.headers)
          ? { headers: playback.headers }
          : {}),
        signal,
      });
      if (isValidAudioResponse(res)) {
        const bytes = await res.arrayBuffer();
        if (bytes.byteLength > 0) {
          const mimeType = playback.mimeType || res.headers.get('content-type') || 'audio/mpeg';
          return { bytes, mimeType, usedRelay: false };
        }
      }
    } catch (error) {
      if (signal?.aborted || (error as Error)?.name === 'AbortError') {
        throw makeAbortError();
      }
      // Fall through to relayUrl fallback.
    }
  }

  if (signal?.aborted) throw makeAbortError();
  if (!relayUrl) {
    throw new Error('No playable audio URL available for offline cache');
  }
  const relayRes = await fetchFn(relayUrl, { method: 'GET', signal });
  if (!isValidAudioResponse(relayRes)) {
    throw new Error(`Audio download failed (HTTP ${relayRes.status})`);
  }
  const bytes = await relayRes.arrayBuffer();
  if (bytes.byteLength <= 0) {
    throw new Error('Audio download returned empty content');
  }
  const mimeType = playback.mimeType || relayRes.headers.get('content-type') || 'audio/mpeg';
  return { bytes, mimeType, usedRelay: true };
}

export async function downloadLegadoAudioChapter(
  appService: Pick<AppService, 'exists' | 'readFile' | 'writeFile' | 'createDir' | 'appPlatform'> &
    Partial<Pick<AppService, 'resolveFilePath' | 'deleteFile'>>,
  params: {
    bookHash: string;
    workId: string;
    sourceId?: string;
    bookUrl?: string;
    chapterIndex: number;
    playback?: AudioChapterPlayback;
    signal?: AbortSignal;
    fetchImpl?: typeof fetch;
  },
): Promise<LegadoOfflineChapterEntry> {
  const { bookHash, workId, sourceId, bookUrl, chapterIndex, signal } = params;
  if (signal?.aborted) throw makeAbortError();

  const internalAbort = new AbortController();
  const onExternalAbort = () => internalAbort.abort();
  signal?.addEventListener('abort', onExternalAbort, { once: true });
  registerController(activeDownloadsByWorkId, workId, internalAbort);
  registerController(activeDownloadsByBookHash, bookHash, internalAbort);
  const effectiveSignal = internalAbort.signal;

  const task = (async (): Promise<LegadoOfflineChapterEntry> => {
    let playback = params.playback;
    if (!playback || Date.now() >= playback.expiresAt - 30_000) {
      playback = await resolveWorkAudioChapter(workId, chapterIndex, undefined, effectiveSignal);
    }
    const { bytes, mimeType } = await fetchChapterAudioBytes(playback, {
      signal: effectiveSignal,
      fetchImpl: params.fetchImpl,
      useTauriHttp: appService.appPlatform === 'tauri',
    });
    if (effectiveSignal.aborted) throw makeAbortError();

    const dir = getLegadoAudioOfflineDir(bookHash);
    const chapterPath = getLegadoOfflineChapterPath(bookHash, chapterIndex);
    await appService.createDir(dir, 'Books', true);
    await writeFileAtomically(appService, chapterPath, bytes, effectiveSignal);

    const cleanupOrphanAndThrow = async (): Promise<never> => {
      await appService.deleteFile?.(chapterPath, 'Books').catch(() => {});
      throw makeAbortError();
    };

    if (effectiveSignal.aborted) {
      await cleanupOrphanAndThrow();
    }

    const entry: LegadoOfflineChapterEntry = {
      chapterIndex,
      mimeType,
      size: bytes.byteLength,
      ...(sourceId ? { sourceId } : {}),
      ...(bookUrl ? { bookUrl } : {}),
      savedAt: Date.now(),
    };

    await withIndexLock(bookHash, async () => {
      if (effectiveSignal.aborted) {
        await cleanupOrphanAndThrow();
      }
      const existing =
        (await loadLegadoOfflineIndex(appService, bookHash)) ??
        emptyIndex(workId, sourceId, bookUrl ?? '');
      if (bookUrl && existing.bookUrl && existing.bookUrl !== bookUrl) {
        existing.chapters = {};
      }
      existing.workId = workId;
      if (sourceId) existing.sourceId = sourceId;
      if (bookUrl !== undefined) {
        existing.bookUrl = bookUrl;
      } else if (typeof existing.bookUrl !== 'string') {
        existing.bookUrl = '';
      }
      existing.chapters[String(chapterIndex)] = entry;
      await saveLegadoOfflineIndex(appService, bookHash, existing);
    });

    return entry;
  })();

  let taskSet = activeDownloadTasksByBookHash.get(bookHash);
  if (!taskSet) {
    taskSet = new Set();
    activeDownloadTasksByBookHash.set(bookHash, taskSet);
  }
  taskSet.add(task);

  try {
    return await task;
  } finally {
    signal?.removeEventListener('abort', onExternalAbort);
    unregisterController(activeDownloadsByWorkId, workId, internalAbort);
    unregisterController(activeDownloadsByBookHash, bookHash, internalAbort);
    taskSet.delete(task);
    if (taskSet.size === 0) {
      activeDownloadTasksByBookHash.delete(bookHash);
    }
  }
}

/**
 * Downloads multiple chapters with bounded concurrency (default 2) and full
 * AbortSignal cancellation. Already-cached chapters for the same sourceId/bookUrl are skipped.
 */
export async function downloadLegadoAudioChapters(
  appService: Pick<AppService, 'exists' | 'readFile' | 'writeFile' | 'createDir' | 'appPlatform'> &
    Partial<Pick<AppService, 'resolveFilePath' | 'deleteFile'>>,
  params: {
    bookHash: string;
    workId: string;
    sourceId?: string;
    bookUrl?: string;
    chapterIndices: number[];
    concurrency?: number;
    signal?: AbortSignal;
    fetchImpl?: typeof fetch;
    onProgress?: (progress: LegadoOfflineBatchProgress) => void;
  },
): Promise<{ saved: number[]; failed: number[] }> {
  const { bookHash, workId, sourceId, bookUrl, signal, onProgress } = params;
  const unique = Array.from(new Set(params.chapterIndices)).filter(
    (idx) => Number.isInteger(idx) && idx >= 0,
  );
  const concurrency = Math.max(1, Math.min(4, params.concurrency ?? OFFLINE_DOWNLOAD_CONCURRENCY));
  const cached = await getLegadoOfflineCachedIndices(appService, bookHash, sourceId, bookUrl);
  const pending = unique.filter((idx) => !cached.has(idx));

  const saved: number[] = [];
  const failed: number[] = [];
  let completed = unique.length - pending.length;
  const total = unique.length;

  if (pending.length === 0) {
    onProgress?.({ completed, total, failed: 0, currentChapter: unique[0] ?? 0 });
    return { saved, failed };
  }

  let cursor = 0;
  const worker = async () => {
    while (cursor < pending.length) {
      if (signal?.aborted) throw makeAbortError();
      const chapterIndex = pending[cursor++]!;
      try {
        await downloadLegadoAudioChapter(appService, {
          bookHash,
          workId,
          sourceId,
          bookUrl,
          chapterIndex,
          signal,
          fetchImpl: params.fetchImpl,
        });
        saved.push(chapterIndex);
      } catch (error) {
        if (signal?.aborted || (error as Error)?.name === 'AbortError') {
          throw makeAbortError();
        }
        failed.push(chapterIndex);
      } finally {
        completed += 1;
        onProgress?.({ completed, total, failed: failed.length, currentChapter: chapterIndex });
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency, pending.length) }, () => worker()));
  return { saved, failed };
}

export async function deleteLegadoOfflineChapter(
  appService: Pick<AppService, 'exists' | 'readFile' | 'writeFile' | 'createDir' | 'deleteFile'>,
  bookHash: string,
  chapterIndex: number,
): Promise<void> {
  const path = getLegadoOfflineChapterPath(bookHash, chapterIndex);
  if (await appService.exists(path, 'Books')) {
    await appService.deleteFile(path, 'Books').catch(() => {});
  }
  await withIndexLock(bookHash, async () => {
    const existing = await loadLegadoOfflineIndex(appService, bookHash);
    if (!existing) return;
    delete existing.chapters[String(chapterIndex)];
    await saveLegadoOfflineIndex(appService, bookHash, existing);
  });
}

export async function clearLegadoOfflineCache(
  appService: Pick<AppService, 'exists' | 'deleteDir'>,
  bookHash: string,
): Promise<void> {
  await waitForBookHashDownloads(bookHash);
  const dir = getLegadoAudioOfflineDir(bookHash);
  await withIndexLock(bookHash, async () => {
    const hasDir =
      (await appService.exists(dir, 'Books')) ||
      (await appService.exists(getIndexPath(bookHash), 'Books'));
    if (hasDir) {
      await appService.deleteDir(dir, 'Books', true);
    }
  });
}
