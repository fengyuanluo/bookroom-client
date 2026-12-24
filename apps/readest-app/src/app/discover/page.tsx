'use client';

// Mirrors 阅读Sigma (legado-E) `ui/main/explore/ExploreFragment.kt`, `ExploreAdapter.kt`,
// `res/layout/fragment_explore.xml`, `item_find_book.xml`, `menu/main_explore.xml` and
// `menu/explore_item.xml` (https://github.com/Luoyacheng/legado-E, GPL-3.0):
// collapsible source list with BookRoom 书库 pinned first, group filter submenu, inline filter
// of discovery sources, a search button opening /search, and row menu (To Top / Login / Search /
// Refresh / Delete).

import clsx from 'clsx';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { MdExpandLess, MdExpandMore, MdMoreVert, MdSearch, MdTune } from 'react-icons/md';
import { RiBookOpenLine, RiCloseLine } from 'react-icons/ri';
import Dialog from '@/components/Dialog';
import Dropdown from '@/components/Dropdown';
import LegadoToolbar from '@/components/legado/LegadoToolbar';
import SourceLoginDialog from '@/components/legado/SourceLoginDialog';
import { LIBRARY_SOURCE_ID } from '@/components/legado/search/bookHandoff';
import { collectSourceGroups, splitSourceGroups } from '@/components/legado/search/searchPrefs';
import { invalidateCatalogSourcesCache } from '@/components/legado/search/useCatalogSources';
import Menu from '@/components/Menu';
import MenuItem from '@/components/MenuItem';
import { useAppRouter } from '@/hooks/useAppRouter';
import { useTranslation } from '@/hooks/useTranslation';
import {
  batchLegadoSources,
  deleteLegadoSource,
  fetchDiscoverCatalog,
  fetchDiscoverSourceKinds,
  type DiscoverSourceSummary,
  type ExploreKind,
} from '@/services/bookroom/discoverApi';
import { friendlyErrorMessage } from '@/services/bookroom/friendlyError';
import { useThemeStore } from '@/store/themeStore';

function flexStyleFromKind(kind: ExploreKind): React.CSSProperties {
  const s = kind.style as (ExploreKind['style'] & { layout_justifySelf?: string }) | undefined;
  if (!s) return {};
  const style: React.CSSProperties = {};
  if (typeof s.layout_flexGrow === 'number' && s.layout_flexGrow > 0) {
    style.flexGrow = s.layout_flexGrow;
  }
  if (typeof s.layout_flexShrink === 'number') {
    style.flexShrink = s.layout_flexShrink;
  }
  if (typeof s.layout_flexBasisPercent === 'number' && s.layout_flexBasisPercent > 0) {
    style.flexBasis = `${Math.min(100, Math.round(s.layout_flexBasisPercent * 100))}%`;
  }
  if (typeof s.layout_alignSelf === 'string' && s.layout_alignSelf) {
    style.alignSelf = s.layout_alignSelf;
  }
  if (typeof s.layout_justifySelf === 'string' && s.layout_justifySelf) {
    const raw = s.layout_justifySelf.trim().toLowerCase();
    if (raw === 'center') {
      style.justifySelf = 'center';
      style.justifyContent = 'center';
      style.textAlign = 'center';
    } else if (raw === 'end' || raw === 'flex-end' || raw === 'right') {
      style.justifySelf = 'end';
      style.justifyContent = 'flex-end';
      style.textAlign = 'right';
    } else if (raw === 'start' || raw === 'flex-start' || raw === 'left') {
      style.justifySelf = 'start';
      style.justifyContent = 'flex-start';
      style.textAlign = 'left';
    } else {
      style.justifySelf = s.layout_justifySelf;
    }
  }
  return style;
}

export default function DiscoverPage() {
  const _ = useTranslation();
  const tRef = useRef(_);
  tRef.current = _;
  const router = useAppRouter();
  const safeAreaInsets = useThemeStore((s) => s.safeAreaInsets);

  const [sources, setSources] = useState<DiscoverSourceSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [filterText, setFilterText] = useState('');
  const [selectedGroup, setSelectedGroup] = useState('');
  const [expandedId, setExpandedId] = useState<string | null>(LIBRARY_SOURCE_ID);
  const [loadingKindsId, setLoadingKindsId] = useState<string | null>(null);
  const [kindsErrorId, setKindsErrorId] = useState<string | null>(null);
  const [toggleStates, setToggleStates] = useState<Record<string, boolean>>({});
  const [selectStates, setSelectStates] = useState<Record<string, string>>({});

  const [loginSource, setLoginSource] = useState<{ id: string; name: string } | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<DiscoverSourceSummary | null>(null);
  const [deleting, setDeleting] = useState(false);

  const catalogSeqRef = useRef(0);
  const catalogAbortRef = useRef<AbortController | null>(null);
  const kindsSeqRef = useRef<Map<string, number>>(new Map());
  const kindsAbortRef = useRef<Map<string, AbortController>>(new Map());

  useEffect(
    () => () => {
      catalogAbortRef.current?.abort();
      for (const controller of kindsAbortRef.current.values()) {
        controller.abort();
      }
      kindsAbortRef.current.clear();
    },
    [],
  );

  const loadCatalog = useCallback(async () => {
    catalogAbortRef.current?.abort();
    const seq = ++catalogSeqRef.current;
    const controller = new AbortController();
    catalogAbortRef.current = controller;
    setLoading(true);
    setErrorMsg(null);
    try {
      const res = await fetchDiscoverCatalog(controller.signal);
      if (seq !== catalogSeqRef.current || controller.signal.aborted) return;
      const raw = res.sources ?? [];
      // Pin BookRoom 书库 first while preserving server catalog order for all other sources.
      const lib = raw.find((s) => s.id === LIBRARY_SOURCE_ID);
      const rest = raw.filter((s) => s.id !== LIBRARY_SOURCE_ID);
      setSources(lib ? [lib, ...rest] : rest);
    } catch (err) {
      if (
        seq !== catalogSeqRef.current ||
        controller.signal.aborted ||
        (err as Error)?.name === 'AbortError'
      ) {
        return;
      }
      setErrorMsg(friendlyErrorMessage(tRef.current, err));
    } finally {
      if (catalogAbortRef.current === controller) catalogAbortRef.current = null;
      if (seq === catalogSeqRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadCatalog();
  }, [loadCatalog]);

  const groups = useMemo(() => collectSourceGroups(sources), [sources]);

  const visibleSources = useMemo(() => {
    const q = filterText.trim().toLowerCase();
    return sources.filter((s) => {
      if (s.id === LIBRARY_SOURCE_ID) {
        if (selectedGroup) return false;
        if (!q) return true;
        return s.name.toLowerCase().includes(q);
      }
      if (selectedGroup && !splitSourceGroups(s.group).includes(selectedGroup)) {
        return false;
      }
      if (!q) return true;
      return s.name.toLowerCase().includes(q) || (s.group ?? '').toLowerCase().includes(q);
    });
  }, [sources, filterText, selectedGroup]);

  const ensureKindsLoaded = useCallback(async (source: DiscoverSourceSummary, refresh = false) => {
    if (!refresh && !source.needsKindsLoad && (source.kinds?.length ?? 0) > 0) return;
    kindsAbortRef.current.get(source.id)?.abort();
    const controller = new AbortController();
    kindsAbortRef.current.set(source.id, controller);
    const nextSeq = (kindsSeqRef.current.get(source.id) ?? 0) + 1;
    kindsSeqRef.current.set(source.id, nextSeq);
    setLoadingKindsId(source.id);
    setKindsErrorId((cur) => (cur === source.id ? null : cur));
    setNotice(null);
    try {
      const res = await fetchDiscoverSourceKinds(source.id, refresh, controller.signal);
      if (kindsSeqRef.current.get(source.id) !== nextSeq || controller.signal.aborted) return;
      setSources((prev) =>
        prev.map((s) =>
          s.id === source.id ? { ...s, kinds: res.kinds ?? [], needsKindsLoad: false } : s,
        ),
      );
    } catch (err) {
      if (
        kindsSeqRef.current.get(source.id) !== nextSeq ||
        controller.signal.aborted ||
        (err as Error)?.name === 'AbortError'
      ) {
        return;
      }
      setKindsErrorId(source.id);
      setNotice(friendlyErrorMessage(tRef.current, err));
    } finally {
      if (kindsAbortRef.current.get(source.id) === controller) {
        kindsAbortRef.current.delete(source.id);
      }
      if (kindsSeqRef.current.get(source.id) === nextSeq) {
        setLoadingKindsId((cur) => (cur === source.id ? null : cur));
      }
    }
  }, []);

  const handleToggleExpand = useCallback(
    (source: DiscoverSourceSummary) => {
      const next = expandedId === source.id ? null : source.id;
      setExpandedId(next);
      if (next === source.id && source.needsKindsLoad) {
        void ensureKindsLoaded(source, false);
      }
    },
    [expandedId, ensureKindsLoaded],
  );

  const handleOpenKind = useCallback(
    (source: DiscoverSourceSummary, kind: ExploreKind) => {
      let resolvedUrl = kind.url?.trim() ?? '';
      if (!resolvedUrl) return;
      const sourceKinds = source.kinds ?? [];
      const extraParams: Array<[string, string]> = [];
      for (let idx = 0; idx < sourceKinds.length; idx++) {
        const k = sourceKinds[idx];
        if (!k) continue;
        const kType = (k.type || 'url').toLowerCase();
        const kKey = `${source.id}:${idx}:${k.title}`;
        const placeholder = `{{${k.title}}}`;
        if (kType === 'toggle') {
          const on = toggleStates[kKey] ?? false;
          if (resolvedUrl.includes(placeholder)) {
            resolvedUrl = resolvedUrl.split(placeholder).join(on ? k.url || '1' : '');
          } else if (on) {
            extraParams.push([k.title, k.url || '1']);
          }
        } else if (kType === 'select' && k.chars?.length) {
          const defaultVal = k.default ?? k.chars[0] ?? '';
          const curVal = selectStates[kKey] ?? defaultVal;
          if (resolvedUrl.includes(placeholder)) {
            resolvedUrl = resolvedUrl.split(placeholder).join(curVal);
          } else if (selectStates[kKey] !== undefined && curVal) {
            extraParams.push([k.title, curVal]);
          }
        }
      }
      if (extraParams.length > 0) {
        const extraQs = new URLSearchParams();
        for (const [k, v] of extraParams) {
          extraQs.set(k, v);
        }
        const sep = resolvedUrl.includes('?') ? '&' : '?';
        resolvedUrl = `${resolvedUrl}${sep}${extraQs.toString()}`;
      }
      const params = new URLSearchParams({
        source: source.id,
        url: resolvedUrl,
        title: kind.title || source.name,
      });
      router.push(`/discover/show?${params.toString()}`);
    },
    [router, toggleStates, selectStates],
  );

  const handleToTop = useCallback(
    async (source: DiscoverSourceSummary) => {
      setNotice(null);
      try {
        await batchLegadoSources([source.id], 'toTop');
        invalidateCatalogSourcesCache();
        await loadCatalog();
      } catch (err) {
        setNotice(friendlyErrorMessage(_, err));
      }
    },
    [_, loadCatalog],
  );

  const handleConfirmDelete = useCallback(async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    setNotice(null);
    try {
      await deleteLegadoSource(deleteTarget.id);
      invalidateCatalogSourcesCache();
      setSources((prev) => prev.filter((s) => s.id !== deleteTarget.id));
      setDeleteTarget(null);
    } catch (err) {
      setNotice(friendlyErrorMessage(_, err));
    } finally {
      setDeleting(false);
    }
  }, [deleteTarget, _]);

  return (
    <div className='bg-base-100 text-base-content flex min-h-dvh flex-col font-sans'>
      <LegadoToolbar
        title={_('Discovery')}
        backHref='/library'
        actions={
          <button
            type='button'
            className='btn btn-ghost btn-sm btn-circle'
            onClick={() => router.push('/search')}
            aria-label={_('Search')}
            title={_('Search')}
          >
            <MdSearch className='h-5 w-5' />
          </button>
        }
        menu={
          <>
            <MenuItem label={_('Group')} Icon={MdTune}>
              <MenuItem
                label={_('All')}
                toggled={selectedGroup === ''}
                onClick={() => setSelectedGroup('')}
              />
              {groups.map((g) => (
                <MenuItem
                  key={g}
                  label={g}
                  toggled={selectedGroup === g}
                  onClick={() => setSelectedGroup(g)}
                />
              ))}
            </MenuItem>
            <MenuItem label={_('Sources management')} onClick={() => router.push('/sources')} />
          </>
        }
      >
        <label className='input input-sm input-bordered flex max-w-xs flex-1 items-center gap-1'>
          <input
            type='search'
            value={filterText}
            onChange={(e) => setFilterText(e.target.value)}
            placeholder={_('Search Discovery sources')}
            className='min-w-0 flex-1 bg-transparent text-sm outline-hidden'
            aria-label={_('Search Discovery sources')}
          />
          {filterText && (
            <button
              type='button'
              className='btn btn-ghost btn-xs btn-circle'
              onClick={() => setFilterText('')}
              aria-label={_('Clear')}
            >
              <RiCloseLine className='h-3.5 w-3.5' />
            </button>
          )}
        </label>
      </LegadoToolbar>

      <main
        className='mx-auto flex w-full max-w-5xl flex-1 flex-col px-3 py-3'
        style={{
          paddingBottom: safeAreaInsets?.bottom
            ? `calc(0.75rem + ${safeAreaInsets.bottom}px)`
            : undefined,
        }}
      >
        {selectedGroup && (
          <div className='mb-2 flex items-center gap-2 text-xs'>
            <span className='badge badge-primary badge-sm gap-1'>
              {selectedGroup}
              <button type='button' onClick={() => setSelectedGroup('')} aria-label={_('Clear')}>
                <RiCloseLine className='h-3 w-3' />
              </button>
            </span>
          </div>
        )}

        {notice && (
          <div className='alert alert-warning mb-3 py-2 text-sm' role='alert'>
            <span>{notice}</span>
          </div>
        )}

        {errorMsg && (
          <div className='alert alert-error mb-3 py-2 text-sm' role='alert'>
            <span>{errorMsg}</span>
          </div>
        )}

        {loading ? (
          <div className='flex flex-1 items-center justify-center py-12'>
            <span className='loading loading-spinner loading-md' />
          </div>
        ) : visibleSources.length === 0 ? (
          <div className='text-base-content/60 flex flex-1 flex-col items-center justify-center gap-3 py-16 text-center'>
            <RiBookOpenLine className='h-10 w-10 opacity-40' />
            <p className='text-sm'>{_('Empty now!')}</p>
            <button
              type='button'
              className='btn btn-outline btn-sm'
              onClick={() => router.push('/sources')}
            >
              {_('Sources management')}
            </button>
          </div>
        ) : (
          <ul className='divide-base-200 eink:divide-base-content/30 divide-y'>
            {visibleSources.map((source) => {
              const isLibrary = source.id === LIBRARY_SOURCE_ID;
              const expanded = expandedId === source.id;
              const kinds = source.kinds ?? [];
              const isLoadingKinds = loadingKindsId === source.id;
              const kindsFailed = kindsErrorId === source.id;
              const exploreDisabled = source.enabledExplore === false;
              const nameBlock = (
                <div className='min-w-0 flex-1'>
                  <div className='flex min-w-0 items-center gap-1.5'>
                    <span className='truncate text-sm font-medium'>{source.name}</span>
                    {source.sourceType === 1 && !isLibrary && (
                      <span className='badge badge-xs badge-secondary eink:badge-outline shrink-0'>
                        {_('Audio')}
                      </span>
                    )}
                    {source.sourceType === 3 && !isLibrary && (
                      <span className='badge badge-xs badge-accent eink:badge-outline shrink-0'>
                        {_('File')}
                      </span>
                    )}
                  </div>
                  {source.group && !isLibrary && (
                    <span className='text-base-content/50 block truncate text-xs'>
                      {source.group}
                    </span>
                  )}
                </div>
              );

              return (
                <li key={source.id} className='py-1'>
                  <div className='flex items-center gap-1'>
                    {exploreDisabled ? (
                      <div className='flex min-w-0 flex-1 items-center justify-between gap-2 px-2 py-2.5'>
                        {nameBlock}
                        <span className='badge badge-ghost badge-xs shrink-0'>
                          {_('Search only')}
                        </span>
                      </div>
                    ) : (
                      <button
                        type='button'
                        onClick={() => handleToggleExpand(source)}
                        aria-expanded={expanded}
                        className={clsx(
                          'hover:bg-base-200/60 flex min-w-0 flex-1 items-center justify-between gap-2 rounded-lg px-2 py-2.5 text-start transition-colors',
                        )}
                      >
                        {nameBlock}
                        {expanded ? (
                          <MdExpandLess className='text-base-content/60 h-5 w-5 shrink-0' />
                        ) : (
                          <MdExpandMore className='text-base-content/60 h-5 w-5 shrink-0' />
                        )}
                      </button>
                    )}

                    <Dropdown
                      label={_('More')}
                      className='dropdown-bottom dropdown-end shrink-0'
                      buttonClassName='btn btn-ghost btn-sm btn-circle'
                      toggleButton={<MdMoreVert className='h-4 w-4' />}
                    >
                      <Menu className='dropdown-content w-48'>
                        {!isLibrary && (
                          <MenuItem label={_('To Top')} onClick={() => void handleToTop(source)} />
                        )}
                        {source.hasLoginUi && !isLibrary && (
                          <MenuItem
                            label={_('Login')}
                            onClick={() => setLoginSource({ id: source.id, name: source.name })}
                          />
                        )}
                        <MenuItem
                          label={_('Search')}
                          onClick={() =>
                            router.push(`/search?scope=${encodeURIComponent(source.id)}`)
                          }
                        />
                        <MenuItem
                          label={_('Refresh')}
                          onClick={() => {
                            setExpandedId(source.id);
                            void ensureKindsLoaded(source, true);
                          }}
                        />
                        {!isLibrary && (
                          <MenuItem
                            label={_('Delete')}
                            labelClass='text-error'
                            onClick={() => setDeleteTarget(source)}
                          />
                        )}
                      </Menu>
                    </Dropdown>
                  </div>

                  {expanded && !exploreDisabled && (
                    <div className='px-2 pb-3 pt-1'>
                      {isLoadingKinds ? (
                        <div className='flex items-center gap-2 py-2 text-xs opacity-70'>
                          <span className='loading loading-spinner loading-xs' />
                          <span>{_('Loading...')}</span>
                        </div>
                      ) : kindsFailed ? (
                        <div className='flex flex-wrap items-center gap-2 py-1 text-xs'>
                          <span className='text-base-content/60'>
                            {_('Could not load categories')}
                          </span>
                          <button
                            type='button'
                            className='btn btn-ghost btn-xs'
                            onClick={() => void ensureKindsLoaded(source, true)}
                          >
                            {_('Retry')}
                          </button>
                        </div>
                      ) : kinds.length === 0 ? (
                        <p className='text-base-content/50 py-1 text-xs'>{_('Empty now!')}</p>
                      ) : (
                        <div className='flex flex-wrap gap-1.5'>
                          {kinds.map((kind, idx) => {
                            const key = `${source.id}:${idx}:${kind.title}`;
                            const kType = (kind.type || 'url').toLowerCase();
                            const flexStyle = flexStyleFromKind(kind);

                            if (kType === 'text' || (!kind.url && kType === 'url')) {
                              return (
                                <div
                                  key={key}
                                  style={flexStyle}
                                  className='text-base-content/60 w-full pt-1 text-xs font-medium'
                                >
                                  {kind.title}
                                </div>
                              );
                            }
                            if (kType === 'toggle') {
                              const on = toggleStates[key] ?? false;
                              return (
                                <button
                                  key={key}
                                  type='button'
                                  style={flexStyle}
                                  onClick={() =>
                                    setToggleStates((prev) => ({ ...prev, [key]: !on }))
                                  }
                                  className={clsx(
                                    'btn btn-xs',
                                    on ? 'btn-primary' : 'btn-ghost bg-base-200',
                                  )}
                                >
                                  {kind.title}
                                </button>
                              );
                            }
                            if (kType === 'select' && kind.chars?.length) {
                              const cur = selectStates[key] ?? kind.default ?? kind.chars[0] ?? '';
                              return (
                                <select
                                  key={key}
                                  style={flexStyle}
                                  value={cur}
                                  aria-label={kind.title}
                                  onChange={(e) =>
                                    setSelectStates((prev) => ({
                                      ...prev,
                                      [key]: e.target.value,
                                    }))
                                  }
                                  className='select select-xs select-bordered'
                                >
                                  {kind.chars.map((c) => (
                                    <option key={c} value={c}>
                                      {c}
                                    </option>
                                  ))}
                                </select>
                              );
                            }
                            return (
                              <button
                                key={key}
                                type='button'
                                style={flexStyle}
                                onClick={() => handleOpenKind(source, kind)}
                                className='btn btn-sm btn-ghost bg-base-200/80 hover:bg-base-300 eink:border-base-content/40 eink:border min-h-8 h-auto px-3 py-1 text-xs font-normal'
                              >
                                {kind.title}
                              </button>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </main>

      <SourceLoginDialog
        key={loginSource?.id ?? 'none'}
        sourceId={loginSource?.id ?? null}
        sourceName={loginSource?.name ?? ''}
        onClose={() => setLoginSource(null)}
      />

      <Dialog
        isOpen={Boolean(deleteTarget)}
        title={_('Delete')}
        onClose={() => !deleting && setDeleteTarget(null)}
        boxClassName='max-w-sm'
      >
        <div className='flex flex-col gap-4 p-4'>
          <p className='text-sm'>{_('Delete {{name}}?', { name: deleteTarget?.name ?? '' })}</p>
          <div className='flex justify-end gap-2'>
            <button
              type='button'
              className='btn btn-ghost btn-sm'
              onClick={() => setDeleteTarget(null)}
              disabled={deleting}
            >
              {_('Cancel')}
            </button>
            <button
              type='button'
              className='btn btn-error btn-sm'
              onClick={() => void handleConfirmDelete()}
              disabled={deleting}
            >
              {deleting && <span className='loading loading-spinner loading-xs' />}
              {_('Delete')}
            </button>
          </div>
        </div>
      </Dialog>
    </div>
  );
}
