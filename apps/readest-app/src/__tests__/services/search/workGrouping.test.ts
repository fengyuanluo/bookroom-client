// @vitest-environment node
import { describe, expect, test } from 'vitest';
import type { SearchSource } from '@/types/searchSource';
import type { ServerBook } from '@/services/bookroom/api';
import {
  computeWorkKey,
  mergeCandidatesIntoWorks,
  serverBookToCandidates,
} from '@/services/search/workGrouping';

const srcA: SearchSource = {
  id: 'src-a',
  name: 'Source A',
  url: 'https://a.example.com',
  enabled: true,
  anonymous: true,
};

const srcB: SearchSource = {
  id: 'src-b',
  name: 'Source B',
  url: 'https://b.example.com',
  enabled: true,
  anonymous: true,
};

const makeItem = (over: Partial<ServerBook>): ServerBook => ({
  hash: 'h1',
  format: 'EPUB',
  size: 1024,
  title: 'Test Book',
  authors: ['Author Name'],
  hasCover: false,
  addedAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
  ...over,
});

describe('workGrouping', () => {
  test('merges NFKC equivalent titles and English "Last, First" authors across sources', () => {
    const key1 = computeWorkKey({
      title: 'The Left Hand of Darkness',
      authors: ['Ursula K. Le Guin'],
      language: 'en',
    });
    const key2 = computeWorkKey({
      title: 'Ｔｈｅ　Ｌｅｆｔ　Ｈａｎｄ　ｏｆ　Ｄａｒｋｎｅｓｓ',
      authors: ['Le Guin, Ursula K.'],
      language: 'en',
    });
    expect(key1).toBe(key2);
  });

  test('preserves volume markers and seriesIndex so distinct volumes never merge', () => {
    const vol1Cn = computeWorkKey({ title: '三体 第一部', authors: ['刘慈欣'] });
    const vol2Cn = computeWorkKey({ title: '三体 第二部', authors: ['刘慈欣'] });
    expect(vol1Cn).not.toBe(vol2Cn);

    const vol1En = computeWorkKey({ title: 'Dune Vol. 1', authors: ['Frank Herbert'] });
    const vol2En = computeWorkKey({ title: 'Dune Vol. 2', authors: ['Frank Herbert'] });
    expect(vol1En).not.toBe(vol2En);

    const partUp = computeWorkKey({ title: '白夜行 上册', authors: ['东野圭吾'] });
    const partDown = computeWorkKey({ title: '白夜行 下册', authors: ['东野圭吾'] });
    expect(partUp).not.toBe(partDown);

    const idx1 = computeWorkKey({ title: 'Foundation', authors: ['Isaac Asimov'], seriesIndex: 1 });
    const idx2 = computeWorkKey({ title: 'Foundation', authors: ['Isaac Asimov'], seriesIndex: 2 });
    expect(idx1).not.toBe(idx2);
  });

  test('forbids merging empty / Unknown / 佚名 authors by title alone across sources', () => {
    const k1 = computeWorkKey({
      title: '红楼梦',
      authors: ['Unknown'],
      hash: '1',
      topSourceId: 'src-a',
    });
    const k2 = computeWorkKey({
      title: '红楼梦',
      authors: ['佚名'],
      hash: '1',
      topSourceId: 'src-b',
    });
    const k3 = computeWorkKey({
      title: '红楼梦',
      authors: [],
      hash: '2',
      topSourceId: 'src-a',
    });
    expect(k1).not.toBe(k2);
    expect(k1).not.toBe(k3);

    // Same ISBN with unknown author IS allowed to merge across sources
    const isbnA = computeWorkKey({
      title: 'Mystery',
      authors: ['Unknown'],
      isbn: '978-0-14-044913-6',
      topSourceId: 'src-a',
    });
    const isbnB = computeWorkKey({
      title: 'Mystery (Edition)',
      authors: [''],
      isbn: '9780140449136',
      topSourceId: 'src-b',
    });
    expect(isbnA).toBe(isbnB);

    // Same 32-char real hex hash with unknown author IS allowed to merge
    const realHash = 'a'.repeat(32);
    const hashA = computeWorkKey({
      title: 'Book',
      authors: ['未知'],
      hash: realHash,
      topSourceId: 'src-a',
    });
    const hashB = computeWorkKey({
      title: 'Book',
      authors: ['Anonymous'],
      hash: realHash,
      topSourceId: 'src-b',
    });
    expect(hashA).toBe(hashB);
  });

  test('expands alternates and updates existing works in place without reordering', () => {
    const itemA1 = makeItem({
      hash: 'ext-1',
      title: '三体',
      authors: ['刘慈欣'],
      format: 'TXT',
      source: { id: 'sub1', name: '子站1' },
      alternates: [
        {
          id: 'ext-1-epub',
          sourceId: 'sub2',
          sourceName: '子站2',
          format: 'EPUB',
          size: 2048,
          quality: '精校',
          filePath: '/api/v1/books/ext-1/file?source=sub2',
        },
      ],
    });
    const itemA2 = makeItem({ hash: 'ext-2', title: '球状闪电', authors: ['刘慈欣'] });
    const itemB1 = makeItem({ hash: 'ext-b1', title: '三体', authors: ['刘慈欣'], format: 'EPUB' });

    const candsA1 = serverBookToCandidates(itemA1, {
      topSourceId: srcA.id,
      topSourceName: srcA.name,
      isPrimary: false,
      source: srcA,
    });
    const candsA2 = serverBookToCandidates(itemA2, {
      topSourceId: srcA.id,
      topSourceName: srcA.name,
      isPrimary: false,
      source: srcA,
    });
    const candsB1 = serverBookToCandidates(itemB1, {
      topSourceId: srcB.id,
      topSourceName: srcB.name,
      isPrimary: false,
      source: srcB,
    });

    const step1 = mergeCandidatesIntoWorks(
      [],
      [
        {
          workKey: computeWorkKey({ title: itemA1.title, authors: itemA1.authors }),
          candidates: candsA1,
        },
        {
          workKey: computeWorkKey({ title: itemA2.title, authors: itemA2.authors }),
          candidates: candsA2,
        },
      ],
    );
    expect(step1).toHaveLength(2);
    expect(step1[0]!.candidates).toHaveLength(2);
    expect(step1[0]!.formats).toEqual(['TXT', 'EPUB']);

    // Merging itemB1 (matching 三体) updates index 0 in place; 球状闪电 stays at index 1.
    const step2 = mergeCandidatesIntoWorks(step1, [
      {
        workKey: computeWorkKey({ title: itemB1.title, authors: itemB1.authors }),
        candidates: candsB1,
      },
    ]);
    expect(step2).toHaveLength(2);
    expect(step2[0]!.displayBook.title).toBe('三体');
    expect(step2[1]!.displayBook.title).toBe('球状闪电');
    expect(step2[0]!.candidates).toHaveLength(3);
    expect(step2[0]!.topSourceIds).toEqual(['src-a', 'src-b']);
  });

  test('orders candidates deterministically across tiers (primary > cached > file > online) and enriches metadata in place', () => {
    const workKey = computeWorkKey({ title: '凡人修仙传', authors: ['忘语'] });
    const onlineItem = makeItem({
      hash: 'a_online',
      title: '凡人修仙传',
      authors: ['忘语'],
      format: 'TXT',
      tier: 'online',
      sourceKind: 'text',
      chapterCount: 2446,
      latestChapter: '第2446章 飞升仙界',
      availableFormats: ['txt', 'epub'],
    });
    const cachedItem = makeItem({
      hash: 'a_cached',
      title: '凡人修仙传',
      authors: ['忘语'],
      format: 'EPUB',
      tier: 'cached',
      cached: true,
      description: '一个普通的山村穷小子，偶然之下，跨入到一个江湖小门派。',
    });
    const fileItem = makeItem({
      hash: 'a_file',
      title: '凡人修仙传',
      authors: ['忘语'],
      format: 'EPUB',
      tier: 'file',
    });

    const onlineCands = serverBookToCandidates(onlineItem, {
      topSourceId: srcA.id,
      topSourceName: srcA.name,
      isPrimary: false,
      source: srcA,
    });
    const fileCands = serverBookToCandidates(fileItem, {
      topSourceId: srcB.id,
      topSourceName: srcB.name,
      isPrimary: false,
      source: srcB,
    });
    const cachedCands = serverBookToCandidates(cachedItem, {
      topSourceId: srcA.id,
      topSourceName: srcA.name,
      isPrimary: false,
      source: srcA,
    });

    const step1 = mergeCandidatesIntoWorks([], [{ workKey, candidates: onlineCands }]);
    const step2 = mergeCandidatesIntoWorks(step1, [{ workKey, candidates: fileCands }]);
    const step3 = mergeCandidatesIntoWorks(step2, [{ workKey, candidates: cachedCands }]);

    expect(step3).toHaveLength(1);
    expect(step3[0]!.candidates.map((c) => c.hash)).toEqual(['a_cached', 'a_file', 'a_online']);
    expect(step3[0]!.primaryCandidate.hash).toBe('a_cached');
    expect(step3[0]!.displayBook.metadata?.description).toContain('山村穷小子');
    expect(step3[0]!.candidates[2]!.availableFormats).toEqual(['txt', 'epub']);
    expect(step3[0]!.candidates[2]!.chapterCount).toBe(2446);
  });

  test('normalizes lowercase ServerBook.format without alternates (CLI-P2-06)', () => {
    const item = makeItem({ hash: 'lower-1', format: 'epub', alternates: undefined });
    const candidates = serverBookToCandidates(item, {
      topSourceId: srcA.id,
      topSourceName: srcA.name,
      isPrimary: false,
      source: srcA,
    });
    expect(candidates).toHaveLength(1);
    expect(candidates[0]!.format).toBe('EPUB');
  });
});
