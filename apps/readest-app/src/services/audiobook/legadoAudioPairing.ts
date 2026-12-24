// Pairing an ebook in `/reader` with a shelved BookRoom Legado audiobook (`LEGADOAUDIO`).
//
// Each Legado chapter is addressed synthetically as `bookroom-audio://<workId>#<chapterIndex>`
// with duration 0 (unknown until played). At narration time, `resolveLegadoNarrationUrls`
// runs the same 3-tier hybrid resolver (offline -> direct/mediaProxy -> relayUrl) used by
// `/player`, so Read-Along never probes 500-3,000 chapters up front.

import { resolveLegadoChapterUrls } from './LegadoAudiobookController';
import {
  fetchWorkAudioManifest,
  resolveWorkAudioChapter,
  type WorkAudioManifest,
} from '@/services/bookroom/discoverApi';
import { getLegadoOfflineChapterUrl } from '@/services/bookroom/legadoAudioOffline';
import * as bookroomSession from '@/services/bookroom/session';
import type {
  AudiobookChapter,
  AudiobookFile,
  Book,
  PairedAudiobookLegadoAudioSource,
} from '@/types/book';
import type { AppService } from '@/types/system';
import { getLegadoAudioWorkId, LEGADO_AUDIO_FILE_SCHEME } from '@/utils/audiobook';

export const LEGADO_PAIRED_FILE_PREFIX = 'legado-audio:';

export interface LegadoPairingSource {
  title?: string;
  narrator?: string;
  files: AudiobookFile[];
  chapters: AudiobookChapter[];
  source: PairedAudiobookLegadoAudioSource;
}

export const makeLegadoPairedChapterHref = (workId: string, chapterIndex: number): string =>
  `${LEGADO_AUDIO_FILE_SCHEME}${workId}#${chapterIndex}`;

export const parseLegadoPairedChapterHref = (
  href: string | undefined,
): { workId: string; chapterIndex: number } | null => {
  if (!href || !href.startsWith(LEGADO_AUDIO_FILE_SCHEME)) return null;
  const rest = href.slice(LEGADO_AUDIO_FILE_SCHEME.length);
  const hashIdx = rest.lastIndexOf('#');
  if (hashIdx <= 0) return null;
  const workId = rest.slice(0, hashIdx).trim();
  const chapterIndex = Number.parseInt(rest.slice(hashIdx + 1), 10);
  if (!workId || !Number.isInteger(chapterIndex) || chapterIndex < 0) return null;
  return { workId, chapterIndex };
};

/** Library `LEGADOAUDIO` books that can be paired for Read-Along. */
export const listPairableLegadoAudioBooks = (library: Book[]): Book[] =>
  library
    .filter(
      (book) =>
        !book.deletedAt && book.format === 'LEGADOAUDIO' && getLegadoAudioWorkId(book) !== null,
    )
    .sort((a, b) => a.title.localeCompare(b.title));

export const buildLegadoPairingSource = (manifest: WorkAudioManifest): LegadoPairingSource => {
  if (!manifest.chapters || manifest.chapters.length === 0) {
    throw new Error('This audiobook has no audio chapters.');
  }
  const files: AudiobookFile[] = manifest.chapters.map((chapter) => ({
    id: `${LEGADO_PAIRED_FILE_PREFIX}${chapter.index}`,
    name: chapter.title,
    path: makeLegadoPairedChapterHref(manifest.workId, chapter.index),
    duration: 0,
  }));
  const chapters: AudiobookChapter[] = manifest.chapters.map((chapter) => ({
    id: `${LEGADO_PAIRED_FILE_PREFIX}${chapter.index}`,
    fileId: `${LEGADO_PAIRED_FILE_PREFIX}${chapter.index}`,
    label: chapter.title.trim() || `Chapter ${chapter.index + 1}`,
    start: 0,
    end: 0,
  }));
  return {
    ...(manifest.title ? { title: manifest.title } : {}),
    ...(manifest.author ? { narrator: manifest.author } : {}),
    files,
    chapters,
    source: {
      kind: 'legado-audio',
      workId: manifest.workId,
      bookHash: manifest.bookHash,
      ...(manifest.sourceId ? { sourceId: manifest.sourceId } : {}),
      chapters: manifest.chapters.map((ch) => ({
        index: ch.index,
        title: ch.title,
      })),
    },
  };
};

export const loadLegadoPairingSource = async (book: Book): Promise<LegadoPairingSource> => {
  const workId = getLegadoAudioWorkId(book);
  if (!workId) throw new Error('Audiobook work id not found');
  const manifest = await fetchWorkAudioManifest(workId);
  return buildLegadoPairingSource(manifest);
};

const FALLBACK_EXPIRY_MARGIN_MS = 30_000;
const MAX_ACTIVE_NARRATION_REVOKES = 16;

interface CachedFallbackEntry {
  url: string;
  expiresAt: number;
}

// Track object URLs created for offline web chapters per account+chapter key so
// previewing or resolving another chapter/book never revokes an active session.
const activeNarrationRevokes = new Map<string, () => void>();
const lastFallbacks = new Map<string, CachedFallbackEntry>();

const getOptionalSessionExport = <T>(key: string): T | undefined => {
  try {
    if (!(key in bookroomSession)) return undefined;
    return (bookroomSession as Record<string, unknown>)[key] as T;
  } catch {
    return undefined;
  }
};

const getAccountScope = (): string => {
  const getServerUrlFn =
    getOptionalSessionExport<typeof bookroomSession.getServerUrl>('getServerUrl');
  const getSessionFn = getOptionalSessionExport<typeof bookroomSession.getSession>('getSession');
  const server = typeof getServerUrlFn === 'function' ? (getServerUrlFn() ?? '') : '';
  const userId = typeof getSessionFn === 'function' ? (getSessionFn()?.user?.id ?? '') : '';
  return `${server}\0${userId}`;
};

const makeFallbackKey = (source: PairedAudiobookLegadoAudioSource, href: string): string =>
  `${getAccountScope()}\0${source.sourceId ?? ''}\0${href}`;

const makeRevokeKey = (source: PairedAudiobookLegadoAudioSource, href: string): string =>
  `${getAccountScope()}\0${source.bookHash}\0${href}`;

const safeRevoke = (fn?: (() => void) | null): void => {
  if (!fn) return;
  try {
    fn();
  } catch {}
};

const trackNarrationRevoke = (key: string, revoke?: () => void): void => {
  const previous = activeNarrationRevokes.get(key);
  if (previous) {
    activeNarrationRevokes.delete(key);
    safeRevoke(previous);
  }
  if (!revoke) return;
  activeNarrationRevokes.set(key, revoke);
  while (activeNarrationRevokes.size > MAX_ACTIVE_NARRATION_REVOKES) {
    const oldestKey = activeNarrationRevokes.keys().next().value;
    if (oldestKey === undefined) break;
    const oldestRevoke = activeNarrationRevokes.get(oldestKey);
    activeNarrationRevokes.delete(oldestKey);
    safeRevoke(oldestRevoke);
  }
};

export const revokeLegadoNarrationUrls = (bookHash?: string): void => {
  if (!bookHash) {
    for (const revoke of activeNarrationRevokes.values()) {
      safeRevoke(revoke);
    }
    activeNarrationRevokes.clear();
    return;
  }
  const needle = `\0${bookHash}\0`;
  for (const [key, revoke] of [...activeNarrationRevokes.entries()]) {
    if (key.includes(needle)) {
      activeNarrationRevokes.delete(key);
      safeRevoke(revoke);
    }
  }
};

const resetPairingSessionState = (): void => {
  lastFallbacks.clear();
  revokeLegadoNarrationUrls();
};

const onAccountResetFn =
  getOptionalSessionExport<typeof bookroomSession.onAccountReset>('onAccountReset');
if (typeof onAccountResetFn === 'function') {
  onAccountResetFn(resetPairingSessionState);
}

export const resolveLegadoNarrationUrl = async (
  appService: Pick<
    AppService,
    'exists' | 'readFile' | 'resolveFilePath' | 'appPlatform' | 'isIOSApp'
  >,
  source: PairedAudiobookLegadoAudioSource,
  href: string,
  options?: { forceRelay?: boolean },
): Promise<string> => {
  const parsed = parseLegadoPairedChapterHref(href);
  if (!parsed) throw new Error('Invalid Legado audio chapter reference');

  const fallbackKey = makeFallbackKey(source, href);
  const revokeKey = makeRevokeKey(source, href);

  if (options?.forceRelay) {
    const cachedRelay = lastFallbacks.get(fallbackKey);
    if (cachedRelay) {
      lastFallbacks.delete(fallbackKey);
      if (cachedRelay.url && Date.now() < cachedRelay.expiresAt - FALLBACK_EXPIRY_MARGIN_MS) {
        return cachedRelay.url;
      }
    }
  } else {
    // Check offline cache BEFORE network resolve so offline Read-Along works without connectivity.
    const offline = await getLegadoOfflineChapterUrl(
      appService,
      source.bookHash,
      parsed.chapterIndex,
      {
        sourceId: source.sourceId,
        preferFilePath: Boolean(appService.isIOSApp),
      },
    ).catch(() => null);
    if (offline?.url) {
      trackNarrationRevoke(revokeKey, offline.revoke);
      lastFallbacks.delete(fallbackKey);
      return offline.url;
    }
  }

  const playback = await resolveWorkAudioChapter(
    parsed.workId,
    parsed.chapterIndex,
    options?.forceRelay ? { forceRefresh: true } : undefined,
  );
  const resolved = await resolveLegadoChapterUrls({
    appService,
    bookHash: source.bookHash,
    chapterIndex: parsed.chapterIndex,
    playback,
    sourceId: source.sourceId,
    forceRelay: options?.forceRelay,
    skipOffline: Boolean(options?.forceRelay),
  });

  trackNarrationRevoke(revokeKey, resolved.revoke);

  if (resolved.fallbackUrl) {
    lastFallbacks.set(fallbackKey, {
      url: resolved.fallbackUrl,
      expiresAt: playback.expiresAt,
    });
  } else {
    lastFallbacks.delete(fallbackKey);
  }
  return resolved.primaryUrl;
};

export const resolveLegadoNarrationFallbackUrl = async (
  appService: Pick<
    AppService,
    'exists' | 'readFile' | 'resolveFilePath' | 'appPlatform' | 'isIOSApp'
  >,
  source: PairedAudiobookLegadoAudioSource,
  href: string,
): Promise<string | null> => {
  const fallbackKey = makeFallbackKey(source, href);
  const cached = lastFallbacks.get(fallbackKey);
  if (cached) {
    lastFallbacks.delete(fallbackKey);
    if (cached.url && Date.now() < cached.expiresAt - FALLBACK_EXPIRY_MARGIN_MS) {
      return cached.url;
    }
  }
  const parsed = parseLegadoPairedChapterHref(href);
  if (!parsed) return null;
  return await resolveLegadoNarrationUrl(appService, source, href, { forceRelay: true }).catch(
    () => null,
  );
};
