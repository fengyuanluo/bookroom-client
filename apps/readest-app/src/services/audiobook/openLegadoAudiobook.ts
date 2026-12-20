// Opens a playback session for a BookRoom Legado streaming audiobook (`LEGADOAUDIO`).
//
// Fetches `WorkAudioManifest` in one single request, resumes from the book's
// persisted `(chapterIndex, offsetSec)` position, drives HTMLAudioClock (or
// NativeAudiobookClock on iOS Tauri), and claims the controller on the shared
// TTSSessionManager slot.

import { HtmlAudioClock } from './AudiobookClock';
import {
  LegadoAudiobookController,
  asLegadoAudiobookController,
} from './LegadoAudiobookController';
import { NativeAudiobookClock } from './NativeAudiobookClock';
import { fetchWorkAudioManifest, type WorkAudioManifest } from '@/services/bookroom/discoverApi';
import { ttsSessionManager } from '@/services/tts/TTSSessionManager';
import type { TTSMediaBridgeMeta } from '@/services/tts/ttsMediaBridge';
import { useLibraryStore } from '@/store/libraryStore';
import type { Book } from '@/types/book';
import type { AppService } from '@/types/system';
import { getLegadoAudioWorkId, makeLegadoAudioFilePath } from '@/utils/audiobook';
import { eventDispatcher } from '@/utils/event';
import { stubTranslation as _, uniqueId } from '@/utils/misc';

const PERSIST_THROTTLE_MS = 15_000;

export interface LegadoAudiobookSession {
  bookKey: string;
  controller: LegadoAudiobookController;
}

const resolveInitialPosition = (
  book: Book,
  totalChapters: number,
): { chapterIndex: number; offsetSec: number } => {
  if (totalChapters <= 0) return { chapterIndex: 0, offsetSec: 0 };
  const saved = book.metadata?.legadoAudioPosition;
  if (
    saved &&
    Number.isInteger(saved.chapterIndex) &&
    saved.chapterIndex >= 0 &&
    saved.chapterIndex < totalChapters
  ) {
    return {
      chapterIndex: saved.chapterIndex,
      offsetSec: Number.isFinite(saved.offsetSec) && saved.offsetSec >= 0 ? saved.offsetSec : 0,
    };
  }
  const progressChapter = book.progress?.[0] ?? 0;
  if (progressChapter >= 1) {
    return {
      chapterIndex: Math.min(progressChapter - 1, totalChapters - 1),
      offsetSec: 0,
    };
  }
  return { chapterIndex: 0, offsetSec: 0 };
};

const makeProgressSaver = (appService: AppService, bookHash: string, workId: string) => {
  let lastPersistAt = 0;
  return (chapterIndex: number, offsetSec: number, totalChapters: number, force: boolean): void => {
    const { library, setLibrary } = useLibraryStore.getState();
    const idx = library.findIndex((b) => b.hash === bookHash);
    if (idx === -1) return;
    const now = Date.now();
    const existing = library[idx]!;
    const progress: [number, number] = [
      Math.min(chapterIndex + 1, Math.max(totalChapters, 1)),
      Math.max(totalChapters, 1),
    ];
    const nextMetadata = {
      title: existing.metadata?.title ?? existing.title,
      author: existing.metadata?.author ?? existing.author,
      language: existing.metadata?.language ?? '',
      ...existing.metadata,
      workId,
      filePath: makeLegadoAudioFilePath(workId),
      chapterCount: totalChapters,
      legadoAudioPosition: { chapterIndex, offsetSec: Math.round(offsetSec) },
    };
    const newLibrary = library.slice();
    newLibrary[idx] = {
      ...existing,
      filePath: makeLegadoAudioFilePath(workId),
      progress,
      metadata: nextMetadata,
      updatedAt: now,
      ...(force ? { metadataUpdatedAt: now } : {}),
    };
    setLibrary(newLibrary);

    if (force || now - lastPersistAt >= PERSIST_THROTTLE_MS) {
      lastPersistAt = now;
      Promise.resolve(appService.saveLibraryBooks(newLibrary)).catch(console.warn);
    }
  };
};

const syncManifestToLibrary = (
  appService: AppService,
  bookHash: string,
  manifest: WorkAudioManifest,
): void => {
  const { library, setLibrary } = useLibraryStore.getState();
  const idx = library.findIndex((b) => b.hash === bookHash);
  if (idx === -1) return;
  const now = Date.now();
  const existing = library[idx]!;
  const newLibrary = library.slice();
  newLibrary[idx] = {
    ...existing,
    filePath: makeLegadoAudioFilePath(manifest.workId),
    coverHash: manifest.coverHash ?? existing.coverHash,
    metadata: {
      title: existing.metadata?.title ?? manifest.title,
      author: existing.metadata?.author ?? manifest.author ?? '',
      language: existing.metadata?.language ?? '',
      ...existing.metadata,
      workId: manifest.workId,
      filePath: makeLegadoAudioFilePath(manifest.workId),
      sourceId: manifest.sourceId,
      chapterCount: manifest.totalChapters,
    },
    updatedAt: now,
    metadataUpdatedAt: now,
  };
  setLibrary(newLibrary);
  Promise.resolve(appService.saveLibraryBooks(newLibrary)).catch(console.warn);
};

export const openLegadoAudiobookSession = async (input: {
  appService: AppService;
  book: Book;
}): Promise<LegadoAudiobookSession | null> => {
  const { appService, book } = input;
  const workId = getLegadoAudioWorkId(book);
  if (!workId) {
    eventDispatcher.dispatch('toast', {
      type: 'error',
      message: _('Unable to load audiobook details'),
    });
    return null;
  }

  const existing = ttsSessionManager.getSessionByHash(book.hash);
  const existingLegado = existing ? asLegadoAudiobookController(existing.controller) : null;
  if (existing && existingLegado && !existingLegado.terminated) {
    return { bookKey: existing.bookKey, controller: existingLegado };
  }

  let manifest: WorkAudioManifest;
  try {
    manifest = await fetchWorkAudioManifest(workId);
  } catch (error) {
    console.warn('[LegadoAudio] failed to fetch manifest:', error);
    eventDispatcher.dispatch('toast', {
      type: 'error',
      message: _('Unable to load audiobook details'),
    });
    return null;
  }

  if (!manifest.chapters || manifest.chapters.length === 0) {
    eventDispatcher.dispatch('toast', {
      type: 'error',
      message: _('No chapters found for this audiobook'),
    });
    return null;
  }

  const initialPos = resolveInitialPosition(book, manifest.chapters.length);
  const nativeClock = Boolean(appService.isIOSApp);
  const clock = nativeClock
    ? new NativeAudiobookClock({ queuesNext: false })
    : new HtmlAudioClock();

  const saveProgress = makeProgressSaver(appService, book.hash, manifest.workId);
  syncManifestToLibrary(appService, book.hash, manifest);

  const controller = new LegadoAudiobookController(
    manifest,
    clock,
    {
      appService,
      bookHash: book.hash,
      initialChapterIndex: initialPos.chapterIndex,
      initialOffsetSec: initialPos.offsetSec,
    },
    {
      onProgress: saveProgress,
      onManifestChange: (nextManifest) =>
        syncManifestToLibrary(appService, book.hash, nextManifest),
    },
  );

  const bookKey = `${book.hash}-${uniqueId()}`;
  const meta: TTSMediaBridgeMeta = {
    bookKey,
    title: manifest.title || book.title,
    author: manifest.author || book.author,
    coverImageUrl: book.coverImageUrl ?? null,
    metadataMode: 'chapter',
    ownsAudioFocus: nativeClock,
    getSectionLabel: () => controller.getCurrentChapter()?.title,
  };
  ttsSessionManager.claim(bookKey, controller, meta);

  return { bookKey, controller };
};
