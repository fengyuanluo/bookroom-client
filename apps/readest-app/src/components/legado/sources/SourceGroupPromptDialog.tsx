'use client';

// Mirrors the group-name prompts of 阅读Sigma (legado-E)
// `ui/book/source/manage/BookSourceActivity.kt` (`selectionAddToGroups` /
// `selectionRemoveFromGroups`) and `GroupManageDialog.kt` (`editGroup`)
// (https://github.com/Luoyacheng/legado-E, GPL-3.0): one text field hinted "Group name" that
// suggests existing groups.

import React, { useId, useState } from 'react';
import Dialog from '@/components/Dialog';
import { useTranslation } from '@/hooks/useTranslation';

interface SourceGroupPromptDialogProps {
  title: string;
  initialValue?: string;
  suggestions: string[];
  onClose: () => void;
  onConfirm: (value: string) => void;
}

/** Mount only while open so each prompt starts from `initialValue`. */
const SourceGroupPromptDialog: React.FC<SourceGroupPromptDialogProps> = ({
  title,
  initialValue = '',
  suggestions,
  onClose,
  onConfirm,
}) => {
  const _ = useTranslation();
  const listId = useId();
  const [value, setValue] = useState(initialValue);

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = value.trim();
    if (trimmed) onConfirm(trimmed);
  };

  return (
    <Dialog
      isOpen
      onClose={onClose}
      title={title}
      aboveKeyboard
      boxClassName='sm:w-[400px]! sm:max-w-[400px]! sm:h-auto!'
    >
      <form className='flex flex-col gap-3 pt-2 pb-5' onSubmit={submit}>
        <input
          type='text'
          value={value}
          list={listId}
          autoFocus
          placeholder={_('Group name')}
          aria-label={_('Group name')}
          onChange={(e) => setValue(e.target.value)}
          className='input input-sm input-bordered w-full'
        />
        <datalist id={listId}>
          {suggestions.map((name) => (
            <option key={name} value={name} />
          ))}
        </datalist>
        <div className='flex justify-end gap-2'>
          <button type='button' className='btn btn-ghost btn-sm' onClick={onClose}>
            {_('Cancel')}
          </button>
          <button type='submit' className='btn btn-primary btn-sm' disabled={!value.trim()}>
            {_('OK')}
          </button>
        </div>
      </form>
    </Dialog>
  );
};

export default SourceGroupPromptDialog;
