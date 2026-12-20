import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import type { Book, PairedAudiobook } from '@/types/book';
import type { BookDoc } from '@/libs/document';

vi.mock('@/components/Dialog', () => ({
  default: ({ title, children }: { title: string; children: ReactNode }) => (
    <div role='dialog' aria-label={title}>
      {children}
    </div>
  ),
}));

const mocks = vi.hoisted(() => ({
  saveConfig: vi.fn(
    async (_env: unknown, _key: string, _cfg: { audiobook?: PairedAudiobook }) => {},
  ),
  setConfig: vi.fn(),
  getConfig: vi.fn(() => ({ audiobook: undefined as PairedAudiobook | undefined, updatedAt: 1 })),
  getBookData: vi.fn(() => ({ book: { hash: 'eb1', title: 'My Ebook', format: 'EPUB' } })),
  setViewSettings: vi.fn(),
  getViewSettings: vi.fn(() => undefined),
  fetchWorkAudioManifest: vi.fn(),
}));

vi.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => (key: string, params?: Record<string, unknown>) => {
    if (!params) return key;
    return Object.entries(params).reduce(
      (acc, [k, v]) => acc.replaceAll(`{{${k}}}`, String(v)),
      key,
    );
  },
}));

vi.mock('@/hooks/useFileSelector', () => ({
  useFileSelector: () => ({ selectFiles: vi.fn() }),
}));

const appService = {
  isIOSApp: false,
  isMobileApp: false,
  appPlatform: 'web',
  loadLibraryBooks: vi.fn(async () => [] as Book[]),
  createDir: vi.fn(async () => {}),
  writeFile: vi.fn(async () => {}),
  copyFile: vi.fn(async () => {}),
  deleteFile: vi.fn(async () => {}),
  deleteDir: vi.fn(async () => {}),
};

vi.mock('@/context/EnvContext', () => ({
  useEnv: () => ({ envConfig: { getAppService: async () => appService }, appService }),
}));

vi.mock('@/store/bookDataStore', () => ({
  useBookDataStore: (selector: (s: Record<string, unknown>) => unknown) =>
    selector({
      getConfig: mocks.getConfig,
      getBookData: mocks.getBookData,
      setConfig: mocks.setConfig,
      saveConfig: mocks.saveConfig,
    }),
}));

vi.mock('@/store/readerStore', () => ({
  useReaderStore: {
    getState: () => ({
      getViewSettings: mocks.getViewSettings,
      setViewSettings: mocks.setViewSettings,
    }),
  },
}));

vi.mock('@/store/settingsStore', () => ({
  useSettingsStore: () => ({ settings: {} }),
}));

vi.mock('@/services/audiobook/preview', () => ({
  AudiobookPreviewPlayer: class {
    async toggle() {
      return false;
    }
    async stop() {}
    async dispose() {}
  },
}));

vi.mock('@/services/bookroom/discoverApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/bookroom/discoverApi')>();
  return {
    ...actual,
    fetchWorkAudioManifest: mocks.fetchWorkAudioManifest,
  };
});

import AudiobookPairingDialog from '@/app/reader/components/audiobook/AudiobookPairingDialog';
import { useLibraryStore } from '@/store/libraryStore';

describe('AudiobookPairingDialog with LEGADOAUDIO', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    const legadoBook: Book = {
      hash: 'aud1',
      format: 'LEGADOAUDIO',
      filePath: 'bookroom-audio://wk_pair_1',
      title: 'Paired Legado Audio',
      author: 'Narrator X',
      metadata: {
        title: 'Paired Legado Audio',
        author: 'Narrator X',
        language: 'zh',
        workId: 'wk_pair_1',
        chapterCount: 2,
      },
      createdAt: 0,
      updatedAt: 0,
    };
    useLibraryStore.setState({ library: [legadoBook], libraryLoaded: true });
    mocks.fetchWorkAudioManifest.mockResolvedValue({
      workId: 'wk_pair_1',
      bookHash: 'aud1',
      title: 'Paired Legado Audio',
      author: 'Narrator X',
      sourceId: 'src_audio',
      bookUrl: 'https://a/1',
      totalChapters: 2,
      lastCheckedAt: 1,
      lastUpdatedAt: 1,
      chapters: [
        { index: 0, title: 'Chapter 1', chapterUrl: 'u0' },
        { index: 1, title: 'Chapter 2', chapterUrl: 'u1' },
      ],
    });
  });

  afterEach(() => {
    cleanup();
    useLibraryStore.setState({ library: [], libraryLoaded: false });
  });

  it('lists shelved LEGADOAUDIO books and saves a legado-audio pairing source', async () => {
    const bookDoc = {
      toc: [
        { id: 0, label: 'Ch 1', href: 'ch1.xhtml' },
        { id: 1, label: 'Ch 2', href: 'ch2.xhtml' },
      ],
    } as unknown as BookDoc;
    const onClose = vi.fn();

    render(<AudiobookPairingDialog bookKey='eb1-k' bookDoc={bookDoc} onClose={onClose} />);

    await waitFor(() => expect(screen.getByText('Choose from BookRoom Audiobooks')).toBeTruthy());
    fireEvent.click(screen.getByText('Choose from BookRoom Audiobooks'));
    await waitFor(() => expect(screen.getByText('Paired Legado Audio')).toBeTruthy());

    fireEvent.click(screen.getByText('Paired Legado Audio'));
    await waitFor(() => expect(mocks.fetchWorkAudioManifest).toHaveBeenCalledWith('wk_pair_1'));
    await waitFor(() => expect(screen.getByText('Review Mapping')).toBeTruthy());

    fireEvent.click(screen.getByText('Review Mapping'));
    await waitFor(() => expect(screen.getByText('Pair Audiobook')).toBeTruthy());

    fireEvent.click(screen.getByRole('button', { name: 'Pair Audiobook' }));
    await waitFor(() => expect(mocks.saveConfig).toHaveBeenCalled());

    const saved = mocks.saveConfig.mock.calls[0]![2].audiobook as PairedAudiobook;
    expect(saved.source?.kind).toBe('legado-audio');
    if (saved.source?.kind === 'legado-audio') {
      expect(saved.source.workId).toBe('wk_pair_1');
      expect(saved.source.chapters).toHaveLength(2);
    }
    expect(saved.mappings).toEqual([
      { ebookChapterId: 'ch1.xhtml', audioChapterId: 'legado-audio:0' },
      { ebookChapterId: 'ch2.xhtml', audioChapterId: 'legado-audio:1' },
    ]);
    expect(onClose).toHaveBeenCalled();
  });
});
