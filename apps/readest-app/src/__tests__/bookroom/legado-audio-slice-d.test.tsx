import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { LegadoAudiobookController } from '@/services/audiobook/LegadoAudiobookController';
import type { WorkAudioManifest } from '@/services/bookroom/discoverApi';

const envMocks = vi.hoisted(() => ({
  appService: {
    appPlatform: 'web' as const,
    isIOSApp: false,
    exists: vi.fn(async () => false),
    readFile: vi.fn(async () => ''),
    writeFile: vi.fn(async () => {}),
    createDir: vi.fn(async () => {}),
    deleteFile: vi.fn(async () => {}),
    deleteDir: vi.fn(async () => {}),
  },
}));

const offlineMocks = vi.hoisted(() => ({
  getLegadoOfflineCachedIndices: vi.fn(async () => new Set<number>()),
  downloadLegadoAudioChapter: vi.fn(),
  downloadLegadoAudioChapters: vi.fn(async () => ({
    saved: [] as number[],
    failed: [] as number[],
  })),
  deleteLegadoOfflineChapter: vi.fn(async () => {}),
  clearLegadoOfflineCache: vi.fn(async () => {}),
}));

const discoverMocks = vi.hoisted(() => ({
  streamDiscoverSearch: vi.fn(),
  mergeDiscoverSearchWorks: vi.fn((_prev, next) => next),
}));

vi.mock('@/context/EnvContext', () => ({
  useEnv: () => ({
    envConfig: { getAppService: async () => envMocks.appService },
    appService: envMocks.appService,
  }),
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

vi.mock('@/services/bookroom/legadoAudioOffline', () => offlineMocks);
vi.mock('@/services/bookroom/discoverApi', () => discoverMocks);
vi.mock('react-virtuoso', () => ({
  Virtuoso: ({
    totalCount,
    itemContent,
    initialTopMostItemIndex,
  }: {
    totalCount: number;
    itemContent: (index: number) => React.ReactNode;
    initialTopMostItemIndex?: number;
  }) => (
    <div data-testid='virtuoso' data-initial-index={String(initialTopMostItemIndex ?? 0)}>
      {Array.from({ length: totalCount }, (_, i) => (
        <div key={i}>{itemContent(i)}</div>
      ))}
    </div>
  ),
}));
vi.mock('@/components/Dialog', () => ({
  default: ({
    isOpen,
    title,
    children,
  }: {
    isOpen: boolean;
    title?: string;
    children: React.ReactNode;
  }) =>
    isOpen ? (
      <div role='dialog' aria-label={title}>
        {children}
      </div>
    ) : null,
}));

import {
  LegadoChaptersSheet,
  LegadoSwitchSourceDialog,
} from '@/app/player/components/LegadoAudioDialogs';

const makeController = (manifest: WorkAudioManifest, activeIndex: number) =>
  ({
    getManifest: () => manifest,
    getChapterIndex: () => activeIndex,
    switchSource: vi.fn(async () => manifest),
  }) as unknown as LegadoAudiobookController;

describe('LegadoAudioDialogs hardening (C4-06, C4-07, E2-06)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    offlineMocks.getLegadoOfflineCachedIndices.mockResolvedValue(new Set());
  });

  afterEach(cleanup);

  it('finds active position by chapter.index for sparse indices and passes AbortSignal to single-chapter download', async () => {
    const manifest: WorkAudioManifest = {
      workId: 'wk_sparse',
      bookHash: 'h_sparse',
      title: 'Sparse Audio',
      sourceId: 'src-1',
      bookUrl: 'https://src-1/book',
      totalChapters: 3,
      lastCheckedAt: 1,
      lastUpdatedAt: 1,
      chapters: [
        { index: 10, title: 'Ch 10', chapterUrl: 'u10' },
        { index: 20, title: 'Ch 20', chapterUrl: 'u20' },
        { index: 30, title: 'Ch 30', chapterUrl: 'u30' },
      ],
    };

    let receivedSignal: AbortSignal | undefined;
    let resolveDownload!: () => void;
    offlineMocks.downloadLegadoAudioChapter.mockImplementation(
      (_svc: unknown, params: { signal?: AbortSignal }) => {
        receivedSignal = params.signal;
        return new Promise((resolve) => {
          resolveDownload = () =>
            resolve({ chapterIndex: 20, size: 4, savedAt: Date.now(), sourceId: 'src-1' });
        });
      },
    );

    const { unmount } = render(
      <LegadoChaptersSheet
        bookHash='h_sparse'
        controller={makeController(manifest, 20)}
        onSelectChapter={vi.fn()}
      />,
    );

    // Clicking "Cache next 20" slices from position 1 (index 20), not offset 20!
    fireEvent.click(screen.getByRole('button', { name: 'Cache next 20' }));
    await waitFor(() =>
      expect(offlineMocks.downloadLegadoAudioChapters).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          bookUrl: 'https://src-1/book',
          chapterIndices: [20, 30],
        }),
      ),
    );

    // Single-chapter download receives an AbortSignal and aborts cleanly on unmount.
    const cacheBtns = screen.getAllByRole('button', { name: 'Cache chapter offline' });
    fireEvent.click(cacheBtns[1]!);
    await waitFor(() => expect(offlineMocks.downloadLegadoAudioChapter).toHaveBeenCalledTimes(1));
    expect(receivedSignal).toBeInstanceOf(AbortSignal);
    expect(receivedSignal?.aborted).toBe(false);

    unmount();
    expect(receivedSignal?.aborted).toBe(true);
    resolveDownload();
  });

  it('clears stale candidates/error/loading when LegadoSwitchSourceDialog opens with empty bookTitle (C4-07)', async () => {
    const manifest: WorkAudioManifest = {
      workId: 'wk_1',
      bookHash: 'h_1',
      title: 'Initial Title',
      sourceId: 'src-1',
      bookUrl: 'https://src-1/book',
      totalChapters: 1,
      lastCheckedAt: 1,
      lastUpdatedAt: 1,
      chapters: [{ index: 0, title: 'Ch 1', chapterUrl: 'u0' }],
    };

    discoverMocks.streamDiscoverSearch.mockImplementationOnce(
      async (
        _q: string,
        _opts: unknown,
        onEvent: (evt: { type: 'results'; delta: boolean; items: unknown[] }) => void,
      ) => {
        onEvent({
          type: 'results',
          delta: false,
          items: [
            {
              key: 'k1',
              name: 'Initial Title',
              sourceType: 1,
              origins: [
                {
                  sourceId: 'src-2',
                  sourceName: 'Audio Candidate 2',
                  sourceType: 1,
                  bookUrl: 'https://src-2/book',
                },
              ],
            },
          ],
        });
      },
    );

    const controller = makeController(manifest, 0);
    const { rerender } = render(
      <LegadoSwitchSourceDialog
        isOpen
        bookTitle='Initial Title'
        controller={controller}
        onClose={vi.fn()}
      />,
    );

    await waitFor(() => expect(screen.getByText('Audio Candidate 2')).toBeTruthy());

    // Re-open with empty bookTitle -> stale candidate must be cleared immediately.
    rerender(
      <LegadoSwitchSourceDialog isOpen bookTitle='   ' controller={controller} onClose={vi.fn()} />,
    );
    await waitFor(() => expect(screen.queryByText('Audio Candidate 2')).toBeNull());
    expect(screen.getByText('No alternative audio sources found')).toBeTruthy();
  });
});
