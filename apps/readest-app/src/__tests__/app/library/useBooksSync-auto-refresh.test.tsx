import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook } from '@testing-library/react';
import type { Book } from '@/types/book';
import {
  BOOKS_PULL_FOREGROUND_THROTTLE_MS,
  BOOKS_PULL_PERIODIC_INTERVAL_MS,
} from '@/services/constants';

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

describe('useBooksSync auto-refresh', () => {
  it('pulls on focus/visibility/online with a shared throttle and skips hidden visibility', async () => {
    const { unmount } = renderHook(() => useBooksSync());
    // Flush initial mount pull.
    await act(async () => {
      await Promise.resolve();
    });
    expect(syncState.syncBooks).toHaveBeenCalledTimes(1);

    // Immediate focus right after the initial mount pull is suppressed by the
    // shared foreground throttle so opening the tab doesn't double-pull.
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      await Promise.resolve();
    });
    expect(syncState.syncBooks).toHaveBeenCalledTimes(1);

    // Once the throttle window elapses, focus triggers the next foreground pull.
    vi.advanceTimersByTime(BOOKS_PULL_FOREGROUND_THROTTLE_MS + 100);
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      await Promise.resolve();
    });
    expect(syncState.syncBooks).toHaveBeenCalledTimes(2);

    // Rapid visibilitychange + online within throttle window are suppressed.
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new Event('online'));
      await Promise.resolve();
    });
    expect(syncState.syncBooks).toHaveBeenCalledTimes(2);

    // After throttle window, hidden visibilitychange is still ignored.
    vi.advanceTimersByTime(BOOKS_PULL_FOREGROUND_THROTTLE_MS + 100);
    setVisibility('hidden');
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await Promise.resolve();
    });
    expect(syncState.syncBooks).toHaveBeenCalledTimes(2);

    // Returning to visible triggers a pull.
    setVisibility('visible');
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await Promise.resolve();
    });
    expect(syncState.syncBooks).toHaveBeenCalledTimes(3);

    // After unmount, listeners are cleaned up.
    unmount();
    vi.advanceTimersByTime(BOOKS_PULL_FOREGROUND_THROTTLE_MS + 100);
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      await Promise.resolve();
    });
    expect(syncState.syncBooks).toHaveBeenCalledTimes(3);
  });

  it('pulls on periodic interval only while document is visible', async () => {
    renderHook(() => useBooksSync());
    await act(async () => {
      await Promise.resolve();
    });
    expect(syncState.syncBooks).toHaveBeenCalledTimes(1);

    // Hidden tab skips periodic tick.
    setVisibility('hidden');
    await act(async () => {
      vi.advanceTimersByTime(BOOKS_PULL_PERIODIC_INTERVAL_MS);
      await Promise.resolve();
    });
    expect(syncState.syncBooks).toHaveBeenCalledTimes(1);

    // Visible tab runs periodic tick.
    setVisibility('visible');
    await act(async () => {
      vi.advanceTimersByTime(BOOKS_PULL_PERIODIC_INTERVAL_MS);
      await Promise.resolve();
    });
    expect(syncState.syncBooks).toHaveBeenCalledTimes(2);
  });

  it('does not attach listeners before libraryLoaded is true', async () => {
    useLibraryStore.setState({ library: [], libraryLoaded: false, isSyncing: false });
    renderHook(() => useBooksSync());
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      vi.advanceTimersByTime(BOOKS_PULL_PERIODIC_INTERVAL_MS);
      await Promise.resolve();
    });
    expect(syncState.syncBooks).not.toHaveBeenCalled();
  });
});
