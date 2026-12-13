// @vitest-environment happy-dom
import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import type { Book } from '@/types/book';
import type { SystemSettings } from '@/types/settings';

const mocks = vi.hoisted(() => ({
  loadSettings: vi.fn(),
  loadLibraryBooks: vi.fn(),
}));

vi.mock('@/context/EnvContext', () => ({
  useEnv: () => ({
    envConfig: {
      getAppService: async () => ({
        loadSettings: mocks.loadSettings,
        loadLibraryBooks: mocks.loadLibraryBooks,
      }),
    },
  }),
}));

import { useLibrary } from '@/hooks/useLibrary';
import { useLibraryStore } from '@/store/libraryStore';
import { useSettingsStore } from '@/store/settingsStore';

const book = { hash: 'book-1', title: 'Book 1', format: 'EPUB' } as Book;
const loadedSettings = () =>
  ({ version: 1, globalReadSettings: { themeMode: 0 } }) as unknown as SystemSettings;

beforeEach(() => {
  mocks.loadSettings.mockReset().mockResolvedValue(loadedSettings());
  mocks.loadLibraryBooks.mockReset().mockResolvedValue([book]);
  useLibraryStore.setState({ library: [], libraryLoaded: false });
  useSettingsStore.setState({ settings: {} as SystemSettings });
});

afterEach(cleanup);

describe('useLibrary hydration', () => {
  // The reported bug: `/book` → "Start reading" upserts the row (flipping
  // `libraryLoaded`) without ever reading settings, so `/reader` mounted with
  // `settings.globalReadSettings === undefined` and rendered a blank page
  // forever.
  it('hydrates settings when the library is already loaded, without reloading books', async () => {
    useLibraryStore.setState({ library: [book], libraryLoaded: true });

    const { result } = renderHook(() => useLibrary());

    expect(result.current.libraryLoaded).toBe(true);
    await waitFor(() =>
      expect(useSettingsStore.getState().settings.globalReadSettings).toBeDefined(),
    );
    expect(mocks.loadSettings).toHaveBeenCalledTimes(1);
    // The in-memory row (transient upsert / OPDS-PSE stream) must survive.
    expect(mocks.loadLibraryBooks).not.toHaveBeenCalled();
    expect(useLibraryStore.getState().library).toEqual([book]);
    expect(useLibraryStore.getState().libraryLoaded).toBe(true);
  });

  it('loads both the library and the settings on a cold start', async () => {
    const { result } = renderHook(() => useLibrary());

    expect(result.current.libraryLoaded).toBe(false);
    await waitFor(() => expect(result.current.libraryLoaded).toBe(true));
    await waitFor(() =>
      expect(useSettingsStore.getState().settings.globalReadSettings).toBeDefined(),
    );
    expect(mocks.loadLibraryBooks).toHaveBeenCalledTimes(1);
    expect(mocks.loadSettings).toHaveBeenCalledTimes(1);
    expect(useLibraryStore.getState().library).toEqual([book]);
  });

  it('reads nothing when both the library and the settings are already loaded', async () => {
    useLibraryStore.setState({ library: [book], libraryLoaded: true });
    useSettingsStore.setState({ settings: loadedSettings() });

    const { result } = renderHook(() => useLibrary());
    await act(async () => {});

    expect(result.current.libraryLoaded).toBe(true);
    expect(mocks.loadSettings).not.toHaveBeenCalled();
    expect(mocks.loadLibraryBooks).not.toHaveBeenCalled();
  });

  it('starts each read once under StrictMode double effect setup', async () => {
    renderHook(() => useLibrary(), { wrapper: StrictMode });

    await waitFor(() =>
      expect(useSettingsStore.getState().settings.globalReadSettings).toBeDefined(),
    );
    await waitFor(() => expect(useLibraryStore.getState().libraryLoaded).toBe(true));
    expect(mocks.loadSettings).toHaveBeenCalledTimes(1);
    expect(mocks.loadLibraryBooks).toHaveBeenCalledTimes(1);
  });
});

describe('useLibrary subscriptions', () => {
  // The reader calls this hook; the library changes on every page turn (the book's progress)
  it('a library change does not re-render the component using it', async () => {
    useLibraryStore.setState({ library: [book], libraryLoaded: true });
    useSettingsStore.setState({ settings: loadedSettings() });

    let renders = 0;
    const { result } = renderHook(() => {
      renders++;
      return useLibrary();
    });
    expect(result.current.libraryLoaded).toBe(true);
    await act(async () => {});
    const before = renders;
    act(() => useLibraryStore.setState({ library: [] }));
    expect(renders).toBe(before);
  });
});
