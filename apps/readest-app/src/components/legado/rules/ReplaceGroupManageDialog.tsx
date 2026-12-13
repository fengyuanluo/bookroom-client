'use client';

// Ported from 阅读Sigma (legado-E) `ui/replace/GroupManageDialog.kt` +
// `ReplaceRuleViewModel.kt` (addGroup / upGroup / delGroup)
// (https://github.com/Luoyacheng/legado-E, GPL-3.0): group list with edit / delete, and an add
// action that puts every ungrouped rule into the new group.

import React, { useCallback, useEffect, useState } from 'react';
import { MdAdd } from 'react-icons/md';
import Dialog from '@/components/Dialog';
import { useTranslation } from '@/hooks/useTranslation';
import {
  batchReplaceRules,
  listReplaceRuleGroups,
  removeReplaceRuleGroup,
  renameReplaceRuleGroup,
  type LegadoGroupCount,
} from '@/services/bookroom/discoverApi';
import { friendlyErrorMessage } from '@/services/bookroom/friendlyError';

interface ReplaceGroupManageDialogProps {
  /** Ids of rules without a group; Legado's "Add to Groups" assigns the new group to them. */
  ungroupedIds: string[];
  onClose: () => void;
  /** Called after any change so the rule list reloads. */
  onChanged: () => void;
}

type Prompt = { kind: 'add' } | { kind: 'edit'; from: string };

const ReplaceGroupManageDialog: React.FC<ReplaceGroupManageDialogProps> = ({
  ungroupedIds,
  onClose,
  onChanged,
}) => {
  const _ = useTranslation();
  const [groups, setGroups] = useState<LegadoGroupCount[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [prompt, setPrompt] = useState<Prompt | null>(null);
  const [promptValue, setPromptValue] = useState('');

  const load = useCallback(async () => {
    try {
      setGroups(await listReplaceRuleGroups());
    } catch (err) {
      setError(friendlyErrorMessage(_, err));
    }
  }, [_]);

  useEffect(() => {
    void load();
  }, [load]);

  const mutate = async (op: () => Promise<unknown>) => {
    setError(null);
    try {
      await op();
      onChanged();
      await load();
    } catch (err) {
      setError(friendlyErrorMessage(_, err));
    }
  };

  const submitPrompt = () => {
    if (!prompt) return;
    const value = promptValue.trim();
    setPrompt(null);
    if (prompt.kind === 'add') {
      if (value && ungroupedIds.length > 0) {
        void mutate(() => batchReplaceRules(ungroupedIds, 'addGroup', value));
      }
    } else if (value !== prompt.from) {
      // Legado `upGroup` with an empty name drops the group from its rules.
      void mutate(() =>
        value ? renameReplaceRuleGroup(prompt.from, value) : removeReplaceRuleGroup(prompt.from),
      );
    }
  };

  return (
    <Dialog
      isOpen
      onClose={onClose}
      suspended={prompt !== null}
      title={_('Group management')}
      boxClassName='sm:w-[440px]! sm:max-w-[440px]! sm:h-auto! sm:max-h-[85vh]!'
    >
      <div className='flex flex-col gap-2 pt-2 pb-5 text-sm'>
        <div className='flex justify-end'>
          <button
            type='button'
            className='btn btn-ghost btn-sm'
            onClick={() => {
              setPromptValue('');
              setPrompt({ kind: 'add' });
            }}
          >
            <MdAdd className='h-4 w-4' />
            {_('Add to Groups')}
          </button>
        </div>
        {groups.map((g) => (
          <div
            key={g.name}
            className='border-base-200 eink:border-base-content flex items-center gap-2 border-b py-1.5'
          >
            <span className='min-w-0 flex-1 truncate'>
              {g.name} <span className='text-base-content/50'>({g.count})</span>
            </span>
            <button
              type='button'
              className='btn btn-ghost btn-xs'
              onClick={() => {
                setPromptValue(g.name);
                setPrompt({ kind: 'edit', from: g.name });
              }}
            >
              {_('Edit')}
            </button>
            <button
              type='button'
              className='btn btn-ghost btn-xs text-error'
              onClick={() => void mutate(() => removeReplaceRuleGroup(g.name))}
            >
              {_('Delete')}
            </button>
          </div>
        ))}
        {error && <p className='text-error text-xs'>{error}</p>}
      </div>

      {prompt && (
        <Dialog
          isOpen
          onClose={() => setPrompt(null)}
          title={prompt.kind === 'add' ? _('Add to Groups') : _('Group editing')}
          aboveKeyboard
          boxClassName='sm:w-[380px]! sm:max-w-[380px]! sm:h-auto!'
        >
          <div className='flex flex-col gap-3 pt-2 pb-5'>
            <input
              type='text'
              value={promptValue}
              autoFocus
              onChange={(e) => setPromptValue(e.target.value)}
              placeholder={_('Group name')}
              className='input input-sm input-bordered w-full'
            />
            <div className='border-base-200 bg-base-100 sticky bottom-0 z-10 -mx-6 mt-1 flex justify-end gap-2 border-t px-6 py-4'>
              <button
                type='button'
                className='btn btn-ghost btn-sm'
                onClick={() => setPrompt(null)}
              >
                {_('Cancel')}
              </button>
              <button type='button' className='btn btn-primary btn-sm' onClick={submitPrompt}>
                {_('OK')}
              </button>
            </div>
          </div>
        </Dialog>
      )}
    </Dialog>
  );
};

export default ReplaceGroupManageDialog;
