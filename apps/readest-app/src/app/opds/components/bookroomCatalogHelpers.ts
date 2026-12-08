import type { ServerBook } from '@/services/bookroom/api';
import type {
  ExploreCatalogResponse,
  ExploreFilterOption,
  ExploreKind,
  ExploreSource,
} from '@/services/bookroom/exploreClient';
import { isBrowsableExploreKind } from '@/app/library/components/ExploreKindGrid';
import type { RemoteSubSource } from '@/types/searchSource';

export type ExternalResultSortId = 'default' | 'title' | 'author' | 'size' | 'format';

export const ZLIB_FORMAT_BUBBLES = ['EPUB', 'PDF', 'MOBI', 'AZW3', 'TXT'] as const;
export const UAA_FORMAT_BUBBLES = ['TXT', 'EPUB'] as const;

export function isBrowseableExploreSource(
  catalog: Pick<ExploreCatalogResponse, 'mode'>,
  src: ExploreSource,
): boolean {
  if (src.hasKinds) return true;
  if (Array.isArray(src.kinds) && src.kinds.length > 0) return true;
  return catalog.mode === 'library' && src.kind === 'library';
}

export function normalizeServerBookFormat(item: ServerBook): ServerBook {
  const upper = item.format ? item.format.toUpperCase() : item.format;
  return upper === item.format ? item : { ...item, format: upper };
}

export function extractValuesFromKinds(kinds: ExploreKind[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const kind of kinds) {
    const val = kind.value ?? kind.default;
    if (val !== undefined && (val !== '' || (kind.chars ?? []).includes(''))) {
      const key = kind.title || kind.id;
      if (key) out[key] = val;
    }
  }
  return out;
}

export function pruneShadowedKindIds(
  values: Record<string, string>,
  kinds: ExploreKind[],
  authoritativeValues?: Record<string, string>,
): Record<string, string> {
  if (kinds.length === 0) return values;
  let next: Record<string, string> | null = null;
  for (const kind of kinds) {
    if (
      kind.title &&
      kind.id &&
      kind.id !== kind.title &&
      Object.hasOwn(values, kind.id) &&
      !(authoritativeValues && Object.hasOwn(authoritativeValues, kind.id))
    ) {
      if (!next) next = { ...values };
      delete next[kind.id];
    }
  }
  return next ?? values;
}

export function splitSourceGroups(group?: string): string[] {
  if (!group) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of group.split(/[,;，；]/)) {
    const trimmed = part.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

const CANONICAL_BOOK_SOURCE_LABELS = new Set([
  'book source',
  '阅读书源',
  '閱讀書源',
  '书源',
  '書源',
]);

/**
 * Formats the secondary badge next to an explore source's title without duplicating the
 * localized type label (e.g. prevents `阅读书源 · 阅读书源` or `Book Source · Book Source`)
 * or repeating the source's own name.
 */
export function formatExploreSourceBadge(
  kind: string,
  typeLabel: string,
  group?: string,
  sourceName?: string,
): string | undefined {
  const normalizedType = typeLabel.trim().toLowerCase();
  const normalizedName = sourceName?.trim().toLowerCase() ?? '';
  const distinctGroups = splitSourceGroups(group).filter((part) => {
    const lower = part.trim().toLowerCase();
    if (!lower) return false;
    if (lower === normalizedType) return false;
    if (normalizedName && lower === normalizedName) return false;
    if (kind === 'legado' && CANONICAL_BOOK_SOURCE_LABELS.has(lower)) return false;
    return true;
  });

  if (kind === 'legado') {
    if (distinctGroups.length > 0) {
      return `${typeLabel} · ${distinctGroups.join(' / ')}`;
    }
    return typeLabel.trim() || undefined;
  }

  return distinctGroups.length > 0 ? distinctGroups.join(' / ') : undefined;
}

export function countBrowsableKinds(kinds: ExploreKind[] | undefined): number | undefined {
  if (!kinds) return undefined;
  return kinds.filter((k) => isBrowsableExploreKind(k) || Boolean(k.error)).length;
}

export function hasInteractiveActionKinds(kinds: ExploreKind[] | undefined): boolean {
  if (!kinds || kinds.length === 0) return false;
  return kinds.some(
    (k) =>
      !k.error &&
      (k.type === 'text' || k.type === 'toggle' || k.type === 'select' || k.type === 'button'),
  );
}

export function isSubSourceCallable(sub: RemoteSubSource): boolean {
  if (!sub.enabled) return false;
  if (sub.status === 'disabled' || sub.status === 'unavailable') return false;
  return sub.supportsSearch !== false;
}

export function extractPrimaryShelfOptions(
  catalog: ExploreCatalogResponse | null,
  fallbackShelves?: ReadonlyArray<{ path: string; totalCount?: number; count?: number }>,
): ExploreFilterOption[] {
  const fromFilter = catalog?.filters?.find((f) => f.key === 'shelf')?.options;
  if (fromFilter && fromFilter.length > 0) {
    return [...fromFilter].sort(
      (a, b) => (b.count ?? 0) - (a.count ?? 0) || a.label.localeCompare(b.label),
    );
  }
  const fromKinds: ExploreFilterOption[] = [];
  for (const src of catalog?.sources ?? []) {
    for (const k of src.kinds ?? []) {
      if (k.id.startsWith('shelf:') || k.filterKey === 'shelf') {
        const val = k.filterValue ?? k.id.slice('shelf:'.length);
        if (val) {
          fromKinds.push({ value: val, label: k.displayName || k.title || val });
        }
      }
    }
  }
  if (fromKinds.length > 0) return fromKinds;
  if (fallbackShelves && fallbackShelves.length > 0) {
    return [...fallbackShelves]
      .map((s) => ({
        value: s.path,
        label: s.path,
        count: typeof s.totalCount === 'number' ? s.totalCount : s.count,
      }))
      .sort((a, b) => (b.count ?? 0) - (a.count ?? 0) || a.label.localeCompare(b.label));
  }
  return [];
}

export function extractPrimaryTagOptions(
  catalog: ExploreCatalogResponse | null,
  fallbackTags?: ReadonlyArray<{ name: string; count?: number }>,
): ExploreFilterOption[] {
  const fromFilter = catalog?.filters?.find((f) => f.key === 'tag')?.options;
  if (fromFilter && fromFilter.length > 0) {
    return [...fromFilter].sort(
      (a, b) => (b.count ?? 0) - (a.count ?? 0) || a.label.localeCompare(b.label),
    );
  }
  const fromKinds: ExploreFilterOption[] = [];
  for (const src of catalog?.sources ?? []) {
    for (const k of src.kinds ?? []) {
      if (k.id.startsWith('tag:') || k.filterKey === 'tag') {
        const val = k.filterValue ?? k.id.slice('tag:'.length);
        if (val) {
          fromKinds.push({ value: val, label: k.displayName || k.title || val });
        }
      }
    }
  }
  if (fromKinds.length > 0) return fromKinds;
  if (fallbackTags && fallbackTags.length > 0) {
    return [...fallbackTags]
      .map((t) => ({ value: t.name, label: t.name, count: t.count }))
      .sort((a, b) => (b.count ?? 0) - (a.count ?? 0) || a.label.localeCompare(b.label));
  }
  return [];
}

export function sortExternalResultRows<T extends { item: ServerBook }>(
  rows: T[],
  sortBy: ExternalResultSortId,
  ascending: boolean,
): T[] {
  if (sortBy === 'default' || rows.length <= 1) return rows;
  const dir = ascending ? 1 : -1;
  return [...rows].sort((a, b) => {
    let cmp = 0;
    switch (sortBy) {
      case 'title':
        cmp = (a.item.title || '').localeCompare(b.item.title || '');
        break;
      case 'author':
        cmp = (a.item.authors?.[0] || '').localeCompare(b.item.authors?.[0] || '');
        break;
      case 'size':
        cmp = (a.item.size || 0) - (b.item.size || 0);
        break;
      case 'format':
        cmp = (a.item.format || '').localeCompare(b.item.format || '');
        break;
    }
    if (cmp !== 0) return cmp * dir;
    return (a.item.title || '').localeCompare(b.item.title || '');
  });
}

export function readCollapsePreference(key: string, fallback: boolean): boolean {
  if (typeof window === 'undefined') return fallback;
  try {
    const raw = window.localStorage.getItem(key);
    if (raw === '1' || raw === 'true') return true;
    if (raw === '0' || raw === 'false') return false;
  } catch {
    // Ignore storage access errors.
  }
  return fallback;
}

export function writeCollapsePreference(key: string, collapsed: boolean): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(key, collapsed ? '1' : '0');
  } catch {
    // Ignore storage access errors.
  }
}
