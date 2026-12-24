'use client';

// Ported from 阅读Sigma (legado-E) `ui/rss/subscription/RuleSubActivity.kt#editSubscription` +
// `res/layout/dialog_rule_sub_edit.xml` (https://github.com/Luoyacheng/legado-E, GPL-3.0):
// type spinner (book sources / replace rules only — the RSS type is not supported), name, url,
// auto update + silent update + interval in hours, url required and unique. BookRoom adds the
// server-side options (trusted hosts, default enabled, prune on sync) in plain language.

import React, { useState } from 'react';
import Dialog from '@/components/Dialog';
import { useTranslation } from '@/hooks/useTranslation';
import { upsertRuleSub, type LegadoRuleSub } from '@/services/bookroom/discoverApi';
import { friendlyErrorMessage } from '@/services/bookroom/friendlyError';

/** Server rule-sub types offered in the UI (BookRoom stores replace rules as type 3). */
export const RULE_SUB_TYPE_BOOK_SOURCE = 0;
export const RULE_SUB_TYPE_REPLACE_RULE = 3;

const PRUNE_PREF_PREFIX = 'bookroom:legado:ruleSub:prune:';

/** "Prune removed disabled sources when syncing" is a per-sync option, remembered locally per subscription. */
export function readPrunePref(subId: string | undefined): boolean {
  if (!subId || typeof window === 'undefined') return false;
  try {
    return window.localStorage.getItem(PRUNE_PREF_PREFIX + subId) === 'true';
  } catch {
    return false;
  }
}

export function writePrunePref(subId: string, value: boolean): void {
  if (typeof window === 'undefined') return;
  try {
    if (value) window.localStorage.setItem(PRUNE_PREF_PREFIX + subId, 'true');
    else window.localStorage.removeItem(PRUNE_PREF_PREFIX + subId);
  } catch {}
}

function validateSubscriptionUrl(raw: string): 'empty' | 'invalid' | 'userinfo' | null {
  const trimmed = raw.trim();
  if (!trimmed) return 'empty';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return 'invalid';
    if (!parsed.hostname) return 'invalid';
    if (parsed.username || parsed.password) return 'userinfo';
    return null;
  } catch {
    return 'invalid';
  }
}

interface RuleSubEditDialogProps {
  /** The subscription being edited; a new one has no `id`. */
  sub: LegadoRuleSub;
  /** All subscriptions, for Legado's duplicate-url check. */
  existing: LegadoRuleSub[];
  onClose: () => void;
  onSaved: (saved: LegadoRuleSub) => void;
}

const RuleSubEditDialog: React.FC<RuleSubEditDialogProps> = ({
  sub,
  existing,
  onClose,
  onSaved,
}) => {
  const _ = useTranslation();
  const [type, setType] = useState(
    sub.type === RULE_SUB_TYPE_REPLACE_RULE
      ? RULE_SUB_TYPE_REPLACE_RULE
      : RULE_SUB_TYPE_BOOK_SOURCE,
  );
  const [name, setName] = useState(sub.name ?? '');
  const [url, setUrl] = useState(sub.url ?? '');
  const [autoUpdate, setAutoUpdate] = useState(sub.autoUpdate ?? false);
  const [silentUpdate, setSilentUpdate] = useState(sub.silentUpdate ?? false);
  const [intervalText, setIntervalText] = useState(String(sub.updateInterval ?? 0));
  const [trusted, setTrusted] = useState(sub.isTrusted ?? false);
  const [defaultEnabled, setDefaultEnabled] = useState(sub.defaultEnabled ?? true);
  const [prune, setPrune] = useState(() => readPrunePref(sub.id));
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const isBookSource = type === RULE_SUB_TYPE_BOOK_SOURCE;
  const intervalHours = Number.parseInt(intervalText, 10) || 0;

  const handleAutoUpdate = (checked: boolean) => {
    setAutoUpdate(checked);
    if (checked && intervalHours === 0) setIntervalText('24');
    if (!checked) {
      setIntervalText('0');
      setSilentUpdate(false);
    }
  };

  const handleInterval = (value: string) => {
    const digits = value.replace(/\D/g, '');
    setIntervalText(digits);
    if (Number.parseInt(digits, 10) === 0) {
      setAutoUpdate(false);
      setSilentUpdate(false);
    }
  };

  const handleSave = async () => {
    const trimmedUrl = url.trim();
    const urlErr = validateSubscriptionUrl(trimmedUrl);
    if (urlErr === 'empty') {
      setError(_('Null url'));
      return;
    }
    if (urlErr === 'invalid') {
      setError(_('Please enter a valid http:// or https:// URL'));
      return;
    }
    if (urlErr === 'userinfo') {
      setError(_('Subscription URL cannot include a username or password'));
      return;
    }
    const dup = existing.find((s) => s.url === trimmedUrl && s.id !== sub.id);
    if (dup) {
      setError(`${_('This URL has subscribed')}(${dup.name ?? ''})`);
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const saved = await upsertRuleSub({
        ...sub,
        type,
        name: name.trim(),
        url: trimmedUrl,
        autoUpdate: autoUpdate && intervalHours > 0,
        silentUpdate: autoUpdate && intervalHours > 0 && silentUpdate,
        updateInterval: autoUpdate ? intervalHours : 0,
        isTrusted: trusted,
        defaultEnabled,
      });
      if (saved.id) writePrunePref(saved.id, isBookSource && prune);
      onSaved(saved);
    } catch (err) {
      setError(friendlyErrorMessage(_, err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      isOpen
      onClose={onClose}
      title={_('Rule Subscription')}
      aboveKeyboard
      boxClassName='sm:w-[440px]! sm:max-w-[440px]! sm:h-auto! sm:max-h-[85vh]!'
    >
      <form
        className='flex flex-col gap-3 pt-2 pb-5 text-sm'
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          void handleSave();
        }}
      >
        <label className='flex items-center gap-2'>
          <span className='text-primary'>{_('Type:')}</span>
          <select
            value={type}
            onChange={(e) => setType(Number(e.target.value))}
            className='select select-sm select-bordered'
          >
            <option value={RULE_SUB_TYPE_BOOK_SOURCE}>{_('Book source')}</option>
            <option value={RULE_SUB_TYPE_REPLACE_RULE}>{_('Replace rules')}</option>
          </select>
        </label>
        <label className='flex flex-col gap-1'>
          <span>{_('Name')}</span>
          <input
            type='text'
            value={name}
            onChange={(e) => setName(e.target.value)}
            className='input input-sm input-bordered w-full'
          />
        </label>
        <label className='flex flex-col gap-1'>
          <span>{_('URL')}</span>
          <input
            type='url'
            inputMode='url'
            value={url}
            autoComplete='off'
            onChange={(e) => setUrl(e.target.value)}
            className='input input-sm input-bordered w-full'
          />
        </label>
        <div className='flex flex-wrap items-center gap-x-4 gap-y-2'>
          <label className='flex cursor-pointer items-center gap-2'>
            <input
              type='checkbox'
              className='checkbox checkbox-sm'
              checked={autoUpdate}
              onChange={(e) => handleAutoUpdate(e.target.checked)}
            />
            <span>{_('Auto update')}</span>
          </label>
          <label className='flex items-center gap-2'>
            <span>{_('Update interval')}</span>
            <input
              type='text'
              inputMode='numeric'
              aria-label={_('Update interval (hours)')}
              placeholder='24'
              value={intervalText}
              disabled={!autoUpdate}
              onChange={(e) => handleInterval(e.target.value)}
              className='input input-sm input-bordered w-16 text-center'
            />
            <span>{_('hours')}</span>
          </label>
        </div>
        <ToggleRow
          label={_('Silent background update')}
          hint={_('Update without notifications when the interval comes around')}
          checked={silentUpdate}
          disabled={!autoUpdate || intervalHours === 0}
          onChange={setSilentUpdate}
        />
        <ToggleRow
          label={_('Trusted')}
          hint={_('Enables internal hosts (home network, localhost) for this subscription')}
          checked={trusted}
          onChange={setTrusted}
        />
        {isBookSource && (
          <>
            <ToggleRow
              label={_('Enable newly imported sources by default')}
              checked={defaultEnabled}
              onChange={setDefaultEnabled}
            />
            <ToggleRow
              label={_('Prune removed disabled sources when syncing')}
              hint={_(
                'Sources dropped by the subscription are deleted if you have not enabled them (saved on this device, manual sync only)',
              )}
              checked={prune}
              onChange={setPrune}
            />
          </>
        )}
        {error && (
          <p role='alert' className='text-error text-xs'>
            {error}
          </p>
        )}
        <div className='border-base-200 bg-base-100 sticky bottom-0 z-10 -mx-6 mt-1 flex justify-end gap-2 border-t px-6 py-4'>
          <button type='button' className='btn btn-ghost btn-sm' onClick={onClose}>
            {_('Cancel')}
          </button>
          <button type='submit' className='btn btn-primary btn-sm' disabled={saving}>
            {saving ? <span className='loading loading-spinner loading-xs' /> : _('OK')}
          </button>
        </div>
      </form>
    </Dialog>
  );
};

interface ToggleRowProps {
  label: string;
  hint?: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
}

const ToggleRow: React.FC<ToggleRowProps> = ({ label, hint, checked, disabled, onChange }) => (
  <label className='flex cursor-pointer items-center justify-between gap-3'>
    <span className='flex min-w-0 flex-col'>
      <span>{label}</span>
      {hint && <span className='text-base-content/60 text-xs'>{hint}</span>}
    </span>
    <input
      type='checkbox'
      className='toggle toggle-sm toggle-primary shrink-0'
      checked={checked}
      disabled={disabled}
      onChange={(e) => onChange(e.target.checked)}
    />
  </label>
);

export default RuleSubEditDialog;
