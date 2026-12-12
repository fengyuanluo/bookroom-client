'use client';

// Ported from 阅读Sigma (legado-E) `ui/rss/subscription/RuleSubActivity.kt` +
// `res/layout/activity_rule_sub.xml` (https://github.com/Luoyacheng/legado-E, GPL-3.0):
// subscription list ordered by customOrder, add from the title bar, empty hint, tap a row to
// import its rules. BookRoom imports server-side, so tapping syncs and summarizes the result.

import { useCallback, useEffect, useMemo, useState } from 'react';
import { MdAdd } from 'react-icons/md';
import LegadoToolbar from '@/components/legado/LegadoToolbar';
import RuleSubDeleteDialog from '@/components/legado/rules/RuleSubDeleteDialog';
import RuleSubEditDialog, {
  RULE_SUB_TYPE_BOOK_SOURCE,
  readPrunePref,
  writePrunePref,
} from '@/components/legado/rules/RuleSubEditDialog';
import RuleSubRow from '@/components/legado/rules/RuleSubRow';
import { Toast } from '@/components/Toast';
import { useTranslation, type TranslationFunc } from '@/hooks/useTranslation';
import { listRuleSubs, refreshRuleSub, type LegadoRuleSub } from '@/services/bookroom/discoverApi';
import type { LegadoRuleSubRefreshResponse } from '@/services/bookroom/contract.gen';
import { friendlyErrorMessage } from '@/services/bookroom/friendlyError';
import { eventDispatcher } from '@/utils/event';

function refreshSummary(_: TranslationFunc, res: LegadoRuleSubRefreshResponse): string {
  if (res.notModified) return _('Already up to date');
  const summary = _(
    'Imported {{imported}}, updated {{updated}}, unchanged {{unchanged}}, failed {{failed}}',
    {
      imported: res.imported,
      updated: res.updated ?? 0,
      unchanged: res.unchanged ?? 0,
      failed: res.failed ?? 0,
    },
  );
  if (!res.pruned) return summary;
  return `${summary}. ${_('Removed {{count}} disabled sources', { count: res.pruned })}`;
}

export default function RuleSubPage() {
  const _ = useTranslation();
  const [subs, setSubs] = useState<LegadoRuleSub[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [refreshingId, setRefreshingId] = useState<string | null>(null);
  const [editing, setEditing] = useState<LegadoRuleSub | null>(null);
  const [deleting, setDeleting] = useState<(LegadoRuleSub & { id: string }) | null>(null);

  const reload = useCallback(async () => {
    try {
      setSubs(await listRuleSubs());
      setLoadError(null);
    } catch (err) {
      setLoadError(friendlyErrorMessage(_, err));
    } finally {
      setLoading(false);
    }
  }, [_]);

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
      if (!sub.id) return;
      setRefreshingId(sub.id);
      try {
        const res = await refreshRuleSub(sub.id, { pruneRemoved: readPrunePref(sub.id) });
        eventDispatcher.dispatch('toast', {
          type: (res.failed ?? 0) > 0 ? 'warning' : 'success',
          message: refreshSummary(_, res),
        });
      } catch (err) {
        eventDispatcher.dispatch('toast', { type: 'error', message: friendlyErrorMessage(_, err) });
      } finally {
        setRefreshingId(null);
        void reload();
      }
    },
    [_, reload],
  );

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
  }, []);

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
              refreshing={refreshingId !== null && refreshingId === sub.id}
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
      <Toast />
    </div>
  );
}
