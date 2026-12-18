'use client';

// Mirrors 阅读Sigma (legado-E) `ui/login/SourceLoginDialog.kt`
// (https://github.com/Luoyacheng/legado-E, GPL-3.0): the source's own loginUi rows rendered as
// a form. Submitting runs the source's login script on the BookRoom server, which stores the
// resulting cookies/variables on the source; nothing is executed in the browser.

import React, { useEffect, useMemo, useRef, useState } from 'react';
import Dialog from '@/components/Dialog';
import { useTranslation } from '@/hooks/useTranslation';
import {
  getLegadoLoginUI,
  runLegadoLoginAction,
  type LoginRowUI,
} from '@/services/bookroom/discoverApi';
import { friendlyErrorMessage } from '@/services/bookroom/friendlyError';

interface SourceLoginDialogProps {
  sourceId: string | null;
  sourceName: string;
  onClose: () => void;
}

/**
 * The source's `loginUi` comes from Legado rules and its labels are whatever the
 * rule author wrote (usually Simplified Chinese). Map the common ones onto the
 * UI language so the dialog does not mix an English chrome with Chinese fields;
 * anything unknown is the source's own vocabulary and stays verbatim.
 */
const FIELD_LABEL_KEYS: Record<string, string> = {
  账号: 'Username',
  帐号: 'Username',
  用户名: 'Username',
  邮箱: 'Email',
  密码: 'Password',
  口令: 'Password',
  验证码: 'Captcha',
  校验码: 'Captcha',
  登录: 'Sign in',
  登陆: 'Sign in',
  注册: 'Register',
  提交: 'Submit',
  确定: 'OK',
};

const isSafeHttpUrl = (raw: string | null | undefined): raw is string => {
  if (!raw) return false;
  try {
    const parsed = new URL(raw.trim());
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
};

const isPasswordRow = (row: LoginRowUI): boolean =>
  row.type === 'password' ||
  /密码|口令|password|passwd|secret|passcode/i.test(`${row.name ?? ''} ${row.viewName ?? ''}`);

const SourceLoginDialog: React.FC<SourceLoginDialogProps> = ({ sourceId, sourceName, onClose }) => {
  const _ = useTranslation();
  const [rows, setRows] = useState<LoginRowUI[]>([]);
  const [infoMap, setInfoMap] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [unsupported, setUnsupported] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [loginUrl, setLoginUrl] = useState<string | null>(null);
  const activeSourceIdRef = useRef<string | null>(sourceId);
  activeSourceIdRef.current = sourceId;
  const translateRef = useRef(_);
  translateRef.current = _;

  useEffect(() => {
    setRows([]);
    setInfoMap({});
    setBusy(false);
    setMessage(null);
    setUnsupported(false);
    setLoadFailed(false);
    setLoginUrl(null);
    if (!sourceId) {
      setLoading(false);
      return;
    }
    let alive = true;
    const reqSourceId = sourceId;
    const controller = new AbortController();
    setLoading(true);
    getLegadoLoginUI(reqSourceId, controller.signal)
      .then((res) => {
        if (!alive || activeSourceIdRef.current !== reqSourceId) return;
        setRows(res.rows ?? []);
        setInfoMap({ ...(res.infoMap ?? {}) });
        setUnsupported(Boolean(res.unsupported));
        setLoadFailed(false);
        setLoginUrl(res.loginUrl ?? null);
        if (res.message) setMessage(res.message);
      })
      .catch((err) => {
        if (
          !alive ||
          activeSourceIdRef.current !== reqSourceId ||
          (err as Error)?.name === 'AbortError'
        ) {
          return;
        }
        setLoadFailed(true);
        setRows([]);
        setInfoMap({});
        setMessage(friendlyErrorMessage(translateRef.current, err));
      })
      .finally(() => {
        if (alive && activeSourceIdRef.current === reqSourceId) {
          setLoading(false);
        }
      });
    return () => {
      alive = false;
      controller.abort();
    };
  }, [sourceId]);

  const run = async (action = '') => {
    const reqSourceId = sourceId;
    if (!reqSourceId || loadFailed || loading || unsupported) return;
    const submittedInfo: Record<string, string> = {};
    for (const row of rows) {
      if (row.type !== 'button' && row.name && row.default !== undefined) {
        submittedInfo[row.name] = row.default;
      }
    }
    Object.assign(submittedInfo, infoMap);
    setBusy(true);
    setMessage(null);
    try {
      const res = await runLegadoLoginAction(reqSourceId, submittedInfo, action);
      if (activeSourceIdRef.current !== reqSourceId) return;
      setMessage(
        res.ok
          ? res.message || translateRef.current('Login succeeded')
          : res.message || translateRef.current('Login failed'),
      );
    } catch (err) {
      if (activeSourceIdRef.current !== reqSourceId) return;
      setMessage(friendlyErrorMessage(translateRef.current, err));
    } finally {
      if (activeSourceIdRef.current === reqSourceId) {
        setBusy(false);
      }
    }
  };

  const fieldLabel = (row: LoginRowUI) => {
    const raw = (row.viewName || row.name || '').trim();
    const key = FIELD_LABEL_KEYS[raw];
    return key ? _(key) : raw;
  };

  const setValue = (name: string, value: string) =>
    setInfoMap((prev) => ({ ...prev, [name]: value }));

  const captchaRow = rows.find((row) =>
    /验证码|captcha|checkcode|seccode/i.test(`${row.name} ${row.action ?? ''}`),
  );
  const captchaFilled = Boolean(captchaRow && (infoMap[captchaRow.name] ?? '').trim());
  const needsCaptcha = Boolean(captchaRow);
  const submitDisabled =
    busy || loading || loadFailed || unsupported || (needsCaptcha && !captchaFilled);
  const safeLoginUrl = useMemo(
    () => (isSafeHttpUrl(loginUrl) ? loginUrl.trim() : null),
    [loginUrl],
  );

  return (
    <Dialog
      isOpen={Boolean(sourceId)}
      onClose={onClose}
      title={`${_('Login')} · ${sourceName}`}
      boxClassName='sm:w-[440px]! sm:max-w-[440px]! sm:h-auto! sm:max-h-[80vh]!'
    >
      <div className='flex flex-col gap-3 pt-2 pb-5'>
        {loading && (
          <div className='text-base-content/60 flex items-center justify-center py-6 text-sm'>
            <span className='loading loading-spinner loading-sm mr-2' />
            {_('Loading…')}
          </div>
        )}
        {!loading && unsupported && (
          <div className='bg-base-200 flex flex-col gap-2 rounded-lg px-3 py-2 text-sm'>
            <p>{message || _('This source needs a browser login, which is not supported.')}</p>
            {safeLoginUrl ? (
              <a
                href={safeLoginUrl}
                target='_blank'
                rel='noreferrer noopener'
                className='link link-primary text-sm'
              >
                {_('Open login page')}
              </a>
            ) : (
              loginUrl && <span className='text-error text-xs'>{_('Invalid login URL')}</span>
            )}
          </div>
        )}
        {!loading && !unsupported && !loadFailed && needsCaptcha && (
          <div className='bg-warning/10 border-warning/30 rounded-lg border px-3 py-2 text-xs'>
            {_('This source asks for a captcha image; automatic login is not supported.')}
          </div>
        )}
        {!loading &&
          !unsupported &&
          !loadFailed &&
          rows.map((row, idx) => {
            const value = infoMap[row.name] ?? row.default ?? '';
            const key = `${row.name}-${idx}`;
            if (row.type === 'button') {
              return (
                <button
                  key={key}
                  type='button'
                  disabled={submitDisabled}
                  className='btn btn-outline btn-sm w-full'
                  onClick={() => void run(row.action || row.name)}
                >
                  {fieldLabel(row)}
                </button>
              );
            }
            if (row.type === 'toggle') {
              const checked = value === 'true' || value === '1';
              return (
                <label
                  key={key}
                  className='flex cursor-pointer items-center justify-between text-sm'
                >
                  <span>{fieldLabel(row)}</span>
                  <input
                    type='checkbox'
                    className='toggle toggle-sm toggle-primary'
                    checked={checked}
                    onChange={(e) => setValue(row.name, e.target.checked ? 'true' : 'false')}
                  />
                </label>
              );
            }
            if (row.type === 'select' && row.chars && row.chars.length > 0) {
              return (
                <label key={key} className='flex flex-col gap-1 text-sm'>
                  <span>{fieldLabel(row)}</span>
                  <select
                    value={value}
                    onChange={(e) => setValue(row.name, e.target.value)}
                    className='select select-sm select-bordered w-full'
                  >
                    {row.chars.map((opt) => (
                      <option key={opt} value={opt}>
                        {opt}
                      </option>
                    ))}
                  </select>
                </label>
              );
            }
            return (
              <label key={key} className='flex flex-col gap-1 text-sm'>
                <span>{fieldLabel(row)}</span>
                <input
                  type={isPasswordRow(row) ? 'password' : 'text'}
                  value={value}
                  autoComplete='off'
                  onChange={(e) => setValue(row.name, e.target.value)}
                  className='input input-sm input-bordered w-full'
                />
              </label>
            );
          })}
        {message && <div className='bg-base-200 rounded-lg px-3 py-2 text-sm'>{message}</div>}
        <div className='border-base-200 bg-base-100 sticky bottom-0 z-10 -mx-6 mt-1 flex justify-end gap-2 border-t px-6 py-4'>
          <button type='button' className='btn btn-ghost btn-sm' onClick={onClose}>
            {_('Cancel')}
          </button>
          <button
            type='button'
            className='btn btn-primary btn-sm'
            disabled={submitDisabled}
            onClick={() => void run('')}
          >
            {busy ? <span className='loading loading-spinner loading-xs' /> : _('Login')}
          </button>
        </div>
      </div>
    </Dialog>
  );
};

export default SourceLoginDialog;
