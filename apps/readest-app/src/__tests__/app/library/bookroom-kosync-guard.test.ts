// @vitest-environment node
import { beforeEach, describe, expect, test, vi } from 'vitest';
import type { Book } from '@/types/book';
import type { EnvConfigType } from '@/services/environment';
import { useLibraryStore } from '@/store/libraryStore';

const makeBook = (over: Partial<Book> & { hash: string }): Book => ({
  format: 'EPUB',
  title: 'Test Book',
  author: 'Author',
  createdAt: 1,
  updatedAt: 1,
  ...over,
});

const makeEnvConfig = (saveLibraryBooks = vi.fn().mockResolvedValue(undefined)): EnvConfigType =>
  ({
    getAppService: async () => ({
      loadLibraryBooks: vi.fn().mockResolvedValue([]),
      saveLibraryBooks,
    }),
  }) as unknown as EnvConfigType;

describe('libraryStore.updateBooks BookRoom remote protection (CLI-SYNC-001)', () => {
  beforeEach(() => {
    useLibraryStore.getState().setLibrary([]);
  });

  test('protects live remote="bookroom" books from being overwritten to "opds:<id>" by incoming merges/replicas', async () => {
    const bookHash = 'a'.repeat(32);
    useLibraryStore.getState().setLibrary([
      makeBook({
        hash: bookHash,
        title: 'Three Body',
        remote: 'bookroom',
      }),
    ]);

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const saveLibraryBooks = vi.fn().mockResolvedValue(undefined);
    const envConfig = makeEnvConfig(saveLibraryBooks);

    await useLibraryStore.getState().updateBooks(envConfig, [
      makeBook({
        hash: bookHash,
        title: 'Three Body (Updated)',
        remote: 'opds:calibre-1' as Book['remote'],
      }),
    ]);

    const merged = useLibraryStore.getState().getBookByHash(bookHash);
    expect(merged?.remote).toBe('bookroom');
    expect(merged?.title).toBe('Three Body (Updated)');
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });
});
