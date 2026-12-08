import type { BookMetadata } from '@/libs/document';
import type { Book, BookFormat } from '@/types/book';
import type { SearchSource } from '@/types/searchSource';
import type { components } from '@/services/bookroom/contract.gen';
import {
  isSyntheticServerBook,
  PRIMARY_SOURCE_ID,
  type BookAlternate,
  type BookAlternateQuota,
  type ServerBook,
} from '@/services/bookroom/api';

export type ContractBook = components['schemas']['Book'];
export type ContractBookAlternate = components['schemas']['BookAlternate'];

export type SearchServerBook = ServerBook &
  Partial<
    Pick<
      ContractBook,
      | 'workId'
      | 'workKey'
      | 'detailPath'
      | 'matchTier'
      | 'uniqueSources'
      | 'score'
      | 'files'
      | 'verifiedPartialMd5'
    >
  > & { detailUrl?: string };

export type SearchBookAlternate = BookAlternate &
  Partial<
    Pick<ContractBookAlternate, 'detailPath' | 'hasCover' | 'score' | 'verifiedPartialMd5'>
  > & {
    detailUrl?: string;
    upstreamSourceName?: string;
  };

export type SearchBookOrigin = 'primary_library' | 'primary_server' | 'external';

export type ProviderSearchStatus = 'pending' | 'streaming' | 'done' | 'stopped' | 'error';

export interface SearchStreamWarning {
  sourceId: string;
  sourceName: string;
  provider?: string;
  providerName?: string;
  code: string;
  message: string;
}

export interface SearchStreamProgress {
  active: boolean;
  sourcesDone: number;
  sourcesTotal: number;
  warnings: SearchStreamWarning[];
}

export interface ProviderStatusEntry {
  sourceId: string;
  sourceName: string;
  isPrimary: boolean;
  status: ProviderSearchStatus;
  count: number;
  total?: number;
  nextCursor?: string;
  truncated?: boolean;
  error?: string;
  subSourcesDone?: number;
  subSourcesTotal?: number;
}

export interface SearchCandidate {
  candidateId: string;
  origin: SearchBookOrigin;
  topSourceId: string;
  topSourceName: string;
  subSourceId?: string;
  subSourceName?: string;
  upstreamSourceName?: string;
  bookId: string;
  hash: string;
  format: BookFormat;
  size?: number;
  title: string;
  authors: string[];
  quality?: string;
  filePath?: string;
  coverPath?: string;
  detailPath?: string;
  detailUrl?: string;
  hasCover: boolean;
  coverHash?: string | null;
  directDownload?: boolean;
  tier?: 'cached' | 'file' | 'online';
  cached?: boolean;
  sourceKind?: 'text' | 'manga' | 'file' | 'catalog';
  quota?: BookAlternateQuota;
  availableFormats?: string[];
  score?: number;
  chapterCount?: number;
  latestChapter?: string;
  wordCount?: number;
  verifiedPartialMd5?: string;
  formatOverride?: 'txt' | 'epub';
  serverBook?: SearchServerBook;
  localBook?: Book;
  metadata?: BookMetadata;
  tags?: string[];
  source?: SearchSource;
}

export interface AggregatedSearchWork {
  workKey: string;
  mergedFrom?: string[];
  displayBook: Book;
  origin: SearchBookOrigin;
  primaryCandidate: SearchCandidate;
  candidates: SearchCandidate[];
  formats: BookFormat[];
  topSourceIds: string[];
  sourceCount: number;
  uniqueProviderCount?: number;
  inPrimaryLibrary: boolean;
}

export interface ExternalCoverRef {
  source: SearchSource;
  bookId: string;
  cacheKeyId: string;
  coverPath?: string;
}

export interface SearchProviderPage {
  items: ServerBook[];
  total?: number;
  truncated: boolean;
  nextCursor?: string;
}

export interface SearchSourceProvider {
  readonly id: string;
  readonly name: string;
  readonly isPrimary: boolean;
  readonly source?: SearchSource;
  search(
    query: string,
    opts: {
      signal?: AbortSignal;
      cursor?: string;
      pageSize?: number;
      maxResults?: number;
      precision?: boolean;
      onPage?: (page: SearchProviderPage) => void;
      onStart?: (info: { sourcesTotal?: number }) => void;
      onProgress?: (info: { sourcesDone?: number; sourcesTotal?: number }) => void;
      onWarning?: (warning: {
        provider?: string;
        providerName?: string;
        code: string;
        message: string;
        sourcesDone?: number;
        sourcesTotal?: number;
      }) => void;
    },
  ): Promise<SearchProviderPage | null>;
  fetchBookSources?(bookId: string, signal?: AbortSignal): Promise<BookAlternate[]>;
}

const bookOriginMap = new WeakMap<Book, SearchBookOrigin>();
const bookWorkMap = new WeakMap<Book, AggregatedSearchWork>();
const bookCandidateMap = new WeakMap<Book, SearchCandidate>();
const bookExternalCoverRefMap = new WeakMap<Book, ExternalCoverRef>();

export function setSearchBookRuntimeData(
  book: Book,
  data: {
    origin: SearchBookOrigin;
    work?: AggregatedSearchWork;
    candidate?: SearchCandidate;
    externalCoverRef?: ExternalCoverRef;
  },
): void {
  bookOriginMap.set(book, data.origin);
  if (data.work) bookWorkMap.set(book, data.work);
  if (data.candidate) bookCandidateMap.set(book, data.candidate);
  if (data.externalCoverRef) bookExternalCoverRefMap.set(book, data.externalCoverRef);
}

export function getSearchBookOrigin(book: Book): SearchBookOrigin {
  const mapped = bookOriginMap.get(book);
  if (mapped) return mapped;
  if (isSyntheticServerBook(book)) return 'primary_server';
  return 'primary_library';
}

export function isExternalSearchBook(book: Book): boolean {
  return getSearchBookOrigin(book) === 'external';
}

export function getBookAggregatedWork(book: Book): AggregatedSearchWork | undefined {
  return bookWorkMap.get(book);
}

export function getBookSearchCandidate(book: Book): SearchCandidate | undefined {
  return bookCandidateMap.get(book);
}

export function getBookExternalCoverRef(book: Book): ExternalCoverRef | undefined {
  return bookExternalCoverRefMap.get(book);
}

export function getCandidateDisplaySourceLabel(candidate: SearchCandidate): string {
  const upstream = candidate.upstreamSourceName || candidate.subSourceName;
  if (upstream && upstream !== candidate.topSourceName) {
    return `${candidate.topSourceName} · ${upstream}`;
  }
  return candidate.topSourceName;
}

export { PRIMARY_SOURCE_ID };
