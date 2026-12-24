'use client';

import clsx from 'clsx';
import dayjs from 'dayjs';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { MdCheck, MdContentCopy, MdDeleteOutline, MdKey } from 'react-icons/md';
import { useTranslation } from '@/hooks/useTranslation';
import {
  createDeviceKey,
  listDeviceKeys,
  revokeDeviceKey,
  type CreatedDeviceKey,
  type DeviceKey,
} from '@/services/bookroom/devices';
import { writeTextToClipboard } from '@/utils/clipboard';
import { eventDispatcher } from '@/utils/event';

interface DeviceKeysSectionProps {
  server: string;
}

const formatDeviceDate = (iso: string): string => {
  const parsed = dayjs(iso);
  return parsed.isValid() ? parsed.format('YYYY-MM-DD') : iso;
};

export const DeviceKeysSection: React.FC<DeviceKeysSectionProps> = ({ server }) => {
  const _ = useTranslation();
  const translateRef = useRef(_);
  translateRef.current = _;
  const nameInputId = useId();
  const nameErrorId = useId();
  const passwordInputId = useId();
  const passwordErrorId = useId();
  const nameInputRef = useRef<HTMLInputElement>(null);
  const passwordInputRef = useRef<HTMLInputElement>(null);

  const [devices, setDevices] = useState<DeviceKey[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');

  const [deviceName, setDeviceName] = useState('');
  const [nameError, setNameError] = useState('');
  const [needsStepUp, setNeedsStepUp] = useState(false);
  const [currentPassword, setCurrentPassword] = useState('');
  const [passwordError, setPasswordError] = useState('');
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState('');

  const [createdKey, setCreatedKey] = useState<CreatedDeviceKey | null>(null);
  const [copiedField, setCopiedField] = useState<'key' | 'username' | null>(null);

  const [confirmingId, setConfirmingId] = useState<string | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [revokeError, setRevokeError] = useState('');

  const fetchDevices = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    setLoadError('');
    try {
      const items = await listDeviceKeys(signal);
      if (!signal?.aborted) {
        setDevices(Array.isArray(items) ? items : []);
      }
    } catch (cause) {
      if (signal?.aborted) return;
      setLoadError(
        cause instanceof Error && cause.message
          ? cause.message
          : translateRef.current('Failed to load device keys'),
      );
    } finally {
      if (!signal?.aborted) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void fetchDevices(controller.signal);
    return () => controller.abort();
  }, [fetchDevices]);

  useEffect(() => {
    if (needsStepUp) {
      passwordInputRef.current?.focus();
    }
  }, [needsStepUp]);

  const validateName = (value: string): string => {
    const trimmed = value.trim();
    if (!trimmed) return _('Enter a device name');
    if (trimmed.length > 100) return _('Device name must be 100 characters or fewer');
    return '';
  };

  const isUnauthorizedError = (cause: unknown): boolean =>
    Boolean(
      cause &&
        typeof cause === 'object' &&
        'status' in cause &&
        (cause as { status?: unknown }).status === 401,
    );

  const handleCreate = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const validationError = validateName(deviceName);
    if (validationError) {
      setNameError(validationError);
      nameInputRef.current?.focus();
      return;
    }
    if (needsStepUp && !currentPassword) {
      setPasswordError(_('Enter your current password'));
      passwordInputRef.current?.focus();
      return;
    }
    setNameError('');
    setPasswordError('');
    setCreateError('');
    setCreating(true);
    try {
      const issued = needsStepUp
        ? await createDeviceKey(deviceName.trim(), currentPassword)
        : await createDeviceKey(deviceName.trim());
      setCreatedKey(issued);
      setCopiedField(null);
      setDeviceName('');
      setCurrentPassword('');
      setNeedsStepUp(false);
      setPasswordError('');
      setDevices((prev) => [issued.device, ...prev.filter((d) => d.id !== issued.device.id)]);
      eventDispatcher.dispatch('toast', { type: 'success', message: _('Device key created') });
    } catch (cause) {
      if (isUnauthorizedError(cause)) {
        if (!needsStepUp) {
          setNeedsStepUp(true);
        }
        setCreateError(
          cause instanceof Error && cause.message
            ? cause.message
            : _('Please confirm your current password to create a device key'),
        );
      } else {
        setCreateError(
          cause instanceof Error && cause.message
            ? cause.message
            : _('Failed to create device key'),
        );
      }
    } finally {
      setCreating(false);
    }
  };

  const handleCopy = async (value: string, field: 'key' | 'username') => {
    const copied = await writeTextToClipboard(value);
    if (!copied) return;
    setCopiedField(field);
    eventDispatcher.dispatch('toast', {
      type: 'info',
      message: _('Copied to clipboard'),
      timeout: 2000,
    });
  };

  const handleRevoke = async (device: DeviceKey) => {
    setRevokingId(device.id);
    setRevokeError('');
    try {
      await revokeDeviceKey(device.id);
      setDevices((prev) => prev.filter((item) => item.id !== device.id));
      setConfirmingId(null);
      if (createdKey?.device.id === device.id) {
        setCreatedKey(null);
      }
      eventDispatcher.dispatch('toast', { type: 'success', message: _('Device key revoked') });
    } catch (cause) {
      setRevokeError(
        cause instanceof Error && cause.message ? cause.message : _('Failed to revoke device key'),
      );
    } finally {
      setRevokingId(null);
    }
  };

  return (
    <section aria-labelledby='device-keys-heading' className='flex flex-col gap-5'>
      <div className='flex flex-col gap-1.5'>
        <h3
          id='device-keys-heading'
          className='text-base-content text-lg font-semibold tracking-tight'
        >
          {_('Device Keys')}
        </h3>
        <p className='text-base-content/70 text-sm leading-relaxed'>
          {_(
            'Issue per-device keys to sign in from KOReader (KOSync) or OPDS clients without sharing your account password. Keys can be revoked individually.',
          )}
        </p>
      </div>

      <form onSubmit={handleCreate} noValidate className='flex flex-col gap-1.5'>
        <label
          htmlFor={nameInputId}
          className='text-base-content select-none px-0.5 text-sm font-medium'
        >
          {_('Device name')}
        </label>
        <div className='flex flex-col gap-2 sm:flex-row sm:items-center'>
          <input
            ref={nameInputRef}
            id={nameInputId}
            name='deviceName'
            type='text'
            maxLength={100}
            value={deviceName}
            onChange={(e) => {
              setDeviceName(e.target.value);
              if (nameError) setNameError(validateName(e.target.value));
              if (createError) setCreateError('');
            }}
            onBlur={() => {
              if (deviceName.length > 0) setNameError(validateName(deviceName));
            }}
            placeholder={_('e.g. Kobo Clara, KOReader')}
            aria-invalid={Boolean(nameError)}
            aria-describedby={nameError ? nameErrorId : undefined}
            className={clsx(
              'input eink-bordered w-full flex-1 rounded-lg placeholder:text-sm',
              nameError && 'input-error',
            )}
            disabled={creating}
          />
          <button
            type='submit'
            disabled={creating}
            className={clsx(
              'btn btn-primary shrink-0 rounded-lg transition-colors duration-200 active:scale-[0.99]',
              'focus-visible:ring-primary/40 focus-visible:outline-hidden focus-visible:ring-2',
            )}
          >
            {creating && <span className='loading loading-spinner loading-sm' aria-hidden='true' />}
            {creating ? _('Issuing…') : _('Issue Key')}
          </button>
        </div>
        <p
          id={nameErrorId}
          role={nameError ? 'alert' : undefined}
          className='text-error min-h-[1lh] px-0.5 text-xs'
        >
          {nameError}
        </p>
        {needsStepUp && (
          <div className='flex flex-col gap-1'>
            <label
              htmlFor={passwordInputId}
              className='text-base-content select-none px-0.5 text-sm font-medium'
            >
              {_('Current password')}
            </label>
            <input
              ref={passwordInputRef}
              id={passwordInputId}
              name='currentPassword'
              type='password'
              autoComplete='current-password'
              value={currentPassword}
              onChange={(e) => {
                setCurrentPassword(e.target.value);
                if (passwordError) setPasswordError('');
                if (createError) setCreateError('');
              }}
              placeholder={_('Enter your current password')}
              aria-invalid={Boolean(passwordError)}
              aria-describedby={passwordError ? passwordErrorId : undefined}
              className={clsx(
                'input eink-bordered w-full rounded-lg placeholder:text-sm',
                passwordError && 'input-error',
              )}
              disabled={creating}
            />
            {passwordError && (
              <p id={passwordErrorId} role='alert' className='text-error px-0.5 text-xs'>
                {passwordError}
              </p>
            )}
          </div>
        )}
        {createError && (
          <div
            role='alert'
            className='eink-bordered border-error/30 bg-error/5 text-error rounded-lg border px-3 py-2 text-sm'
          >
            {createError}
          </div>
        )}
      </form>

      {createdKey && (
        <div
          role='status'
          aria-live='polite'
          className='eink-bordered border-warning/40 bg-warning/10 flex flex-col gap-3 rounded-lg border p-4'
        >
          <div className='flex items-start justify-between gap-3'>
            <div className='flex flex-col gap-1'>
              <p className='text-base-content text-sm font-semibold'>
                {_('Device key issued for {{name}}', { name: createdKey.device.name })}
              </p>
              <p className='text-base-content/80 text-xs leading-relaxed'>
                {_('This key is shown only once. Save it now before dismissing.')}
              </p>
            </div>
            <button
              type='button'
              onClick={() => setCreatedKey(null)}
              className='btn btn-ghost btn-sm shrink-0 rounded-lg transition-colors duration-200 active:scale-[0.99] focus-visible:ring-base-content/30 focus-visible:outline-hidden focus-visible:ring-2'
            >
              {_('Done')}
            </button>
          </div>

          <div className='flex flex-col gap-2'>
            <div className='bg-base-100 border-base-300 eink-bordered flex items-center justify-between gap-2 rounded-lg border px-3 py-2'>
              <div className='min-w-0 flex-1'>
                <span className='text-base-content/70 block text-xs'>{_('Device key')}</span>
                <code className='text-base-content block select-all break-all font-mono text-sm font-medium'>
                  {createdKey.key}
                </code>
              </div>
              <button
                type='button'
                onClick={() => handleCopy(createdKey.key, 'key')}
                className='btn btn-ghost btn-sm shrink-0 gap-1 rounded-md transition-colors duration-200 active:scale-[0.99] focus-visible:ring-base-content/30 focus-visible:outline-hidden focus-visible:ring-2'
                aria-label={_('Copy device key')}
              >
                {copiedField === 'key' ? (
                  <MdCheck aria-hidden='true' className='h-4 w-4' />
                ) : (
                  <MdContentCopy aria-hidden='true' className='h-4 w-4' />
                )}
                <span>{copiedField === 'key' ? _('Copied') : _('Copy')}</span>
              </button>
            </div>

            <div className='bg-base-100 border-base-300 eink-bordered flex items-center justify-between gap-2 rounded-lg border px-3 py-2'>
              <div className='min-w-0 flex-1'>
                <span className='text-base-content/70 block text-xs'>{_('KOSync username')}</span>
                <code className='text-base-content block select-all break-all font-mono text-xs'>
                  {createdKey.kosyncUsername}
                </code>
              </div>
              <button
                type='button'
                onClick={() => handleCopy(createdKey.kosyncUsername, 'username')}
                className='btn btn-ghost btn-sm shrink-0 gap-1 rounded-md transition-colors duration-200 active:scale-[0.99] focus-visible:ring-base-content/30 focus-visible:outline-hidden focus-visible:ring-2'
                aria-label={_('Copy KOSync username')}
              >
                {copiedField === 'username' ? (
                  <MdCheck aria-hidden='true' className='h-4 w-4' />
                ) : (
                  <MdContentCopy aria-hidden='true' className='h-4 w-4' />
                )}
                <span>{copiedField === 'username' ? _('Copied') : _('Copy')}</span>
              </button>
            </div>

            {server && (
              <div className='text-base-content/75 flex flex-col gap-0.5 px-1 text-xs'>
                <p className='break-all'>
                  KOSync: <code className='font-mono'>{`${server}/kosync`}</code>
                </p>
                <p className='break-all'>
                  OPDS: <code className='font-mono'>{`${server}/opds`}</code>
                </p>
              </div>
            )}
          </div>
        </div>
      )}

      {revokeError && (
        <div
          role='alert'
          className='eink-bordered border-error/30 bg-error/5 text-error rounded-lg border px-3 py-2 text-sm'
        >
          {revokeError}
        </div>
      )}

      {loading ? (
        <div
          className='border-base-300 divide-base-200 bg-base-100 eink-bordered divide-y rounded-lg border'
          aria-busy='true'
          aria-label={_('Loading device keys…')}
        >
          {[0, 1].map((item) => (
            <div key={item} className='flex items-center justify-between gap-4 px-4 py-3.5'>
              <div className='flex flex-1 flex-col gap-2'>
                <div className='bg-base-300/70 motion-safe:animate-pulse h-4 w-36 rounded' />
                <div className='bg-base-300/50 motion-safe:animate-pulse h-3 w-48 rounded' />
              </div>
              <div className='bg-base-300/60 motion-safe:animate-pulse h-8 w-16 rounded-md' />
            </div>
          ))}
        </div>
      ) : loadError ? (
        <div
          role='alert'
          className='eink-bordered border-error/30 bg-error/5 flex flex-wrap items-center justify-between gap-3 rounded-lg border px-4 py-3 text-sm'
        >
          <span className='text-error'>{loadError}</span>
          <button
            type='button'
            onClick={() => void fetchDevices()}
            className='btn btn-ghost btn-sm rounded-md transition-colors duration-200 active:scale-[0.99] focus-visible:ring-base-content/30 focus-visible:outline-hidden focus-visible:ring-2'
          >
            {_('Retry')}
          </button>
        </div>
      ) : devices.length === 0 ? (
        <div className='border-base-300 bg-base-100 eink-bordered flex flex-col items-center gap-2 rounded-lg border border-dashed px-4 py-8 text-center'>
          <MdKey aria-hidden='true' className='text-base-content/45 h-7 w-7' />
          <p className='text-base-content text-sm font-medium'>{_('No device keys yet')}</p>
          <p className='text-base-content/70 max-w-sm text-xs leading-relaxed'>
            {_('Create a key above to connect KOReader or an OPDS reader.')}
          </p>
        </div>
      ) : (
        <ul className='bg-base-100 border-base-300 divide-base-200 eink-bordered divide-y rounded-lg border'>
          {devices.map((device) => {
            const isConfirming = confirmingId === device.id;
            const isRevoking = revokingId === device.id;
            return (
              <li
                key={device.id}
                className='flex flex-col gap-3 px-4 py-3 sm:flex-row sm:items-center sm:justify-between'
              >
                <div className='min-w-0 flex-1'>
                  <p className='text-base-content truncate text-sm font-medium' dir='auto'>
                    {device.name}
                  </p>
                  <div className='text-base-content/70 mt-0.5 flex flex-wrap gap-x-3 gap-y-0.5 text-xs'>
                    <span>
                      {_('Created {{date}}', { date: formatDeviceDate(device.createdAt) })}
                    </span>
                    <span>
                      {device.lastUsedAt
                        ? _('Last used {{date}}', { date: formatDeviceDate(device.lastUsedAt) })
                        : _('Never used')}
                    </span>
                  </div>
                </div>
                <div className='flex shrink-0 items-center gap-2'>
                  {isConfirming ? (
                    <>
                      <button
                        type='button'
                        onClick={() => setConfirmingId(null)}
                        disabled={isRevoking}
                        className='btn btn-ghost btn-sm rounded-md transition-colors duration-200 active:scale-[0.99] focus-visible:ring-base-content/30 focus-visible:outline-hidden focus-visible:ring-2'
                      >
                        {_('Cancel')}
                      </button>
                      <button
                        type='button'
                        onClick={() => void handleRevoke(device)}
                        disabled={isRevoking}
                        className='btn btn-error btn-sm rounded-md transition-colors duration-200 active:scale-[0.99] focus-visible:ring-error/40 focus-visible:outline-hidden focus-visible:ring-2'
                      >
                        {isRevoking && (
                          <span className='loading loading-spinner loading-xs' aria-hidden='true' />
                        )}
                        {isRevoking ? _('Revoking…') : _('Confirm Revoke')}
                      </button>
                    </>
                  ) : (
                    <button
                      type='button'
                      onClick={() => {
                        setRevokeError('');
                        setConfirmingId(device.id);
                      }}
                      disabled={revokingId !== null}
                      className='btn btn-ghost btn-sm text-error hover:bg-error/10 gap-1 rounded-md transition-colors duration-200 active:scale-[0.99] focus-visible:ring-error/40 focus-visible:outline-hidden focus-visible:ring-2'
                    >
                      <MdDeleteOutline aria-hidden='true' className='h-4 w-4' />
                      {_('Revoke')}
                    </button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
};
