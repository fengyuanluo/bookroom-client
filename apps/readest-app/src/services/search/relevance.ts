import type { AggregatedSearchWork } from './types';
import { getCandidateTier } from './workGrouping';

const PUNCTUATION_RE =
  /[《》「」『』【】[\]()（）{}<>〈〉:：\-—_.,·!！?？'"“”‘’/\\|、;；~～@#$%^&*+=`]+/g;

const UNKNOWN_AUTHORS = new Set([
  '',
  'unknown',
  'unknown author',
  '未知',
  '佚名',
  '匿名',
  'anonymous',
  'anon',
  'n/a',
  'na',
  '无',
]);

const TIER_BOOST: Record<ReturnType<typeof getCandidateTier>, number> = {
  primary_library: 40,
  primary_server: 35,
  cached: 25,
  file: 15,
  online: 0,
};

const normalizeText = (value: string | undefined | null): string => {
  if (!value) return '';
  return value
    .normalize('NFKC')
    .toLowerCase()
    .replace(PUNCTUATION_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
};

const toCompact = (normalized: string): string => normalized.replace(/\s+/g, '');

const extractNormalizedAuthors = (
  work: AggregatedSearchWork,
): {
  fullAuthor: string;
  compactAuthor: string;
  authors: string[];
  compactAuthors: string[];
  hasKnownAuthor: boolean;
} => {
  const rawValues: string[] = [];
  if (work.displayBook.author) {
    rawValues.push(work.displayBook.author);
  }
  if (work.primaryCandidate.authors?.length) {
    rawValues.push(...work.primaryCandidate.authors);
  }

  const authors: string[] = [];
  const compactAuthors: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawValues) {
    for (const segment of raw.split(/[,;；、&/]+/)) {
      const norm = normalizeText(segment);
      if (norm && !UNKNOWN_AUTHORS.has(norm) && !seen.has(norm)) {
        seen.add(norm);
        authors.push(norm);
        compactAuthors.push(toCompact(norm));
      }
    }
  }

  const fullAuthor = normalizeText(
    work.displayBook.author || work.primaryCandidate.authors?.join(' '),
  );
  const hasKnownAuthor =
    Boolean(fullAuthor && !UNKNOWN_AUTHORS.has(fullAuthor)) || authors.length > 0;

  return {
    fullAuthor,
    compactAuthor: toCompact(fullAuthor),
    authors,
    compactAuthors,
    hasKnownAuthor,
  };
};

const extractNormalizedMetadata = (
  work: AggregatedSearchWork,
): { text: string; compact: string } => {
  const parts: Array<string | undefined> = [
    work.displayBook.metadata?.description,
    work.displayBook.metadata?.series,
    work.displayBook.metadata?.publisher,
    work.primaryCandidate.serverBook?.description,
    work.primaryCandidate.serverBook?.series,
    work.primaryCandidate.serverBook?.publisher,
    work.primaryCandidate.tags?.join(' '),
    work.primaryCandidate.serverBook?.tags?.join(' '),
  ];
  const text = normalizeText(parts.filter(Boolean).join(' '));
  return { text, compact: toCompact(text) };
};

/**
 * Compute a CJK + Latin relevance score for an aggregated search work against a query.
 * Pure, deterministic, and uses no lookbehind regular expressions.
 */
export function scoreWorkRelevance(query: string, work: AggregatedSearchWork): number {
  const normQuery = normalizeText(query);
  const compactQuery = toCompact(normQuery);
  if (!normQuery || !compactQuery) return 0;

  const tokens = normQuery.split(' ').filter(Boolean);
  const normTitle = normalizeText(work.displayBook.title);
  const compactTitle = toCompact(normTitle);
  const { fullAuthor, compactAuthor, authors, compactAuthors, hasKnownAuthor } =
    extractNormalizedAuthors(work);

  let score = 0;

  // Title & multi-token match tiers
  if (normTitle === normQuery || compactTitle === compactQuery) {
    score += 1000;
  } else if (normTitle.startsWith(normQuery) || compactTitle.startsWith(compactQuery)) {
    const extraLen = Math.max(0, compactTitle.length - compactQuery.length);
    score += 700 - Math.min(120, extraLen * 3);
  } else if (normTitle.includes(normQuery) || compactTitle.includes(compactQuery)) {
    const extraLen = Math.max(0, compactTitle.length - compactQuery.length);
    score += 500 - Math.min(120, extraLen * 2);
  } else if (tokens.length > 1) {
    const allTokensInTitle = tokens.every(
      (token) => normTitle.includes(token) || compactTitle.includes(token),
    );
    if (allTokensInTitle) {
      score += 420;
    } else {
      const combined = `${normTitle} ${fullAuthor}`.trim();
      const compactCombined = `${compactTitle}${compactAuthor}`;
      let matchedCount = 0;
      for (const token of tokens) {
        if (combined.includes(token) || compactCombined.includes(token)) {
          matchedCount += 1;
        }
      }
      if (matchedCount === tokens.length) {
        score += 340;
      } else if (matchedCount > 0) {
        score += Math.round((matchedCount / tokens.length) * 220);
      }
    }
  }

  // Author match tiers
  const isExactAuthor =
    (fullAuthor !== '' && (fullAuthor === normQuery || compactAuthor === compactQuery)) ||
    authors.includes(normQuery) ||
    compactAuthors.includes(compactQuery);
  if (isExactAuthor) {
    score += 850;
  } else if (
    hasKnownAuthor &&
    (fullAuthor.includes(normQuery) || compactAuthor.includes(compactQuery))
  ) {
    score += 300;
  }

  // Description / metadata match
  const metadata = extractNormalizedMetadata(work);
  if (
    metadata.text &&
    (metadata.text.includes(normQuery) ||
      metadata.compact.includes(compactQuery) ||
      (tokens.length > 1 &&
        tokens.every((token) => metadata.text.includes(token) || metadata.compact.includes(token))))
  ) {
    score += 50;
  }

  // Multi-source consensus, tier boost, and metadata quality tie-breakers
  score += Math.min(90, Math.max(0, work.candidates.length - 1) * 15);
  score += TIER_BOOST[getCandidateTier(work.primaryCandidate)];

  if (work.primaryCandidate.hasCover || work.displayBook.coverImageUrl) {
    score += 10;
  }
  if (hasKnownAuthor) {
    score += 8;
  }

  return score;
}

/**
 * Stably rank works by descending relevance score, preserving original order on ties.
 */
export function rankWorksByRelevance(
  query: string,
  works: AggregatedSearchWork[],
): AggregatedSearchWork[] {
  if (!normalizeText(query) || works.length <= 1) return works;
  return works
    .map((work, index) => ({
      work,
      index,
      score: scoreWorkRelevance(query, work),
    }))
    .sort((a, b) => (b.score !== a.score ? b.score - a.score : a.index - b.index))
    .map((entry) => entry.work);
}
