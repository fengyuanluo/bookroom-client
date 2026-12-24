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
  downloadBook: vi.fn<
    (
      book: Book,
      onlyCover?: boolean,
      redownload?: boolean,
      onProgress?: (p: { progress: number; total: number; transferSpeed: number }) => void,
      signal?: AbortSignal,
    ) => Promise<void>
  >(async () => {}),
  loadSettings: vi.fn(),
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

import {
  abortBookDownloadsForAccount,
  ensureBookRoomBookOnDevice,
} from '@/services/bookroom/openBook';
import { useSettingsStore } from '@/store/settingsStore';
import type { SystemSettings } from '@/types/settings';

const makeBook = (hash: string, extra: Partial<Book> = {}): Book =>
  ({ hash, title: hash, format: 'EPUB', ...extra }) as Book;

const loadedSettings = () =>
  ({ version: 1, globalReadSettings: { themeMode: 0 } }) as unknown as SystemSettings;

const envConfig = {
  getAppService: async () => ({
    isBookAvailable: mocks.isBookAvailable,
    downloadBook: mocks.downloadBook,
    loadSettings: mocks.loadSettings,
  }),
} as unknown as EnvConfigType;

describe('ensureBookRoomBookOnDevice', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    abortBookDownloadsForAccount();
    mocks.getValidAccessToken.mockResolvedValue('token');
    mocks.upsertBook.mockResolvedValue(undefined);
    mocks.updateBook.mockResolvedValue(undefined);
    mocks.downloadBook.mockResolvedValue(undefined);
    mocks.loadSettings.mockReset().mockResolvedValue(loadedSettings());
    useSettingsStore.setState({ settings: {} as SystemSettings });
  });

  // `/book` → "Start reading" navigates straight to `/reader`, whose first
  // render is gated on `settings.globalReadSettings`; the open path must not
  // rely on `/library` having hydrated the store first.
  it('hydrates global settings on the way to the reader', async () => {
    const book = makeBook('h-cold');
    mocks.getBookByHash.mockReturnValue(book);
    mocks.isBookAvailable.mockResolvedValue(true);

    await ensureBookRoomBookOnDevice(envConfig, 'h-cold');

    expect(mocks.loadSettings).toHaveBeenCalledTimes(1);
    expect(useSettingsStore.getState().settings.globalReadSettings).toBeDefined();
  });

  it('keeps already-hydrated settings without re-reading them', async () => {
    const book = makeBook('h-warm');
    mocks.getBookByHash.mockReturnValue(book);
    mocks.isBookAvailable.mockResolvedValue(true);
    useSettingsStore.setState({ settings: loadedSettings() });

    await ensureBookRoomBookOnDevice(envConfig, 'h-warm');

    expect(mocks.loadSettings).not.toHaveBeenCalled();
    expect(useSettingsStore.getState().settings.globalReadSettings).toBeDefined();
  });

  it('returns an already-present local book without touching the network', async () => {
    const book = makeBook('h-local');
    mocks.getBookByHash.mockReturnValue(book);
    mocks.isBookAvailable.mockResolvedValue(true);

    await expect(ensureBookRoomBookOnDevice(envConfig, 'h-local')).resolves.toBe(book);
    expect(mocks.fetchServerSyncBook).not.toHaveBeenCalled();
    expect(mocks.downloadBook).not.toHaveBeenCalled();
  });

  it('adopts a freshly imported BookRoom row, downloads its file, and forwards progress', async () => {
    const remote = makeBook('h-new');
    // Absent before adoption, present (as the upserted row) afterwards.
    mocks.getBookByHash.mockReturnValueOnce(undefined).mockReturnValue(remote);
    mocks.fetchServerSyncBook.mockResolvedValue(remote);
    mocks.isBookAvailable.mockResolvedValue(false);
    mocks.downloadBook.mockImplementationOnce(async (_b, _oc, _rd, cb) => {
      cb?.({ progress: 512, total: 1024, transferSpeed: 256 });
    });

    const onProgress = vi.fn();
    const book = await ensureBookRoomBookOnDevice(envConfig, 'h-new', onProgress);

    expect(mocks.fetchServerSyncBook).toHaveBeenCalledWith('h-new', expect.any(AbortSignal));
    expect(mocks.upsertBook).toHaveBeenCalledWith(envConfig, remote);
    expect(mocks.downloadBook).toHaveBeenCalledWith(
      remote,
      false,
      false,
      expect.any(Function),
      expect.any(AbortSignal),
    );
    expect(onProgress).toHaveBeenCalledWith({ progress: 512, total: 1024, transferSpeed: 256 });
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
    expect(mocks.downloadBook).toHaveBeenCalledWith(
      book,
      false,
      false,
      expect.any(Function),
      expect.any(AbortSignal),
    );
    expect(mocks.updateBook).toHaveBeenCalledWith(envConfig, book);
  });

  it('coalesces concurrent calls for the same hash and fans progress to all subscribers', async () => {
    const remote = makeBook('h-dup', { remote: 'bookroom', coverHash: 'c1', metaHash: 'm1' });
    mocks.getBookByHash.mockReturnValue(remote);
    mocks.isBookAvailable.mockResolvedValue(false);

    let releaseDownload!: () => void;
    let progressCb:
      | ((p: { progress: number; total: number; transferSpeed: number }) => void)
      | undefined;
    mocks.downloadBook.mockImplementationOnce(async (_b, _oc, _rd, cb) => {
      progressCb = cb;
      await new Promise<void>((resolve) => {
        releaseDownload = resolve;
      });
    });

    const p1 = vi.fn();
    const p2 = vi.fn();
    const c1 = new AbortController();
    const req1 = ensureBookRoomBookOnDevice(envConfig, 'h-dup', p1, c1.signal);
    const req2 = ensureBookRoomBookOnDevice(envConfig, 'h-dup', p2);

    await vi.waitFor(() => expect(progressCb).toBeDefined());
    progressCb?.({ progress: 100, total: 200, transferSpeed: 50 });

    // Aborting only the first subscriber must NOT cancel the shared download for subscriber 2.
    c1.abort();
    await expect(req1).rejects.toMatchObject({ name: 'AbortError' });

    progressCb?.({ progress: 200, total: 200, transferSpeed: 50 });
    releaseDownload();
    await expect(req2).resolves.toBe(remote);
    expect(mocks.downloadBook).toHaveBeenCalledTimes(1);
    expect(p1).toHaveBeenCalledTimes(1);
    expect(p2).toHaveBeenCalledTimes(2);
  });

  it('refreshes stale BookRoom rows missing coverHash/metaHash', async () => {
    const stale = makeBook('h-stale', { remote: 'bookroom' });
    const fresh = makeBook('h-stale', {
      remote: 'bookroom',
      coverHash: 'cov-new',
      metaHash: 'meta-new',
    });
    mocks.getBookByHash.mockReturnValue(stale);
    mocks.fetchServerSyncBook.mockResolvedValueOnce(fresh);
    mocks.isBookAvailable.mockResolvedValue(true);

    await expect(ensureBookRoomBookOnDevice(envConfig, 'h-stale')).resolves.toBe(fresh);
    expect(mocks.fetchServerSyncBook).toHaveBeenCalledWith('h-stale', expect.any(AbortSignal));
    expect(mocks.upsertBook).toHaveBeenCalledWith(envConfig, fresh);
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
