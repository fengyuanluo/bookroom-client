'use client';

// Mirrors 阅读Sigma (legado-E) `ui/book/search/SearchScopeDialog.kt` +
// `res/layout/dialog_search_scope.xml` (https://github.com/Luoyacheng/legado-E, GPL-3.0):
// a Group / Book sources switch, the matching list (sources filterable by name), and
// All Sources / Cancel / OK buttons. BookRoom scopes are a single group or a single source.

import React, { useEffect, useMemo, useRef, useState } from 'react';
import Dialog from '@/components/Dialog';
import { useTranslation } from '@/hooks/useTranslation';
import { describeSearchScope } from './searchPrefs';
import { useCatalogSources } from './useCatalogSources';

interface SearchScopeDialogProps {
  isOpen: boolean;
  scope: string;
  onClose: () => void;
  onConfirm: (scope: string) => void;
}

type ScopeTab = 'group' | 'source';

const SearchScopeDialog: React.FC<SearchScopeDialogProps> = ({
  isOpen,
  scope,
  onClose,
  onConfirm,
}) => {
  const _ = useTranslation();
  const { sources, groups, loading, error, reload } = useCatalogSources(isOpen);
  const [tab, setTab] = useState<ScopeTab>('group');
  const [selected, setSelected] = useState('');
  const [filter, setFilter] = useState('');
  const initializedOpenRef = useRef(false);
  const resolvedKindRef = useRef(false);

  useEffect(() => {
    if (!isOpen) {
      initializedOpenRef.current = false;
      resolvedKindRef.current = false;
      return;
    }
    if (!initializedOpenRef.current) {
      initializedOpenRef.current = true;
      const { kind } = describeSearchScope(scope, sources);
      setTab(kind === 'source' ? 'source' : 'group');
      setSelected(scope);
      setFilter('');
      if (sources.length > 0) {
        resolvedKindRef.current = true;
      }
      return;
    }
    // Resolve initial kind once sources arrive without clobbering manual tab switches.
    if (!resolvedKindRef.current && sources.length > 0) {
      resolvedKindRef.current = true;
      const { kind } = describeSearchScope(scope, sources);
      if (kind === 'source') {
        setTab('source');
      }
    }
  }, [isOpen, scope, sources]);

  const visibleSources = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return sources;
    return sources.filter((s) => s.name.toLowerCase().includes(q));
  }, [sources, filter]);

  const options =
    tab === 'group'
      ? groups.map((g) => ({ value: g, label: g }))
      : visibleSources.map((s) => ({ value: s.id, label: s.name }));

  return (
    <Dialog
      isOpen={isOpen}
      onClose={onClose}
      title={_('Search scope')}
      boxClassName='sm:max-w-md'
      contentClassName='!px-4'
    >
      <div className='flex min-h-0 flex-col gap-3'>
        <div role='radiogroup' className='flex items-center gap-4 text-sm'>
          {(['group', 'source'] as const).map((t) => (
            <label key={t} className='flex cursor-pointer items-center gap-1.5'>
              <input
                type='radio'
                className='radio radio-sm'
                name='search-scope-kind'
                checked={tab === t}
                onChange={() => setTab(t)}
              />
              {t === 'group' ? _('Group') : _('Book sources')}
            </label>
          ))}
        </div>
        {tab === 'source' && (
          <input
            type='search'
            enterKeyHint='search'
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder={_('Search')}
            aria-label={_('Search')}
            className='input input-sm input-bordered w-full text-base sm:text-sm'
          />
        )}
        <div className='max-h-[50vh] min-h-24 overflow-y-auto'>
          {loading ? (
            <div className='flex justify-center py-6'>
              <span className='loading loading-spinner loading-sm' />
            </div>
          ) : error && options.length === 0 ? (
            <div className='flex flex-col items-center gap-2 py-6 text-center text-sm'>
              <span className='text-error'>{_('Failed to load sources')}</span>
              <button type='button' className='btn btn-ghost btn-xs' onClick={reload}>
                {_('Retry')}
              </button>
            </div>
          ) : options.length === 0 ? (
            <p className='text-base-content/55 py-6 text-center text-sm'>{_('Empty')}</p>
          ) : (
            <ul className='flex flex-col'>
              {options.map((opt) => (
                <li key={opt.value}>
                  <label className='hover:bg-base-200/60 flex cursor-pointer items-center gap-2 rounded px-2 py-2 text-sm'>
                    <input
                      type='radio'
                      className='radio radio-sm'
                      name='search-scope-item'
                      checked={selected === opt.value}
                      onChange={() => setSelected(opt.value)}
                    />
                    <span className='min-w-0 truncate'>{opt.label}</span>
                  </label>
                </li>
              ))}
            </ul>
          )}
        </div>
        <div className='flex items-center gap-2 pb-2'>
          <button
            type='button'
            className='btn btn-ghost btn-sm'
            onClick={() => {
              onConfirm('');
              onClose();
            }}
          >
            {_('All Sources')}
          </button>
          <div className='flex-1' />
          <button type='button' className='btn btn-ghost btn-sm' onClick={onClose}>
            {_('Cancel')}
          </button>
          <button
            type='button'
            className='btn btn-primary btn-sm'
            disabled={loading}
            onClick={() => {
              const valid =
                tab === 'group'
                  ? groups.includes(selected)
                  : sources.some((s) => s.id === selected);
              onConfirm(valid ? selected : '');
              onClose();
            }}
          >
            {_('OK')}
          </button>
        </div>
      </div>
    </Dialog>
  );
};

export default SearchScopeDialog;
