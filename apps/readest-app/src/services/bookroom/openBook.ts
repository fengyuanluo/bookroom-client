// Bring a BookRoom-origin book onto this device before the reader opens it.
//
// A book imported or found on the server is a `books` row plus a stored file;
// the local library only learns about it on the next sync pass. Opening
// `/reader?ids=<hash>` straight from `/book` (or a handoff deep link) therefore
// used to fail `initViewState` with "Book not found" and bounce to `/library`.
// This walks the same steps the shelf's own open path takes: adopt the
// authoritative row, then download the file on demand.

import type { Book } from '@/types/book';
import type { EnvConfigType } from '@/services/environment';
import type { ProgressHandler } from '@/utils/transfer';
import { useLibraryStore } from '@/store/libraryStore';
import { useSettingsStore } from '@/store/settingsStore';
import { fetchServerSyncBook } from './api';
import * as bookroomSession from './session';

/**
 * Resolve `hash` in the local library, hydrating the row from BookRoom when it
 * is absent, then make sure its file is on this device.
 *
 * Returns the ready-to-open Book, or null when the hash is unknown to both the
 * local library and the signed-in account (or nobody is signed in).
 */
export async function ensureBookRoomBookOnDevice(
  envConfig: EnvConfigType,
  hash: string,
  onProgress?: ProgressHandler,
): Promise<Book | null> {
  if (!hash) return null;
  const appService = await envConfig.getAppService();
  // `<Reader />` gates its first render on `settings.globalReadSettings`, and
  // this open path is reached from `/book` before any page has read settings
  // (a session that never visited `/library`). Hydrate here as well so the
  // reader paints on its very first frame instead of after a mount effect.
  if (!useSettingsStore.getState().settings.globalReadSettings) {
    try {
      useSettingsStore.getState().setSettings(await appService.loadSettings());
    } catch (error) {
      // Never fail the open over it: the reader's own `useLibrary` mount
      // retries the read, and a missing settings file must not block a book.
      console.warn('[openBook] Failed to load settings before opening:', error);
    }
  }
  let book = useLibraryStore.getState().getBookByHash(hash);
  if (!book || book.deletedAt) {
    const token = await bookroomSession.getValidAccessToken();
    if (!token) return null;
    const remote = await fetchServerSyncBook(hash);
    if (!remote) return null;
    book = remote;
    await useLibraryStore.getState().upsertBook(envConfig, book);
  }

  if (await appService.isBookAvailable(book)) return book;

  // The file comes from BookRoom's storage; signed out there is nothing to ask.
  if (!(await bookroomSession.getValidAccessToken())) return null;

  await appService.downloadBook(book, false, false, onProgress);
  book.downloadedAt = book.downloadedAt ?? Date.now();
  if (useLibraryStore.getState().getBookByHash(hash)) {
    await useLibraryStore.getState().updateBook(envConfig, book);
  } else {
    await useLibraryStore.getState().upsertBook(envConfig, book);
  }
  return book;
}
