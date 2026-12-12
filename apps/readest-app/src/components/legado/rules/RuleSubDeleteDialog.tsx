'use client';

// Confirmation for 阅读Sigma (legado-E) `ui/rss/subscription/RuleSubAdapter.kt` menu_del
// (https://github.com/Luoyacheng/legado-E, GPL-3.0). Legado deletes immediately; BookRoom asks
// first because a server-side subscription owns imported sources, and offers (unchecked by
// default) to also remove the disabled sources that only came from it.

import React, { useEffect, useState } from 'react';
import Dialog from '@/components/Dialog';
import { useTranslation } from '@/hooks/useTranslation';
import {
  deleteRuleSub,
  listLegadoSourcesSummary,
  type LegadoRuleSub,
} from '@/services/bookroom/discoverApi';
import { friendlyErrorMessage } from '@/services/bookroom/friendlyError';
import { RULE_SUB_TYPE_BOOK_SOURCE } from './RuleSubEditDialog';

interface RuleSubDeleteDialogProps {
  sub: LegadoRuleSub & { id: string };
  onClose: () => void;
  onDeleted: (subId: string) => void;
}

const RuleSubDeleteDialog: React.FC<RuleSubDeleteDialogProps> = ({ sub, onClose, onDeleted }) => {
  const _ = useTranslation();
  const ownsSources = (sub.type ?? RULE_SUB_TYPE_BOOK_SOURCE) === RULE_SUB_TYPE_BOOK_SOURCE;
  const [cleanupSources, setCleanupSources] = useState(false);
  const [disabledCount, setDisabledCount] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!cleanupSources || disabledCount !== null) return;
    let active = true;
    listLegadoSourcesSummary({ subId: sub.id, filter: 'disabled', limit: 1, offset: 0 })
      .then((res) => {
        if (active) setDisabledCount(res.total);
      })
      .catch(() => {
        // The count is informational only; deleting still works without it.
      });
    return () => {
      active = false;
    };
  }, [cleanupSources, disabledCount, sub.id]);

  const handleDelete = async () => {
    setBusy(true);
    setError(null);
    try {
      await deleteRuleSub(sub.id, { cleanupSources: ownsSources && cleanupSources });
      onDeleted(sub.id);
    } catch (err) {
      setError(friendlyErrorMessage(_, err));
      setBusy(false);
    }
  };

  return (
    <Dialog
      isOpen
      onClose={() => !busy && onClose()}
      title={_('Warning')}
      boxClassName='sm:w-[400px]! sm:max-w-[400px]! sm:h-auto!'
    >
      <div className='flex flex-col gap-3 pt-2 pb-5 text-sm'>
        <p className='whitespace-pre-line'>
          {_('Are you sure to delete it?')}
          {'\n'}
          {sub.name || sub.url}
        </p>
        {ownsSources && (
          <label className='flex cursor-pointer items-start gap-2'>
            <input
              type='checkbox'
              className='checkbox checkbox-sm mt-0.5'
              checked={cleanupSources}
              onChange={(e) => setCleanupSources(e.target.checked)}
            />
            <span className='flex flex-col'>
              <span>{_('Also delete disabled sources that only came from this subscription')}</span>
              <span className='text-base-content/60 text-xs'>
                {cleanupSources && disabledCount !== null
                  ? _('Up to {{count}} disabled sources will be removed', {
                      count: disabledCount,
                    })
                  : _('Sources you enabled are kept')}
              </span>
            </span>
          </label>
        )}
        {error && <p className='text-error text-xs'>{error}</p>}
        <div className='flex justify-end gap-2'>
          <button type='button' className='btn btn-ghost btn-sm' disabled={busy} onClick={onClose}>
            {_('Cancel')}
          </button>
          <button
            type='button'
            className='btn btn-error btn-sm'
            disabled={busy}
            onClick={() => void handleDelete()}
          >
            {busy ? <span className='loading loading-spinner loading-xs' /> : _('Delete')}
          </button>
        </div>
      </div>
    </Dialog>
  );
};

export default RuleSubDeleteDialog;
