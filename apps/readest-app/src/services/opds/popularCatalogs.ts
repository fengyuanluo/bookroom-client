import type { OPDSCatalog } from '@/types/opds';
import type { RemoteSubSource } from '@/types/searchSource';
import { stubTranslation as _ } from '@/utils/misc';

export const POPULAR_OPDS_SOURCE_ID = 'opds:popular';

export interface PopularCatalogDefinition extends OPDSCatalog {
  searchTemplate: string;
  fallbackPublicFeed?: string;
  requiresAuthForSearch?: boolean;
  formats?: string[];
}

export const POPULAR_CATALOG_DEFINITIONS: readonly PopularCatalogDefinition[] = [
  {
    id: 'gutenberg',
    name: 'Project Gutenberg',
    url: 'https://m.gutenberg.org/ebooks.opds/',
    description: _("World's largest collection of free ebooks"),
    searchTemplate: 'https://www.gutenberg.org/ebooks/search.opds/?query={searchTerms}',
    formats: ['EPUB', 'MOBI', 'FB2', 'TXT'],
  },
  {
    id: 'standardebooks',
    name: 'Standard Ebooks',
    url: 'https://standardebooks.org/feeds/opds',
    description: _('Free and liberated ebooks, carefully produced for the true book lover'),
    searchTemplate:
      'https://standardebooks.org/feeds/opds/all?query={searchTerms}&per-page={count}&page={startPage}',
    fallbackPublicFeed: 'https://standardebooks.org/feeds/opds/new-releases',
    requiresAuthForSearch: true,
    formats: ['EPUB'],
  },
  {
    id: 'manybooks',
    name: 'ManyBooks',
    url: 'https://manybooks.net/opds/index.php',
    description: _('Over 50,000 free ebooks'),
    searchTemplate: 'https://manybooks.net/opds/search?q={searchTerms}',
    formats: ['EPUB', 'PDF', 'MOBI', 'FB2', 'TXT'],
  },
  {
    id: 'unglue.it',
    name: 'Unglue.it',
    url: 'https://unglue.it/api/opds/',
    description: _('Free ebooks from authors who have "unglued" their books'),
    searchTemplate: 'https://unglue.it/api/opds/search/?q={searchTerms}',
    formats: ['EPUB', 'PDF', 'MOBI'],
  },
  {
    id: 'firesidefolio',
    name: 'Fireside Folio',
    url: 'https://firesidefolio.com/opds/catalog',
    description: _('Free public-domain books, comics, magazines and puzzles'),
    searchTemplate: 'https://firesidefolio.com/opds/catalog/list?q={searchTerms}',
    formats: ['EPUB', 'PDF', 'CBZ'],
  },
];

export const POPULAR_CATALOGS: OPDSCatalog[] = POPULAR_CATALOG_DEFINITIONS.map(
  ({ id, name, url, description }) => ({
    id,
    name,
    url,
    description,
  }),
);

export const POPULAR_CATALOG_SUB_SOURCES: RemoteSubSource[] = POPULAR_CATALOG_DEFINITIONS.map(
  (catalog) => ({
    id: catalog.id,
    name: catalog.name,
    group: 'Public OPDS',
    kind: 'opds',
    enabled: true,
    supportsSearch: true,
    supportsExplore: true,
    description: catalog.description,
    formats: catalog.formats,
    hasLogin: catalog.requiresAuthForSearch,
  }),
);

export function expandPopularCatalogSearchUrl(
  catalog: Pick<PopularCatalogDefinition, 'searchTemplate'>,
  query: string,
  opts?: { count?: number; startPage?: number },
): string {
  const encodedQuery = encodeURIComponent(query.trim());
  const count = String(opts?.count ?? 25);
  const startPage = String(opts?.startPage ?? 1);
  return catalog.searchTemplate
    .replace(/\{searchTerms\}/g, encodedQuery)
    .replace(/\{count\}/g, count)
    .replace(/\{startPage\}/g, startPage);
}

const stripSubdomainPrefix = (host: string): string =>
  host
    .toLowerCase()
    .replace(/^www\./, '')
    .replace(/^m\./, '');

export function findPopularCatalogByUrl(url: string): PopularCatalogDefinition | undefined {
  try {
    const targetHost = stripSubdomainPrefix(new URL(url).hostname);
    return POPULAR_CATALOG_DEFINITIONS.find((cat) => {
      try {
        const catHost = stripSubdomainPrefix(new URL(cat.url).hostname);
        const searchHost = stripSubdomainPrefix(
          new URL(cat.searchTemplate.replace(/\{[^}]+\}/g, 'q')).hostname,
        );
        return (
          targetHost === catHost ||
          targetHost === searchHost ||
          targetHost.endsWith(`.${catHost}`) ||
          catHost.endsWith(`.${targetHost}`)
        );
      } catch {
        return false;
      }
    });
  } catch {
    return undefined;
  }
}

export interface PopularCatalogCredentials {
  username?: string;
  password?: string;
  customHeaders?: Record<string, string>;
  allowSelfSignedCert?: boolean;
}

const extractUrlCredentials = (rawUrl: string): { username?: string; password?: string } => {
  try {
    const parsed = new URL(rawUrl);
    const username = parsed.username ? decodeURIComponent(parsed.username) : undefined;
    const password = parsed.password ? decodeURIComponent(parsed.password) : undefined;
    return {
      username: username || undefined,
      password: password || undefined,
    };
  } catch {
    return {};
  }
};

const hasCustomHeaderEntries = (headers?: Record<string, string>): boolean =>
  Boolean(headers && Object.keys(headers).length > 0);

const toPopularCatalogCredentials = (
  catalog: OPDSCatalog,
  fallbackUrlCreds: { username?: string; password?: string },
): PopularCatalogCredentials => {
  const catalogUrlCreds = extractUrlCredentials(catalog.url);
  return {
    username:
      catalog.username || catalogUrlCreds.username || fallbackUrlCreds.username || undefined,
    password:
      catalog.password || catalogUrlCreds.password || fallbackUrlCreds.password || undefined,
    customHeaders: catalog.customHeaders,
    allowSelfSignedCert: catalog.allowSelfSignedCert,
  };
};

export function getPopularCatalogCredentials(
  catalogIdOrUrl: string,
  savedCatalogs?: OPDSCatalog[],
): PopularCatalogCredentials {
  const inputUrlCreds = extractUrlCredentials(catalogIdOrUrl);
  if (!savedCatalogs || savedCatalogs.length === 0) {
    if (inputUrlCreds.username || inputUrlCreds.password) {
      return {
        username: inputUrlCreds.username,
        password: inputUrlCreds.password,
      };
    }
    return {};
  }
  const targetCatalog =
    POPULAR_CATALOG_DEFINITIONS.find((c) => c.id === catalogIdOrUrl) ??
    findPopularCatalogByUrl(catalogIdOrUrl);
  const targetHosts = new Set<string>();
  const addHost = (u: string) => {
    try {
      targetHosts.add(stripSubdomainPrefix(new URL(u).hostname));
    } catch {}
  };
  if (targetCatalog) {
    addHost(targetCatalog.url);
    addHost(targetCatalog.searchTemplate.replace(/\{[^}]+\}/g, 'q'));
  } else {
    addHost(catalogIdOrUrl);
  }

  const matches = savedCatalogs.filter((c) => {
    if (c.deletedAt || c.disabled) return false;
    if (targetCatalog && c.id === targetCatalog.id) return true;
    try {
      const host = stripSubdomainPrefix(new URL(c.url).hostname);
      return targetHosts.has(host);
    } catch {
      return false;
    }
  });
  if (matches.length === 0) {
    if (inputUrlCreds.username || inputUrlCreds.password) {
      return {
        username: inputUrlCreds.username,
        password: inputUrlCreds.password,
      };
    }
    return {};
  }

  const withCreds = matches.find((c) => {
    const urlCreds = extractUrlCredentials(c.url);
    return Boolean(
      c.username ||
        c.password ||
        urlCreds.username ||
        urlCreds.password ||
        hasCustomHeaderEntries(c.customHeaders),
    );
  });
  return toPopularCatalogCredentials(withCreds ?? matches[0]!, inputUrlCreds);
}
