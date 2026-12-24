'use client';

// Ported from 阅读Sigma (legado-E) `ui/replace/GroupManageDialog.kt` +
// `ReplaceRuleViewModel.kt` (addGroup / upGroup / delGroup)
// (https://github.com/Luoyacheng/legado-E, GPL-3.0): group list with edit / delete, and an add
// action that puts every ungrouped rule into the new group.

import React, { useCallback, useEffect, useRef, useState } from 'react';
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

const GROUP_DELIMITER_RE = /[,;，；]/;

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
  const tRef = useRef(_);
  tRef.current = _;
  const [groups, setGroups] = useState<LegadoGroupCount[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [prompt, setPrompt] = useState<Prompt | null>(null);
  const [promptValue, setPromptValue] = useState('');
  const [promptError, setPromptError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<LegadoGroupCount | null>(null);

  const load = useCallback(async () => {
    try {
      setGroups(await listReplaceRuleGroups());
      setError(null);
    } catch (err) {
      setError(friendlyErrorMessage(tRef.current, err));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const mutate = async (op: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await op();
      onChanged();
      await load();
    } catch (err) {
      setError(friendlyErrorMessage(tRef.current, err));
    } finally {
      setBusy(false);
    }
  };

  const submitPrompt = () => {
    if (!prompt || busy) return;
    const value = promptValue.trim();
    if (GROUP_DELIMITER_RE.test(value)) {
      setPromptError(_('Group name cannot contain commas or semicolons'));
      return;
    }
    if (prompt.kind === 'add' && !value) {
      setPromptError(_('Group name cannot be empty'));
      return;
    }
    if (prompt.kind === 'add' && ungroupedIds.length === 0) {
      setPromptError(_('No ungrouped rules to add'));
      return;
    }
    setPromptError(null);
    setPrompt(null);
    if (prompt.kind === 'add') {
      void mutate(() => batchReplaceRules(ungroupedIds, 'addGroup', value));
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
      suspended={prompt !== null || confirmDelete !== null}
      title={_('Group management')}
      boxClassName='sm:w-[440px]! sm:max-w-[440px]! sm:h-auto! sm:max-h-[85vh]!'
    >
      <div className='flex flex-col gap-2 pt-2 pb-5 text-sm'>
        <div className='flex justify-end'>
          <button
            type='button'
            className='btn btn-ghost btn-sm'
            disabled={busy}
            onClick={() => {
              setPromptValue('');
              setPromptError(null);
              setError(null);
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
              disabled={busy}
              onClick={() => {
                setPromptValue(g.name);
                setPromptError(null);
                setError(null);
                setPrompt({ kind: 'edit', from: g.name });
              }}
            >
              {_('Edit')}
            </button>
            <button
              type='button'
              className='btn btn-ghost btn-xs text-error'
              disabled={busy}
              onClick={() => setConfirmDelete(g)}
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
          onClose={() => {
            setPrompt(null);
            setPromptError(null);
          }}
          title={prompt.kind === 'add' ? _('Add to Groups') : _('Group editing')}
          aboveKeyboard
          boxClassName='sm:w-[380px]! sm:max-w-[380px]! sm:h-auto!'
        >
          <form
            className='flex flex-col gap-3 pt-2 pb-5'
            onSubmit={(e) => {
              e.preventDefault();
              submitPrompt();
            }}
          >
            <input
              type='text'
              value={promptValue}
              autoFocus
              onChange={(e) => {
                setPromptError(null);
                setPromptValue(e.target.value);
              }}
              placeholder={_('Group name')}
              className='input input-sm input-bordered w-full'
            />
            {promptError && (
              <p role='alert' className='text-error text-xs'>
                {promptError}
              </p>
            )}
            <div className='border-base-200 bg-base-100 sticky bottom-0 z-10 -mx-6 mt-1 flex justify-end gap-2 border-t px-6 py-4'>
              <button
                type='button'
                className='btn btn-ghost btn-sm'
                disabled={busy}
                onClick={() => {
                  setPrompt(null);
                  setPromptError(null);
                }}
              >
                {_('Cancel')}
              </button>
              <button type='submit' className='btn btn-primary btn-sm' disabled={busy}>
                {_('OK')}
              </button>
            </div>
          </form>
        </Dialog>
      )}
      {confirmDelete && (
        <Dialog
          isOpen
          onClose={() => setConfirmDelete(null)}
          title={_('Warning')}
          boxClassName='sm:w-[380px]! sm:max-w-[380px]! sm:h-auto!'
        >
          <div className='flex flex-col gap-4 pt-2 pb-5 text-sm'>
            <p>
              {_('Remove group "{{name}}" from {{count}} rules?', {
                name: confirmDelete.name,
                count: confirmDelete.count,
              })}
            </p>
            <div className='flex justify-end gap-2'>
              <button
                type='button'
                className='btn btn-ghost btn-sm'
                disabled={busy}
                onClick={() => setConfirmDelete(null)}
              >
                {_('Cancel')}
              </button>
              <button
                type='button'
                className='btn btn-error btn-sm'
                disabled={busy}
                onClick={() => {
                  const target = confirmDelete.name;
                  setConfirmDelete(null);
                  void mutate(() => removeReplaceRuleGroup(target));
                }}
              >
                {_('Delete')}
              </button>
            </div>
          </div>
        </Dialog>
      )}
    </Dialog>
  );
};

export default ReplaceGroupManageDialog;
