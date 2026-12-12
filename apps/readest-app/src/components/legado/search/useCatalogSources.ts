import { useEffect, useMemo, useState } from 'react';
import { fetchDiscoverCatalog, type DiscoverSourceSummary } from '@/services/bookroom/discoverApi';
import { collectSourceGroups } from './searchPrefs';

/**
 * Catalog sources and their groups for search-scope selection. Loaded lazily when `enabled`
 * (e.g. when the scope dialog opens or a scope needs a display name); failures leave the lists
 * empty so the dialog still offers "All Sources".
 */
export function useCatalogSources(enabled: boolean): {
  sources: DiscoverSourceSummary[];
  groups: string[];
  loading: boolean;
} {
  const [sources, setSources] = useState<DiscoverSourceSummary[] | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!enabled || sources !== null) return;
    let alive = true;
    setLoading(true);
    fetchDiscoverCatalog()
      .then((res) => res.sources ?? [])
      .catch(() => [])
      .then((list) => {
        if (!alive) return;
        setSources(list);
        setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [enabled, sources]);

  const list = useMemo(() => sources ?? [], [sources]);
  const groups = useMemo(() => collectSourceGroups(list), [list]);
  return { sources: list, groups, loading };
}
