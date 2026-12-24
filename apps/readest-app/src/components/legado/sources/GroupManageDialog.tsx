'use client';

// Ported from 阅读Sigma (legado-E) `ui/book/source/manage/GroupManageDialog.kt`
// (https://github.com/Luoyacheng/legado-E, GPL-3.0): every source group with Edit (rename the
// token on all its sources) and Delete (drop the token only; the sources stay).

import React, { useCallback, useEffect, useRef, useState } from 'react';
import Dialog from '@/components/Dialog';
import { useTranslation } from '@/hooks/useTranslation';
import {
  listLegadoSourceGroups,
  removeLegadoSourceGroup,
  renameLegadoSourceGroup,
  type LegadoGroupCount,
} from '@/services/bookroom/discoverApi';
import { friendlyErrorMessage } from '@/services/bookroom/friendlyError';

const GROUP_DELIMITER_RE = /[,;，；]/;

interface GroupManageDialogProps {
  isOpen: boolean;
  onClose: () => void;
  /** Called after a rename/delete so the caller can refresh its list and group menu. */
  onChanged: () => void;
}

const GroupManageDialog: React.FC<GroupManageDialogProps> = ({ isOpen, onClose, onChanged }) => {
  const _ = useTranslation();
  const tRef = useRef(_);
  tRef.current = _;
  const [groups, setGroups] = useState<LegadoGroupCount[]>([]);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [editValue, setEditValue] = useState('');
  const [promptError, setPromptError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<LegadoGroupCount | null>(null);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      setGroups(await listLegadoSourceGroups());
      setError(null);
    } catch (err) {
      setError(friendlyErrorMessage(tRef.current, err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (isOpen) void refresh();
  }, [isOpen, refresh]);

  const mutate = async (op: () => Promise<number>) => {
    setBusy(true);
    try {
      await op();
      setError(null);
      onChanged();
      await refresh();
    } catch (err) {
      setError(friendlyErrorMessage(tRef.current, err));
    } finally {
      setBusy(false);
    }
  };

  const handleRename = (from: string, to: string) => {
    const trimmed = to.trim();
    if (!trimmed || GROUP_DELIMITER_RE.test(trimmed)) {
      setPromptError(_('Group name cannot be empty or contain commas/semicolons'));
      return;
    }
    setPromptError(null);
    setEditing(null);
    if (trimmed === from) return;
    void mutate(() => renameLegadoSourceGroup(from, trimmed));
  };

  return (
    <>
      <Dialog
        isOpen={isOpen}
        onClose={onClose}
        suspended={editing !== null || confirmDelete !== null}
        title={_('Group management')}
        boxClassName='sm:w-[480px]! sm:max-w-[480px]! sm:h-auto! sm:max-h-[85vh]!'
      >
        <div className='flex flex-col gap-2 pt-2 pb-5'>
          {loading && groups.length === 0 && (
            <div className='text-base-content/60 flex items-center justify-center py-6 text-sm'>
              <span className='loading loading-spinner loading-sm me-2' />
              {_('Loading…')}
            </div>
          )}
          {!loading && groups.length === 0 && !error && (
            <div className='text-base-content/60 py-6 text-center text-sm'>{_('Empty')}</div>
          )}
          {error && <div className='text-error text-sm'>{error}</div>}
          <ul className='divide-base-200 eink:divide-base-content divide-y'>
            {groups.map((group) => (
              <li key={group.name} className='flex items-center gap-2 py-2'>
                <span className='min-w-0 flex-1 truncate text-sm'>{group.name}</span>
                <span className='text-base-content/60 shrink-0 text-xs'>{group.count}</span>
                <button
                  type='button'
                  className='btn btn-ghost btn-xs'
                  disabled={busy}
                  onClick={() => {
                    setEditValue(group.name);
                    setPromptError(null);
                    setEditing(group.name);
                  }}
                >
                  {_('Edit')}
                </button>
                <button
                  type='button'
                  className='btn btn-ghost btn-xs text-error eink:text-base-content'
                  disabled={busy}
                  onClick={() => setConfirmDelete(group)}
                >
                  {_('Delete')}
                </button>
              </li>
            ))}
          </ul>
        </div>
      </Dialog>
      {editing !== null && (
        <Dialog
          isOpen
          onClose={() => {
            setEditing(null);
            setPromptError(null);
          }}
          title={_('Group editing')}
          aboveKeyboard
          boxClassName='sm:w-[400px]! sm:max-w-[400px]! sm:h-auto!'
        >
          <form
            className='flex flex-col gap-3 pt-2 pb-5'
            onSubmit={(e) => {
              e.preventDefault();
              handleRename(editing, editValue);
            }}
          >
            <input
              type='text'
              value={editValue}
              autoFocus
              placeholder={_('Group name')}
              aria-label={_('Group name')}
              onChange={(e) => {
                setPromptError(null);
                setEditValue(e.target.value);
              }}
              className='input input-sm input-bordered w-full'
            />
            {promptError && (
              <p role='alert' className='text-error text-xs'>
                {promptError}
              </p>
            )}
            <div className='flex justify-end gap-2'>
              <button
                type='button'
                className='btn btn-ghost btn-sm'
                disabled={busy}
                onClick={() => {
                  setEditing(null);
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
              {_('Remove group "{{name}}" from {{count}} sources?', {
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
                  void mutate(() => removeLegadoSourceGroup(target));
                }}
              >
                {_('Delete')}
              </button>
            </div>
          </div>
        </Dialog>
      )}
    </>
  );
};

export default GroupManageDialog;
