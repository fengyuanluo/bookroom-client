'use client';
import clsx from 'clsx';
import Image from 'next/image';
import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { IoArrowBack, IoEye, IoEyeOff } from 'react-icons/io5';

import { useAuth } from '@/context/AuthContext';
import { useEnv } from '@/context/EnvContext';
import { useTheme } from '@/hooks/useTheme';
import { useThemeStore } from '@/store/themeStore';
import { useSettingsStore } from '@/store/settingsStore';
import { useEnsureSettingsLoaded } from '@/hooks/useEnsureSettingsLoaded';
import { useTranslation } from '@/hooks/useTranslation';
import { useTrafficLightStore } from '@/store/trafficLightStore';
import { getBaseUrl, isTauriAppPlatform } from '@/services/environment';
import {
  BookRoomAuthError,
  isInsecureRemoteHttpUrl,
  login,
  normalizeServerUrl,
} from '@/services/bookroom/session';
import { getHorizontalInsetStyle } from '@/utils/insets';
import WindowButtons from '@/components/WindowButtons';

const INPUT_CLASS = 'input eink-bordered w-full rounded-lg placeholder:text-sm';

type FieldErrors = {
  server?: string;
  username?: string;
  password?: string;
};

export default function AuthPage() {
  const _ = useTranslation();
  const router = useRouter();
  const { login: adoptSession } = useAuth();
  const { envConfig, appService } = useEnv();
  const { safeAreaInsets, isRoundedWindow, isIPhoneDuo } = useThemeStore();
  const { isTrafficLightVisible } = useTrafficLightStore();
  const { settings, setSettings, saveSettings } = useSettingsStore();

  const [defaultServer, setDefaultServer] = useState('');
  const [loading, setLoading] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState('');
  const [serverWarning, setServerWarning] = useState('');
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});

  const headerRef = useRef<HTMLDivElement>(null);
  const serverInputRef = useRef<HTMLInputElement>(null);
  const usernameInputRef = useRef<HTMLInputElement>(null);
  const passwordInputRef = useRef<HTMLInputElement>(null);
  const leavingRef = useRef(false);

  useTheme({ systemUIVisible: false });
  // A deep link can land here cold; hydrate before handleGoBack writes keepLogin.
  const settingsLoaded = useEnsureSettingsLoaded();

  useEffect(() => {
    const base = getBaseUrl();
    setDefaultServer(base);
    if (serverInputRef.current && !serverInputRef.current.value && base) {
      serverInputRef.current.value = base;
    }
    setServerWarning(
      base && isInsecureRemoteHttpUrl(base)
        ? _('Using unencrypted HTTP for a remote server; HTTPS is strongly recommended.')
        : '',
    );
  }, [_]);

  const updateServerWarning = (raw: string) => {
    setServerWarning(
      isInsecureRemoteHttpUrl(raw)
        ? _('Using unencrypted HTTP for a remote server; HTTPS is strongly recommended.')
        : '',
    );
  };

  const validateServer = (raw: string): string | undefined => {
    const trimmed = raw.trim();
    if (!trimmed) return _('Enter the remote address');
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) && !/^https?:\/\//i.test(trimmed)) {
      return _('Enter a valid HTTP or HTTPS address');
    }
    try {
      const normalized = normalizeServerUrl(trimmed);
      const parsed = new URL(normalized);
      if (!parsed.hostname || /\s/.test(trimmed)) {
        return _('Enter a valid remote address (e.g. https://books.example.com)');
      }
      return undefined;
    } catch {
      return _('Enter a valid remote address (e.g. https://books.example.com)');
    }
  };

  const validateUsername = (raw: string): string | undefined =>
    raw.trim() ? undefined : _('Enter your username or email');

  const validatePassword = (raw: string): string | undefined =>
    raw ? undefined : _('Enter your password');

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    // Read from the form's DOM state: mobile password managers fill WebView
    // inputs without events React state can track.
    const form = new FormData(event.currentTarget);
    const server = String(form.get('server') || '').trim();
    const username = String(form.get('username') || '').trim();
    const password = String(form.get('password') || '');

    const nextErrors: FieldErrors = {
      server: validateServer(server),
      username: validateUsername(username),
      password: validatePassword(password),
    };
    setFieldErrors(nextErrors);
    setError('');

    if (nextErrors.server) {
      serverInputRef.current?.focus();
      return;
    }
    if (nextErrors.username) {
      usernameInputRef.current?.focus();
      return;
    }
    if (nextErrors.password) {
      passwordInputRef.current?.focus();
      return;
    }

    setLoading(true);
    try {
      adoptSession(await login(server, username, password));
      router.replace(new URLSearchParams(window.location.search).get('redirect') || '/library');
    } catch (cause) {
      if (cause instanceof BookRoomAuthError && cause.status === 401) {
        setError(_('Incorrect username or password'));
      } else if (cause instanceof BookRoomAuthError) {
        setError(cause.message);
      } else {
        setError(_('Cannot reach BookRoom. Check the address and your connection.'));
      }
    } finally {
      setLoading(false);
    }
  };

  // Keep the focused field (and the button under it) inside the visible area
  // once the soft keyboard has finished resizing the viewport.
  const revealFocusedField = (event: React.FocusEvent<HTMLInputElement>) => {
    const field = event.currentTarget;
    setTimeout(() => field.scrollIntoView({ block: 'center', behavior: 'smooth' }), 150);
  };

  const handleGoBack = async () => {
    if (leavingRef.current) return;
    leavingRef.current = true;
    setLeaving(true);
    // Keep login false to avoid an endless redirect back to this page. On a
    // cold load the store is still empty, so read through to disk first (#7726/#7567).
    try {
      const service = await envConfig.getAppService();
      const current = settingsLoaded ? settings : await service.loadSettings();
      const next = { ...current, keepLogin: false };
      setSettings(next);
      await saveSettings(envConfig, next);
    } catch (cause) {
      console.error('Failed to clear keepLogin:', cause);
    }
    const redirectTo = new URLSearchParams(window.location.search).get('redirect');
    if (redirectTo) {
      router.replace(redirectTo);
    } else {
      router.back();
    }
  };

  const isWebPwa = appService?.appPlatform === 'web' && appService.hasSafeAreaInset;

  const panel = (
    <div className='flex w-full max-w-sm flex-col items-center gap-6'>
      <div className='flex flex-col items-center gap-3 text-center'>
        <Image src='/icon.png' alt='' width={56} height={56} className='eink-bordered rounded-xl' />
        <div>
          <h1 className='text-xl font-semibold tracking-tight'>{_('Sign in to BookRoom')}</h1>
          <p className='text-base-content/70 mt-1.5 text-sm leading-relaxed'>
            {_('Your library, reading progress, and highlights on every device.')}
          </p>
        </div>
      </div>
      <form method='post' onSubmit={handleSubmit} noValidate className='w-full space-y-2'>
        <div className='flex flex-col'>
          <label className='select-none px-1 py-1.5 text-sm font-medium' htmlFor='server'>
            {_('Remote Address')}
          </label>
          <input
            ref={serverInputRef}
            id='server'
            name='server'
            type='text'
            inputMode='url'
            dir='ltr'
            required
            autoCapitalize='off'
            autoCorrect='off'
            spellCheck={false}
            defaultValue={defaultServer}
            placeholder='https://books.example.com'
            onFocus={revealFocusedField}
            aria-invalid={Boolean(fieldErrors.server)}
            aria-describedby={fieldErrors.server ? 'server-error' : undefined}
            onBlur={(e) => {
              setFieldErrors((prev) => ({ ...prev, server: validateServer(e.target.value) }));
              updateServerWarning(e.target.value);
            }}
            onChange={(e) => {
              updateServerWarning(e.target.value);
              if (fieldErrors.server) {
                setFieldErrors((prev) => ({ ...prev, server: validateServer(e.target.value) }));
              }
            }}
            className={clsx(INPUT_CLASS, 'rtl:text-right', fieldErrors.server && 'input-error')}
            disabled={loading}
          />
          {fieldErrors.server ? (
            <p id='server-error' role='alert' className='text-error mt-1 min-h-[1lh] px-1 text-xs'>
              {fieldErrors.server}
            </p>
          ) : serverWarning ? (
            <p className='text-warning mt-1 min-h-[1lh] px-1 text-xs'>{serverWarning}</p>
          ) : (
            <p id='server-error' className='text-error mt-1 min-h-[1lh] px-1 text-xs' />
          )}
        </div>
        <div className='flex flex-col'>
          <label className='select-none px-1 py-1.5 text-sm font-medium' htmlFor='username'>
            {_('Username or email')}
          </label>
          <input
            ref={usernameInputRef}
            id='username'
            name='username'
            type='text'
            required
            autoCapitalize='off'
            autoCorrect='off'
            autoComplete='username'
            onFocus={revealFocusedField}
            aria-invalid={Boolean(fieldErrors.username)}
            aria-describedby={fieldErrors.username ? 'username-error' : undefined}
            onBlur={(e) =>
              setFieldErrors((prev) => ({ ...prev, username: validateUsername(e.target.value) }))
            }
            onChange={(e) => {
              if (fieldErrors.username) {
                setFieldErrors((prev) => ({
                  ...prev,
                  username: validateUsername(e.target.value),
                }));
              }
            }}
            className={clsx(INPUT_CLASS, fieldErrors.username && 'input-error')}
            disabled={loading}
          />
          <p
            id='username-error'
            role={fieldErrors.username ? 'alert' : undefined}
            className='text-error mt-1 min-h-[1lh] px-1 text-xs'
          >
            {fieldErrors.username ?? ''}
          </p>
        </div>
        <div className='flex flex-col'>
          <label className='select-none px-1 py-1.5 text-sm font-medium' htmlFor='password'>
            {_('Password')}
          </label>
          <div className='relative flex items-center'>
            <input
              ref={passwordInputRef}
              id='password'
              name='password'
              type={showPassword ? 'text' : 'password'}
              required
              autoComplete='current-password'
              onFocus={revealFocusedField}
              aria-invalid={Boolean(fieldErrors.password)}
              aria-describedby={fieldErrors.password ? 'password-error' : undefined}
              onBlur={(e) =>
                setFieldErrors((prev) => ({
                  ...prev,
                  password: validatePassword(e.target.value),
                }))
              }
              onChange={(e) => {
                if (fieldErrors.password) {
                  setFieldErrors((prev) => ({
                    ...prev,
                    password: validatePassword(e.target.value),
                  }));
                }
              }}
              className={clsx(INPUT_CLASS, 'pe-11', fieldErrors.password && 'input-error')}
              disabled={loading}
            />
            <button
              type='button'
              onClick={() => setShowPassword((visible) => !visible)}
              disabled={loading}
              aria-label={showPassword ? _('Hide password') : _('Show password')}
              aria-pressed={showPassword}
              className='btn btn-ghost btn-sm touch-target text-base-content/70 hover:text-base-content focus-visible:ring-base-content/30 absolute end-1 flex h-8 min-h-8 w-8 items-center justify-center rounded-md p-0 transition-colors duration-200 focus-visible:outline-hidden focus-visible:ring-2'
            >
              {showPassword ? (
                <IoEyeOff aria-hidden='true' className='h-4 w-4' />
              ) : (
                <IoEye aria-hidden='true' className='h-4 w-4' />
              )}
            </button>
          </div>
          <p
            id='password-error'
            role={fieldErrors.password ? 'alert' : undefined}
            className='text-error mt-1 min-h-[1lh] px-1 text-xs'
          >
            {fieldErrors.password ?? ''}
          </p>
        </div>
        {error && (
          <div
            role='alert'
            className='eink-bordered border-error/30 bg-error/5 text-error rounded-lg border px-3 py-2.5 text-center text-sm leading-relaxed'
          >
            {error}
          </div>
        )}
        <div className='pt-1'>
          <button
            type='submit'
            className='btn btn-primary w-full rounded-lg transition-colors duration-200 active:scale-[0.99]'
            disabled={loading}
          >
            {loading && <span className='loading loading-spinner loading-sm' aria-hidden='true' />}
            {loading ? _('Signing in…') : _('Sign in')}
          </button>
        </div>
        <p className='text-base-content/70 pt-2 text-center text-xs leading-relaxed'>
          {_('Accounts are created by your BookRoom administrator.')}
        </p>
      </form>
    </div>
  );

  return isTauriAppPlatform() ? (
    <div
      className={clsx(
        'bg-base-100 full-height inset-0 flex select-none flex-col items-center overflow-hidden',
        appService?.hasRoundedWindow && isRoundedWindow && 'window-border rounded-window',
      )}
    >
      <div
        className='flex h-dvh min-h-0 w-full flex-col items-center overflow-y-auto pb-10'
        style={{
          paddingTop: `${safeAreaInsets?.top || 0}px`,
          // The Android webview can keep its layout viewport at the full height
          // while the keyboard overlays it; this bottom padding keeps the form
          // scrollable above the IME (MainActivity publishes the inset).
          paddingBottom:
            'calc(2.5rem + env(safe-area-inset-bottom, 0px) + var(--android-ime-inset, 0px))',
          ...getHorizontalInsetStyle(safeAreaInsets, isIPhoneDuo),
        }}
      >
        <div
          ref={headerRef}
          className={clsx(
            'bg-base-100/85 fixed z-30 flex w-full items-center justify-between py-2 pe-6 ps-4 backdrop-blur-xs',
            appService?.hasTrafficLight && 'pt-11',
          )}
          style={{
            top: `${safeAreaInsets?.top || 0}px`,
            // Fixed, so it does not inherit the wrapper's inset; keep the Back
            // button clear of iPhone Duo's side status strip (#6307).
            ...(isIPhoneDuo
              ? {
                  left: 0,
                  paddingLeft: `${(safeAreaInsets?.left || 0) + 16}px`,
                  paddingRight: `${(safeAreaInsets?.right || 0) + 24}px`,
                }
              : {}),
          }}
        >
          <button
            type='button'
            aria-label={_('Go Back')}
            disabled={leaving}
            onClick={() => void handleGoBack()}
            className='btn btn-ghost focus-visible:ring-base-content/30 h-12 min-h-12 w-12 p-0 transition-colors duration-200 focus-visible:outline-hidden focus-visible:ring-2 sm:h-9 sm:min-h-9 sm:w-9'
          >
            <IoArrowBack aria-hidden='true' className='text-base-content rtl:-scale-x-100' />
          </button>
          {appService?.hasWindowBar && (
            <WindowButtons
              headerRef={headerRef}
              showMinimize={!isTrafficLightVisible}
              showMaximize={!isTrafficLightVisible}
              showClose={!isTrafficLightVisible}
              onClose={() => void handleGoBack()}
            />
          )}
        </div>
        <div
          className={clsx(
            'z-10 flex w-full flex-col items-center px-6 pb-12',
            appService?.hasTrafficLight ? 'mt-24' : 'mt-16',
          )}
        >
          {panel}
        </div>
      </div>
    </div>
  ) : (
    <div
      className='bg-base-100 flex min-h-dvh flex-col items-center overflow-y-auto px-6 pt-20'
      style={{
        paddingBottom:
          'calc(3rem + env(safe-area-inset-bottom, 0px) + var(--android-ime-inset, 0px))',
      }}
    >
      {isWebPwa ? (
        <div
          className='bg-base-100 fixed inset-x-0 top-0 z-30 flex items-center px-4 py-2'
          style={{ paddingTop: `max(8px, ${safeAreaInsets?.top || 0}px)` }}
        >
          <button
            type='button'
            aria-label={_('Go Back')}
            disabled={leaving}
            onClick={() => void handleGoBack()}
            className='btn btn-ghost focus-visible:ring-base-content/30 h-11 min-h-11 w-11 p-0 transition-colors duration-200 focus-visible:outline-hidden focus-visible:ring-2 sm:h-9 sm:min-h-9 sm:w-9'
          >
            <IoArrowBack aria-hidden='true' className='text-base-content rtl:-scale-x-100' />
          </button>
        </div>
      ) : (
        <button
          type='button'
          aria-label={_('Go Back')}
          disabled={leaving}
          onClick={() => void handleGoBack()}
          className='btn btn-ghost bg-base-100/80 focus-visible:ring-base-content/30 fixed start-4 top-4 z-30 h-11 min-h-11 w-11 rounded-lg p-0 backdrop-blur-xs transition-colors duration-200 focus-visible:outline-hidden focus-visible:ring-2 sm:start-6 sm:top-6 sm:h-9 sm:min-h-9 sm:w-9'
        >
          <IoArrowBack aria-hidden='true' className='text-base-content rtl:-scale-x-100' />
        </button>
      )}
      {panel}
    </div>
  );
}
