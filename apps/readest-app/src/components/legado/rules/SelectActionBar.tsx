'use client';

// Ported from 阅读Sigma (legado-E) `ui/widget/SelectActionBar.kt` as used by
// `ui/replace/ReplaceRuleActivity.kt` (https://github.com/Luoyacheng/legado-E, GPL-3.0):
// select-all checkbox with the selected/total count, inverse, a main action and a menu.

import clsx from 'clsx';
import React from 'react';
import { MdMoreVert } from 'react-icons/md';
import Dropdown from '@/components/Dropdown';
import Menu from '@/components/Menu';
import { useTranslation } from '@/hooks/useTranslation';
import { useThemeStore } from '@/store/themeStore';

interface SelectActionBarProps {
  selectedCount: number;
  totalCount: number;
  mainActionLabel: string;
  onSelectAll: (selectAll: boolean) => void;
  onInverse: () => void;
  onMainAction: () => void;
  /** `MenuItem`s for the overflow menu. */
  menu: React.ReactNode;
}

const SelectActionBar: React.FC<SelectActionBarProps> = ({
  selectedCount,
  totalCount,
  mainActionLabel,
  onSelectAll,
  onInverse,
  onMainAction,
  menu,
}) => {
  const _ = useTranslation();
  const insets = useThemeStore((s) => s.safeAreaInsets);
  const allSelected = totalCount > 0 && selectedCount === totalCount;
  const disabled = selectedCount === 0;

  return (
    <footer
      className='border-base-200 bg-base-100 eink:border-base-content border-t'
      style={{ paddingBottom: insets?.bottom ? `${insets.bottom}px` : undefined }}
    >
      <div className='mx-auto flex h-12 max-w-5xl items-center gap-2 px-3'>
        <label className='flex min-w-0 cursor-pointer items-center gap-2 text-sm'>
          <input
            type='checkbox'
            className='checkbox checkbox-sm'
            checked={allSelected}
            onChange={(e) => onSelectAll(e.target.checked)}
          />
          <span className='truncate'>
            {allSelected
              ? _('Clear selection ({{selected}}/{{total}})', {
                  selected: selectedCount,
                  total: totalCount,
                })
              : _('Select all ({{selected}}/{{total}})', {
                  selected: selectedCount,
                  total: totalCount,
                })}
          </span>
        </label>
        <div className='flex-1' />
        <button type='button' className='btn btn-ghost btn-sm' onClick={onInverse}>
          {_('Inverse')}
        </button>
        <button
          type='button'
          className={clsx('btn btn-sm', disabled ? 'btn-disabled' : 'btn-primary')}
          disabled={disabled}
          onClick={onMainAction}
        >
          {mainActionLabel}
        </button>
        <Dropdown
          label={_('More menu')}
          disabled={disabled}
          className='dropdown-top dropdown-end'
          buttonClassName='btn btn-ghost btn-sm btn-circle'
          toggleButton={<MdMoreVert className='h-5 w-5' />}
        >
          <Menu className='dropdown-content w-56'>{menu}</Menu>
        </Dropdown>
      </div>
    </footer>
  );
};

export default SelectActionBar;
