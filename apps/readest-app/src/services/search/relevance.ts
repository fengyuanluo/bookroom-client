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
    const trimmedRaw = raw.trim();
    if (!trimmedRaw || /[\r\n]/.test(trimmedRaw) || trimmedRaw.length > 60) continue;
    for (const segment of trimmedRaw.split(/[,;；、&/]+/)) {
      const norm = normalizeText(segment);
      if (norm && norm.length <= 30 && !UNKNOWN_AUTHORS.has(norm) && !seen.has(norm)) {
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

  let titleScore = 0;

  // Title & multi-token match tiers
  if (normTitle === normQuery || compactTitle === compactQuery) {
    titleScore = 1000;
  } else if (normTitle.startsWith(normQuery) || compactTitle.startsWith(compactQuery)) {
    const extraLen = Math.max(0, compactTitle.length - compactQuery.length);
    titleScore = 700 - Math.min(120, extraLen * 3);
  } else if (normTitle.includes(normQuery) || compactTitle.includes(compactQuery)) {
    const extraLen = Math.max(0, compactTitle.length - compactQuery.length);
    titleScore = 500 - Math.min(120, extraLen * 2);
  } else if (tokens.length > 1) {
    const allTokensInTitle = tokens.every(
      (token) => normTitle.includes(token) || compactTitle.includes(token),
    );
    if (allTokensInTitle) {
      titleScore = 420;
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
        titleScore = 340;
      } else if (matchedCount > 0) {
        titleScore = Math.round((matchedCount / tokens.length) * 220);
      }
    }
  }

  // Author match tiers
  let authorScore = 0;
  const isExactAuthor =
    (fullAuthor !== '' &&
      fullAuthor.length <= 40 &&
      (fullAuthor === normQuery || compactAuthor === compactQuery)) ||
    authors.includes(normQuery) ||
    compactAuthors.includes(compactQuery);
  if (isExactAuthor) {
    authorScore = 850;
  } else if (
    hasKnownAuthor &&
    fullAuthor.length <= 60 &&
    (fullAuthor.includes(normQuery) || compactAuthor.includes(compactQuery))
  ) {
    authorScore = 300;
  }

  let score = Math.max(titleScore, authorScore);
  if (titleScore > 0 && authorScore > 0 && authors.length <= 4) {
    score += 40;
  }

  // Penalize polluted scraped-intro titles or noisy bracketed forum threads
  const rawTitle = (work.displayBook.title ?? '').trim();
  if (/[\r\n]/.test(rawTitle) || rawTitle.length > 60) {
    score -= 400;
  } else if (rawTitle.length - normTitle.length > 12) {
    score -= Math.min(120, (rawTitle.length - normTitle.length - 12) * 3);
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
