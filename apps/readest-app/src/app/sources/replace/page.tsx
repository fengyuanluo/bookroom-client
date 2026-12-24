'use client';

// Ported from 阅读Sigma (legado-E) `ui/replace/ReplaceRuleActivity.kt` + `ReplaceRuleAdapter.kt`
// + `ReplaceRuleViewModel.kt` + `res/layout/activity_replace_rule.xml`, `res/menu/replace_rule.xml`,
// `replace_rule_sel.xml` (https://github.com/Luoyacheng/legado-E, GPL-3.0): searchable rule list,
// Groups menu that writes filter keywords into the search box, import local / online, new rule,
// and a selection bar (delete, enable / disable, to top / bottom, export selected).

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Dialog from '@/components/Dialog';
import LegadoToolbar from '@/components/legado/LegadoToolbar';
import ImportPreviewDialog from '@/components/legado/ImportPreviewDialog';
import ReplaceGroupManageDialog from '@/components/legado/rules/ReplaceGroupManageDialog';
import ReplaceRuleRow, {
  type ReplaceRuleRowAction,
} from '@/components/legado/rules/ReplaceRuleRow';
import SelectActionBar from '@/components/legado/rules/SelectActionBar';
import {
  GROUP_QUERY_PREFIX,
  filterReplaceRules,
  splitGroups,
} from '@/components/legado/rules/replaceRules';
import MenuItem from '@/components/MenuItem';
import { Toast } from '@/components/Toast';
import { useEnv } from '@/context/EnvContext';
import { useAppRouter } from '@/hooks/useAppRouter';
import { useTranslation } from '@/hooks/useTranslation';
import {
  DiscoverApiError,
  batchReplaceRules,
  deleteReplaceRule,
  exportSelectedReplaceRules,
  listReplaceRuleGroups,
  listReplaceRules,
  type LegadoGroupCount,
  type LegadoReplaceRule,
  type LegadoReplaceRuleBatchAction,
} from '@/services/bookroom/discoverApi';
import { friendlyErrorMessage } from '@/services/bookroom/friendlyError';
import { eventDispatcher } from '@/utils/event';

type RuleWithId = LegadoReplaceRule & { id: string };

const isForbiddenError = (err: unknown): boolean =>
  (typeof DiscoverApiError === 'function' &&
    err instanceof DiscoverApiError &&
    err.status === 403) ||
  (err instanceof Error &&
    err.name === 'DiscoverApiError' &&
    (err as { status?: unknown }).status === 403);

export default function ReplaceRulePage() {
  const _ = useTranslation();
  const tRef = useRef(_);
  tRef.current = _;
  const router = useAppRouter();
  const { appService } = useEnv();

  const [rules, setRules] = useState<RuleWithId[]>([]);
  const [groups, setGroups] = useState<LegadoGroupCount[]>([]);
  const [loading, setLoading] = useState(true);
  const [forbidden, setForbidden] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [confirmDelete, setConfirmDelete] = useState<RuleWithId[] | null>(null);
  const [groupManageOpen, setGroupManageOpen] = useState(false);
  const [importMode, setImportMode] = useState<'file' | 'url' | null>(null);
  const reloadSeqRef = useRef(0);
  const toggleQueuesRef = useRef<Map<string, Promise<void>>>(new Map());

  const reload = useCallback(async () => {
    const seq = ++reloadSeqRef.current;
    const [rulesRes, groupsRes] = await Promise.allSettled([
      listReplaceRules(),
      listReplaceRuleGroups(),
    ]);
    if (seq !== reloadSeqRef.current) return;
    if (rulesRes.status === 'fulfilled') {
      const nextRules = rulesRes.value
        .filter((r): r is RuleWithId => Boolean(r.id))
        .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
      setRules(nextRules);
      const validIds = new Set(nextRules.map((r) => r.id));
      setSelected((prev) => new Set([...prev].filter((id) => validIds.has(id))));
      setForbidden(false);
      setLoadError(null);
    } else if (isForbiddenError(rulesRes.reason)) {
      setForbidden(true);
      setLoadError(null);
    } else {
      const msg = friendlyErrorMessage(tRef.current, rulesRes.reason);
      setLoadError(msg);
      eventDispatcher.dispatch('toast', { type: 'error', message: msg });
    }
    if (groupsRes.status === 'fulfilled') {
      setGroups(groupsRes.value);
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  const queryKeys = useMemo(
    () => ({ enabled: _('Enabled'), disabled: _('Disabled'), noGroup: _('Ungrouped') }),
    [_],
  );
  const visible = useMemo(
    () => filterReplaceRules(rules, query, queryKeys),
    [rules, query, queryKeys],
  );
  // Legado's adapter selection only counts rows currently shown, in list order.
  const selection = useMemo(() => visible.filter((r) => selected.has(r.id)), [visible, selected]);

  const handleQueryChange = useCallback((nextQuery: string) => {
    setQuery(nextQuery);
    setSelected(new Set());
  }, []);

  const runMutation = useCallback(
    async (op: () => Promise<unknown>): Promise<boolean> => {
      let ok = false;
      try {
        await op();
        ok = true;
      } catch (err) {
        if (isForbiddenError(err)) {
          setForbidden(true);
        } else {
          eventDispatcher.dispatch('toast', {
            type: 'error',
            message: friendlyErrorMessage(tRef.current, err),
          });
        }
      }
      await reload();
      return ok;
    },
    [reload],
  );

  const runBatch = useCallback(
    (ids: string[], action: LegadoReplaceRuleBatchAction) =>
      runMutation(() => batchReplaceRules(ids, action)),
    [runMutation],
  );

  const handleToggleSelect = useCallback((id: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const handleToggleEnabled = useCallback(
    (rule: RuleWithId, enabled: boolean) => {
      setRules((prev) => prev.map((r) => (r.id === rule.id ? { ...r, isEnabled: enabled } : r)));
      const prevChain = toggleQueuesRef.current.get(rule.id) ?? Promise.resolve();
      const nextChain = prevChain
        .catch(() => {})
        .then(async () => {
          try {
            await batchReplaceRules([rule.id], enabled ? 'enable' : 'disable');
          } catch (err) {
            if (isForbiddenError(err)) {
              setForbidden(true);
            } else {
              if (toggleQueuesRef.current.get(rule.id) === nextChain) {
                setRules((prev) =>
                  prev.map((r) => (r.id === rule.id ? { ...r, isEnabled: !enabled } : r)),
                );
              }
              eventDispatcher.dispatch('toast', {
                type: 'error',
                message: friendlyErrorMessage(tRef.current, err),
              });
            }
          }
        })
        .finally(() => {
          if (toggleQueuesRef.current.get(rule.id) === nextChain) {
            toggleQueuesRef.current.delete(rule.id);
            if (toggleQueuesRef.current.size === 0) {
              void reload();
            }
          }
        });
      toggleQueuesRef.current.set(rule.id, nextChain);
    },
    [reload],
  );

  const handleEdit = useCallback(
    (id: string) => router.push(`/sources/replace/edit?id=${encodeURIComponent(id)}`),
    [router],
  );

  const handleRowAction = useCallback(
    (rule: RuleWithId, action: ReplaceRuleRowAction) => {
      if (action === 'delete') setConfirmDelete([rule]);
      else void runBatch([rule.id], action);
    },
    [runBatch],
  );

  const handleConfirmDelete = async () => {
    if (!confirmDelete) return;
    const targets = confirmDelete;
    setConfirmDelete(null);
    const ok = await runMutation(() =>
      targets.length === 1
        ? deleteReplaceRule(targets[0]!.id)
        : batchReplaceRules(
            targets.map((r) => r.id),
            'delete',
          ),
    );
    if (!ok) return;
    setSelected((prev) => {
      const next = new Set(prev);
      for (const r of targets) next.delete(r.id);
      return next;
    });
  };

  const handleExport = async () => {
    try {
      const text = await exportSelectedReplaceRules(selection.map((r) => r.id));
      const saved = await appService?.saveFile('replaceRule.json', text, {
        mimeType: 'application/json',
      });
      if (saved)
        eventDispatcher.dispatch('toast', { type: 'success', message: _('export success') });
    } catch (err) {
      eventDispatcher.dispatch('toast', { type: 'error', message: friendlyErrorMessage(_, err) });
    }
  };

  const handleSelectAll = useCallback(
    (selectAll: boolean) => {
      setSelected(selectAll ? new Set(visible.map((r) => r.id)) : new Set());
    },
    [visible],
  );

  const handleInverse = useCallback(() => {
    setSelected((prev) => new Set(visible.filter((r) => !prev.has(r.id)).map((r) => r.id)));
  }, [visible]);

  const selectionIds = selection.map((r) => r.id);
  const ungroupedIds = useMemo(
    () => rules.filter((r) => splitGroups(r.group).length === 0).map((r) => r.id),
    [rules],
  );

  const menu = (
    <>
      <MenuItem label={_('Groups')} noIcon>
        <MenuItem
          label={_('Group management')}
          noIcon
          transient
          onClick={() => setGroupManageOpen(true)}
        />
        <MenuItem
          label={_('Enabled')}
          transient
          toggled={query === queryKeys.enabled}
          onClick={() => handleQueryChange(queryKeys.enabled)}
        />
        <MenuItem
          label={_('Disabled')}
          transient
          toggled={query === queryKeys.disabled}
          onClick={() => handleQueryChange(queryKeys.disabled)}
        />
        <MenuItem
          label={_('Ungrouped')}
          transient
          toggled={query === queryKeys.noGroup}
          onClick={() => handleQueryChange(queryKeys.noGroup)}
        />
        {groups.map((g) => (
          <MenuItem
            key={g.name}
            label={g.name}
            transient
            toggled={query === `${GROUP_QUERY_PREFIX}${g.name}`}
            onClick={() => handleQueryChange(`${GROUP_QUERY_PREFIX}${g.name}`)}
          />
        ))}
      </MenuItem>
      <MenuItem
        label={_('New replacement')}
        noIcon
        transient
        onClick={() => router.push('/sources/replace/edit')}
      />
      <MenuItem label={_('Import local')} noIcon transient onClick={() => setImportMode('file')} />
      <MenuItem label={_('Import online')} noIcon transient onClick={() => setImportMode('url')} />
    </>
  );

  if (forbidden) {
    return (
      <div className='bg-base-100 text-base-content flex h-dvh flex-col'>
        <LegadoToolbar title={_('Replacement')} backHref='/sources' />
        <div className='text-base-content/70 flex flex-1 items-center justify-center p-6 text-center text-sm'>
          {_('Administrator permission required')}
        </div>
      </div>
    );
  }

  return (
    <div className='bg-base-100 text-base-content flex h-dvh flex-col'>
      <LegadoToolbar title={_('Replacement')} backHref='/sources' menu={menu}>
        <input
          type='search'
          value={query}
          onChange={(e) => handleQueryChange(e.target.value)}
          placeholder={_('Search Replacement')}
          aria-label={_('Search Replacement')}
          className='input input-sm input-bordered w-full min-w-0 max-w-xs'
        />
      </LegadoToolbar>
      <main className='mx-auto w-full max-w-5xl flex-1 overflow-y-auto'>
        {loading && rules.length === 0 ? (
          <div className='flex justify-center py-10'>
            <span className='loading loading-spinner loading-md' />
          </div>
        ) : loadError && rules.length === 0 ? (
          <div className='flex flex-col items-center gap-3 p-6 text-center text-sm'>
            <p className='text-error'>{loadError}</p>
            <button type='button' className='btn btn-sm' onClick={() => void reload()}>
              {_('Retry')}
            </button>
          </div>
        ) : visible.length === 0 ? (
          <div className='flex flex-col items-center gap-3 px-6 py-16 text-center text-sm'>
            <p className='text-base-content/60'>{_('No replacement rules yet.')}</p>
            <button
              type='button'
              className='btn btn-primary btn-sm'
              onClick={() => setImportMode('file')}
            >
              {_('New replacement rule')}
            </button>
          </div>
        ) : (
          visible.map((rule) => (
            <ReplaceRuleRow
              key={rule.id}
              rule={rule}
              selected={selected.has(rule.id)}
              onToggleSelect={handleToggleSelect}
              onToggleEnabled={handleToggleEnabled}
              onEdit={handleEdit}
              onAction={handleRowAction}
            />
          ))
        )}
      </main>
      <SelectActionBar
        selectedCount={selection.length}
        totalCount={visible.length}
        mainActionLabel={_('Delete')}
        onSelectAll={handleSelectAll}
        onInverse={handleInverse}
        onMainAction={() => setConfirmDelete(selection)}
        menu={
          <>
            <MenuItem
              label={_('Enable selected')}
              noIcon
              transient
              onClick={() => void runBatch(selectionIds, 'enable')}
            />
            <MenuItem
              label={_('Disable selected')}
              noIcon
              transient
              onClick={() => void runBatch(selectionIds, 'disable')}
            />
            <MenuItem
              label={_('Selection To Top')}
              noIcon
              transient
              onClick={() => void runBatch(selectionIds, 'toTop')}
            />
            <MenuItem
              label={_('Selection To Bottom')}
              noIcon
              transient
              onClick={() => void runBatch(selectionIds, 'toBottom')}
            />
            <MenuItem
              label={_('Export selected')}
              noIcon
              transient
              onClick={() => void handleExport()}
            />
          </>
        }
      />

      {confirmDelete && (
        <Dialog
          isOpen
          onClose={() => setConfirmDelete(null)}
          title={_('Warning')}
          boxClassName='sm:w-[380px]! sm:max-w-[380px]! sm:h-auto!'
        >
          <div className='flex flex-col gap-3 pt-2 pb-5 text-sm'>
            <p className='whitespace-pre-line'>
              {_('Delete this item?')}
              {confirmDelete.length === 1 ? `\n${confirmDelete[0]!.name ?? ''}` : ''}
            </p>
            <div className='flex justify-end gap-2'>
              <button
                type='button'
                className='btn btn-ghost btn-sm'
                onClick={() => setConfirmDelete(null)}
              >
                {_('Cancel')}
              </button>
              <button
                type='button'
                className='btn btn-error btn-sm'
                onClick={() => void handleConfirmDelete()}
              >
                {_('OK')}
              </button>
            </div>
          </div>
        </Dialog>
      )}
      {groupManageOpen && (
        <ReplaceGroupManageDialog
          ungroupedIds={ungroupedIds}
          onClose={() => setGroupManageOpen(false)}
          onChanged={() => void reload()}
        />
      )}
      {importMode && (
        <ImportPreviewDialog
          kind='replaceRule'
          isOpen
          initialMode={importMode}
          onClose={() => setImportMode(null)}
          onImported={(count) => {
            eventDispatcher.dispatch('toast', {
              type: 'success',
              message: _('Imported {{count}} replace rules', { count }),
            });
            void reload();
          }}
        />
      )}
      <Toast />
    </div>
  );
}
