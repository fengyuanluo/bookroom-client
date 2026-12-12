'use client';

// Mirrors 阅读Sigma (legado-E) `ui/widget/SelectActionBar.kt` as used by
// `ui/book/source/manage/BookSourceActivity.kt` with `res/menu/book_source_sel.xml`
// (https://github.com/Luoyacheng/legado-E, GPL-3.0): select-all checkbox with the
// `(selected/total)` count, Inverse, the Delete main action and the selection menu.

import React, { memo } from 'react';
import { MdMoreVert } from 'react-icons/md';
import Dropdown from '@/components/Dropdown';
import Menu from '@/components/Menu';
import MenuItem from '@/components/MenuItem';
import { useTranslation } from '@/hooks/useTranslation';
import { useThemeStore } from '@/store/themeStore';

export type SourceSelectionAction =
  | 'enable'
  | 'disable'
  | 'addGroup'
  | 'removeGroup'
  | 'enableExplore'
  | 'disableExplore'
  | 'toTop'
  | 'toBottom'
  | 'export'
  | 'check'
  | 'clearInvalidGroups'
  | 'selectInterval';

interface SourceSelectionBarProps {
  selectedCount: number;
  total: number;
  busy: boolean;
  checkRunning: boolean;
  onSelectAll: (selectAll: boolean) => void;
  onInvert: () => void;
  onDelete: () => void;
  onAction: (action: SourceSelectionAction) => void;
}

const SourceSelectionBar: React.FC<SourceSelectionBarProps> = ({
  selectedCount,
  total,
  busy,
  checkRunning,
  onSelectAll,
  onInvert,
  onDelete,
  onAction,
}) => {
  const _ = useTranslation();
  const insets = useThemeStore((s) => s.safeAreaInsets);
  const allSelected = total > 0 && selectedCount >= total;
  const none = selectedCount === 0;

  const item = (action: SourceSelectionAction, label: string, disabled = none) => (
    <MenuItem
      label={label}
      noIcon
      transient
      disabled={disabled || busy}
      onClick={() => onAction(action)}
    />
  );

  return (
    <footer
      className='border-base-200 bg-base-100 eink:border-base-content sticky bottom-0 z-10 border-t'
      style={{ paddingBottom: insets?.bottom ? `${insets.bottom}px` : undefined }}
    >
      <div className='mx-auto flex h-12 max-w-5xl items-center gap-2 ps-4 pe-2'>
        <label className='flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-sm'>
          <input
            type='checkbox'
            className='checkbox checkbox-sm'
            checked={allSelected}
            disabled={busy || total === 0}
            onChange={(e) => onSelectAll(e.target.checked)}
          />
          <span className='min-w-0 truncate max-sm:hidden'>{_('Select all')}</span>
          <span className='shrink-0 tabular-nums'>
            {_('({{selected}}/{{total}})', { selected: selectedCount, total })}
          </span>
        </label>
        <button
          type='button'
          className='btn btn-ghost btn-sm'
          disabled={busy || total === 0}
          onClick={onInvert}
        >
          {_('Inverse')}
        </button>
        <button
          type='button'
          className='btn btn-ghost btn-sm text-error eink:text-base-content'
          disabled={busy || none}
          onClick={onDelete}
        >
          {_('Delete')}
        </button>
        <Dropdown
          label={_('More menu')}
          className='dropdown-top dropdown-end'
          buttonClassName='btn btn-ghost btn-sm btn-circle'
          toggleButton={<MdMoreVert className='h-5 w-5' />}
        >
          <Menu className='dropdown-content w-60'>
            {item('enable', _('Enable selected'))}
            {item('disable', _('Disable selected'))}
            {item('addGroup', _('Add to Groups'))}
            {item('removeGroup', _('Remove from Groups'))}
            {item('enableExplore', _('Enable Discovery'))}
            {item('disableExplore', _('Disable Discovery'))}
            {item('toTop', _('Selection To Top'))}
            {item('toBottom', _('Selection To Bottom'))}
            {item('export', _('Export selected'))}
            {item('check', _('Check the selected source'), none || checkRunning)}
            {item('clearInvalidGroups', _('Clear invalid tags'))}
            {item('selectInterval', _('Select zones'))}
          </Menu>
        </Dropdown>
      </div>
    </footer>
  );
};

export default memo(SourceSelectionBar);
