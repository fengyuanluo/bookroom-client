// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import SearchResults from '@/components/legado/search/SearchResults';
import type * as discoverApi from '@/services/bookroom/discoverApi';
import type { DiscoverSearchStreamEvent } from '@/services/bookroom/discoverApi';

const routerMocks = vi.hoisted(() => ({
  push: vi.fn(),
  replace: vi.fn(),
  back: vi.fn(),
}));

const mocks = vi.hoisted(() => ({
  fetchDiscoverCatalog: vi.fn(),
  streamDiscoverSearch: vi.fn(),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => routerMocks,
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock('@/hooks/useAppRouter', () => ({
  useAppRouter: () => routerMocks,
}));

vi.mock('@/context/AuthContext', () => ({
  useAuth: () => ({ token: 'tok', user: { id: 'u1' } }),
}));

vi.mock('@/utils/nav', () => ({
  navigateToLogin: vi.fn(),
  navigateToReader: vi.fn(),
}));

const translate = (key: string, opts?: Record<string, string | number>) => {
  if (!opts) return key;
  return key.replace(/\{\{(\w+)\}\}/g, (_, name: string) =>
    opts[name] !== undefined ? String(opts[name]) : '',
  );
};

vi.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => translate,
}));

vi.mock('@/services/bookroom/discoverApi', async (importOriginal) => {
  const actual = await importOriginal<typeof discoverApi>();
  return {
    ...actual,
    fetchDiscoverCatalog: (...args: unknown[]) => mocks.fetchDiscoverCatalog(...args),
    streamDiscoverSearch: (...args: unknown[]) => mocks.streamDiscoverSearch(...args),
  };
});

interface StreamCall {
  options: { precision?: boolean; scope?: string; page?: number; signal?: AbortSignal };
  emit: (evt: DiscoverSearchStreamEvent) => void;
  resolve: () => void;
}

const work = (key: string, name: string) => ({
  key,
  name,
  author: '某人',
  tier: 1,
  inLibrary: false,
  origins: [{ sourceId: 's1', sourceName: '源1', bookUrl: `https://a/${key}` }],
});

function renderResults(props: { query?: string; immediateNonce?: number } = {}) {
  const view = render(
    <SearchResults
      query={props.query ?? '三体'}
      immediateNonce={props.immediateNonce ?? 1}
      books={[]}
      scope=''
      precision={false}
      onScopeChange={vi.fn()}
      onPrecisionChange={vi.fn()}
      onOpenLocalBook={vi.fn()}
    />,
  );
  return view;
}

describe('remote search pagination', () => {
  let streams: StreamCall[];

  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    window.sessionStorage.clear();
    streams = [];
    mocks.fetchDiscoverCatalog.mockResolvedValue({ sources: [] });
    mocks.streamDiscoverSearch.mockImplementation(
      (
        _q: string,
        options: StreamCall['options'],
        onEvent: (evt: DiscoverSearchStreamEvent) => void,
      ) => {
        const { promise, resolve } = Promise.withResolvers<void>();
        streams.push({ options, emit: onEvent, resolve });
        return promise;
      },
    );
  });

  afterEach(() => {
    cleanup();
  });

  it('appends page 2 while deduplicating and stops offering more when the source is done', async () => {
    renderResults();
    await waitFor(() => expect(streams).toHaveLength(1));
    // Page 1 omits the query parameter entirely (server default).
    expect(streams[0]!.options.page).toBeUndefined();

    await act(async () => {
      streams[0]!.emit({
        type: 'results',
        sourceId: 's1',
        delta: true,
        items: [work('k1', '三体')],
      });
      streams[0]!.emit({ type: 'done', total: 1, searched: 1, page: 1, hasMore: true });
      streams[0]!.resolve();
    });

    expect(screen.getByText('三体')).toBeTruthy();
    const loadMore = await screen.findByRole('button', { name: 'Load more' });
    expect(screen.queryByText('No more results')).toBeNull();

    fireEvent.click(loadMore);
    await waitFor(() => expect(streams).toHaveLength(2));
    expect(streams[1]!.options.page).toBe(2);

    // Page 2 repeats k1 (dedupe) and adds k2; the server reports it was the last page.
    await act(async () => {
      streams[1]!.emit({
        type: 'results',
        sourceId: 's1',
        delta: true,
        items: [work('k1', '三体'), work('k2', '三体II')],
      });
      streams[1]!.emit({ type: 'done', total: 1, searched: 1, page: 2, hasMore: false });
      streams[1]!.resolve();
    });

    expect(screen.getByText('三体')).toBeTruthy();
    expect(screen.getByText('三体II')).toBeTruthy();
    expect(await screen.findByText('No more results')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
  });

  it('stops offering more when a page only repeats already loaded works', async () => {
    renderResults();
    await waitFor(() => expect(streams).toHaveLength(1));

    await act(async () => {
      streams[0]!.emit({
        type: 'results',
        sourceId: 's1',
        delta: true,
        items: [work('k1', '三体')],
      });
      streams[0]!.emit({ type: 'done', total: 1, searched: 1, hasMore: true });
      streams[0]!.resolve();
    });

    fireEvent.click(await screen.findByRole('button', { name: 'Load more' }));
    await waitFor(() => expect(streams).toHaveLength(2));

    // The upstream source ignores `page` and re-sends page 1 with hasMore still true.
    await act(async () => {
      streams[1]!.emit({
        type: 'results',
        sourceId: 's1',
        delta: true,
        items: [work('k1', '三体')],
      });
      streams[1]!.emit({ type: 'done', total: 1, searched: 1, hasMore: true });
      streams[1]!.resolve();
    });

    expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
    expect(screen.getByText('No more results')).toBeTruthy();
  });

  it('resets to page 1 when the query changes', async () => {
    const view = renderResults();
    await waitFor(() => expect(streams).toHaveLength(1));

    await act(async () => {
      streams[0]!.emit({
        type: 'results',
        sourceId: 's1',
        delta: true,
        items: [work('k1', '三体')],
      });
      streams[0]!.emit({ type: 'done', total: 1, searched: 1, hasMore: true });
      streams[0]!.resolve();
    });
    expect(await screen.findByRole('button', { name: 'Load more' })).toBeTruthy();

    view.rerender(
      <SearchResults
        query='凡人修仙传'
        immediateNonce={2}
        books={[]}
        scope=''
        precision={false}
        onScopeChange={vi.fn()}
        onPrecisionChange={vi.fn()}
        onOpenLocalBook={vi.fn()}
      />,
    );

    await waitFor(() => expect(streams).toHaveLength(2));
    expect(streams[1]!.options.page).toBeUndefined();
    expect(streams[1]!.options.signal?.aborted).toBe(false);

    await act(async () => {
      streams[1]!.emit({
        type: 'results',
        sourceId: 's1',
        delta: true,
        items: [work('k9', '凡人修仙传')],
      });
      streams[1]!.emit({ type: 'done', total: 1, searched: 1, page: 1, hasMore: false });
      streams[1]!.resolve();
    });

    expect(screen.getByText('凡人修仙传')).toBeTruthy();
    expect(screen.queryByText('三体')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
  });
});
