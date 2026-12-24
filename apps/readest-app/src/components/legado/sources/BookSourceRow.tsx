'use client';

// Layout and item menu follow 阅读Sigma (legado-E) `res/layout/item_book_source.xml`,
// `res/menu/book_source_item.xml` and `ui/book/source/manage/BookSourceAdapter.kt`
// (https://github.com/Luoyacheng/legado-E, GPL-3.0): enabled switch, more menu, an
// optional domain header above the row and the check-source message line below it.
// Unlike Legado's `name (group)` title, the name is on its own line and the groups
// plus check-failure badges sit in a muted second line, matching /discover's rows.
// The source URL itself is never shown.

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
  visibleSourceGroups,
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
  disabled?: boolean;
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
  disabled = false,
  onToggleSelect,
  onToggleEnabled,
  onAction,
}) => {
  const _ = useTranslation();
  const displayName = source.bookSourceName.trim() || source.sourceId;
  const groups = visibleSourceGroups(source.bookSourceGroup).filter((g) => g !== displayName);
  // Badge tokens come from the row itself and, right after a check, from the
  // check result: map every token through invalidGroupLabel and dedupe so a
  // refreshed row never shows one twice or echoes raw internal errors.
  const invalidLabels = Array.from(
    new Set(
      [...invalidSourceGroups(source.bookSourceGroup), ...(checkResult?.invalidGroups ?? [])].map(
        (token) => invalidGroupLabel(_, token),
      ),
    ),
  );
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
          disabled={disabled}
          aria-label={displayName}
          onChange={() => onToggleSelect(source.sourceId)}
        />
        <button
          type='button'
          className='flex min-w-0 flex-1 flex-col items-start py-2 text-start text-sm'
          onClick={() => onAction('open', source)}
        >
          <span className='w-full truncate'>{displayName}</span>
          {(source.bookSourceType === 1 ||
            source.bookSourceType === 3 ||
            groups.length > 0 ||
            invalidLabels.length > 0) && (
            <span className='mt-0.5 flex min-w-0 flex-wrap items-center gap-1'>
              {source.bookSourceType === 1 && (
                <span className='badge badge-secondary badge-xs eink:badge-outline shrink-0'>
                  {_('Audio')}
                </span>
              )}
              {source.bookSourceType === 3 && (
                <span className='badge badge-accent badge-xs eink:badge-outline shrink-0'>
                  {_('File')}
                </span>
              )}
              {groups.length > 0 && (
                <span className='text-base-content/60 truncate text-xs'>{groups.join(' · ')}</span>
              )}
              {invalidLabels.map((label) => (
                <span
                  key={label}
                  className='badge badge-error badge-xs eink:badge-outline shrink-0'
                >
                  {label}
                </span>
              ))}
            </span>
          )}
        </button>
        <input
          type='checkbox'
          className='toggle toggle-sm toggle-primary shrink-0'
          checked={source.enabled}
          disabled={disabled}
          aria-label={_('Enable {{name}}', { name: displayName })}
          title={_('Enable')}
          onChange={(e) => onToggleEnabled(source, e.target.checked)}
        />
        <Dropdown
          label={_('More menu')}
          disabled={disabled}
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
                disabled={disabled}
                onClick={() => onAction('toTop', source)}
              />
            )}
            {showMoveActions && (
              <MenuItem
                label={_('To Bottom')}
                noIcon
                transient
                disabled={disabled}
                onClick={() => onAction('toBottom', source)}
              />
            )}
            {source.hasLoginUi && (
              <MenuItem
                label={_('Login')}
                noIcon
                transient
                disabled={disabled}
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
              disabled={disabled}
              onClick={() => onAction('delete', source)}
            />
            <MenuItem
              label={source.enabledExplore ? _('Disable Discovery') : _('Enable Discovery')}
              noIcon
              transient
              disabled={disabled}
              onClick={() => onAction('toggleExplore', source)}
            />
            {invalidSourceGroups(source.bookSourceGroup).length > 0 && (
              <MenuItem
                label={_('Clear invalid tags')}
                noIcon
                transient
                disabled={disabled}
                onClick={() => onAction('clearInvalidGroups', source)}
              />
            )}
          </Menu>
        </Dropdown>
      </div>
      {checkResult && (checkResult.ok || invalidLabels.length === 0) && (
        <div className='flex flex-wrap items-center gap-1 ps-11 pe-4 pb-2'>
          <span
            className={
              checkResult.ok
                ? 'badge badge-success badge-sm eink:badge-outline'
                : 'badge badge-error badge-sm eink:badge-outline'
            }
          >
            {checkResult.ok ? _('Success') : _('Check failed')}
          </span>
        </div>
      )}
      {checkPending && (
        <div className='flex flex-wrap items-center gap-1 ps-11 pe-4 pb-2'>
          <span
            className='loading loading-spinner loading-xs'
            role='status'
            aria-label={_('Checking')}
          />
        </div>
      )}
    </li>
  );
};

export default memo(BookSourceRow);
