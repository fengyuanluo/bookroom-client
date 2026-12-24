'use client';

// Ported from 阅读Sigma (legado-E) `ui/rss/subscription/RuleSubActivity.kt` +
// `res/layout/activity_rule_sub.xml` (https://github.com/Luoyacheng/legado-E, GPL-3.0):
// subscription list ordered by customOrder, add from the title bar, empty hint, tap a row to
// import its rules. BookRoom imports server-side, so tapping syncs and summarizes the result.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { MdAdd } from 'react-icons/md';
import Dialog from '@/components/Dialog';
import LegadoToolbar from '@/components/legado/LegadoToolbar';
import RuleSubDeleteDialog from '@/components/legado/rules/RuleSubDeleteDialog';
import RuleSubEditDialog, {
  RULE_SUB_TYPE_BOOK_SOURCE,
  readPrunePref,
  writePrunePref,
} from '@/components/legado/rules/RuleSubEditDialog';
import RuleSubRow from '@/components/legado/rules/RuleSubRow';
import { Toast } from '@/components/Toast';
import { useAppRouter } from '@/hooks/useAppRouter';
import { useTranslation, type TranslationFunc } from '@/hooks/useTranslation';
import {
  DiscoverApiError,
  batchLegadoSources,
  listRuleSubs,
  refreshRuleSub,
  type LegadoRuleSub,
} from '@/services/bookroom/discoverApi';
import type { LegadoRuleSubRefreshResponse } from '@/services/bookroom/contract.gen';
import { friendlyErrorMessage } from '@/services/bookroom/friendlyError';
import { eventDispatcher } from '@/utils/event';

const isForbiddenError = (err: unknown): boolean =>
  (typeof DiscoverApiError === 'function' &&
    err instanceof DiscoverApiError &&
    err.status === 403) ||
  (err instanceof Error &&
    err.name === 'DiscoverApiError' &&
    (err as { status?: unknown }).status === 403);

function refreshSummary(_: TranslationFunc, res: LegadoRuleSubRefreshResponse): string {
  if (res.notModified) return _('Already up to date');
  const parts = [
    _('Imported {{imported}}, updated {{updated}}, unchanged {{unchanged}}, failed {{failed}}', {
      imported: res.imported,
      updated: res.updated ?? 0,
      unchanged: res.unchanged ?? 0,
      failed: res.failed ?? 0,
    }),
  ];
  if ((res.skipped ?? 0) > 0) {
    parts.push(_('skipped {{count}}', { count: res.skipped ?? 0 }));
  }
  if ((res.conflicts ?? 0) > 0) {
    parts.push(_('conflicts {{count}}', { count: res.conflicts ?? 0 }));
  }
  if ((res.pruned ?? 0) > 0) {
    parts.push(_('Removed {{count}} disabled sources', { count: res.pruned ?? 0 }));
  }
  return parts.join('. ');
}

export default function RuleSubPage() {
  const _ = useTranslation();
  const tRef = useRef(_);
  tRef.current = _;
  const router = useAppRouter();
  const [subs, setSubs] = useState<LegadoRuleSub[]>([]);
  const [loading, setLoading] = useState(true);
  const [forbidden, setForbidden] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [refreshingIds, setRefreshingIds] = useState<Set<string>>(() => new Set());
  const [editing, setEditing] = useState<LegadoRuleSub | null>(null);
  const [deleting, setDeleting] = useState<(LegadoRuleSub & { id: string }) | null>(null);
  const [orphans, setOrphans] = useState<Record<string, string[]>>({});
  const [orphanConfirm, setOrphanConfirm] = useState<{ ids: string[]; subId: string } | null>(null);
  const reloadSeqRef = useRef(0);

  const reload = useCallback(async () => {
    const seq = ++reloadSeqRef.current;
    try {
      const next = await listRuleSubs();
      if (seq !== reloadSeqRef.current) return;
      setSubs(next);
      setForbidden(false);
      setLoadError(null);
    } catch (err) {
      if (seq !== reloadSeqRef.current) return;
      if (isForbiddenError(err)) {
        setForbidden(true);
        setLoadError(null);
      } else {
        setLoadError(friendlyErrorMessage(tRef.current, err));
      }
    } finally {
      if (seq === reloadSeqRef.current) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  const sorted = useMemo(
    () => [...subs].sort((a, b) => (a.customOrder ?? 0) - (b.customOrder ?? 0)),
    [subs],
  );

  const handleAdd = useCallback(() => {
    const maxOrder = subs.reduce((max, s) => Math.max(max, s.customOrder ?? 0), 0);
    setEditing({ url: '', type: RULE_SUB_TYPE_BOOK_SOURCE, customOrder: maxOrder + 1 });
  }, [subs]);

  const handleOpen = useCallback(
    async (sub: LegadoRuleSub) => {
      const subId = sub.id;
      if (!subId || refreshingIds.has(subId)) return;
      setRefreshingIds((prev) => new Set(prev).add(subId));
      try {
        const res = await refreshRuleSub(subId, {
          pruneRemoved: readPrunePref(subId),
        });
        const orphanedIds = res.orphanedEnabled ?? [];
        setOrphans((prev) => {
          const next = { ...prev };
          if (orphanedIds.length > 0) next[subId] = orphanedIds;
          else delete next[subId];
          return next;
        });
        eventDispatcher.dispatch('toast', {
          type: (res.failed ?? 0) > 0 || (res.conflicts ?? 0) > 0 ? 'warning' : 'success',
          message: refreshSummary(tRef.current, res),
        });
      } catch (err) {
        eventDispatcher.dispatch('toast', {
          type: 'error',
          message: friendlyErrorMessage(tRef.current, err),
        });
      } finally {
        setRefreshingIds((prev) => {
          const next = new Set(prev);
          next.delete(subId);
          return next;
        });
        void reload();
      }
    },
    [refreshingIds, reload],
  );

  const handleManageOrphans = useCallback(
    (sub: LegadoRuleSub) => {
      if (!sub.id) return;
      router.push(`/sources?subId=${encodeURIComponent(sub.id)}&filter=enabled`);
    },
    [router],
  );

  const handleRemoveOrphans = useCallback(
    (sub: LegadoRuleSub) => {
      if (!sub.id) return;
      const ids = orphans[sub.id] ?? [];
      if (ids.length === 0) return;
      setOrphanConfirm({ ids, subId: sub.id });
    },
    [orphans],
  );

  const confirmRemoveOrphans = useCallback(async () => {
    if (!orphanConfirm) return;
    const { ids, subId } = orphanConfirm;
    setOrphanConfirm(null);
    try {
      await batchLegadoSources(ids, 'delete');
      setOrphans((prev) => {
        const next = { ...prev };
        delete next[subId];
        return next;
      });
      eventDispatcher.dispatch('toast', {
        type: 'success',
        message: _('Deleted {{count}} sources', { count: ids.length }),
      });
      void reload();
    } catch (err) {
      eventDispatcher.dispatch('toast', { type: 'error', message: friendlyErrorMessage(_, err) });
    }
  }, [orphanConfirm, _, reload]);

  const handleEdit = useCallback((sub: LegadoRuleSub) => setEditing(sub), []);

  const handleDelete = useCallback((sub: LegadoRuleSub) => {
    if (sub.id) setDeleting({ ...sub, id: sub.id });
  }, []);

  const handleSaved = useCallback((saved: LegadoRuleSub) => {
    setEditing(null);
    setSubs((prev) =>
      prev.some((s) => s.id === saved.id)
        ? prev.map((s) => (s.id === saved.id ? saved : s))
        : [...prev, saved],
    );
  }, []);

  const handleDeleted = useCallback((subId: string) => {
    writePrunePref(subId, false);
    setDeleting(null);
    setSubs((prev) => prev.filter((s) => s.id !== subId));
    setOrphans((prev) => {
      if (!(subId in prev)) return prev;
      const next = { ...prev };
      delete next[subId];
      return next;
    });
  }, []);

  if (forbidden) {
    return (
      <div className='bg-base-100 text-base-content flex h-dvh flex-col'>
        <LegadoToolbar title={_('Rule Subscription')} backHref='/sources' />
        <div className='text-base-content/70 flex flex-1 items-center justify-center p-6 text-center text-sm'>
          {_('Administrator permission required')}
        </div>
      </div>
    );
  }

  return (
    <div className='bg-base-100 text-base-content flex h-dvh flex-col'>
      <LegadoToolbar
        title={_('Rule Subscription')}
        backHref='/sources'
        actions={
          <button
            type='button'
            className='btn btn-ghost btn-sm btn-circle'
            aria-label={_('Add')}
            title={_('Add')}
            onClick={handleAdd}
          >
            <MdAdd className='h-5 w-5' />
          </button>
        }
      />
      <main className='mx-auto w-full max-w-5xl flex-1 overflow-y-auto'>
        {loading ? (
          <div className='flex justify-center py-10'>
            <span className='loading loading-spinner loading-md' />
          </div>
        ) : loadError ? (
          <p className='text-error p-6 text-center text-sm'>{loadError}</p>
        ) : sorted.length === 0 ? (
          <p className='text-base-content/70 m-4 whitespace-pre-line pt-16 text-center text-sm'>
            {_(
              'Add the rule import address provided by the bosses\nClick to import rules after adding',
            )}
          </p>
        ) : (
          sorted.map((sub) => (
            <RuleSubRow
              key={sub.id ?? sub.url}
              sub={sub}
              refreshing={Boolean(sub.id && refreshingIds.has(sub.id))}
              orphanedCount={sub.id ? (orphans[sub.id]?.length ?? 0) : 0}
              onManageOrphans={handleManageOrphans}
              onRemoveOrphans={handleRemoveOrphans}
              onOpen={handleOpen}
              onEdit={handleEdit}
              onDelete={handleDelete}
            />
          ))
        )}
      </main>
      {editing && (
        <RuleSubEditDialog
          sub={editing}
          existing={subs}
          onClose={() => setEditing(null)}
          onSaved={handleSaved}
        />
      )}
      {deleting && (
        <RuleSubDeleteDialog
          sub={deleting}
          onClose={() => setDeleting(null)}
          onDeleted={handleDeleted}
        />
      )}
      <Dialog
        isOpen={orphanConfirm !== null}
        onClose={() => setOrphanConfirm(null)}
        title={_('Warning')}
        boxClassName='sm:w-[400px]! sm:max-w-[400px]! sm:h-auto!'
      >
        <div className='flex flex-col gap-4 pt-2 pb-5'>
          <p className='text-sm'>
            {_('Delete {{count}} sources that were removed from this subscription?', {
              count: orphanConfirm?.ids.length ?? 0,
            })}
          </p>
          <div className='flex justify-end gap-2'>
            <button
              type='button'
              className='btn btn-ghost btn-sm'
              onClick={() => setOrphanConfirm(null)}
            >
              {_('Cancel')}
            </button>
            <button
              type='button'
              className='btn btn-error btn-sm'
              onClick={() => void confirmRemoveOrphans()}
            >
              {_('OK')}
            </button>
          </div>
        </div>
      </Dialog>
      <Toast />
    </div>
  );
}
