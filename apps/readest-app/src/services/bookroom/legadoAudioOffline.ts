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
  savedAt: number;
}

export interface LegadoOfflineIndex {
  version: 1;
  workId: string;
  sourceId?: string;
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

const getIndexPath = (bookHash: string): string =>
  `${getLegadoAudioOfflineDir(bookHash)}/index.json`;

export const getLegadoOfflineChapterPath = (bookHash: string, chapterIndex: number): string =>
  `${getLegadoAudioOfflineDir(bookHash)}/${chapterIndex}.audio`;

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

const emptyIndex = (workId = '', sourceId?: string): LegadoOfflineIndex => ({
  version: 1,
  workId,
  ...(sourceId ? { sourceId } : {}),
  chapters: {},
});

const makeAbortError = (): Error => {
  const err = new Error('Aborted');
  err.name = 'AbortError';
  return err;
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
        chapters: parsed.chapters,
      };
    }
  } catch {
    return null;
  }
  return null;
}

async function saveLegadoOfflineIndex(
  appService: Pick<AppService, 'createDir' | 'writeFile'>,
  bookHash: string,
  index: LegadoOfflineIndex,
): Promise<void> {
  const dir = getLegadoAudioOfflineDir(bookHash);
  await appService.createDir(dir, 'Books', true);
  await appService.writeFile(getIndexPath(bookHash), 'Books', JSON.stringify(index));
}

export async function getLegadoOfflineCachedIndices(
  appService: Pick<AppService, 'exists' | 'readFile'>,
  bookHash: string,
  expectedSourceId?: string,
): Promise<Set<number>> {
  const index = await loadLegadoOfflineIndex(appService, bookHash);
  const result = new Set<number>();
  if (!index) return result;
  for (const entry of Object.values(index.chapters)) {
    if (expectedSourceId && entry.sourceId && entry.sourceId !== expectedSourceId) continue;
    if (Number.isInteger(entry.chapterIndex) && entry.chapterIndex >= 0) {
      result.add(entry.chapterIndex);
    }
  }
  return result;
}

export async function isLegadoChapterCached(
  appService: Pick<AppService, 'exists' | 'readFile'>,
  bookHash: string,
  chapterIndex: number,
  expectedSourceId?: string,
): Promise<boolean> {
  const index = await loadLegadoOfflineIndex(appService, bookHash);
  const entry = index?.chapters[String(chapterIndex)];
  if (!entry) return false;
  if (expectedSourceId && entry.sourceId && entry.sourceId !== expectedSourceId) return false;
  return await appService.exists(getLegadoOfflineChapterPath(bookHash, chapterIndex), 'Books');
}

export interface LegadoOfflineChapterUrl {
  url: string;
  mimeType?: string;
  revoke?: () => void;
}

/**
 * Returns a playable local URL for a cached `LEGADOAUDIO` chapter, or null
 * when not cached (or cached for a different sourceId).
 */
export async function getLegadoOfflineChapterUrl(
  appService: Pick<
    AppService,
    'exists' | 'readFile' | 'resolveFilePath' | 'appPlatform' | 'isIOSApp'
  >,
  bookHash: string,
  chapterIndex: number,
  options?: { sourceId?: string; preferFilePath?: boolean },
): Promise<LegadoOfflineChapterUrl | null> {
  const index = await loadLegadoOfflineIndex(appService, bookHash);
  const entry = index?.chapters[String(chapterIndex)];
  if (!entry) return null;
  if (options?.sourceId && entry.sourceId && entry.sourceId !== options.sourceId) {
    return null;
  }
  const relPath = getLegadoOfflineChapterPath(bookHash, chapterIndex);
  if (!(await appService.exists(relPath, 'Books'))) return null;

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
  appService: Pick<AppService, 'exists' | 'readFile' | 'writeFile' | 'createDir' | 'appPlatform'>,
  params: {
    bookHash: string;
    workId: string;
    sourceId?: string;
    chapterIndex: number;
    playback?: AudioChapterPlayback;
    signal?: AbortSignal;
    fetchImpl?: typeof fetch;
  },
): Promise<LegadoOfflineChapterEntry> {
  const { bookHash, workId, sourceId, chapterIndex, signal } = params;
  if (signal?.aborted) throw makeAbortError();

  let playback = params.playback;
  if (!playback || Date.now() >= playback.expiresAt - 30_000) {
    playback = await resolveWorkAudioChapter(workId, chapterIndex, undefined, signal);
  }
  const { bytes, mimeType } = await fetchChapterAudioBytes(playback, {
    signal,
    fetchImpl: params.fetchImpl,
    useTauriHttp: appService.appPlatform === 'tauri',
  });
  if (signal?.aborted) throw makeAbortError();

  const dir = getLegadoAudioOfflineDir(bookHash);
  await appService.createDir(dir, 'Books', true);
  await appService.writeFile(getLegadoOfflineChapterPath(bookHash, chapterIndex), 'Books', bytes);

  const entry: LegadoOfflineChapterEntry = {
    chapterIndex,
    mimeType,
    size: bytes.byteLength,
    ...(sourceId ? { sourceId } : {}),
    savedAt: Date.now(),
  };

  await withIndexLock(bookHash, async () => {
    const existing =
      (await loadLegadoOfflineIndex(appService, bookHash)) ?? emptyIndex(workId, sourceId);
    existing.workId = workId;
    if (sourceId) existing.sourceId = sourceId;
    existing.chapters[String(chapterIndex)] = entry;
    await saveLegadoOfflineIndex(appService, bookHash, existing);
  });

  return entry;
}

/**
 * Downloads multiple chapters with bounded concurrency (default 2) and full
 * AbortSignal cancellation. Already-cached chapters for the same sourceId are skipped.
 */
export async function downloadLegadoAudioChapters(
  appService: Pick<AppService, 'exists' | 'readFile' | 'writeFile' | 'createDir' | 'appPlatform'>,
  params: {
    bookHash: string;
    workId: string;
    sourceId?: string;
    chapterIndices: number[];
    concurrency?: number;
    signal?: AbortSignal;
    fetchImpl?: typeof fetch;
    onProgress?: (progress: LegadoOfflineBatchProgress) => void;
  },
): Promise<{ saved: number[]; failed: number[] }> {
  const { bookHash, workId, sourceId, signal, onProgress } = params;
  const unique = Array.from(new Set(params.chapterIndices)).filter(
    (idx) => Number.isInteger(idx) && idx >= 0,
  );
  const concurrency = Math.max(1, Math.min(4, params.concurrency ?? OFFLINE_DOWNLOAD_CONCURRENCY));
  const cached = await getLegadoOfflineCachedIndices(appService, bookHash, sourceId);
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
