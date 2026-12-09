import { toSimplifiedCJK } from './cjkNormalize';
import type { AggregatedSearchWork } from './types';
import {
  computeUniqueProviderCount,
  isJunkPlaceholder,
  normalizeIsbn,
  normalizeSearchText,
  normalizeSingleAuthor,
  normalizeWorkTitle,
  splitAuthorSegments,
} from './workGrouping';

export const MatchBucket = {
  None: 0,
  Metadata: 1,
  Contains: 2,
  Strong: 3,
  Exact: 4,
} as const;

export type MatchBucket = (typeof MatchBucket)[keyof typeof MatchBucket];

export interface ScoreWorkRelevanceDetail {
  bucket: MatchBucket;
  score: number;
  isDerivative: boolean;
  derivativePenalty: number;
  precisionMatch: boolean;
  fromServer: boolean;
}

const UNCONDITIONAL_CJK_DERIVATIVES = ['同人', '剧透', '番外合集', '资料集', '设定集', '读书笔记'];

const CONTEXTUAL_CJK_DERIVATIVES = ['解读', '解析', '攻略', '导读', '书评'];

const ASCII_DERIVATIVE_RE =
  /(?:^|[^a-z0-9])(?:fanfics?|fan[\s_-]*fiction|summary|summaries|study[\s_-]+guides?|companion|analysis|reviews?|workbooks?)(?:$|[^a-z0-9])/i;

const DERIVATIVE_TAIL_RE = /^[集篇版册卷部0-9\s\-_.:·)）\]】》]*$/;

const toCompact = (normalized: string): string => normalized.replace(/\s+/g, '');

const isAsciiTokenChar = (ch: string): boolean => {
  const code = ch.charCodeAt(0);
  return (
    (code >= 97 && code <= 122) ||
    (code >= 65 && code <= 90) ||
    (code >= 48 && code <= 57) ||
    ch === '+' ||
    ch === '#'
  );
};

const isAsciiToken = (s: string): boolean => {
  if (!s) return false;
  for (let i = 0; i < s.length; i++) {
    if (!isAsciiTokenChar(s[i]!)) return false;
  }
  return true;
};

const containsBoundedAsciiToken = (haystack: string, token: string): boolean => {
  if (!haystack || !token) return false;
  let start = 0;
  while (start <= haystack.length - token.length) {
    const pos = haystack.indexOf(token, start);
    if (pos < 0) return false;
    const leftOk = pos === 0 || !isAsciiTokenChar(haystack[pos - 1]!);
    const rightPos = pos + token.length;
    const rightOk = rightPos === haystack.length || !isAsciiTokenChar(haystack[rightPos]!);
    if (leftOk && rightOk) return true;
    start = pos + 1;
  }
  return false;
};

const containsToken = (norm: string, compact: string, token: string): boolean => {
  if (!token) return false;
  if (isAsciiToken(token) && token.length <= 2) {
    return containsBoundedAsciiToken(norm, token);
  }
  return compact.includes(token) || norm.includes(token);
};

const BOOK_MARKS_RE = /[《》〈〉「」『』]/g;
const BRACKET_CONTENT_RE = /[【\[（(]([^】\]）)]*)[】\]）)]/g;

const hasContextualMarker = (normalizedTitle: string, marker: string): boolean => {
  if (!marker || !normalizedTitle.includes(marker)) return false;
  const cleaned = normalizedTitle.replace(BOOK_MARKS_RE, ' ').trim();
  if (!cleaned || !cleaned.includes(marker)) return false;

  // 1. Inside brackets: e.g. 三体（解析） or [导读]
  let bracketMatch: RegExpExecArray | null;
  BRACKET_CONTENT_RE.lastIndex = 0;
  while ((bracketMatch = BRACKET_CONTENT_RE.exec(cleaned)) !== null) {
    if (bracketMatch[1]?.includes(marker)) return true;
  }

  // 2. Suffix position or preceded by whitespace / subtitle delimiter
  let start = 0;
  while (start <= cleaned.length - marker.length) {
    const pos = cleaned.indexOf(marker, start);
    if (pos < 0) break;
    const after = cleaned.slice(pos + marker.length);
    if (DERIVATIVE_TAIL_RE.test(after)) return true;
    if (pos > 0) {
      const prev = cleaned[pos - 1]!;
      if (' \t:：-—–·/'.includes(prev)) return true;
    }
    start = pos + marker.length;
  }
  return false;
};

/**
 * Detect derivative / fanfic / commentary / study-guide titles without false-positiving
 * standalone academic titles like `《解析几何》`.
 */
export function hasDerivativeMarker(title: string | null | undefined): boolean {
  if (!title) return false;
  const normalized = toSimplifiedCJK(title.normalize('NFKC')).trim();
  if (!normalized) return false;
  for (const marker of UNCONDITIONAL_CJK_DERIVATIVES) {
    if (normalized.includes(marker)) return true;
  }
  for (const marker of CONTEXTUAL_CJK_DERIVATIVES) {
    if (hasContextualMarker(normalized, marker)) return true;
  }
  return ASCII_DERIVATIVE_RE.test(normalized);
}

const extractNormalizedAuthors = (work: AggregatedSearchWork): string[] => {
  const language =
    work.displayBook.primaryLanguage ||
    (Array.isArray(work.displayBook.metadata?.language)
      ? work.displayBook.metadata?.language[0]
      : work.displayBook.metadata?.language);
  const rawValues: string[] = [];
  if (work.primaryCandidate.authors?.length) rawValues.push(...work.primaryCandidate.authors);
  if (work.displayBook.author) rawValues.push(work.displayBook.author);

  const authors: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawValues) {
    const trimmed = raw.trim();
    if (!trimmed || /[\r\n]/.test(trimmed) || trimmed.length > 80 || isJunkPlaceholder(trimmed)) {
      continue;
    }
    for (const seg of splitAuthorSegments(trimmed, language)) {
      const norm = normalizeSingleAuthor(seg, language);
      if (norm && !seen.has(norm)) {
        seen.add(norm);
        authors.push(norm);
      }
    }
  }
  return authors;
};

const extractServerRankSignal = (
  work: AggregatedSearchWork,
): { hasTier: boolean; matchTier: MatchBucket; hasScore: boolean; score: number } => {
  let hasTier = false;
  let bestTier: MatchBucket = MatchBucket.None;
  let hasScore = false;
  let bestScore = -Infinity;
  let bestScoreAtBestTier = -Infinity;

  for (const c of work.candidates) {
    const sb = c.serverBook;
    const rawTier = sb?.matchTier;
    const rawScore =
      typeof sb?.score === 'number' && Number.isFinite(sb.score)
        ? sb.score
        : typeof c.score === 'number' && Number.isFinite(c.score)
          ? c.score
          : undefined;

    if (typeof rawTier === 'number' && Number.isFinite(rawTier)) {
      const clampedTier = Math.max(0, Math.min(4, Math.round(rawTier))) as MatchBucket;
      if (!hasTier || clampedTier > bestTier) {
        hasTier = true;
        bestTier = clampedTier;
        bestScoreAtBestTier = rawScore ?? -Infinity;
      } else if (
        clampedTier === bestTier &&
        rawScore !== undefined &&
        rawScore > bestScoreAtBestTier
      ) {
        bestScoreAtBestTier = rawScore;
      }
    }

    if (rawScore !== undefined) {
      hasScore = true;
      if (rawScore > bestScore) {
        bestScore = rawScore;
      }
    }
  }

  const resolvedScore =
    hasTier && Number.isFinite(bestScoreAtBestTier)
      ? bestScoreAtBestTier
      : hasScore && Number.isFinite(bestScore)
        ? bestScore
        : 0;

  return {
    hasTier,
    matchTier: bestTier,
    hasScore,
    score: resolvedScore,
  };
};

/**
 * Lightweight local fallback scorer used ONLY for offline local books or non-BookRoom OPDS
 * items that lack server-provided `matchTier` / `score`.
 */
const scoreLocalFallback = (
  query: string,
  work: AggregatedSearchWork,
): ScoreWorkRelevanceDetail => {
  const isDerivative = hasDerivativeMarker(work.displayBook.title);
  const normQuery = normalizeWorkTitle(query) || normalizeSearchText(query);
  const compactQuery = toCompact(normQuery);
  if (!normQuery || !compactQuery) {
    return {
      bucket: MatchBucket.None,
      score: 0,
      isDerivative,
      derivativePenalty: 0,
      precisionMatch: false,
      fromServer: false,
    };
  }

  const normTitle = normalizeWorkTitle(work.displayBook.title);
  const compactTitle = toCompact(normTitle);
  const authors = extractNormalizedAuthors(work);
  const compactAuthors = authors.map(toCompact);
  const fullAuthor = authors.join(' ');
  const compactAuthor = toCompact(fullAuthor);
  const normQueryAuthor = normalizeSingleAuthor(query);
  const compactQueryAuthor = toCompact(normQueryAuthor);
  const tokens = normQuery.split(' ').filter(Boolean);

  // ISBN exact channel
  const queryIsbn = normalizeIsbn(query);
  let isExactIsbn = false;
  if (queryIsbn) {
    for (const rawIsbn of [
      work.displayBook.metadata?.isbn,
      typeof work.displayBook.metadata?.identifier === 'string'
        ? work.displayBook.metadata.identifier
        : undefined,
      work.primaryCandidate.serverBook?.isbn,
    ]) {
      if (normalizeIsbn(rawIsbn) === queryIsbn) {
        isExactIsbn = true;
        break;
      }
    }
  }

  // Title score
  let titleScore = 0;
  let isExactTitle = isExactIsbn;
  let isTitlePrefix = false;
  let allTokensInTitle = false;
  let isStrongTitleAuthorCombined = false;

  if (isExactIsbn) {
    titleScore = 1000;
  } else if (
    (normTitle !== '' && normTitle === normQuery) ||
    (compactTitle !== '' && compactTitle === compactQuery)
  ) {
    isExactTitle = true;
    titleScore = 1000;
  } else if (
    (normTitle !== '' && normTitle.startsWith(normQuery)) ||
    (compactTitle !== '' && compactTitle.startsWith(compactQuery))
  ) {
    isTitlePrefix = true;
    const extraLen = Math.max(0, compactTitle.length - compactQuery.length);
    titleScore = 700 - Math.min(120, extraLen * 3);
  } else if (
    containsToken(normTitle, compactTitle, normQuery) ||
    (compactQuery !== normQuery && containsToken(normTitle, compactTitle, compactQuery))
  ) {
    const extraLen = Math.max(0, compactTitle.length - compactQuery.length);
    titleScore = 500 - Math.min(120, extraLen * 2);
  } else if (tokens.length > 1) {
    let inTitle = 0;
    let inCombined = 0;
    for (const tok of tokens) {
      if (containsToken(normTitle, compactTitle, tok)) {
        inTitle += 1;
        inCombined += 1;
      } else if (authors.some((a, idx) => containsToken(a, compactAuthors[idx]!, tok))) {
        inCombined += 1;
      }
    }
    if (inTitle === tokens.length) {
      allTokensInTitle = true;
      titleScore = 420;
    } else if (inTitle > 0 && inCombined === tokens.length) {
      isStrongTitleAuthorCombined = true;
      titleScore = 340;
    } else if (inTitle > 0) {
      titleScore = Math.round((inTitle / tokens.length) * 220);
    }
  }

  // Author score
  let authorScore = 0;
  const isExactAuthor =
    (fullAuthor !== '' &&
      fullAuthor.length <= 50 &&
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
    authors.length > 0 &&
    fullAuthor.length <= 60 &&
    (containsToken(fullAuthor, compactAuthor, normQuery) ||
      (compactQuery !== normQuery && containsToken(fullAuthor, compactAuthor, compactQuery)) ||
      (normQueryAuthor !== '' &&
        (containsToken(fullAuthor, compactAuthor, normQueryAuthor) ||
          containsToken(fullAuthor, compactAuthor, compactQueryAuthor))))
  ) {
    authorScore = 300;
  } else if (tokens.length > 1 && authors.length > 0) {
    for (const tok of tokens) {
      for (let i = 0; i < authors.length; i++) {
        if (authors[i] === tok || compactAuthors[i] === tok) {
          authorScore = 300;
          break;
        }
        if (containsToken(authors[i]!, compactAuthors[i]!, tok) && authorScore < 200) {
          authorScore = 200;
        }
      }
      if (authorScore >= 300) break;
    }
  }

  // Spaceless CJK `<title><author>` split aligned with SDK (440/340)
  let isExactTitleAuthorSplit = false;
  if (
    tokens.length <= 1 &&
    titleScore === 0 &&
    authorScore === 0 &&
    compactTitle.length >= 2 &&
    compactQuery.includes(compactTitle)
  ) {
    const rest = compactQuery.replace(compactTitle, '\0');
    for (const ca of compactAuthors) {
      if (ca.length >= 2 && rest.includes(ca)) {
        authorScore = 300;
        if (compactQuery.length === compactTitle.length + ca.length) {
          isExactTitleAuthorSplit = true;
          titleScore = 440;
        } else {
          isStrongTitleAuthorCombined = true;
          titleScore = 340;
        }
        break;
      }
    }
  }

  // Tag match
  let tagScore = 0;
  const rawTags = [
    ...(work.displayBook.tags ?? []),
    ...(work.primaryCandidate.tags ?? []),
    ...(work.primaryCandidate.serverBook?.tags ?? []),
  ];
  for (const rawTag of rawTags) {
    if (!rawTag || isJunkPlaceholder(rawTag)) continue;
    const nt = normalizeSearchText(rawTag);
    const ct = toCompact(nt);
    if (!nt) continue;
    if (nt === normQuery || ct === compactQuery) {
      tagScore = 240;
      break;
    }
    if (containsToken(nt, ct, normQuery) || containsToken(nt, ct, compactQuery)) {
      tagScore = Math.max(tagScore, 160);
    }
  }

  // Description / metadata match
  let metadataScore = 0;
  const descRaw = [
    work.displayBook.metadata?.description,
    work.displayBook.metadata?.series,
    work.displayBook.metadata?.publisher,
    work.primaryCandidate.serverBook?.description,
  ]
    .filter((p): p is string => Boolean(p && !isJunkPlaceholder(p)))
    .join(' ');
  if (descRaw) {
    const descNorm = normalizeSearchText(descRaw);
    const descCompact = toCompact(descNorm);
    if (
      containsToken(descNorm, descCompact, normQuery) ||
      (compactQuery !== normQuery && containsToken(descNorm, descCompact, compactQuery)) ||
      (tokens.length > 1 && tokens.every((t) => containsToken(descNorm, descCompact, t)))
    ) {
      metadataScore = 50;
    }
  }

  let bucket: MatchBucket;
  if (isExactTitle || isExactAuthor || isExactTitleAuthorSplit) {
    bucket = MatchBucket.Exact;
  } else if (isTitlePrefix || allTokensInTitle || isStrongTitleAuthorCombined) {
    bucket = MatchBucket.Strong;
  } else if (titleScore > 0 || authorScore > 0 || tagScore > 0) {
    bucket = MatchBucket.Contains;
  } else if (metadataScore > 0) {
    bucket = MatchBucket.Metadata;
  } else {
    return {
      bucket: MatchBucket.None,
      score: 0,
      isDerivative,
      derivativePenalty: 0,
      precisionMatch: false,
      fromServer: false,
    };
  }

  const queryHasDerivative = hasDerivativeMarker(query);
  let derivativePenalty = 0;
  if (isDerivative && !queryHasDerivative) {
    derivativePenalty = 280;
    if (bucket > MatchBucket.Contains) bucket = MatchBucket.Contains;
    if (titleScore > 700) titleScore = 680;
  }

  let primaryMatch = Math.max(titleScore, authorScore, tagScore);
  if (titleScore > 0 && authorScore > 0 && authors.length <= 4) {
    primaryMatch += 40;
  }

  const uniqueProviders =
    typeof work.uniqueProviderCount === 'number' && Number.isFinite(work.uniqueProviderCount)
      ? work.uniqueProviderCount
      : computeUniqueProviderCount(work.candidates);
  let qualityBonus = Math.min(120, Math.max(0, uniqueProviders - 1) * 20);
  if (work.primaryCandidate.hasCover || work.displayBook.coverImageUrl) qualityBonus += 10;
  if (authors.length > 0) qualityBonus += 8;

  const score = primaryMatch + metadataScore + qualityBonus - derivativePenalty;
  return {
    bucket,
    score,
    isDerivative,
    derivativePenalty,
    precisionMatch: bucket >= MatchBucket.Contains,
    fromServer: false,
  };
};

/**
 * Evaluate relevance detail for an aggregated work:
 * - Trusts server-provided `matchTier` (`0..4`) and `score` directly for BookRoom/SDK-backed works.
 * - Falls back to lightweight local scoring ONLY for offline/OPDS items without server scores.
 */
export function scoreWorkRelevanceDetail(
  query: string,
  work: AggregatedSearchWork,
): ScoreWorkRelevanceDetail {
  const signal = extractServerRankSignal(work);
  if (signal.hasTier || signal.hasScore) {
    const fallback = signal.hasTier ? null : scoreLocalFallback(query, work);
    const bucket = signal.hasTier
      ? signal.matchTier
      : fallback && fallback.bucket !== MatchBucket.None
        ? fallback.bucket
        : signal.score > 0
          ? MatchBucket.Contains
          : MatchBucket.None;
    return {
      bucket,
      score: signal.hasScore ? signal.score : (fallback?.score ?? bucket * 250),
      isDerivative: fallback?.isDerivative ?? hasDerivativeMarker(work.displayBook.title),
      derivativePenalty: fallback?.derivativePenalty ?? 0,
      precisionMatch: bucket >= MatchBucket.Contains,
      fromServer: true,
    };
  }
  return scoreLocalFallback(query, work);
}

export function isPrecisionMatch(query: string, work: AggregatedSearchWork): boolean {
  return scoreWorkRelevanceDetail(query, work).precisionMatch;
}

export function scoreWorkRelevance(query: string, work: AggregatedSearchWork): number {
  return scoreWorkRelevanceDetail(query, work).score;
}

/**
 * Thin cross-provider comparator:
 * `(matchTier DESC, hasPrimaryLibraryCandidate DESC, serverScore DESC, uniqueProviderCount DESC, deterministicWorkKey ASC)`
 * - Trusts server `matchTier` and `score` directly without custom reweighting.
 * - `precision` (default `true`): drops zero-match noise (`bucket === 0`).
 */
export function rankWorksByRelevance(
  query: string,
  works: AggregatedSearchWork[],
  opts?: { precision?: boolean },
): AggregatedSearchWork[] {
  if (!normalizeSearchText(query) || works.length === 0) return works;
  const precision = opts?.precision ?? true;

  const entries = works.map((work) => {
    const detail = scoreWorkRelevanceDetail(query, work);
    const uniqueProviders =
      typeof work.uniqueProviderCount === 'number' && Number.isFinite(work.uniqueProviderCount)
        ? work.uniqueProviderCount
        : computeUniqueProviderCount(work.candidates);
    return {
      work,
      bucket: detail.bucket,
      hasPrimaryLibrary: work.inPrimaryLibrary ? 1 : 0,
      score: detail.score,
      uniqueProviders,
    };
  });

  const filtered = precision
    ? entries.filter((entry) => entry.bucket !== MatchBucket.None)
    : entries;
  if (filtered.length <= 1) {
    return filtered.map((entry) => entry.work);
  }

  return filtered
    .sort((a, b) => {
      if (b.bucket !== a.bucket) return b.bucket - a.bucket;
      if (b.hasPrimaryLibrary !== a.hasPrimaryLibrary) {
        return b.hasPrimaryLibrary - a.hasPrimaryLibrary;
      }
      if (b.score !== a.score) return b.score - a.score;
      if (b.uniqueProviders !== a.uniqueProviders) return b.uniqueProviders - a.uniqueProviders;
      if (a.work.workKey < b.work.workKey) return -1;
      if (a.work.workKey > b.work.workKey) return 1;
      return 0;
    })
    .map((entry) => entry.work);
}
