// Search preferences shared by /search and the bookshelf "all" search, following 阅读Sigma
// (legado-E) `ui/book/search/SearchActivity.kt` + `SearchScope.kt`
// (https://github.com/Luoyacheng/legado-E, GPL-3.0): the precise-search toggle is a persisted
// preference, and a search scope is either all sources, one source group or one source.

import { useCallback, useEffect, useState } from 'react';
import { getBaseUrl } from '@/services/environment';
import * as bookroomSession from '@/services/bookroom/session';
import type { DiscoverSourceSummary } from '@/services/bookroom/discoverApi';

const PRECISION_KEY = 'legado-precision-search';

const getPrefsScopeSuffix = (): string => {
  const uid = bookroomSession.getSession?.()?.user?.id || 'anon';
  const base = getBaseUrl?.() || 'local';
  return `:${uid}@${base}`;
};

/** Legado `AppPattern.splitGroupRegex`. */
const GROUP_SPLIT_RE = /[,;，；]/;

export function splitSourceGroups(group: string | undefined): string[] {
  if (!group) return [];
  return group
    .split(GROUP_SPLIT_RE)
    .map((g) => g.trim())
    .filter(Boolean);
}

/** Distinct, sorted group names across the given sources. */
export function collectSourceGroups(sources: ReadonlyArray<DiscoverSourceSummary>): string[] {
  const groups = new Set<string>();
  for (const s of sources) {
    for (const g of splitSourceGroups(s.group)) groups.add(g);
  }
  return Array.from(groups).sort((a, b) => a.localeCompare(b));
}

export function loadPrecisionSearch(): boolean {
  try {
    const scopedKey = `${PRECISION_KEY}${getPrefsScopeSuffix()}`;
    const raw = localStorage.getItem(scopedKey);
    if (raw !== null) return raw === '1';
    return localStorage.getItem(PRECISION_KEY) === '1';
  } catch {
    return false;
  }
}

export function savePrecisionSearch(value: boolean): void {
  try {
    const scopedKey = `${PRECISION_KEY}${getPrefsScopeSuffix()}`;
    if (value) localStorage.setItem(scopedKey, '1');
    else localStorage.removeItem(scopedKey);
  } catch {
    /* best effort */
  }
}

/** Persisted Legado "Precise search" toggle (post-mount localStorage load avoids SSR hydration mismatch). */
export function usePrecisionSearch(): [boolean, (value: boolean) => void] {
  const [precision, setPrecisionState] = useState(false);
  useEffect(() => {
    setPrecisionState(loadPrecisionSearch());
  }, []);
  const setPrecision = useCallback((value: boolean) => {
    savePrecisionSearch(value);
    setPrecisionState(value);
  }, []);
  return [precision, setPrecision];
}

export type SearchScopeKind = 'all' | 'group' | 'source';

/**
 * Resolves a search scope value (`''` = all sources; otherwise a source id or a group name, as
 * accepted by the server's `scope` parameter) against the catalog.
 */
export function describeSearchScope(
  scope: string,
  sources: ReadonlyArray<DiscoverSourceSummary>,
): { kind: SearchScopeKind; name: string } {
  if (!scope) return { kind: 'all', name: '' };
  const source = sources.find((s) => s.id === scope);
  if (source) return { kind: 'source', name: source.name };
  return { kind: 'group', name: scope };
}

const HISTORY_STORAGE_KEY = 'legado-search-history';
const MAX_HISTORY_ITEMS = 30;

export function loadSearchHistory(): string[] {
  try {
    const scopedKey = `${HISTORY_STORAGE_KEY}${getPrefsScopeSuffix()}`;
    const raw = localStorage.getItem(scopedKey) ?? localStorage.getItem(HISTORY_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((x): x is string => typeof x === 'string' && x.trim().length > 0);
  } catch {
    return [];
  }
}

export function saveSearchHistory(items: string[]): void {
  try {
    const scopedKey = `${HISTORY_STORAGE_KEY}${getPrefsScopeSuffix()}`;
    localStorage.setItem(scopedKey, JSON.stringify(items.slice(0, MAX_HISTORY_ITEMS)));
  } catch {
    /* best effort */
  }
}

export function addSearchHistoryEntry(prev: string[], term: string): string[] {
  const clean = term.trim();
  if (!clean) return prev;
  const next = [clean, ...prev.filter((x) => x !== clean)].slice(0, MAX_HISTORY_ITEMS);
  saveSearchHistory(next);
  return next;
}

export function removeSearchHistoryEntry(prev: string[], term: string): string[] {
  const next = prev.filter((x) => x !== term);
  saveSearchHistory(next);
  return next;
}

export function clearSearchHistory(): string[] {
  saveSearchHistory([]);
  return [];
}
