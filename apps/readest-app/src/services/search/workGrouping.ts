import type { BookMetadata } from '@/libs/document';
import type { Book, BookFormat } from '@/types/book';
import type { SearchSource } from '@/types/searchSource';
import {
  isSupportedServerFormat,
  markSyntheticServerBook,
  PRIMARY_SOURCE_ID,
  registerBookSourceMeta,
  serverBookToBook,
  type ServerBook,
} from '@/services/bookroom/api';
import { formatTitle, isLastNameFirst } from '@/utils/book';
import { md5Fingerprint } from '@/utils/md5';
import { toSimplifiedCJK } from './cjkNormalize';
import {
  setSearchBookRuntimeData,
  type AggregatedSearchWork,
  type SearchBookAlternate,
  type SearchBookOrigin,
  type SearchCandidate,
  type SearchServerBook,
} from './types';

export const UNKNOWN_AUTHOR_VALUES = new Set([
  '',
  '未知',
  '未知作者',
  '佚名',
  '匿名',
  '无名',
  '网络作者',
  '暂无',
  '暂无简介',
  '暂无介绍',
  '无',
  '无简介',
  'unknown',
  'unknown author',
  'anonymous',
  'anon',
  'n/a',
  'na',
  'null',
  'none',
  'nil',
  '-',
  '--',
  '---',
]);

const TIER_RANK: Record<
  'primary_library' | 'primary_server' | 'cached' | 'file' | 'online',
  number
> = {
  primary_library: 4,
  primary_server: 3,
  cached: 2,
  file: 1,
  online: 0,
};

const FILE_FORMAT_PRIORITY: Record<string, number> = {
  EPUB: 120,
  AZW3: 110,
  MOBI: 100,
  AZW: 95,
  FB2: 90,
  FBZ: 85,
  PDF: 80,
  CBZ: 70,
  CBR: 65,
  TXT: 50,
  MD: 40,
  HTML: 20,
};

const ONLINE_FORMAT_PRIORITY: Record<string, number> = {
  EPUB: 40,
  TXT: 35,
  CBZ: 25,
  MD: 20,
  HTML: 10,
};

const HEX_HASH_RE = /^[0-9a-f]{32,64}$/i;
const BOOK_MARK_RE = /[《》〈〉「」『』]/g;
const BRACKET_BLOCK_RE = /[【\[（(]([^】\]）)]*)[】\]）)]/g;
const CJK_VOL_RE = /第\s*([0-9一二三四五六七八九十百千万两]+)\s*[部卷册集回季]/u;
const EN_VOL_RE = /\b(?:vol\.?|volume|book|part|pt\.?)\s*([0-9]+|[ivxlcdm]+)\b/i;
const EN_VOL_WORD_RE = /\b(?:vol\.?|volume)\s*([0-9]+|[ivxlcdm]+)\b/gi;
const SPLIT_PART_RE = /(?:[（(]([上中下全])[）)]|\s([上中下全])[册部卷]?$)/u;
const EDITION_TAIL_RE =
  /(?:精校版?|校对版?|全本|完结版?|完本|未删节版?|实体版?|出版版?|珍藏版?|典藏版?|插图版?|修订版?|文字版?|排版版?|手打版?|合集|epub|txt|pdf|mobi|azw3?)$/i;
const AUTHOR_LABEL_PREFIX_RE = /^(?:作\s*者|author)\s*[:：]\s*/i;
const AUTHOR_TAG_RE = /^[【\[（(][^】\]）)]{1,8}[】\]）)]\s*/;
const AUTHOR_ROLE_RE = /\s*(?:著|编著|编|译|整理|绘|原著)$/;
const PUNCT_CHAR_RE =
  /[《》「」『』【】[\]()（）{}<>〈〉:：\-—_.,·!！?？'"“”‘’/\\|、;；~～@#$%^&*+=`]/;
const ASCII_ALNUM_RE = /^[a-z0-9]$/;
const QUALITY_GOOD_RE = /精校|校对|无错|优质|完本|精排/;

const normalizeNfkc = (value: string): string =>
  value.normalize('NFKC').trim().replace(/\s+/g, ' ');

const CJK_CHAR_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff]/;

/**
 * Collapse punctuation/whitespace to single spaces and lowercase, while preserving
 * embedded tech suffixes like `C++` and `C#` without using lookbehind regexes.
 */
export function collapseSearchText(raw: string): string {
  const lower = raw.toLowerCase();
  let out = '';
  let prevSpace = true;
  let prevTechBase = false;

  for (let i = 0; i < lower.length; i++) {
    const ch = lower[i]!;
    if ((ch === '+' || ch === '#') && prevTechBase) {
      out += ch;
      prevSpace = false;
      prevTechBase = true;
      continue;
    }
    if (/\s/.test(ch) || PUNCT_CHAR_RE.test(ch)) {
      if (!prevSpace && out.length > 0) {
        out += ' ';
      }
      prevSpace = true;
      prevTechBase = false;
      continue;
    }
    out += ch;
    prevSpace = false;
    prevTechBase = ASCII_ALNUM_RE.test(ch);
  }

  return out.trim();
}

/**
 * SDK-aligned (`textnorm.CollapseMatchRunes`) collapsing for canonical `workKey`
 * fallback generation: strips spaces adjacent to CJK characters so CJK titles
 * and authors match Go `protocol.ComputeWorkKey` 1:1.
 */
export function collapseMatchRunes(raw: string): string {
  const lower = raw.toLowerCase();
  let out = '';
  let prevSpace = true;
  let prevCjk = false;
  let prevTechBase = false;

  for (let i = 0; i < lower.length; i++) {
    const ch = lower[i]!;
    if ((ch === '+' || ch === '#') && prevTechBase) {
      out += ch;
      prevSpace = false;
      prevCjk = false;
      prevTechBase = true;
      continue;
    }
    if (/\s/.test(ch) || PUNCT_CHAR_RE.test(ch)) {
      if (!prevSpace && !prevCjk && out.length > 0) {
        out += ' ';
      }
      prevSpace = true;
      prevTechBase = false;
      continue;
    }
    const isCjk = CJK_CHAR_RE.test(ch);
    if (isCjk && prevSpace && out.endsWith(' ')) {
      out = out.slice(0, -1);
    }
    out += ch;
    prevSpace = false;
    prevCjk = isCjk;
    prevTechBase = ASCII_ALNUM_RE.test(ch);
  }

  return out.trim();
}

export function normalizeSearchText(value: string | undefined | null): string {
  if (!value) return '';
  const simp = toSimplifiedCJK(normalizeNfkc(value));
  if (!simp) return '';
  return collapseSearchText(simp);
}

export function isJunkPlaceholder(raw: string | undefined | null): boolean {
  if (!raw) return true;
  const simp = toSimplifiedCJK(normalizeNfkc(raw)).toLowerCase();
  return UNKNOWN_AUTHOR_VALUES.has(simp);
}

export function getCandidateTier(
  c: SearchCandidate,
): 'primary_library' | 'primary_server' | 'cached' | 'file' | 'online' {
  if (c.origin === 'primary_library') return 'primary_library';
  if (c.origin === 'primary_server') return 'primary_server';
  if (c.cached === true || c.tier === 'cached') return 'cached';
  if (c.tier === 'online' || (!c.tier && (c.sourceKind === 'text' || c.sourceKind === 'manga'))) {
    return 'online';
  }
  return 'file';
}

const computeMetadataCompletenessScore = (c: SearchCandidate): number => {
  let score = 0;
  const desc = c.metadata?.description ?? c.serverBook?.description ?? '';
  if (desc && !isJunkPlaceholder(desc)) {
    score += desc.trim().length > 10 ? 25 : 12;
  }
  if (c.authors.some((a) => !isJunkPlaceholder(a))) {
    score += 15;
  }
  const tags = c.tags ?? c.serverBook?.tags;
  if (tags && tags.length > 0) score += 8;
  if (c.metadata?.isbn || c.serverBook?.isbn) score += 5;
  if (c.metadata?.publisher || c.serverBook?.publisher) score += 3;
  if (c.metadata?.series || c.serverBook?.series) score += 3;
  if (c.wordCount || c.latestChapter) score += 4;
  return score;
};

const computeSourceHealthScore = (c: SearchCandidate): number => {
  let score = 0;
  const rawScore = c.score ?? c.serverBook?.score;
  if (typeof rawScore === 'number' && Number.isFinite(rawScore)) {
    score += Math.max(0, Math.min(40, rawScore));
  }
  const quality = c.quality ? toSimplifiedCJK(c.quality) : '';
  if (quality && QUALITY_GOOD_RE.test(quality)) {
    score += 12;
  }
  if (c.verifiedPartialMd5) score += 8;
  if (c.directDownload !== false) score += 10;
  if (c.quota?.remaining === 0) {
    score -= 150;
  } else if (typeof c.quota?.cost === 'number' && c.quota.cost > 0) {
    score -= 10;
  }
  return score;
};

/**
 * Quality-first primary candidate scoring:
 * primary_library > primary_server > cached > direct file (EPUB > AZW3 > MOBI > FB2 > PDF > CBZ > TXT)
 * > online source (EPUB >= TXT, scored by cover + metadata completeness + source score/health).
 */
export const candidatePriorityScore = (c: SearchCandidate): number => {
  const tier = getCandidateTier(c);
  const tierScore = TIER_RANK[tier] * 100000;
  const coverScore = c.hasCover ? 60 : 0;
  const metaScore = computeMetadataCompletenessScore(c);
  const healthScore = computeSourceHealthScore(c);

  if (tier === 'online') {
    const formatScore = ONLINE_FORMAT_PRIORITY[c.format] ?? 5;
    return tierScore + formatScore + coverScore + metaScore + healthScore;
  }

  const directScore = c.directDownload === false ? -500 : 0;
  const formatScore = (FILE_FORMAT_PRIORITY[c.format] ?? 0) * 100;
  return tierScore + directScore + formatScore + coverScore + metaScore + healthScore;
};

/**
 * Deterministic candidate ordering inside each work:
 * primary_library > primary_server > cached > file > online,
 * ordered within the same tier by `candidatePriorityScore` DESC and `candidateId` ASC
 * so `candidates[0]` and `primaryCandidate` always match without latency jitter.
 */
export function sortCandidatesByTier(candidates: SearchCandidate[]): SearchCandidate[] {
  return candidates
    .map((candidate) => ({
      candidate,
      tierRank: TIER_RANK[getCandidateTier(candidate)],
      priority: candidatePriorityScore(candidate),
    }))
    .sort((a, b) => {
      if (b.tierRank !== a.tierRank) return b.tierRank - a.tierRank;
      if (b.priority !== a.priority) return b.priority - a.priority;
      if (a.candidate.candidateId < b.candidate.candidateId) return -1;
      if (a.candidate.candidateId > b.candidate.candidateId) return 1;
      return 0;
    })
    .map((entry) => entry.candidate);
}

/**
 * Compute the canonical independent-provider origin key for a candidate so multiple
 * formats from the same source never inflate cross-source consensus.
 */
export function getCandidateProviderOriginKey(c: SearchCandidate): string {
  if (c.origin === 'primary_library' || c.origin === 'primary_server') {
    return PRIMARY_SOURCE_ID;
  }
  const sub = c.subSourceId?.trim();
  return sub ? `${c.topSourceId}::${sub}` : c.topSourceId;
}

export function computeUniqueProviderCount(candidates: readonly SearchCandidate[]): number {
  if (candidates.length === 0) return 0;
  let hasPrimary = false;
  const subOriginsByTopSource = new Map<string, Set<string>>();
  const serverReportedByTopSource = new Map<string, number>();

  for (const c of candidates) {
    if (c.origin === 'primary_library' || c.origin === 'primary_server') {
      hasPrimary = true;
      continue;
    }
    let set = subOriginsByTopSource.get(c.topSourceId);
    if (!set) {
      set = new Set<string>();
      subOriginsByTopSource.set(c.topSourceId, set);
    }
    set.add(getCandidateProviderOriginKey(c));
    const reported = c.serverBook?.uniqueSources;
    if (typeof reported === 'number' && Number.isFinite(reported) && reported > 0) {
      const prev = serverReportedByTopSource.get(c.topSourceId) ?? 0;
      if (reported > prev) {
        serverReportedByTopSource.set(c.topSourceId, Math.floor(reported));
      }
    }
  }

  let total = hasPrimary ? 1 : 0;
  for (const [topSourceId, set] of subOriginsByTopSource) {
    const serverReported = serverReportedByTopSource.get(topSourceId) ?? 0;
    total += Math.max(set.size, serverReported);
  }
  return total;
}

/**
 * Extract volume/book/part markers so distinct volumes (e.g. "第2卷", "Vol. 2",
 * "下册") are never merged into the same workKey.
 * Uses only standard regexes without JS lookbehind assertions.
 */
export const extractVolumeMarker = (title: string, seriesIndex?: number): string => {
  const simp = toSimplifiedCJK(normalizeNfkc(title));
  const markers: string[] = [];

  const cjkMatch = simp.match(CJK_VOL_RE);
  if (cjkMatch?.[0]) {
    markers.push(cjkMatch[0].replace(/\s+/g, ''));
  }

  const enMatch = simp.match(EN_VOL_RE);
  if (enMatch?.[1]) {
    markers.push(`vol:${enMatch[1].toLowerCase()}`);
  }

  const splitMatch = simp.match(SPLIT_PART_RE);
  const splitToken = splitMatch?.[1] ?? splitMatch?.[2];
  if (splitToken) {
    markers.push(`part:${splitToken}`);
  }

  if (typeof seriesIndex === 'number' && Number.isFinite(seriesIndex)) {
    markers.push(`idx:${seriesIndex}`);
  }

  return markers.join('|');
};

const normalizeWorkTitleCore = (title: string): string => {
  const simp = toSimplifiedCJK(normalizeNfkc(title));
  if (!simp) return '';

  const strippedMarks = simp.replace(BOOK_MARK_RE, ' ');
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
        inner === '下' ||
        inner === '全'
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

  return candidate.replace(EN_VOL_WORD_RE, 'vol $1');
};

/**
 * Normalize a book title for relevance matching (preserving spaces between CJK/Latin query tokens).
 */
export const normalizeWorkTitle = (title: string): string => {
  const candidate = normalizeWorkTitleCore(title);
  return candidate ? collapseSearchText(candidate) : '';
};

/**
 * SDK-aligned (`NormalizeTitleForMatch`) title normalization for `computeWorkKey`:
 * strips spaces around CJK characters while keeping Latin word boundaries.
 */
export const normalizeWorkTitleForKey = (title: string): string => {
  const candidate = normalizeWorkTitleCore(title);
  return candidate ? collapseMatchRunes(candidate) : '';
};

export const splitAuthorSegments = (raw: string, language?: string): string[] =>
  raw
    .split(/[;；、&/]+/)
    .flatMap((part) => {
      const trimmed = part.trim();
      if (!trimmed) return [];
      return isLastNameFirst(trimmed, language) ? [trimmed] : trimmed.split(',');
    })
    .map((s) => s.trim())
    .filter(Boolean);

export const normalizeSingleAuthor = (rawAuthor: string, language?: string): string => {
  let step = toSimplifiedCJK(normalizeNfkc(rawAuthor));
  if (!step || isJunkPlaceholder(step)) return '';

  step = step.replace(AUTHOR_LABEL_PREFIX_RE, '').trim();
  step = step.replace(AUTHOR_TAG_RE, '').trim();
  step = step.replace(AUTHOR_ROLE_RE, '').trim();
  if (!step || isJunkPlaceholder(step)) return '';

  if (isLastNameFirst(step, language)) {
    const commaIdx = step.indexOf(',');
    if (commaIdx > 0) {
      const last = step.slice(0, commaIdx).trim();
      const given = step.slice(commaIdx + 1).trim();
      if (last && given) {
        step = `${given} ${last}`;
      }
    }
  }

  const lower = collapseMatchRunes(step.replace(/[.,·]/g, ' '));
  if (!lower || lower.length > 60 || UNKNOWN_AUTHOR_VALUES.has(lower)) return '';
  return lower;
};

export const normalizeAuthorsForWorkKey = (authors: string[], language?: string): string => {
  const parts: string[] = [];
  for (const raw of authors) {
    if (!raw || /[\r\n]/.test(raw) || raw.trim().length > 80 || isJunkPlaceholder(raw)) continue;
    for (const seg of splitAuthorSegments(raw, language)) {
      const norm = normalizeSingleAuthor(seg, language);
      if (norm && !parts.includes(norm)) {
        parts.push(norm);
      }
    }
  }
  return parts.sort().join('|');
};

const isbn13CheckDigit = (first12: string): string => {
  let sum = 0;
  for (let i = 0; i < 12; i++) {
    const d = first12.charCodeAt(i) - 48;
    sum += i % 2 === 1 ? d * 3 : d;
  }
  return String((10 - (sum % 10)) % 10);
};

const isbn10CheckDigit = (first9: string): string => {
  let sum = 0;
  for (let i = 0; i < 9; i++) {
    sum += (first9.charCodeAt(i) - 48) * (10 - i);
  }
  const c = (11 - (sum % 11)) % 11;
  return c === 10 ? 'X' : String(c);
};

export const normalizeIsbn = (isbn?: string): string => {
  if (!isbn) return '';
  const folded = normalizeNfkc(isbn);
  let cleaned = '';
  for (let i = 0; i < folded.length; i++) {
    const ch = folded[i]!;
    if (ch >= '0' && ch <= '9') {
      cleaned += ch;
    } else if (ch === 'x' || ch === 'X') {
      cleaned += 'X';
    } else if (ch !== '-' && ch !== ' ') {
      return '';
    }
  }
  if (cleaned.length === 13) {
    if (
      (cleaned.startsWith('978') || cleaned.startsWith('979')) &&
      !cleaned.includes('X') &&
      isbn13CheckDigit(cleaned.slice(0, 12)) === cleaned[12]
    ) {
      return cleaned;
    }
    return '';
  }
  if (cleaned.length === 10) {
    if (
      !cleaned.slice(0, 9).includes('X') &&
      isbn10CheckDigit(cleaned.slice(0, 9)) === cleaned[9]
    ) {
      const core = `978${cleaned.slice(0, 9)}`;
      return `${core}${isbn13CheckDigit(core)}`;
    }
    return '';
  }
  return '';
};

export interface WorkKeyInput {
  title: string;
  authors: string[];
  hash?: string;
  isbn?: string;
  language?: string;
  seriesIndex?: number;
  topSourceId?: string;
}

/**
 * Fallback grouping key computation aligned with Go SDK `protocol.ComputeWorkKey`
 * (CJK space-stripped normalized title + sorted authors + volume marker, ISBN-13 normalization).
 * Used ONLY when a server item lacks `serverBook.workKey` (local un-synced files / OPDS).
 */
export function computeWorkKey(input: WorkKeyInput): string {
  const normAuthors = normalizeAuthorsForWorkKey(input.authors, input.language);
  const volMarker = extractVolumeMarker(input.title, input.seriesIndex);
  const isbn = normalizeIsbn(input.isbn);
  const hash = input.hash?.trim() ?? '';

  if (!normAuthors) {
    if (isbn) {
      return volMarker ? `isbn:${isbn}|${volMarker}` : `isbn:${isbn}`;
    }
    if (hash && HEX_HASH_RE.test(hash)) {
      return `hash:${hash.toLowerCase()}`;
    }
    const scopedId = `${input.topSourceId ?? 'local'}:${hash || normalizeWorkTitleForKey(input.title)}`;
    return volMarker ? `anon:${scopedId}|${volMarker}` : `anon:${scopedId}`;
  }

  const normTitle = normalizeWorkTitleForKey(input.title);
  if (!normTitle) {
    const scopedId = `${input.topSourceId ?? 'local'}:${hash}`;
    return `id:${scopedId}`;
  }

  return volMarker
    ? `work:${normTitle}::${normAuthors}::${volMarker}`
    : `work:${normTitle}::${normAuthors}`;
}

/**
 * Resolve the canonical `workKey` for a `ServerBook`:
 * - Trusts `serverBook.workKey` directly whenever non-empty (`CLI-SEARCH-005`).
 * - Falls back to SDK-aligned `computeWorkKey` only for OPDS / un-keyed items.
 */
export function resolveServerBookWorkKey(item: SearchServerBook, topSourceId?: string): string {
  const serverWorkKey = item.workKey?.trim();
  if (serverWorkKey) {
    return serverWorkKey;
  }
  return computeWorkKey({
    title: item.title,
    authors: item.authors,
    hash: item.hash,
    isbn: item.isbn,
    language: item.language,
    seriesIndex: item.seriesIndex,
    topSourceId,
  });
}

const pickPrimaryCandidate = (candidates: SearchCandidate[]): SearchCandidate =>
  sortCandidatesByTier(candidates)[0]!;

const buildMetadataFromServerBook = (item: ServerBook): BookMetadata => {
  const author = item.authors.join(', ');
  const metadata: BookMetadata = {
    title: item.title,
    author,
    language: item.language ?? '',
  };
  if (item.description) metadata.description = item.description;
  if (item.series) metadata.series = item.series;
  if (item.seriesIndex != null) metadata.seriesIndex = item.seriesIndex;
  if (item.publisher) metadata.publisher = item.publisher;
  if (item.published) metadata.published = item.published;
  if (item.isbn) {
    metadata.isbn = item.isbn;
    metadata.identifier = item.isbn;
  }
  if (item.tags?.length) metadata.subject = item.tags;
  return metadata;
};

export function createExternalBookFromCandidate(
  candidate: SearchCandidate,
  source: SearchSource,
  serverBook?: ServerBook,
): Book {
  const author = candidate.authors.join(', ');
  const metadata: BookMetadata =
    candidate.metadata ??
    (serverBook
      ? buildMetadataFromServerBook(serverBook)
      : {
          title: candidate.title,
          author,
          language: '',
        });
  if (candidate.title && !metadata.title) metadata.title = candidate.title;
  if (author && !metadata.author) metadata.author = author;

  const addedAtMs = serverBook?.addedAt ? Date.parse(serverBook.addedAt) : NaN;
  const updatedAtMs = serverBook?.updatedAt ? Date.parse(serverBook.updatedAt) : NaN;

  const bookHash = candidate.hash || candidate.bookId;
  const book: Book = {
    hash: bookHash,
    format: candidate.format,
    title: candidate.title,
    author,
    tags: candidate.tags ?? serverBook?.tags ?? [],
    coverHash: candidate.coverHash ?? serverBook?.coverHash ?? null,
    createdAt: Number.isFinite(addedAtMs) ? addedAtMs : 0,
    updatedAt: Number.isFinite(updatedAtMs) ? updatedAtMs : 0,
    metadata,
  };
  if (serverBook?.pageCount != null) book.pageCount = serverBook.pageCount;

  markSyntheticServerBook(book);
  registerBookSourceMeta(book, {
    sourceId: source.id,
    hasCover: candidate.hasCover || Boolean(book.coverHash),
    coverHash: book.coverHash ?? null,
    size: candidate.size ?? null,
  });
  setSearchBookRuntimeData(book, {
    origin: 'external',
    candidate,
    externalCoverRef: candidate.hasCover
      ? {
          source,
          bookId: candidate.bookId,
          cacheKeyId: bookHash,
          coverPath: candidate.coverPath,
        }
      : undefined,
  });
  return book;
}

export function alternateToSearchCandidate(
  alt: SearchBookAlternate,
  opts: {
    topSourceId: string;
    topSourceName: string;
    origin: SearchBookOrigin;
    fallbackBookId: string;
    fallbackTitle: string;
    fallbackAuthors: string[];
    fallbackHasCover: boolean;
    source?: SearchSource;
    serverBook?: SearchServerBook;
  },
): SearchCandidate | null {
  const rawFormat = (alt.format ?? opts.serverBook?.format ?? '').toUpperCase();
  if (!isSupportedServerFormat(rawFormat)) return null;
  const format = rawFormat as BookFormat;
  const bookId = alt.id || alt.hash || opts.fallbackBookId;
  const hash = alt.hash || alt.id || opts.fallbackBookId;
  const subSourceId = alt.sourceId || undefined;
  const subSourceName = alt.sourceName || undefined;
  const upstreamSourceName = alt.upstreamSourceName || subSourceName;
  const hasCover = Boolean(alt.coverPath || alt.hasCover || opts.fallbackHasCover);
  const title = alt.title || opts.fallbackTitle;
  const authors = alt.authors?.length ? alt.authors : opts.fallbackAuthors;
  const resolvedDetailPath = alt.detailPath ?? alt.detailUrl;
  const candidateId = [
    opts.topSourceId,
    subSourceId ?? '',
    bookId,
    format,
    alt.filePath ?? '',
  ].join(':');

  return {
    candidateId,
    origin: opts.origin,
    topSourceId: opts.topSourceId,
    topSourceName: opts.topSourceName,
    subSourceId,
    subSourceName,
    upstreamSourceName,
    bookId,
    hash,
    format,
    size: typeof alt.size === 'number' && Number.isFinite(alt.size) ? alt.size : undefined,
    title,
    authors,
    quality: alt.quality,
    filePath: alt.filePath,
    coverPath: alt.coverPath,
    detailPath: resolvedDetailPath,
    detailUrl: resolvedDetailPath,
    hasCover,
    directDownload: alt.directDownload,
    tier: alt.tier,
    cached: alt.cached,
    sourceKind: alt.sourceKind,
    quota: alt.quota,
    availableFormats: alt.availableFormats,
    score: alt.score ?? opts.serverBook?.score,
    chapterCount: alt.chapterCount,
    latestChapter: alt.latestChapter,
    wordCount: alt.wordCount,
    verifiedPartialMd5: alt.verifiedPartialMd5,
    serverBook: opts.serverBook,
    metadata: opts.serverBook ? buildMetadataFromServerBook(opts.serverBook) : undefined,
    tags: opts.serverBook?.tags,
    source: opts.source,
  };
}

export function serverBookToCandidates(
  item: SearchServerBook,
  opts: {
    topSourceId: string;
    topSourceName: string;
    isPrimary: boolean;
    source?: SearchSource;
    localBook?: Book;
  },
): SearchCandidate[] {
  const candidates: SearchCandidate[] = [];
  const liveLocal = opts.localBook && !opts.localBook.deletedAt ? opts.localBook : undefined;
  const origin: SearchBookOrigin = opts.isPrimary
    ? liveLocal
      ? 'primary_library'
      : 'primary_server'
    : 'external';

  const alternates = item.alternates as SearchBookAlternate[] | undefined;
  let primaryFilePath = item.filePath;
  let primaryCoverPath = item.coverPath;
  let primaryDetailPath = item.detailPath ?? item.detailUrl;
  let primaryDirectDownload: boolean | undefined;

  const normFormat = (item.format ?? '').toUpperCase();
  if (isSupportedServerFormat(normFormat)) {
    const subSourceId = item.source?.id;
    const subSourceName = item.source?.name;
    const upstreamSourceName =
      (item.source as { upstreamSourceName?: string } | undefined)?.upstreamSourceName ||
      subSourceName;
    const matchingAlt = Array.isArray(alternates)
      ? alternates.find(
          (alt) =>
            (alt.sourceId || undefined) === subSourceId &&
            (alt.format ?? normFormat).toUpperCase() === normFormat,
        )
      : undefined;
    primaryFilePath = primaryFilePath ?? matchingAlt?.filePath;
    primaryCoverPath =
      primaryCoverPath ??
      matchingAlt?.coverPath ??
      alternates?.find((alt) => Boolean(alt.coverPath))?.coverPath;
    primaryDetailPath = primaryDetailPath ?? matchingAlt?.detailPath ?? matchingAlt?.detailUrl;
    primaryDirectDownload = matchingAlt?.directDownload;

    const candidateId = [opts.topSourceId, subSourceId ?? '', item.hash, normFormat].join(':');

    candidates.push({
      candidateId,
      origin,
      topSourceId: opts.topSourceId,
      topSourceName: opts.topSourceName,
      subSourceId,
      subSourceName,
      upstreamSourceName,
      bookId: item.hash,
      hash: item.hash,
      format: normFormat,
      size: item.size,
      title: item.title,
      authors: item.authors,
      quality: matchingAlt?.quality,
      filePath: primaryFilePath,
      coverPath: primaryCoverPath,
      detailPath: primaryDetailPath,
      detailUrl: primaryDetailPath,
      hasCover: Boolean(item.hasCover || item.coverHash || primaryCoverPath),
      coverHash: item.coverHash ?? undefined,
      directDownload: primaryDirectDownload,
      tier: item.tier,
      cached: item.cached,
      sourceKind: item.sourceKind,
      quota: item.quota,
      availableFormats: item.availableFormats,
      score: item.score,
      chapterCount: item.chapterCount,
      latestChapter: item.latestChapter,
      wordCount: item.wordCount,
      verifiedPartialMd5: item.verifiedPartialMd5,
      serverBook: item,
      localBook: liveLocal,
      metadata: liveLocal?.metadata ?? buildMetadataFromServerBook(item),
      tags: liveLocal?.tags ?? item.tags,
      source: opts.source,
    });
  }

  if (Array.isArray(alternates)) {
    const primarySubSourceId = item.source?.id;
    for (const alt of alternates) {
      const altFormat = (alt.format ?? normFormat).toUpperCase();
      const altDetailPath = alt.detailPath ?? alt.detailUrl;
      if (
        isSupportedServerFormat(normFormat) &&
        (alt.sourceId || undefined) === primarySubSourceId &&
        altFormat === normFormat &&
        alt.filePath === primaryFilePath &&
        altDetailPath === primaryDetailPath
      ) {
        continue;
      }
      const altCandidate = alternateToSearchCandidate(alt, {
        topSourceId: opts.topSourceId,
        topSourceName: opts.topSourceName,
        origin: opts.isPrimary ? 'primary_server' : 'external',
        fallbackBookId: item.hash,
        fallbackTitle: item.title,
        fallbackAuthors: item.authors,
        fallbackHasCover: Boolean(item.hasCover),
        source: opts.source,
        serverBook: item,
      });
      if (altCandidate && !candidates.some((c) => c.candidateId === altCandidate.candidateId)) {
        candidates.push(altCandidate);
      }
    }
  }

  return candidates;
}

export function localBookToCandidate(book: Book): SearchCandidate {
  return {
    candidateId: `${PRIMARY_SOURCE_ID}::${book.hash}:${book.format}`,
    origin: 'primary_library',
    topSourceId: PRIMARY_SOURCE_ID,
    topSourceName: 'Main Library',
    bookId: book.hash,
    hash: book.hash,
    format: book.format,
    title: book.title,
    authors: book.author ? [book.author] : [],
    hasCover: Boolean(book.coverHash || book.coverImageUrl || book.metadata?.coverImageUrl),
    coverHash: book.coverHash ?? undefined,
    localBook: book,
    metadata: book.metadata,
    tags: book.tags,
  };
}

function buildDisplayBook(primary: SearchCandidate, existingSynth?: Book): Book {
  if (primary.origin === 'primary_library' && primary.localBook) {
    return primary.localBook;
  }
  if (primary.origin === 'primary_server') {
    if (existingSynth) return existingSynth;
    if (primary.serverBook) return serverBookToBook(primary.serverBook);
  }
  if (primary.source) {
    return createExternalBookFromCandidate(primary, primary.source, primary.serverBook);
  }
  return (
    existingSynth ??
    (primary.serverBook
      ? serverBookToBook(primary.serverBook)
      : {
          hash: primary.hash,
          format: primary.format,
          title: primary.title,
          author: primary.authors.join(', '),
          tags: primary.tags ?? [],
          createdAt: 0,
          updatedAt: 0,
          metadata: primary.metadata,
        })
  );
}

export interface RawCandidateGroupItem {
  workKey: string;
  candidates: SearchCandidate[];
  isbn?: string;
  title?: string;
  seriesIndex?: number;
}

function enrichCandidateRecord(
  existing: SearchCandidate,
  incoming: SearchCandidate,
): SearchCandidate {
  const mergedQuota = incoming.quota ?? existing.quota;
  const mergedFormats = incoming.availableFormats?.length
    ? incoming.availableFormats
    : existing.availableFormats;
  const mergedMeta =
    existing.metadata || incoming.metadata
      ? { ...(incoming.metadata ?? {}), ...(existing.metadata ?? {}) }
      : undefined;
  const mergedTags = existing.tags?.length ? existing.tags : incoming.tags;
  return {
    ...existing,
    size: existing.size ?? incoming.size,
    quality: existing.quality ?? incoming.quality,
    filePath: existing.filePath ?? incoming.filePath,
    coverPath: existing.coverPath ?? incoming.coverPath,
    detailPath:
      existing.detailPath ?? incoming.detailPath ?? existing.detailUrl ?? incoming.detailUrl,
    detailUrl:
      existing.detailUrl ?? incoming.detailUrl ?? existing.detailPath ?? incoming.detailPath,
    hasCover: existing.hasCover || incoming.hasCover,
    directDownload: existing.directDownload ?? incoming.directDownload,
    tier: incoming.tier ?? existing.tier,
    cached: incoming.cached ?? existing.cached,
    sourceKind: incoming.sourceKind ?? existing.sourceKind,
    quota: mergedQuota,
    availableFormats: mergedFormats,
    score: incoming.score ?? existing.score,
    chapterCount: incoming.chapterCount ?? existing.chapterCount,
    latestChapter: incoming.latestChapter ?? existing.latestChapter,
    wordCount: incoming.wordCount ?? existing.wordCount,
    verifiedPartialMd5: incoming.verifiedPartialMd5 ?? existing.verifiedPartialMd5,
    metadata: mergedMeta as BookMetadata | undefined,
    tags: mergedTags,
  };
}

function enrichSyntheticDisplayBook(
  displayBook: Book,
  candidates: SearchCandidate[],
): { book: Book; changed: boolean } {
  let changed = false;
  const nextMeta: BookMetadata = {
    ...(displayBook.metadata ?? {
      title: displayBook.title,
      author: displayBook.author,
      language: '',
    }),
  };
  const nextTags = displayBook.tags ? [...displayBook.tags] : [];

  for (const c of candidates) {
    const cm = c.metadata;
    if (cm) {
      if (!nextMeta.description && cm.description) {
        nextMeta.description = cm.description;
        changed = true;
      }
      if (!nextMeta.series && cm.series) {
        nextMeta.series = cm.series;
        changed = true;
      }
      if (nextMeta.seriesIndex == null && cm.seriesIndex != null) {
        nextMeta.seriesIndex = cm.seriesIndex;
        changed = true;
      }
      if (!nextMeta.publisher && cm.publisher) {
        nextMeta.publisher = cm.publisher;
        changed = true;
      }
      if (!nextMeta.published && cm.published) {
        nextMeta.published = cm.published;
        changed = true;
      }
      if (!nextMeta.language && cm.language) {
        nextMeta.language = cm.language;
        changed = true;
      }
      if (!nextMeta.isbn && cm.isbn) {
        nextMeta.isbn = cm.isbn;
        nextMeta.identifier = nextMeta.identifier || cm.isbn;
        changed = true;
      }
    }
    if (c.tags?.length) {
      for (const t of c.tags) {
        if (!nextTags.includes(t)) {
          nextTags.push(t);
          changed = true;
        }
      }
    }
  }

  if (!changed) return { book: displayBook, changed: false };
  return {
    book: {
      ...displayBook,
      metadata: nextMeta,
      tags: nextTags,
    },
    changed: true,
  };
}

interface CandidateIdentityMetadata {
  titleKey: string;
  authoredWorkKeys: string[];
  isbnKeys: string[];
  isAuthored: boolean;
}

const extractLanguageFromCandidate = (c: SearchCandidate): string | undefined => {
  const raw = c.serverBook?.language ?? c.metadata?.language;
  return Array.isArray(raw) ? raw[0] : raw;
};

const extractCandidateIdentity = (
  candidates: readonly SearchCandidate[],
  hints?: { workKey?: string; isbn?: string; title?: string; seriesIndex?: number },
): CandidateIdentityMetadata => {
  const authoredWorkKeys: string[] = [];
  const isbnKeys: string[] = [];
  let titleKey = '';

  const addUnique = (arr: string[], val: string) => {
    if (val && !arr.includes(val)) arr.push(val);
  };

  if (hints?.workKey?.startsWith('work:')) {
    addUnique(authoredWorkKeys, hints.workKey);
  }
  const hintIsbn = normalizeIsbn(hints?.isbn);
  const firstCandidate = candidates[0];
  const rawHintTitle =
    hints?.title ?? firstCandidate?.title ?? firstCandidate?.metadata?.title ?? '';
  const hintTitle = typeof rawHintTitle === 'string' ? rawHintTitle : formatTitle(rawHintTitle);
  const hintSeriesIdx =
    hints?.seriesIndex ??
    firstCandidate?.serverBook?.seriesIndex ??
    firstCandidate?.metadata?.seriesIndex;
  const hintNormTitle = normalizeWorkTitleForKey(hintTitle);
  const hintVol = extractVolumeMarker(hintTitle, hintSeriesIdx);
  if (hintNormTitle) {
    titleKey = hintVol ? `${hintNormTitle}::${hintVol}` : hintNormTitle;
  }
  if (hintIsbn) {
    addUnique(isbnKeys, hintVol ? `isbn:${hintIsbn}|${hintVol}` : `isbn:${hintIsbn}`);
  }

  for (const c of candidates) {
    const rawTitleValue = c.title || c.serverBook?.title || c.metadata?.title || '';
    const rawTitle = typeof rawTitleValue === 'string' ? rawTitleValue : formatTitle(rawTitleValue);
    const normTitle = normalizeWorkTitleForKey(rawTitle);
    const seriesIdx = c.serverBook?.seriesIndex ?? c.metadata?.seriesIndex;
    const vol = extractVolumeMarker(rawTitle, seriesIdx);
    if (!titleKey && normTitle) {
      titleKey = vol ? `${normTitle}::${vol}` : normTitle;
    }

    const lang = extractLanguageFromCandidate(c);
    const normAuthors = normalizeAuthorsForWorkKey(c.authors, lang);
    if (normTitle && normAuthors) {
      const wk = vol
        ? `work:${normTitle}::${normAuthors}::${vol}`
        : `work:${normTitle}::${normAuthors}`;
      addUnique(authoredWorkKeys, wk);
    }

    const rawIsbns = [
      c.serverBook?.isbn,
      c.metadata?.isbn,
      typeof c.metadata?.identifier === 'string' ? c.metadata.identifier : undefined,
    ];
    for (const rawIsbn of rawIsbns) {
      const isbn = normalizeIsbn(rawIsbn);
      if (isbn) {
        addUnique(isbnKeys, vol ? `isbn:${isbn}|${vol}` : `isbn:${isbn}`);
      }
    }
  }

  return {
    titleKey,
    authoredWorkKeys,
    isbnKeys,
    isAuthored: authoredWorkKeys.length > 0,
  };
};

const mergeProvenanceKeys = (
  canonicalKey: string,
  existing?: readonly string[],
  ...additions: Array<string | readonly string[] | undefined>
): string[] => {
  const seen = new Set<string>();
  const add = (val: string) => {
    if (val && val !== canonicalKey) seen.add(val);
  };
  if (existing) {
    for (const k of existing) add(k);
  }
  for (const item of additions) {
    if (!item) continue;
    if (typeof item === 'string') {
      add(item);
    } else {
      for (const k of item) add(k);
    }
  }
  return Array.from(seen);
};

const attachWorkRuntimeMetadata = (
  work: AggregatedSearchWork,
  displayBook: Book,
  shouldRegisterSynthetic: boolean,
): void => {
  const { primaryCandidate } = work;
  if (shouldRegisterSynthetic && primaryCandidate.origin !== 'primary_library') {
    markSyntheticServerBook(displayBook);
    registerBookSourceMeta(displayBook, {
      sourceId:
        primaryCandidate.origin === 'primary_server'
          ? PRIMARY_SOURCE_ID
          : primaryCandidate.topSourceId,
      hasCover: primaryCandidate.hasCover || Boolean(displayBook.coverHash),
      coverHash: displayBook.coverHash ?? primaryCandidate.coverHash ?? null,
      size: primaryCandidate.size ?? null,
    });
  }
  setSearchBookRuntimeData(displayBook, {
    origin: work.origin,
    work,
    candidate: primaryCandidate,
    externalCoverRef:
      primaryCandidate.origin === 'external' && primaryCandidate.hasCover && primaryCandidate.source
        ? {
            source: primaryCandidate.source,
            bookId: primaryCandidate.bookId,
            cacheKeyId: displayBook.hash,
            coverPath: primaryCandidate.coverPath,
          }
        : undefined,
  });
};

/**
 * Re-attach non-cloneable WeakMap/WeakSet runtime metadata to works returned
 * from a background Worker via `postMessage`.
 */
export function rehydrateAggregatedWork(work: AggregatedSearchWork): AggregatedSearchWork {
  attachWorkRuntimeMetadata(work, work.displayBook, work.origin !== 'primary_library');
  return work;
}

const createAggregatedWork = (
  workKey: string,
  rawCandidates: SearchCandidate[],
  resolveDisplayBook?: (candidate: SearchCandidate) => Book,
  existingWork?: AggregatedSearchWork,
  mergedFrom?: readonly string[],
): AggregatedSearchWork => {
  const candidates = sortCandidatesByTier(rawCandidates);
  const primaryCandidate = pickPrimaryCandidate(candidates);
  const shouldReplaceDisplay =
    !existingWork ||
    primaryCandidate.candidateId !== existingWork.primaryCandidate.candidateId ||
    (primaryCandidate.origin === 'primary_library' &&
      primaryCandidate.localBook !== existingWork.displayBook);
  const baseDisplayBook = shouldReplaceDisplay
    ? resolveDisplayBook
      ? resolveDisplayBook(primaryCandidate)
      : buildDisplayBook(primaryCandidate)
    : existingWork.displayBook;
  const enrichedDisplay =
    primaryCandidate.origin === 'primary_library'
      ? { book: baseDisplayBook, changed: false }
      : enrichSyntheticDisplayBook(baseDisplayBook, candidates);
  const displayBook = enrichedDisplay.book;
  const nextMergedFrom = mergeProvenanceKeys(workKey, existingWork?.mergedFrom, mergedFrom);

  const work: AggregatedSearchWork = {
    workKey,
    ...(nextMergedFrom.length > 0 ? { mergedFrom: nextMergedFrom } : {}),
    displayBook,
    origin: primaryCandidate.origin,
    primaryCandidate,
    candidates,
    formats: [...new Set(candidates.map((c) => c.format))],
    topSourceIds: [...new Set(candidates.map((c) => c.topSourceId))],
    sourceCount: candidates.length,
    uniqueProviderCount: computeUniqueProviderCount(candidates),
    inPrimaryLibrary: candidates.some((c) => c.origin === 'primary_library'),
  };

  attachWorkRuntimeMetadata(
    work,
    displayBook,
    displayBook !== baseDisplayBook || enrichedDisplay.changed,
  );

  return work;
};

const mergeCandidateList = (
  existing: readonly SearchCandidate[],
  incoming: readonly SearchCandidate[],
): { candidates: SearchCandidate[]; changed: boolean } => {
  const merged = [...existing];
  const idxById = new Map<string, number>();
  for (let i = 0; i < merged.length; i++) {
    idxById.set(merged[i]!.candidateId, i);
  }
  let changed = false;
  for (const c of incoming) {
    const idx = idxById.get(c.candidateId);
    if (idx === undefined) {
      idxById.set(c.candidateId, merged.length);
      merged.push(c);
      changed = true;
    } else {
      const enriched = enrichCandidateRecord(merged[idx]!, c);
      if (enriched !== merged[idx]) {
        merged[idx] = enriched;
        changed = true;
      }
    }
  }
  return { candidates: merged, changed };
};

/**
 * Stateful incremental work grouper preserving ISBN <-> `work:title::author` bridges,
 * Pass-2 `reconcileAuthorless`, and `frozenWorkKeys` across streaming batches in O(k)
 * per batch (avoiding re-indexing prior works on every frame).
 */
export class IncrementalWorkGrouper {
  private readonly slots: Array<AggregatedSearchWork | null>;
  private readonly indexByKey = new Map<string, number>();
  private readonly authoredSlotsByTitleKey = new Map<string, number[]>();
  private readonly anonSlotsByTitleKey = new Map<string, number[]>();
  private defaultResolveDisplayBook?: (candidate: SearchCandidate) => Book;
  private cachedWorks: AggregatedSearchWork[];

  constructor(
    initialWorks: AggregatedSearchWork[] = [],
    resolveDisplayBook?: (candidate: SearchCandidate) => Book,
  ) {
    this.slots = initialWorks.slice();
    this.defaultResolveDisplayBook = resolveDisplayBook;
    for (let i = 0; i < this.slots.length; i++) {
      const w = this.slots[i]!;
      const identity = extractCandidateIdentity(w.candidates, {
        workKey: w.workKey,
        title: w.displayBook.title,
        seriesIndex: w.displayBook.metadata?.seriesIndex,
        isbn: w.displayBook.metadata?.isbn,
      });
      this.registerSlotAliases(i, w, identity);
    }
    this.cachedWorks = this.slots.filter((w): w is AggregatedSearchWork => w !== null);
  }

  getWorks(): AggregatedSearchWork[] {
    return this.cachedWorks;
  }

  private registerSlotAliases(
    slotIdx: number,
    work: AggregatedSearchWork,
    identity: CandidateIdentityMetadata,
  ): void {
    this.indexByKey.set(work.workKey, slotIdx);
    for (const wk of identity.authoredWorkKeys) {
      this.indexByKey.set(wk, slotIdx);
    }
    for (const ik of identity.isbnKeys) {
      if (!this.indexByKey.has(ik)) {
        this.indexByKey.set(ik, slotIdx);
      }
    }
    if (identity.titleKey) {
      if (identity.isAuthored) {
        const list = this.authoredSlotsByTitleKey.get(identity.titleKey) ?? [];
        if (!list.includes(slotIdx)) {
          list.push(slotIdx);
          this.authoredSlotsByTitleKey.set(identity.titleKey, list);
        }
      } else if (work.workKey.startsWith('anon:')) {
        const list = this.anonSlotsByTitleKey.get(identity.titleKey) ?? [];
        if (!list.includes(slotIdx)) {
          list.push(slotIdx);
          this.anonSlotsByTitleKey.set(identity.titleKey, list);
        }
      }
    }
  }

  private pushUniqueList(arr: number[] | undefined): number[] {
    return (arr ?? []).filter((idx) => this.slots[idx] !== null);
  }

  private reconcileAnonIntoAuthoredSlot(
    titleKey: string,
    authoredSlotIdx: number,
    resolveDisplayBook: ((candidate: SearchCandidate) => Book) | undefined,
    frozenKeys: ReadonlySet<string> | undefined,
  ): void {
    const authoredSlots = this.pushUniqueList(this.authoredSlotsByTitleKey.get(titleKey));
    if (authoredSlots.length !== 1 || authoredSlots[0] !== authoredSlotIdx) return;
    const anonSlots = this.pushUniqueList(this.anonSlotsByTitleKey.get(titleKey));
    if (anonSlots.length === 0) return;

    const keptAnon: number[] = [];
    for (const anonIdx of anonSlots) {
      if (anonIdx === authoredSlotIdx) continue;
      const anonWork = this.slots[anonIdx];
      if (!anonWork) continue;
      if (frozenKeys?.has(anonWork.workKey)) {
        keptAnon.push(anonIdx);
        continue;
      }
      const targetWork = this.slots[authoredSlotIdx]!;
      const merged = mergeCandidateList(targetWork.candidates, anonWork.candidates);
      const nextMergedFrom = mergeProvenanceKeys(
        targetWork.workKey,
        targetWork.mergedFrom,
        anonWork.workKey,
        anonWork.mergedFrom,
      );
      if (merged.changed) {
        this.slots[authoredSlotIdx] = createAggregatedWork(
          targetWork.workKey,
          merged.candidates,
          resolveDisplayBook,
          targetWork,
          nextMergedFrom,
        );
      } else if (nextMergedFrom.length !== (targetWork.mergedFrom?.length ?? 0)) {
        this.slots[authoredSlotIdx] = { ...targetWork, mergedFrom: nextMergedFrom };
      }
      this.indexByKey.set(anonWork.workKey, authoredSlotIdx);
      this.slots[anonIdx] = null;
    }

    if (keptAnon.length > 0) {
      this.anonSlotsByTitleKey.set(titleKey, keptAnon);
    } else {
      this.anonSlotsByTitleKey.delete(titleKey);
    }
  }

  private findExistingSlot(
    item: RawCandidateGroupItem,
    identity: CandidateIdentityMetadata,
  ): number | undefined {
    const direct = this.indexByKey.get(item.workKey);
    if (direct !== undefined && this.slots[direct] !== null) return direct;
    for (const wk of identity.authoredWorkKeys) {
      const idx = this.indexByKey.get(wk);
      if (idx !== undefined && this.slots[idx] !== null) return idx;
    }
    for (const ik of identity.isbnKeys) {
      const idx = this.indexByKey.get(ik);
      if (idx !== undefined && this.slots[idx] !== null) return idx;
    }
    return undefined;
  }

  private processPass1Item(
    item: RawCandidateGroupItem,
    resolveDisplayBook: ((candidate: SearchCandidate) => Book) | undefined,
    frozenKeys: ReadonlySet<string> | undefined,
  ): void {
    const identity = extractCandidateIdentity(item.candidates, item);
    const existingIdx = this.findExistingSlot(item, identity);

    if (existingIdx !== undefined) {
      const current = this.slots[existingIdx]!;
      const nextWorkKey =
        current.workKey.startsWith('isbn:') &&
        item.workKey.startsWith('work:') &&
        !frozenKeys?.has(current.workKey)
          ? item.workKey
          : current.workKey;
      const absorbedKeys = mergeProvenanceKeys(
        nextWorkKey,
        current.mergedFrom,
        nextWorkKey !== current.workKey ? current.workKey : undefined,
        item.workKey !== nextWorkKey ? item.workKey : undefined,
      );
      const merged = mergeCandidateList(current.candidates, item.candidates);
      if (
        merged.changed ||
        nextWorkKey !== current.workKey ||
        absorbedKeys.length !== (current.mergedFrom?.length ?? 0)
      ) {
        const updated = createAggregatedWork(
          nextWorkKey,
          merged.candidates,
          resolveDisplayBook,
          current,
          absorbedKeys,
        );
        this.slots[existingIdx] = updated;
        this.registerSlotAliases(
          existingIdx,
          updated,
          extractCandidateIdentity(updated.candidates, { workKey: updated.workKey }),
        );
      } else {
        this.registerSlotAliases(existingIdx, current, identity);
      }
      if (identity.isAuthored && identity.titleKey) {
        this.reconcileAnonIntoAuthoredSlot(
          identity.titleKey,
          existingIdx,
          resolveDisplayBook,
          frozenKeys,
        );
      }
      return;
    }

    // If an authored item arrives after an un-frozen anon: work with the same unique (normTitle, volMarker),
    // upgrade the first un-frozen anon slot in place so no duplicate is left behind.
    if (identity.isAuthored && identity.titleKey) {
      const existingAuthored = this.pushUniqueList(
        this.authoredSlotsByTitleKey.get(identity.titleKey),
      );
      const existingAnon = this.pushUniqueList(this.anonSlotsByTitleKey.get(identity.titleKey));
      const unFrozenAnonIdx =
        existingAuthored.length === 0
          ? existingAnon.find((idx) => {
              const w = this.slots[idx];
              return Boolean(w && !frozenKeys?.has(w.workKey));
            })
          : undefined;

      if (unFrozenAnonIdx !== undefined) {
        const anonWork = this.slots[unFrozenAnonIdx]!;
        const merged = mergeCandidateList(anonWork.candidates, item.candidates);
        const absorbedKeys = mergeProvenanceKeys(
          item.workKey,
          anonWork.mergedFrom,
          anonWork.workKey,
        );
        const upgraded = createAggregatedWork(
          item.workKey,
          merged.candidates,
          resolveDisplayBook,
          undefined,
          absorbedKeys,
        );
        this.slots[unFrozenAnonIdx] = upgraded;
        this.indexByKey.set(anonWork.workKey, unFrozenAnonIdx);
        this.registerSlotAliases(unFrozenAnonIdx, upgraded, identity);
        const remainingAnon = existingAnon.filter((idx) => idx !== unFrozenAnonIdx);
        if (remainingAnon.length > 0) {
          this.anonSlotsByTitleKey.set(identity.titleKey, remainingAnon);
        } else {
          this.anonSlotsByTitleKey.delete(identity.titleKey);
        }
        this.reconcileAnonIntoAuthoredSlot(
          identity.titleKey,
          unFrozenAnonIdx,
          resolveDisplayBook,
          frozenKeys,
        );
        return;
      }
    }

    const dedupedNew = mergeCandidateList([], item.candidates).candidates;
    const work = createAggregatedWork(item.workKey, dedupedNew, resolveDisplayBook);
    const newIdx = this.slots.length;
    this.slots.push(work);
    this.registerSlotAliases(newIdx, work, identity);
    if (identity.isAuthored && identity.titleKey) {
      this.reconcileAnonIntoAuthoredSlot(identity.titleKey, newIdx, resolveDisplayBook, frozenKeys);
    }
  }

  appendBatch(
    incoming: RawCandidateGroupItem[],
    opts?: {
      frozenWorkKeys?: ReadonlySet<string>;
      resolveDisplayBook?: (candidate: SearchCandidate) => Book;
    },
  ): AggregatedSearchWork[] {
    const nonEmptyIncoming = incoming.filter((item) => item.candidates.length > 0);
    if (nonEmptyIncoming.length === 0) {
      return this.cachedWorks;
    }
    const resolveDisplayBook = opts?.resolveDisplayBook ?? this.defaultResolveDisplayBook;
    if (opts?.resolveDisplayBook) {
      this.defaultResolveDisplayBook = opts.resolveDisplayBook;
    }
    const frozenKeys = opts?.frozenWorkKeys;

    const pass1Authored: RawCandidateGroupItem[] = [];
    const pass1Other: RawCandidateGroupItem[] = [];
    const pass2Anon: RawCandidateGroupItem[] = [];

    for (const item of nonEmptyIncoming) {
      if (item.workKey.startsWith('anon:')) {
        pass2Anon.push(item);
      } else if (item.workKey.startsWith('work:')) {
        pass1Authored.push(item);
      } else {
        pass1Other.push(item);
      }
    }

    for (const item of pass1Authored) {
      this.processPass1Item(item, resolveDisplayBook, frozenKeys);
    }
    for (const item of pass1Other) {
      this.processPass1Item(item, resolveDisplayBook, frozenKeys);
    }

    // Pass 2: reconcile authorless (anon:) items against unique authored works by (normTitle, volMarker).
    for (const item of pass2Anon) {
      const identity = extractCandidateIdentity(item.candidates, item);
      let targetIdx = this.findExistingSlot(item, identity);

      if (targetIdx === undefined && identity.titleKey) {
        const authoredSlots = this.pushUniqueList(
          this.authoredSlotsByTitleKey.get(identity.titleKey),
        );
        if (authoredSlots.length === 1) {
          targetIdx = authoredSlots[0];
        }
      }

      if (targetIdx !== undefined) {
        const current = this.slots[targetIdx]!;
        const merged = mergeCandidateList(current.candidates, item.candidates);
        const absorbedKeys = mergeProvenanceKeys(current.workKey, current.mergedFrom, item.workKey);
        if (merged.changed || absorbedKeys.length !== (current.mergedFrom?.length ?? 0)) {
          const updated = createAggregatedWork(
            current.workKey,
            merged.candidates,
            resolveDisplayBook,
            current,
            absorbedKeys,
          );
          this.slots[targetIdx] = updated;
          this.registerSlotAliases(
            targetIdx,
            updated,
            extractCandidateIdentity(updated.candidates, { workKey: updated.workKey }),
          );
        }
        this.indexByKey.set(item.workKey, targetIdx);
        continue;
      }

      const dedupedNew = mergeCandidateList([], item.candidates).candidates;
      const work = createAggregatedWork(item.workKey, dedupedNew, resolveDisplayBook);
      const newIdx = this.slots.length;
      this.slots.push(work);
      this.registerSlotAliases(newIdx, work, identity);
    }

    this.cachedWorks = this.slots.filter((w): w is AggregatedSearchWork => w !== null);
    return this.cachedWorks;
  }
}

/**
 * Merge newly arrived candidates into an ordered list of AggregatedSearchWork items.
 * - Bridges ISBN <-> `work:title::author` across arrival orders so identical works never split.
 * - Performs Pass-2 `reconcileAuthorless` when an authorless (`anon:`) candidate matches a unique
 *   authored work by `(normTitle, volMarker)`, respecting `frozenWorkKeys`.
 * - Preserves existing work slots in place so scrolling never jumps while streaming.
 */
export function mergeCandidatesIntoWorks(
  existingWorks: AggregatedSearchWork[],
  incoming: RawCandidateGroupItem[],
  resolveDisplayBook?: (candidate: SearchCandidate) => Book,
  opts?: { frozenWorkKeys?: ReadonlySet<string> },
): AggregatedSearchWork[] {
  const grouper = new IncrementalWorkGrouper(existingWorks, resolveDisplayBook);
  return grouper.appendBatch(incoming, opts);
}

export function buildCandidateBookSnapshot(candidate: SearchCandidate, fallbackBook?: Book): Book {
  if (candidate.origin === 'primary_library' && candidate.localBook) {
    return candidate.localBook;
  }
  if (candidate.origin === 'primary_server' && candidate.serverBook) {
    const book = serverBookToBook(candidate.serverBook);
    setSearchBookRuntimeData(book, { origin: 'primary_server', candidate });
    return book;
  }
  if (candidate.source) {
    return createExternalBookFromCandidate(candidate, candidate.source, candidate.serverBook);
  }
  if (fallbackBook) return fallbackBook;
  return {
    hash: candidate.hash,
    format: candidate.format,
    title: candidate.title,
    author: candidate.authors.join(', '),
    tags: candidate.tags ?? [],
    createdAt: 0,
    updatedAt: 0,
    metadata: candidate.metadata,
  };
}

export function getBookGroupIdForShelf(shelf?: string): string | undefined {
  return shelf ? md5Fingerprint(shelf) : undefined;
}
