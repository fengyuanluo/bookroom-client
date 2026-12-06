import { isLastNameFirst } from '@/utils/book';
import type { AggregatedSearchWork } from './types';
import { getCandidateTier, normalizeSingleAuthor } from './workGrouping';

const PUNCTUATION_RE =
  /[《》「」『』【】[\]()（）{}<>〈〉:：\-—_.,·!！?？'"“”‘’/\\|、;；~～@#$%^&*+=`]+/g;
const BOOK_MARK_RE = /[《》〈〉「」『』]/g;
const BRACKET_BLOCK_RE = /[【\[（(]([^】\]）)]*)[】\]）)]/g;
const CJK_VOL_RE = /第\s*[0-9一二三四五六七八九十百千万两]+\s*[部卷册集回季]/;
const EN_VOL_RE = /\b(?:vol\.?|volume|book|part|pt\.?)\s*([0-9]+|[ivxlcdm]+)\b/i;
const EDITION_TAIL_RE =
  /(?:精校版?|校对版?|全本|完结版?|完本|未删节版?|实体版?|出版版?|珍藏版?|典藏版?|插图版?|修订版?|文字版?|排版版?|手打版?|合集|epub|txt|pdf|mobi|azw3?)$/i;
const AUTHOR_LABEL_PREFIX_RE = /^(?:作\s*者|author)\s*[:：]\s*/i;
const AUTHOR_TAG_RE = /^[【\[（(][^】\]）)]{1,8}[】\]）)]\s*/;
const AUTHOR_ROLE_RE = /\s*(?:著|编著|编|译|整理|绘|原著)$/;

const UNKNOWN_AUTHORS = new Set([
  '',
  '未知',
  '未知作者',
  '佚名',
  '匿名',
  '无名',
  '無名',
  '网络作者',
  '網路作者',
  '暂无',
  '暫無',
  '暂无简介',
  '暫無簡介',
  '暂无介绍',
  '暫無介紹',
  '无',
  '無',
  '无简介',
  '無簡介',
  'n/a',
  'na',
  'null',
  'none',
  'nil',
  'unknown',
  'unknown author',
  'anonymous',
  'anon',
  '-',
  '--',
  '---',
]);

const TIER_BOOST: Record<ReturnType<typeof getCandidateTier>, number> = {
  primary_library: 40,
  primary_server: 35,
  cached: 30,
  file: 20,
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

const normalizeTitleForMatch = (value: string | undefined | null): string => {
  if (!value) return '';
  const nfkc = value.normalize('NFKC').trim();
  if (!nfkc) return '';

  const strippedMarks = nfkc.replace(BOOK_MARK_RE, ' ');
  const withoutBrackets = strippedMarks.replace(
    BRACKET_BLOCK_RE,
    (_block: string, innerRaw: string) => {
      const inner = innerRaw.trim();
      if (!inner) return ' ';
      if (
        CJK_VOL_RE.test(inner) ||
        EN_VOL_RE.test(inner) ||
        inner === '上' ||
        inner === '中' ||
        inner === '下'
      ) {
        return ` ${inner} `;
      }
      return ' ';
    },
  );

  let candidate = withoutBrackets.trim();
  if (!candidate) {
    candidate = strippedMarks.replace(BRACKET_BLOCK_RE, ' $1 ').trim();
  }

  for (let i = 0; i < 2; i++) {
    const trimmed = candidate
      .replace(EDITION_TAIL_RE, '')
      .replace(/[-_.:·\s]+$/, '')
      .trim();
    if (!trimmed || trimmed === candidate) break;
    candidate = trimmed;
  }

  return normalizeText(candidate);
};

const toCompact = (normalized: string): string => normalized.replace(/\s+/g, '');

const isJunkAuthorPlaceholder = (raw: string): boolean =>
  UNKNOWN_AUTHORS.has(raw.normalize('NFKC').trim().toLowerCase());

const cleanSingleAuthorSegment = (raw: string, language?: string): string => {
  let step = raw.normalize('NFKC').trim();
  if (!step || isJunkAuthorPlaceholder(step)) return '';
  step = step.replace(AUTHOR_LABEL_PREFIX_RE, '').trim();
  step = step.replace(AUTHOR_TAG_RE, '').trim();
  step = step.replace(AUTHOR_ROLE_RE, '').trim();
  if (!step || isJunkAuthorPlaceholder(step)) return '';
  const flipped = normalizeSingleAuthor(step, language);
  if (!flipped || isJunkAuthorPlaceholder(flipped)) return '';
  const norm = normalizeText(flipped);
  if (!norm || norm.length > 40 || isJunkAuthorPlaceholder(norm)) return '';
  return norm;
};

const splitAuthorSegments = (raw: string, language?: string): string[] =>
  raw
    .split(/[;；、&/]+/)
    .flatMap((part) => {
      const trimmed = part.trim();
      if (!trimmed) return [];
      // Preserve "Last, First" forms (e.g. "Austen, Jane") while still splitting
      // comma-separated multi-author strings (e.g. "Brian Herbert, Frank Herbert").
      return isLastNameFirst(trimmed, language) ? [trimmed] : trimmed.split(',');
    })
    .map((s) => s.trim())
    .filter(Boolean);

const extractNormalizedAuthors = (
  work: AggregatedSearchWork,
): {
  fullAuthor: string;
  compactAuthor: string;
  authors: string[];
  compactAuthors: string[];
  hasKnownAuthor: boolean;
} => {
  const language =
    work.displayBook.primaryLanguage ||
    (Array.isArray(work.displayBook.metadata?.language)
      ? work.displayBook.metadata?.language[0]
      : work.displayBook.metadata?.language);
  const rawValues: string[] = [];
  if (work.primaryCandidate.authors?.length) {
    rawValues.push(...work.primaryCandidate.authors);
  }
  if (work.displayBook.author) {
    rawValues.push(work.displayBook.author);
  }

  const authors: string[] = [];
  const compactAuthors: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawValues) {
    const trimmedRaw = raw.trim();
    if (
      !trimmedRaw ||
      /[\r\n]/.test(trimmedRaw) ||
      trimmedRaw.length > 60 ||
      isJunkAuthorPlaceholder(trimmedRaw)
    ) {
      continue;
    }
    for (const segment of splitAuthorSegments(trimmedRaw, language)) {
      const norm = cleanSingleAuthorSegment(segment, language);
      if (norm && !seen.has(norm)) {
        seen.add(norm);
        authors.push(norm);
        compactAuthors.push(toCompact(norm));
      }
    }
  }

  const fullAuthor = authors.join(' ');
  const hasKnownAuthor = authors.length > 0;

  return {
    fullAuthor,
    compactAuthor: toCompact(fullAuthor),
    authors,
    compactAuthors,
    hasKnownAuthor,
  };
};

const computeTitleAuthorSplitScore = (
  tokens: string[],
  normTitle: string,
  compactTitle: string,
  fullAuthor: string,
  compactAuthor: string,
  authors: string[],
  compactAuthors: string[],
  hasKnownAuthor: boolean,
): number => {
  if (tokens.length < 2 || !hasKnownAuthor) return 0;

  let best = 0;
  for (let i = 1; i < tokens.length; i++) {
    const left = tokens.slice(0, i).join(' ');
    const right = tokens.slice(i).join(' ');
    const pairs: ReadonlyArray<[string, string]> = [
      [left, right],
      [right, left],
    ];
    for (const [titlePart, authorPart] of pairs) {
      const compactTitlePart = toCompact(titlePart);
      const compactAuthorPart = toCompact(authorPart);
      if (!compactTitlePart || !compactAuthorPart) continue;

      const authorExact =
        (fullAuthor !== '' &&
          fullAuthor.length <= 40 &&
          (fullAuthor === authorPart || compactAuthor === compactAuthorPart)) ||
        authors.some((a, idx) => a === authorPart || compactAuthors[idx] === compactAuthorPart);
      const authorContains =
        !authorExact &&
        fullAuthor.length <= 60 &&
        (fullAuthor.includes(authorPart) || compactAuthor.includes(compactAuthorPart));
      if (!authorExact && !authorContains) continue;

      const titleExact =
        (normTitle !== '' && normTitle === titlePart) ||
        (compactTitle !== '' && compactTitle === compactTitlePart);
      const titlePrefix =
        !titleExact &&
        ((normTitle !== '' && normTitle.startsWith(titlePart)) ||
          (compactTitle !== '' && compactTitle.startsWith(compactTitlePart)));
      const titleContains =
        !titleExact &&
        !titlePrefix &&
        ((normTitle !== '' && normTitle.includes(titlePart)) ||
          (compactTitle !== '' && compactTitle.includes(compactTitlePart)));

      let candidateScore = 0;
      if (titleExact && authorExact) {
        candidateScore = 920;
      } else if (titleExact && authorContains) {
        candidateScore = 780;
      } else if (titlePrefix && authorExact) {
        candidateScore = 760;
      } else if (titleContains && authorExact) {
        candidateScore = 740;
      } else if ((titlePrefix || titleContains) && authorContains) {
        candidateScore = 600;
      }
      if (candidateScore > best) {
        best = candidateScore;
      }
    }
  }
  return best;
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
  const normQuery = normalizeTitleForMatch(query);
  const compactQuery = toCompact(normQuery);
  if (!normQuery || !compactQuery) return 0;

  const normQueryAuthor = cleanSingleAuthorSegment(query);
  const compactQueryAuthor = toCompact(normQueryAuthor);
  const tokens = normQuery.split(' ').filter(Boolean);
  const normTitle = normalizeTitleForMatch(work.displayBook.title);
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
      (fullAuthor === normQuery ||
        compactAuthor === compactQuery ||
        (normQueryAuthor !== '' &&
          (fullAuthor === normQueryAuthor || compactAuthor === compactQueryAuthor)))) ||
    authors.includes(normQuery) ||
    compactAuthors.includes(compactQuery) ||
    (normQueryAuthor !== '' &&
      (authors.includes(normQueryAuthor) || compactAuthors.includes(compactQueryAuthor)));
  if (isExactAuthor) {
    authorScore = 850;
  } else if (
    hasKnownAuthor &&
    fullAuthor.length <= 60 &&
    (fullAuthor.includes(normQuery) ||
      compactAuthor.includes(compactQuery) ||
      (normQueryAuthor !== '' &&
        (fullAuthor.includes(normQueryAuthor) || compactAuthor.includes(compactQueryAuthor))))
  ) {
    authorScore = 300;
  }

  const splitScore = computeTitleAuthorSplitScore(
    tokens,
    normTitle,
    compactTitle,
    fullAuthor,
    compactAuthor,
    authors,
    compactAuthors,
    hasKnownAuthor,
  );

  let primaryMatch = Math.max(titleScore, authorScore, splitScore);
  if (titleScore > 0 && authorScore > 0 && authors.length <= 4) {
    primaryMatch += 40;
  }

  // Description / metadata match
  let descScore = 0;
  const metadata = extractNormalizedMetadata(work);
  if (
    metadata.text &&
    (metadata.text.includes(normQuery) ||
      metadata.compact.includes(compactQuery) ||
      (tokens.length > 1 &&
        tokens.every((token) => metadata.text.includes(token) || metadata.compact.includes(token))))
  ) {
    descScore = 50;
  }

  let score = primaryMatch + descScore;

  // Penalize polluted scraped-intro titles or noisy bracketed forum threads
  const rawTitle = (work.displayBook.title ?? '').trim();
  if (/[\r\n]/.test(rawTitle) || (rawTitle.length > 60 && titleScore < 700)) {
    score -= 400;
  } else if (rawTitle.length - normTitle.length > 12) {
    score -= Math.min(120, (rawTitle.length - normTitle.length - 12) * 3);
  }

  // Multi-source consensus, tier boost, and metadata quality tie-breakers
  // Only apply consensus/quality tie-breakers when there is at least a minimal query match.
  if (primaryMatch > 0 || descScore > 0) {
    score += Math.min(90, Math.max(0, work.candidates.length - 1) * 15);
    score += TIER_BOOST[getCandidateTier(work.primaryCandidate)];

    if (work.primaryCandidate.hasCover || work.displayBook.coverImageUrl) {
      score += 10;
    }
    if (hasKnownAuthor) {
      score += 8;
    }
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
