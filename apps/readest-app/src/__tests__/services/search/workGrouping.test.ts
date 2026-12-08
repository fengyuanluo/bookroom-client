// @vitest-environment node
import { describe, expect, test } from 'vitest';
import type { SearchSource } from '@/types/searchSource';
import type { ServerBook } from '@/services/bookroom/api';
import {
  alternateToSearchCandidate,
  computeWorkKey,
  IncrementalWorkGrouper,
  mergeCandidatesIntoWorks,
  normalizeAuthorsForWorkKey,
  resolveServerBookWorkKey,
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
    expect(step1[0]!.formats).toEqual(['EPUB', 'TXT']);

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

  test('normalizes Traditional <-> Simplified titles, authors, bracketed tags, and edition tails into one workKey', () => {
    const kTrad = computeWorkKey({
      title: '《三體》【精校版】(全本)',
      authors: ['作者: [中] 劉慈欣 著'],
    });
    const kSimp = computeWorkKey({
      title: '三体 [EPUB]',
      authors: ['刘慈欣'],
    });
    expect(kTrad).toBe(kSimp);
    expect(kTrad).toBe('work:三体::刘慈欣');

    // Distinct volumes with Traditional vs Simplified markers remain separate
    const v1Trad = computeWorkKey({ title: '三體 第1冊', authors: ['劉慈欣'] });
    const v1Simp = computeWorkKey({ title: '三体 第1册', authors: ['刘慈欣'] });
    const v2Simp = computeWorkKey({ title: '三体 第2册', authors: ['刘慈欣'] });
    expect(v1Trad).toBe(v1Simp);
    expect(v1Simp).not.toBe(v2Simp);
  });

  test('bridges ISBN <-> work:title::author in both arrival orders without splitting works', () => {
    const authoredWithIsbn = makeItem({
      hash: 'a-book',
      title: '三体',
      authors: ['刘慈欣'],
      isbn: '978-7-5366-9293-0',
      format: 'EPUB',
    });
    const variantTitleSameIsbn = makeItem({
      hash: 'b-book',
      title: 'The Three-Body Problem',
      authors: [],
      isbn: '9787536692930',
      format: 'MOBI',
    });

    const candsA = serverBookToCandidates(authoredWithIsbn, {
      topSourceId: srcA.id,
      topSourceName: srcA.name,
      isPrimary: false,
      source: srcA,
    });
    const candsB = serverBookToCandidates(variantTitleSameIsbn, {
      topSourceId: srcB.id,
      topSourceName: srcB.name,
      isPrimary: false,
      source: srcB,
    });

    const wkA = computeWorkKey({
      title: authoredWithIsbn.title,
      authors: authoredWithIsbn.authors,
      isbn: authoredWithIsbn.isbn,
    });
    const wkB = computeWorkKey({
      title: variantTitleSameIsbn.title,
      authors: variantTitleSameIsbn.authors,
      isbn: variantTitleSameIsbn.isbn,
      topSourceId: srcB.id,
    });
    expect(wkA).toBe('work:三体::刘慈欣');
    expect(wkB).toBe('isbn:9787536692930');

    // Order 1: authored arrives first, isbn-only arrives second
    const forward = mergeCandidatesIntoWorks(
      mergeCandidatesIntoWorks(
        [],
        [{ workKey: wkA, candidates: candsA, isbn: authoredWithIsbn.isbn }],
      ),
      [{ workKey: wkB, candidates: candsB, isbn: variantTitleSameIsbn.isbn }],
    );
    expect(forward).toHaveLength(1);
    expect(forward[0]!.workKey).toBe('work:三体::刘慈欣');
    expect(forward[0]!.candidates).toHaveLength(2);
    expect(forward[0]!.uniqueProviderCount).toBe(2);

    // Order 2: isbn-only arrives first, authored arrives second
    const reverse = mergeCandidatesIntoWorks(
      mergeCandidatesIntoWorks(
        [],
        [{ workKey: wkB, candidates: candsB, isbn: variantTitleSameIsbn.isbn }],
      ),
      [{ workKey: wkA, candidates: candsA, isbn: authoredWithIsbn.isbn }],
    );
    expect(reverse).toHaveLength(1);
    expect(reverse[0]!.workKey).toBe('work:三体::刘慈欣');
    expect(reverse[0]!.candidates).toHaveLength(2);
    expect(reverse[0]!.uniqueProviderCount).toBe(2);
  });

  test('performs Pass-2 authorless reconciliation in both orders while respecting frozenWorkKeys and ambiguity', () => {
    const authored = makeItem({ hash: 'auth-1', title: '詭秘之主', authors: ['愛潛水的烏賊'] });
    const anon = makeItem({ hash: 'anon-1', title: '诡秘之主', authors: ['未知'] });
    const wkAuth = computeWorkKey({ title: authored.title, authors: authored.authors });
    const wkAnon = computeWorkKey({
      title: anon.title,
      authors: anon.authors,
      hash: anon.hash,
      topSourceId: srcB.id,
    });
    expect(wkAnon.startsWith('anon:')).toBe(true);

    const cAuth = serverBookToCandidates(authored, {
      topSourceId: srcA.id,
      topSourceName: srcA.name,
      isPrimary: false,
      source: srcA,
    });
    const cAnon = serverBookToCandidates(anon, {
      topSourceId: srcB.id,
      topSourceName: srcB.name,
      isPrimary: false,
      source: srcB,
    });

    // Authored first -> anon reconciles in
    const authoredFirst = mergeCandidatesIntoWorks(
      mergeCandidatesIntoWorks([], [{ workKey: wkAuth, candidates: cAuth }]),
      [{ workKey: wkAnon, candidates: cAnon }],
    );
    expect(authoredFirst).toHaveLength(1);
    expect(authoredFirst[0]!.workKey).toBe(wkAuth);
    expect(authoredFirst[0]!.candidates).toHaveLength(2);

    // Authorless first -> authored upgrades slot without duplicating
    const stepAnon = mergeCandidatesIntoWorks([], [{ workKey: wkAnon, candidates: cAnon }]);
    const anonFirst = mergeCandidatesIntoWorks(stepAnon, [{ workKey: wkAuth, candidates: cAuth }]);
    expect(anonFirst).toHaveLength(1);
    expect(anonFirst[0]!.workKey).toBe(wkAuth);
    expect(anonFirst[0]!.candidates).toHaveLength(2);

    // Frozen anon key is preserved cleanly without duplicating candidates
    const frozenRes = mergeCandidatesIntoWorks(
      stepAnon,
      [{ workKey: wkAuth, candidates: cAuth }],
      undefined,
      { frozenWorkKeys: new Set([wkAnon]) },
    );
    expect(frozenRes).toHaveLength(2);
    expect(frozenRes.map((w) => w.workKey)).toEqual([wkAnon, wkAuth]);
    expect(frozenRes[0]!.candidates).toHaveLength(1);
    expect(frozenRes[1]!.candidates).toHaveLength(1);

    // Ambiguous title (2 distinct authors) must NOT reconcile anon
    const authOther = makeItem({ hash: 'auth-2', title: '诡秘之主', authors: ['另一作者'] });
    const cAuthOther = serverBookToCandidates(authOther, {
      topSourceId: srcB.id,
      topSourceName: srcB.name,
      isPrimary: false,
      source: srcB,
    });
    const ambiguous = mergeCandidatesIntoWorks(
      [],
      [
        { workKey: wkAuth, candidates: cAuth },
        {
          workKey: computeWorkKey({ title: authOther.title, authors: authOther.authors }),
          candidates: cAuthOther,
        },
        { workKey: wkAnon, candidates: cAnon },
      ],
    );
    expect(ambiguous).toHaveLength(3);
  });

  test('tracks uniqueProviderCount without inflating on same-source formats and enforces quality-first primary selection', () => {
    // Same source + subSource offering 3 formats => uniqueProviderCount = 1, file order EPUB > AZW3 > TXT
    const multiFormatSameSource = makeItem({
      hash: 'mf-1',
      title: 'Dune',
      authors: ['Frank Herbert'],
      format: 'TXT',
      tier: 'file',
      source: { id: 'sub-1', name: 'Sub 1' },
      alternates: [
        {
          id: 'mf-azw3',
          sourceId: 'sub-1',
          sourceName: 'Sub 1',
          format: 'AZW3',
          filePath: '/a.azw3',
        },
        {
          id: 'mf-epub',
          sourceId: 'sub-1',
          sourceName: 'Sub 1',
          format: 'EPUB',
          filePath: '/a.epub',
        },
      ],
    });
    const cSame = serverBookToCandidates(multiFormatSameSource, {
      topSourceId: srcA.id,
      topSourceName: srcA.name,
      isPrimary: false,
      source: srcA,
    });
    const sameWork = mergeCandidatesIntoWorks(
      [],
      [{ workKey: 'work:dune::frank herbert', candidates: cSame }],
    );
    expect(sameWork[0]!.sourceCount).toBe(3);
    expect(sameWork[0]!.uniqueProviderCount).toBe(1);
    expect(sameWork[0]!.primaryCandidate.format).toBe('EPUB');

    // Online tier: quality EPUB (cover + description + score) beats raw high-chapterCount TXT
    const onlineTxtHighChapters = makeItem({
      hash: 'on-txt',
      title: '剑来',
      authors: ['烽火戏诸侯'],
      format: 'TXT',
      tier: 'online',
      sourceKind: 'text',
      hasCover: false,
      chapterCount: 9999,
      source: { id: 'raw-site', name: 'Raw' },
    });
    const onlineEpubRich = makeItem({
      hash: 'on-epub',
      title: '剑来',
      authors: ['烽火戏诸侯'],
      format: 'EPUB',
      tier: 'online',
      sourceKind: 'text',
      hasCover: true,
      description: '大千世界，无奇不有。陈平安的江湖与剑道。',
      tags: ['仙侠', '奇幻'],
      score: 30,
      chapterCount: 1200,
      source: { id: 'clean-site', name: 'Clean' },
    });
    const worksOnline = mergeCandidatesIntoWorks(
      [],
      [
        {
          workKey: 'work:剑来::烽火戏诸侯',
          candidates: [
            ...serverBookToCandidates(onlineTxtHighChapters, {
              topSourceId: srcA.id,
              topSourceName: srcA.name,
              isPrimary: false,
              source: srcA,
            }),
            ...serverBookToCandidates(onlineEpubRich, {
              topSourceId: srcB.id,
              topSourceName: srcB.name,
              isPrimary: false,
              source: srcB,
            }),
          ],
        },
      ],
    );
    expect(worksOnline[0]!.uniqueProviderCount).toBe(2);
    expect(worksOnline[0]!.primaryCandidate.hash).toBe('on-epub');
    expect(worksOnline[0]!.primaryCandidate.format).toBe('EPUB');
  });

  test('trusts serverBook.workKey directly and aligns fallback computeWorkKey with SDK (CLI-SEARCH-005)', () => {
    const serverKeyed = makeItem({
      hash: 'srv-1',
      title: 'Localized Variant Title',
      authors: ['Different Author'],
      workKey: 'work:canonical-from-server::author',
    } as Partial<ServerBook>);
    expect(resolveServerBookWorkKey(serverKeyed, srcA.id)).toBe(
      'work:canonical-from-server::author',
    );

    // Fallback strips CJK spaces & converts ISBN-10 to ISBN-13 like SDK ComputeWorkKey
    expect(computeWorkKey({ title: '三体 第一部', authors: ['刘慈欣'] })).toBe(
      'work:三体第一部::刘慈欣::第一部',
    );
    expect(computeWorkKey({ title: '三体', authors: [], isbn: '7-5366-9293-5' })).toBe(
      'isbn:9787536692930',
    );
  });

  test('records mergedFrom provenance when anon: or isbn: slots reconcile into work: slots (CLI-SEARCH-004)', () => {
    const authored = makeItem({
      hash: 'auth-prov',
      title: '三体',
      authors: ['刘慈欣'],
      isbn: '9787536692930',
    });
    const anon = makeItem({ hash: 'anon-prov', title: '三体', authors: ['未知'] });
    const isbnOnly = makeItem({
      hash: 'isbn-prov',
      title: 'The Three-Body Problem',
      authors: [],
      isbn: '9787536692930',
    });

    const wkAuth = computeWorkKey({ title: authored.title, authors: authored.authors });
    const wkAnon = computeWorkKey({
      title: anon.title,
      authors: anon.authors,
      hash: anon.hash,
      topSourceId: srcB.id,
    });
    const wkIsbn = computeWorkKey({
      title: isbnOnly.title,
      authors: isbnOnly.authors,
      isbn: isbnOnly.isbn,
    });

    const cAuth = serverBookToCandidates(authored, {
      topSourceId: srcA.id,
      topSourceName: srcA.name,
      isPrimary: false,
      source: srcA,
    });
    const cAnon = serverBookToCandidates(anon, {
      topSourceId: srcB.id,
      topSourceName: srcB.name,
      isPrimary: false,
      source: srcB,
    });
    const cIsbn = serverBookToCandidates(isbnOnly, {
      topSourceId: srcB.id,
      topSourceName: srcB.name,
      isPrimary: false,
      source: srcB,
    });

    // anon + isbn arrive first, then authored upgrades & absorbs both
    const step1 = mergeCandidatesIntoWorks([], [{ workKey: wkAnon, candidates: cAnon }]);
    const step2 = mergeCandidatesIntoWorks(step1, [{ workKey: wkIsbn, candidates: cIsbn }]);
    const step3 = mergeCandidatesIntoWorks(step2, [
      { workKey: wkAuth, candidates: cAuth, isbn: authored.isbn },
    ]);

    expect(step3).toHaveLength(1);
    expect(step3[0]!.workKey).toBe(wkAuth);
    expect(step3[0]!.mergedFrom).toEqual(expect.arrayContaining([wkAnon, wkIsbn]));
    expect(step3[0]!.mergedFrom).not.toContain(wkAuth);
  });

  test('propagates detailPath with detailUrl fallback on candidates and alternates (ARCH-004, SDK-WIRE-005)', () => {
    const item = makeItem({
      hash: 'det-1',
      title: 'Detail Path Book',
      authors: ['Author'],
      detailPath: '/api/v1/books/det-1/detail',
      alternates: [
        {
          id: 'alt-det',
          sourceId: 'sub-1',
          sourceName: 'Sub 1',
          hash: 'det-1',
          format: 'EPUB',
          filePath: '',
          detailPath: '/api/v1/books/det-1/alt-detail',
          directDownload: false,
        } as unknown as NonNullable<ServerBook['alternates']>[number],
      ],
    } as Partial<ServerBook>);

    const cands = serverBookToCandidates(item, {
      topSourceId: srcA.id,
      topSourceName: srcA.name,
      isPrimary: false,
      source: srcA,
    });
    expect(cands[0]!.detailPath).toBe('/api/v1/books/det-1/detail');
    expect(cands[1]!.detailPath).toBe('/api/v1/books/det-1/alt-detail');
    expect(cands[1]!.directDownload).toBe(false);

    const legacyAlt = alternateToSearchCandidate(
      {
        id: 'legacy-1',
        sourceId: 'sub-2',
        sourceName: 'Sub 2',
        format: 'EPUB',
        detailUrl: 'https://example.com/legacy-detail',
        directDownload: false,
      },
      {
        topSourceId: srcA.id,
        topSourceName: srcA.name,
        origin: 'external',
        fallbackBookId: 'det-1',
        fallbackTitle: 'Detail Path Book',
        fallbackAuthors: ['Author'],
        fallbackHasCover: false,
      },
    );
    expect(legacyAlt?.detailPath).toBe('https://example.com/legacy-detail');
    expect(legacyAlt?.detailUrl).toBe('https://example.com/legacy-detail');
  });

  test('IncrementalWorkGrouper produces identical works across incremental batches as mergeCandidatesIntoWorks', () => {
    const authored = makeItem({
      hash: 'inc-auth',
      title: '三体',
      authors: ['刘慈欣'],
      isbn: '9787536692930',
    });
    const anon = makeItem({ hash: 'inc-anon', title: '三体', authors: ['N/A'] });
    const isbnOnly = makeItem({
      hash: 'inc-isbn',
      title: 'The Three-Body Problem',
      authors: [],
      isbn: '9787536692930',
    });
    const separate = makeItem({
      hash: 'inc-sep',
      title: '沙丘',
      authors: ['Frank Herbert'],
    });

    const batch1 = [
      {
        workKey: resolveServerBookWorkKey(anon, srcB.id),
        candidates: serverBookToCandidates(anon, {
          topSourceId: srcB.id,
          topSourceName: srcB.name,
          isPrimary: false,
          source: srcB,
        }),
      },
      {
        workKey: resolveServerBookWorkKey(separate, srcA.id),
        candidates: serverBookToCandidates(separate, {
          topSourceId: srcA.id,
          topSourceName: srcA.name,
          isPrimary: false,
          source: srcA,
        }),
      },
    ];
    const batch2 = [
      {
        workKey: resolveServerBookWorkKey(isbnOnly, srcB.id),
        candidates: serverBookToCandidates(isbnOnly, {
          topSourceId: srcB.id,
          topSourceName: srcB.name,
          isPrimary: false,
          source: srcB,
        }),
        isbn: isbnOnly.isbn,
      },
    ];
    const batch3 = [
      {
        workKey: resolveServerBookWorkKey(authored, srcA.id),
        candidates: serverBookToCandidates(authored, {
          topSourceId: srcA.id,
          topSourceName: srcA.name,
          isPrimary: false,
          source: srcA,
        }),
        isbn: authored.isbn,
      },
    ];

    const grouper = new IncrementalWorkGrouper();
    grouper.appendBatch(batch1);
    grouper.appendBatch(batch2);
    const incResult = grouper.appendBatch(batch3);

    const bStep1 = mergeCandidatesIntoWorks([], batch1);
    const bStep2 = mergeCandidatesIntoWorks(bStep1, batch2);
    const batchResult = mergeCandidatesIntoWorks(bStep2, batch3);

    expect(incResult.map((w) => ({ workKey: w.workKey, mergedFrom: w.mergedFrom }))).toEqual(
      batchResult.map((w) => ({ workKey: w.workKey, mergedFrom: w.mergedFrom })),
    );
    expect(incResult[0]!.candidates.map((c) => c.candidateId)).toEqual(
      batchResult[0]!.candidates.map((c) => c.candidateId),
    );
  });

  test('normalizeAuthorsForWorkKey filters junk placeholders before splitting on slash separators (#122)', () => {
    expect(normalizeAuthorsForWorkKey(['未知', '佚名', 'N/A', '暂无'])).toBe('');
    expect(normalizeAuthorsForWorkKey(['N/A', 'Jane Doe'])).toBe('jane doe');
  });
});
