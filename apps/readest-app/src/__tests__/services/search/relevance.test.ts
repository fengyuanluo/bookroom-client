// @vitest-environment node
import { describe, expect, test } from 'vitest';
import type { Book } from '@/types/book';
import type { AggregatedSearchWork, SearchCandidate } from '@/services/search/types';
import { rankWorksByRelevance, scoreWorkRelevance } from '@/services/search/relevance';

const makeWork = (
  key: string,
  title: string,
  author: string,
  opts: {
    origin?: SearchCandidate['origin'];
    tier?: SearchCandidate['tier'];
    hasCover?: boolean;
    candidateCount?: number;
    description?: string;
    series?: string;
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
  };
  const candidates = Array.from({ length: opts.candidateCount ?? 1 }, (_, i) => ({
    ...candidate,
    candidateId: `${key}-c${i}`,
    topSourceId: `src-${i}`,
  }));
  const displayBook: Book = {
    hash: key,
    format: 'EPUB',
    title,
    author,
    createdAt: 0,
    updatedAt: 0,
    metadata: {
      title,
      author,
      language: 'en',
      description: opts.description,
      series: opts.series,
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
    expect(rankWorksByRelevance('missing', [tie1, tie2]).map((w) => w.workKey)).toEqual([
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
});
