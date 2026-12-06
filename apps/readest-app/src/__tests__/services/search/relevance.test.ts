// @vitest-environment node
import { describe, expect, test } from 'vitest';
import type { Book } from '@/types/book';
import type { AggregatedSearchWork, SearchCandidate } from '@/services/search/types';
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
  } = {},
): AggregatedSearchWork => {
  const origin = opts.origin ?? 'external';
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

describe('search relevance scorer', () => {
  test('ranks CJK exact title > exact author > startsWith > contains > author contains > metadata', () => {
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

  test('scores multi-author exact matches and multi-token Latin title+author queries', () => {
    const partial = makeWork('partial', 'Dune Encyclopedia', 'Willis E. McNelly');
    const crossField = makeWork('cross', 'Dune', 'Frank Herbert');
    const multiAuthor = makeWork('multi', 'Children of Dune', 'Brian Herbert, Frank Herbert');

    const ranked = rankWorksByRelevance('dune frank herbert', [partial, crossField, multiAuthor]);
    expect(ranked[0]!.workKey).toBe('cross');
    expect(scoreWorkRelevance('frank herbert', multiAuthor)).toBeGreaterThan(
      scoreWorkRelevance('frank herbert', partial),
    );
  });

  test('uses consensus, tier, and metadata quality as tie-breakers while staying stable on equal scores', () => {
    const onlinePlain = makeWork('a', 'Dune', 'Author', {
      origin: 'external',
      tier: 'online',
      hasCover: false,
      candidateCount: 1,
    });
    const cachedMulti = makeWork('b', 'Dune', 'Author', {
      origin: 'external',
      tier: 'cached',
      hasCover: true,
      candidateCount: 3,
    });
    const localPrimary = makeWork('c', 'Dune', 'Author', {
      origin: 'primary_library',
      hasCover: true,
      candidateCount: 3,
    });

    const ranked = rankWorksByRelevance('dune', [onlinePlain, cachedMulti, localPrimary]);
    expect(ranked.map((w) => w.workKey)).toEqual(['c', 'b', 'a']);

    const tie1 = makeWork('tie-1', 'Unrelated One', 'Someone');
    const tie2 = makeWork('tie-2', 'Unrelated Two', 'Someone');
    expect(
      rankWorksByRelevance('missing', [tie1, tie2], { precision: false }).map((w) => w.workKey),
    ).toEqual(['tie-1', 'tie-2']);
    expect(rankWorksByRelevance('missing', [tie1, tie2])).toEqual([]);
    expect(rankWorksByRelevance('Unrelated', [tie1, tie2]).map((w) => w.workKey)).toEqual([
      'tie-1',
      'tie-2',
    ]);
  });

  test('normalizes "Last, First" OPDS authors without splitting on comma (CLI-P1-04)', () => {
    const austen = makeWork('austen', 'Pride and Prejudice', 'Austen, Jane');
    const bio = makeWork('bio', 'Jane Austen: A Biography', 'Some Biographer');
    const ranked = rankWorksByRelevance('Jane Austen', [bio, austen]);
    expect(ranked[0]!.workKey).toBe('austen');
    expect(scoreWorkRelevance('Jane Austen', austen)).toBeGreaterThanOrEqual(850);

    const leguin = makeWork('leguin', 'The Left Hand of Darkness', 'Le Guin, Ursula K.');
    expect(scoreWorkRelevance('Ursula K. Le Guin', leguin)).toBeGreaterThanOrEqual(850);
  });

  test('strips bracketed tags/edition tails, boosts <title> <author> splits, updates tier boosts, and expands junk authors (CLI-P1-05)', () => {
    const bracketedExact = makeWork('br-exact', '《三体》（精校版）', '刘慈欣');
    const sequel = makeWork('sequel', '三体之死', '其他作者');
    const rankedSingle = rankWorksByRelevance('三体', [sequel, bracketedExact]);
    expect(rankedSingle[0]!.workKey).toBe('br-exact');

    const exactSplit = makeWork('split-exact', '《三体》', '刘慈欣');
    const dirtyScraped = makeWork('dirty', '三体（刘慈欣著）', '未知作者');
    const anthology = makeWork('anthology', '三体：刘慈欣精选', '某编者');
    const rankedSplit = rankWorksByRelevance('三体 刘慈欣', [anthology, dirtyScraped, exactSplit]);
    expect(rankedSplit[0]!.workKey).toBe('split-exact');

    // Preserves volume markers inside brackets.
    const vol2 = makeWork('vol2', '三体（第二部）', '刘慈欣');
    expect(scoreWorkRelevance('三体 第二部', vol2)).toBeGreaterThanOrEqual(1000);

    // Strips author tags/prefixes/roles and gates quality bonuses on zero-match works.
    const taggedAuthor = makeWork('tagged', 'Dune', '作者: [美] Frank Herbert 著');
    expect(scoreWorkRelevance('Frank Herbert', taggedAuthor)).toBeGreaterThanOrEqual(850);

    const junk1 = makeWork('j1', 'Dune', '未知作者');
    const junk2 = makeWork('j2', 'Dune', '无名');
    const known = makeWork('known', 'Dune', 'Frank Herbert');
    expect(scoreWorkRelevance('Dune', known)).toBeGreaterThan(scoreWorkRelevance('Dune', junk1));
    expect(scoreWorkRelevance('Dune', junk1)).toBe(scoreWorkRelevance('Dune', junk2));

    // Zero-match works get 0 score (no ungrounded consensus/tier boost).
    const zeroPrimary = makeWork('zp', 'Completely Unrelated', 'Unknown', {
      origin: 'primary_library',
      hasCover: true,
      candidateCount: 5,
    });
    expect(scoreWorkRelevance('missing query', zeroPrimary)).toBe(0);
  });

  test('matches Traditional <-> Simplified CJK seamlessly and uses uniqueProviderCount consensus', () => {
    const tradWork = makeWork('trad', '《三體》', '劉慈欣');
    const simpWork = makeWork('simp', '《三体》', '刘慈欣');
    expect(scoreWorkRelevanceDetail('三体', tradWork).bucket).toBe(MatchBucket.Exact);
    expect(scoreWorkRelevanceDetail('三體', simpWork).bucket).toBe(MatchBucket.Exact);
    expect(scoreWorkRelevanceDetail('劉慈欣', simpWork).bucket).toBe(MatchBucket.Exact);

    // 5 candidates from the SAME source/subSource must not beat 2 distinct independent providers
    const sameSourceFiveFormats = makeWork('same5', '三体', '刘慈欣', {
      candidateCount: 5,
      subSourceIdPrefix: 'only-sub',
    });
    const twoIndependentSources = makeWork('two-indep', '三体', '刘慈欣', {
      candidateCount: 2,
    });
    expect(scoreWorkRelevance('三体', twoIndependentSources)).toBeGreaterThan(
      scoreWorkRelevance('三体', sameSourceFiveFormats),
    );
  });

  test('demotes derivative/fanfic/commentary titles unless query asks for them', () => {
    expect(hasDerivativeMarker('三体同人小说')).toBe(true);
    expect(hasDerivativeMarker('三體深度解讀')).toBe(true);
    expect(hasDerivativeMarker('Dune Study Guide')).toBe(true);
    expect(hasDerivativeMarker('Dune')).toBe(false);

    const canonical = makeWork('canon', '三体', '刘慈欣');
    const fanfic = makeWork('fanfic', '三体同人', '某作者');
    const guide = makeWork('guide', '三體深度解讀', '某学者');
    const summary = makeWork('summary', '三体导读与书评', '某编者');

    const ranked = rankWorksByRelevance('三体', [fanfic, guide, summary, canonical]);
    expect(ranked[0]!.workKey).toBe('canon');
    expect(scoreWorkRelevanceDetail('三体', fanfic).bucket).toBeLessThanOrEqual(
      MatchBucket.Contains,
    );
    expect(scoreWorkRelevanceDetail('三体', guide).derivativePenalty).toBe(280);

    // When user explicitly queries derivative marker, no demotion applies
    const explicit = rankWorksByRelevance('三体同人', [canonical, fanfic]);
    expect(explicit[0]!.workKey).toBe('fanfic');
    expect(scoreWorkRelevanceDetail('三体同人', fanfic).derivativePenalty).toBe(0);
  });

  test('supports precision filtering ON vs OFF, tag/ISBN precision, and short ASCII word boundaries', () => {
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

    // Precision ON (default): drops Bucket 0 spam, keeps Bucket 1 below Bucket >= 2
    const precisionOn = rankWorksByRelevance('dune', [spamZero, descOnly, tagHit, exact], {
      precision: true,
    });
    expect(precisionOn.map((w) => w.workKey)).toEqual(['exact', 'tag', 'desc']);

    // Precision OFF: pushes Bucket 0 strictly to the bottom tail bucket
    const precisionOff = rankWorksByRelevance('dune', [spamZero, descOnly, tagHit, exact], {
      precision: false,
    });
    expect(precisionOff.map((w) => w.workKey)).toEqual(['exact', 'tag', 'desc', 'spam']);

    // Short ASCII token boundaries & tech tokens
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
