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
  type LegadoLoginActionResponse,
  type LoginRowUI,
} from '@/services/bookroom/discoverApi';
import { friendlyErrorMessage } from '@/services/bookroom/friendlyError';

type RunLegadoLoginActionFn = (
  sourceId: string,
  infoMap: Record<string, string>,
  actionOrOptions?: string | { action?: string; actionIndex?: number; signal?: AbortSignal },
  signal?: AbortSignal,
) => Promise<LegadoLoginActionResponse>;

const MAX_LOGIN_MESSAGE_CHARS = 300;
const RESERVED_INFO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const CAPTCHA_ROW_RE = /验证码|captcha|checkcode|seccode/i;
const INTERNAL_URL_RE =
  /https?:\/\/(?:localhost|127\.\d+\.\d+\.\d+|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+|0\.0\.0\.0|\[::1\])(?::\d+)?[^\s]*/gi;
const STACK_OR_ERROR_LINE_RE =
  /^\s*(?:at\s+\S+|goroutine\s+\d+|traceback\b|file\s+"|(?:[a-z]*error|exception|panic)\s*:)/i;

function toSafeInfoMap(raw?: Record<string, string> | null): Record<string, string> {
  const out: Record<string, string> = Object.create(null);
  if (!raw || typeof raw !== 'object') return out;
  for (const key of Object.keys(raw)) {
    if (RESERVED_INFO_KEYS.has(key)) continue;
    const val = raw[key];
    if (typeof val === 'string') out[key] = val;
    else if (val !== undefined && val !== null) out[key] = String(val);
  }
  return out;
}

function readOwnString(map: Record<string, string>, key?: string): string | undefined {
  if (!key || RESERVED_INFO_KEYS.has(key)) return undefined;
  if (!Object.hasOwn(map, key)) return undefined;
  const val = map[key];
  return typeof val === 'string' ? val : undefined;
}

function getRowValue(map: Record<string, string>, row: LoginRowUI): string {
  const own = readOwnString(map, row.name);
  if (own !== undefined) return own;
  if (typeof row.default === 'string') return row.default;
  if (row.type === 'select' && Array.isArray(row.chars) && row.chars.length > 0) {
    return row.chars[0] ?? '';
  }
  return '';
}

function sanitizeLoginMessage(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleanedLines: string[] = [];
  for (const rawLine of raw.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (STACK_OR_ERROR_LINE_RE.test(trimmed)) continue;
    const withoutInternal = trimmed.replace(INTERNAL_URL_RE, '').replace(/\s+/g, ' ').trim();
    if (!withoutInternal) continue;
    cleanedLines.push(withoutInternal);
  }
  if (cleanedLines.length === 0) return null;
  const joined = cleanedLines.join(' ').trim();
  if (!joined) return null;
  if (joined.length <= MAX_LOGIN_MESSAGE_CHARS) return joined;
  return `${joined.slice(0, MAX_LOGIN_MESSAGE_CHARS - 1).trimEnd()}…`;
}

const isCaptchaInputRow = (row: LoginRowUI): boolean =>
  row.type !== 'button' &&
  CAPTCHA_ROW_RE.test(`${row.name ?? ''} ${row.viewName ?? ''} ${row.action ?? ''}`);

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
  const [infoMap, setInfoMap] = useState<Record<string, string>>(() => toSafeInfoMap(null));
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [unsupported, setUnsupported] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [loginUrl, setLoginUrl] = useState<string | null>(null);
  const activeSourceIdRef = useRef<string | null>(sourceId);
  activeSourceIdRef.current = sourceId;
  const runSeqRef = useRef(0);
  const runAbortRef = useRef<AbortController | null>(null);
  const translateRef = useRef(_);
  translateRef.current = _;

  useEffect(() => {
    activeSourceIdRef.current = sourceId || null;
    runSeqRef.current += 1;
    runAbortRef.current?.abort();
    runAbortRef.current = null;
    setRows([]);
    setInfoMap(toSafeInfoMap(null));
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
        const isUnsupported = Boolean(res.unsupported);
        if (isUnsupported) {
          setRows([]);
          setInfoMap(toSafeInfoMap(null));
        } else {
          const nextRows = res.rows ?? [];
          const nextInfo = toSafeInfoMap(res.infoMap);
          for (const row of nextRows) {
            if (
              row.type === 'select' &&
              row.name &&
              !RESERVED_INFO_KEYS.has(row.name) &&
              !Object.hasOwn(nextInfo, row.name) &&
              row.default === undefined &&
              Array.isArray(row.chars) &&
              row.chars.length > 0
            ) {
              nextInfo[row.name] = row.chars[0] ?? '';
            }
          }
          setRows(nextRows);
          setInfoMap(nextInfo);
        }
        setUnsupported(isUnsupported);
        setLoadFailed(false);
        setLoginUrl(res.loginUrl ?? null);
        const safeMsg = sanitizeLoginMessage(res.message);
        if (safeMsg) setMessage(safeMsg);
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
        setInfoMap(toSafeInfoMap(null));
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
      runSeqRef.current += 1;
      runAbortRef.current?.abort();
      runAbortRef.current = null;
      if (activeSourceIdRef.current === reqSourceId) {
        activeSourceIdRef.current = null;
      }
    };
  }, [sourceId]);

  const fieldLabel = (row: LoginRowUI) => {
    const raw = (row.viewName || row.name || '').trim();
    const key = Object.hasOwn(FIELD_LABEL_KEYS, raw) ? FIELD_LABEL_KEYS[raw] : undefined;
    return key ? _(key) : raw;
  };

  const setValue = (name: string, value: string) => {
    if (!name || RESERVED_INFO_KEYS.has(name)) return;
    setInfoMap((prev) => {
      const next: Record<string, string> = Object.create(null);
      for (const key of Object.keys(prev)) {
        next[key] = prev[key]!;
      }
      next[name] = value;
      return next;
    });
  };

  const captchaRows = rows.filter(isCaptchaInputRow);
  const needsCaptcha = captchaRows.length > 0;
  const captchaFilled = captchaRows.every((row) => getRowValue(infoMap, row).trim().length > 0);
  const actionsDisabled = busy || loading || loadFailed || unsupported;
  const submitDisabled = actionsDisabled || (needsCaptcha && !captchaFilled);

  const run = async (target: { kind: 'submit' } | { kind: 'button'; actionIndex: number }) => {
    const reqSourceId = sourceId;
    if (!reqSourceId || loadFailed || loading || unsupported) return;
    if (target.kind === 'submit' && needsCaptcha && !captchaFilled) return;
    const submittedInfo: Record<string, string> = {};
    for (const row of rows) {
      if (row.type === 'button' || !row.name || RESERVED_INFO_KEYS.has(row.name)) continue;
      const own = readOwnString(infoMap, row.name);
      if (own !== undefined) {
        submittedInfo[row.name] = own;
      } else if (row.default !== undefined) {
        submittedInfo[row.name] = row.default;
      } else if (row.type === 'select' && Array.isArray(row.chars) && row.chars.length > 0) {
        submittedInfo[row.name] = row.chars[0] ?? '';
      }
    }
    for (const key of Object.keys(infoMap)) {
      if (RESERVED_INFO_KEYS.has(key)) continue;
      if (!Object.hasOwn(submittedInfo, key)) {
        submittedInfo[key] = infoMap[key]!;
      }
    }
    runAbortRef.current?.abort();
    const controller = new AbortController();
    runAbortRef.current = controller;
    const reqSeq = ++runSeqRef.current;
    setBusy(true);
    setMessage(null);
    try {
      const invoke = runLegadoLoginAction as RunLegadoLoginActionFn;
      const res =
        target.kind === 'button'
          ? await invoke(reqSourceId, submittedInfo, {
              actionIndex: target.actionIndex,
              signal: controller.signal,
            })
          : await invoke(reqSourceId, submittedInfo, '', controller.signal);
      if (
        reqSeq !== runSeqRef.current ||
        activeSourceIdRef.current !== reqSourceId ||
        controller.signal.aborted
      ) {
        return;
      }
      const safeMsg = sanitizeLoginMessage(res.message);
      setMessage(
        res.ok
          ? safeMsg || translateRef.current('Login succeeded')
          : safeMsg || translateRef.current('Login failed'),
      );
    } catch (err) {
      if (
        reqSeq !== runSeqRef.current ||
        activeSourceIdRef.current !== reqSourceId ||
        controller.signal.aborted ||
        (err as Error)?.name === 'AbortError'
      ) {
        return;
      }
      setMessage(friendlyErrorMessage(translateRef.current, err));
    } finally {
      if (runAbortRef.current === controller) {
        runAbortRef.current = null;
      }
      if (reqSeq === runSeqRef.current && activeSourceIdRef.current === reqSourceId) {
        setBusy(false);
      }
    }
  };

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
            const value = getRowValue(infoMap, row);
            const key = `${row.name}-${idx}`;
            if (row.type === 'button') {
              return (
                <button
                  key={key}
                  type='button'
                  disabled={actionsDisabled}
                  className='btn btn-outline btn-sm w-full'
                  onClick={() => void run({ kind: 'button', actionIndex: idx })}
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
        {!unsupported && message && (
          <div className='bg-base-200 rounded-lg px-3 py-2 text-sm'>{message}</div>
        )}
        <div className='border-base-200 bg-base-100 sticky bottom-0 z-10 -mx-6 mt-1 flex justify-end gap-2 border-t px-6 py-4'>
          <button type='button' className='btn btn-ghost btn-sm' onClick={onClose}>
            {_('Cancel')}
          </button>
          <button
            type='button'
            className='btn btn-primary btn-sm'
            disabled={submitDisabled}
            onClick={() => void run({ kind: 'submit' })}
          >
            {busy ? <span className='loading loading-spinner loading-xs' /> : _('Login')}
          </button>
        </div>
      </div>
    </Dialog>
  );
};

export default SourceLoginDialog;
