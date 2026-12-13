// @vitest-environment node
// Opening a book that the shelf knows about but this device has not downloaded
// yet must fetch it from BookRoom instead of failing with "Book not found".
import { beforeEach, describe, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  ensureBookRoomBookOnDevice: vi.fn(),
  isBookAvailable: vi.fn(),
}));

vi.mock('@/store/bookDataStore', async () => {
  const { create } = await import('zustand');
  return {
    useBookDataStore: create<{ booksData: Record<string, unknown> }>(() => ({ booksData: {} })),
  };
});
vi.mock('@/store/settingsStore', () => {
  const { create } = require('zustand');
  return {
    useSettingsStore: create(() => ({ settings: { globalViewSettings: {} } })),
  };
});
vi.mock('@/store/libraryStore', () => {
  const { create } = require('zustand');
  return {
    useLibraryStore: create(() => ({
      library: [],
      getBookByHash: vi.fn(),
    })),
  };
});
vi.mock('@/services/bookroom/openBook', () => ({
  ensureBookRoomBookOnDevice: (...args: unknown[]) => mocks.ensureBookRoomBookOnDevice(...args),
}));
vi.mock('@/utils/misc', () => ({ uniqueId: vi.fn(() => 'uid') }));
vi.mock('@/services/nav', () => ({ updateToc: vi.fn() }));
vi.mock('@/utils/book', () => ({
  formatTitle: vi.fn((t: string) => t),
  getMetadataHash: vi.fn(() => 'meta'),
  getPrimaryLanguage: vi.fn(() => 'en'),
}));
vi.mock('@/utils/path', () => ({ getBaseFilename: vi.fn((n: string) => n) }));
vi.mock('@/services/constants', () => ({ SUPPORTED_LANGNAMES: {} }));
vi.mock('@/libs/document', () => ({ DocumentLoader: vi.fn() }));
vi.mock('@/services/opds/pseStream', () => ({
  isPseStreamFileName: () => false,
  openPseStreamBook: vi.fn(),
  parsePseStreamFileName: vi.fn(),
}));
vi.mock('@/services/rss/feedBookUrl', () => ({ isFeedBookUrl: () => false }));
vi.mock('@/services/rss/feedReader', () => ({ openFeedBookDoc: vi.fn() }));

import { useReaderStore } from '@/store/readerStore';
import { useLibraryStore } from '@/store/libraryStore';

const book = { hash: 'cloud', format: 'EPUB', title: 'Cloud Book', remote: 'bookroom' };

const openWith = async (available: boolean) => {
  mocks.isBookAvailable.mockResolvedValue(available);
  mocks.ensureBookRoomBookOnDevice.mockResolvedValue(book);
  vi.mocked(useLibraryStore.getState().getBookByHash).mockReturnValue(book as never);
  const envConfig = {
    getAppService: async () => ({
      isBookAvailable: (...args: unknown[]) => mocks.isBookAvailable(...args),
      loadBookContent: async () => {
        throw new Error('Book file not found');
      },
      resolveNativeBookFilePath: async () => null,
      loadBookConfig: async () => ({ viewSettings: {} }),
    }),
  };
  // The mocked loader has no readable file, so the open itself rejects after
  // the hydration step this test asserts on; record the state and swallow it.
  try {
    await useReaderStore.getState().initViewState(envConfig as never, 'cloud', 'cloud-1');
  } catch {
    /* expected */
  }
  return envConfig;
};

describe('readerStore fetches a shelved but undownloaded BookRoom book', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useReaderStore.setState({ viewStates: {}, bookKeys: [] });
  });

  test('downloads it before loading', async () => {
    const envConfig = await openWith(false);

    expect(mocks.isBookAvailable).toHaveBeenCalledWith(book);
    expect(mocks.ensureBookRoomBookOnDevice).toHaveBeenCalledWith(envConfig, 'cloud');
  });

  test('does not refetch a book whose file is already here', async () => {
    await openWith(true);

    expect(mocks.ensureBookRoomBookOnDevice).not.toHaveBeenCalled();
  });
});
