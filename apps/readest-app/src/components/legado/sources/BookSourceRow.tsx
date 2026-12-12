'use client';

// Layout and item menu follow 阅读Sigma (legado-E) `res/layout/item_book_source.xml`,
// `res/menu/book_source_item.xml` and `ui/book/source/manage/BookSourceAdapter.kt`
// (https://github.com/Luoyacheng/legado-E, GPL-3.0): selection checkbox carrying
// `name (group)`, enabled switch, more menu, an optional domain header above the row and the
// check-source message line below it. The source URL itself is never shown.

import clsx from 'clsx';
import React, { memo } from 'react';
import { MdMoreVert } from 'react-icons/md';
import Dropdown from '@/components/Dropdown';
import Menu from '@/components/Menu';
import MenuItem from '@/components/MenuItem';
import { useTranslation } from '@/hooks/useTranslation';
import type { LegadoSourceSummary } from '@/services/bookroom/discoverApi';
import {
  invalidGroupLabel,
  invalidSourceGroups,
  sourceDisplayName,
} from '@/components/legado/invalidGroups';

export type BookSourceRowAction =
  | 'open'
  | 'toTop'
  | 'toBottom'
  | 'login'
  | 'search'
  | 'delete'
  | 'toggleExplore'
  | 'clearInvalidGroups';

export interface BookSourceCheckBadge {
  ok: boolean;
  invalidGroups: string[];
}

interface BookSourceRowProps {
  source: LegadoSourceSummary;
  selected: boolean;
  /** Manual sort only, like Legado (`menu_top` / `menu_bottom` visibility). */
  showMoveActions: boolean;
  /** Domain section header shown above the row ("Group sources by domain"). */
  hostHeader?: string;
  checkPending: boolean;
  checkResult?: BookSourceCheckBadge;
  onToggleSelect: (sourceId: string) => void;
  onToggleEnabled: (source: LegadoSourceSummary, enabled: boolean) => void;
  onAction: (action: BookSourceRowAction, source: LegadoSourceSummary) => void;
}

const BookSourceRow: React.FC<BookSourceRowProps> = ({
  source,
  selected,
  showMoveActions,
  hostHeader,
  checkPending,
  checkResult,
  onToggleSelect,
  onToggleEnabled,
  onAction,
}) => {
  const _ = useTranslation();
  const displayName = sourceDisplayName(source);
  return (
    <li className='border-base-200 eink:border-base-content border-b'>
      {hostHeader && (
        <div className='text-primary eink:text-base-content truncate px-4 pt-3 text-sm font-medium'>
          {hostHeader}
        </div>
      )}
      <div className='flex min-h-12 items-center gap-2 ps-4 pe-2'>
        <input
          type='checkbox'
          className='checkbox checkbox-sm shrink-0'
          checked={selected}
          aria-label={displayName}
          onChange={() => onToggleSelect(source.sourceId)}
        />
        <button
          type='button'
          className='min-w-0 flex-1 truncate py-3 text-start text-sm'
          onClick={() => onAction('open', source)}
        >
          {displayName}
        </button>
        <input
          type='checkbox'
          className='toggle toggle-sm toggle-primary shrink-0'
          checked={source.enabled}
          aria-label={_('Enable {{name}}', { name: displayName })}
          title={_('Enable')}
          onChange={(e) => onToggleEnabled(source, e.target.checked)}
        />
        <Dropdown
          label={_('More menu')}
          className='dropdown-bottom dropdown-end'
          buttonClassName='btn btn-ghost btn-sm btn-circle'
          toggleButton={<MdMoreVert className='h-5 w-5' />}
        >
          <Menu className='dropdown-content w-48'>
            {showMoveActions && (
              <MenuItem
                label={_('To Top')}
                noIcon
                transient
                onClick={() => onAction('toTop', source)}
              />
            )}
            {showMoveActions && (
              <MenuItem
                label={_('To Bottom')}
                noIcon
                transient
                onClick={() => onAction('toBottom', source)}
              />
            )}
            {source.hasLoginUi && (
              <MenuItem
                label={_('Login')}
                noIcon
                transient
                onClick={() => onAction('login', source)}
              />
            )}
            <MenuItem
              label={_('Search')}
              noIcon
              transient
              onClick={() => onAction('search', source)}
            />
            <MenuItem
              label={_('Delete')}
              noIcon
              transient
              onClick={() => onAction('delete', source)}
            />
            <MenuItem
              label={source.enabledExplore ? _('Disable Discovery') : _('Enable Discovery')}
              noIcon
              transient
              onClick={() => onAction('toggleExplore', source)}
            />
            {invalidSourceGroups(source.bookSourceGroup).length > 0 && (
              <MenuItem
                label={_('Clear invalid tags')}
                noIcon
                transient
                onClick={() => onAction('clearInvalidGroups', source)}
              />
            )}
          </Menu>
        </Dropdown>
      </div>
      {(checkPending || checkResult) && (
        <div className='flex flex-wrap items-center gap-1 ps-11 pe-4 pb-2'>
          {checkPending ? (
            <span
              className='loading loading-spinner loading-xs'
              role='status'
              aria-label={_('Checking')}
            />
          ) : checkResult?.ok ? (
            <span className='badge badge-success badge-sm eink:badge-outline'>{_('Success')}</span>
          ) : checkResult && checkResult.invalidGroups.length > 0 ? (
            checkResult.invalidGroups.map((name) => (
              <span key={name} className={clsx('badge badge-error badge-sm', 'eink:badge-outline')}>
                {invalidGroupLabel(_, name)}
              </span>
            ))
          ) : (
            <span className='badge badge-error badge-sm eink:badge-outline'>
              {_('Check failed')}
            </span>
          )}
        </div>
      )}
    </li>
  );
};

export default memo(BookSourceRow);
