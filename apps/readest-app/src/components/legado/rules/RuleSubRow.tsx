'use client';

// Layout follows 阅读Sigma (legado-E) `res/layout/item_rule_sub.xml` + `RuleSubAdapter.kt`
// (https://github.com/Luoyacheng/legado-E, GPL-3.0): name, accent type tag + subscription
// address, edit button and a more menu; tapping the row imports from the subscription.

import clsx from 'clsx';
import React, { memo } from 'react';
import { MdEdit, MdMoreVert } from 'react-icons/md';
import Dropdown from '@/components/Dropdown';
import Menu from '@/components/Menu';
import MenuItem from '@/components/MenuItem';
import { useTranslation } from '@/hooks/useTranslation';
import type { LegadoRuleSub } from '@/services/bookroom/discoverApi';
import { RULE_SUB_TYPE_BOOK_SOURCE, RULE_SUB_TYPE_REPLACE_RULE } from './RuleSubEditDialog';

interface RuleSubRowProps {
  sub: LegadoRuleSub;
  refreshing: boolean;
  orphanedCount?: number;
  onOpen: (sub: LegadoRuleSub) => void;
  onEdit: (sub: LegadoRuleSub) => void;
  onDelete: (sub: LegadoRuleSub) => void;
  onManageOrphans?: (sub: LegadoRuleSub) => void;
  onRemoveOrphans?: (sub: LegadoRuleSub) => void;
}

const RuleSubRow: React.FC<RuleSubRowProps> = ({
  sub,
  refreshing,
  orphanedCount = 0,
  onOpen,
  onEdit,
  onDelete,
  onManageOrphans,
  onRemoveOrphans,
}) => {
  const _ = useTranslation();
  const typeLabel =
    sub.type === RULE_SUB_TYPE_REPLACE_RULE
      ? _('Replace rules')
      : sub.type === RULE_SUB_TYPE_BOOK_SOURCE || sub.type === undefined
        ? _('Book source')
        : null;

  return (
    <div className='border-base-200 eink:border-base-content border-b'>
      <div className='flex items-center gap-1 pe-2'>
        <button
          type='button'
          disabled={refreshing}
          onClick={() => onOpen(sub)}
          className={clsx(
            'hover:bg-base-200/60 flex min-w-0 flex-1 flex-col items-start gap-1 px-3 py-3 text-start',
            'focus-visible:bg-base-200 focus-visible:outline-hidden',
          )}
        >
          <span className='flex w-full min-w-0 items-center gap-2'>
            <span className='truncate text-base'>{sub.name || sub.url}</span>
            {refreshing && <span className='loading loading-spinner loading-xs shrink-0' />}
          </span>
          <span className='flex w-full min-w-0 items-center gap-2 text-xs'>
            {typeLabel && (
              <span className='bg-primary text-primary-content eink:bg-base-content eink:text-base-100 shrink-0 rounded-sm px-1 py-0.5'>
                {typeLabel}
              </span>
            )}
            <span className='text-base-content/60 truncate'>{sub.url}</span>
          </span>
          {(sub.failCount ?? 0) > 0 && (
            <span className='text-error text-xs'>{_('Last update failed')}</span>
          )}
        </button>
        <button
          type='button'
          disabled={refreshing}
          className='btn btn-ghost btn-sm btn-circle shrink-0'
          aria-label={_('Edit')}
          title={_('Edit')}
          onClick={() => onEdit(sub)}
        >
          <MdEdit className='h-5 w-5' />
        </button>
        <Dropdown
          label={_('More menu')}
          className='dropdown-bottom dropdown-end'
          buttonClassName='btn btn-ghost btn-sm btn-circle'
          toggleButton={<MdMoreVert className='h-5 w-5' />}
        >
          <Menu className='dropdown-content w-40'>
            <MenuItem
              label={_('Edit')}
              noIcon
              transient
              disabled={refreshing}
              onClick={() => onEdit(sub)}
            />
            <MenuItem
              label={_('Delete')}
              noIcon
              transient
              disabled={refreshing}
              onClick={() => onDelete(sub)}
            />
          </Menu>
        </Dropdown>
      </div>
      {orphanedCount > 0 && (
        <div className='bg-warning/10 border-warning/30 mx-3 mb-2 flex flex-wrap items-center gap-2 rounded-lg border px-3 py-2 text-xs'>
          <span className='min-w-0 flex-1'>
            {_('{{count}} sources were removed upstream but are still enabled', {
              count: orphanedCount,
            })}
          </span>
          <button
            type='button'
            className='btn btn-ghost btn-xs'
            onClick={() => onManageOrphans?.(sub)}
          >
            {_('Manage')}
          </button>
          <button
            type='button'
            className='btn btn-ghost btn-xs text-error'
            onClick={() => onRemoveOrphans?.(sub)}
          >
            {_('Remove')}
          </button>
        </div>
      )}
    </div>
  );
};

export default memo(RuleSubRow);
