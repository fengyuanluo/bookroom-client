'use client';

import clsx from 'clsx';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { MdClose, MdSearch } from 'react-icons/md';
import ModalPortal from '@/components/ModalPortal';
import * as envContext from '@/context/EnvContext';
import { useTranslation } from '@/hooks/useTranslation';
import { listExternalSubSources } from '@/services/bookroom/externalClient';
import { isAbortError } from '@/services/bookroom/externalTransport';
import { useDeviceControlStore } from '@/store/deviceStore';
import type { RemoteSubSource, SearchSource } from '@/types/searchSource';
import { eventDispatcher } from '@/utils/event';

export interface SubSourcePickerModalProps {
  isOpen: boolean;
  title: string;
  subtitle?: string;
  source?: SearchSource;
  staticSubSources?: RemoteSubSource[];
  initialSelectedIds?: string[];
  onSave: (selectedIds: string[] | undefined) => void;
  onClose: () => void;
}

const useSubSourceEnv: () => { appService?: { isAndroidApp?: boolean } | null } | undefined =
  'useOptionalEnv' in envContext && typeof envContext.useOptionalEnv === 'function'
    ? envContext.useOptionalEnv
    : 'useEnv' in envContext && typeof envContext.useEnv === 'function'
      ? envContext.useEnv
      : () => undefined;

const getDefaultEnabledItems = (items: RemoteSubSource[]): RemoteSubSource[] =>
  items.filter((item) => item.enabled !== false);

const SubSourcePickerModal: React.FC<SubSourcePickerModalProps> = ({
  isOpen,
  title,
  subtitle,
  source,
  staticSubSources,
  initialSelectedIds,
  onSave,
  onClose,
}) => {
  const _ = useTranslation();
  const appService = useSubSourceEnv()?.appService;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const [items, setItems] = useState<RemoteSubSource[]>([]);
  const [explicitGroups, setExplicitGroups] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const [notSupported, setNotSupported] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [filterText, setFilterText] = useState('');
  const [activeGroup, setActiveGroup] = useState<string>('all');
  const [draftSelected, setDraftSelected] = useState<Set<string>>(() => new Set());
  const [reloadNonce, setReloadNonce] = useState(0);

  const seedDraftSelection = useCallback(
    (loadedItems: RemoteSubSource[]) => {
      if (initialSelectedIds && initialSelectedIds.length > 0) {
        const knownEnabledIds = new Set(
          loadedItems.filter((i) => i.enabled !== false).map((i) => i.id),
        );
        const kept = initialSelectedIds.filter((id) => knownEnabledIds.has(id));
        setDraftSelected(
          kept.length > 0
            ? new Set(kept)
            : new Set(getDefaultEnabledItems(loadedItems).map((i) => i.id)),
        );
      } else {
        setDraftSelected(new Set(getDefaultEnabledItems(loadedItems).map((i) => i.id)));
      }
    },
    [initialSelectedIds],
  );

  useEffect(() => {
    if (!isOpen) return;
    setFilterText('');
    setActiveGroup('all');
    setError(null);
    setNotSupported(false);

    if (staticSubSources) {
      setItems(staticSubSources);
      setExplicitGroups([]);
      setLoading(false);
      seedDraftSelection(staticSubSources);
      return;
    }

    if (!source) {
      setItems([]);
      setExplicitGroups([]);
      setLoading(false);
      setNotSupported(true);
      return;
    }

    const controller = new AbortController();
    setLoading(true);
    void listExternalSubSources(source, controller.signal)
      .then((res) => {
        if (controller.signal.aborted) return;
        if (!res) {
          setItems([]);
          setExplicitGroups([]);
          setNotSupported(true);
          return;
        }
        setItems(res.items);
        setExplicitGroups(res.groups ?? []);
        seedDraftSelection(res.items);
      })
      .catch((err) => {
        if (isAbortError(err, controller.signal)) return;
        setError(err instanceof Error ? err.message : 'Failed to load sub-sources');
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setLoading(false);
        }
      });

    return () => {
      controller.abort();
    };
  }, [isOpen, source, staticSubSources, seedDraftSelection, reloadNonce]);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (e.isComposing || e.keyCode === 229) return;
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        onCloseRef.current();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen || !appService?.isAndroidApp) return;
    const handleNativeKeyDown = (event: CustomEvent) => {
      if (event.detail?.keyName === 'Back') {
        onCloseRef.current();
        return true;
      }
      return false;
    };
    const { acquireBackKeyInterception, releaseBackKeyInterception } =
      useDeviceControlStore.getState();
    acquireBackKeyInterception();
    eventDispatcher.onSync('native-key-down', handleNativeKeyDown);
    return () => {
      releaseBackKeyInterception();
      eventDispatcher.offSync('native-key-down', handleNativeKeyDown);
    };
  }, [isOpen, appService?.isAndroidApp]);

  const groups = useMemo(() => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const g of explicitGroups) {
      const trimmed = g.trim();
      if (trimmed && !seen.has(trimmed)) {
        seen.add(trimmed);
        out.push(trimmed);
      }
    }
    for (const item of items) {
      const trimmed = item.group?.trim();
      if (trimmed && !seen.has(trimmed)) {
        seen.add(trimmed);
        out.push(trimmed);
      }
    }
    return out;
  }, [explicitGroups, items]);

  const filteredItems = useMemo(() => {
    const q = filterText.trim().toLowerCase();
    return items.filter((item) => {
      if (activeGroup !== 'all' && (item.group?.trim() ?? '') !== activeGroup) {
        return false;
      }
      if (!q) return true;
      return (
        item.name.toLowerCase().includes(q) ||
        (item.group ?? '').toLowerCase().includes(q) ||
        (item.description ?? '').toLowerCase().includes(q) ||
        item.id.toLowerCase().includes(q)
      );
    });
  }, [items, activeGroup, filterText]);

  const defaultEnabledItems = useMemo(() => getDefaultEnabledItems(items), [items]);
  const visibleSelectableItems = useMemo(
    () => filteredItems.filter((item) => item.enabled !== false),
    [filteredItems],
  );

  const toggleItem = (id: string) => {
    setDraftSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleSelectAll = () => {
    setDraftSelected((prev) => {
      const next = new Set(prev);
      for (const item of visibleSelectableItems) {
        next.add(item.id);
      }
      return next;
    });
  };

  const handleClear = () => {
    setDraftSelected((prev) => {
      if (activeGroup === 'all' && !filterText.trim()) {
        return new Set();
      }
      const next = new Set(prev);
      for (const item of visibleSelectableItems) {
        next.delete(item.id);
      }
      return next;
    });
  };

  const handleToggleGroup = (groupName: string) => {
    const targets = items.filter(
      (item) => (item.group?.trim() ?? '') === groupName && item.enabled !== false,
    );
    if (targets.length === 0) return;

    setDraftSelected((prev) => {
      const next = new Set(prev);
      const allInGroupSelected = targets.every((item) => next.has(item.id));
      for (const item of targets) {
        if (allInGroupSelected) next.delete(item.id);
        else next.add(item.id);
      }
      return next;
    });
  };

  const handleSave = () => {
    const allDefaultSelected =
      defaultEnabledItems.length > 0 &&
      draftSelected.size === defaultEnabledItems.length &&
      defaultEnabledItems.every((item) => draftSelected.has(item.id));
    if (allDefaultSelected) {
      onSave(undefined);
    } else {
      const ordered = items
        .filter((item) => item.enabled !== false && draftSelected.has(item.id))
        .map((item) => item.id);
      onSave(ordered);
    }
    onClose();
  };

  if (!isOpen || typeof document === 'undefined') return null;

  const canSave = !loading && !error && !notSupported && items.length > 0 && draftSelected.size > 0;

  return (
    <ModalPortal>
      <dialog open className='modal modal-open'>
        <div
          role='dialog'
          aria-modal='true'
          aria-labelledby='subsource-picker-title'
          className='modal-box eink-bordered border-base-300 bg-base-100 flex max-h-[85dvh] w-[min(560px,calc(100vw-1.5rem))] max-w-none flex-col overflow-hidden rounded-2xl border p-0'
        >
          {/* Header */}
          <div className='border-base-200 flex items-start justify-between gap-3 border-b px-5 py-4'>
            <div className='min-w-0 flex-1'>
              <h3 id='subsource-picker-title' className='truncate text-base font-semibold'>
                {title}
              </h3>
              {subtitle && <p className='text-base-content/65 mt-0.5 text-xs'>{subtitle}</p>}
            </div>
            <button
              type='button'
              aria-label={_('Close')}
              onClick={onClose}
              className='btn btn-ghost btn-circle btn-xs h-8 min-h-8 w-8 shrink-0 p-0'
            >
              <MdClose className='h-4 w-4' aria-hidden='true' />
            </button>
          </div>

          {/* Body */}
          <div className='flex min-h-0 flex-1 flex-col gap-3 overflow-hidden px-5 py-4'>
            {loading ? (
              <div className='text-base-content/70 flex min-h-40 flex-col items-center justify-center gap-2 text-sm'>
                <span className='loading loading-spinner loading-md' aria-hidden='true' />
                <span>{_('Loading sub-sources…')}</span>
              </div>
            ) : error ? (
              <div className='border-error/30 bg-error/10 flex flex-col items-center justify-center gap-3 rounded-xl border p-6 text-center text-sm'>
                <p className='text-error'>{error}</p>
                <button
                  type='button'
                  onClick={() => setReloadNonce((n) => n + 1)}
                  className='btn btn-outline btn-xs h-8 min-h-8 px-3'
                >
                  {_('Retry')}
                </button>
              </div>
            ) : notSupported || items.length === 0 ? (
              <div className='border-base-300 bg-base-200/40 text-base-content/70 rounded-xl border p-6 text-center text-sm'>
                {notSupported
                  ? _(
                      'This server does not expose individual sub-sources; all upstream sources on it will be searched.',
                    )
                  : _('No sub-sources available.')}
              </div>
            ) : (
              <>
                {/* Search filter */}
                <label className='input input-bordered input-sm eink-bordered flex h-9 min-h-9 w-full shrink-0 items-center gap-2'>
                  <MdSearch className='text-base-content/50 h-4 w-4 shrink-0' aria-hidden='true' />
                  <input
                    type='text'
                    value={filterText}
                    onChange={(e) => setFilterText(e.target.value)}
                    placeholder={_('Filter sub-sources by name or group…')}
                    aria-label={_('Filter sub-sources')}
                    className='min-w-0 flex-1 bg-transparent text-xs focus:outline-hidden'
                  />
                  {filterText && (
                    <button
                      type='button'
                      aria-label={_('Clear')}
                      onClick={() => setFilterText('')}
                      className='text-base-content/50 hover:text-base-content'
                    >
                      <MdClose className='h-3.5 w-3.5' aria-hidden='true' />
                    </button>
                  )}
                </label>

                {/* Group filter pills */}
                {groups.length > 0 && (
                  <div
                    role='tablist'
                    aria-label={_('Sub-source groups')}
                    className='no-scrollbar flex shrink-0 items-center gap-1.5 overflow-x-auto py-0.5'
                  >
                    <button
                      type='button'
                      role='tab'
                      aria-selected={activeGroup === 'all'}
                      onClick={() => setActiveGroup('all')}
                      className={clsx(
                        'shrink-0 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors',
                        activeGroup === 'all'
                          ? 'border-primary not-eink:bg-primary not-eink:text-primary-content eink-contrast'
                          : 'eink-bordered border-base-300 bg-base-100 text-base-content/80 hover:bg-base-200',
                      )}
                    >
                      {_('All')}
                    </button>
                    {groups.map((grp) => (
                      <button
                        key={grp}
                        type='button'
                        role='tab'
                        aria-selected={activeGroup === grp}
                        onClick={() => setActiveGroup(grp)}
                        className={clsx(
                          'shrink-0 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors',
                          activeGroup === grp
                            ? 'border-primary not-eink:bg-primary not-eink:text-primary-content eink-contrast'
                            : 'eink-bordered border-base-300 bg-base-100 text-base-content/80 hover:bg-base-200',
                        )}
                      >
                        {grp}
                      </button>
                    ))}
                  </div>
                )}

                {/* Selection actions */}
                <div className='flex shrink-0 flex-wrap items-center justify-between gap-2 text-xs'>
                  <span className='text-base-content/70 tabular-nums'>
                    {_('{{selected}}/{{total}} selected', {
                      selected: draftSelected.size,
                      total: items.length,
                    })}
                  </span>
                  <div className='flex flex-wrap items-center gap-1.5'>
                    <button
                      type='button'
                      onClick={handleSelectAll}
                      className='btn btn-ghost btn-xs border-base-300 h-7 min-h-7 rounded-lg border px-2 text-xs'
                    >
                      {_('Select All')}
                    </button>
                    <button
                      type='button'
                      onClick={handleClear}
                      className='btn btn-ghost btn-xs border-base-300 h-7 min-h-7 rounded-lg border px-2 text-xs'
                    >
                      {_('Clear')}
                    </button>
                    {activeGroup !== 'all' && (
                      <button
                        type='button'
                        onClick={() => handleToggleGroup(activeGroup)}
                        className='btn btn-ghost btn-xs border-base-300 h-7 min-h-7 rounded-lg border px-2 text-xs'
                      >
                        {_('Toggle Group')}
                      </button>
                    )}
                  </div>
                </div>

                {/* List */}
                <div className='border-base-200 divide-base-200 min-h-0 flex-1 divide-y overflow-y-auto rounded-xl border'>
                  {filteredItems.length === 0 ? (
                    <div className='text-base-content/60 p-6 text-center text-xs'>
                      {_('No matching sub-sources')}
                    </div>
                  ) : (
                    filteredItems.map((item) => {
                      const checked = draftSelected.has(item.id);
                      const disabled = item.enabled === false;
                      return (
                        <label
                          key={item.id}
                          className={clsx(
                            'flex cursor-pointer items-start gap-3 px-3.5 py-2.5 transition-colors',
                            disabled
                              ? 'bg-base-200/30 cursor-not-allowed opacity-60'
                              : 'hover:bg-base-200/50',
                          )}
                        >
                          <input
                            type='checkbox'
                            checked={checked}
                            disabled={disabled}
                            onChange={() => toggleItem(item.id)}
                            aria-label={item.name}
                            className='checkbox checkbox-sm mt-0.5 shrink-0'
                          />
                          <div className='min-w-0 flex-1'>
                            <div className='flex flex-wrap items-center gap-1.5'>
                              <span className='truncate text-sm font-medium'>{item.name}</span>
                              {item.group && (
                                <span className='badge badge-ghost badge-xs shrink-0'>
                                  {item.group}
                                </span>
                              )}
                              <span className='badge badge-outline badge-xs shrink-0 uppercase'>
                                {item.kind}
                              </span>
                              {item.supportsSearch && (
                                <span className='badge badge-primary badge-outline badge-xs shrink-0'>
                                  {_('Search')}
                                </span>
                              )}
                              {item.supportsExplore && (
                                <span className='badge badge-secondary badge-outline badge-xs shrink-0'>
                                  {_('Explore')}
                                </span>
                              )}
                              {disabled && (
                                <span className='badge badge-warning badge-xs shrink-0'>
                                  {_('Disabled')}
                                </span>
                              )}
                            </div>
                            {item.description && (
                              <p className='text-base-content/65 mt-0.5 line-clamp-2 text-xs'>
                                {_(item.description)}
                              </p>
                            )}
                          </div>
                        </label>
                      );
                    })
                  )}
                </div>

                {draftSelected.size === 0 && (
                  <p className='text-warning shrink-0 text-xs'>
                    {_('Select at least one sub-source to save.')}
                  </p>
                )}
              </>
            )}
          </div>

          {/* Footer */}
          <div className='border-base-200 flex shrink-0 items-center justify-end gap-2 border-t px-5 py-3'>
            <button
              type='button'
              onClick={onClose}
              className='btn btn-ghost btn-sm h-9 min-h-9 px-3 text-xs'
            >
              {notSupported || error ? _('Close') : _('Cancel')}
            </button>
            {!notSupported && !error && !loading && items.length > 0 && (
              <button
                type='button'
                disabled={!canSave}
                onClick={handleSave}
                className='btn btn-primary btn-sm h-9 min-h-9 px-4 text-xs'
              >
                {_('Save')}
              </button>
            )}
          </div>
        </div>
        <button
          type='button'
          aria-label={_('Close')}
          className='modal-backdrop'
          onClick={onClose}
        />
      </dialog>
    </ModalPortal>
  );
};

export default SubSourcePickerModal;
