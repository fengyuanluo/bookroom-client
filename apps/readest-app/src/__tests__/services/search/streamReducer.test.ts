// @vitest-environment node
import { describe, expect, test } from 'vitest';
import type { SearchSource } from '@/types/searchSource';
import type { SearchServerBook, SearchSourceProvider } from '@/services/search/types';
import {
  buildStreamProgress,
  IDLE_STREAM_STATE,
  prepareIncomingServerItems,
  searchStreamReducer,
} from '@/services/search/streamReducer';

const extSource: SearchSource = {
  id: 'ext-1',
  name: 'Ext Source',
  url: 'https://ext.example.com',
  enabled: true,
  anonymous: true,
};

const makeProvider = (id: string, name: string, isPrimary = false): SearchSourceProvider => ({
  id,
  name,
  isPrimary,
  source: isPrimary ? undefined : { ...extSource, id, name },
  async search() {
    return null;
  },
});

const makeItem = (
  over: Partial<SearchServerBook> & { hash: string; title: string },
): SearchServerBook => ({
  format: 'EPUB',
  size: 1024,
  authors: ['刘慈欣'],
  hasCover: false,
  addedAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
  ...over,
});

describe('pure searchStreamReducer & real-time auto-rerank', () => {
  test('auto-reranks immediately on every incoming streaming batch without locking order (Product Decision 4)', () => {
    const p1 = makeProvider('ext-1', 'Fast Source');
    const p2 = makeProvider('ext-2', 'Slow Source');

    let state = searchStreamReducer(IDLE_STREAM_STATE, {
      type: 'START_SEARCH',
      epoch: 1,
      query: '三体',
      precision: true,
      providerStatuses: [
        {
          sourceId: 'ext-1',
          sourceName: 'Fast Source',
          isPrimary: false,
          status: 'streaming',
          count: 0,
        },
        {
          sourceId: 'ext-2',
          sourceName: 'Slow Source',
          isPrimary: false,
          status: 'streaming',
          count: 0,
        },
      ],
    });

    // Batch 1 from fast source returns a Contains match (tier 2)
    const batch1 = prepareIncomingServerItems(
      [
        {
          provider: p1,
          items: [
            makeItem({
              hash: 'h-contains',
              title: '走进三体世界',
              workKey: 'work:走进三体世界::刘慈欣',
              matchTier: 2,
              score: 420,
            }),
          ],
        },
      ],
      state.synthByKey,
      () => undefined,
    );
    state = searchStreamReducer(state, {
      type: 'FLUSH_BATCH',
      epoch: 1,
      ...batch1,
    });
    expect(state.works.map((w) => w.workKey)).toEqual(['work:走进三体世界::刘慈欣']);

    // Batch 2 from slower source returns an Exact match (tier 4): must auto-rerank to index 0 immediately
    const batch2 = prepareIncomingServerItems(
      [
        {
          provider: p2,
          items: [
            makeItem({
              hash: 'h-exact',
              title: '三体',
              workKey: 'work:三体::刘慈欣',
              matchTier: 4,
              score: 1050,
            }),
          ],
        },
      ],
      state.synthByKey,
      () => undefined,
    );
    state = searchStreamReducer(state, {
      type: 'FLUSH_BATCH',
      epoch: 1,
      ...batch2,
    });
    expect(state.works.map((w) => w.workKey)).toEqual([
      'work:三体::刘慈欣',
      'work:走进三体世界::刘慈欣',
    ]);
  });

  test('consumes serverBook.workKey directly in prepareIncomingServerItems and ignores stale epochs', () => {
    const p1 = makeProvider('ext-1', 'Ext');
    const started = searchStreamReducer(IDLE_STREAM_STATE, {
      type: 'START_SEARCH',
      epoch: 2,
      query: 'dune',
      precision: true,
      providerStatuses: [
        { sourceId: 'ext-1', sourceName: 'Ext', isPrimary: false, status: 'streaming', count: 0 },
      ],
    });

    const batch = prepareIncomingServerItems(
      [
        {
          provider: p1,
          items: [
            makeItem({
              hash: 'd-1',
              title: 'Dune',
              authors: ['Frank Herbert'],
              workKey: 'work:server-authoritative-dune',
              matchTier: 4,
              score: 1000,
            }),
          ],
        },
      ],
      started.synthByKey,
      () => undefined,
    );

    // Stale epoch 1 is ignored
    const stale = searchStreamReducer(started, { type: 'FLUSH_BATCH', epoch: 1, ...batch });
    expect(stale).toBe(started);
    expect(stale.works).toHaveLength(0);

    // Matching epoch 2 merges with server workKey
    const applied = searchStreamReducer(started, { type: 'FLUSH_BATCH', epoch: 2, ...batch });
    expect(applied.works).toHaveLength(1);
    expect(applied.works[0]!.workKey).toBe('work:server-authoritative-dune');
  });

  test('preserves total without single-batch overwrite and reports honest sourcesDone without Math.max fake completion (CLI-SEARCH-008/013)', () => {
    let state = searchStreamReducer(IDLE_STREAM_STATE, {
      type: 'START_SEARCH',
      epoch: 1,
      query: 'book',
      precision: true,
      providerStatuses: [
        {
          sourceId: 'ext-1',
          sourceName: 'Ext 1',
          isPrimary: false,
          status: 'streaming',
          count: 0,
          subSourcesDone: 2,
          subSourcesTotal: 5,
        },
        {
          sourceId: 'pri',
          sourceName: 'Primary',
          isPrimary: true,
          status: 'streaming',
          count: 0,
        },
      ],
    });

    // Streaming batch without total preserves undefined total; done sets authoritative total
    state = searchStreamReducer(state, {
      type: 'PROVIDER_STATUS',
      epoch: 1,
      sourceId: 'ext-1',
      patch: { status: 'error', count: 4, subSourcesDone: 2, subSourcesTotal: 5, error: 'timeout' },
    });
    state = searchStreamReducer(state, {
      type: 'PROVIDER_STATUS',
      epoch: 1,
      sourceId: 'pri',
      patch: { status: 'done', count: 10, total: 42 },
    });

    expect(state.status).toBe('ready');
    expect(state.total).toBe(46); // 4 (count fallback on errored ext-1) + 42 (done total on pri)

    const progress = buildStreamProgress(state.providerStatuses, state.warnings);
    expect(progress.active).toBe(false);
    // 2/5 from errored ext-1 + 1/1 from done pri = 3/6 (NOT 6/6 fake completion!)
    expect(progress.sourcesDone).toBe(3);
    expect(progress.sourcesTotal).toBe(6);
  });
});
