import { useCallback, useEffect, useMemo, useState } from 'react';
import { getBaseUrl } from '@/services/environment';
import { fetchDiscoverCatalog, type DiscoverSourceSummary } from '@/services/bookroom/discoverApi';
import * as bookroomSession from '@/services/bookroom/session';
import { collectSourceGroups } from './searchPrefs';

const CATALOG_CACHE_TTL_MS = process.env.NODE_ENV === 'test' ? 0 : 10_000;
const catalogCache = new Map<string, { sources: DiscoverSourceSummary[]; fetchedAt: number }>();

interface InFlightCatalog {
  promise: Promise<DiscoverSourceSummary[]>;
  controller: AbortController;
  subscribers: number;
}

const catalogInFlight = new Map<string, InFlightCatalog>();

export function invalidateCatalogSourcesCache(): void {
  catalogCache.clear();
}

const getFreshCachedCatalog = (scope: string): DiscoverSourceSummary[] | null => {
  if (CATALOG_CACHE_TTL_MS <= 0) return null;
  const entry = catalogCache.get(scope);
  if (!entry) return null;
  if (Date.now() - entry.fetchedAt >= CATALOG_CACHE_TTL_MS) {
    catalogCache.delete(scope);
    return null;
  }
  return entry.sources;
};

const normalizeScopeBase = (raw: string | null | undefined): string => {
  if (!raw) return 'local';
  const trimmed = raw.trim().replace(/\/+$/, '');
  return trimmed || 'local';
};

const getCatalogScope = (): string => {
  const uid = bookroomSession.getSession?.()?.user?.id || 'anon';
  const configured = bookroomSession.getServerUrl?.();
  const base = normalizeScopeBase(configured || getBaseUrl?.());
  return `${uid}@${base}`;
};

try {
  if (typeof bookroomSession.onAccountReset === 'function') {
    bookroomSession.onAccountReset(() => {
      catalogCache.clear();
      for (const entry of catalogInFlight.values()) {
        entry.controller.abort();
      }
      catalogInFlight.clear();
    });
  }
} catch {
  // Partial unit-test mocks may omit onAccountReset.
}

/**
 * Catalog sources and their groups for search-scope selection. Loaded lazily and shared
 * via a module-level account-scoped cache when `enabled`; transient failures are not
 * cached so reopening or clicking retry fetches cleanly.
 */
export function useCatalogSources(enabled: boolean): {
  sources: DiscoverSourceSummary[];
  groups: string[];
  loading: boolean;
  error: unknown;
  reload: () => void;
} {
  const scope = getCatalogScope();
  const [sources, setSources] = useState<DiscoverSourceSummary[] | null>(() =>
    getFreshCachedCatalog(scope),
  );
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [reloadNonce, setReloadNonce] = useState(0);

  const reload = useCallback(() => {
    catalogCache.delete(getCatalogScope());
    setSources(null);
    setError(null);
    setReloadNonce((n) => n + 1);
  }, []);

  useEffect(() => {
    if (!enabled) return;
    const currentScope = scope;
    const cached = getFreshCachedCatalog(currentScope);
    if (cached) {
      setSources(cached);
      setError(null);
      setLoading(false);
      return;
    }

    let alive = true;
    setLoading(true);
    setError(null);

    let entry = catalogInFlight.get(currentScope);
    if (!entry) {
      const controller = new AbortController();
      const created: InFlightCatalog = {
        promise: Promise.resolve([]),
        controller,
        subscribers: 0,
      };
      created.promise = fetchDiscoverCatalog(controller.signal)
        .then((res) => {
          const list = res.sources ?? [];
          if (!controller.signal.aborted && CATALOG_CACHE_TTL_MS > 0) {
            catalogCache.set(currentScope, { sources: list, fetchedAt: Date.now() });
          }
          return list;
        })
        .finally(() => {
          if (catalogInFlight.get(currentScope) === created) {
            catalogInFlight.delete(currentScope);
          }
        });
      catalogInFlight.set(currentScope, created);
      entry = created;
    }

    const activeEntry = entry;
    activeEntry.subscribers += 1;
    let released = false;
    const releaseSubscriber = () => {
      if (released) return;
      released = true;
      activeEntry.subscribers = Math.max(0, activeEntry.subscribers - 1);
      if (activeEntry.subscribers === 0) {
        activeEntry.controller.abort();
        if (catalogInFlight.get(currentScope) === activeEntry) {
          catalogInFlight.delete(currentScope);
        }
      }
    };

    activeEntry.promise
      .then((list) => {
        if (!alive) return;
        setSources(list);
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (
          !alive ||
          activeEntry.controller.signal.aborted ||
          (err as Error)?.name === 'AbortError'
        ) {
          return;
        }
        setError(err);
        setLoading(false);
      });

    return () => {
      alive = false;
      releaseSubscriber();
    };
  }, [enabled, reloadNonce, scope]);

  const list = useMemo(() => sources ?? [], [sources]);
  const groups = useMemo(() => collectSourceGroups(list), [list]);
  return { sources: list, groups, loading, error, reload };
}
