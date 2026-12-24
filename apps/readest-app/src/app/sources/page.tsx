'use client';

// Ported from 阅读Sigma (legado-E) `ui/book/source/manage/BookSourceActivity.kt`,
// `BookSourceAdapter.kt`, `BookSourceViewModel.kt`, `BookSourceSort.kt`,
// `res/layout/activity_book_source.xml` and `res/menu/book_source.xml`
// (https://github.com/Luoyacheng/legado-E, GPL-3.0): search box, Sort / Groups submenus,
// local / online import, group-by-domain, the checkable source list with its item menu, the
// selection action bar and the CheckSourceService progress snackbar. The list is paged by the
// BookRoom server instead of a local Room flow.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { MdClose } from 'react-icons/md';
import Dialog from '@/components/Dialog';
import MenuItem from '@/components/MenuItem';
import LegadoToolbar from '@/components/legado/LegadoToolbar';
import ImportPreviewDialog from '@/components/legado/ImportPreviewDialog';
import SourceLoginDialog from '@/components/legado/SourceLoginDialog';
import { invalidateCatalogSourcesCache } from '@/components/legado/search/useCatalogSources';
import BookSourceRow, {
  type BookSourceCheckBadge,
  type BookSourceRowAction,
} from '@/components/legado/sources/BookSourceRow';
import CheckSourceConfigDialog, {
  type CheckSourceConfig,
} from '@/components/legado/sources/CheckSourceConfigDialog';
import GroupManageDialog from '@/components/legado/sources/GroupManageDialog';
import SourceGroupPromptDialog from '@/components/legado/sources/SourceGroupPromptDialog';
import SourceSelectionBar, {
  type SourceSelectionAction,
} from '@/components/legado/sources/SourceSelectionBar';
import { useEnv } from '@/context/EnvContext';
import { useAppRouter } from '@/hooks/useAppRouter';
import { useTranslation } from '@/hooks/useTranslation';
import {
  DiscoverApiError,
  batchLegadoSources,
  deleteLegadoSource,
  exportSelectedLegadoSources,
  listLegadoSourceGroups,
  listLegadoSourceIds,
  listLegadoSourcesSummary,
  patchLegadoSource,
  streamLegadoSourceCheck,
  type LegadoGroupCount,
  type LegadoSourceBatchAction,
  type LegadoSourceListFilter,
  type LegadoSourcePatch,
  type LegadoSourceSort,
  type LegadoSourceSummary,
  type LegadoSourceTypeFilter,
} from '@/services/bookroom/discoverApi';
import { friendlyErrorMessage } from '@/services/bookroom/friendlyError';
import { eventDispatcher } from '@/utils/event';

const PAGE_SIZE = 80;
const SEARCH_DEBOUNCE_MS = 180;
const CHECK_REFRESH_MS = 300;

type SortOrder = 'asc' | 'desc';
type ImportMode = 'file' | 'url';
/** `more`: next page; `window`: re-read every loaded row. */
type LoadMode = 'reset' | 'more' | 'window';

interface ListQuery {
  q: string;
  filter: LegadoSourceListFilter | null;
  sourceType: LegadoSourceTypeFilter | null;
  group: string | null;
  subId: string | null;
  sort: LegadoSourceSort;
  order: SortOrder;
}

const SOURCE_LIST_FILTERS: LegadoSourceListFilter[] = [
  'enabled',
  'disabled',
  'needLogin',
  'noGroup',
  'enabledExplore',
  'disabledExplore',
];

const parseSourceTypeParam = (raw: string | null): LegadoSourceTypeFilter | null => {
  if (raw === '0') return 0;
  if (raw === '1') return 1;
  if (raw === '3') return 3;
  return null;
};

/** `/sources?subId=…&filter=enabled&sourceType=1` deep link from notices. */
function initialListQuery(): ListQuery {
  const base: ListQuery = {
    q: '',
    filter: null,
    sourceType: null,
    group: null,
    subId: null,
    sort: 'manual',
    order: 'asc',
  };
  if (typeof window === 'undefined') return base;
  const params = new URLSearchParams(window.location.search);
  const filter = params.get('filter');
  return {
    ...base,
    subId: params.get('subId'),
    sourceType: parseSourceTypeParam(params.get('sourceType')),
    filter: SOURCE_LIST_FILTERS.includes(filter as LegadoSourceListFilter)
      ? (filter as LegadoSourceListFilter)
      : null,
  };
}

interface CheckProgress {
  ids: Set<string>;
  done: number;
  total: number;
  name: string;
}

interface ConfirmState {
  message: string;
  onConfirm: () => void;
}

/** Legado `NetworkUtils.getSubDomainOrNull` stand-in for the domain section headers. */
function sourceHost(url: string): string {
  try {
    return new URL(url.split(',')[0]!.trim()).hostname.replace(/^www\./, '') || '#';
  } catch {
    return '#';
  }
}

function dedupeById(items: LegadoSourceSummary[]): LegadoSourceSummary[] {
  const seen = new Set<string>();
  return items.filter((s) => {
    if (seen.has(s.sourceId)) return false;
    seen.add(s.sourceId);
    return true;
  });
}

export default function SourcesPage() {
  const _ = useTranslation();
  const router = useAppRouter();
  const { appService } = useEnv();

  const [searchText, setSearchText] = useState('');
  const [query, setQuery] = useState<ListQuery>(initialListQuery);
  const [groupByDomain, setGroupByDomain] = useState(false);

  const [items, setItems] = useState<LegadoSourceSummary[]>([]);
  const [total, setTotal] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [forbidden, setForbidden] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [groups, setGroups] = useState<LegadoGroupCount[]>([]);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [busy, setBusy] = useState(false);

  const [confirm, setConfirm] = useState<ConfirmState | null>(null);
  const [groupPrompt, setGroupPrompt] = useState<'addGroup' | 'removeGroup' | null>(null);
  const [groupManageOpen, setGroupManageOpen] = useState(false);
  const [importMode, setImportMode] = useState<ImportMode | null>(null);
  const [loginSource, setLoginSource] = useState<LegadoSourceSummary | null>(null);
  const [checkConfigOpen, setCheckConfigOpen] = useState(false);
  const [checkProgress, setCheckProgress] = useState<CheckProgress | null>(null);
  const [checkResults, setCheckResults] = useState<Map<string, BookSourceCheckBadge>>(
    () => new Map(),
  );

  const reqRef = useRef(0);
  const offsetRef = useRef(0);
  /** Set when an in-place edit may have shifted server ordering; the next page re-syncs. */
  const dirtyRef = useRef(false);
  const itemsRef = useRef<LegadoSourceSummary[]>([]);
  const queryRef = useRef(query);
  const querySeqRef = useRef(0);
  const selectionSeqRef = useRef(0);
  const busyRef = useRef(false);
  const unmountedRef = useRef(false);
  const patchQueuesRef = useRef<Map<string, Promise<void>>>(new Map());
  const pendingPatchesRef = useRef<Map<string, LegadoSourcePatch>>(new Map());
  const checkAbortRef = useRef<AbortController | null>(null);
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null);
  const sentinelRef = useRef<HTMLDivElement>(null);
  const tRef = useRef(_);
  tRef.current = _;

  const toast = useCallback((message: string, type: 'info' | 'error' = 'info') => {
    void eventDispatcher.dispatch('toast', { type, message });
  }, []);

  const commitItems = useCallback((next: LegadoSourceSummary[]) => {
    itemsRef.current = next;
    setItems(next);
  }, []);

  const applyPendingPatches = useCallback((list: LegadoSourceSummary[]): LegadoSourceSummary[] => {
    if (pendingPatchesRef.current.size === 0) return list;
    return list.map((item) => {
      const patch = pendingPatchesRef.current.get(item.sourceId);
      return patch ? { ...item, ...patch } : item;
    });
  }, []);

  const load = useCallback(
    async (mode: LoadMode): Promise<LegadoSourceSummary[] | null> => {
      const reqId = ++reqRef.current;
      const q = queryRef.current;
      setLoadingMore(mode === 'more');
      setLoadMoreError(null);
      if (mode === 'reset') setLoading(true);
      const fresh = mode === 'reset' || mode === 'window' || dirtyRef.current;
      const loaded = offsetRef.current;
      let cursor = fresh ? 0 : loaded;
      const target =
        mode === 'reset'
          ? PAGE_SIZE
          : mode === 'window'
            ? Math.max(loaded, PAGE_SIZE)
            : loaded + PAGE_SIZE;
      try {
        const fetched: LegadoSourceSummary[] = [];
        let latestTotal: number | null = null;
        const singlePage = mode === 'reset' || (mode === 'more' && !fresh);
        while (cursor < target && (latestTotal === null || cursor < latestTotal)) {
          const remainingWindow = Math.max(PAGE_SIZE, target - cursor);
          const batchLimit = fresh ? Math.min(200, remainingWindow) : PAGE_SIZE;
          const res = await listLegadoSourcesSummary({
            limit: batchLimit,
            offset: cursor,
            q: q.q.trim() || undefined,
            filter: q.filter ?? undefined,
            sourceType: q.sourceType ?? undefined,
            group: q.group ?? undefined,
            subId: q.subId ?? undefined,
            sort: q.sort,
            order: q.order,
          });
          if (unmountedRef.current || reqId !== reqRef.current) return null;
          latestTotal = res.total;
          if (res.items.length === 0) break;
          fetched.push(...res.items);
          cursor += res.items.length;
          if (singlePage || res.items.length < batchLimit) break;
        }
        const next = applyPendingPatches(
          dedupeById(fresh ? fetched : [...itemsRef.current, ...fetched]),
        );
        const nextTotal = latestTotal ?? next.length;
        dirtyRef.current = patchQueuesRef.current.size > 0;
        offsetRef.current = cursor;
        commitItems(next);
        setTotal(nextTotal);
        setHasMore(cursor < nextTotal);
        setForbidden(false);
        setError(null);
        return next;
      } catch (err) {
        if (!unmountedRef.current && reqId === reqRef.current) {
          const msg = friendlyErrorMessage(tRef.current, err);
          if (err instanceof DiscoverApiError && err.status === 403) {
            setForbidden(true);
          } else if (itemsRef.current.length === 0) {
            setError(msg);
          } else if (mode === 'more') {
            setLoadMoreError(msg);
          } else {
            toast(msg, 'error');
          }
        }
        return null;
      } finally {
        if (!unmountedRef.current && reqId === reqRef.current) {
          setLoadingMore(false);
          setLoading(false);
        }
      }
    },
    [applyPendingPatches, commitItems, toast],
  );

  const refreshGroups = useCallback(async () => {
    try {
      const next = await listLegadoSourceGroups();
      if (unmountedRef.current) return;
      setGroups((prev) =>
        prev.length === next.length &&
        prev.every((g, i) => g.name === next[i]?.name && g.count === next[i]?.count)
          ? prev
          : next,
      );
    } catch {
      // The Groups submenu keeps its last list; the page itself reports load failures.
    }
  }, []);

  useEffect(() => {
    querySeqRef.current += 1;
    selectionSeqRef.current += 1;
    queryRef.current = query;
    setSelected((prev) => (prev.size === 0 ? prev : new Set()));
    void load('reset');
  }, [query, load]);

  useEffect(() => {
    void refreshGroups();
  }, [refreshGroups]);

  useEffect(() => {
    const timer = setTimeout(() => {
      setQuery((prev) => (prev.q === searchText ? prev : { ...prev, q: searchText }));
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [searchText]);

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      checkAbortRef.current?.abort();
    };
  }, []);

  const loadMore = useCallback(() => {
    void load('more');
  }, [load]);

  useEffect(() => {
    const el = sentinelRef.current;
    if (
      !el ||
      !hasMore ||
      loadingMore ||
      loadMoreError ||
      typeof IntersectionObserver === 'undefined'
    ) {
      return;
    }
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) loadMore();
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [hasMore, loadingMore, loadMoreError, loadMore]);

  // ───────────── toolbar menu ─────────────

  const setSort = useCallback((sort: LegadoSourceSort) => {
    if (sort !== 'url') setGroupByDomain(false);
    setQuery((prev) => ({ ...prev, sort }));
  }, []);

  const setFilter = useCallback(
    (filter: LegadoSourceListFilter | null, group: string | null = null) => {
      setQuery((prev) => ({ ...prev, filter, group }));
    },
    [],
  );

  const toggleGroupByDomain = useCallback(() => {
    if (!groupByDomain) setQuery((prev) => ({ ...prev, sort: 'url' }));
    setGroupByDomain(!groupByDomain);
  }, [groupByDomain]);

  const sortOptions: Array<[LegadoSourceSort, string]> = [
    ['manual', _('Sort manually')],
    ['smart', _('Sort automatically')],
    ['name', _('Sort by name')],
    ['url', _('Sort by URL')],
    ['updateTime', _('Sort by update time')],
    ['respondTime', _('Sort by respond time')],
    ['enabled', _('Is enabled')],
  ];
  const filterOptions: Array<[LegadoSourceListFilter, string]> = [
    ['enabled', _('Enabled')],
    ['disabled', _('Disabled')],
    ['needLogin', _('need login')],
    ['noGroup', _('Ungrouped')],
    ['enabledExplore', _('Discovery Enabled')],
    ['disabledExplore', _('Discovery Disabled')],
  ];
  const activeFilterLabel = query.group
    ? query.group
    : filterOptions.find(([key]) => key === query.filter)?.[1];

  const menu = (
    <>
      <MenuItem label={_('Sort')} noIcon detailsOpen={false}>
        <ul className='flex flex-col ps-1'>
          <MenuItem
            label={_('Descend order')}
            toggled={query.order === 'desc'}
            transient
            onClick={() =>
              setQuery((prev) => ({ ...prev, order: prev.order === 'desc' ? 'asc' : 'desc' }))
            }
          />
          {sortOptions.map(([key, label]) => (
            <MenuItem
              key={key}
              label={label}
              toggled={query.sort === key}
              transient
              onClick={() => setSort(key)}
            />
          ))}
        </ul>
      </MenuItem>
      <MenuItem label={_('Groups')} noIcon detailsOpen={false}>
        <ul className='flex flex-col ps-1'>
          <MenuItem
            label={_('Group management')}
            noIcon
            transient
            onClick={() => setGroupManageOpen(true)}
          />
          {filterOptions.map(([key, label]) => (
            <MenuItem key={key} label={label} noIcon transient onClick={() => setFilter(key)} />
          ))}
          {groups.map((g) => (
            <MenuItem
              key={`group:${g.name}`}
              label={g.name}
              noIcon
              transient
              onClick={() => setFilter(null, g.name)}
            />
          ))}
        </ul>
      </MenuItem>
      <MenuItem label={_('Import local')} noIcon transient onClick={() => setImportMode('file')} />
      <MenuItem label={_('Import online')} noIcon transient onClick={() => setImportMode('url')} />
      <MenuItem
        label={_('Group sources by domain')}
        toggled={groupByDomain}
        transient
        onClick={toggleGroupByDomain}
      />
    </>
  );

  // ───────────── row actions ─────────────

  const updateItem = useCallback(
    (sourceId: string, patch: Partial<LegadoSourceSummary>) => {
      commitItems(itemsRef.current.map((s) => (s.sourceId === sourceId ? { ...s, ...patch } : s)));
    },
    [commitItems],
  );

  const handleToggleSelect = useCallback((sourceId: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (!next.delete(sourceId)) next.add(sourceId);
      return next;
    });
  }, []);

  const toSourceListQuery = (q: ListQuery) => ({
    q: q.q.trim() || undefined,
    filter: q.filter ?? undefined,
    sourceType: q.sourceType ?? undefined,
    group: q.group ?? undefined,
    subId: q.subId ?? undefined,
    sort: q.sort,
    order: q.order,
  });

  const enqueueSourcePatch = useCallback(
    (sourceId: string, patch: LegadoSourcePatch, rollback: LegadoSourcePatch) => {
      pendingPatchesRef.current.set(sourceId, {
        ...pendingPatchesRef.current.get(sourceId),
        ...patch,
      });
      const prevChain = patchQueuesRef.current.get(sourceId) ?? Promise.resolve();
      const nextChain = prevChain
        .catch(() => {})
        .then(async () => {
          try {
            const updated = await patchLegadoSource(sourceId, patch);
            if (!unmountedRef.current && patchQueuesRef.current.get(sourceId) === nextChain) {
              updateItem(sourceId, {
                enabled: updated.enabled,
                enabledExplore: updated.enabledExplore,
              });
            }
          } catch (err) {
            if (!unmountedRef.current) {
              if (patchQueuesRef.current.get(sourceId) === nextChain) {
                updateItem(sourceId, rollback);
              }
              toast(friendlyErrorMessage(tRef.current, err), 'error');
            }
          }
        })
        .finally(() => {
          if (patchQueuesRef.current.get(sourceId) === nextChain) {
            patchQueuesRef.current.delete(sourceId);
            pendingPatchesRef.current.delete(sourceId);
          }
        });
      patchQueuesRef.current.set(sourceId, nextChain);
      return nextChain;
    },
    [updateItem, toast],
  );

  const handleToggleEnabled = useCallback(
    (source: LegadoSourceSummary, enabled: boolean) => {
      if (busyRef.current) return;
      dirtyRef.current = true;
      updateItem(source.sourceId, { enabled });
      void enqueueSourcePatch(source.sourceId, { enabled }, { enabled: !enabled });
    },
    [updateItem, enqueueSourcePatch],
  );

  const runBatch = useCallback(
    async (ids: string[], action: LegadoSourceBatchAction, group?: string) => {
      if (ids.length === 0 || busyRef.current) return;
      busyRef.current = true;
      setBusy(true);
      const qSeq = querySeqRef.current;
      try {
        const inFlight = ids
          .map((id) => patchQueuesRef.current.get(id))
          .filter((p): p is Promise<void> => Boolean(p));
        if (inFlight.length > 0) {
          await Promise.allSettled(inFlight);
        }
        if (unmountedRef.current || qSeq !== querySeqRef.current) return;
        await batchLegadoSources(ids, action, group);
        if (unmountedRef.current || qSeq !== querySeqRef.current) return;
        const membershipChanged =
          action === 'delete' ||
          action === 'enable' ||
          action === 'disable' ||
          action === 'enableExplore' ||
          action === 'disableExplore' ||
          action === 'addGroup' ||
          action === 'removeGroup' ||
          action === 'clearInvalidGroups';
        const activeFilter = queryRef.current.filter || queryRef.current.group;
        const idsPromise =
          action !== 'delete' && membershipChanged && activeFilter
            ? listLegadoSourceIds(toSourceListQuery(queryRef.current)).catch(() => null)
            : Promise.resolve(null);
        const [refreshed, idRes] = await Promise.all([load('window'), idsPromise]);
        if (unmountedRef.current || qSeq !== querySeqRef.current) return;
        if (action === 'delete') {
          const deletedSet = new Set(ids);
          setSelected((prev) => {
            const kept = [...prev].filter((id) => !deletedSet.has(id));
            return kept.length === prev.size ? prev : new Set(kept);
          });
        } else if (membershipChanged) {
          if (activeFilter) {
            const matchingIds = idRes
              ? new Set(idRes.ids)
              : refreshed
                ? new Set(refreshed.map((s) => s.sourceId))
                : null;
            if (matchingIds) {
              setSelected((prev) => {
                const kept = [...prev].filter((id) => matchingIds.has(id));
                return kept.length === prev.size ? prev : new Set(kept);
              });
            }
          } else {
            setSelected((prev) => (prev.size === 0 ? prev : new Set()));
          }
        }
        if (
          action === 'addGroup' ||
          action === 'removeGroup' ||
          action === 'delete' ||
          action === 'clearInvalidGroups'
        ) {
          void refreshGroups();
        }
      } catch (err) {
        if (!unmountedRef.current) {
          toast(friendlyErrorMessage(tRef.current, err), 'error');
        }
      } finally {
        busyRef.current = false;
        if (!unmountedRef.current) {
          setBusy(false);
        }
      }
    },
    [load, refreshGroups, toast],
  );

  const deleteOne = useCallback(
    async (source: LegadoSourceSummary) => {
      if (busyRef.current) return;
      try {
        const pendingPatch = patchQueuesRef.current.get(source.sourceId);
        if (pendingPatch) await pendingPatch.catch(() => {});
        await deleteLegadoSource(source.sourceId);
        // Invalidate any in-flight list/load-more request so a stale page never resurrects this row.
        reqRef.current += 1;
        if (unmountedRef.current) return;
        setLoadingMore(false);
        commitItems(itemsRef.current.filter((s) => s.sourceId !== source.sourceId));
        offsetRef.current = Math.max(0, offsetRef.current - 1);
        setTotal((t) => Math.max(0, t - 1));
        setSelected((prev) => {
          if (!prev.has(source.sourceId)) return prev;
          const next = new Set(prev);
          next.delete(source.sourceId);
          return next;
        });
        void refreshGroups();
      } catch (err) {
        if (!unmountedRef.current) {
          toast(friendlyErrorMessage(tRef.current, err), 'error');
        }
      }
    },
    [commitItems, refreshGroups, toast],
  );

  const descending = query.order === 'desc';
  const handleRowAction = useCallback(
    (action: BookSourceRowAction, source: LegadoSourceSummary) => {
      switch (action) {
        case 'open':
          router.push(`/sources/edit?id=${encodeURIComponent(source.sourceId)}`);
          break;
        case 'toTop':
          void runBatch([source.sourceId], descending ? 'toBottom' : 'toTop');
          break;
        case 'toBottom':
          void runBatch([source.sourceId], descending ? 'toTop' : 'toBottom');
          break;
        case 'login':
          setLoginSource(source);
          break;
        case 'search':
          router.push(`/search?scope=${encodeURIComponent(source.sourceId)}`);
          break;
        case 'delete':
          setConfirm({
            message: `${tRef.current('Delete this item?')}\n${source.bookSourceName}`,
            onConfirm: () => void deleteOne(source),
          });
          break;
        case 'clearInvalidGroups':
          void runBatch([source.sourceId], 'clearInvalidGroups');
          break;
        case 'toggleExplore': {
          const enabledExplore = !source.enabledExplore;
          dirtyRef.current = true;
          updateItem(source.sourceId, { enabledExplore });
          void enqueueSourcePatch(
            source.sourceId,
            { enabledExplore },
            { enabledExplore: !enabledExplore },
          );
          break;
        }
      }
    },
    [router, runBatch, descending, deleteOne, updateItem, enqueueSourcePatch],
  );

  // ───────────── selection ─────────────

  const selectedIds = useMemo(() => {
    const onPage = items.filter((s) => selected.has(s.sourceId)).map((s) => s.sourceId);
    const onPageIds = new Set(onPage);
    return [...onPage, ...[...selected].filter((id) => !onPageIds.has(id))];
  }, [items, selected]);

  const handleSelectAll = useCallback(
    async (selectAll: boolean) => {
      selectionSeqRef.current += 1;
      if (!selectAll) {
        setSelected(new Set());
        return;
      }
      const qSeq = querySeqRef.current;
      const selSeq = selectionSeqRef.current;
      try {
        const res = await listLegadoSourceIds(toSourceListQuery(queryRef.current));
        if (qSeq !== querySeqRef.current || selSeq !== selectionSeqRef.current) return;
        setSelected(new Set(res.ids));
      } catch (err) {
        if (qSeq === querySeqRef.current && selSeq === selectionSeqRef.current) {
          toast(friendlyErrorMessage(tRef.current, err), 'error');
        }
      }
    },
    [toast],
  );

  const handleInvert = useCallback(async () => {
    const qSeq = querySeqRef.current;
    const selSeq = ++selectionSeqRef.current;
    try {
      const res = await listLegadoSourceIds(toSourceListQuery(queryRef.current));
      if (qSeq !== querySeqRef.current || selSeq !== selectionSeqRef.current) return;
      setSelected((prev) => new Set(res.ids.filter((id) => !prev.has(id))));
    } catch (err) {
      if (qSeq === querySeqRef.current && selSeq === selectionSeqRef.current) {
        toast(friendlyErrorMessage(tRef.current, err), 'error');
      }
    }
  }, [toast]);

  const handleDeleteSelected = useCallback(() => {
    const ids = selectedIds;
    if (ids.length === 0) return;
    setConfirm({
      message: tRef.current('Delete {{count}} selected sources?', { count: ids.length }),
      onConfirm: () => void runBatch(ids, 'delete'),
    });
  }, [selectedIds, runBatch]);

  const exportSelected = useCallback(
    async (ids: string[]) => {
      if (busyRef.current) return;
      busyRef.current = true;
      setBusy(true);
      try {
        const text = await exportSelectedLegadoSources(ids);
        const saved = await appService?.saveFile('bookSource.json', text, {
          mimeType: 'application/json',
        });
        if (saved && !unmountedRef.current) toast(tRef.current('export success'));
      } catch (err) {
        if (!unmountedRef.current) toast(friendlyErrorMessage(tRef.current, err), 'error');
      } finally {
        busyRef.current = false;
        if (!unmountedRef.current) setBusy(false);
      }
    },
    [appService, toast],
  );

  const handleSelectInterval = useCallback(async () => {
    const qSeq = querySeqRef.current;
    let list = itemsRef.current;
    if (dirtyRef.current) {
      const refreshed = await load('window');
      if (!refreshed || unmountedRef.current || qSeq !== querySeqRef.current) return;
      list = refreshed;
    }
    setSelected((prev) => {
      const first = list.findIndex((s) => prev.has(s.sourceId));
      if (first < 0) return prev;
      const last = list.findLastIndex((s) => prev.has(s.sourceId));
      const next = new Set(prev);
      for (const s of list.slice(first, last + 1)) next.add(s.sourceId);
      return next;
    });
  }, [load]);

  const handleSelectionAction = useCallback(
    (action: SourceSelectionAction) => {
      switch (action) {
        case 'enable':
        case 'disable':
        case 'enableExplore':
        case 'disableExplore':
        case 'toTop':
        case 'toBottom':
          void runBatch(selectedIds, action);
          break;
        case 'addGroup':
        case 'removeGroup':
          setGroupPrompt(action);
          break;
        case 'export':
          void exportSelected(selectedIds);
          break;
        case 'check':
          if (!checkAbortRef.current) setCheckConfigOpen(true);
          break;
        case 'clearInvalidGroups':
          void runBatch(selectedIds, 'clearInvalidGroups');
          break;
        case 'selectInterval': {
          void handleSelectInterval();
          break;
        }
      }
    },
    [runBatch, selectedIds, exportSelected, handleSelectInterval],
  );

  // ───────────── check (CheckSourceService) ─────────────

  const handleStartCheck = useCallback(
    async (config: CheckSourceConfig) => {
      if (checkAbortRef.current) return;
      setCheckConfigOpen(false);
      const ids = selectedIds;
      if (ids.length === 0) return;
      const controller = new AbortController();
      checkAbortRef.current = controller;
      const idSet = new Set(ids);
      const pending = new Map<string, BookSourceCheckBadge>();
      let progress: CheckProgress = { ids: idSet, done: 0, total: ids.length, name: '' };
      const outcome: {
        summary?: {
          passed: number;
          failed: number;
          truncated?: boolean;
          remaining?: number;
          failedPersist?: number;
        };
      } = {};
      setCheckResults((prev) => new Map([...prev].filter(([id]) => !idSet.has(id))));
      setCheckProgress(progress);
      // Legado refreshes check messages every 300 ms rather than per event.
      const flush = () => {
        if (unmountedRef.current) return;
        setCheckProgress(progress);
        if (pending.size === 0) return;
        const batch = new Map(pending);
        pending.clear();
        setCheckResults((prev) => new Map([...prev, ...batch]));
      };
      const timer = setInterval(flush, CHECK_REFRESH_MS);
      try {
        await streamLegadoSourceCheck(
          { ids, ...config },
          (event) => {
            if (event.type === 'progress') {
              progress = {
                ids: idSet,
                done: event.done,
                total: event.total,
                name: event.sourceName ?? '',
              };
            } else if (event.type === 'result') {
              pending.set(event.sourceId, { ok: event.ok, invalidGroups: event.invalidGroups });
            } else {
              outcome.summary = {
                passed: event.passed,
                failed: event.failed,
                truncated: event.truncated,
                remaining: event.remaining,
                failedPersist: event.failedPersist,
              };
            }
          },
          controller.signal,
        );
      } catch (err) {
        if (!controller.signal.aborted && !unmountedRef.current) {
          toast(friendlyErrorMessage(tRef.current, err), 'error');
        }
      } finally {
        clearInterval(timer);
        if (checkAbortRef.current === controller) checkAbortRef.current = null;
        if (!unmountedRef.current) {
          flush();
          setCheckProgress(null);
        }
      }
      if (unmountedRef.current) return;
      if (outcome.summary) {
        const { passed, failed, truncated, remaining, failedPersist } = outcome.summary;
        const parts = [
          tRef.current('Check finished: {{passed}} passed, {{failed}} failed', {
            passed,
            failed,
          }),
        ];
        const hasWarning = Boolean(truncated || (remaining ?? 0) > 0 || (failedPersist ?? 0) > 0);
        if (truncated || (remaining ?? 0) > 0) {
          parts.push(
            (remaining ?? 0) > 0
              ? tRef.current('{{count}} remaining (stopped early)', { count: remaining ?? 0 })
              : tRef.current('Stopped early (truncated)'),
          );
        }
        if ((failedPersist ?? 0) > 0) {
          parts.push(tRef.current('{{count}} failed to save', { count: failedPersist ?? 0 }));
        }
        toast(parts.join('; '), hasWarning ? 'error' : 'info');
      }
      void load('window');
      void refreshGroups();
    },
    [selectedIds, load, refreshGroups, toast],
  );

  const stopCheck = useCallback(() => {
    checkAbortRef.current?.abort();
  }, []);

  // ───────────── render ─────────────

  const showHosts = groupByDomain && query.sort === 'url';
  const hosts = useMemo(
    () => (showHosts ? items.map((s) => sourceHost(s.bookSourceUrl)) : null),
    [showHosts, items],
  );
  const groupNames = useMemo(() => groups.map((g) => g.name), [groups]);

  const handleGroupChanged = useCallback(() => {
    invalidateCatalogSourcesCache();
    void load('window');
    void refreshGroups();
  }, [load, refreshGroups]);

  const handleImported = useCallback(
    (imported: number) => {
      invalidateCatalogSourcesCache();
      setSelected(new Set());
      toast(tRef.current('Imported {{count}} sources', { count: imported }));
      void load('reset');
      void refreshGroups();
    },
    [load, refreshGroups, toast],
  );

  if (forbidden) {
    return (
      <div className='bg-base-100 flex h-dvh flex-col'>
        <LegadoToolbar title={_('Book sources')} />
        <div className='text-base-content/70 flex flex-1 items-center justify-center p-6 text-center text-sm'>
          {_('Administrator permission required')}
        </div>
      </div>
    );
  }

  const searchBox = (
    <input
      type='search'
      value={searchText}
      onChange={(e) => setSearchText(e.target.value)}
      placeholder={_('Search book sources')}
      aria-label={_('Search book sources')}
      className='input input-sm input-bordered w-full max-w-xs min-w-0'
    />
  );

  return (
    <div className='bg-base-100 flex h-dvh flex-col'>
      <LegadoToolbar title={_('Book sources')} menu={menu}>
        {searchBox}
      </LegadoToolbar>

      <div
        className='mx-auto flex w-full max-w-5xl flex-wrap items-center gap-1.5 px-4 pt-2 pb-1'
        role='tablist'
        aria-label={_('Source type')}
      >
        {(
          [
            [null, _('All types')],
            [0, _('Text')],
            [1, _('Audio')],
            [3, _('File')],
          ] as Array<[LegadoSourceTypeFilter | null, string]>
        ).map(([val, label]) => {
          const active = query.sourceType === val;
          return (
            <button
              key={val === null ? 'all' : String(val)}
              type='button'
              role='tab'
              aria-selected={active}
              className={
                active ? 'btn btn-xs btn-primary rounded-full' : 'btn btn-xs btn-ghost rounded-full'
              }
              onClick={() =>
                setQuery((prev) => (prev.sourceType === val ? prev : { ...prev, sourceType: val }))
              }
            >
              {label}
            </button>
          );
        })}
        {activeFilterLabel && (
          <span className='badge badge-outline ms-auto gap-1 py-3'>
            <span className='max-w-[60vw] truncate'>{activeFilterLabel}</span>
            <button
              type='button'
              className='btn btn-ghost btn-xs btn-circle'
              aria-label={_('Clear')}
              onClick={() => setFilter(null)}
            >
              <MdClose className='h-3.5 w-3.5' />
            </button>
          </span>
        )}
      </div>

      <main className='min-h-0 flex-1 overflow-y-auto'>
        <div className='mx-auto max-w-5xl'>
          {loading && items.length === 0 ? (
            <div className='text-base-content/60 flex items-center justify-center py-10 text-sm'>
              <span className='loading loading-spinner loading-sm me-2' />
              {_('Loading…')}
            </div>
          ) : error && items.length === 0 ? (
            <div className='flex flex-col items-center gap-3 py-10 text-sm'>
              <span className='text-base-content/70'>{error}</span>
              <button type='button' className='btn btn-sm' onClick={() => void load('reset')}>
                {_('Retry')}
              </button>
            </div>
          ) : items.length === 0 ? (
            <div className='text-base-content/60 py-10 text-center text-sm'>{_('Empty')}</div>
          ) : (
            <ul>
              {items.map((source, index) => (
                <BookSourceRow
                  key={source.sourceId}
                  source={source}
                  selected={selected.has(source.sourceId)}
                  showMoveActions={query.sort === 'manual'}
                  hostHeader={
                    hosts && (index === 0 || hosts[index] !== hosts[index - 1])
                      ? hosts[index]
                      : undefined
                  }
                  checkPending={
                    checkProgress !== null &&
                    checkProgress.ids.has(source.sourceId) &&
                    !checkResults.has(source.sourceId)
                  }
                  checkResult={checkResults.get(source.sourceId)}
                  disabled={busy}
                  onToggleSelect={handleToggleSelect}
                  onToggleEnabled={handleToggleEnabled}
                  onAction={handleRowAction}
                />
              ))}
            </ul>
          )}
          <div ref={sentinelRef} className='flex justify-center py-3'>
            {loadingMore ? (
              <span
                className='loading loading-spinner loading-sm'
                role='status'
                aria-label={_('Loading…')}
              />
            ) : loadMoreError ? (
              <div className='flex items-center gap-2 text-xs'>
                <span className='text-error'>{loadMoreError}</span>
                <button type='button' className='btn btn-ghost btn-xs' onClick={loadMore}>
                  {_('Retry')}
                </button>
              </div>
            ) : hasMore && items.length > 0 ? (
              <button type='button' className='btn btn-ghost btn-sm' onClick={loadMore}>
                {_('Load more')}
              </button>
            ) : null}
          </div>
        </div>
      </main>

      {checkProgress && (
        <div className='border-base-200 bg-base-200 eink:border-base-content eink:bg-base-100 border-t'>
          <div className='mx-auto flex max-w-5xl items-center gap-3 px-4 py-2 text-sm'>
            <div className='flex min-w-0 flex-1 flex-col gap-1'>
              <span className='truncate' role='status'>
                {_('{{name}}      Progress {{done}}/{{total}}', {
                  name: checkProgress.name,
                  done: checkProgress.done,
                  total: checkProgress.total,
                })}
              </span>
              <progress
                className='progress progress-primary h-1 w-full'
                value={checkProgress.done}
                max={Math.max(checkProgress.total, 1)}
              />
            </div>
            <button type='button' className='btn btn-sm' onClick={stopCheck}>
              {_('Stop')}
            </button>
          </div>
        </div>
      )}

      <SourceSelectionBar
        selectedCount={selectedIds.length}
        total={total}
        busy={busy}
        checkRunning={checkProgress !== null}
        onSelectAll={handleSelectAll}
        onInvert={handleInvert}
        onDelete={handleDeleteSelected}
        onAction={handleSelectionAction}
      />

      <Dialog
        isOpen={confirm !== null}
        onClose={() => setConfirm(null)}
        title={_('Warning')}
        boxClassName='sm:w-[400px]! sm:max-w-[400px]! sm:h-auto!'
      >
        <div className='flex flex-col gap-4 pt-2 pb-5'>
          <p className='text-sm whitespace-pre-line'>{confirm?.message}</p>
          <div className='flex justify-end gap-2'>
            <button type='button' className='btn btn-ghost btn-sm' onClick={() => setConfirm(null)}>
              {_('Cancel')}
            </button>
            <button
              type='button'
              className='btn btn-error btn-sm'
              onClick={() => {
                confirm?.onConfirm();
                setConfirm(null);
              }}
            >
              {_('OK')}
            </button>
          </div>
        </div>
      </Dialog>

      {groupPrompt && (
        <SourceGroupPromptDialog
          title={groupPrompt === 'addGroup' ? _('Add to Groups') : _('Remove from Groups')}
          suggestions={groupNames}
          onClose={() => setGroupPrompt(null)}
          onConfirm={(name) => {
            setGroupPrompt(null);
            void runBatch(selectedIds, groupPrompt, name);
          }}
        />
      )}

      <GroupManageDialog
        isOpen={groupManageOpen}
        onClose={() => setGroupManageOpen(false)}
        onChanged={handleGroupChanged}
      />

      <CheckSourceConfigDialog
        isOpen={checkConfigOpen}
        onClose={() => setCheckConfigOpen(false)}
        onStart={handleStartCheck}
      />

      {importMode && (
        <ImportPreviewDialog
          key={importMode}
          kind='source'
          isOpen
          initialMode={importMode}
          onClose={() => setImportMode(null)}
          onImported={handleImported}
        />
      )}

      <SourceLoginDialog
        key={loginSource?.sourceId ?? 'none'}
        sourceId={loginSource?.sourceId ?? null}
        sourceName={loginSource?.bookSourceName ?? ''}
        onClose={() => setLoginSource(null)}
      />
    </div>
  );
}
