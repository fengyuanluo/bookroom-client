import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  isWebAppPlatform: vi.fn(() => true),
  isTauriAppPlatform: vi.fn(() => false),
}));

vi.mock('@/services/environment', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/environment')>();
  return {
    ...actual,
    isWebAppPlatform: h.isWebAppPlatform,
    isTauriAppPlatform: h.isTauriAppPlatform,
  };
});

const mockTranslate = (key: string, vars?: Record<string, unknown>) => {
  if (!vars) return key;
  return key.replace(/\{\{(\w+)\}\}/g, (_m, k: string) => String(vars[k] ?? ''));
};

vi.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => mockTranslate,
}));

import SubSourcePickerModal from '@/components/settings/integrations/SubSourcePickerModal';
import {
  buildSearchSourceImportPreview,
  exportSearchSourcesToJson,
} from '@/components/settings/integrations/SearchSourceManager';
import {
  listExternalSubSources,
  searchExternalBooksStream,
} from '@/services/bookroom/externalClient';
import { POPULAR_CATALOG_SUB_SOURCES } from '@/services/opds/popularCatalogs';
import { createExternalBookRoomProvider } from '@/services/search/providers/externalBookRoomProvider';
import { searchSourceAdapter } from '@/services/sync/adapters/searchSource';
import { useSearchSourceStore } from '@/store/searchSourceStore';
import type { Hlc, ReplicaRow } from '@/types/replica';
import type { RemoteSubSourceList, SearchSource } from '@/types/searchSource';

const baseSource: SearchSource = {
  id: 'ext-1',
  name: 'Calibre Hub',
  url: 'https://hub.example.com',
  enabled: true,
  anonymous: true,
};

const sampleSubSourceList: RemoteSubSourceList = {
  total: 3,
  groups: ['Literature', 'News'],
  items: [
    {
      id: 'sub:gutenberg',
      name: 'Gutenberg Mirror',
      group: 'Literature',
      kind: 'opds',
      enabled: true,
      supportsSearch: true,
      supportsExplore: true,
      description: 'Public domain classics',
    },
    {
      id: 'sub:legado-1',
      name: 'Novel Hub',
      group: 'Literature',
      kind: 'legado',
      enabled: true,
      supportsSearch: true,
      supportsExplore: false,
    },
    {
      id: 'sub:rss-news',
      name: 'Daily Digest',
      group: 'News',
      kind: 'catalog',
      enabled: true,
      supportsSearch: false,
      supportsExplore: true,
    },
  ],
};

describe('SearchSource.selectedSubSources persistence & sync', () => {
  beforeEach(() => {
    useSearchSourceStore.setState({ sources: [] });
  });

  it('normalizes and preserves selectedSubSources in searchSourceStore', () => {
    const store = useSearchSourceStore.getState();
    const added = store.addSource({
      name: 'Remote BookRoom',
      url: 'https://books.example.org',
      enabled: true,
      anonymous: true,
      selectedSubSources: ['  sub:a ', 'sub:b', 'sub:a', ''],
    });
    expect(added.selectedSubSources).toEqual(['sub:a', 'sub:b']);

    useSearchSourceStore.getState().updateSource(added.id, {
      selectedSubSources: ['sub:c'],
    });
    expect(useSearchSourceStore.getState().sources[0]?.selectedSubSources).toEqual(['sub:c']);

    // Setting undefined or empty array normalizes back to undefined ("all sub-sources").
    useSearchSourceStore.getState().updateSource(added.id, {
      selectedSubSources: [],
    });
    expect(useSearchSourceStore.getState().sources[0]?.selectedSubSources).toBeUndefined();

    // applyRemoteSource retains selectedSubSources from remote payload.
    useSearchSourceStore.getState().applyRemoteSource({
      ...added,
      selectedSubSources: ['sub:remote-1', 'sub:remote-2'],
    });
    expect(useSearchSourceStore.getState().sources[0]?.selectedSubSources).toEqual([
      'sub:remote-1',
      'sub:remote-2',
    ]);
  });

  it('packs and unpacks selectedSubSources in searchSourceAdapter including empty-array clear semantics', () => {
    const packedSubset = searchSourceAdapter.pack({
      ...baseSource,
      selectedSubSources: ['sub:1', 'sub:2'],
    });
    expect(packedSubset['selectedSubSources']).toEqual(['sub:1', 'sub:2']);
    expect(searchSourceAdapter.unpack(packedSubset).selectedSubSources).toEqual(['sub:1', 'sub:2']);

    // Clearing to all sub-sources (undefined) packs [] so remote LWW replaces old subsets.
    const packedCleared = searchSourceAdapter.pack({
      ...baseSource,
      selectedSubSources: undefined,
    });
    expect(packedCleared['selectedSubSources']).toEqual([]);
    expect(searchSourceAdapter.unpack(packedCleared).selectedSubSources).toBeUndefined();

    const ts = '0000000000001-00000000-c1' as Hlc;
    const row: ReplicaRow = {
      user_id: 'u1',
      kind: 'search_source',
      replica_id: 'ext-row',
      fields_jsonb: {
        name: { v: 'Row Source', t: ts, s: 'c1' },
        url: { v: 'https://row.example.org', t: ts, s: 'c1' },
        enabled: { v: true, t: ts, s: 'c1' },
        anonymous: { v: false, t: ts, s: 'c1' },
        selectedSubSources: { v: ['sub:z'], t: ts, s: 'c1' },
      },
      manifest_jsonb: null,
      deleted_at_ts: null,
      reincarnation: null,
      updated_at_ts: ts,
      schema_version: 1,
    };
    const fromRow = searchSourceAdapter.unpackRow(row, '');
    expect(fromRow?.selectedSubSources).toEqual(['sub:z']);
  });

  it('round-trips selectedSubSources in SearchSourceManager JSON export and import preview', () => {
    const json = exportSearchSourcesToJson(
      [
        {
          ...baseSource,
          selectedSubSources: ['sub:gutenberg', 'sub:legado-1'],
        },
        {
          id: 'ext-2',
          name: 'All Sources',
          url: 'https://all.example.org',
          enabled: true,
          anonymous: true,
        },
      ],
      false,
    );

    const preview = buildSearchSourceImportPreview(json, []);
    expect(preview.parseError).toBeUndefined();
    expect(preview.items).toHaveLength(2);
    expect(preview.items[0]?.source?.selectedSubSources).toEqual(['sub:gutenberg', 'sub:legado-1']);
    expect(preview.items[1]?.source?.selectedSubSources).toBeUndefined();
  });
});

describe('externalClient & externalBookRoomProvider sub-source filtering', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('lists sub-sources from GET /api/v1/sources and returns null gracefully on 404 or 501', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(JSON.stringify(sampleSubSourceList), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(new Response('Not Found', { status: 404 }))
      .mockResolvedValueOnce(new Response('Not Implemented', { status: 501 }));

    const list = await listExternalSubSources(baseSource);
    expect(fetchSpy.mock.calls[0]?.[0]).toBe('https://hub.example.com/api/v1/sources');
    expect(list?.items.map((i) => i.id)).toEqual(['sub:gutenberg', 'sub:legado-1', 'sub:rss-news']);

    await expect(listExternalSubSources(baseSource)).resolves.toBeNull();
    await expect(listExternalSubSources(baseSource)).resolves.toBeNull();
  });

  it('serializes sources query parameter only when selectedSubSources is non-empty', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      return new Response(JSON.stringify({ items: [], total: 0, truncated: false }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    await searchExternalBooksStream(
      baseSource,
      { q: 'dune', sources: ['sub:gutenberg', 'sub:legado-1'] },
      {},
    );
    const urlWithSources = String(fetchSpy.mock.calls[0]?.[0]);
    expect(urlWithSources).toContain('sources=sub%3Agutenberg%2Csub%3Alegado-1');

    // Provider with selectedSubSources forwards sources=...
    const filteredProvider = createExternalBookRoomProvider({
      ...baseSource,
      selectedSubSources: ['sub:gutenberg'],
    });
    await filteredProvider.search('dune', {});
    const providerFilteredUrl = String(fetchSpy.mock.calls[1]?.[0]);
    expect(providerFilteredUrl).toContain('sources=sub%3Agutenberg');

    // Provider without selectedSubSources omits sources query param.
    const unfilteredProvider = createExternalBookRoomProvider(baseSource);
    await unfilteredProvider.search('dune', {});
    const providerUnfilteredUrl = String(fetchSpy.mock.calls[2]?.[0]);
    expect(providerUnfilteredUrl).not.toContain('sources=');
  });
});

describe('SubSourcePickerModal', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('filters by text & group pills, supports Select All / Clear / Toggle Group, and saves undefined when all selected', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify(sampleSubSourceList), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );

    const onSave = vi.fn();
    const onClose = vi.fn();

    render(
      <SubSourcePickerModal
        isOpen
        title='Sub-sources'
        source={baseSource}
        initialSelectedIds={['sub:gutenberg']}
        onSave={onSave}
        onClose={onClose}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText('Gutenberg Mirror')).toBeTruthy();
    });

    // Initial selection should only check sub:gutenberg.
    const gutenbergCheckbox = screen.getByLabelText('Gutenberg Mirror') as HTMLInputElement;
    const novelCheckbox = screen.getByLabelText('Novel Hub') as HTMLInputElement;
    const newsCheckbox = screen.getByLabelText('Daily Digest') as HTMLInputElement;
    expect(gutenbergCheckbox.checked).toBe(true);
    expect(novelCheckbox.checked).toBe(false);
    expect(newsCheckbox.checked).toBe(false);

    // Filter by group tab "News".
    fireEvent.click(screen.getByRole('tab', { name: 'News' }));
    expect(screen.queryByText('Gutenberg Mirror')).toBeNull();
    expect(screen.getByText('Daily Digest')).toBeTruthy();

    // Toggle Group adds Daily Digest to selection.
    fireEvent.click(screen.getByRole('button', { name: 'Toggle Group' }));
    expect((screen.getByLabelText('Daily Digest') as HTMLInputElement).checked).toBe(true);

    // Switch back to All and filter via search input.
    fireEvent.click(screen.getByRole('tab', { name: 'All' }));
    fireEvent.change(screen.getByLabelText('Filter sub-sources'), { target: { value: 'legado' } });
    expect(screen.getByText('Novel Hub')).toBeTruthy();
    expect(screen.queryByText('Gutenberg Mirror')).toBeNull();

    // Clear search and select all -> saving all enabled sub-sources emits `undefined`.
    fireEvent.change(screen.getByLabelText('Filter sub-sources'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Select All' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    expect(onSave).toHaveBeenCalledWith(undefined);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('supports staticSubSources for built-in popular catalogs and saves partial subsets cleanly', () => {
    const onSave = vi.fn();
    const onClose = vi.fn();

    render(
      <SubSourcePickerModal
        isOpen
        title='Online Catalogs'
        staticSubSources={POPULAR_CATALOG_SUB_SOURCES}
        onSave={onSave}
        onClose={onClose}
      />,
    );

    expect(screen.getByText('Project Gutenberg')).toBeTruthy();
    expect(screen.getByText('Standard Ebooks')).toBeTruthy();
    expect(screen.getByText('Fireside Folio')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    fireEvent.click(screen.getByLabelText('Project Gutenberg'));
    fireEvent.click(screen.getByLabelText('Unglue.it'));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    expect(onSave).toHaveBeenCalledWith(['gutenberg', 'unglue.it']);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('shows graceful compatibility notice when server returns 404', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('Not Found', { status: 404 }));

    render(
      <SubSourcePickerModal
        isOpen
        title='Sub-sources'
        source={baseSource}
        onSave={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(
        screen.getByText(
          'This server does not expose individual sub-sources; all upstream sources on it will be searched.',
        ),
      ).toBeTruthy();
    });
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
  });
});
