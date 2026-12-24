// @vitest-environment node
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { downloadBook, parseExpectedEntityLength } from '@/services/cloudService';
import {
  clearServerBookCoverCache,
  PRIMARY_SOURCE_ID,
  registerBookSourceMeta,
} from '@/services/bookroom/api';
import { Book, BookFormat } from '@/types/book';
import { AppService, FileSystem } from '@/types/system';

const mocks = vi.hoisted(() => ({
  downloadFile: vi.fn(),
  getBaseUrl: vi.fn(() => 'https://br.example'),
  getValidAccessToken: vi.fn(async () => 'test-token'),
}));

vi.mock('@/utils/book', () => ({
  getDir: vi.fn((book: Book) => book.hash),
  getLocalBookFilename: vi.fn((book: Book) => `${book.hash}/${book.title}.epub`),
  getRemoteBookFilename: vi.fn((book: Book) => `${book.hash}/${book.hash}.epub`),
  getCoverFilename: vi.fn((book: Book) => `${book.hash}/cover.png`),
}));

vi.mock('@/libs/storage', () => ({
  downloadFile: (...args: unknown[]) => mocks.downloadFile(...args),
  uploadFile: vi.fn(),
  uploadReplicaFile: vi.fn(),
  deleteFile: vi.fn(),
  deleteFileByKey: vi.fn(),
  listAllFiles: vi.fn().mockResolvedValue([]),
  createProgressHandler: vi.fn().mockReturnValue(vi.fn()),
  batchGetDownloadUrls: vi.fn().mockResolvedValue([]),
}));

vi.mock('@/services/environment', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/environment')>();
  return {
    ...actual,
    getBaseUrl: () => mocks.getBaseUrl(),
  };
});

vi.mock('@/services/bookroom/session', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/bookroom/session')>();
  return {
    ...actual,
    getValidAccessToken: () => mocks.getValidAccessToken(),
    refreshSession: vi.fn(async () => false),
    onAccountReset: vi.fn(),
    getSession: vi.fn(() => null),
  };
});

function createMockBook(overrides: Partial<Book> = {}): Book {
  return {
    hash: 'bookhash123',
    format: 'EPUB' as BookFormat,
    title: 'Sample Book',
    author: 'Author',
    remote: 'bookroom',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    deletedAt: null,
    uploadedAt: Date.now(),
    downloadedAt: null,
    coverDownloadedAt: Date.now(),
    ...overrides,
  };
}

function createMockFs(dst: string, downloadedSize: number): FileSystem {
  let fileWritten = false;
  return {
    resolvePath: vi
      .fn()
      .mockReturnValue({ baseDir: 0, basePrefix: async () => '', fp: 'test', base: 'Books' }),
    getURL: vi.fn().mockReturnValue('url'),
    getBlobURL: vi.fn().mockResolvedValue('blob:url'),
    getImageURL: vi.fn().mockResolvedValue('image:url'),
    openFile: vi.fn(),
    copyFile: vi.fn().mockResolvedValue(undefined),
    readFile: vi.fn().mockResolvedValue(''),
    writeFile: vi.fn().mockResolvedValue(undefined),
    removeFile: vi.fn().mockImplementation(async (path: string, base: string) => {
      if (base === 'None' && path === dst) fileWritten = false;
    }),
    readDir: vi.fn().mockResolvedValue([]),
    createDir: vi.fn().mockResolvedValue(undefined),
    removeDir: vi.fn().mockResolvedValue(undefined),
    exists: vi.fn().mockImplementation(async (path: string, base: string) => {
      if (base === 'Books' && path.endsWith('/cover.png')) return true;
      if (base === 'Books' && !path.includes('/')) return true;
      if (base === 'None' && path === dst) return fileWritten;
      return false;
    }),
    stats: vi.fn().mockImplementation(async (path: string, base: string) => {
      if (base === 'None' && path === dst && fileWritten) {
        return {
          isFile: true,
          isDirectory: false,
          size: downloadedSize,
          mtime: null,
          atime: null,
          birthtime: null,
        };
      }
      return null;
    }),
    getPrefix: vi.fn().mockResolvedValue('/data/Books'),
    // Helper hook used by mock downloadFile to simulate file creation on disk
    ...({ _markWritten: () => (fileWritten = true) } as Record<string, unknown>),
  } as FileSystem;
}

describe('parseExpectedEntityLength', () => {
  test('prefers complete length from Content-Range over partial Content-Length', () => {
    expect(
      parseExpectedEntityLength({
        'content-length': '1',
        'content-range': 'bytes 0-0/222329',
      }),
    ).toBe(222329);
    expect(
      parseExpectedEntityLength({
        'Content-Length': '1',
        'Content-Range': 'Bytes 0-0/222329',
      }),
    ).toBe(222329);
  });

  test('ignores partial Content-Length when Content-Range total is unknown (*)', () => {
    expect(
      parseExpectedEntityLength({
        'content-length': '1',
        'content-range': 'bytes 0-0/*',
      }),
    ).toBeNull();
  });

  test('reads Content-Length when Content-Range is absent', () => {
    expect(parseExpectedEntityLength({ 'content-length': '222329' })).toBe(222329);
    expect(parseExpectedEntityLength({ 'Content-Length': '222329' })).toBe(222329);
  });

  test('returns null for missing, zero, or invalid lengths', () => {
    expect(parseExpectedEntityLength(undefined)).toBeNull();
    expect(parseExpectedEntityLength({})).toBeNull();
    expect(parseExpectedEntityLength({ 'content-length': '0' })).toBeNull();
    expect(parseExpectedEntityLength({ 'content-length': 'not-a-number' })).toBeNull();
  });
});

describe('downloadBook integrity verification', () => {
  const localBooksDir = '/data/Books';
  const mockAppService = {} as AppService;

  beforeEach(() => {
    vi.clearAllMocks();
    clearServerBookCoverCache();
    mocks.getBaseUrl.mockReturnValue('https://br.example');
    mocks.getValidAccessToken.mockResolvedValue('test-token');
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  test('succeeds and keeps the file when 206 probe headers have content-length=1 and content-range total matches stat.size', async () => {
    const book = createMockBook();
    const dst = `${localBooksDir}/${book.hash}/${book.title}.epub`;
    const fs = createMockFs(dst, 222329);
    mocks.downloadFile.mockImplementationOnce(async () => {
      (fs as unknown as { _markWritten: () => void })._markWritten();
      return {
        'content-length': '1',
        'content-range': 'bytes 0-0/222329',
      };
    });

    await downloadBook(mockAppService, fs, localBooksDir, book);

    expect(fs.removeFile).not.toHaveBeenCalled();
    expect(book.downloadedAt).toBeTypeOf('number');
  });

  test('rejects and removes the file when content-range total exceeds truncated on-disk size', async () => {
    const book = createMockBook();
    const dst = `${localBooksDir}/${book.hash}/${book.title}.epub`;
    const fs = createMockFs(dst, 100);
    mocks.downloadFile.mockImplementationOnce(async () => {
      (fs as unknown as { _markWritten: () => void })._markWritten();
      return {
        'content-length': '1',
        'content-range': 'bytes 0-0/222329',
      };
    });

    await expect(downloadBook(mockAppService, fs, localBooksDir, book)).rejects.toThrow(
      'Downloaded book file truncated (100 != 222329)',
    );

    expect(fs.removeFile).toHaveBeenCalledWith(dst, 'None');
    expect(book.downloadedAt).toBeNull();
  });

  test('succeeds when Content-Range reports unknown total (*) without treating slice content-length as full size', async () => {
    const book = createMockBook();
    const dst = `${localBooksDir}/${book.hash}/${book.title}.epub`;
    const fs = createMockFs(dst, 222329);
    mocks.downloadFile.mockImplementationOnce(async () => {
      (fs as unknown as { _markWritten: () => void })._markWritten();
      return {
        'content-length': '1',
        'content-range': 'bytes 0-0/*',
      };
    });

    await downloadBook(mockAppService, fs, localBooksDir, book);

    expect(fs.removeFile).not.toHaveBeenCalled();
    expect(book.downloadedAt).toBeTypeOf('number');
  });

  test('validates plain Content-Length on pass and truncation failure', async () => {
    const bookOk = createMockBook({ hash: 'okhash' });
    const dstOk = `${localBooksDir}/${bookOk.hash}/${bookOk.title}.epub`;
    const fsOk = createMockFs(dstOk, 222329);
    mocks.downloadFile.mockImplementationOnce(async () => {
      (fsOk as unknown as { _markWritten: () => void })._markWritten();
      return { 'content-length': '222329' };
    });

    await downloadBook(mockAppService, fsOk, localBooksDir, bookOk);
    expect(fsOk.removeFile).not.toHaveBeenCalled();
    expect(bookOk.downloadedAt).toBeTypeOf('number');

    const bookTrunc = createMockBook({ hash: 'trunchash' });
    const dstTrunc = `${localBooksDir}/${bookTrunc.hash}/${bookTrunc.title}.epub`;
    const fsTrunc = createMockFs(dstTrunc, 100);
    mocks.downloadFile.mockImplementationOnce(async () => {
      (fsTrunc as unknown as { _markWritten: () => void })._markWritten();
      return { 'content-length': '222329' };
    });

    await expect(downloadBook(mockAppService, fsTrunc, localBooksDir, bookTrunc)).rejects.toThrow(
      'Downloaded book file truncated (100 != 222329)',
    );
    expect(fsTrunc.removeFile).toHaveBeenCalledWith(dstTrunc, 'None');
    expect(bookTrunc.downloadedAt).toBeNull();
  });

  test('skips wire Content-Length check when Content-Encoding is gzip and decompressed file is larger', async () => {
    const book = createMockBook({ hash: 'gziphash' });
    const dst = `${localBooksDir}/${book.hash}/${book.title}.epub`;
    const fs = createMockFs(dst, 300);
    mocks.downloadFile.mockImplementationOnce(async () => {
      (fs as unknown as { _markWritten: () => void })._markWritten();
      return {
        'content-encoding': 'gzip',
        'content-length': '100',
      };
    });

    await downloadBook(mockAppService, fs, localBooksDir, book);

    expect(fs.removeFile).not.toHaveBeenCalled();
    expect(book.downloadedAt).toBeTypeOf('number');
  });

  test('uses single-threaded download for small EPUBs whose server size was registered', async () => {
    const book = createMockBook({ hash: 'smallepub' });
    registerBookSourceMeta(book, { sourceId: PRIMARY_SOURCE_ID, size: 222329 });
    const dst = `${localBooksDir}/${book.hash}/${book.title}.epub`;
    const fs = createMockFs(dst, 222329);
    mocks.downloadFile.mockImplementationOnce(async () => {
      (fs as unknown as { _markWritten: () => void })._markWritten();
      return { 'content-length': '222329' };
    });

    await downloadBook(mockAppService, fs, localBooksDir, book);

    expect(mocks.downloadFile).toHaveBeenCalledWith(
      expect.objectContaining({
        singleThreaded: true,
      }),
    );
  });

  test('allows larger decompressed file when Content-Encoding is omitted (CORS-stripped), but rejects explicit identity mismatch (R2-C2-03)', async () => {
    const bookCors = createMockBook({ hash: 'corshash' });
    const dstCors = `${localBooksDir}/${bookCors.hash}/${bookCors.title}.epub`;
    const fsCors = createMockFs(dstCors, 300);
    mocks.downloadFile.mockImplementationOnce(async () => {
      (fsCors as unknown as { _markWritten: () => void })._markWritten();
      return { 'content-length': '100' };
    });

    await downloadBook(mockAppService, fsCors, localBooksDir, bookCors);
    expect(fsCors.removeFile).not.toHaveBeenCalled();
    expect(bookCors.downloadedAt).toBeTypeOf('number');

    const bookId = createMockBook({ hash: 'idhash' });
    const dstId = `${localBooksDir}/${bookId.hash}/${bookId.title}.epub`;
    const fsId = createMockFs(dstId, 300);
    mocks.downloadFile.mockImplementationOnce(async () => {
      (fsId as unknown as { _markWritten: () => void })._markWritten();
      return { 'content-encoding': 'identity', 'content-length': '100' };
    });

    await expect(downloadBook(mockAppService, fsId, localBooksDir, bookId)).rejects.toThrow(
      'Downloaded book file truncated (300 != 100)',
    );
    expect(fsId.removeFile).toHaveBeenCalledWith(dstId, 'None');
  });

  test('always calls endForegroundDownload even when fs.exists throws before transfer starts (R2-C2-01)', async () => {
    const book = createMockBook({ hash: 'existsthrow' });
    const dst = `${localBooksDir}/${book.hash}/${book.title}.epub`;
    const fs = createMockFs(dst, 100);
    (fs.exists as ReturnType<typeof vi.fn>).mockImplementation(async (p: string, base: string) => {
      if (base === 'Books' && p.endsWith('/cover.png')) return true;
      if (base === 'Books' && !p.includes('/')) return true;
      if (base === 'None' && p === dst) throw new Error('disk probe failed');
      return false;
    });

    await expect(downloadBook(mockAppService, fs, localBooksDir, book)).rejects.toThrow(
      'disk probe failed',
    );
    // Subsequent download on same module must not deadlock or leave activeForegroundDownloads > 0.
    const bookOk = createMockBook({ hash: 'afterthrow' });
    const dstOk = `${localBooksDir}/${bookOk.hash}/${bookOk.title}.epub`;
    const fsOk = createMockFs(dstOk, 50);
    mocks.downloadFile.mockImplementationOnce(async () => {
      (fsOk as unknown as { _markWritten: () => void })._markWritten();
      return { 'content-length': '50' };
    });
    await downloadBook(mockAppService, fsOk, localBooksDir, bookOk);
    expect(bookOk.downloadedAt).toBeTypeOf('number');
  });
});
