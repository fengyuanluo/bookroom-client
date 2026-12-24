'use client';

// Ported from 阅读Sigma (legado-E) `ui/replace/edit/ReplaceEditActivity.kt` +
// `res/layout/activity_replace_edit.xml` + `res/menu/replace_edit.xml` and
// `data/entities/ReplaceRule.kt` defaults / isValid (https://github.com/Luoyacheng/legado-E,
// GPL-3.0): name, group, pattern, use regex, replacement, title / content scope, scope,
// exclude scope and timeout, saved from the title bar. New rules get Legado's
// `System.currentTimeMillis()` id and are appended after the last rule.

import { Suspense, useEffect, useRef, useState } from 'react';
import clsx from 'clsx';
import { MdSave } from 'react-icons/md';
import { useSearchParams } from 'next/navigation';
import LegadoToolbar from '@/components/legado/LegadoToolbar';
import { isValidReplacePattern } from '@/components/legado/rules/replaceRules';
import { useAppRouter } from '@/hooks/useAppRouter';
import { useTranslation } from '@/hooks/useTranslation';
import {
  DiscoverApiError,
  listReplaceRules,
  patchReplaceRule,
  type LegadoReplaceRule,
} from '@/services/bookroom/discoverApi';
import { friendlyErrorMessage } from '@/services/bookroom/friendlyError';

const DEFAULT_TIMEOUT_MS = 3000;

const isForbiddenError = (err: unknown): boolean =>
  (typeof DiscoverApiError === 'function' &&
    err instanceof DiscoverApiError &&
    err.status === 403) ||
  (err instanceof Error &&
    err.name === 'DiscoverApiError' &&
    (err as { status?: unknown }).status === 403);

function generateReplaceRuleId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `rr_${crypto.randomUUID()}`;
  }
  return `rr_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

interface FormState {
  name: string;
  group: string;
  pattern: string;
  isRegex: boolean;
  replacement: string;
  scopeTitle: boolean;
  scopeContent: boolean;
  scope: string;
  excludeScope: string;
  timeout: string;
}

const NEW_RULE_FORM: FormState = {
  name: '',
  group: '',
  pattern: '',
  isRegex: true,
  replacement: '',
  scopeTitle: false,
  scopeContent: true,
  scope: '',
  excludeScope: '',
  timeout: String(DEFAULT_TIMEOUT_MS),
};

function ReplaceEditContent() {
  const _ = useTranslation();
  const tRef = useRef(_);
  tRef.current = _;
  const router = useAppRouter();
  const ruleId = useSearchParams()?.get('id') ?? '';

  const [base, setBase] = useState<LegadoReplaceRule | null>(null);
  const [form, setForm] = useState<FormState>(NEW_RULE_FORM);
  const [loading, setLoading] = useState(true);
  const [forbidden, setForbidden] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [patternInvalid, setPatternInvalid] = useState(false);
  const [saving, setSaving] = useState(false);
  const patternRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let active = true;
    listReplaceRules()
      .then((rules) => {
        if (!active) return;
        setForbidden(false);
        const existing = ruleId ? rules.find((r) => r.id === ruleId) : undefined;
        if (existing) {
          setBase(existing);
          setForm({
            name: existing.name ?? '',
            group: existing.group ?? '',
            pattern: existing.pattern ?? '',
            isRegex: existing.isRegex ?? false,
            replacement: existing.replacement ?? '',
            scopeTitle: existing.scopeTitle ?? false,
            scopeContent: existing.scopeContent ?? false,
            scope: existing.scope ?? '',
            excludeScope: existing.excludeScope ?? '',
            timeout: String(existing.timeoutMillisecond ?? DEFAULT_TIMEOUT_MS),
          });
        } else if (ruleId) {
          setError(tRef.current('Not found'));
        } else {
          // Legado ReplaceEditActivity.save: a new rule goes after the current last one.
          const maxOrder = rules.reduce((max, r) => Math.max(max, r.order ?? 0), 0);
          const existingIds = new Set(rules.map((r) => r.id));
          let candidateId = generateReplaceRuleId();
          while (existingIds.has(candidateId)) {
            candidateId = generateReplaceRuleId();
          }
          setBase({ id: candidateId, isEnabled: true, order: maxOrder + 1 });
        }
      })
      .catch((err) => {
        if (!active) return;
        if (isForbiddenError(err)) {
          setForbidden(true);
          setError(null);
        } else {
          setError(friendlyErrorMessage(tRef.current, err));
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [ruleId]);

  const set = <K extends keyof FormState>(key: K, value: FormState[K]) =>
    setForm((prev) => ({ ...prev, [key]: value }));

  const handleSave = async () => {
    if (!base?.id || saving) return;
    if (!isValidReplacePattern(form.pattern, form.isRegex)) {
      setPatternInvalid(true);
      setError(null);
      patternRef.current?.scrollIntoView({ block: 'center' });
      patternRef.current?.focus();
      return;
    }
    setPatternInvalid(false);
    setSaving(true);
    setError(null);
    try {
      const parsedTimeout = Number.parseInt(form.timeout, 10);
      const clampedTimeout = Number.isFinite(parsedTimeout)
        ? Math.min(60_000, Math.max(100, parsedTimeout))
        : DEFAULT_TIMEOUT_MS;
      // Send only explicit schema fields instead of spreading arbitrary keys from `base`.
      const payload: LegadoReplaceRule = {
        id: base.id,
        name: form.name,
        group: form.group,
        pattern: form.pattern,
        isRegex: form.isRegex,
        replacement: form.replacement,
        scopeTitle: form.scopeTitle,
        scopeContent: form.scopeContent,
        scope: form.scope,
        excludeScope: form.excludeScope,
        timeoutMillisecond: clampedTimeout,
        isEnabled: base.isEnabled ?? true,
        ...(base.order !== undefined ? { order: base.order } : {}),
      };
      await patchReplaceRule(base.id, payload);
      const state =
        typeof window !== 'undefined' ? (window.history.state as { idx?: number } | null) : null;
      if (typeof state?.idx === 'number' && state.idx > 0) router.back();
      else router.push('/sources/replace');
    } catch (err) {
      if (isForbiddenError(err)) {
        setForbidden(true);
        setError(null);
      } else {
        setError(friendlyErrorMessage(_, err));
      }
      setSaving(false);
    }
  };

  const textField = (
    key: 'name' | 'group' | 'pattern' | 'replacement' | 'scope' | 'excludeScope',
    label: string,
    invalid = false,
  ) => (
    <label className='flex flex-col gap-1'>
      <span className='text-base-content/70 text-xs'>{label}</span>
      <input
        ref={key === 'pattern' ? patternRef : undefined}
        type='text'
        value={form[key]}
        autoComplete='off'
        aria-invalid={invalid || undefined}
        onChange={(e) => {
          set(key, e.target.value);
          if (key === 'pattern') setPatternInvalid(false);
        }}
        className={clsx('input input-sm input-bordered w-full', invalid && 'input-error')}
      />
    </label>
  );

  const checkbox = (key: 'isRegex' | 'scopeTitle' | 'scopeContent', label: string) => (
    <label className='flex cursor-pointer items-center gap-2'>
      <input
        type='checkbox'
        className='checkbox checkbox-sm'
        checked={form[key]}
        onChange={(e) => set(key, e.target.checked)}
      />
      <span>{label}</span>
    </label>
  );

  return (
    <div className='bg-base-100 text-base-content flex h-dvh flex-col'>
      <LegadoToolbar
        title={_('Edit replacement rule')}
        backHref='/sources/replace'
        actions={
          !forbidden ? (
            <button
              type='button'
              className='btn btn-primary btn-sm gap-1'
              aria-label={_('Save')}
              title={_('Save')}
              disabled={loading || saving || !base}
              onClick={() => void handleSave()}
            >
              {saving ? (
                <span className='loading loading-spinner loading-xs' />
              ) : (
                <MdSave className='h-4 w-4' />
              )}
              <span>{_('Save')}</span>
            </button>
          ) : undefined
        }
      />
      <main className='mx-auto w-full max-w-2xl flex-1 overflow-y-auto p-3'>
        {forbidden ? (
          <div className='text-base-content/70 py-10 text-center text-sm'>
            {_('Administrator permission required')}
          </div>
        ) : loading ? (
          <div className='flex justify-center py-10'>
            <span className='loading loading-spinner loading-md' />
          </div>
        ) : (
          <form
            className='flex flex-col gap-3 text-sm'
            onSubmit={(e) => {
              e.preventDefault();
              void handleSave();
            }}
          >
            {error && (
              <p role='alert' className='text-error text-xs'>
                {error}
              </p>
            )}
            {textField('name', _('Rule name'))}
            {textField('group', _('Group'))}
            {textField('pattern', _('Pattern'), patternInvalid)}
            {patternInvalid && (
              <p role='alert' className='text-error text-xs'>
                {_('Pattern is empty or not a valid regular expression.')}
              </p>
            )}
            {checkbox('isRegex', _('Using Regex'))}
            {textField('replacement', _('Replacement'))}
            <div className='flex flex-wrap gap-x-6 gap-y-2'>
              {checkbox('scopeTitle', _('Act on the title'))}
              {checkbox('scopeContent', _('Act on the content'))}
            </div>
            {textField('scope', _('Replacement object. Book name or source url is available'))}
            {textField('excludeScope', _('Exclude range, optional title or source URL'))}
            <label className='flex flex-col gap-1'>
              <span className='text-base-content/70 text-xs'>{_('Timed out milliseconds')}</span>
              <input
                type='text'
                inputMode='numeric'
                value={form.timeout}
                onChange={(e) => set('timeout', e.target.value.replace(/\D/g, ''))}
                className='input input-sm input-bordered w-full'
              />
            </label>
            <button type='submit' className='hidden' aria-hidden tabIndex={-1} />
          </form>
        )}
      </main>
    </div>
  );
}

export default function ReplaceEditPage() {
  return (
    <Suspense fallback={<div className='bg-base-100 h-dvh' />}>
      <ReplaceEditContent />
    </Suspense>
  );
}
