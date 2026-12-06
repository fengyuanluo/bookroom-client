import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  fetchWithAuth: vi.fn(),
  isWebAppPlatform: vi.fn(() => true),
  isTauriAppPlatform: vi.fn(() => false),
  session: { accessToken: 'main-tok' } as { accessToken: string } | null,
}));

vi.mock('@/services/environment', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/environment')>();
  return {
    ...actual,
    isWebAppPlatform: h.isWebAppPlatform,
    isTauriAppPlatform: h.isTauriAppPlatform,
  };
});

vi.mock('@/services/bookroom/session', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/bookroom/session')>();
  return {
    ...actual,
    getSession: () => h.session,
  };
});

vi.mock('@/app/opds/utils/opdsReq', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/app/opds/utils/opdsReq')>();
  return {
    ...actual,
    fetchWithAuth: h.fetchWithAuth,
  };
});

import {
  expandPopularCatalogSearchUrl,
  getPopularCatalogCredentials,
  POPULAR_CATALOG_DEFINITIONS,
  POPULAR_CATALOGS,
  POPULAR_OPDS_SOURCE_ID,
} from '@/services/opds/popularCatalogs';
import {
  createPopularOPDSSearchProvider,
  detectOpdsAcquisitionFormat,
  parseOPDSSearchFeed,
  POPULAR_OPDS_VIRTUAL_SOURCE,
} from '@/services/search/providers/opdsSearchProvider';
import { serverBookToCandidates } from '@/services/search/workGrouping';

type SearchProgressPayload = { sourcesDone?: number; sourcesTotal?: number };
type SearchWarningPayload = {
  provider?: string;
  providerName?: string;
  code: string;
  message: string;
  sourcesDone?: number;
  sourcesTotal?: number;
};

const makeXmlResponse = (xml: string, opts?: { status?: number; url?: string }) => {
  const res = new Response(xml, {
    status: opts?.status ?? 200,
    headers: { 'content-type': 'application/atom+xml; charset=utf-8' },
  });
  if (opts?.url) {
    Object.defineProperty(res, 'url', { value: opts.url, configurable: true });
  }
  return res;
};

const GUTENBERG_SEARCH_FEED = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:opds="http://opds-spec.org/2010/catalog" xmlns:dcterms="http://purl.org/dc/terms/">
  <id>https://www.gutenberg.org/ebooks/search.opds/?query=franklin</id>
  <title>Project Gutenberg Search</title>
  <link rel="next" href="/ebooks/search.opds/?query=franklin&amp;start_index=26" type="application/atom+xml;profile=opds-catalog" />
  <entry>
    <id>urn:nav:authors</id>
    <title>Authors</title>
    <link rel="subsection" href="/ebooks/authors/" type="application/atom+xml;profile=opds-catalog;kind=navigation" />
  </entry>
  <entry>
    <id>urn:nav:subjects</id>
    <title>Subjects</title>
    <link rel="subsection" href="/ebooks/subjects/" type="application/atom+xml;profile=opds-catalog;kind=navigation" />
  </entry>
  <entry>
    <id>https://www.gutenberg.org/ebooks/20203</id>
    <title>Autobiography of Benjamin Franklin</title>
    <updated>2025-01-10T00:00:00Z</updated>
    <author><name>Franklin, Benjamin</name></author>
    <dcterms:language>en</dcterms:language>
    <category term="Biography" />
    <link rel="http://opds-spec.org/image" href="/cache/epub/20203/pg20203.cover.medium.jpg" type="image/jpeg" />
    <link rel="http://opds-spec.org/acquisition" href="/ebooks/20203.kf8.images" type="application/x-mobipocket-ebook" title="Kindle" />
    <link rel="http://opds-spec.org/acquisition" href="/ebooks/20203.epub3.images" type="application/epub+zip" title="EPUB3 (with images)" />
    <link rel="http://opds-spec.org/acquisition" href="/ebooks/20203.epub.noimages" type="application/epub+zip" title="EPUB (no images)" />
  </entry>
</feed>`;

const MANYBOOKS_XHTML_FEED = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <id>https://manybooks.net/opds/search?q=pride</id>
  <title>ManyBooks Search</title>
  <entry>
    <id>https://manybooks.net/titles/austenja13421342-8</id>
    <title type="xhtml">
      <div xmlns="http://www.w3.org/1999/xhtml">
        Pride   and <span>Prejudice</span>
      </div>
    </title>
    <updated>2024-06-01T00:00:00Z</updated>
    <author><name>Jane Austen</name></author>
    <link rel="http://opds-spec.org/image/thumbnail" href="/covers/pride.jpg" type="image/jpeg" />
    <link rel="alternate" href="/opds/books/austenja1342" type="application/atom+xml;type=entry;profile=opds-catalog" />
  </entry>
</feed>`;

const FIRESIDE_PAGE_1 = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <id>https://firesidefolio.com/opds/catalog/list?q=sherlock</id>
  <title>Fireside Folio</title>
  <link rel="next" href="https://firesidefolio.com/opds/catalog/list?q=sherlock&amp;page=2" type="application/atom+xml;profile=opds-catalog" />
  <entry>
    <id>urn:ff:1</id>
    <title>The Adventures of Sherlock Holmes</title>
    <author><name>Arthur Conan Doyle</name></author>
    <link rel="http://opds-spec.org/acquisition" href="/download/sherlock-1.epub" type="application/epub+zip" />
  </entry>
</feed>`;

const FIRESIDE_PAGE_2 = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <id>https://firesidefolio.com/opds/catalog/list?q=sherlock&amp;page=2</id>
  <title>Fireside Folio Page 2</title>
  <entry>
    <id>urn:ff:2</id>
    <title>The Hound of the Baskervilles</title>
    <author><name>Arthur Conan Doyle</name></author>
    <link rel="http://opds-spec.org/acquisition" href="/download/sherlock-2.epub" type="application/epub+zip" />
  </entry>
</feed>`;

const UNGLUE_OPEN_ACCESS_FEED = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <id>https://unglue.it/api/opds/search/?q=open</id>
  <title>Unglue.it</title>
  <entry>
    <id>https://unglue.it/work/42/</id>
    <title>Open Textbook</title>
    <author><name>Ada Lovelace</name></author>
    <link rel="http://opds-spec.org/acquisition/open-access" href="/download/42.pdf" type="application/pdf" />
    <link rel="http://opds-spec.org/acquisition/open-access" href="/download/42.epub" type="application/epub+zip" />
  </entry>
</feed>`;

const STANDARD_EBOOKS_PUBLIC_FEED = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <id>https://standardebooks.org/feeds/opds/new-releases</id>
  <title>New Releases</title>
  <entry>
    <id>https://standardebooks.org/ebooks/moby-dick</id>
    <title>Moby-Dick</title>
    <author><name>Herman Melville</name></author>
    <link rel="http://opds-spec.org/acquisition/open-access" href="/ebooks/herman-melville/moby-dick/downloads/herman-melville_moby-dick.epub" type="application/epub+zip" />
  </entry>
  <entry>
    <id>https://standardebooks.org/ebooks/middlemarch</id>
    <title>Middlemarch</title>
    <author><name>George Eliot</name></author>
    <link rel="http://opds-spec.org/acquisition/open-access" href="/ebooks/george-eliot/middlemarch/downloads/george-eliot_middlemarch.epub" type="application/epub+zip" />
  </entry>
</feed>`;

describe('popularCatalogs registry', () => {
  it('defines all 5 built-in popular OPDS catalogs as single source of truth', () => {
    expect(POPULAR_CATALOG_DEFINITIONS.map((c) => c.id)).toEqual([
      'gutenberg',
      'standardebooks',
      'manybooks',
      'unglue.it',
      'firesidefolio',
    ]);
    expect(POPULAR_CATALOGS).toHaveLength(5);
    const se = POPULAR_CATALOG_DEFINITIONS.find((c) => c.id === 'standardebooks')!;
    expect(expandPopularCatalogSearchUrl(se, 'moby dick', { count: 20, startPage: 2 })).toBe(
      'https://standardebooks.org/feeds/opds/all?query=moby%20dick&per-page=20&page=2',
    );
  });

  it('extracts saved credentials by catalog id or base url', () => {
    const creds = getPopularCatalogCredentials(
      'https://standardebooks.org/feeds/opds/all?query=test',
      [
        {
          id: 'custom-se',
          name: 'SE Patron',
          url: 'https://standardebooks.org/feeds/opds',
          username: 'patron@example.com',
          password: 'secret',
        },
      ],
    );
    expect(creds).toEqual({
      username: 'patron@example.com',
      password: 'secret',
      customHeaders: undefined,
      allowSelfSignedCert: undefined,
    });
  });

  it('prefers authenticated host match over earlier public entry and supports URL-embedded creds (CLI-P2-10)', () => {
    const creds = getPopularCatalogCredentials(
      'https://standardebooks.org/feeds/opds/all?query=test',
      [
        {
          id: 'public-new-releases',
          name: 'SE New Releases',
          url: 'https://standardebooks.org/feeds/opds/new-releases',
        },
        {
          id: 'patron-feed',
          name: 'SE Patron',
          url: 'https://standardebooks.org/feeds/opds',
          username: 'patron@example.com',
        },
      ],
    );
    expect(creds.username).toBe('patron@example.com');

    const urlCreds = getPopularCatalogCredentials(
      'https://patron%40example.com:secret@standardebooks.org/feeds/opds',
      [],
    );
    expect(urlCreds).toEqual({ username: 'patron@example.com', password: 'secret' });
  });
});

describe('parseOPDSSearchFeed', () => {
  it('parses Project Gutenberg search results, skips navigation entries, prioritizes EPUB3, and resolves relative URLs', () => {
    const parsed = parseOPDSSearchFeed(
      GUTENBERG_SEARCH_FEED,
      'https://www.gutenberg.org/ebooks/search.opds/?query=franklin',
      { id: 'gutenberg', name: 'Project Gutenberg' },
    );

    expect(parsed.nextUrl).toBe(
      'https://www.gutenberg.org/ebooks/search.opds/?query=franklin&start_index=26',
    );
    expect(parsed.items).toHaveLength(1);
    const book = parsed.items[0]!;
    expect(book.title).toBe('Autobiography of Benjamin Franklin');
    expect(book.authors).toEqual(['Franklin, Benjamin']);
    expect(book.format).toBe('EPUB');
    expect(book.filePath).toBe('https://www.gutenberg.org/ebooks/20203.epub3.images');
    expect(book.coverPath).toBe(
      'https://www.gutenberg.org/cache/epub/20203/pg20203.cover.medium.jpg',
    );
    expect(book.hash).toMatch(/^opds:gutenberg:/);
    expect(book.alternates?.map((a) => a.filePath)).toEqual([
      'https://www.gutenberg.org/ebooks/20203.epub3.images',
      'https://www.gutenberg.org/ebooks/20203.epub.noimages',
      'https://www.gutenberg.org/ebooks/20203.kf8.images',
    ]);
  });

  it('normalizes XHTML titles in ManyBooks entries and preserves detailUrl when no direct download link is present', () => {
    const parsed = parseOPDSSearchFeed(
      MANYBOOKS_XHTML_FEED,
      'https://manybooks.net/opds/search?q=pride',
      { id: 'manybooks', name: 'ManyBooks' },
    );

    expect(parsed.items).toHaveLength(1);
    const book = parsed.items[0]!;
    expect(book.title).toBe('Pride and Prejudice');
    expect(book.coverPath).toBe('https://manybooks.net/covers/pride.jpg');
    expect(book.detailUrl).toBe('https://manybooks.net/opds/books/austenja1342');
    expect(book.filePath).toBe('https://manybooks.net/opds/books/austenja1342');
    expect(book.alternates?.[0]?.directDownload).toBe(false);

    // Ensure workGrouping carries filePath, coverPath, and detailUrl onto primary SearchCandidate.
    const candidates = serverBookToCandidates(book, {
      topSourceId: POPULAR_OPDS_SOURCE_ID,
      topSourceName: 'Online Catalogs',
      isPrimary: false,
      source: POPULAR_OPDS_VIRTUAL_SOURCE,
    });
    expect(candidates).toHaveLength(1);
    expect(candidates[0]!.detailUrl).toBe('https://manybooks.net/opds/books/austenja1342');
    expect(candidates[0]!.directDownload).toBe(false);
    expect(candidates[0]!.coverPath).toBe('https://manybooks.net/covers/pride.jpg');
  });

  it('parses Unglue.it open-access acquisition links preferring EPUB over PDF', () => {
    const parsed = parseOPDSSearchFeed(
      UNGLUE_OPEN_ACCESS_FEED,
      'https://unglue.it/api/opds/search/?q=open',
      { id: 'unglue.it', name: 'Unglue.it' },
    );
    expect(parsed.items).toHaveLength(1);
    expect(parsed.items[0]!.format).toBe('EPUB');
    expect(parsed.items[0]!.filePath).toBe('https://unglue.it/download/42.epub');
    expect(parsed.items[0]!.alternates).toHaveLength(2);
  });

  it('detects acquisition formats from MIME types and URL extensions', () => {
    expect(detectOpdsAcquisitionFormat({ type: 'application/epub+zip' })).toBe('EPUB');
    expect(detectOpdsAcquisitionFormat({ type: 'application/x-mobipocket-ebook' })).toBe('MOBI');
    expect(detectOpdsAcquisitionFormat({ type: 'application/x-fictionbook+xml' })).toBe('FB2');
    expect(detectOpdsAcquisitionFormat({ href: 'https://example.org/book.fb2.zip' })).toBe('FBZ');
    expect(detectOpdsAcquisitionFormat({ href: 'https://example.org/comic.cbz' })).toBe('CBZ');
    expect(
      detectOpdsAcquisitionFormat({ href: 'https://example.org/about.html', type: 'text/html' }),
    ).toBeNull();
  });

  it('handles rel="acquisition" type="text/html", opds:indirectAcquisition, and OPDS 2.0 localized title maps (CLI-P2-08, CLI-P2-09)', () => {
    const htmlAcqXml = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:opds="http://opds-spec.org/2010/catalog">
  <id>https://manybooks.net/opds/search?q=test</id>
  <title>ManyBooks</title>
  <entry>
    <id>urn:mb:1</id>
    <title>HTML Acquisition Entry</title>
    <author><name>Author One</name></author>
    <link rel="http://opds-spec.org/acquisition" type="text/html" href="/titles/html-entry" />
  </entry>
  <entry>
    <id>urn:mb:2</id>
    <title>Indirect Acquisition Entry</title>
    <author><name>Author Two</name></author>
    <link rel="http://opds-spec.org/acquisition" type="text/html" href="/titles/indirect-entry">
      <opds:indirectAcquisition type="text/html">
        <opds:indirectAcquisition type="application/epub+zip" />
      </opds:indirectAcquisition>
    </link>
  </entry>
</feed>`;
    const xmlParsed = parseOPDSSearchFeed(htmlAcqXml, 'https://manybooks.net/opds/search', {
      id: 'manybooks',
      name: 'ManyBooks',
    });
    expect(xmlParsed.items).toHaveLength(2);
    expect(xmlParsed.items[0]!.detailUrl).toBe('https://manybooks.net/titles/html-entry');
    expect(xmlParsed.items[0]!.alternates?.[0]?.directDownload).toBe(false);
    expect(xmlParsed.items[1]!.format).toBe('EPUB');
    expect(xmlParsed.items[1]!.detailUrl).toBe('https://manybooks.net/titles/indirect-entry');
    expect(xmlParsed.items[1]!.alternates?.[0]?.directDownload).toBe(false);

    const opds2Json = JSON.stringify({
      metadata: { title: 'OPDS 2.0 Feed' },
      publications: [
        {
          metadata: {
            id: 'urn:opds2:1',
            title: { en: 'Moby-Dick', fr: 'Moby Dick' },
            author: [{ name: 'Herman Melville' }],
          },
          links: [
            {
              rel: 'http://opds-spec.org/acquisition',
              href: 'https://example.org/moby.epub',
              type: 'application/epub+zip',
            },
          ],
        },
        {
          metadata: {
            id: 'urn:opds2:2',
            title: { fr: 'Les Misérables' },
            author: [{ name: 'Victor Hugo' }],
          },
          links: [
            {
              rel: 'http://opds-spec.org/acquisition',
              href: 'https://example.org/lesmis.epub',
              type: 'application/epub+zip',
            },
          ],
        },
      ],
    });
    const jsonParsed = parseOPDSSearchFeed(opds2Json, 'https://example.org/opds2.json', {
      id: 'opds2',
      name: 'OPDS 2',
    });
    expect(jsonParsed.items.map((b) => b.title)).toEqual(['Moby-Dick', 'Les Misérables']);
  });
});

describe('createPopularOPDSSearchProvider', () => {
  beforeEach(() => {
    h.fetchWithAuth.mockReset();
    h.isWebAppPlatform.mockReturnValue(true);
    h.isTauriAppPlatform.mockReturnValue(false);
    h.session = { accessToken: 'main-tok' };
  });

  it('fans out concurrently across selectedCatalogIds and streams results via onPage', async () => {
    h.fetchWithAuth.mockImplementation(async (url: string) => {
      if (url.includes('gutenberg.org')) {
        return makeXmlResponse(GUTENBERG_SEARCH_FEED, { url });
      }
      if (url.includes('unglue.it')) {
        return makeXmlResponse(UNGLUE_OPEN_ACCESS_FEED, { url });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const provider = createPopularOPDSSearchProvider({
      selectedCatalogIds: ['gutenberg', 'unglue.it'],
    });
    expect(provider.id).toBe(POPULAR_OPDS_SOURCE_ID);

    const streamed: string[] = [];
    const progress: SearchProgressPayload[] = [];
    const res = await provider.search('franklin', {
      onPage: (p) => streamed.push(...p.items.map((i) => i.title)),
      onProgress: (p) => progress.push(p),
    });

    expect(h.fetchWithAuth).toHaveBeenCalledTimes(2);
    // Web platform must route requests through proxy (`useProxy = true`, 4th arg index 3).
    expect(h.fetchWithAuth.mock.calls.every((c) => c[3] === true)).toBe(true);
    expect(streamed).toContain('Autobiography of Benjamin Franklin');
    expect(streamed).toContain('Open Textbook');
    expect(res?.items).toHaveLength(2);
    expect(progress[progress.length - 1]).toEqual({ sourcesDone: 2, sourcesTotal: 2 });
  });

  it('supports Fireside Folio multi-page cursor pagination and guards against repeated cursor URL loops', async () => {
    const loopPage = FIRESIDE_PAGE_2.replace(
      '<entry>',
      '<link rel="next" href="https://firesidefolio.com/opds/catalog/list?q=sherlock&amp;page=2" type="application/atom+xml" /><entry>',
    );

    h.fetchWithAuth.mockImplementation(async (url: string) => {
      if (url.includes('page=2')) {
        return makeXmlResponse(loopPage, { url });
      }
      return makeXmlResponse(FIRESIDE_PAGE_1, { url });
    });

    const provider = createPopularOPDSSearchProvider({
      selectedCatalogIds: ['firesidefolio'],
    });

    const page1 = await provider.search('sherlock', {});
    expect(page1?.items.map((b) => b.title)).toEqual(['The Adventures of Sherlock Holmes']);
    expect(page1?.truncated).toBe(true);
    expect(page1?.nextCursor).toBeTruthy();

    const page2 = await provider.search('sherlock', { cursor: page1!.nextCursor });
    expect(page2?.items.map((b) => b.title)).toEqual(['The Hound of the Baskervilles']);
    // Repeated rel="next" URL pointing back to page=2 is suppressed so truncated stops.
    expect(page2?.truncated).toBe(false);
    expect(page2?.nextCursor).toBeUndefined();
  });

  it('handles Standard Ebooks 401 gracefully by emitting auth_required warning and searching fallback public feed', async () => {
    h.fetchWithAuth.mockImplementation(async (url: string) => {
      if (url.includes('/feeds/opds/all')) {
        return new Response('Unauthorized', { status: 401 });
      }
      if (url === 'https://standardebooks.org/feeds/opds/new-releases') {
        return makeXmlResponse(STANDARD_EBOOKS_PUBLIC_FEED, { url });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const warnings: SearchWarningPayload[] = [];
    const provider = createPopularOPDSSearchProvider({
      selectedCatalogIds: ['standardebooks'],
    });

    const res = await provider.search('melville', {
      onWarning: (w) => warnings.push(w),
    });

    expect(res?.items.map((b) => b.title)).toEqual(['Moby-Dick']);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({
      provider: 'standardebooks',
      code: 'auth_required',
    });
  });

  it('uses saved Standard Ebooks credentials from settings when available', async () => {
    h.isWebAppPlatform.mockReturnValue(false);
    h.isTauriAppPlatform.mockReturnValue(true);

    h.fetchWithAuth.mockImplementation(async (url: string) => {
      return makeXmlResponse(STANDARD_EBOOKS_PUBLIC_FEED, { url });
    });

    const warnings: SearchWarningPayload[] = [];
    const provider = createPopularOPDSSearchProvider({
      selectedCatalogIds: ['standardebooks'],
      getSavedCatalogs: () => [
        {
          id: 'standardebooks',
          name: 'Standard Ebooks',
          url: 'https://standardebooks.org/feeds/opds',
          username: 'reader@example.com',
          password: '',
        },
      ],
    });

    await provider.search('melville', { onWarning: (w) => warnings.push(w) });

    expect(warnings).toHaveLength(0);
    const [, user, , useProxy, init] = h.fetchWithAuth.mock.calls[0]!;
    const headers = (init?.headers ?? {}) as Record<string, string>;
    expect(user).toBe('reader@example.com');
    expect(headers['Authorization']).toMatch(/^Basic /);
    expect(useProxy).toBe(false);
  });

  it('isolates per-catalog timeouts so slow catalogs warn without blocking fast catalogs', async () => {
    h.fetchWithAuth.mockImplementation(
      (url: string, _u?: string, _p?: string, _proxy?: boolean, init?: RequestInit) => {
        if (url.includes('manybooks.net')) {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              reject(new DOMException('Timed out', 'AbortError'));
            });
          });
        }
        return Promise.resolve(makeXmlResponse(GUTENBERG_SEARCH_FEED, { url }));
      },
    );

    const warnings: SearchWarningPayload[] = [];
    const streamed: string[] = [];
    const provider = createPopularOPDSSearchProvider({
      selectedCatalogIds: ['gutenberg', 'manybooks'],
      timeoutMs: 30,
    });

    const res = await provider.search('franklin', {
      onPage: (p) => streamed.push(...p.items.map((i) => i.title)),
      onWarning: (w) => warnings.push(w),
    });

    expect(streamed).toEqual(['Autobiography of Benjamin Franklin']);
    expect(res?.items).toHaveLength(1);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({
      provider: 'manybooks',
      code: 'timeout',
    });
  });

  it('respects external AbortSignal by throwing AbortError', async () => {
    const controller = new AbortController();
    h.fetchWithAuth.mockImplementation(
      (_url: string, _u?: string, _p?: string, _proxy?: boolean, init?: RequestInit) => {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'));
          });
        });
      },
    );

    const provider = createPopularOPDSSearchProvider({
      selectedCatalogIds: ['gutenberg'],
      timeoutMs: 5000,
    });
    const pending = provider.search('dune', { signal: controller.signal });
    controller.abort();

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('preserves failed/timed-out catalog nextUrl in cursor on partial loadMore success (CLI-P1-02)', async () => {
    let gutenbergPage2Attempts = 0;
    h.fetchWithAuth.mockImplementation(async (url: string) => {
      if (url.includes('gutenberg.org')) {
        if (url.includes('start_index=26')) {
          gutenbergPage2Attempts += 1;
          if (gutenbergPage2Attempts === 1) {
            return new Response('Upstream error', { status: 500 });
          }
          return makeXmlResponse(
            GUTENBERG_SEARCH_FEED.replace(
              'Autobiography of Benjamin Franklin',
              'Poor Richard Almanack',
            ).replace(
              '<link rel="next" href="/ebooks/search.opds/?query=franklin&amp;start_index=26" type="application/atom+xml;profile=opds-catalog" />',
              '',
            ),
            { url },
          );
        }
        return makeXmlResponse(GUTENBERG_SEARCH_FEED, { url });
      }
      if (url.includes('firesidefolio.com')) {
        if (url.includes('page=2')) {
          return makeXmlResponse(FIRESIDE_PAGE_2, { url });
        }
        return makeXmlResponse(FIRESIDE_PAGE_1, { url });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const warnings: SearchWarningPayload[] = [];
    const provider = createPopularOPDSSearchProvider({
      selectedCatalogIds: ['gutenberg', 'firesidefolio'],
    });

    const page1 = await provider.search('franklin', {});
    expect(page1?.nextCursor).toBeTruthy();

    // Page 2: firesidefolio succeeds while gutenberg 500s. gutenberg's nextUrl must remain in nextCursor.
    const page2 = await provider.search('franklin', {
      cursor: page1!.nextCursor,
      onWarning: (w) => warnings.push(w),
    });
    expect(page2?.items.map((b) => b.title)).toEqual(['The Hound of the Baskervilles']);
    expect(page2?.nextCursor).toBeTruthy();
    expect(warnings.some((w) => w.provider === 'gutenberg' && w.code === 'http_500')).toBe(true);

    // Page 3: retries gutenberg page 2 cleanly instead of truncating it forever.
    const page3 = await provider.search('franklin', { cursor: page2!.nextCursor });
    expect(page3?.items.map((b) => b.title)).toEqual(['Poor Richard Almanack']);
    expect(gutenbergPage2Attempts).toBe(2);
    expect(page3?.nextCursor).toBeUndefined();
  });

  it('skips proxy calls and emits one auth_required warning in unauthenticated Web mode (CLI-P1-12)', async () => {
    h.isWebAppPlatform.mockReturnValue(true);
    h.session = null;

    const warnings: SearchWarningPayload[] = [];
    const provider = createPopularOPDSSearchProvider({});
    const res = await provider.search('dune', {
      onWarning: (w) => warnings.push(w),
    });

    expect(h.fetchWithAuth).not.toHaveBeenCalled();
    expect(res).toEqual({ items: [], total: 0, truncated: false });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({ code: 'auth_required' });
  });
});
