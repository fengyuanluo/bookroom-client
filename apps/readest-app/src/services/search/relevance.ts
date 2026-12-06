import { toSimplifiedCJK } from './cjkNormalize';
import type { AggregatedSearchWork } from './types';
import {
  computeUniqueProviderCount,
  getCandidateTier,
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
  titleScore: number;
  authorScore: number;
  tagScore: number;
  metadataScore: number;
  qualityBonus: number;
  noisePenalty: number;
  derivativePenalty: number;
  isDerivative: boolean;
  precisionMatch: boolean;
}

const CJK_DERIVATIVE_MARKERS = [
  '同人',
  '解读',
  '解析',
  '攻略',
  '剧透',
  '导读',
  '书评',
  '番外合集',
  '资料集',
  '设定集',
  '读书笔记',
];

const ASCII_DERIVATIVE_RE =
  /(?:^|[^a-z0-9])(?:fanfics?|fan[\s_-]*fiction|summary|summaries|study[\s_-]+guides?|companion|analysis|reviews?|workbooks?)(?:$|[^a-z0-9])/i;

const TIER_BOOST: Record<ReturnType<typeof getCandidateTier>, number> = {
  primary_library: 80,
  primary_server: 65,
  cached: 30,
  file: 20,
  online: 0,
};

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

/**
 * Detect whether a book title contains derivative, fanfic, commentary, summary,
 * or study-guide markers (CJK + Latin, Traditional + Simplified).
 * Uses no regex lookbehind assertions for full Safari/WebKit compatibility.
 */
export function hasDerivativeMarker(title: string | null | undefined): boolean {
  if (!title) return false;
  const normalized = toSimplifiedCJK(title.normalize('NFKC')).trim();
  if (!normalized) return false;
  for (const marker of CJK_DERIVATIVE_MARKERS) {
    if (normalized.includes(marker)) return true;
  }
  return ASCII_DERIVATIVE_RE.test(normalized);
}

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
      trimmedRaw.length > 80 ||
      isJunkPlaceholder(trimmedRaw)
    ) {
      continue;
    }
    for (const segment of splitAuthorSegments(trimmedRaw, language)) {
      const norm = normalizeSingleAuthor(segment, language);
      if (norm && !seen.has(norm)) {
        seen.add(norm);
        authors.push(norm);
        compactAuthors.push(toCompact(norm));
      }
    }
  }

  const fullAuthor = authors.join(' ');
  return {
    fullAuthor,
    compactAuthor: toCompact(fullAuthor),
    authors,
    compactAuthors,
    hasKnownAuthor: authors.length > 0,
  };
};

const extractNormalizedTags = (
  work: AggregatedSearchWork,
): { normTags: string[]; compactTags: string[] } => {
  const rawTags: string[] = [];
  if (work.displayBook.tags?.length) rawTags.push(...work.displayBook.tags);
  if (work.primaryCandidate.tags?.length) rawTags.push(...work.primaryCandidate.tags);
  if (work.primaryCandidate.serverBook?.tags?.length) {
    rawTags.push(...work.primaryCandidate.serverBook.tags);
  }
  const subj = work.displayBook.metadata?.subject;
  if (Array.isArray(subj)) {
    for (const s of subj) {
      if (typeof s === 'string') rawTags.push(s);
    }
  } else if (typeof subj === 'string') {
    rawTags.push(subj);
  }

  const normTags: string[] = [];
  const compactTags: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawTags) {
    if (!raw || isJunkPlaceholder(raw)) continue;
    const nt = normalizeSearchText(raw);
    if (!nt || seen.has(nt)) continue;
    seen.add(nt);
    normTags.push(nt);
    compactTags.push(toCompact(nt));
  }
  return { normTags, compactTags };
};

const extractNormalizedMetadata = (
  work: AggregatedSearchWork,
): { text: string; compact: string; isbns: string[] } => {
  const rawParts: Array<string | undefined> = [
    work.displayBook.metadata?.description,
    work.displayBook.metadata?.series,
    work.displayBook.metadata?.publisher,
    work.primaryCandidate.serverBook?.description,
    work.primaryCandidate.serverBook?.series,
    work.primaryCandidate.serverBook?.publisher,
  ];
  const cleanParts = rawParts.filter((p): p is string => Boolean(p && !isJunkPlaceholder(p)));
  const text = normalizeSearchText(cleanParts.join(' '));

  const isbns: string[] = [];
  for (const rawIsbn of [
    work.displayBook.metadata?.isbn,
    typeof work.displayBook.metadata?.identifier === 'string'
      ? work.displayBook.metadata.identifier
      : undefined,
    work.primaryCandidate.serverBook?.isbn,
  ]) {
    const norm = normalizeIsbn(rawIsbn);
    if (norm && !isbns.includes(norm)) isbns.push(norm);
  }

  return { text, compact: toCompact(text), isbns };
};

const computeTitleAuthorSplit = (
  tokens: string[],
  normTitle: string,
  compactTitle: string,
  fullAuthor: string,
  compactAuthor: string,
  authors: string[],
  compactAuthors: string[],
  hasKnownAuthor: boolean,
): { score: number; isExact: boolean; isStrong: boolean } => {
  if (tokens.length < 2 || !hasKnownAuthor) {
    return { score: 0, isExact: false, isStrong: false };
  }

  let best = 0;
  let isExact = false;
  let isStrong = false;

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
          fullAuthor.length <= 50 &&
          (fullAuthor === authorPart || compactAuthor === compactAuthorPart)) ||
        authors.some((a, idx) => a === authorPart || compactAuthors[idx] === compactAuthorPart);
      const authorContains =
        !authorExact &&
        fullAuthor.length <= 60 &&
        (containsToken(fullAuthor, compactAuthor, authorPart) ||
          containsToken(fullAuthor, compactAuthor, compactAuthorPart));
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
        ((normTitle !== '' && containsToken(normTitle, compactTitle, titlePart)) ||
          (compactTitle !== '' && compactTitle.includes(compactTitlePart)));

      let candidateScore = 0;
      let candidateExact = false;
      let candidateStrong = false;
      if (titleExact && authorExact) {
        candidateScore = 920;
        candidateExact = true;
      } else if (titleExact && authorContains) {
        candidateScore = 780;
        candidateStrong = true;
      } else if (titlePrefix && authorExact) {
        candidateScore = 760;
        candidateStrong = true;
      } else if (titleContains && authorExact) {
        candidateScore = 740;
        candidateStrong = true;
      } else if ((titlePrefix || titleContains) && authorContains) {
        candidateScore = 600;
        candidateStrong = true;
      }
      if (candidateScore > best) {
        best = candidateScore;
        isExact = candidateExact;
        isStrong = candidateStrong;
      }
    }
  }

  return { score: best, isExact, isStrong };
};

/**
 * Evaluate full Legado-inspired match bucket, score breakdown, derivative penalty,
 * and distinct-source consensus for an aggregated work against a query.
 * Pure, deterministic, and uses no lookbehind regular expressions.
 */
export function scoreWorkRelevanceDetail(
  query: string,
  work: AggregatedSearchWork,
): ScoreWorkRelevanceDetail {
  const isDerivative = hasDerivativeMarker(work.displayBook.title);
  const rawNormQuery = normalizeWorkTitle(query);
  const normQuery = rawNormQuery || normalizeSearchText(query);
  const compactQuery = toCompact(normQuery);
  if (!normQuery || !compactQuery) {
    return {
      bucket: MatchBucket.None,
      score: 0,
      titleScore: 0,
      authorScore: 0,
      tagScore: 0,
      metadataScore: 0,
      qualityBonus: 0,
      noisePenalty: 0,
      derivativePenalty: 0,
      isDerivative,
      precisionMatch: false,
    };
  }

  const normQueryAuthor = normalizeSingleAuthor(query);
  const compactQueryAuthor = toCompact(normQueryAuthor);
  const tokens = normQuery.split(' ').filter(Boolean);
  const normTitle = normalizeWorkTitle(work.displayBook.title);
  const compactTitle = toCompact(normTitle);
  const { fullAuthor, compactAuthor, authors, compactAuthors, hasKnownAuthor } =
    extractNormalizedAuthors(work);

  let titleScore = 0;
  let isExactTitle = false;
  let isTitlePrefix = false;
  let allTokensInTitle = false;
  let isStrongTitleAuthorCombined = false;

  if (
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
    for (const token of tokens) {
      if (containsToken(normTitle, compactTitle, token)) {
        inTitle += 1;
        inCombined += 1;
        continue;
      }
      if (authors.some((a, idx) => containsToken(a, compactAuthors[idx]!, token))) {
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

  let authorScore = 0;
  let isExactAuthor = false;
  const isExactAuthorMatch =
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

  if (isExactAuthorMatch) {
    isExactAuthor = true;
    authorScore = 850;
  } else if (
    hasKnownAuthor &&
    fullAuthor.length <= 60 &&
    (containsToken(fullAuthor, compactAuthor, normQuery) ||
      (compactQuery !== normQuery && containsToken(fullAuthor, compactAuthor, compactQuery)) ||
      (normQueryAuthor !== '' &&
        (containsToken(fullAuthor, compactAuthor, normQueryAuthor) ||
          containsToken(fullAuthor, compactAuthor, compactQueryAuthor))))
  ) {
    authorScore = 300;
  } else if (tokens.length > 1 && hasKnownAuthor) {
    for (const tok of tokens) {
      for (let i = 0; i < authors.length; i++) {
        const a = authors[i]!;
        const ca = compactAuthors[i]!;
        if (a === tok || ca === tok) {
          authorScore = 300;
          break;
        }
        if (containsToken(a, ca, tok) && authorScore < 200) {
          authorScore = 200;
        }
      }
      if (authorScore >= 300) break;
    }
  }

  const split = computeTitleAuthorSplit(
    tokens,
    normTitle,
    compactTitle,
    fullAuthor,
    compactAuthor,
    authors,
    compactAuthors,
    hasKnownAuthor,
  );
  let isExactTitleAuthorSplit = split.isExact;
  if (split.isStrong) {
    isStrongTitleAuthorCombined = true;
  }

  // Support single-token spaceless CJK "<title><author>" queries like "三体刘慈欣".
  if (
    tokens.length <= 1 &&
    titleScore === 0 &&
    authorScore === 0 &&
    compactTitle.length >= 2 &&
    compactQuery.includes(compactTitle)
  ) {
    const restQuery = compactQuery.replace(compactTitle, '\0');
    for (const ca of compactAuthors) {
      if (ca.length >= 2 && restQuery.includes(ca)) {
        authorScore = 300;
        if (compactQuery.length === compactTitle.length + ca.length) {
          isExactTitleAuthorSplit = true;
          titleScore = Math.max(titleScore, 920);
        } else {
          isStrongTitleAuthorCombined = true;
          titleScore = Math.max(titleScore, 600);
        }
        break;
      }
    }
  }

  // Tag match tiers
  let tagScore = 0;
  const { normTags, compactTags } = extractNormalizedTags(work);
  if (normTags.length > 0) {
    for (let i = 0; i < normTags.length; i++) {
      const nt = normTags[i]!;
      const ct = compactTags[i]!;
      if (
        nt === normQuery ||
        ct === compactQuery ||
        (normQueryAuthor !== '' && nt === normQueryAuthor)
      ) {
        tagScore = 240;
        break;
      }
      if (containsToken(nt, ct, normQuery) || containsToken(nt, ct, compactQuery)) {
        if (tagScore < 160) tagScore = 160;
      }
    }
    if (tagScore === 0 && tokens.length > 1) {
      let matched = 0;
      for (const tok of tokens) {
        if (normTags.some((nt, idx) => containsToken(nt, compactTags[idx]!, tok))) {
          matched += 1;
        }
      }
      if (matched === tokens.length) {
        tagScore = 180;
      } else if (matched > 0) {
        tagScore = Math.round((matched / tokens.length) * 120);
      }
    }
  }

  // Description / series / publisher / ISBN metadata match
  let metadataScore = 0;
  let isExactIsbn = false;
  const metadata = extractNormalizedMetadata(work);
  const queryIsbn = normalizeIsbn(query);
  if (queryIsbn && metadata.isbns.includes(queryIsbn)) {
    isExactIsbn = true;
    metadataScore = 900;
  } else if (
    metadata.text &&
    (containsToken(metadata.text, metadata.compact, normQuery) ||
      (compactQuery !== normQuery &&
        containsToken(metadata.text, metadata.compact, compactQuery)) ||
      (tokens.length > 1 &&
        tokens.every((token) => containsToken(metadata.text, metadata.compact, token))))
  ) {
    metadataScore = 50;
  }

  let bucket: MatchBucket;
  if (isExactTitle || isExactAuthor || isExactTitleAuthorSplit || isExactIsbn) {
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
      titleScore: 0,
      authorScore: 0,
      tagScore: 0,
      metadataScore: 0,
      qualityBonus: 0,
      noisePenalty: 0,
      derivativePenalty: 0,
      isDerivative,
      precisionMatch: false,
    };
  }

  // Derivative / fanfic / commentary / guide demotion when absent from query
  const queryHasDerivative = hasDerivativeMarker(query);
  let derivativePenalty = 0;
  if (isDerivative && !queryHasDerivative) {
    derivativePenalty = 280;
    if (bucket > MatchBucket.Contains) {
      bucket = MatchBucket.Contains;
    }
    if (titleScore > 700) {
      titleScore = 680;
    }
  }

  // Penalize polluted scraped-intro titles or noisy bracketed forum threads
  let noisePenalty = 0;
  const rawTitle = (work.displayBook.title ?? '').trim();
  const excessBeyondQuery = Math.max(0, rawTitle.length - normQuery.length);
  if (
    /[\r\n]/.test(rawTitle) ||
    (!isExactTitle && rawTitle.length > 60 && excessBeyondQuery > 30)
  ) {
    noisePenalty += 400;
    if (bucket > MatchBucket.Contains) {
      bucket = MatchBucket.Contains;
    }
  } else if (rawTitle.length - normTitle.length > 12) {
    noisePenalty += Math.min(120, (rawTitle.length - normTitle.length - 12) * 3);
  }

  let primaryMatch = Math.max(titleScore, authorScore, split.score, tagScore);
  if (titleScore > 0 && authorScore > 0 && authors.length <= 4) {
    primaryMatch += 40;
  }

  // Distinct independent source consensus + tier + metadata quality tie-breakers
  const uniqueProviders =
    typeof work.uniqueProviderCount === 'number' && Number.isFinite(work.uniqueProviderCount)
      ? work.uniqueProviderCount
      : computeUniqueProviderCount(work.candidates);
  let qualityBonus = Math.min(120, Math.max(0, uniqueProviders - 1) * 20);
  qualityBonus += TIER_BOOST[getCandidateTier(work.primaryCandidate)];
  if (work.primaryCandidate.hasCover || work.displayBook.coverImageUrl) {
    qualityBonus += 10;
  }
  if (hasKnownAuthor) {
    qualityBonus += 8;
  }

  const score = primaryMatch + metadataScore + qualityBonus - noisePenalty - derivativePenalty;

  return {
    bucket,
    score,
    titleScore,
    authorScore,
    tagScore,
    metadataScore,
    qualityBonus,
    noisePenalty,
    derivativePenalty,
    isDerivative,
    precisionMatch: bucket >= MatchBucket.Contains,
  };
}

/**
 * Return true iff the work matches precision criteria (Bucket >= Contains: title, author,
 * tag, or exact ISBN match — excluding description-only or zero-match candidates).
 */
export function isPrecisionMatch(query: string, work: AggregatedSearchWork): boolean {
  return scoreWorkRelevanceDetail(query, work).precisionMatch;
}

/**
 * Compute a CJK + Latin relevance score for an aggregated search work against a query.
 * Pure, deterministic, and uses no lookbehind regular expressions.
 */
export function scoreWorkRelevance(query: string, work: AggregatedSearchWork): number {
  return scoreWorkRelevanceDetail(query, work).score;
}

/**
 * Stably rank works by descending MatchBucket, then descending relevance score,
 * preserving original order on ties.
 * - `precision` (default `true`): drops zero-match noise (`bucket === 0`) while keeping
 *   `bucket >= 2` strictly ahead of `bucket === 1`.
 * - `precision: false`: keeps all items, pushing `bucket === 0` strictly to the bottom tail bucket.
 */
export function rankWorksByRelevance(
  query: string,
  works: AggregatedSearchWork[],
  opts?: { precision?: boolean },
): AggregatedSearchWork[] {
  if (!normalizeSearchText(query) || works.length === 0) return works;
  const precision = opts?.precision ?? true;

  const entries = works.map((work, index) => ({
    work,
    index,
    detail: scoreWorkRelevanceDetail(query, work),
  }));

  const filtered = precision
    ? entries.filter((entry) => entry.detail.bucket !== MatchBucket.None)
    : entries;

  if (filtered.length <= 1) {
    return filtered.map((entry) => entry.work);
  }

  return filtered
    .sort((a, b) => {
      if (b.detail.bucket !== a.detail.bucket) {
        return b.detail.bucket - a.detail.bucket;
      }
      if (b.detail.score !== a.detail.score) {
        return b.detail.score - a.detail.score;
      }
      return a.index - b.index;
    })
    .map((entry) => entry.work);
}
