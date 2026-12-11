// @vitest-environment happy-dom
import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useUnifiedSearch } from '@/hooks/useUnifiedSearch';
import {
  DiscoverApiError,
  type DiscoverMergedWork,
  type DiscoverSearchStreamEvent,
} from '@/services/bookroom/discoverApi';
import {
  bookToDiscoverWork,
  dedupeRemoteAgainstLocal,
  isLocalDiscoverWork,
  isUnauthorizedSearchError,
  normalizeAuthorKey,
  normalizeWorkText,
} from '@/services/bookroom/unifiedSearch';
import type { Book } from '@/types/book';

const { streamMock } = vi.hoisted(() => ({
  streamMock: vi.fn(),
}));

vi.mock('@/services/bookroom/discoverApi', async () => {
  const actual = await vi.importActual<typeof import('@/services/bookroom/discoverApi')>(
    '@/services/bookroom/discoverApi',
  );
  return {
    ...actual,
    streamDiscoverSearch: (...args: unknown[]) => streamMock(...args),
  };
});

const makeBook = (overrides: Partial<Book> = {}): Book => ({
  hash: 'hash-1',
  format: 'EPUB',
  title: '三体',
  author: '刘慈欣',
  createdAt: 100,
  updatedAt: 200,
  ...overrides,
});

const makeWork = (overrides: Partial<DiscoverMergedWork> = {}): DiscoverMergedWork => ({
  key: 'remote:1',
  name: '三体',
  author: '刘慈欣',
  inLibrary: false,
  tier: 4,
  origins: [{ sourceId: 'src-1', sourceName: 'Source One', bookUrl: 'https://example.com/1' }],
  ...overrides,
});

beforeEach(() => {
  streamMock.mockReset();
});

describe('unifiedSearch pure helpers', () => {
  it('adapts local Book into DiscoverWork with expected shape', () => {
    const book = makeBook({ hash: 'abc123', title: 'Dune', author: 'Frank Herbert' });
    const work = bookToDiscoverWork(book);
    expect(work).toEqual({
      key: 'local:abc123',
      name: 'Dune',
      author: 'Frank Herbert',
      coverUrl: undefined,
      format: 'EPUB',
      inLibrary: true,
      bookHash: 'abc123',
      tier: 4,
      origins: [],
    });
    expect(isLocalDiscoverWork(work)).toBe(true);
    expect(isLocalDiscoverWork(makeWork())).toBe(false);
  });

  it('normalizes full/half-width text, punctuation, and multi-author separators', () => {
    expect(normalizeWorkText('三体（全集）！')).toBe(normalizeWorkText('三体(全集)!'));
    expect(normalizeAuthorKey('刘慈欣 / Ken Liu')).toBe(normalizeAuthorKey('Ken Liu、刘慈欣'));
    expect(normalizeAuthorKey('N/A')).toBe('');
    expect(normalizeAuthorKey('佚名')).toBe('');
  });

  it('deduplicates remote works against local books by bookHash first, then normalized title+author', () => {
    const localBooks = [
      makeBook({ hash: 'h-hash-match', title: 'Different Local Title', author: 'Author A' }),
      makeBook({ hash: 'h-norm-match', title: '三体（纪念版）', author: '刘慈欣 / Ken Liu' }),
    ];
    const remoteWorks = [
      makeWork({ key: 'r1', name: 'Renamed Remote', bookHash: 'h-hash-match', inLibrary: true }),
      makeWork({ key: 'r2', name: '三体(纪念版)', author: 'Ken Liu、刘慈欣' }),
      makeWork({ key: 'r3', name: '球状闪电', author: '刘慈欣' }),
    ];

    const deduped = dedupeRemoteAgainstLocal(localBooks, remoteWorks);
    expect(deduped.map((w) => w.key)).toEqual(['r3']);
  });

  it('detects 401 unauthorized errors reliably', () => {
    expect(isUnauthorizedSearchError(new DiscoverApiError('Auth required', 401))).toBe(true);
    expect(isUnauthorizedSearchError(new DiscoverApiError('Server error', 500))).toBe(false);
    expect(isUnauthorizedSearchError(new Error('HTTP 401'))).toBe(true);
  });
});

describe('useUnifiedSearch hook', () => {
  it('merges local bookshelf matches (pinned) with deduplicated remote SSE results', async () => {
    const books = [
      makeBook({ hash: 'local-1', title: '三体', author: '刘慈欣', updatedAt: 500 }),
      makeBook({ hash: 'local-2', title: '三体II：黑暗森林', author: '刘慈欣', updatedAt: 900 }),
    ];

    streamMock.mockImplementation(
      async (_q: string, _opts: unknown, onEvent: (evt: DiscoverSearchStreamEvent) => void) => {
        onEvent({ type: 'progress', searched: 1, total: 2 });
        onEvent({
          type: 'results',
          sourceId: 'src-1',
          delta: true,
          items: [
            makeWork({ key: 'r-dup', name: '三体', author: '刘慈欣', bookHash: 'local-1' }),
            makeWork({ key: 'r-new', name: '三体III：死神永生', author: '刘慈欣', tier: 4 }),
          ],
        });
        onEvent({ type: 'done', searched: 2, total: 2 });
      },
    );

    const { result } = renderHook(() =>
      useUnifiedSearch({
        query: '三体',
        books,
        enabled: true,
        isAuthenticated: true,
        scope: 'all',
        precision: false,
        immediateNonce: 1,
      }),
    );

    await waitFor(() => expect(result.current.remoteCompleted).toBe(true));

    // Local matches sorted by updatedAt desc
    expect(result.current.localWorks.map((w) => w.bookHash)).toEqual(['local-2', 'local-1']);
    // Remote duplicate removed, unique remote book kept
    expect(result.current.remoteWorks.map((w) => w.key)).toEqual(['r-new']);
    expect(result.current.unauthenticated).toBe(false);
    expect(result.current.emptyReason).toBeNull();
  });

  it('runs local search without calling SSE when unauthenticated', () => {
    const books = [makeBook({ hash: 'local-1', title: '三体', author: '刘慈欣' })];

    const { result } = renderHook(() =>
      useUnifiedSearch({
        query: '三体',
        books,
        enabled: true,
        isAuthenticated: false,
        scope: 'all',
        immediateNonce: 1,
      }),
    );

    expect(streamMock).not.toHaveBeenCalled();
    expect(result.current.unauthenticated).toBe(true);
    expect(result.current.localWorks).toHaveLength(1);
    expect(result.current.remoteWorks).toHaveLength(0);
    expect(result.current.remoteError).toBeNull();
  });

  it('degrades gracefully on SSE 401 without blocking local results', async () => {
    const books = [makeBook({ hash: 'local-1', title: '三体', author: '刘慈欣' })];
    streamMock.mockRejectedValue(new DiscoverApiError('Unauthorized', 401));

    const { result } = renderHook(() =>
      useUnifiedSearch({
        query: '三体',
        books,
        enabled: true,
        isAuthenticated: true,
        scope: 'all',
        immediateNonce: 1,
      }),
    );

    await waitFor(() => expect(result.current.unauthenticated).toBe(true));
    expect(result.current.remoteError).toBeNull();
    expect(result.current.localWorks).toHaveLength(1);
  });

  it('reports no-remote-sources empty state when 0 remote sources and 0 local hits', async () => {
    streamMock.mockImplementation(
      async (_q: string, _opts: unknown, onEvent: (evt: DiscoverSearchStreamEvent) => void) => {
        onEvent({ type: 'done', searched: 0, total: 0 });
      },
    );

    const { result } = renderHook(() =>
      useUnifiedSearch({
        query: 'nonexistent',
        books: [],
        enabled: true,
        isAuthenticated: true,
        scope: 'all',
        immediateNonce: 1,
      }),
    );

    await waitFor(() => expect(result.current.remoteCompleted).toBe(true));
    expect(result.current.emptyReason).toBe('no-remote-sources');
  });

  it('stops in-flight remote search cleanly', async () => {
    let aborted = false;
    streamMock.mockImplementation(
      async (_q: string, opts: { signal?: AbortSignal }) =>
        new Promise<void>((_resolve, reject) => {
          opts.signal?.addEventListener('abort', () => {
            aborted = true;
            const err = new Error('Aborted');
            err.name = 'AbortError';
            reject(err);
          });
        }),
    );

    const { result } = renderHook(() =>
      useUnifiedSearch({
        query: '三体',
        books: [],
        enabled: true,
        isAuthenticated: true,
        scope: 'all',
        immediateNonce: 1,
      }),
    );

    await waitFor(() => expect(streamMock).toHaveBeenCalledOnce());
    act(() => result.current.stop());
    expect(aborted).toBe(true);
    expect(result.current.remoteSearching).toBe(false);
  });
});
