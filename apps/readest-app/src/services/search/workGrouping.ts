import type { BookMetadata } from '@/libs/document';
import type { Book, BookFormat } from '@/types/book';
import type { SearchSource } from '@/types/searchSource';
import {
  isSupportedServerFormat,
  markSyntheticServerBook,
  PRIMARY_SOURCE_ID,
  registerBookSourceMeta,
  serverBookToBook,
  type BookAlternate,
  type ServerBook,
} from '@/services/bookroom/api';
import { isLastNameFirst } from '@/utils/book';
import { md5Fingerprint } from '@/utils/md5';
import {
  setSearchBookRuntimeData,
  type AggregatedSearchWork,
  type SearchBookOrigin,
  type SearchCandidate,
} from './types';

const UNKNOWN_AUTHOR_VALUES = new Set([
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

const candidatePriorityScore = (c: SearchCandidate): number => {
  const tierScore = TIER_RANK[getCandidateTier(c)] * 1000;
  const coverScore = c.hasCover ? 20 : 0;
  const formatScore = FORMAT_PRIORITY[c.format] ?? 0;
  return tierScore + coverScore + formatScore;
};

/**
 * Deterministic 3-tier candidate ordering inside each work:
 * primary_library > primary_server > cached > file > online,
 * preserving relative insertion order within the same tier.
 */
export function sortCandidatesByTier(candidates: SearchCandidate[]): SearchCandidate[] {
  return candidates
    .map((candidate, index) => ({ candidate, index, rank: TIER_RANK[getCandidateTier(candidate)] }))
    .sort((a, b) => (b.rank !== a.rank ? b.rank - a.rank : a.index - b.index))
    .map((entry) => entry.candidate);
}

const FORMAT_PRIORITY: Record<string, number> = {
  EPUB: 6,
  AZW3: 5,
  MOBI: 4,
  AZW: 4,
  FB2: 3,
  FBZ: 3,
  PDF: 2,
  TXT: 1,
  MD: 1,
  HTML: 1,
  CBZ: 1,
};

const HEX_HASH_RE = /^[0-9a-f]{32,64}$/i;

const normalizeNfkc = (value: string): string =>
  value.normalize('NFKC').trim().replace(/\s+/g, ' ');

/**
 * Extract volume/book/part markers so distinct volumes (e.g. "第2卷", "Vol. 2",
 * "下册") are never merged into the same workKey.
 * Uses only standard regexes without JS lookbehind assertions.
 */
export const extractVolumeMarker = (title: string, seriesIndex?: number): string => {
  const nfkc = normalizeNfkc(title);
  const markers: string[] = [];

  const cjkMatch = nfkc.match(/第\s*([0-9一二三四五六七八九十百千万两]+)\s*[部卷册集回季]/u);
  if (cjkMatch?.[0]) {
    markers.push(cjkMatch[0].replace(/\s+/g, ''));
  }

  const enMatch = nfkc.match(/\b(?:vol\.?|volume|book|part|pt\.?)\s*([0-9]+|[ivxlcdm]+)\b/i);
  if (enMatch?.[1]) {
    markers.push(`vol:${enMatch[1].toLowerCase()}`);
  }

  const splitMatch = nfkc.match(/(?:[（(]([上中下全])[）)]|\s([上中下全])[册部卷]?$)/u);
  const splitToken = splitMatch?.[1] ?? splitMatch?.[2];
  if (splitToken) {
    markers.push(`part:${splitToken}`);
  }

  if (typeof seriesIndex === 'number' && Number.isFinite(seriesIndex)) {
    markers.push(`idx:${seriesIndex}`);
  }

  return markers.join('|');
};

export const normalizeWorkTitle = (title: string): string => {
  const nfkc = normalizeNfkc(title).toLowerCase();
  // Strip outer quotes/brackets and collapse punctuation spacing while preserving digits and volume words.
  return nfkc
    .replace(/[《》「」『』【】[\]()（）:：\-—_.,·!！?？'"“”‘’]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
};

export const normalizeSingleAuthor = (rawAuthor: string, language?: string): string => {
  const trimmed = normalizeNfkc(rawAuthor);
  if (!trimmed) return '';
  if (UNKNOWN_AUTHOR_VALUES.has(trimmed.toLowerCase())) return '';

  let normalized = trimmed;
  if (isLastNameFirst(trimmed, language)) {
    const commaIdx = trimmed.indexOf(',');
    if (commaIdx > 0) {
      const last = trimmed.slice(0, commaIdx).trim();
      const given = trimmed.slice(commaIdx + 1).trim();
      if (last && given) {
        normalized = `${given} ${last}`;
      }
    }
  }

  const lower = normalized.replace(/[.,·]/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
  return UNKNOWN_AUTHOR_VALUES.has(lower) ? '' : lower;
};

export const normalizeAuthorsForWorkKey = (authors: string[], language?: string): string => {
  const parts: string[] = [];
  for (const raw of authors) {
    // Split multi-author strings separated by ';', '、', or '&' (not bare ',' which can be "Last, First")
    const segments = raw.split(/[;；、&/]+/);
    for (const seg of segments) {
      const norm = normalizeSingleAuthor(seg, language);
      if (norm && !parts.includes(norm)) {
        parts.push(norm);
      }
    }
  }
  return parts.sort().join('|');
};

export const normalizeIsbn = (isbn?: string): string => {
  if (!isbn) return '';
  const cleaned = isbn.replace(/[^0-9Xx]/g, '').toUpperCase();
  return cleaned.length === 10 || cleaned.length === 13 ? cleaned : '';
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
 * Compute a grouping key for cross-source deduplication.
 * - Unknown/empty/anonymous authors MUST NOT merge across sources by title alone:
 *   only same ISBN or same real hex hash may merge them.
 * - Volume markers & seriesIndex are preserved so different volumes never merge.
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
    const scopedId = `${input.topSourceId ?? 'local'}:${hash || normalizeWorkTitle(input.title)}`;
    return volMarker ? `anon:${scopedId}|${volMarker}` : `anon:${scopedId}`;
  }

  const normTitle = normalizeWorkTitle(input.title);
  if (!normTitle) {
    const scopedId = `${input.topSourceId ?? 'local'}:${hash}`;
    return `id:${scopedId}`;
  }

  return volMarker
    ? `work:${normTitle}::${normAuthors}::${volMarker}`
    : `work:${normTitle}::${normAuthors}`;
}

const pickPrimaryCandidate = (candidates: SearchCandidate[]): SearchCandidate => {
  let best = candidates[0]!;
  let bestScore = candidatePriorityScore(best);
  for (let i = 1; i < candidates.length; i++) {
    const next = candidates[i]!;
    const nextScore = candidatePriorityScore(next);
    if (nextScore > bestScore) {
      best = next;
      bestScore = nextScore;
    }
  }
  return best;
};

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

  // Give each external candidate a stable hash string for UI/BookItem usage,
  // while keeping origin='external' and sourceId isolated in WeakMaps.
  const bookHash = candidate.hash || candidate.bookId;
  const book: Book = {
    hash: bookHash,
    format: candidate.format,
    title: candidate.title,
    author,
    tags: candidate.tags ?? serverBook?.tags ?? [],
    coverHash: null,
    createdAt: Number.isFinite(addedAtMs) ? addedAtMs : 0,
    updatedAt: Number.isFinite(updatedAtMs) ? updatedAtMs : 0,
    metadata,
  };
  if (serverBook?.pageCount != null) book.pageCount = serverBook.pageCount;

  markSyntheticServerBook(book);
  registerBookSourceMeta(book, {
    sourceId: source.id,
    hasCover: candidate.hasCover,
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
  alt: BookAlternate,
  opts: {
    topSourceId: string;
    topSourceName: string;
    origin: SearchBookOrigin;
    fallbackBookId: string;
    fallbackTitle: string;
    fallbackAuthors: string[];
    fallbackHasCover: boolean;
    source?: SearchSource;
    serverBook?: ServerBook;
  },
): SearchCandidate | null {
  const rawFormat = (alt.format ?? opts.serverBook?.format ?? '').toUpperCase();
  if (!isSupportedServerFormat(rawFormat)) return null;
  const format = rawFormat as BookFormat;
  const bookId = alt.id || alt.hash || opts.fallbackBookId;
  const hash = alt.hash || alt.id || opts.fallbackBookId;
  const subSourceId = alt.sourceId || undefined;
  const subSourceName = alt.sourceName || undefined;
  const upstreamSourceName =
    (alt as { upstreamSourceName?: string }).upstreamSourceName || subSourceName;
  const hasCover = Boolean(alt.coverPath || opts.fallbackHasCover);
  const title = alt.title || opts.fallbackTitle;
  const authors = alt.authors?.length ? alt.authors : opts.fallbackAuthors;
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
    detailUrl: alt.detailUrl,
    hasCover,
    directDownload: alt.directDownload,
    tier: alt.tier,
    cached: alt.cached,
    sourceKind: alt.sourceKind,
    quota: alt.quota,
    availableFormats: alt.availableFormats,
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
  item: ServerBook,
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

  let primaryFilePath = item.filePath;
  let primaryCoverPath = item.coverPath;
  let primaryDetailUrl = item.detailUrl;
  let primaryDirectDownload: boolean | undefined;

  const normFormat = (item.format ?? '').toUpperCase();
  if (isSupportedServerFormat(normFormat)) {
    const subSourceId = item.source?.id;
    const subSourceName = item.source?.name;
    const upstreamSourceName =
      (item.source as { upstreamSourceName?: string } | undefined)?.upstreamSourceName ||
      subSourceName;
    const matchingAlt = Array.isArray(item.alternates)
      ? item.alternates.find(
          (alt) =>
            (alt.sourceId || undefined) === subSourceId &&
            (alt.format ?? normFormat).toUpperCase() === normFormat,
        )
      : undefined;
    primaryFilePath = primaryFilePath ?? matchingAlt?.filePath;
    primaryCoverPath =
      primaryCoverPath ??
      matchingAlt?.coverPath ??
      item.alternates?.find((alt) => Boolean(alt.coverPath))?.coverPath;
    primaryDetailUrl = primaryDetailUrl ?? matchingAlt?.detailUrl;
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
      filePath: primaryFilePath,
      coverPath: primaryCoverPath,
      detailUrl: primaryDetailUrl,
      hasCover: Boolean(item.hasCover || primaryCoverPath),
      directDownload: primaryDirectDownload,
      tier: item.tier,
      cached: item.cached,
      sourceKind: item.sourceKind,
      quota: item.quota,
      availableFormats: item.availableFormats,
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

  if (Array.isArray(item.alternates)) {
    const primarySubSourceId = item.source?.id;
    for (const alt of item.alternates) {
      const altFormat = (alt.format ?? normFormat).toUpperCase();
      if (
        isSupportedServerFormat(normFormat) &&
        (alt.sourceId || undefined) === primarySubSourceId &&
        altFormat === normFormat &&
        alt.filePath === primaryFilePath &&
        alt.detailUrl === primaryDetailUrl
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
  // Defensive fallback if source object was omitted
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
    detailUrl: existing.detailUrl ?? incoming.detailUrl,
    hasCover: existing.hasCover || incoming.hasCover,
    directDownload: existing.directDownload ?? incoming.directDownload,
    tier: incoming.tier ?? existing.tier,
    cached: incoming.cached ?? existing.cached,
    sourceKind: incoming.sourceKind ?? existing.sourceKind,
    quota: mergedQuota,
    availableFormats: mergedFormats,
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

/**
 * Merge newly arrived candidates into an ordered list of AggregatedSearchWork items.
 * Preserves existing work order (in-place updates) so lists never jump while streaming.
 */
export function mergeCandidatesIntoWorks(
  existingWorks: AggregatedSearchWork[],
  incoming: RawCandidateGroupItem[],
  resolveDisplayBook?: (candidate: SearchCandidate) => Book,
): AggregatedSearchWork[] {
  const nextWorks = existingWorks.slice();
  const indexByKey = new Map<string, number>();
  for (let i = 0; i < nextWorks.length; i++) {
    indexByKey.set(nextWorks[i]!.workKey, i);
  }

  for (const item of incoming) {
    if (item.candidates.length === 0) continue;
    const existingIdx = indexByKey.get(item.workKey);
    if (existingIdx === undefined) {
      const candidates = sortCandidatesByTier([...item.candidates]);
      const primaryCandidate = pickPrimaryCandidate(candidates);
      const baseDisplayBook = resolveDisplayBook
        ? resolveDisplayBook(primaryCandidate)
        : buildDisplayBook(primaryCandidate);
      const displayBook =
        primaryCandidate.origin === 'primary_library'
          ? baseDisplayBook
          : enrichSyntheticDisplayBook(baseDisplayBook, candidates).book;
      const formats = [...new Set(candidates.map((c) => c.format))];
      const topSourceIds = [...new Set(candidates.map((c) => c.topSourceId))];
      const inPrimaryLibrary = candidates.some((c) => c.origin === 'primary_library');
      const work: AggregatedSearchWork = {
        workKey: item.workKey,
        displayBook,
        origin: primaryCandidate.origin,
        primaryCandidate,
        candidates,
        formats,
        topSourceIds,
        sourceCount: candidates.length,
        inPrimaryLibrary,
      };
      if (primaryCandidate.origin !== 'primary_library' && displayBook !== baseDisplayBook) {
        if (primaryCandidate.origin === 'primary_server') {
          markSyntheticServerBook(displayBook);
          registerBookSourceMeta(displayBook, {
            sourceId: PRIMARY_SOURCE_ID,
            hasCover: primaryCandidate.hasCover,
            size: primaryCandidate.size ?? null,
          });
        } else if (primaryCandidate.source) {
          markSyntheticServerBook(displayBook);
          registerBookSourceMeta(displayBook, {
            sourceId: primaryCandidate.source.id,
            hasCover: primaryCandidate.hasCover,
            size: primaryCandidate.size ?? null,
          });
        }
      }
      setSearchBookRuntimeData(displayBook, {
        origin: work.origin,
        work,
        candidate: primaryCandidate,
        externalCoverRef:
          primaryCandidate.origin === 'external' &&
          primaryCandidate.hasCover &&
          primaryCandidate.source
            ? {
                source: primaryCandidate.source,
                bookId: primaryCandidate.bookId,
                cacheKeyId: displayBook.hash,
                coverPath: primaryCandidate.coverPath,
              }
            : undefined,
      });
      indexByKey.set(item.workKey, nextWorks.length);
      nextWorks.push(work);
    } else {
      const current = nextWorks[existingIdx]!;
      const mergedCandidates = [...current.candidates];
      const idxByCandidateId = new Map<string, number>();
      for (let i = 0; i < mergedCandidates.length; i++) {
        idxByCandidateId.set(mergedCandidates[i]!.candidateId, i);
      }

      let changed = false;
      for (const c of item.candidates) {
        const idx = idxByCandidateId.get(c.candidateId);
        if (idx === undefined) {
          idxByCandidateId.set(c.candidateId, mergedCandidates.length);
          mergedCandidates.push(c);
          changed = true;
        } else {
          const enriched = enrichCandidateRecord(mergedCandidates[idx]!, c);
          if (enriched !== mergedCandidates[idx]) {
            mergedCandidates[idx] = enriched;
            changed = true;
          }
        }
      }
      if (!changed) continue;

      const sortedCandidates = sortCandidatesByTier(mergedCandidates);
      const primaryCandidate = pickPrimaryCandidate(sortedCandidates);
      const shouldReplaceDisplay =
        primaryCandidate.candidateId !== current.primaryCandidate.candidateId ||
        (primaryCandidate.origin === 'primary_library' &&
          primaryCandidate.localBook !== current.displayBook);
      const baseDisplayBook = shouldReplaceDisplay
        ? resolveDisplayBook
          ? resolveDisplayBook(primaryCandidate)
          : buildDisplayBook(primaryCandidate)
        : current.displayBook;
      const enrichedDisplay =
        primaryCandidate.origin === 'primary_library'
          ? { book: baseDisplayBook, changed: false }
          : enrichSyntheticDisplayBook(baseDisplayBook, sortedCandidates);
      const displayBook = enrichedDisplay.book;

      const updated: AggregatedSearchWork = {
        workKey: current.workKey,
        displayBook,
        origin: primaryCandidate.origin,
        primaryCandidate,
        candidates: sortedCandidates,
        formats: [...new Set(sortedCandidates.map((c) => c.format))],
        topSourceIds: [...new Set(sortedCandidates.map((c) => c.topSourceId))],
        sourceCount: sortedCandidates.length,
        inPrimaryLibrary: sortedCandidates.some((c) => c.origin === 'primary_library'),
      };
      if (primaryCandidate.origin !== 'primary_library' && enrichedDisplay.changed) {
        markSyntheticServerBook(displayBook);
        registerBookSourceMeta(displayBook, {
          sourceId:
            primaryCandidate.origin === 'primary_server'
              ? PRIMARY_SOURCE_ID
              : primaryCandidate.topSourceId,
          hasCover: primaryCandidate.hasCover,
          size: primaryCandidate.size ?? null,
        });
      }
      setSearchBookRuntimeData(displayBook, {
        origin: updated.origin,
        work: updated,
        candidate: primaryCandidate,
        externalCoverRef:
          primaryCandidate.origin === 'external' &&
          primaryCandidate.hasCover &&
          primaryCandidate.source
            ? {
                source: primaryCandidate.source,
                bookId: primaryCandidate.bookId,
                cacheKeyId: displayBook.hash,
                coverPath: primaryCandidate.coverPath,
              }
            : undefined,
      });
      nextWorks[existingIdx] = updated;
    }
  }

  return nextWorks;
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
