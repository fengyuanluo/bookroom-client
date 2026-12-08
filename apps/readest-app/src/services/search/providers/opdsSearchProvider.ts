import { getFeed, getPublication } from 'foliate-js/opds.js';
import { md5 } from 'js-md5';
import { createBasicAuth, fetchWithAuth, upstreamAuthHeader } from '@/app/opds/utils/opdsReq';
import {
  looksLikeXMLContent,
  parseMediaType,
  parseOPDSXML,
  resolveURL,
} from '@/app/opds/utils/opdsUtils';
import { isAbortError } from '@/services/bookroom/externalTransport';
import { getSession } from '@/services/bookroom/session';
import { isWebAppPlatform } from '@/services/environment';
import { getOPDSCoverHref } from '@/services/opds/cover';
import { isAudioLink } from '@/services/opds/formats';
import { getOPDSBookMetadata } from '@/services/opds/metadata';
import {
  expandPopularCatalogSearchUrl,
  getPopularCatalogCredentials,
  POPULAR_CATALOG_DEFINITIONS,
  POPULAR_OPDS_SOURCE_ID,
  type PopularCatalogDefinition,
} from '@/services/opds/popularCatalogs';
import type {
  SearchBookAlternate,
  SearchProviderPage,
  SearchServerBook,
  SearchSourceProvider,
} from '@/services/search/types';
import { toSimplifiedCJK } from '@/services/search/cjkNormalize';
import { MatchBucket, scoreWorkRelevanceDetail } from '@/services/search/relevance';
import type { BookFormat } from '@/types/book';
import {
  REL,
  type OPDSAcquisitionLink,
  type OPDSBaseLink,
  type OPDSCatalog,
  type OPDSFeed,
  type OPDSIndirectAcquisition,
  type OPDSPublication,
} from '@/types/opds';
import type { SearchSource } from '@/types/searchSource';
import { formatContributorName } from '@/app/opds/utils/opdsUtils';

const DEFAULT_CATALOG_TIMEOUT_MS = 10_000;
const OPDS_CURSOR_PREFIX = 'opds1:';
const MAX_VISITED_CURSOR_URLS = 50;

export const POPULAR_OPDS_VIRTUAL_SOURCE: SearchSource = {
  id: POPULAR_OPDS_SOURCE_ID,
  name: 'Online Catalogs',
  url: 'https://opds.readest.local',
  enabled: true,
  anonymous: true,
};

const FORMAT_RANK: Record<string, number> = {
  EPUB: 0,
  AZW3: 1,
  MOBI: 2,
  AZW: 3,
  FB2: 4,
  FBZ: 5,
  PDF: 6,
  CBZ: 7,
  TXT: 8,
  MD: 9,
  HTML: 10,
};

const SUPPORTED_OPDS_MIME_TO_FORMAT: ReadonlyArray<{
  match: (m: string) => boolean;
  format: BookFormat;
}> = [
  { match: (m) => m === 'application/epub+zip', format: 'EPUB' },
  {
    match: (m) => m === 'application/x-mobi8-ebook' || m === 'application/vnd.amazon.mobi8-ebook',
    format: 'AZW3',
  },
  { match: (m) => m === 'application/x-mobipocket-ebook', format: 'MOBI' },
  { match: (m) => m === 'application/vnd.amazon.ebook', format: 'AZW' },
  {
    match: (m) => m === 'application/x-fictionbook+xml' || m === 'application/x-fb2',
    format: 'FB2',
  },
  { match: (m) => m === 'application/x-zip-compressed-fb2', format: 'FBZ' },
  { match: (m) => m === 'application/pdf', format: 'PDF' },
  {
    match: (m) => m === 'application/vnd.comicbook+zip' || m === 'application/x-cbz',
    format: 'CBZ',
  },
  { match: (m) => m === 'text/plain', format: 'TXT' },
  { match: (m) => m === 'text/markdown' || m === 'text/x-markdown', format: 'MD' },
];

const detectIndirectAcquisitionFormat = (items?: OPDSIndirectAcquisition[]): BookFormat | null => {
  if (!items || items.length === 0) return null;
  for (const ia of items) {
    const direct = detectOpdsAcquisitionFormat({ type: ia.type });
    if (direct) return direct;
    const nested = detectIndirectAcquisitionFormat(ia.child);
    if (nested) return nested;
  }
  return null;
};

export function detectOpdsAcquisitionFormat(link: {
  href?: string;
  type?: string;
  title?: string;
  properties?: { indirectAcquisition?: OPDSIndirectAcquisition[] };
}): BookFormat | null {
  const mediaType = parseMediaType(link.type)?.mediaType ?? '';
  if (mediaType && mediaType !== 'application/octet-stream' && mediaType !== 'application/zip') {
    for (const rule of SUPPORTED_OPDS_MIME_TO_FORMAT) {
      if (rule.match(mediaType)) return rule.format;
    }
  }

  const indirectFmt = detectIndirectAcquisitionFormat(link.properties?.indirectAcquisition);
  if (indirectFmt) return indirectFmt;

  const hrefLower = (link.href ?? '').toLowerCase();
  const pathOnly = hrefLower.split(/[?#]/)[0] ?? '';
  const titleLower = (link.title ?? '').toLowerCase();

  if (/\.epub3?(?:$|\.)/i.test(pathOnly) || /\bepub\s*3?\b/.test(titleLower)) return 'EPUB';
  if (/\.fb2\.zip$/i.test(pathOnly) || /\.fbz$/i.test(pathOnly) || /\bfbz\b/.test(titleLower)) {
    return 'FBZ';
  }
  if (/\.fb2(?:$|\.)/i.test(pathOnly) || /\bfb2\b/.test(titleLower)) return 'FB2';
  if (
    /\.azw3(?:$|\.)/i.test(pathOnly) ||
    /\.kf8/i.test(pathOnly) ||
    /\bazw3\b|\bkf8\b/.test(titleLower)
  ) {
    return 'AZW3';
  }
  if (
    /\.mobi(?:$|\.)/i.test(pathOnly) ||
    /\.kindle/i.test(pathOnly) ||
    /\bmobi\b|\bkindle\b/.test(titleLower)
  ) {
    return 'MOBI';
  }
  if (/\.azw(?:$|\.)/i.test(pathOnly) || /\bazw\b/.test(titleLower)) return 'AZW';
  if (/\.pdf(?:$|\.)/i.test(pathOnly) || /\bpdf\b/.test(titleLower)) return 'PDF';
  if (/\.cbz(?:$|\.)/i.test(pathOnly) || /\bcbz\b/.test(titleLower)) return 'CBZ';
  if (/\.txt(?:\.utf-?8)?$/i.test(pathOnly) || /\bplain\s*text\b|\btxt\b/.test(titleLower)) {
    return 'TXT';
  }

  if (/[?&]format=(epub|pdf|mobi|azw3|azw|fb2|fbz|cbz|txt)\b/i.test(hrefLower)) {
    const m = hrefLower.match(/[?&]format=(epub|pdf|mobi|azw3|azw|fb2|fbz|cbz|txt)\b/i);
    if (m?.[1]) return m[1].toUpperCase() as BookFormat;
  }

  return null;
}

const getLinkRels = (rel?: string | string[]): string[] => {
  if (!rel) return [];
  return Array.isArray(rel)
    ? rel.flatMap((r) => r.split(/\s+/)).filter(Boolean)
    : rel.split(/\s+/).filter(Boolean);
};

const isAcquisitionRel = (rel?: string | string[]): boolean =>
  getLinkRels(rel).some((r) => r.startsWith(REL.ACQ));

const isSubsectionOrNavRel = (rel?: string | string[]): boolean =>
  getLinkRels(rel).some((r) => r === 'subsection' || r === 'http://opds-spec.org/sort/new');

const isHtmlMediaType = (rawType?: string): boolean => {
  const mediaType = parseMediaType(rawType)?.mediaType ?? '';
  return mediaType === 'text/html' || mediaType === 'application/xhtml+xml';
};

const isIndirectAcquisitionLink = (link: OPDSAcquisitionLink): boolean =>
  Boolean(link.properties?.indirectAcquisition?.length) || isHtmlMediaType(link.type);

const isDetailLink = (link: OPDSBaseLink): boolean => {
  if (!link.href) return false;
  const rels = getLinkRels(link.rel);
  const parsed = parseMediaType(link.type);
  const mediaType = parsed?.mediaType ?? '';

  if (mediaType === 'application/opds-publication+json') return true;
  if (mediaType === 'application/atom+xml' && parsed?.parameters['type'] === 'entry') {
    return true;
  }
  if (
    rels.includes('self') &&
    mediaType === 'application/atom+xml' &&
    parsed?.parameters['kind'] !== 'navigation'
  ) {
    return true;
  }
  if (
    (rels.includes('alternate') ||
      isAcquisitionRel(link.rel) ||
      (!isSubsectionOrNavRel(link.rel) && rels.length === 0)) &&
    (mediaType === 'text/html' || mediaType === 'application/xhtml+xml')
  ) {
    return true;
  }
  return false;
};

const extractLocalizedText = (raw: unknown): string => {
  if (typeof raw === 'string') return raw;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const map = raw as Record<string, unknown>;
    const en = map['en'];
    if (typeof en === 'string' && en.trim()) return en;
    for (const val of Object.values(map)) {
      if (typeof val === 'string' && val.trim()) return val;
    }
  }
  return '';
};

const cleanTitle = (raw?: unknown): string => {
  const text = extractLocalizedText(raw);
  if (!text) return '';
  return text.replace(/\s+/g, ' ').trim();
};

const extractCleanXmlEntryTitle = (entryEl: Element, fallbackTitle?: unknown): string => {
  const titleEl = Array.from(entryEl.children).find((el) => el.localName === 'title');
  if (!titleEl) return cleanTitle(fallbackTitle);
  const type = (titleEl.getAttribute('type') ?? 'text').toLowerCase();
  const raw = titleEl.textContent ?? '';
  if (type === 'html' && /<[a-z]/i.test(raw) && typeof DOMParser !== 'undefined') {
    const htmlDoc = new DOMParser().parseFromString(raw, 'text/html');
    return cleanTitle(htmlDoc.body?.textContent ?? raw);
  }
  return cleanTitle(raw || fallbackTitle);
};

export function resolveResponseBaseUrl(res: Pick<Response, 'url'>, requestUrl: string): string {
  const raw = res.url?.trim();
  if (!raw) return requestUrl;
  try {
    const parsed = new URL(raw, requestUrl);
    if (parsed.pathname.includes('/opds/proxy')) {
      const upstream = parsed.searchParams.get('url');
      if (upstream) return upstream;
    }
    return parsed.href;
  } catch {
    return requestUrl;
  }
}

const getNextLinkFromFeedLinks = (
  links: OPDSBaseLink[] | undefined,
  baseURL: string,
): string | undefined => {
  const next = links?.find((link) => getLinkRels(link.rel).includes('next') && link.href);
  if (!next?.href) return undefined;
  const resolved = resolveURL(next.href, baseURL);
  return resolved && resolved !== baseURL ? resolved : undefined;
};

const extractAuthors = (pub: OPDSPublication): string[] => {
  const raw = pub.metadata?.author;
  if (!raw) return [];
  const list = Array.isArray(raw) ? raw : [raw];
  const out: string[] = [];
  for (const person of list) {
    const name = typeof person === 'string' ? person : person?.name;
    const cleaned = name ? formatContributorName(name).replace(/\s+/g, ' ').trim() : '';
    if (cleaned && !out.includes(cleaned)) out.push(cleaned);
  }
  return out;
};

const extractSubjects = (pub: OPDSPublication): string[] => {
  const raw = pub.metadata?.subject;
  if (!raw) return [];
  const list = Array.isArray(raw) ? raw : [raw];
  const out: string[] = [];
  for (const s of list) {
    const name = typeof s === 'string' ? s : s?.name || s?.code;
    const cleaned = name?.trim();
    if (cleaned && !out.includes(cleaned)) out.push(cleaned);
  }
  return out;
};

const extractPublisher = (pub: OPDSPublication): string | undefined => {
  const raw = pub.metadata?.publisher;
  if (!raw) return undefined;
  if (typeof raw === 'string') return raw.trim() || undefined;
  if (Array.isArray(raw)) {
    const joined = raw
      .map((p) => (typeof p === 'string' ? p : (p?.name ?? '')).trim())
      .filter(Boolean)
      .join(', ');
    return joined || undefined;
  }
  return raw.name?.trim() || undefined;
};

const publicationToServerBook = (
  pub: OPDSPublication,
  baseURL: string,
  catalog: Pick<PopularCatalogDefinition, 'id' | 'name'>,
  overrideTitle?: string,
): SearchServerBook | null => {
  const links = pub.links ?? [];

  // Collect usable direct acquisition links (excluding audio & indirect-only unless no direct exists)
  const rawAcqLinks = links.filter(
    (link): link is OPDSAcquisitionLink & { href: string } =>
      Boolean(link.href) && isAcquisitionRel(link.rel) && !isAudioLink(link),
  );
  const directAcqLinks = rawAcqLinks.filter((l) => !isIndirectAcquisitionLink(l));
  const candidateAcqLinks = directAcqLinks.length > 0 ? directAcqLinks : rawAcqLinks;

  const parsedAcqs: Array<{
    link: OPDSAcquisitionLink & { href: string };
    format: BookFormat;
    url: string;
    rank: number;
    directDownload: boolean;
  }> = [];

  for (const link of candidateAcqLinks) {
    const fmt = detectOpdsAcquisitionFormat(link);
    if (!fmt) continue;
    const resolvedUrl = resolveURL(link.href, baseURL);
    if (!resolvedUrl) continue;
    const isNoImages = /noimages/i.test(resolvedUrl) || /no images/i.test(link.title ?? '');
    const isEpub3 = /epub3/i.test(resolvedUrl) || /epub\s*3/i.test(link.title ?? '');
    const directDownload = !isIndirectAcquisitionLink(link);
    const baseRank = (FORMAT_RANK[fmt] ?? 99) * 10;
    const rank = baseRank + (isNoImages ? 2 : isEpub3 ? -1 : 0) + (directDownload ? 0 : 1000);
    parsedAcqs.push({ link, format: fmt, url: resolvedUrl, rank, directDownload });
  }

  parsedAcqs.sort((a, b) => a.rank - b.rank);

  // Check for detail/entry link (e.g. ManyBooks entries without direct acquisition links)
  const detailLink = links.find(isDetailLink);
  const resolvedDetailUrl = detailLink?.href ? resolveURL(detailLink.href, baseURL) : undefined;

  // Skip pure navigation entries (no usable acquisition link AND no detail link)
  if (parsedAcqs.length === 0 && !resolvedDetailUrl) {
    return null;
  }

  const title = cleanTitle(overrideTitle ?? pub.metadata?.title);
  if (!title) return null;

  const rawCoverHref = getOPDSCoverHref(pub);
  const resolvedCoverUrl = rawCoverHref ? resolveURL(rawCoverHref, baseURL) : undefined;
  const authors = extractAuthors(pub);
  const normalizedSubtitle = cleanTitle(pub.metadata?.subtitle) || undefined;
  const opdsMeta = getOPDSBookMetadata({
    ...pub,
    metadata: {
      ...pub.metadata,
      title,
      subtitle: normalizedSubtitle,
      published: typeof pub.metadata?.published === 'string' ? pub.metadata.published : undefined,
      identifier:
        typeof pub.metadata?.identifier === 'string' ? pub.metadata.identifier : undefined,
    },
  });
  const tags = extractSubjects(pub);
  const publisher = extractPublisher(pub);
  const language = Array.isArray(pub.metadata?.language)
    ? pub.metadata.language[0]
    : pub.metadata?.language;
  const identifier =
    typeof pub.metadata?.identifier === 'string' ? pub.metadata.identifier.trim() : undefined;
  const isbn =
    identifier && /^(?:97[89])?[0-9-]{9,17}[0-9Xx]$/.test(identifier) ? identifier : undefined;

  const seed =
    (typeof pub.metadata?.id === 'string' ? pub.metadata.id.trim() : '') ||
    parsedAcqs[0]?.url ||
    resolvedDetailUrl ||
    `${title}:${authors.join(',')}`;
  const hash = `opds:${catalog.id}:${md5(seed)}`;
  const nowIso = pub.metadata?.updated || new Date().toISOString();

  if (parsedAcqs.length > 0) {
    const primary = parsedAcqs[0]!;
    const seenUrls = new Set<string>();
    const alternates: SearchBookAlternate[] = [];
    for (const acq of parsedAcqs) {
      if (seenUrls.has(acq.url)) continue;
      seenUrls.add(acq.url);
      alternates.push({
        id: `${hash}:${acq.format}:${alternates.length}`,
        sourceId: catalog.id,
        sourceName: catalog.name,
        hash,
        format: acq.format,
        title,
        authors,
        quality: acq.link.title?.trim() || undefined,
        filePath: acq.url,
        coverPath: resolvedCoverUrl,
        ...(acq.directDownload ? {} : { detailPath: acq.url, detailUrl: acq.url }),
        directDownload: acq.directDownload,
        tier: 'file',
        sourceKind: 'catalog',
      });
    }

    return {
      hash,
      format: primary.format,
      size: 0,
      title,
      authors,
      description: opdsMeta.description,
      publisher,
      published: pub.metadata?.published,
      language,
      isbn,
      tags,
      hasCover: Boolean(resolvedCoverUrl),
      filePath: primary.url,
      coverPath: resolvedCoverUrl,
      ...(primary.directDownload ? {} : { detailPath: primary.url, detailUrl: primary.url }),
      source: { id: catalog.id, name: catalog.name },
      alternates,
      tier: 'file',
      sourceKind: 'catalog',
      addedAt: nowIso,
      updatedAt: nowIso,
    } as SearchServerBook;
  }

  // Detail-link only entry (e.g. ManyBooks HTML / Atom entry link)
  const detailMime = parseMediaType(detailLink?.type)?.mediaType ?? '';
  const detailIsEntry =
    detailMime === 'application/atom+xml' || detailMime === 'application/opds-publication+json';
  const inferredFormat: BookFormat = detailIsEntry ? 'EPUB' : 'HTML';

  return {
    hash,
    format: inferredFormat,
    size: 0,
    title,
    authors,
    description: opdsMeta.description,
    publisher,
    published: pub.metadata?.published,
    language,
    isbn,
    tags,
    hasCover: Boolean(resolvedCoverUrl),
    filePath: resolvedDetailUrl,
    coverPath: resolvedCoverUrl,
    detailPath: resolvedDetailUrl,
    detailUrl: resolvedDetailUrl,
    source: { id: catalog.id, name: catalog.name },
    alternates: [
      {
        id: `${hash}:detail`,
        sourceId: catalog.id,
        sourceName: catalog.name,
        hash,
        format: inferredFormat,
        title,
        authors,
        filePath: resolvedDetailUrl,
        coverPath: resolvedCoverUrl,
        detailPath: resolvedDetailUrl,
        detailUrl: resolvedDetailUrl,
        directDownload: false,
        tier: 'file',
        sourceKind: 'catalog',
      } as SearchBookAlternate,
    ],
    tier: 'file',
    sourceKind: 'catalog',
    addedAt: nowIso,
    updatedAt: nowIso,
  } as SearchServerBook;
};

export function parseOPDSSearchFeed(
  text: string,
  baseURL: string,
  catalog: Pick<PopularCatalogDefinition, 'id' | 'name'>,
): { items: SearchServerBook[]; nextUrl?: string } {
  if (!text.trim()) return { items: [] };

  if (looksLikeXMLContent(text)) {
    const doc = parseOPDSXML(text);
    const localName = doc.documentElement?.localName;
    if (localName === 'entry') {
      const pub = getPublication(doc.documentElement) as OPDSPublication;
      const book = publicationToServerBook(
        pub,
        baseURL,
        catalog,
        extractCleanXmlEntryTitle(doc.documentElement, pub.metadata?.title),
      );
      return { items: book ? [book] : [] };
    }
    if (localName !== 'feed') {
      return { items: [] };
    }

    const feed = getFeed(doc) as OPDSFeed;
    const nextUrl = getNextLinkFromFeedLinks(feed.links, baseURL);
    const entryElements = Array.from(doc.documentElement.children).filter(
      (el) => el.localName === 'entry',
    );
    const items: SearchServerBook[] = [];
    for (const entryEl of entryElements) {
      const pub = getPublication(entryEl) as OPDSPublication;
      const title = extractCleanXmlEntryTitle(entryEl, pub.metadata?.title);
      const book = publicationToServerBook(pub, baseURL, catalog, title);
      if (book) items.push(book);
    }
    return { items, nextUrl };
  }

  try {
    const feed = JSON.parse(text) as OPDSFeed;
    const nextUrl = getNextLinkFromFeedLinks(feed.links, baseURL);
    const allPubs: OPDSPublication[] = [
      ...(feed.publications ?? []),
      ...(feed.groups?.flatMap((g) => g.publications ?? []) ?? []),
    ];
    const items: SearchServerBook[] = [];
    for (const pub of allPubs) {
      const book = publicationToServerBook(pub, baseURL, catalog);
      if (book) items.push(book);
    }
    return { items, nextUrl };
  } catch {
    return { items: [] };
  }
}

const matchesFallbackQuery = (book: SearchServerBook, query: string): boolean => {
  const normQuery = toSimplifiedCJK(query.normalize('NFKC')).toLowerCase().trim();
  const tokens = normQuery.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return true;
  const haystack = toSimplifiedCJK(
    [book.title, book.authors.join(' '), book.description ?? '', (book.tags ?? []).join(' ')]
      .join(' ')
      .normalize('NFKC'),
  ).toLowerCase();
  return tokens.every((token) => haystack.includes(token));
};

const filterOpdsPrecisionItems = (
  items: SearchServerBook[],
  query: string,
  precision?: boolean,
): SearchServerBook[] => {
  if (precision !== true || !query.trim() || items.length === 0) return items;
  return items.filter((book) => {
    const candidate = {
      candidateId: `${POPULAR_OPDS_SOURCE_ID}:${book.hash}`,
      origin: 'external' as const,
      topSourceId: POPULAR_OPDS_SOURCE_ID,
      topSourceName: 'Online Catalogs',
      subSourceId: book.source?.id,
      subSourceName: book.source?.name,
      bookId: book.hash,
      hash: book.hash,
      format: (book.format || 'EPUB').toUpperCase() as BookFormat,
      title: book.title,
      authors: book.authors,
      hasCover: book.hasCover,
      serverBook: book,
      tags: book.tags,
    };
    const work = {
      workKey: book.hash,
      displayBook: {
        hash: book.hash,
        format: candidate.format,
        title: book.title,
        author: book.authors.join(', '),
        tags: book.tags ?? [],
        createdAt: 0,
        updatedAt: 0,
        metadata: {
          title: book.title,
          author: book.authors.join(', '),
          language: book.language ?? '',
          description: book.description,
          series: book.series,
          publisher: book.publisher,
          isbn: book.isbn,
          subject: book.tags,
        },
      },
      origin: 'external' as const,
      primaryCandidate: candidate,
      candidates: [candidate],
      formats: [candidate.format],
      topSourceIds: [POPULAR_OPDS_SOURCE_ID],
      sourceCount: 1,
      uniqueProviderCount: 1,
      inPrimaryLibrary: false,
    };
    return scoreWorkRelevanceDetail(query, work).bucket !== MatchBucket.None;
  });
};

interface OPDSCursorPayload {
  next: Record<string, string>;
  visited?: string[];
}

const encodeOpdsCursor = (
  nextByCatalog: Record<string, string>,
  visited: Set<string>,
): string | undefined => {
  if (Object.keys(nextByCatalog).length === 0) return undefined;
  const visitedArr = Array.from(visited).slice(-MAX_VISITED_CURSOR_URLS);
  const payload: OPDSCursorPayload = { next: nextByCatalog, visited: visitedArr };
  return `${OPDS_CURSOR_PREFIX}${JSON.stringify(payload)}`;
};

const decodeOpdsCursor = (cursor: string): OPDSCursorPayload | null => {
  if (!cursor.startsWith(OPDS_CURSOR_PREFIX)) return null;
  try {
    const parsed = JSON.parse(
      cursor.slice(OPDS_CURSOR_PREFIX.length),
    ) as Partial<OPDSCursorPayload>;
    if (!parsed || typeof parsed.next !== 'object' || !parsed.next) return null;
    return {
      next: parsed.next,
      visited: Array.isArray(parsed.visited) ? parsed.visited : [],
    };
  } catch {
    return null;
  }
};

async function fetchCatalogUrlWithTimeout(
  url: string,
  catalog: PopularCatalogDefinition,
  savedCatalogs: OPDSCatalog[],
  timeoutMs: number,
  parentSignal?: AbortSignal,
): Promise<{ response: Response; timedOut: boolean }> {
  const creds = getPopularCatalogCredentials(catalog.id, savedCatalogs);
  const useProxy = isWebAppPlatform();
  const extraHeaders: Record<string, string> = {};
  if (creds.username && !creds.password) {
    extraHeaders[upstreamAuthHeader(useProxy)] = createBasicAuth(creds.username, '');
  }

  const ctrl = new AbortController();
  let timedOut = false;
  const onParentAbort = () => ctrl.abort();
  if (parentSignal?.aborted) {
    ctrl.abort();
  } else {
    parentSignal?.addEventListener('abort', onParentAbort, { once: true });
  }
  const timer = setTimeout(() => {
    timedOut = true;
    ctrl.abort(new DOMException(`${catalog.name} timed out`, 'AbortError'));
  }, timeoutMs);

  try {
    const response = await fetchWithAuth(
      url,
      creds.username,
      creds.password,
      useProxy,
      { signal: ctrl.signal, headers: extraHeaders },
      creds.customHeaders,
      Boolean(creds.allowSelfSignedCert),
    );
    return { response, timedOut };
  } catch (err) {
    if (timedOut) {
      return {
        response: new Response('Timeout', { status: 408, statusText: 'Request Timeout' }),
        timedOut: true,
      };
    }
    throw err;
  } finally {
    clearTimeout(timer);
    parentSignal?.removeEventListener('abort', onParentAbort);
  }
}

export interface PopularOPDSSearchProviderOptions {
  selectedCatalogIds?: string[];
  getSavedCatalogs?: () => OPDSCatalog[];
  timeoutMs?: number;
}

export function createPopularOPDSSearchProvider(
  providerOpts?: PopularOPDSSearchProviderOptions,
): SearchSourceProvider {
  const timeoutMs = providerOpts?.timeoutMs ?? DEFAULT_CATALOG_TIMEOUT_MS;
  const selectedIds = providerOpts?.selectedCatalogIds?.map((id) => id.trim()).filter(Boolean);
  const enabledCatalogs =
    selectedIds && selectedIds.length > 0
      ? POPULAR_CATALOG_DEFINITIONS.filter((c) => selectedIds.includes(c.id))
      : [...POPULAR_CATALOG_DEFINITIONS];

  return {
    id: POPULAR_OPDS_SOURCE_ID,
    name: 'Online Catalogs',
    isPrimary: false,
    source: POPULAR_OPDS_VIRTUAL_SOURCE,
    async search(query, opts): Promise<SearchProviderPage | null> {
      const savedCatalogs = providerOpts?.getSavedCatalogs?.() ?? [];

      if (isWebAppPlatform() && !getSession()) {
        if (!opts.cursor && enabledCatalogs.length > 0) {
          opts.onStart?.({ sourcesTotal: enabledCatalogs.length });
          opts.onProgress?.({
            sourcesDone: enabledCatalogs.length,
            sourcesTotal: enabledCatalogs.length,
          });
          opts.onWarning?.({
            provider: POPULAR_OPDS_SOURCE_ID,
            providerName: 'Online Catalogs',
            code: 'auth_required',
            message:
              'Sign in to a BookRoom server to search online OPDS catalogs from the web app.',
            sourcesDone: enabledCatalogs.length,
            sourcesTotal: enabledCatalogs.length,
          });
        }
        return { items: [], total: 0, truncated: false };
      }

      // Cursor pagination (page 2, 3, ...)
      if (opts.cursor) {
        const cursorState = decodeOpdsCursor(opts.cursor);
        if (!cursorState) {
          return { items: [], total: 0, truncated: false };
        }
        const visited = new Set<string>(cursorState.visited ?? []);
        const entries = Object.entries(cursorState.next).filter(
          ([, nextUrl]) => Boolean(nextUrl) && !visited.has(nextUrl),
        );
        if (entries.length === 0) {
          return { items: [], total: 0, truncated: false };
        }

        const nextByCatalog: Record<string, string> = {};
        const allItems: SearchServerBook[] = [];
        let successCount = 0;

        await Promise.allSettled(
          entries.map(async ([catId, nextUrl]) => {
            const catalog = POPULAR_CATALOG_DEFINITIONS.find((c) => c.id === catId);
            if (!catalog) return;

            try {
              const { response, timedOut } = await fetchCatalogUrlWithTimeout(
                nextUrl,
                catalog,
                savedCatalogs,
                timeoutMs,
                opts.signal,
              );
              if (opts.signal?.aborted) return;
              if (timedOut) {
                nextByCatalog[catalog.id] = nextUrl;
                opts.onWarning?.({
                  provider: catalog.id,
                  providerName: catalog.name,
                  code: 'timeout',
                  message: `${catalog.name} timed out while loading more results`,
                });
                return;
              }
              if (!response.ok) {
                if (response.status >= 500 || response.status === 429 || response.status === 408) {
                  nextByCatalog[catalog.id] = nextUrl;
                } else {
                  visited.add(nextUrl);
                }
                if (response.status !== 404) {
                  opts.onWarning?.({
                    provider: catalog.id,
                    providerName: catalog.name,
                    code: `http_${response.status}`,
                    message: `${catalog.name} returned HTTP ${response.status}`,
                  });
                }
                return;
              }

              visited.add(nextUrl);
              successCount += 1;
              const text = await response.text();
              const baseURL = resolveResponseBaseUrl(response, nextUrl);
              const parsed = parseOPDSSearchFeed(text, baseURL, catalog);
              allItems.push(...filterOpdsPrecisionItems(parsed.items, query, opts.precision));
              if (parsed.nextUrl && !visited.has(parsed.nextUrl)) {
                nextByCatalog[catalog.id] = parsed.nextUrl;
              }
            } catch (err) {
              if (isAbortError(err, opts.signal)) return;
              nextByCatalog[catalog.id] = nextUrl;
              opts.onWarning?.({
                provider: catalog.id,
                providerName: catalog.name,
                code: 'fetch_error',
                message: err instanceof Error ? err.message : `${catalog.name} search failed`,
              });
            }
          }),
        );

        if (opts.signal?.aborted) {
          throw new DOMException('Aborted', 'AbortError');
        }
        if (successCount === 0 && entries.length > 0) {
          throw new Error('Failed to load next page from online catalogs');
        }

        const nextCursor = encodeOpdsCursor(nextByCatalog, visited);
        return {
          items: allItems,
          total: allItems.length,
          truncated: Boolean(nextCursor),
          nextCursor,
        };
      }

      if (enabledCatalogs.length === 0) {
        return { items: [], total: 0, truncated: false };
      }

      const sourcesTotal = enabledCatalogs.length;
      opts.onStart?.({ sourcesTotal });

      let sourcesDone = 0;
      const allItems: SearchServerBook[] = [];
      const nextByCatalog: Record<string, string> = {};
      const visited = new Set<string>();

      await Promise.allSettled(
        enabledCatalogs.map(async (catalog) => {
          const searchUrl = expandPopularCatalogSearchUrl(catalog, query, {
            count: 25,
            startPage: 1,
          });
          visited.add(searchUrl);

          let catItems: SearchServerBook[] = [];
          try {
            const { response, timedOut } = await fetchCatalogUrlWithTimeout(
              searchUrl,
              catalog,
              savedCatalogs,
              timeoutMs,
              opts.signal,
            );
            if (opts.signal?.aborted) return;

            if (timedOut) {
              sourcesDone += 1;
              opts.onProgress?.({ sourcesDone, sourcesTotal });
              opts.onWarning?.({
                provider: catalog.id,
                providerName: catalog.name,
                code: 'timeout',
                message: `${catalog.name} timed out after ${Math.round(timeoutMs / 1000)}s`,
                sourcesDone,
                sourcesTotal,
              });
              return;
            }

            if (response.status === 401 || response.status === 403) {
              const authHint = catalog.fallbackPublicFeed
                ? `${catalog.name} full search requires a Patrons Circle login in OPDS Catalogs; searching public new releases instead.`
                : `${catalog.name} requires authentication (HTTP ${response.status}).`;

              if (catalog.fallbackPublicFeed) {
                visited.add(catalog.fallbackPublicFeed);
                const fallbackRes = await fetchCatalogUrlWithTimeout(
                  catalog.fallbackPublicFeed,
                  catalog,
                  savedCatalogs,
                  timeoutMs,
                  opts.signal,
                ).catch(() => null);
                if (opts.signal?.aborted) return;
                if (fallbackRes && !fallbackRes.timedOut && fallbackRes.response.ok) {
                  const fbText = await fallbackRes.response.text();
                  const fbBase = resolveResponseBaseUrl(
                    fallbackRes.response,
                    catalog.fallbackPublicFeed,
                  );
                  const parsedFb = parseOPDSSearchFeed(fbText, fbBase, catalog);
                  catItems = parsedFb.items.filter((book) => matchesFallbackQuery(book, query));
                }
              }

              sourcesDone += 1;
              if (catItems.length > 0) {
                allItems.push(...catItems);
                opts.onPage?.({
                  items: catItems,
                  total: allItems.length,
                  truncated: Object.keys(nextByCatalog).length > 0,
                });
              }
              opts.onProgress?.({ sourcesDone, sourcesTotal });
              opts.onWarning?.({
                provider: catalog.id,
                providerName: catalog.name,
                code: 'auth_required',
                message: authHint,
                sourcesDone,
                sourcesTotal,
              });
              return;
            }

            if (!response.ok) {
              sourcesDone += 1;
              opts.onProgress?.({ sourcesDone, sourcesTotal });
              if (response.status !== 404) {
                opts.onWarning?.({
                  provider: catalog.id,
                  providerName: catalog.name,
                  code: `http_${response.status}`,
                  message: `${catalog.name} returned HTTP ${response.status}`,
                  sourcesDone,
                  sourcesTotal,
                });
              }
              return;
            }

            const text = await response.text();
            if (opts.signal?.aborted) return;
            const baseURL = resolveResponseBaseUrl(response, searchUrl);
            const parsed = parseOPDSSearchFeed(text, baseURL, catalog);
            catItems = filterOpdsPrecisionItems(parsed.items, query, opts.precision);
            if (parsed.nextUrl && !visited.has(parsed.nextUrl)) {
              nextByCatalog[catalog.id] = parsed.nextUrl;
            }
            sourcesDone += 1;
            if (catItems.length > 0) {
              allItems.push(...catItems);
              opts.onPage?.({
                items: catItems,
                total: allItems.length,
                truncated: Object.keys(nextByCatalog).length > 0,
              });
            }
            opts.onProgress?.({ sourcesDone, sourcesTotal });
          } catch (err) {
            if (isAbortError(err, opts.signal)) return;
            sourcesDone += 1;
            opts.onProgress?.({ sourcesDone, sourcesTotal });
            opts.onWarning?.({
              provider: catalog.id,
              providerName: catalog.name,
              code: 'fetch_error',
              message: err instanceof Error ? err.message : `${catalog.name} search failed`,
              sourcesDone,
              sourcesTotal,
            });
          }
        }),
      );

      if (opts.signal?.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }

      const nextCursor = encodeOpdsCursor(nextByCatalog, visited);
      return {
        items: allItems,
        total: allItems.length,
        truncated: Boolean(nextCursor),
        nextCursor,
      };
    },
  };
}
