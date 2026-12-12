'use client';

// Layout follows 阅读Sigma (legado-E) `res/layout/item_replace_rule.xml` +
// `ui/replace/ReplaceRuleAdapter.kt` + `res/menu/replace_rule_item.xml`
// (https://github.com/Luoyacheng/legado-E, GPL-3.0): selection checkbox labelled
// `name (group)`, enabled switch, edit button and a To Top / To Bottom / Delete menu.

import React, { memo } from 'react';
import { MdEdit, MdMoreVert } from 'react-icons/md';
import Dropdown from '@/components/Dropdown';
import Menu from '@/components/Menu';
import MenuItem from '@/components/MenuItem';
import { useTranslation } from '@/hooks/useTranslation';
import type { LegadoReplaceRule } from '@/services/bookroom/discoverApi';
import { displayNameGroup } from './replaceRules';

export type ReplaceRuleRowAction = 'toTop' | 'toBottom' | 'delete';

interface ReplaceRuleRowProps {
  rule: LegadoReplaceRule & { id: string };
  selected: boolean;
  onToggleSelect: (id: string) => void;
  onToggleEnabled: (rule: LegadoReplaceRule & { id: string }, enabled: boolean) => void;
  onEdit: (id: string) => void;
  onAction: (rule: LegadoReplaceRule & { id: string }, action: ReplaceRuleRowAction) => void;
}

const ReplaceRuleRow: React.FC<ReplaceRuleRowProps> = ({
  rule,
  selected,
  onToggleSelect,
  onToggleEnabled,
  onEdit,
  onAction,
}) => {
  const _ = useTranslation();
  const label = displayNameGroup(rule);

  return (
    <div className='border-base-200 eink:border-base-content flex items-center gap-1 border-b py-1 ps-4 pe-2'>
      <label className='flex min-w-0 flex-1 cursor-pointer items-center gap-2 py-1.5'>
        <input
          type='checkbox'
          className='checkbox checkbox-sm shrink-0'
          checked={selected}
          onChange={() => onToggleSelect(rule.id)}
        />
        <span className='truncate text-sm'>{label}</span>
      </label>
      <input
        type='checkbox'
        role='switch'
        aria-checked={rule.isEnabled ?? false}
        aria-label={_('Enable')}
        className='toggle toggle-sm toggle-primary mx-1.5 shrink-0'
        checked={rule.isEnabled ?? false}
        onChange={(e) => onToggleEnabled(rule, e.target.checked)}
      />
      <button
        type='button'
        className='btn btn-ghost btn-sm btn-circle shrink-0'
        aria-label={_('Edit')}
        title={_('Edit')}
        onClick={() => onEdit(rule.id)}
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
          <MenuItem label={_('To Top')} noIcon transient onClick={() => onAction(rule, 'toTop')} />
          <MenuItem
            label={_('To Bottom')}
            noIcon
            transient
            onClick={() => onAction(rule, 'toBottom')}
          />
          <MenuItem label={_('Delete')} noIcon transient onClick={() => onAction(rule, 'delete')} />
        </Menu>
      </Dropdown>
    </div>
  );
};

export default memo(ReplaceRuleRow);
