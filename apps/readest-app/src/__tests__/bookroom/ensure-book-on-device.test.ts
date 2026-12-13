// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Book } from '@/types/book';
import type { EnvConfigType } from '@/services/environment';

const mocks = vi.hoisted(() => ({
  fetchServerSyncBook: vi.fn(),
  getValidAccessToken: vi.fn(),
  getBookByHash: vi.fn(),
  upsertBook: vi.fn(async () => {}),
  updateBook: vi.fn(async () => {}),
  isBookAvailable: vi.fn(),
  downloadBook: vi.fn(async () => {}),
}));

vi.mock('@/services/bookroom/api', () => ({
  fetchServerSyncBook: (...args: unknown[]) => mocks.fetchServerSyncBook(...args),
}));
vi.mock('@/services/bookroom/session', () => ({
  getValidAccessToken: () => mocks.getValidAccessToken(),
}));
vi.mock('@/store/libraryStore', () => ({
  useLibraryStore: {
    getState: () => ({
      getBookByHash: mocks.getBookByHash,
      upsertBook: mocks.upsertBook,
      updateBook: mocks.updateBook,
    }),
  },
}));

import { ensureBookRoomBookOnDevice } from '@/services/bookroom/openBook';

const makeBook = (hash: string, extra: Partial<Book> = {}): Book =>
  ({ hash, title: hash, format: 'EPUB', ...extra }) as Book;

const envConfig = {
  getAppService: async () => ({
    isBookAvailable: mocks.isBookAvailable,
    downloadBook: mocks.downloadBook,
  }),
} as unknown as EnvConfigType;

describe('ensureBookRoomBookOnDevice', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getValidAccessToken.mockResolvedValue('token');
    mocks.upsertBook.mockResolvedValue(undefined);
    mocks.updateBook.mockResolvedValue(undefined);
    mocks.downloadBook.mockResolvedValue(undefined);
  });

  it('returns an already-present local book without touching the network', async () => {
    const book = makeBook('h-local');
    mocks.getBookByHash.mockReturnValue(book);
    mocks.isBookAvailable.mockResolvedValue(true);

    await expect(ensureBookRoomBookOnDevice(envConfig, 'h-local')).resolves.toBe(book);
    expect(mocks.fetchServerSyncBook).not.toHaveBeenCalled();
    expect(mocks.downloadBook).not.toHaveBeenCalled();
  });

  it('adopts a freshly imported BookRoom row and downloads its file', async () => {
    const remote = makeBook('h-new');
    // Absent before adoption, present (as the upserted row) afterwards.
    mocks.getBookByHash.mockReturnValueOnce(undefined).mockReturnValue(remote);
    mocks.fetchServerSyncBook.mockResolvedValue(remote);
    mocks.isBookAvailable.mockResolvedValue(false);

    const onProgress = vi.fn();
    const book = await ensureBookRoomBookOnDevice(envConfig, 'h-new', onProgress);

    expect(mocks.fetchServerSyncBook).toHaveBeenCalledWith('h-new');
    expect(mocks.upsertBook).toHaveBeenCalledWith(envConfig, remote);
    expect(mocks.downloadBook).toHaveBeenCalledWith(remote, false, false, onProgress);
    expect(book).toBe(remote);
    expect(book?.downloadedAt).toBeTypeOf('number');
    // The fresh row is now in the library, so the download result updates it.
    expect(mocks.updateBook).toHaveBeenCalledWith(envConfig, remote);
  });

  it('downloads an already-shelved row whose file is not on this device', async () => {
    const book = makeBook('h-shelved', { uploadedAt: Date.now() });
    mocks.getBookByHash.mockReturnValue(book);
    mocks.isBookAvailable.mockResolvedValue(false);

    await expect(ensureBookRoomBookOnDevice(envConfig, 'h-shelved')).resolves.toBe(book);
    // No server row refetch: the library already carries the authoritative row.
    expect(mocks.fetchServerSyncBook).not.toHaveBeenCalled();
    expect(mocks.downloadBook).toHaveBeenCalledWith(book, false, false, undefined);
    expect(mocks.updateBook).toHaveBeenCalledWith(envConfig, book);
  });

  it('does not revive a deleted local row from the shelf', async () => {
    const deleted = makeBook('h-del', { deletedAt: Date.now() });
    const remote = makeBook('h-del');
    mocks.getBookByHash.mockReturnValue(deleted);
    mocks.fetchServerSyncBook.mockResolvedValue(remote);
    mocks.isBookAvailable.mockResolvedValue(true);

    await expect(ensureBookRoomBookOnDevice(envConfig, 'h-del')).resolves.toBe(remote);
    expect(mocks.upsertBook).toHaveBeenCalledWith(envConfig, remote);
  });

  it('returns null while signed out', async () => {
    mocks.getBookByHash.mockReturnValue(undefined);
    mocks.getValidAccessToken.mockResolvedValue(null);

    await expect(ensureBookRoomBookOnDevice(envConfig, 'h-x')).resolves.toBeNull();
    expect(mocks.fetchServerSyncBook).not.toHaveBeenCalled();
  });

  it('returns null when the server does not know the hash', async () => {
    mocks.getBookByHash.mockReturnValue(undefined);
    mocks.fetchServerSyncBook.mockResolvedValue(null);

    await expect(ensureBookRoomBookOnDevice(envConfig, 'h-missing')).resolves.toBeNull();
    expect(mocks.upsertBook).not.toHaveBeenCalled();
  });
});
