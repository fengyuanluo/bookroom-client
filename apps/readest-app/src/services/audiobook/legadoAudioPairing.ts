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

// Track the last object URL created for an offline web chapter during Read-Along
// so it is revoked cleanly when moving to the next chapter.
let activeNarrationRevoke: (() => void) | null = null;
const lastFallbacks = new Map<string, string>();

const releaseActiveNarrationUrl = (): void => {
  if (activeNarrationRevoke) {
    try {
      activeNarrationRevoke();
    } catch {}
    activeNarrationRevoke = null;
  }
};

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

  if (options?.forceRelay) {
    const cachedRelay = lastFallbacks.get(href);
    if (cachedRelay) {
      lastFallbacks.delete(href);
      return cachedRelay;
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
  });

  releaseActiveNarrationUrl();
  activeNarrationRevoke = resolved.revoke ?? null;

  if (resolved.fallbackUrl) {
    lastFallbacks.set(href, resolved.fallbackUrl);
  } else {
    lastFallbacks.delete(href);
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
  const cached = lastFallbacks.get(href);
  if (cached) {
    lastFallbacks.delete(href);
    return cached;
  }
  const parsed = parseLegadoPairedChapterHref(href);
  if (!parsed) return null;
  return await resolveLegadoNarrationUrl(appService, source, href, { forceRelay: true }).catch(
    () => null,
  );
};
