import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook } from '@testing-library/react';
import type { Book } from '@/types/book';
import { BOOKS_PULL_VISIBILITY_STALE_MS } from '@/services/constants';

const appService = vi.hoisted(() => ({
  saveLibraryBooks: vi.fn(async () => {}),
  generateCoverImageUrl: vi.fn(async () => 'blob:cover'),
  downloadBookCovers: vi.fn(async (_books: Book[]) => {}),
}));

const syncState = vi.hoisted(() => ({
  useSyncInited: true,
  syncedBooks: null as Book[] | null,
  syncBooks: vi.fn(async (_books?: Book[], _op?: string, _since?: number) => 0),
  lastSyncedAtBooks: 0,
}));

const mockUser = vi.hoisted(() => ({ id: 'user-1' }));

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
  useSync: () => syncState,
}));
vi.mock('@/services/sync/cloudSyncProvider', () => ({
  isReadestCloudEnabled: () => true,
  getActiveFileSyncBackends: () => [],
}));
vi.mock('@/services/sync/file/runLibrarySync', () => ({
  runFileLibrarySyncPass: vi.fn(async () => null),
}));

const { useBooksSync } = await import('@/app/library/hooks/useBooksSync');
const { useLibraryStore } = await import('@/store/libraryStore');

const setVisibility = (state: DocumentVisibilityState) => {
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => state,
  });
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  syncState.useSyncInited = true;
  syncState.syncedBooks = null;
  syncState.lastSyncedAtBooks = 0;
  setVisibility('visible');
  useLibraryStore.setState({ library: [], libraryLoaded: true, isSyncing: false });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('useBooksSync lazy refresh policy', () => {
  it('pulls once on mount and again on visibilitychange only when > 5 minutes stale (no focus spam)', async () => {
    const { unmount } = renderHook(() => useBooksSync());
    await act(async () => {
      await Promise.resolve();
    });
    expect(syncState.syncBooks).toHaveBeenCalledTimes(1);

    // Focus events and visibilitychange within 5 minutes do NOT trigger redundant pulls.
    vi.advanceTimersByTime(BOOKS_PULL_VISIBILITY_STALE_MS - 10_000);
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      document.dispatchEvent(new Event('visibilitychange'));
      await Promise.resolve();
    });
    expect(syncState.syncBooks).toHaveBeenCalledTimes(1);

    // Hidden visibilitychange after > 5 minutes is ignored.
    vi.advanceTimersByTime(20_000);
    setVisibility('hidden');
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await Promise.resolve();
    });
    expect(syncState.syncBooks).toHaveBeenCalledTimes(1);

    // Returning to visible after > 5 minutes triggers one lazy refresh.
    setVisibility('visible');
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await Promise.resolve();
    });
    expect(syncState.syncBooks).toHaveBeenCalledTimes(2);

    // Unmount cleans up listeners cleanly.
    unmount();
    vi.advanceTimersByTime(BOOKS_PULL_VISIBILITY_STALE_MS + 10_000);
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await Promise.resolve();
    });
    expect(syncState.syncBooks).toHaveBeenCalledTimes(2);
  });

  it('does NOT run periodic polling timers while idle on the page', async () => {
    renderHook(() => useBooksSync());
    await act(async () => {
      await Promise.resolve();
    });
    expect(syncState.syncBooks).toHaveBeenCalledTimes(1);

    // Even after 30 minutes idle with no visibilitychange, zero background polling fires.
    await act(async () => {
      vi.advanceTimersByTime(30 * 60 * 1000);
      await Promise.resolve();
    });
    expect(syncState.syncBooks).toHaveBeenCalledTimes(1);
  });

  it('does not attach listeners before libraryLoaded is true', async () => {
    useLibraryStore.setState({ library: [], libraryLoaded: false, isSyncing: false });
    renderHook(() => useBooksSync());
    await act(async () => {
      vi.advanceTimersByTime(BOOKS_PULL_VISIBILITY_STALE_MS + 10_000);
      document.dispatchEvent(new Event('visibilitychange'));
      await Promise.resolve();
    });
    expect(syncState.syncBooks).not.toHaveBeenCalled();
  });
});
