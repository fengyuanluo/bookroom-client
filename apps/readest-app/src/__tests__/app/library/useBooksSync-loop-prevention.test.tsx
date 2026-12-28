// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import type { Book } from '@/types/book';
import type { PullBooksPagedBatchInfo } from '@/hooks/useSync';

const appService = vi.hoisted(() => ({
  saveLibraryBooks: vi.fn(async () => {}),
  generateCoverImageUrl: vi.fn(async (b: Book) => `blob:${b.hash}`),
  downloadBookCovers: vi.fn(async (_books: Book[]) => {}),
}));

const syncState = vi.hoisted(() => ({
  useSyncInited: true,
  syncedBooks: null as Book[] | null,
  syncedBooksIsFullPull: false,
  syncBooks: vi.fn(async (_books?: Book[], _op?: string, _since?: number) => 0),
  pullBooksLazy: vi.fn(),
  lastSyncedAtBooks: 1000,
}));

const stablePullBooksLazy = vi.hoisted(
  () =>
    (...args: unknown[]) =>
      syncState.pullBooksLazy(...args),
);

const mockUser = vi.hoisted(() => ({ id: 'user-loop-1' }));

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
  useTranslation: () => (text: string) => text,
}));
vi.mock('@/hooks/useSync', () => ({
  useSync: () => ({
    useSyncInited: syncState.useSyncInited,
    syncedBooks: syncState.syncedBooks,
    syncedBooksIsFullPull: syncState.syncedBooksIsFullPull,
    syncBooks: syncState.syncBooks,
    pullBooksLazy: stablePullBooksLazy,
    lastSyncedAtBooks: syncState.lastSyncedAtBooks,
  }),
}));
vi.mock('@/services/sync/cloudSyncProvider', () => ({
  isReadestCloudEnabled: () => true,
  getActiveFileSyncBackends: () => [],
}));
vi.mock('@/services/sync/file/runLibrarySync', () => ({
  runFileLibrarySyncPass: vi.fn(async () => null),
}));
vi.mock('@/services/constants', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/constants')>()),
  SYNC_BOOKS_INTERVAL_SEC: 0,
}));

const { useBooksSync } = await import('@/app/library/hooks/useBooksSync');
const { useLibraryStore } = await import('@/store/libraryStore');
const { SyncClient } = await import('@/libs/sync');
const bookroomSession = await import('@/services/bookroom/session');

const makeBook = (hash: string, overrides: Partial<Book> = {}): Book =>
  ({
    hash,
    title: `Book ${hash}`,
    author: 'Author',
    format: 'EPUB',
    remote: 'bookroom',
    createdAt: 1000,
    updatedAt: 1000,
    uploadedAt: 1000,
    syncedAt: 1000,
    deletedAt: null,
    ...overrides,
  }) as Book;

describe('useBooksSync loop prevention and SyncClient 403 auth retry', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    syncState.syncedBooks = null;
    syncState.syncedBooksIsFullPull = false;
    syncState.lastSyncedAtBooks = 1000;
    useLibraryStore.getState().resetBackgroundSync();
    useLibraryStore.setState({
      library: [],
      libraryLoaded: true,
      isSyncing: false,
      isPullingLibrary: false,
      syncProgress: 0,
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('does not trigger handleAutoSync or re-fire mount pullLibrary when pullBooksLazy streams batches and advances lastSyncedAtBooks', async () => {
    let rerenderHook!: () => void;
    syncState.pullBooksLazy.mockImplementationOnce(
      async (
        _since: number | undefined,
        opts?: {
          onBatch?: (books: Book[], info: PullBooksPagedBatchInfo) => Promise<void>;
        },
      ) => {
        await opts?.onBatch?.([makeBook('srv-1')], {
          batchIndex: 1,
          loadedCount: 1,
          cursor: 2000,
          totalCount: 2,
        });
        // Simulate lastSyncedAtBooks advancing mid-pull after page 1.
        syncState.lastSyncedAtBooks = 2000;
        rerenderHook();
        await opts?.onBatch?.([makeBook('srv-2')], {
          batchIndex: 2,
          loadedCount: 2,
          cursor: 3000,
          totalCount: 2,
        });
        syncState.lastSyncedAtBooks = 3000;
        rerenderHook();
        return {
          syncedCount: 2,
          complete: true,
          batchCount: 2,
          hashes: new Set(['srv-1', 'srv-2']),
          cancelled: false,
        };
      },
    );

    const { rerender } = renderHook(() => useBooksSync());
    rerenderHook = rerender;

    await waitFor(() => expect(useLibraryStore.getState().library).toHaveLength(2));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(syncState.pullBooksLazy).toHaveBeenCalledTimes(1);
    expect(syncState.syncBooks).not.toHaveBeenCalled();
    expect(useLibraryStore.getState().backgroundSync.status).toBe('idle');
  });

  it('persists partial batches and marks backgroundSync error when pullBooksLazy ends with partial error', async () => {
    syncState.pullBooksLazy.mockImplementationOnce(
      async (
        _since: number | undefined,
        opts?: {
          onBatch?: (books: Book[], info: PullBooksPagedBatchInfo) => Promise<void>;
        },
      ) => {
        await opts?.onBatch?.([makeBook('srv-partial-1')], {
          batchIndex: 1,
          loadedCount: 1,
          cursor: 2000,
          totalCount: 5,
        });
        return {
          syncedCount: 1,
          complete: false,
          batchCount: 1,
          hashes: new Set(['srv-partial-1']),
          cancelled: false,
          error: 'Request timed out',
        };
      },
    );

    renderHook(() => useBooksSync());

    await waitFor(() => expect(useLibraryStore.getState().backgroundSync.status).toBe('error'));
    expect(useLibraryStore.getState().library.map((b) => b.hash)).toEqual(['srv-partial-1']);
    expect(appService.saveLibraryBooks).toHaveBeenCalledTimes(1);
    expect(syncState.syncBooks).not.toHaveBeenCalled();
  });

  it('SyncClient retries once after refreshing on Readest 403 Not authenticated and distinguishes transient session unavailability', async () => {
    localStorage.setItem('bookroom:server', 'https://br.example.com');
    const mockFetch = vi.fn();
    vi.stubGlobal('fetch', mockFetch);

    // 1. 403 Not authenticated triggers refreshSession and succeeds on retry.
    const tokenSpy = vi
      .spyOn(bookroomSession, 'getValidAccessToken')
      .mockResolvedValueOnce('expired-tok')
      .mockResolvedValueOnce('fresh-tok');
    const refreshSpy = vi.spyOn(bookroomSession, 'refreshSession').mockResolvedValueOnce(true);
    mockFetch
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: 'Not authenticated' }), {
          status: 403,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ books: [], books_total: 0, configs: [], notes: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

    const client = new SyncClient();
    const res = await client.pullChanges(0, 'books', undefined, undefined, 150);
    expect(res.books).toEqual([]);
    expect(res.books_total).toBe(0);
    expect(refreshSpy).toHaveBeenCalledWith('expired-tok');
    expect(mockFetch).toHaveBeenCalledTimes(2);

    // 2. When getValidAccessToken returns null while a session is still stored
    // (transient network error during refresh), throw transient error instead of 'Not authenticated'.
    localStorage.setItem(
      'bookroom:session',
      JSON.stringify({
        accessToken: 'expired-tok',
        refreshToken: 'ref-1',
        expiresAt: Date.now() - 1000,
        user: { id: 'u1', username: 'alice', isAdmin: false, createdAt: '' },
      }),
    );
    tokenSpy.mockResolvedValueOnce(null);
    await expect(client.pullChanges(0, 'books')).rejects.toThrow(
      'Authentication temporarily unavailable',
    );
  });
});
