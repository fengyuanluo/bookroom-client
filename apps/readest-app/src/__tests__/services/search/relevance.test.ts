// @vitest-environment node
import { describe, expect, test } from 'vitest';
import type { Book } from '@/types/book';
import type {
  AggregatedSearchWork,
  SearchCandidate,
  SearchServerBook,
} from '@/services/search/types';
import {
  hasDerivativeMarker,
  isPrecisionMatch,
  MatchBucket,
  rankWorksByRelevance,
  scoreWorkRelevance,
  scoreWorkRelevanceDetail,
} from '@/services/search/relevance';

const makeWork = (
  key: string,
  title: string,
  author: string,
  opts: {
    origin?: SearchCandidate['origin'];
    tier?: SearchCandidate['tier'];
    hasCover?: boolean;
    candidateCount?: number;
    uniqueProviderCount?: number;
    subSourceIdPrefix?: string;
    description?: string;
    series?: string;
    tags?: string[];
    isbn?: string;
    serverMatchTier?: number;
    serverScore?: number;
  } = {},
): AggregatedSearchWork => {
  const origin = opts.origin ?? 'external';
  const serverBook: SearchServerBook | undefined =
    opts.serverMatchTier !== undefined || opts.serverScore !== undefined || opts.isbn
      ? {
          hash: key,
          format: 'EPUB',
          size: 1024,
          title,
          authors: author ? [author] : [],
          hasCover: opts.hasCover ?? false,
          addedAt: '2026-01-01T00:00:00Z',
          updatedAt: '2026-01-01T00:00:00Z',
          isbn: opts.isbn,
          description: opts.description,
          series: opts.series,
          tags: opts.tags,
          matchTier: opts.serverMatchTier,
          score: opts.serverScore,
        }
      : undefined;
  const candidate: SearchCandidate = {
    candidateId: `${key}-c0`,
    origin,
    topSourceId: origin === 'external' ? 'ext-1' : 'bookroom',
    topSourceName: origin === 'external' ? 'Ext' : 'BookRoom',
    bookId: key,
    hash: key,
    format: 'EPUB',
    title,
    authors: author ? [author] : [],
    hasCover: opts.hasCover ?? false,
    tier: opts.tier,
    tags: opts.tags,
    score: opts.serverScore,
    serverBook,
  };
  const candidates = Array.from({ length: opts.candidateCount ?? 1 }, (_, i) => ({
    ...candidate,
    candidateId: `${key}-c${i}`,
    topSourceId: opts.subSourceIdPrefix ? 'same-top' : `src-${i}`,
    subSourceId: opts.subSourceIdPrefix ? `${opts.subSourceIdPrefix}` : undefined,
  }));
  const displayBook: Book = {
    hash: key,
    format: 'EPUB',
    title,
    author,
    tags: opts.tags ?? [],
    createdAt: 0,
    updatedAt: 0,
    metadata: {
      title,
      author,
      language: 'en',
      description: opts.description,
      series: opts.series,
      isbn: opts.isbn,
    },
  };
  return {
    workKey: key,
    displayBook,
    origin,
    primaryCandidate: candidate,
    candidates,
    formats: ['EPUB'],
    topSourceIds: candidates.map((c) => c.topSourceId),
    sourceCount: candidates.length,
    uniqueProviderCount: opts.uniqueProviderCount,
    inPrimaryLibrary: origin === 'primary_library',
  };
};

describe('search relevance comparator & lightweight fallback', () => {
  test('trusts server matchTier and score directly without divergent client re-weighting (CLI-SEARCH-003)', () => {
    const extExactLowScore = makeWork('work:ext-exact', '三体', '刘慈欣', {
      origin: 'external',
      serverMatchTier: 4,
      serverScore: 488, // Real SDK score for "三体 刘慈欣"
    });
    const primaryStrongHigherScore = makeWork('work:pri-strong', '三体全集', '刘慈欣', {
      origin: 'primary_library',
      serverMatchTier: 3,
      serverScore: 680,
    });
    const extExactHigherScore = makeWork('work:ext-best', '三体', '刘慈欣', {
      origin: 'external',
      serverMatchTier: 4,
      serverScore: 1020,
    });

    // Server score is trusted verbatim without +80 TIER_BOOST or split overrides
    const detail = scoreWorkRelevanceDetail('三体 刘慈欣', extExactLowScore);
    expect(detail.fromServer).toBe(true);
    expect(detail.bucket).toBe(MatchBucket.Exact);
    expect(detail.score).toBe(488);

    // Comparator: matchTier DESC -> hasPrimaryLibraryCandidate DESC -> serverScore DESC
    const ranked = rankWorksByRelevance('三体 刘慈欣', [
      extExactLowScore,
      primaryStrongHigherScore,
      extExactHigherScore,
    ]);
    expect(ranked.map((w) => w.workKey)).toEqual([
      'work:ext-best',
      'work:ext-exact',
      'work:pri-strong',
    ]);
  });

  test('breaks server rank ties cleanly by primaryLibrary > serverScore > uniqueProviderCount > workKey ASC', () => {
    const extLowConsensus = makeWork('work:z-ext', 'Dune', 'Frank Herbert', {
      origin: 'external',
      serverMatchTier: 4,
      serverScore: 900,
      uniqueProviderCount: 1,
    });
    const extHighConsensus = makeWork('work:a-ext', 'Dune', 'Frank Herbert', {
      origin: 'external',
      serverMatchTier: 4,
      serverScore: 900,
      uniqueProviderCount: 3,
    });
    const primaryTie = makeWork('work:m-pri', 'Dune', 'Frank Herbert', {
      origin: 'primary_library',
      serverMatchTier: 4,
      serverScore: 900,
      uniqueProviderCount: 1,
    });
    const extSameConsensusB = makeWork('work:b-same', 'Dune', 'Frank Herbert', {
      origin: 'external',
      serverMatchTier: 4,
      serverScore: 900,
      uniqueProviderCount: 1,
    });

    const ranked = rankWorksByRelevance('dune', [
      extLowConsensus,
      extHighConsensus,
      primaryTie,
      extSameConsensusB,
    ]);
    expect(ranked.map((w) => w.workKey)).toEqual([
      'work:m-pri',
      'work:a-ext',
      'work:b-same',
      'work:z-ext',
    ]);
  });

  test('ranks lightweight local/OPDS fallback works accurately when server scores are absent', () => {
    const metadataHit = makeWork('meta', '宇宙社会学', '未知作者', {
      description: '关于三体的研究笔记',
    });
    const authorContainsHit = makeWork('auth-contains', '观测日记', '三体研究社');
    const exactAuthorHit = makeWork('auth-exact', '球状闪电', '三体');
    const containsHit = makeWork('cont', '走进三体世界', '某作者');
    const startsHit = makeWork('start', '三体全集典藏版', '刘慈欣');
    const exactHit = makeWork('exact', '《三体》', '刘慈欣');

    const ranked = rankWorksByRelevance('三体', [
      metadataHit,
      authorContainsHit,
      exactAuthorHit,
      containsHit,
      startsHit,
      exactHit,
    ]);
    expect(ranked.map((w) => w.workKey)).toEqual([
      'exact',
      'auth-exact',
      'start',
      'cont',
      'auth-contains',
      'meta',
    ]);
  });

  test('supports Traditional <-> Simplified CJK, Last-First OPDS authors, and precision filtering in fallback', () => {
    const tradWork = makeWork('trad', '《三體》', '劉慈欣');
    const simpWork = makeWork('simp', '《三体》', '刘慈欣');
    expect(scoreWorkRelevanceDetail('三体', tradWork).bucket).toBe(MatchBucket.Exact);
    expect(scoreWorkRelevanceDetail('三體', simpWork).bucket).toBe(MatchBucket.Exact);
    expect(scoreWorkRelevanceDetail('劉慈欣', simpWork).bucket).toBe(MatchBucket.Exact);

    const austen = makeWork('austen', 'Pride and Prejudice', 'Austen, Jane');
    expect(scoreWorkRelevanceDetail('Jane Austen', austen).bucket).toBe(MatchBucket.Exact);

    const exact = makeWork('exact', 'Dune', 'Frank Herbert');
    const tagHit = makeWork('tag', 'Arrakis Atlas', 'Scholar', { tags: ['Dune'] });
    const isbnHit = makeWork('isbn', 'Hidden Title', 'Unknown', { isbn: '978-0-441-17271-9' });
    const descOnly = makeWork('desc', 'Random Essay', 'Writer', {
      description: 'An essay referencing Dune.',
    });
    const spamZero = makeWork('spam', 'Unrelated Romance', 'Someone');

    expect(isPrecisionMatch('dune', exact)).toBe(true);
    expect(isPrecisionMatch('dune', tagHit)).toBe(true);
    expect(isPrecisionMatch('9780441172719', isbnHit)).toBe(true);
    expect(isPrecisionMatch('dune', descOnly)).toBe(false);
    expect(isPrecisionMatch('dune', spamZero)).toBe(false);

    expect(
      rankWorksByRelevance('dune', [spamZero, descOnly, tagHit, exact], { precision: true }).map(
        (w) => w.workKey,
      ),
    ).toEqual(['exact', 'tag', 'desc']);
    expect(
      rankWorksByRelevance('dune', [spamZero, descOnly, tagHit, exact], { precision: false }).map(
        (w) => w.workKey,
      ),
    ).toEqual(['exact', 'tag', 'desc', 'spam']);
  });

  test('contextual derivative detection demotes commentary/fanfic without false-positiving 《解析几何》', () => {
    expect(hasDerivativeMarker('《解析几何》')).toBe(false);
    expect(hasDerivativeMarker('三体同人小说')).toBe(true);
    expect(hasDerivativeMarker('三體深度解讀')).toBe(true);
    expect(hasDerivativeMarker('Dune Study Guide')).toBe(true);

    const canonical = makeWork('canon', '三体', '刘慈欣');
    const fanfic = makeWork('fanfic', '三体同人', '某作者');
    const guide = makeWork('guide', '三體深度解讀', '某学者');
    const ranked = rankWorksByRelevance('三体', [fanfic, guide, canonical]);
    expect(ranked[0]!.workKey).toBe('canon');
    expect(scoreWorkRelevanceDetail('三体', guide).derivativePenalty).toBe(280);
    expect(scoreWorkRelevanceDetail('三体同人', fanfic).derivativePenalty).toBe(0);
  });

  test('enforces bounded short ASCII tokens in fallback (Go vs Django, C++ vs C)', () => {
    const goBook = makeWork('go', 'Go Book', 'Writer');
    const djangoBook = makeWork('django', 'Django Book', 'Writer');
    expect(scoreWorkRelevance('go book', goBook)).toBeGreaterThan(
      scoreWorkRelevance('go book', djangoBook),
    );
    const cpp = makeWork('cpp', 'C++ Primer', 'Lippman');
    const cProg = makeWork('c', 'C Programming', 'K&R');
    expect(scoreWorkRelevanceDetail('C++', cpp).bucket).toBe(MatchBucket.Strong);
    expect(scoreWorkRelevanceDetail('C++', cProg).bucket).toBe(MatchBucket.None);
  });
});
