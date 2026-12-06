// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SearchSource } from '@/types/searchSource';

const h = vi.hoisted(() => ({
  baseUrl: 'https://primary.example.com' as string | null,
  primaryToken: 'primary-tok' as string | null,
  fetchMock: vi.fn(),
  tauriFetchMock: vi.fn(),
  refreshSessionMock: vi.fn(async () => false),
}));

vi.mock('@/services/environment', () => ({
  isTauriAppPlatform: () => true,
  isWebAppPlatform: () => false,
  getAPIBaseUrl: () => `${h.baseUrl ?? ''}/api`,
  getBaseUrl: () => h.baseUrl ?? '',
}));

vi.mock('@/services/bookroom/session', async (importOriginal) => {
  const orig = await importOriginal<typeof import('@/services/bookroom/session')>();
  return {
    ...orig,
    getSession: () =>
      h.primaryToken
        ? {
            accessToken: h.primaryToken,
            refreshToken: 'ref',
            expiresAt: Date.now() + 3600_000,
            user: { id: 'u1', username: 'u', isAdmin: false, createdAt: '' },
          }
        : null,
    getValidAccessToken: async () => h.primaryToken,
    refreshSession: () => h.refreshSessionMock(),
  };
});

vi.mock('@tauri-apps/plugin-http', () => ({
  fetch: (...args: unknown[]) => h.tauriFetchMock(...args),
}));

import {
  buildExploreBooksQueryString,
  calculateExploreKindRows,
  getExploreCatalog,
  getExploreKinds,
  listExploreBooks,
  runExploreAction,
  type ExploreKind,
} from '@/services/bookroom/exploreClient';
import { ExternalSourceError } from '@/services/bookroom/externalTransport';

const extSource: SearchSource = {
  id: 'ext-1',
  name: 'BookRoom Search',
  url: 'https://search.example.com',
  enabled: true,
  anonymous: true,
};

beforeEach(() => {
  localStorage.clear();
  h.baseUrl = 'https://primary.example.com';
  h.primaryToken = 'primary-tok';
  h.fetchMock.mockReset();
  h.tauriFetchMock.mockReset();
  h.refreshSessionMock.mockReset();
  h.refreshSessionMock.mockResolvedValue(false);
  vi.stubGlobal('fetch', h.fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe('exploreClient', () => {
  it('calls unified /api/v1/explore endpoints for both primary and external targets', async () => {
    const catalogPayload = {
      protocolVersion: 1,
      mode: 'hybrid',
      sources: [{ id: 'lib', name: 'Library', kind: 'library', hasKinds: true }],
      filters: [{ key: 'format', label: 'Format', options: [{ value: 'EPUB', label: 'EPUB' }] }],
    };

    h.fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify(catalogPayload), { status: 200 }),
    );
    const primaryCatalog = await getExploreCatalog({ kind: 'primary' });
    expect(primaryCatalog?.mode).toBe('hybrid');
    expect(h.fetchMock).toHaveBeenCalledWith(
      'https://primary.example.com/api/v1/explore/catalog',
      expect.objectContaining({
        method: 'GET',
        headers: expect.objectContaining({ Authorization: 'Bearer primary-tok' }),
      }),
    );

    h.tauriFetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ ...catalogPayload, mode: 'passthrough' }), { status: 200 }),
    );
    const externalCatalog = await getExploreCatalog({ kind: 'external', source: extSource });
    expect(externalCatalog?.mode).toBe('passthrough');
    expect(h.tauriFetchMock).toHaveBeenCalledWith(
      'https://search.example.com/api/v1/explore/catalog',
      expect.objectContaining({ method: 'GET' }),
    );
  });

  it('returns null cleanly on 404/501/unauthenticated and throws on 500', async () => {
    h.fetchMock.mockResolvedValueOnce(new Response('not found', { status: 404 }));
    expect(await getExploreCatalog({ kind: 'primary' })).toBeNull();

    h.tauriFetchMock.mockResolvedValueOnce(new Response('not implemented', { status: 501 }));
    expect(await getExploreCatalog({ kind: 'external', source: extSource })).toBeNull();

    h.primaryToken = null;
    expect(await getExploreCatalog({ kind: 'primary' })).toBeNull();

    h.tauriFetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ detail: 'upstream exploded' }), { status: 500 }),
    );
    await expect(getExploreCatalog({ kind: 'external', source: extSource })).rejects.toThrowError(
      ExternalSourceError,
    );
  });

  it('fetches kinds with optional refresh=true, executes actions, and serializes ExploreBooksQuery', async () => {
    h.tauriFetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          sourceId: 'src/1',
          sourceName: 'Legado Source',
          kinds: [{ id: 'k1', title: 'Fantasy', type: 'url' }],
          values: { sort: 'hot' },
        }),
        { status: 200 },
      ),
    );
    const kindsResp = await getExploreKinds({ kind: 'external', source: extSource }, 'src/1', {
      refresh: true,
    });
    expect(kindsResp?.kinds).toHaveLength(1);
    expect(h.tauriFetchMock.mock.calls[0]![0]).toBe(
      'https://search.example.com/api/v1/explore/sources/src%2F1/kinds?refresh=true',
    );

    h.tauriFetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          sourceId: 'src/1',
          refreshed: true,
          values: { sort: 'new' },
          message: 'updated',
        }),
        { status: 200 },
      ),
    );
    const actionResp = await runExploreAction({ kind: 'external', source: extSource }, 'src/1', {
      kindId: 'k_sort',
      title: 'Sort',
      value: 'new',
      values: { sort: 'new' },
    });
    expect(actionResp?.refreshed).toBe(true);
    expect(actionResp?.values?.['sort']).toBe('new');
    expect(h.tauriFetchMock.mock.calls[1]![0]).toBe(
      'https://search.example.com/api/v1/explore/sources/src%2F1/action',
    );

    const qs = buildExploreBooksQueryString({
      sourceId: 'src_1',
      kindId: 'ek_1',
      q: '三体',
      page: 2,
      cursor: 'cur_2',
      limit: 30,
      shelf: 'Favorites',
      recursive: true,
      status: 'reading',
      format: 'epub',
      workType: 'webnovel',
      tag: 'sci-fi',
      sort: 'added',
      order: 'desc',
      filters: { shelf: 'Favorites', status: 'reading' },
      values: { sort: 'new' },
    });
    const parsed = new URLSearchParams(qs);
    expect(parsed.get('sourceId')).toBe('src_1');
    expect(parsed.get('kindId')).toBe('ek_1');
    expect(parsed.get('q')).toBe('三体');
    expect(parsed.get('page')).toBe('2');
    expect(parsed.get('cursor')).toBe('cur_2');
    expect(parsed.get('limit')).toBe('30');
    expect(parsed.get('shelf')).toBe('Favorites');
    expect(parsed.get('recursive')).toBe('true');
    expect(parsed.get('status')).toBe('reading');
    expect(parsed.get('format')).toBe('EPUB');
    expect(parsed.get('workType')).toBe('webnovel');
    expect(parsed.get('tag')).toBe('sci-fi');
    expect(parsed.get('filter.shelf')).toBe('Favorites');
    expect(parsed.get('filter.status')).toBe('reading');
    expect(parsed.get('val.sort')).toBe('new');

    h.fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ items: [], total: 0, nextCursor: 'next-1' }), { status: 200 }),
    );
    const booksPage = await listExploreBooks({ kind: 'primary' }, { sourceId: 'lib', q: 'dune' });
    expect(booksPage?.nextCursor).toBe('next-1');
  });

  it('packs 6-column flex rows identically to md3_ExploreKindLayout.kt', () => {
    const kinds: ExploreKind[] = [
      { id: '1', title: 'A', type: 'url' },
      { id: '2', title: 'B', type: 'url' },
      { id: '3', title: 'C', type: 'url', style: { layout_flexBasisPercent: 0.5 } },
      { id: '4', title: 'D', type: 'url' },
      { id: '5', title: 'E', type: 'url' },
      { id: '6', title: 'F', type: 'url', style: { layout_wrapBefore: true } },
    ];
    const rows = calculateExploreKindRows(kinds, 6);
    expect(rows.map((r) => r.map((x) => x.span))).toEqual([[3, 3], [3, 3], [6], [6]]);

    const unequal = calculateExploreKindRows(
      [
        { id: 'u1', title: 'U1', type: 'url', style: { layout_flexBasisPercent: 0.33 } },
        { id: 'u2', title: 'U2', type: 'url', style: { layout_flexGrow: 1 } },
      ],
      6,
    );
    expect(unequal.map((r) => r.map((x) => x.span))).toEqual([[2, 4]]);

    const serverSpanRows = calculateExploreKindRows(
      [
        { id: 's1', title: 'S1', type: 'url', style: { span: 4 } },
        { id: 's2', title: 'S2', type: 'url', style: { span: 2 } },
      ],
      6,
    );
    expect(serverSpanRows.map((r) => r.map((x) => x.span))).toEqual([[4, 2]]);
  });

  it('treats proxy 400 "Invalid endpoint" as null only for /explore/catalog, surfacing errors on kinds/action (CLI-P1-11)', async () => {
    h.fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ detail: 'Invalid endpoint' }), { status: 400 }),
    );
    expect(await getExploreCatalog({ kind: 'primary' })).toBeNull();

    h.fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ detail: 'Invalid endpoint' }), { status: 400 }),
    );
    await expect(getExploreKinds({ kind: 'primary' }, 'legado:123')).rejects.toThrow(
      'Invalid endpoint',
    );

    h.tauriFetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ detail: 'Invalid endpoint' }), { status: 400 }),
    );
    await expect(
      runExploreAction({ kind: 'external', source: extSource }, 'legado:123', {
        kindId: 'k1',
        value: 'x',
      }),
    ).rejects.toThrow(ExternalSourceError);
  });
});
