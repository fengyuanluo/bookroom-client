'use client';

// Mirrors 阅读Sigma (legado-E) `ui/login/SourceLoginDialog.kt`
// (https://github.com/Luoyacheng/legado-E, GPL-3.0): the source's own loginUi rows rendered as
// a form. Submitting runs the source's login script on the BookRoom server, which stores the
// resulting cookies/variables on the source; nothing is executed in the browser.

import React, { useEffect, useState } from 'react';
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

const SourceLoginDialog: React.FC<SourceLoginDialogProps> = ({ sourceId, sourceName, onClose }) => {
  const _ = useTranslation();
  const [rows, setRows] = useState<LoginRowUI[]>([]);
  const [infoMap, setInfoMap] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [unsupported, setUnsupported] = useState(false);
  const [loginUrl, setLoginUrl] = useState<string | null>(null);

  useEffect(() => {
    if (!sourceId) return;
    let alive = true;
    setLoading(true);
    setMessage(null);
    setUnsupported(false);
    setLoginUrl(null);
    getLegadoLoginUI(sourceId)
      .then((res) => {
        if (!alive) return;
        setRows(res.rows ?? []);
        setInfoMap({ ...(res.infoMap ?? {}) });
        setUnsupported(Boolean(res.unsupported));
        setLoginUrl(res.loginUrl ?? null);
        if (res.message) setMessage(res.message);
      })
      .catch((err) => alive && setMessage(friendlyErrorMessage(_, err)))
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
    };
  }, [sourceId, _]);

  const run = async (action = '') => {
    if (!sourceId) return;
    setBusy(true);
    setMessage(null);
    try {
      const res = await runLegadoLoginAction(sourceId, infoMap, action);
      setMessage(res.ok ? res.message || _('Login succeeded') : res.message || _('Login failed'));
    } catch (err) {
      setMessage(friendlyErrorMessage(_, err));
    } finally {
      setBusy(false);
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
            {loginUrl && (
              <a
                href={loginUrl}
                target='_blank'
                rel='noreferrer'
                className='link link-primary text-sm'
              >
                {_('Open login page')}
              </a>
            )}
          </div>
        )}
        {!loading && !unsupported && needsCaptcha && (
          <div className='bg-warning/10 border-warning/30 rounded-lg border px-3 py-2 text-xs'>
            {_('This source asks for a captcha image; automatic login is not supported.')}
          </div>
        )}
        {!loading &&
          !unsupported &&
          rows.map((row, idx) => {
            const value = infoMap[row.name] ?? row.default ?? '';
            const key = `${row.name}-${idx}`;
            if (row.type === 'button') {
              return (
                <button
                  key={key}
                  type='button'
                  disabled={busy}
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
                  type={row.type === 'password' ? 'password' : 'text'}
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
            disabled={busy || loading || unsupported || (needsCaptcha && !captchaFilled)}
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
