// @vitest-environment happy-dom
import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { useTransferStore, TransferItem } from '@/store/transferStore';
import { useSettingsStore } from '@/store/settingsStore';
import type { SystemSettings } from '@/types/settings';

vi.mock('@/utils/event', () => ({
  eventDispatcher: {
    dispatch: vi.fn(),
    dispatchSync: vi.fn(),
  },
}));

import { transferManager } from '@/services/transferManager';
import { eventDispatcher } from '@/utils/event';
import { UploadHttpError } from '@/utils/uploadErrors';
import type { Book } from '@/types/book';

function makeBook(overrides: Partial<Book> = {}): Book {
  return {
    hash: 'hash1',
    format: 'EPUB',
    title: 'Test Book',
    author: 'Author',
    createdAt: 1000,
    updatedAt: 2000,
    remote: 'bookroom',
    ...overrides,
  };
}

function makeTransferItem(overrides: Partial<TransferItem> = {}): TransferItem {
  return {
    id: 't1',
    kind: 'book',
    bookHash: 'hash1',
    bookTitle: 'Test Book',
    type: 'upload',
    status: 'pending',
    progress: 0,
    totalBytes: 0,
    transferredBytes: 0,
    transferSpeed: 0,
    retryCount: 0,
    maxRetries: 3,
    createdAt: Date.now(),
    priority: 10,
    isBackground: false,
    ...overrides,
  };
}

const resetTransferManager = () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test-only introspection
  const mgr = transferManager as unknown as Record<string, unknown>;
  mgr['isInitialized'] = false;
  mgr['isProcessing'] = false;
  mgr['appService'] = null;
  mgr['getLibrary'] = null;
  mgr['updateBook'] = null;
  mgr['_'] = null;
  (mgr['abortControllers'] as Map<string, AbortController>).clear();
  let resolveReady: () => void = () => {};
  mgr['readyPromise'] = new Promise<void>((res) => {
    resolveReady = res;
  });
  mgr['readyResolve'] = resolveReady;
};

const resetTransferStore = () => {
  useTransferStore.setState({
    transfers: {},
    isQueuePaused: false,
    isTransferQueueOpen: false,
    maxConcurrent: 2,
    activeCount: 0,
  });
};

const settingsLoaded = (overrides: Partial<SystemSettings> = {}): void => {
  useSettingsStore.setState({
    settings: {
      version: 1,
      webdav: { enabled: false },
      googleDrive: { enabled: false },
      ...overrides,
    } as SystemSettings,
  });
};

const settingsNotLoaded = (): void => {
  useSettingsStore.setState({ settings: {} as SystemSettings });
};

const webdavSelected = (): void =>
  settingsLoaded({ webdav: { enabled: true } } as Partial<SystemSettings>);

const booksSyncOff = (): void =>
  settingsLoaded({ syncCategories: { book: false } } as Partial<SystemSettings>);

function makeAppService(overrides: Record<string, unknown> = {}) {
  return {
    uploadBook: vi.fn().mockResolvedValue(undefined),
    downloadBook: vi.fn().mockResolvedValue(undefined),
    deleteBook: vi.fn().mockResolvedValue(undefined),
    uploadReplicaFile: vi.fn().mockResolvedValue(undefined),
    downloadReplicaFile: vi.fn().mockResolvedValue(undefined),
    deleteReplicaBundle: vi.fn().mockResolvedValue(undefined),
    isMacOSApp: false,
    ...overrides,
  } as Record<string, unknown>;
}

const translationFn = (key: string, params?: Record<string, string | number>) => {
  if (params) {
    return Object.entries(params).reduce((acc, [k, v]) => acc.replace(`{{${k}}}`, String(v)), key);
  }
  return key;
};

const initManager = async (appService = makeAppService(), library: Book[] = []) => {
  await transferManager.initialize(appService as never, () => library, vi.fn(), translationFn);
  return appService;
};

const flushAsync = async (ms = 5000) => {
  await vi.advanceTimersByTimeAsync(ms);
};

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  resetTransferStore();
  resetTransferManager();
  vi.clearAllMocks();
  localStorage.clear();
  settingsLoaded();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'info').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('provider gating of book uploads', () => {
  test('queueUpload returns null for a book owned by another remote', async () => {
    webdavSelected();
    await initManager();

    const id = transferManager.queueUpload(makeBook({ remote: 'webdav' }));
    expect(id).toBeNull();
    expect(Object.keys(useTransferStore.getState().transfers)).toHaveLength(0);
  });

  test('queueUpload works for a BookRoom book while a backend is also enabled', async () => {
    webdavSelected();
    await initManager();

    const id = transferManager.queueUpload(makeBook());
    expect(id).toBeTruthy();
  });

  test('queueBatchUploads drops books from other remotes', async () => {
    webdavSelected();
    await initManager();

    const ids = transferManager.queueBatchUploads([
      makeBook({ remote: 'webdav' }),
      makeBook({ hash: 'hash2' }),
    ]);
    expect(ids).toHaveLength(1);
  });

  test('downloads and replica transfers are never gated', async () => {
    webdavSelected();
    await initManager();

    const downloadId = transferManager.queueDownload(makeBook({ remote: 'webdav' }));
    expect(downloadId).toBeTruthy();

    const replicaId = transferManager.queueReplicaUpload(
      'font',
      'font-1',
      'A Font',
      [{ logical: 'font.ttf', lfp: '/tmp/font.ttf', byteSize: 10 }],
      'Data' as never,
    );
    expect(replicaId).toBeTruthy();
  });
});

describe('Books sync category gating of book uploads', () => {
  // A cloud file is only reachable through its `books` row, and that row is
  // pushed only while Books sync is on. Uploading with it off stored files
  // that no other device could ever list, while still spending quota.
  test('queueUpload returns null when Books sync is off', async () => {
    booksSyncOff();
    await initManager();

    const id = transferManager.queueUpload(makeBook());
    expect(id).toBeNull();
    expect(Object.keys(useTransferStore.getState().transfers)).toHaveLength(0);
  });

  test('turning Books sync off policy-cancels pending book uploads', async () => {
    await initManager();
    useTransferStore.getState().pauseQueue();
    const id = transferManager.queueUpload(makeBook())!;

    booksSyncOff();
    await flushAsync();

    const transfer = useTransferStore.getState().transfers[id];
    expect(transfer?.status).toBe('cancelled');
    expect(transfer?.cancelReason).toBe('policy');
  });

  test('isBookUploadAllowed reflects the Books sync category', () => {
    settingsLoaded();
    expect(transferManager.isBookUploadAllowed(makeBook())).toBe(true);
    booksSyncOff();
    expect(transferManager.isBookUploadAllowed(makeBook())).toBe(false);
  });
});

describe('settings-loaded barrier', () => {
  test('a pending book upload does not execute before settings hydration', async () => {
    settingsNotLoaded();
    const persisted = {
      transfers: { t1: makeTransferItem() },
      isQueuePaused: false,
    };
    localStorage.setItem('readest_transfer_queue', JSON.stringify(persisted));

    const appService = makeAppService();
    await initManager(appService, [makeBook()]);
    await flushAsync();

    expect(appService['uploadBook']).not.toHaveBeenCalled();
    expect(useTransferStore.getState().transfers['t1']?.status).toBe('pending');
  });

  test('the deferred upload executes once settings hydrate with readest selected', async () => {
    settingsNotLoaded();
    localStorage.setItem(
      'readest_transfer_queue',
      JSON.stringify({ transfers: { t1: makeTransferItem() }, isQueuePaused: false }),
    );

    const appService = makeAppService();
    await initManager(appService, [makeBook()]);
    await flushAsync();
    expect(appService['uploadBook']).not.toHaveBeenCalled();

    settingsLoaded();
    await flushAsync();

    expect(appService['uploadBook']).toHaveBeenCalledTimes(1);
  });

  test('replica transfers are not stalled by the barrier', async () => {
    settingsNotLoaded();
    const appService = makeAppService();
    await initManager(appService);

    transferManager.queueReplicaDownload(
      'font',
      'font-1',
      'A Font',
      [{ logical: 'font.ttf', lfp: '/tmp/font.ttf', byteSize: 10 }],
      'Data' as never,
    );
    await flushAsync();

    expect(appService['downloadReplicaFile']).toHaveBeenCalled();
  });
});

describe('policy cancellation on restore/reconcile', () => {
  test('pre-switch pending book uploads are policy-cancelled on restore; downloads and replicas survive', async () => {
    webdavSelected();
    const persisted = {
      transfers: {
        up1: makeTransferItem({ id: 'up1' }),
        down1: makeTransferItem({ id: 'down1', type: 'download', bookHash: 'hash2' }),
        rep1: makeTransferItem({
          id: 'rep1',
          kind: 'replica',
          type: 'upload',
          bookHash: '',
          replicaKind: 'font',
          replicaId: 'font-1',
          replicaFiles: [{ logical: 'font.ttf', lfp: '/tmp/font.ttf', byteSize: 10 }],
          replicaBase: 'Data' as never,
        }),
      },
      isQueuePaused: true,
    };
    localStorage.setItem('readest_transfer_queue', JSON.stringify(persisted));

    await initManager(makeAppService(), [makeBook({ remote: 'webdav' })]);
    await flushAsync();

    const transfers = useTransferStore.getState().transfers;
    expect(transfers['up1']?.status).toBe('cancelled');
    expect(transfers['up1']?.cancelReason).toBe('policy');
    expect(transfers['down1']?.status).toBe('pending');
    expect(transfers['rep1']?.status).toBe('pending');
  });

  test('a book reassigned to another remote policy-cancels its pending upload', async () => {
    const library = [makeBook()];
    await initManager(makeAppService(), library);
    useTransferStore.getState().pauseQueue();
    const id = transferManager.queueUpload(library[0]!)!;

    // The book now belongs to WebDAV, so BookRoom must not store its file.
    library[0]!.remote = 'webdav';
    settingsLoaded();
    await flushAsync();

    const transfer = useTransferStore.getState().transfers[id];
    expect(transfer?.status).toBe('cancelled');
    expect(transfer?.cancelReason).toBe('policy');
  });

  test('policy-cancelled rows from a previous session are pruned on restore', async () => {
    const persisted = {
      transfers: {
        old1: makeTransferItem({ id: 'old1', status: 'cancelled', cancelReason: 'policy' }),
        user1: makeTransferItem({ id: 'user1', status: 'cancelled' }),
      },
      isQueuePaused: false,
    };
    localStorage.setItem('readest_transfer_queue', JSON.stringify(persisted));

    await initManager();

    const transfers = useTransferStore.getState().transfers;
    expect(transfers['old1']).toBeUndefined();
    expect(transfers['user1']).toBeDefined();
  });

  test('legacy persisted entries without kind or cancelReason restore cleanly', async () => {
    const legacy = makeTransferItem({ id: 'l1', status: 'completed' }) as Partial<TransferItem>;
    delete legacy.kind;
    localStorage.setItem(
      'readest_transfer_queue',
      JSON.stringify({ transfers: { l1: legacy }, isQueuePaused: false }),
    );

    await initManager();

    const restored = useTransferStore.getState().transfers['l1'];
    expect(restored?.kind).toBe('book');
    expect(restored?.status).toBe('completed');
  });
});

describe('cancelled bucket accounting', () => {
  test('policy-cancelled rows are excluded from failed stats and getFailedTransfers; user-cancelled stay', () => {
    useTransferStore.setState({
      transfers: {
        p1: makeTransferItem({ id: 'p1', status: 'cancelled', cancelReason: 'policy' }),
        u1: makeTransferItem({ id: 'u1', status: 'cancelled', cancelReason: 'user' }),
        f1: makeTransferItem({ id: 'f1', status: 'failed' }),
      },
    });

    const store = useTransferStore.getState();
    const failedIds = store.getFailedTransfers().map((t) => t.id);
    expect(failedIds).toContain('u1');
    expect(failedIds).toContain('f1');
    expect(failedIds).not.toContain('p1');
    expect(store.getQueueStats().failed).toBe(2);
  });

  test('retryAllFailed does not resurrect policy-cancelled rows', async () => {
    webdavSelected();
    await initManager();
    useTransferStore.setState({
      transfers: {
        p1: makeTransferItem({ id: 'p1', status: 'cancelled', cancelReason: 'policy' }),
      },
    });

    transferManager.retryAllFailed();
    await flushAsync();

    expect(useTransferStore.getState().transfers['p1']?.status).toBe('cancelled');
  });

  test('retryTransfer no-ops on a policy-cancelled row', async () => {
    webdavSelected();
    await initManager();
    useTransferStore.setState({
      transfers: {
        p1: makeTransferItem({ id: 'p1', status: 'cancelled', cancelReason: 'policy' }),
      },
    });

    transferManager.retryTransfer('p1');
    await flushAsync();

    expect(useTransferStore.getState().transfers['p1']?.status).toBe('cancelled');
  });

  test('user cancelTransfer records cancelReason user', async () => {
    await initManager();
    useTransferStore.getState().pauseQueue();
    const id = transferManager.queueUpload(makeBook())!;

    transferManager.cancelTransfer(id);

    const transfer = useTransferStore.getState().transfers[id];
    expect(transfer?.status).toBe('cancelled');
    expect(transfer?.cancelReason).toBe('user');
  });

  test('gate-off reconcile settles: a force-pended policy row is re-cancelled without looping', async () => {
    webdavSelected();
    await initManager();
    useTransferStore.setState({
      transfers: {
        p1: makeTransferItem({ id: 'p1', status: 'pending', cancelReason: 'policy' }),
      },
    });

    await (transferManager as unknown as { processQueue: () => Promise<void> }).processQueue();
    await flushAsync();

    const transfer = useTransferStore.getState().transfers['p1'];
    expect(transfer?.status).toBe('cancelled');
    expect(useTransferStore.getState().getPendingTransfers()).toHaveLength(0);
  });
});

describe('quota failure handling', () => {
  test('quota 403 fails immediately with zero retries', async () => {
    const appService = makeAppService({
      uploadBook: vi.fn().mockRejectedValue(new Error('Insufficient storage quota')),
    });
    const book = makeBook();
    await initManager(appService, [book]);

    transferManager.queueUpload(book);
    await flushAsync();

    const transfers = Object.values(useTransferStore.getState().transfers);
    expect(transfers).toHaveLength(1);
    expect(transfers[0]?.status).toBe('failed');
    expect(transfers[0]?.retryCount).toBe(0);
    expect(appService['uploadBook']).toHaveBeenCalledTimes(1);
  });

  test('a batch of quota failures produces one summary toast, not one per book', async () => {
    const appService = makeAppService({
      uploadBook: vi.fn().mockRejectedValue(new Error('Insufficient storage quota')),
    });
    const books = [makeBook(), makeBook({ hash: 'hash2' }), makeBook({ hash: 'hash3' })];
    await initManager(appService, books);

    transferManager.queueBatchUploads(books);
    await flushAsync(10000);

    const dispatched = vi.mocked(eventDispatcher.dispatch).mock.calls.filter(
      ([event, payload]) =>
        event === 'toast' &&
        String((payload as { message?: string })?.message ?? '')
          .toLowerCase()
          .includes('quota'),
    );
    expect(dispatched).toHaveLength(1);
    expect(String((dispatched[0]![1] as { message: string }).message)).toContain('3');
  });

  test('non-quota errors keep the existing retry behavior', async () => {
    const appService = makeAppService({
      uploadBook: vi.fn().mockRejectedValue(new Error('network boom')),
    });
    const book = makeBook();
    await initManager(appService, [book]);

    transferManager.queueUpload(book);
    await flushAsync(60000);

    const transfer = Object.values(useTransferStore.getState().transfers)[0];
    expect(transfer?.status).toBe('failed');
    expect(transfer?.retryCount).toBe(3);
  });

  // regression: INV-2.1
  test('HTTP 409 integrity conflict fails immediately with zero retries, surfaces detail, and skips Retry All', async () => {
    const conflictErr = new UploadHttpError(
      409,
      'Upload failed with status 409: partial MD5 collision: existing book has different content',
      'partial MD5 collision: existing book has different content',
    );
    const appService = makeAppService({
      uploadBook: vi.fn().mockRejectedValue(conflictErr),
    });
    const book = makeBook({ hash: 'h409', title: 'Collision Book', uploadedAt: undefined });
    await initManager(appService, [book]);

    transferManager.queueUpload(book);
    await flushAsync(60000);

    const transfers = Object.values(useTransferStore.getState().transfers);
    expect(transfers).toHaveLength(1);
    expect(transfers[0]?.status).toBe('failed');
    expect(transfers[0]?.retryCount).toBe(0);
    expect(transfers[0]?.error).toContain('409');
    expect(transfers[0]?.error).toContain(
      'partial MD5 collision: existing book has different content',
    );
    expect(appService['uploadBook']).toHaveBeenCalledTimes(1);
    expect(book.uploadedAt).toBeUndefined();

    const errorToasts = vi
      .mocked(eventDispatcher.dispatch)
      .mock.calls.filter(
        ([event, payload]) => event === 'toast' && (payload as { type?: string })?.type === 'error',
      );
    expect(errorToasts).toHaveLength(1);
    const toastMessage = String((errorToasts[0]![1] as { message: string }).message);
    expect(toastMessage).toContain('Collision Book');
    expect(toastMessage).toContain('409');
    expect(toastMessage).toContain('partial MD5 collision');

    // Retry All must not re-attempt non-retryable 409 integrity conflicts.
    transferManager.retryAllFailed();
    await flushAsync(60000);
    expect(appService['uploadBook']).toHaveBeenCalledTimes(1);
  });

  // regression: INV-2.1
  test('replica upload HTTP 409 fails immediately with zero retries and clear error', async () => {
    const appService = makeAppService({
      uploadReplicaFile: vi
        .fn()
        .mockRejectedValue(
          new UploadHttpError(
            409,
            'Upload failed with status 409: integrity mismatch',
            'integrity mismatch',
          ),
        ),
    });
    await initManager(appService, []);

    transferManager.queueReplicaUpload(
      'dict',
      'd1',
      'Dictionary',
      [{ logical: 'd1.bin', lfp: 'dicts/d1.bin', byteSize: 128 }],
      'Cache',
    );
    await flushAsync(60000);

    const transfers = Object.values(useTransferStore.getState().transfers);
    expect(transfers).toHaveLength(1);
    expect(transfers[0]?.status).toBe('failed');
    expect(transfers[0]?.retryCount).toBe(0);
    expect(transfers[0]?.error).toContain('409');
    expect(transfers[0]?.error).toContain('integrity mismatch');
    expect(appService['uploadReplicaFile']).toHaveBeenCalledTimes(1);
  });
});

describe('multi-remote gating, batch enqueue, and account cleanup (FN-P1-2, FN-P1-3, PERF-P1-2)', () => {
  test('queueDelete refuses non-BookRoom books', async () => {
    await initManager();
    const localBook = makeBook({ hash: 'local-del', remote: 'local' });
    expect(transferManager.queueDelete(localBook)).toBeNull();
    expect(Object.keys(useTransferStore.getState().transfers)).toHaveLength(0);
  });

  test('queueBatchUploads adds all books and persists once instead of O(N) writes', async () => {
    const books = Array.from({ length: 25 }, (_, i) =>
      makeBook({ hash: `batch-${i}`, title: `Book ${i}` }),
    );
    await initManager(undefined, books);
    useTransferStore.getState().pauseQueue();
    const setItemSpy = vi.spyOn(localStorage, 'setItem');
    setItemSpy.mockClear();

    const ids = transferManager.queueBatchUploads(books);

    expect(ids).toHaveLength(25);
    expect(Object.keys(useTransferStore.getState().transfers)).toHaveLength(25);
    expect(setItemSpy).toHaveBeenCalledTimes(1);
    setItemSpy.mockRestore();
  });

  test('clearBookRoomTransfers removes BookRoom transfers while keeping file-sync transfers', async () => {
    await initManager();
    useTransferStore.setState({
      transfers: {
        br1: makeTransferItem({ id: 'br1', kind: 'book', status: 'pending' }),
        fs1: makeTransferItem({
          id: 'fs1',
          kind: 'file',
          provider: 'webdav',
          status: 'pending',
        }),
      },
    });

    transferManager.clearBookRoomTransfers();

    const remaining = useTransferStore.getState().transfers;
    expect(remaining['br1']).toBeUndefined();
    expect(remaining['fs1']).toBeDefined();
  });

  test('completed transfer history is bounded at 200 items', () => {
    const store = useTransferStore.getState();
    const entries: Record<string, ReturnType<typeof makeTransferItem>> = {};
    for (let i = 0; i < 210; i++) {
      entries[`done-${i}`] = makeTransferItem({
        id: `done-${i}`,
        bookHash: `h-${i}`,
        status: 'completed',
        completedAt: 1000 + i,
      });
    }
    store.restoreTransfers(entries, false);
    expect(Object.keys(useTransferStore.getState().transfers)).toHaveLength(200);
    // Oldest completed items were evicted; newest survive.
    expect(useTransferStore.getState().transfers['done-0']).toBeUndefined();
    expect(useTransferStore.getState().transfers['done-209']).toBeDefined();
  });
});
