import clsx from 'clsx';
import { useId, useRef, useState } from 'react';
import { IoEye, IoEyeOff } from 'react-icons/io5';
import { useTranslation } from '@/hooks/useTranslation';
import { BookRoomAuthError, changePassword } from '@/services/bookroom/session';
import { eventDispatcher } from '@/utils/event';

const ACTION_BUTTON_CLASS =
  'eink-bordered border-base-300 bg-base-200 hover:bg-base-300 text-base-content focus-visible:ring-base-content/30 w-full rounded-lg border px-5 py-3 text-sm font-medium transition-colors duration-200 active:scale-[0.99] focus-visible:outline-hidden focus-visible:ring-2 sm:w-auto';
const SIGN_OUT_BUTTON_CLASS =
  'eink-bordered border-error/30 bg-transparent text-error hover:bg-error/10 focus-visible:ring-error/40 w-full rounded-lg border px-5 py-3 text-sm font-medium transition-colors duration-200 active:scale-[0.99] focus-visible:outline-hidden focus-visible:ring-2 sm:ms-auto sm:w-auto';
const INPUT_CLASS = 'input eink-bordered w-full rounded-lg pe-11 placeholder:text-sm';

type PasswordFieldErrors = {
  currentPassword?: string;
  newPassword?: string;
  confirmPassword?: string;
};

interface AccountActionsProps {
  onLogout: () => void;
  onManageSync: () => void;
}

const AccountActions: React.FC<AccountActionsProps> = ({ onLogout, onManageSync }) => {
  const _ = useTranslation();
  const baseId = useId();
  const currentId = `${baseId}-current`;
  const newId = `${baseId}-new`;
  const confirmId = `${baseId}-confirm`;

  const currentRef = useRef<HTMLInputElement>(null);
  const newRef = useRef<HTMLInputElement>(null);
  const confirmRef = useRef<HTMLInputElement>(null);

  const [changingPassword, setChangingPassword] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [fieldErrors, setFieldErrors] = useState<PasswordFieldErrors>({});
  const [showCurrent, setShowCurrent] = useState(false);
  const [showNew, setShowNew] = useState(false);
  const [showConfirm, setShowConfirm] = useState(false);

  const resetPasswordForm = () => {
    setError('');
    setFieldErrors({});
    setShowCurrent(false);
    setShowNew(false);
    setShowConfirm(false);
  };

  const toggleChangePassword = () => {
    resetPasswordForm();
    setChangingPassword((open) => !open);
  };

  const handleCancelPassword = () => {
    resetPasswordForm();
    setChangingPassword(false);
  };

  const validateCurrent = (value: string): string | undefined =>
    value ? undefined : _('Enter your current password');

  const validateNew = (value: string): string | undefined => {
    if (!value) return _('Enter a new password');
    if (value.length < 8) return _('Password must be at least 8 characters');
    return undefined;
  };

  const validateConfirm = (value: string, expected: string): string | undefined => {
    if (!value) return _('Confirm your new password');
    if (value !== expected) return _('The new passwords do not match');
    return undefined;
  };

  const handleChangePassword = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const currentPassword = String(form.get('currentPassword') || '');
    const newPassword = String(form.get('newPassword') || '');
    const confirmPassword = String(form.get('confirmPassword') || '');

    const nextErrors: PasswordFieldErrors = {
      currentPassword: validateCurrent(currentPassword),
      newPassword: validateNew(newPassword),
      confirmPassword: validateConfirm(confirmPassword, newPassword),
    };
    setFieldErrors(nextErrors);
    setError('');

    if (nextErrors.currentPassword) {
      currentRef.current?.focus();
      return;
    }
    if (nextErrors.newPassword) {
      newRef.current?.focus();
      return;
    }
    if (nextErrors.confirmPassword) {
      confirmRef.current?.focus();
      return;
    }

    setSaving(true);
    try {
      await changePassword(currentPassword, newPassword);
      resetPasswordForm();
      setChangingPassword(false);
      eventDispatcher.dispatch('toast', { type: 'success', message: _('Password changed') });
    } catch (cause) {
      setError(
        cause instanceof BookRoomAuthError && cause.status === 401
          ? _('The current password is incorrect')
          : cause instanceof Error
            ? cause.message
            : _('Failed to change the password'),
      );
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className='flex flex-col gap-5'>
      <div className='flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-center'>
        <button type='button' onClick={onManageSync} className={ACTION_BUTTON_CLASS}>
          {_('Manage Sync')}
        </button>
        <button
          type='button'
          onClick={toggleChangePassword}
          aria-expanded={changingPassword}
          className={ACTION_BUTTON_CLASS}
        >
          {_('Change Password')}
        </button>
        <button type='button' onClick={onLogout} className={SIGN_OUT_BUTTON_CLASS}>
          {_('Sign Out')}
        </button>
      </div>
      {changingPassword && (
        <form
          onSubmit={handleChangePassword}
          noValidate
          className='border-base-300 flex max-w-md flex-col gap-2 border-t pt-5'
        >
          <div className='flex flex-col'>
            <label htmlFor={currentId} className='select-none px-0.5 py-1.5 text-sm font-medium'>
              {_('Current password')}
            </label>
            <div className='relative flex items-center'>
              <input
                ref={currentRef}
                id={currentId}
                name='currentPassword'
                type={showCurrent ? 'text' : 'password'}
                required
                autoComplete='current-password'
                aria-invalid={Boolean(fieldErrors.currentPassword)}
                aria-describedby={fieldErrors.currentPassword ? `${currentId}-error` : undefined}
                onBlur={(e) =>
                  setFieldErrors((prev) => ({
                    ...prev,
                    currentPassword: validateCurrent(e.target.value),
                  }))
                }
                onChange={(e) => {
                  if (fieldErrors.currentPassword) {
                    setFieldErrors((prev) => ({
                      ...prev,
                      currentPassword: validateCurrent(e.target.value),
                    }));
                  }
                }}
                className={clsx(INPUT_CLASS, fieldErrors.currentPassword && 'input-error')}
                disabled={saving}
              />
              <button
                type='button'
                onClick={() => setShowCurrent((v) => !v)}
                disabled={saving}
                aria-label={showCurrent ? _('Hide current password') : _('Show current password')}
                aria-pressed={showCurrent}
                className='btn btn-ghost btn-sm touch-target text-base-content/70 hover:text-base-content focus-visible:ring-base-content/30 absolute end-1 flex h-8 min-h-8 w-8 items-center justify-center rounded-md p-0 transition-colors duration-200 focus-visible:outline-hidden focus-visible:ring-2'
              >
                {showCurrent ? (
                  <IoEyeOff aria-hidden='true' className='h-4 w-4' />
                ) : (
                  <IoEye aria-hidden='true' className='h-4 w-4' />
                )}
              </button>
            </div>
            <p
              id={`${currentId}-error`}
              role={fieldErrors.currentPassword ? 'alert' : undefined}
              className='text-error mt-1 min-h-[1lh] px-0.5 text-xs'
            >
              {fieldErrors.currentPassword ?? ''}
            </p>
          </div>

          <div className='flex flex-col'>
            <label htmlFor={newId} className='select-none px-0.5 py-1.5 text-sm font-medium'>
              {_('New password')}
            </label>
            <div className='relative flex items-center'>
              <input
                ref={newRef}
                id={newId}
                name='newPassword'
                type={showNew ? 'text' : 'password'}
                required
                minLength={8}
                autoComplete='new-password'
                placeholder={_('At least 8 characters')}
                aria-invalid={Boolean(fieldErrors.newPassword)}
                aria-describedby={fieldErrors.newPassword ? `${newId}-error` : undefined}
                onBlur={(e) =>
                  setFieldErrors((prev) => ({
                    ...prev,
                    newPassword: validateNew(e.target.value),
                    confirmPassword: confirmRef.current?.value
                      ? validateConfirm(confirmRef.current.value, e.target.value)
                      : prev.confirmPassword,
                  }))
                }
                onChange={(e) => {
                  if (fieldErrors.newPassword) {
                    setFieldErrors((prev) => ({
                      ...prev,
                      newPassword: validateNew(e.target.value),
                    }));
                  }
                }}
                className={clsx(INPUT_CLASS, fieldErrors.newPassword && 'input-error')}
                disabled={saving}
              />
              <button
                type='button'
                onClick={() => setShowNew((v) => !v)}
                disabled={saving}
                aria-label={showNew ? _('Hide new password') : _('Show new password')}
                aria-pressed={showNew}
                className='btn btn-ghost btn-sm touch-target text-base-content/70 hover:text-base-content focus-visible:ring-base-content/30 absolute end-1 flex h-8 min-h-8 w-8 items-center justify-center rounded-md p-0 transition-colors duration-200 focus-visible:outline-hidden focus-visible:ring-2'
              >
                {showNew ? (
                  <IoEyeOff aria-hidden='true' className='h-4 w-4' />
                ) : (
                  <IoEye aria-hidden='true' className='h-4 w-4' />
                )}
              </button>
            </div>
            <p
              id={`${newId}-error`}
              role={fieldErrors.newPassword ? 'alert' : undefined}
              className='text-error mt-1 min-h-[1lh] px-0.5 text-xs'
            >
              {fieldErrors.newPassword ?? ''}
            </p>
          </div>

          <div className='flex flex-col'>
            <label htmlFor={confirmId} className='select-none px-0.5 py-1.5 text-sm font-medium'>
              {_('Confirm new password')}
            </label>
            <div className='relative flex items-center'>
              <input
                ref={confirmRef}
                id={confirmId}
                name='confirmPassword'
                type={showConfirm ? 'text' : 'password'}
                required
                minLength={8}
                autoComplete='new-password'
                aria-invalid={Boolean(fieldErrors.confirmPassword)}
                aria-describedby={fieldErrors.confirmPassword ? `${confirmId}-error` : undefined}
                onBlur={(e) =>
                  setFieldErrors((prev) => ({
                    ...prev,
                    confirmPassword: validateConfirm(e.target.value, newRef.current?.value ?? ''),
                  }))
                }
                onChange={(e) => {
                  if (fieldErrors.confirmPassword) {
                    setFieldErrors((prev) => ({
                      ...prev,
                      confirmPassword: validateConfirm(e.target.value, newRef.current?.value ?? ''),
                    }));
                  }
                }}
                className={clsx(INPUT_CLASS, fieldErrors.confirmPassword && 'input-error')}
                disabled={saving}
              />
              <button
                type='button'
                onClick={() => setShowConfirm((v) => !v)}
                disabled={saving}
                aria-label={showConfirm ? _('Hide confirm password') : _('Show confirm password')}
                aria-pressed={showConfirm}
                className='btn btn-ghost btn-sm touch-target text-base-content/70 hover:text-base-content focus-visible:ring-base-content/30 absolute end-1 flex h-8 min-h-8 w-8 items-center justify-center rounded-md p-0 transition-colors duration-200 focus-visible:outline-hidden focus-visible:ring-2'
              >
                {showConfirm ? (
                  <IoEyeOff aria-hidden='true' className='h-4 w-4' />
                ) : (
                  <IoEye aria-hidden='true' className='h-4 w-4' />
                )}
              </button>
            </div>
            <p
              id={`${confirmId}-error`}
              role={fieldErrors.confirmPassword ? 'alert' : undefined}
              className='text-error mt-1 min-h-[1lh] px-0.5 text-xs'
            >
              {fieldErrors.confirmPassword ?? ''}
            </p>
          </div>

          {error && (
            <p
              role='alert'
              className='eink-bordered border-error/30 bg-error/5 text-error rounded-lg border px-3 py-2 text-sm'
            >
              {error}
            </p>
          )}

          <div className='mt-2 flex items-center justify-end gap-2'>
            <button
              type='button'
              onClick={handleCancelPassword}
              disabled={saving}
              className='btn btn-ghost rounded-lg transition-colors duration-200 active:scale-[0.99] focus-visible:ring-base-content/30 focus-visible:outline-hidden focus-visible:ring-2'
            >
              {_('Cancel')}
            </button>
            <button
              type='submit'
              className='btn btn-primary rounded-lg transition-colors duration-200 active:scale-[0.99] focus-visible:ring-primary/40 focus-visible:outline-hidden focus-visible:ring-2'
              disabled={saving}
            >
              {saving && <span className='loading loading-spinner loading-sm' aria-hidden='true' />}
              {saving ? _('Saving…') : _('Save')}
            </button>
          </div>
        </form>
      )}
    </div>
  );
};

export default AccountActions;
