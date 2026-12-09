// @vitest-environment happy-dom
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

import type { Book, BookDataRecord } from '@/types/book';
import { LibrarySortByType } from '@/types/settings';
import {
  isAbortError,
  mergeSyncedBooksBatch,
  readLibrarySwrSnapshot,
  writeLibrarySwrSnapshot,
} from '@/app/library/utils/mergeSyncedBooks';
import { pullBooksPaged, type PullBooksPagedBatchInfo } from '@/hooks/useSync';
import { fetchWithTimeout } from '@/utils/fetch';
import BackgroundSyncBadge from '@/app/library/components/BackgroundSyncBadge';
import { HomeBooksToolbar } from '@/app/library/components/LibraryDiscoveryPanel';
import { useLibraryStore } from '@/store/libraryStore';

const appService = vi.hoisted(() => ({
  saveLibraryBooks: vi.fn(async () => {}),
  generateCoverImageUrl: vi.fn(async (book: Book) => `https://covers.local/${book.hash}`),
  downloadBookCovers: vi.fn(async (_books: Book[]) => {}),
}));

const lazyHarness = vi.hoisted(() => ({
  pullBooksLazy: vi.fn(),
}));

const mockUser = vi.hoisted(() => ({ id: 'user-lazy-1' }));

vi.mock('@/context/AuthContext', () => ({
  useAuth: () => ({ user: mockUser }),
}));
vi.mock('@/context/EnvContext', () => ({
  useEnv: () => ({ envConfig: {}, appService }),
}));
vi.mock('@/context/SyncContext', () => ({
  useSyncContext: () => ({ syncClient: {} }),
}));
vi.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => (key: string, params?: Record<string, string | number>) => {
    if (!params) return key;
    return key.replace(/\{\{(\w+)\}\}/g, (_m, k) => String(params[k] ?? ''));
  },
}));
vi.mock('@/hooks/useSync', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/hooks/useSync')>();
  return {
    ...actual,
    useSync: () => ({
      useSyncInited: true,
      syncedBooks: null,
      syncedBooksIsFullPull: false,
      syncBooks: vi.fn(async () => 0),
      pullBooksLazy: (...args: unknown[]) => lazyHarness.pullBooksLazy(...args),
      lastSyncedAtBooks: 0,
    }),
  };
});
vi.mock('@/services/sync/cloudSyncProvider', () => ({
  isReadestCloudEnabled: () => true,
  getActiveFileSyncBackends: () => [],
}));
vi.mock('@/services/sync/file/runLibrarySync', () => ({
  runFileLibrarySyncPass: vi.fn(async () => null),
}));

const { useBooksSync } = await import('@/app/library/hooks/useBooksSync');

const makeBook = (hash: string, overrides: Partial<Book> = {}): Book =>
  ({
    hash,
    title: `Book ${hash}`,
    author: 'Author A',
    format: 'EPUB',
    remote: 'bookroom',
    createdAt: 1000,
    updatedAt: 1000,
    uploadedAt: 1000,
    deletedAt: null,
    ...overrides,
  }) as Book;

const makeRecord = (hash: string, syncedMs: number): BookDataRecord =>
  ({
    book_hash: hash,
    title: `Server ${hash}`,
    author: 'Author S',
    format: 'EPUB',
    synced_at: new Date(syncedMs).toISOString(),
    updated_at: new Date(syncedMs).toISOString(),
    uploaded_at: new Date(syncedMs).toISOString(),
  }) as unknown as BookDataRecord;

function LazyHomeHarness() {
  const { pullLibrary, cancelSync } = useBooksSync();
  const books = useLibraryStore((s) => s.visibleLibrary);
  const [sortBy, setSortBy] = useState<LibrarySortByType>(LibrarySortByType.Updated);
  const [asc, setAsc] = useState(false);
  const [viewMode, setViewMode] = useState<'grid' | 'list'>('grid');

  return (
    <div data-view-mode={viewMode}>
      <BackgroundSyncBadge onCancel={cancelSync} onRetry={() => void pullLibrary(false, false)} />
      <HomeBooksToolbar
        bookCount={books.length}
        sortBy={sortBy}
        sortAscending={asc}
        onChangeSort={(by, nextAsc) => {
          setSortBy(by);
          setAsc(nextAsc);
        }}
      />
      <button
        type='button'
        data-testid='toggle-view-mode'
        onClick={() => setViewMode((m) => (m === 'grid' ? 'list' : 'grid'))}
      >
        Toggle View
      </button>
      <div data-testid='book-wall' data-sort-by={sortBy} data-sort-asc={String(asc)}>
        {books.map((b) => (
          <div key={b.hash} className='book-item' data-book-hash={b.hash}>
            {b.title}
          </div>
        ))}
      </div>
    </div>
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
  useLibraryStore.getState().resetBackgroundSync();
  useLibraryStore.setState({
    library: [],
    visibleLibrary: [],
    libraryLoaded: true,
    isSyncing: false,
    isPullingLibrary: false,
    syncProgress: 0,
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('Background lazy sync (SWR, slow 5x800ms batches, non-blocking UI, cancellation, idempotency)', () => {
  it('renders cached SWR books in < 1s while 5 slow batches (800ms each) stream in without blocking sort/view interactions', async () => {
    // 1. Seed 3 cached books before mount (stale-while-revalidate)
    const cached = [makeBook('cached-1'), makeBook('cached-2'), makeBook('cached-3')];
    writeLibrarySwrSnapshot(mockUser.id, cached);
    expect(readLibrarySwrSnapshot(mockUser.id)).toHaveLength(3);
    useLibraryStore.getState().setLibrary(cached);

    // Server holds 3 cached books + 10 new books streamed in 5 slow batches (800ms per batch = 4000ms total)
    const serverBatches: Book[][] = [
      [
        makeBook('cached-1', { title: 'Cached 1 Updated', updatedAt: 2000 }),
        makeBook('srv-1'),
        makeBook('srv-2'),
      ],
      [makeBook('srv-3'), makeBook('srv-4')],
      [makeBook('srv-5'), makeBook('srv-6')],
      [makeBook('srv-7'), makeBook('srv-8')],
      [makeBook('srv-9'), makeBook('srv-10')],
    ];
    const serverTotal = 13; // 3 cached + 10 new (batch 1 overlaps cached-1 -> must NOT duplicate!)

    lazyHarness.pullBooksLazy.mockImplementation(
      async (
        _since: number | undefined,
        opts?: {
          signal?: AbortSignal;
          onBatch?: (books: Book[], info: PullBooksPagedBatchInfo) => Promise<void>;
        },
      ) => {
        const seen = new Set<string>();
        let loaded = 0;
        for (let i = 0; i < serverBatches.length; i++) {
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(resolve, 800);
            opts?.signal?.addEventListener(
              'abort',
              () => {
                clearTimeout(timer);
                const err = new Error('Aborted');
                err.name = 'AbortError';
                reject(err);
              },
              { once: true },
            );
          }).catch((err) => {
            if (isAbortError(err)) {
              throw err;
            }
          });
          if (opts?.signal?.aborted) {
            return {
              syncedCount: loaded,
              complete: false,
              batchCount: i,
              hashes: seen,
              cancelled: true,
            };
          }
          const batch = serverBatches[i]!;
          for (const b of batch) seen.add(b.hash);
          loaded = seen.size;
          await opts?.onBatch?.(batch, {
            batchIndex: i + 1,
            loadedCount: loaded,
            cursor: 2000 + i * 1000,
            totalCount: serverTotal,
          });
        }
        return {
          syncedCount: loaded,
          complete: false,
          batchCount: serverBatches.length,
          hashes: seen,
          cancelled: false,
        };
      },
    );

    const t0 = performance.now();
    const { container } = render(<LazyHomeHarness />);
    const firstPaintMs = performance.now() - t0;

    // Assertion 1: First paint completes in < 1s with cached books immediately visible and ZERO blocking overlay
    expect(firstPaintMs).toBeLessThan(1000);
    expect(container.querySelectorAll('.book-item')).toHaveLength(3);
    expect(screen.queryByTestId('blocking-loading-overlay')).toBeNull();

    // Assertion 2: Background sync badge appears non-blockingly while slow batches are in flight
    await waitFor(() => expect(screen.getByTestId('background-sync-badge')).toBeTruthy());

    // Assertion 3: User can click SortMenu and toggle view mode MID-SYNC without any blocking!
    fireEvent.click(screen.getByRole('button', { name: 'Sort by' }));
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Title' }));
    expect(screen.getByTestId('book-wall').getAttribute('data-sort-by')).toBe(
      LibrarySortByType.Title,
    );
    fireEvent.click(screen.getByTestId('toggle-view-mode'));
    expect(container.firstElementChild?.getAttribute('data-view-mode')).toBe('list');

    // Assertion 4: Batch 1 arrives around ~800ms and updates books incrementally before all 5 finish
    await waitFor(
      () => expect(container.querySelectorAll('.book-item').length).toBeGreaterThanOrEqual(5),
      {
        timeout: 2500,
      },
    );
    expect(screen.getByTestId('background-sync-bar').getAttribute('data-sync-batches')).not.toBe(
      '0',
    );

    // Assertion 5: All 5 batches complete -> exact serverTotal (13), ZERO duplicates, badge clears cleanly
    await waitFor(
      () => expect(container.querySelectorAll('.book-item')).toHaveLength(serverTotal),
      {
        timeout: 7000,
      },
    );
    await waitFor(() => expect(screen.queryByTestId('background-sync-badge')).toBeNull(), {
      timeout: 2000,
    });

    const finalHashes = useLibraryStore.getState().visibleLibrary.map((b) => b.hash);
    expect(finalHashes).toHaveLength(serverTotal);
    expect(new Set(finalHashes).size).toBe(serverTotal);
    expect(useLibraryStore.getState().backgroundSync.batchCount).toBe(5);
  }, 15_000);

  it('cancels in-flight multi-batch sync immediately via Cancel button or unmount without zombie requests', async () => {
    let observedSignal: AbortSignal | undefined;
    lazyHarness.pullBooksLazy.mockImplementation(
      async (_since: number | undefined, opts?: { signal?: AbortSignal }) => {
        observedSignal = opts?.signal;
        return new Promise((resolve) => {
          opts?.signal?.addEventListener(
            'abort',
            () =>
              resolve({
                syncedCount: 0,
                complete: false,
                batchCount: 1,
                hashes: new Set(),
                cancelled: true,
              }),
            { once: true },
          );
        });
      },
    );

    render(<LazyHomeHarness />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Cancel sync' })).toBeTruthy());

    fireEvent.click(screen.getByRole('button', { name: 'Cancel sync' }));
    expect(observedSignal?.aborted).toBe(true);
    await waitFor(() => expect(screen.queryByTestId('background-sync-badge')).toBeNull());
  });

  it('surfaces non-blocking error badge with Retry button and recovers on retry', async () => {
    lazyHarness.pullBooksLazy
      .mockResolvedValueOnce({
        syncedCount: 0,
        complete: false,
        batchCount: 0,
        hashes: new Set(),
        cancelled: false,
        error: 'Request timed out',
      })
      .mockResolvedValueOnce({
        syncedCount: 1,
        complete: false,
        batchCount: 1,
        hashes: new Set(['recovered-1']),
        cancelled: false,
      });

    render(<LazyHomeHarness />);
    await waitFor(() =>
      expect(screen.getByTestId('background-sync-bar').getAttribute('data-sync-status')).toBe(
        'error',
      ),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.queryByTestId('background-sync-badge')).toBeNull());
    expect(lazyHarness.pullBooksLazy).toHaveBeenCalledTimes(2);
  });

  it('pullBooksPaged streams batches, yields between batches, and aborts cleanly via AbortSignal', async () => {
    const controller = new AbortController();
    const receivedBatches: number[] = [];
    const pages = [
      [makeRecord('p1', 1000), makeRecord('p2', 2000)],
      [makeRecord('p3', 3000), makeRecord('p4', 4000)],
      [makeRecord('p5', 5000)],
    ];

    await expect(
      pullBooksPaged(
        async (_since, _limit, sig) => {
          if (sig?.aborted) throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
          return pages.shift() ?? [];
        },
        0,
        undefined,
        2,
        undefined,
        {
          signal: controller.signal,
          onBatch: (_batch, info) => {
            receivedBatches.push(info.batchIndex);
            if (info.batchIndex === 2) controller.abort();
          },
        },
      ),
    ).rejects.toThrow();

    expect(receivedBatches).toEqual([1, 2]);
    // Page 3 was never requested after abort!
    expect(pages).toHaveLength(1);
  });

  it('mergeSyncedBooksBatch is idempotent and reconciles local deletions vs server tombstones without conflict', () => {
    const existing: Book[] = [
      makeBook('keep-1', { title: 'Old Title', updatedAt: 1000 }),
      makeBook('local-del', { updatedAt: 2000, deletedAt: 5000 }),
      makeBook('srv-del', { updatedAt: 3000, deletedAt: null }),
      makeBook('local-only', { remote: 'local', title: 'Local Copy', updatedAt: 1000 }),
    ];

    const incoming: Book[] = [
      // Duplicate incoming rows for same hash -> keep fresher
      makeBook('keep-1', { title: 'Older', updatedAt: 1500 }),
      makeBook('keep-1', { title: 'Newest', updatedAt: 2500 }),
      // Stale cloud row must NOT resurrect locally deleted book (deletedAt=5000 > updatedAt=3000)
      makeBook('local-del', { title: 'Stale Cloud', updatedAt: 3000, deletedAt: null }),
      // Newer server tombstone cleanly deletes srv-del
      makeBook('srv-del', { updatedAt: 6000, deletedAt: 6000 }),
      // Must NOT hijack remote='local'
      makeBook('local-only', { title: 'Cloud Hijack', updatedAt: 9000 }),
      // New cloud book
      makeBook('brand-new', { title: 'Brand New', updatedAt: 4000 }),
    ];

    const pass1 = mergeSyncedBooksBatch(existing, incoming, { now: 10_000 });
    const pass2 = mergeSyncedBooksBatch(pass1.merged, incoming, { now: 10_001 });

    expect(pass1.merged.map((b) => b.hash)).toEqual([
      'keep-1',
      'local-del',
      'srv-del',
      'local-only',
      'brand-new',
    ]);
    expect(pass2.merged).toHaveLength(5);
    expect(new Set(pass2.merged.map((b) => b.hash)).size).toBe(5);
    expect(pass1.merged.find((b) => b.hash === 'keep-1')?.title).toBe('Newest');
    expect(pass1.merged.find((b) => b.hash === 'local-del')?.deletedAt).toBe(5000);
    expect(pass1.merged.find((b) => b.hash === 'srv-del')?.deletedAt).toBe(6000);
    expect(pass1.merged.find((b) => b.hash === 'local-only')?.title).toBe('Local Copy');
  });

  it('fetchWithTimeout propagates external AbortSignal immediately', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((_url, init) => {
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const err = new Error('Aborted');
          err.name = 'AbortError';
          reject(err);
        });
      });
    });

    try {
      const controller = new AbortController();
      const promise = fetchWithTimeout(
        'https://example.test/api/sync',
        { signal: controller.signal },
        15_000,
      );
      controller.abort();
      await expect(promise).rejects.toMatchObject({ name: 'AbortError' });
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
