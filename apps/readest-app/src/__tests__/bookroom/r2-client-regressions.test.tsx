// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import type { Book } from '@/types/book';
import type { SystemSettings } from '@/types/settings';
import { DEFAULT_SYSTEM_SETTINGS } from '@/services/constants';
import { useLibraryStore } from '@/store/libraryStore';
import { useSettingsStore } from '@/store/settingsStore';

const envMocks = vi.hoisted(() => ({
  saveSettings: vi.fn(async () => {}),
  saveLibraryBooks: vi.fn(async () => {}),
}));

vi.mock('@/services/environment', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/environment')>();
  return {
    ...actual,
    getInitializedAppService: () => ({
      saveSettings: envMocks.saveSettings,
      saveLibraryBooks: envMocks.saveLibraryBooks,
    }),
  };
});

import { AuthProvider, cleanupBookRoomAccountData, useAuth } from '@/context/AuthContext';
import type { BookRoomSession } from '@/services/bookroom/session';
import { login, logout } from '@/services/bookroom/session';
import { writeWebStreamToFile } from '@/services/webAppService';

const makeBook = (hash: string, remote?: string): Book =>
  ({
    hash,
    title: `Book ${hash}`,
    author: 'Author',
    format: 'EPUB',
    remote,
    createdAt: 1,
    updatedAt: 1,
    deletedAt: null,
  }) as Book;

describe('R2-C1-01 cleanup persistence across logout double-call', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
    useSettingsStore.setState({
      settings: {
        ...DEFAULT_SYSTEM_SETTINGS,
        version: 1,
        lastSyncedAtBooks: 123,
        hiddenShelves: ['Secret'],
      } as unknown as SystemSettings,
    });
    useLibraryStore.setState({
      library: [makeBook('br-1', 'bookroom'), makeBook('local-1', 'local')],
      libraryLoaded: true,
    });
  });

  afterEach(async () => {
    cleanup();
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it('still persists reset settings and filtered library when cleanupBookRoomAccountData is called twice', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).endsWith('/login')) {
          return new Response(
            JSON.stringify({
              accessToken: 'tok-1',
              refreshToken: 'ref-1',
              expiresAt: new Date(Date.now() + 3600_000).toISOString(),
              user: { id: 'u1', username: 'alice', isAdmin: false, createdAt: '' },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(null, { status: 204 });
      }),
    );

    render(
      <AuthProvider>
        <div>app</div>
      </AuthProvider>,
    );

    await login('https://a.example.com', 'alice', 'pw');
    await logout();
    // Simulate a redundant second cleanup call while persist chain is queued.
    cleanupBookRoomAccountData();

    await new Promise((r) => setTimeout(r, 20));

    expect(envMocks.saveSettings).toHaveBeenCalledTimes(1);
    expect(envMocks.saveSettings).toHaveBeenCalledWith(
      expect.objectContaining({
        lastSyncedAtBooks: 0,
        hiddenShelves: [],
      }),
    );
    expect(envMocks.saveLibraryBooks).toHaveBeenCalledTimes(1);
    expect(envMocks.saveLibraryBooks).toHaveBeenCalledWith(
      [expect.objectContaining({ hash: 'local-1' })],
      { replace: true },
    );
  });

  it('persists previous account cleanup on cross-account session.login + auth.login', async () => {
    let callCount = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        callCount += 1;
        const userId = callCount === 1 ? 'u1' : 'u2';
        return new Response(
          JSON.stringify({
            accessToken: `tok-${userId}`,
            refreshToken: `ref-${userId}`,
            expiresAt: new Date(Date.now() + 3600_000).toISOString(),
            user: { id: userId, username: userId, isAdmin: false, createdAt: '' },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }),
    );

    const authLoginRef: { current: ((session: BookRoomSession) => void) | null } = {
      current: null,
    };
    const Capture = () => {
      const auth = useAuth();
      authLoginRef.current = auth.login;
      return null;
    };

    render(
      <AuthProvider>
        <Capture />
      </AuthProvider>,
    );

    const sessionA = await login('https://a.example.com', 'u1', 'pw');
    authLoginRef.current?.(sessionA);
    // Simulate User A having synced data before switching directly to User B.
    useSettingsStore.setState({
      settings: {
        ...DEFAULT_SYSTEM_SETTINGS,
        version: 1,
        lastSyncedAtBooks: 456,
        hiddenShelves: ['AliceSecret'],
      } as unknown as SystemSettings,
    });
    useLibraryStore.setState({
      library: [makeBook('alice-book', 'bookroom'), makeBook('local-1', 'local')],
      libraryLoaded: true,
    });

    const sessionB = await login('https://a.example.com', 'u2', 'pw');
    authLoginRef.current?.(sessionB);

    await new Promise((r) => setTimeout(r, 20));

    expect(envMocks.saveSettings).toHaveBeenCalledTimes(1);
    expect(envMocks.saveSettings).toHaveBeenCalledWith(
      expect.objectContaining({ lastSyncedAtBooks: 0, hiddenShelves: [] }),
    );
    expect(envMocks.saveLibraryBooks).toHaveBeenCalledTimes(1);
    expect(envMocks.saveLibraryBooks).toHaveBeenCalledWith(
      [expect.objectContaining({ hash: 'local-1' })],
      { replace: true },
    );
  });
});

describe('R2-C2-03 writeWebStreamToFile Content-Encoding integrity check', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function installFakeOpfs() {
    let writtenBytes = 0;
    const tmpHandle = {
      createWritable: async () => ({
        write: async (chunk: Uint8Array) => {
          writtenBytes += chunk.byteLength;
        },
        close: async () => {},
        abort: async () => {},
      }),
      getFile: async () => ({ size: writtenBytes }),
      move: async () => {},
    };
    const rootDir = {
      getDirectoryHandle: async () => rootDir,
      getFileHandle: async () => tmpHandle,
      removeEntry: async () => {},
    };
    class FakeFileSystemFileHandle {
      createWritable() {
        return tmpHandle.createWritable();
      }
    }
    Object.defineProperty(globalThis, 'FileSystemFileHandle', {
      configurable: true,
      value: FakeFileSystemFileHandle,
    });
    Object.defineProperty(navigator, 'storage', {
      configurable: true,
      value: {
        getDirectory: async () => rootDir,
      },
    });
    const fakeDb = {
      objectStoreNames: { contains: () => true },
      createObjectStore: () => {},
      transaction: () => {
        const tx: {
          objectStore: () => { put: () => void };
          oncomplete: (() => void) | null;
          onerror: (() => void) | null;
          error: unknown;
        } = {
          objectStore: () => ({
            put: () => {
              queueMicrotask(() => tx.oncomplete?.());
            },
          }),
          oncomplete: null,
          onerror: null,
          error: null,
        };
        return tx;
      },
    };
    Object.defineProperty(globalThis, 'indexedDB', {
      configurable: true,
      value: {
        open: () => {
          const req: {
            result: typeof fakeDb;
            onsuccess: (() => void) | null;
            onerror: (() => void) | null;
            onupgradeneeded: (() => void) | null;
          } = {
            result: fakeDb,
            onsuccess: null,
            onerror: null,
            onupgradeneeded: null,
          };
          queueMicrotask(() => req.onsuccess?.());
          return req;
        },
      },
    });
  }

  function streamResponse(size: number, headers: Record<string, string>) {
    return new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(size));
          controller.close();
        },
      }),
      { status: 200, headers },
    );
  }

  it('allows receivedSize > Content-Length when Content-Encoding is absent (CORS-stripped)', async () => {
    installFakeOpfs();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => streamResponse(300, { 'Content-Length': '100' })),
    );
    const res = await writeWebStreamToFile('https://cdn.example/book.epub', 'hash/book.epub');
    expect(res).not.toBeNull();
  });

  it('rejects receivedSize > Content-Length when Content-Encoding is explicitly identity', async () => {
    installFakeOpfs();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        streamResponse(300, { 'Content-Length': '100', 'Content-Encoding': 'identity' }),
      ),
    );
    await expect(
      writeWebStreamToFile('https://cdn.example/book.epub', 'hash/book.epub'),
    ).rejects.toThrow(/truncated/i);
  });

  it('still rejects receivedSize < Content-Length when Content-Encoding is absent', async () => {
    installFakeOpfs();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => streamResponse(50, { 'Content-Length': '100' })),
    );
    await expect(
      writeWebStreamToFile('https://cdn.example/book.epub', 'hash/book.epub'),
    ).rejects.toThrow(/truncated/i);
  });
});
