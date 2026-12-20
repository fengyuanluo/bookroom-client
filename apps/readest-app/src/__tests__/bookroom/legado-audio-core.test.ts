// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

const sessionMocks = vi.hoisted(() => ({
  getServerUrl: vi.fn(() => 'https://br.example.com'),
  getValidAccessToken: vi.fn(async () => 'tok-123'),
  refreshSession: vi.fn(async () => false),
  onAccountReset: vi.fn(),
  getSession: vi.fn(() => ({ user: { id: 'u1' } })),
}));

vi.mock('@/services/bookroom/session', () => sessionMocks);

const apiMocks = vi.hoisted(() => ({
  fetchServerSyncBook: vi.fn(),
}));

vi.mock('@/services/bookroom/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/bookroom/api')>();
  return {
    ...actual,
    fetchServerSyncBook: apiMocks.fetchServerSyncBook,
  };
});

import {
  listLegadoSourceIds,
  listLegadoSourcesSummary,
  mergeDiscoverSearchWorks,
  resolveAbsoluteRelayUrl,
  streamDiscoverSearch,
  type DiscoverMergedWork,
  type WorkAudioManifest,
} from '@/services/bookroom/discoverApi';
import {
  getLegadoAudioWorkId,
  isAudiobook,
  makeLegadoAudioFilePath,
  parseLegadoAudioFilePath,
  splitLibraryOpenIds,
} from '@/utils/audiobook';
import { transformBookFromDB } from '@/utils/transform';
import { listPairableAbsBooks } from '@/services/audiobook/absPairing';
import {
  buildLegadoPairingSource,
  listPairableLegadoAudioBooks,
  parseLegadoPairedChapterHref,
} from '@/services/audiobook/legadoAudioPairing';
import { loadPairedAudiobookSection } from '@/services/tts/pairedAudiobook';
import { ensureBookRoomBookOnDevice } from '@/services/bookroom/openBook';
import { useLibraryStore } from '@/store/libraryStore';
import { useSettingsStore } from '@/store/settingsStore';
import type { Book, PairedAudiobook } from '@/types/book';
import type { BookDoc } from '@/libs/document';
import type { DBBook } from '@/types/records';
import type { AppService } from '@/types/system';

describe('LEGADOAUDIO core helpers & contract wiring', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sessionMocks.getServerUrl.mockReturnValue('https://br.example.com');
    sessionMocks.getValidAccessToken.mockResolvedValue('tok-123');
    useLibraryStore.getState().setLibrary([]);
    useSettingsStore.setState({
      settings: {
        ...useSettingsStore.getState().settings,
        globalReadSettings: {} as never,
      },
    });
  });

  it('builds/parses bookroom-audio:// URIs and routes LEGADOAUDIO via isAudiobook', () => {
    const path = makeLegadoAudioFilePath('wk_abc');
    expect(path).toBe('bookroom-audio://wk_abc');
    expect(parseLegadoAudioFilePath(path)).toBe('wk_abc');
    expect(parseLegadoAudioFilePath('abs://s1/i1')).toBeNull();
    expect(isAudiobook({ format: 'LEGADOAUDIO' })).toBe(true);
    expect(splitLibraryOpenIds(['a1'], () => ({ format: 'LEGADOAUDIO' }))).toEqual({
      audiobookHash: 'a1',
      readerIds: [],
      droppedAudiobooks: false,
    });
  });

  it('resolves workId from filePath, metadata.workId, or metadata.filePath', () => {
    expect(getLegadoAudioWorkId({ filePath: 'bookroom-audio://wk_1' })).toBe('wk_1');
    expect(
      getLegadoAudioWorkId({
        metadata: { title: 'T', author: 'A', language: 'zh', workId: 'wk_2' },
      }),
    ).toBe('wk_2');
    expect(
      getLegadoAudioWorkId({
        metadata: {
          title: 'T',
          author: 'A',
          language: 'zh',
          filePath: 'bookroom-audio://wk_3',
        },
      }),
    ).toBe('wk_3');
  });

  it('rehydrates LEGADOAUDIO filePath in transformBookFromDB', () => {
    const dbRow: DBBook = {
      user_id: 'u1',
      book_hash: 'h_audio',
      format: 'LEGADOAUDIO',
      title: 'Test Audio',
      author: 'Narrator',
      original_filename: 'bookroom-audio://wk_999',
      metadata: JSON.stringify({
        title: 'Test Audio',
        author: 'Narrator',
        language: 'zh',
        workId: 'wk_999',
        filePath: 'bookroom-audio://wk_999',
        sourceId: 'src_audio',
        chapterCount: 120,
      }),
      created_at: new Date(1000).toISOString(),
      updated_at: new Date(2000).toISOString(),
    };
    const book = transformBookFromDB(dbRow);
    expect(book.format).toBe('LEGADOAUDIO');
    expect(book.filePath).toBe('bookroom-audio://wk_999');
    expect(book.metadata?.workId).toBe('wk_999');
    expect(book.metadata?.chapterCount).toBe(120);
  });

  it('never calls downloadBook or isBookAvailable in ensureBookRoomBookOnDevice for LEGADOAUDIO', async () => {
    const legadoBook: Book = {
      hash: 'h_legado',
      format: 'LEGADOAUDIO',
      remote: 'bookroom',
      filePath: 'bookroom-audio://wk_55',
      title: 'My Audiobook',
      author: 'Author',
      metadata: {
        title: 'My Audiobook',
        author: 'Author',
        language: 'zh',
        workId: 'wk_55',
        filePath: 'bookroom-audio://wk_55',
      },
      createdAt: 1,
      updatedAt: 2,
    };
    apiMocks.fetchServerSyncBook.mockResolvedValue(legadoBook);
    const appService = {
      isBookAvailable: vi.fn(),
      downloadBook: vi.fn(),
      loadSettings: vi.fn(),
      saveLibraryBooks: vi.fn(async () => {}),
      generateCoverImageUrl: vi.fn(async () => ''),
    } as unknown as AppService;
    const envConfig = { getAppService: async () => appService };

    const result = await ensureBookRoomBookOnDevice(envConfig as never, 'h_legado');
    expect(result?.hash).toBe('h_legado');
    expect(appService.isBookAvailable).not.toHaveBeenCalled();
    expect(appService.downloadBook).not.toHaveBeenCalled();
  });

  it('resolves server-relative relayUrl against active server URL', () => {
    expect(resolveAbsoluteRelayUrl('/api/v1/audio/stream/abc')).toBe(
      'https://br.example.com/api/v1/audio/stream/abc',
    );
    expect(resolveAbsoluteRelayUrl('https://cdn.example.com/file.mp3')).toBe(
      'https://cdn.example.com/file.mp3',
    );
  });

  it('keeps sourceType===1 audio works strictly separate from text works in mergeDiscoverSearchWorks', () => {
    const textWork: DiscoverMergedWork = {
      key: 'novel-1',
      name: 'Lord of Mysteries',
      author: 'Cuttlefish',
      sourceType: 0,
      inLibrary: false,
      tier: 4,
      origins: [
        { sourceId: 's_text', sourceName: 'TextSrc', sourceType: 0, bookUrl: 'https://t/1' },
      ],
    };
    const audioWork: DiscoverMergedWork = {
      key: 'novel-1',
      name: 'Lord of Mysteries',
      author: 'Cuttlefish',
      sourceType: 1,
      inLibrary: false,
      tier: 4,
      origins: [
        { sourceId: 's_audio', sourceName: 'AudioSrc', sourceType: 1, bookUrl: 'https://a/1' },
      ],
    };
    const merged = mergeDiscoverSearchWorks([textWork], [audioWork]);
    expect(merged).toHaveLength(2);
    expect(merged.some((w) => w.sourceType === 0 && w.origins.length === 1)).toBe(true);
    expect(merged.some((w) => w.sourceType === 1 && w.origins.length === 1)).toBe(true);
  });

  it('forwards sourceType on source summary/ids and mediaType/sourceType on discover search', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/api/v1/discover/search')) {
        return new Response('event: done\ndata: {"total":0,"hasMore":false}\n\n', {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      }
      return new Response(JSON.stringify({ items: [], ids: [], total: 0 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    await listLegadoSourcesSummary({ sourceType: 1, limit: 20 });
    await listLegadoSourceIds({ sourceType: 3 });
    await streamDiscoverSearch('test', { mediaType: 'audio', sourceType: 1 }, () => {});

    const urls = fetchSpy.mock.calls.map((c) => String(c[0]));
    expect(urls[0]).toContain('sourceType=1');
    expect(urls[1]).toContain('sourceType=3');
    expect(urls[2]).toContain('mediaType=audio');
    expect(urls[2]).toContain('sourceType=1');
    fetchSpy.mockRestore();
  });

  it('separates ABS and LEGADOAUDIO pairing candidates and creates infinite-end Read-Along clips', () => {
    const legadoBook: Book = {
      hash: 'h_leg',
      format: 'LEGADOAUDIO',
      filePath: 'bookroom-audio://wk_pair',
      title: 'Audio Book',
      author: 'A',
      createdAt: 0,
      updatedAt: 0,
    };
    const absBook: Book = {
      hash: 'h_abs',
      format: 'ABS',
      filePath: 'abs://srv/item1',
      title: 'ABS Book',
      author: 'B',
      createdAt: 0,
      updatedAt: 0,
    };
    expect(listPairableAbsBooks([legadoBook, absBook])).toEqual([]);
    expect(listPairableLegadoAudioBooks([legadoBook, absBook])).toEqual([legadoBook]);

    const manifest: WorkAudioManifest = {
      workId: 'wk_pair',
      bookHash: 'h_leg',
      title: 'Audio Book',
      sourceId: 'src_1',
      bookUrl: 'https://a/1',
      totalChapters: 2,
      lastCheckedAt: 1,
      lastUpdatedAt: 1,
      chapters: [
        { index: 0, title: 'Ch 1', chapterUrl: 'u0' },
        { index: 1, title: 'Ch 2', chapterUrl: 'u1' },
      ],
    };
    const pairing = buildLegadoPairingSource(manifest);
    expect(parseLegadoPairedChapterHref(pairing.files[1]!.path)).toEqual({
      workId: 'wk_pair',
      chapterIndex: 1,
    });
    const association: PairedAudiobook = {
      version: 1,
      files: pairing.files,
      chapters: pairing.chapters,
      mappings: [{ ebookChapterId: 'ch1.xhtml', audioChapterId: pairing.chapters[0]!.id }],
      createdAt: 1,
      source: pairing.source,
    };
    const body: Record<string, unknown> = {};
    const fakeDoc = {
      body,
      createTreeWalker: () => {
        let called = false;
        const textNode = { data: 'Hello world' };
        return {
          nextNode: () => {
            if (called) return null;
            called = true;
            return textNode;
          },
        };
      },
      createRange: () => {
        const r = { setStart: vi.fn(), setEnd: vi.fn(), collapsed: false };
        return r;
      },
    } as unknown as Document;
    body['ownerDocument'] = fakeDoc;
    const fakeBookDoc = {
      toc: [{ id: 0, label: 'Ch 1', href: 'ch1.xhtml' }],
      splitTOCHref: (href: string) => [href],
      sections: [{ id: 'ch1.xhtml', href: 'ch1.xhtml' }],
    } as unknown as BookDoc;
    const prevNodeFilter = (globalThis as { NodeFilter?: unknown }).NodeFilter;
    (globalThis as { NodeFilter?: unknown }).NodeFilter = { SHOW_TEXT: 4 };
    try {
      const section = loadPairedAudiobookSection(fakeBookDoc, association, 0, fakeDoc, 'zh');
      expect(section?.pars[0]?.audioHref).toBe('bookroom-audio://wk_pair#0');
      expect(section?.pars[0]?.clipEnd).toBe(Number.POSITIVE_INFINITY);
    } finally {
      if (prevNodeFilter === undefined) {
        delete (globalThis as { NodeFilter?: unknown }).NodeFilter;
      } else {
        (globalThis as { NodeFilter?: unknown }).NodeFilter = prevNodeFilter;
      }
    }
  });
});
