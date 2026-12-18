'use client';

// Reduced from 阅读Sigma (legado-E) `ui/book/source/edit/BookSourceEditActivity.kt`
// (https://github.com/Luoyacheng/legado-E, GPL-3.0): only the friendly fields of the
// "basic" tab (name, group, enabled, discovery) plus the source comment as read-only text.
// Rules, URLs and scripts are not editable or shown.

import { Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { MdCheck } from 'react-icons/md';
import { useSearchParams } from 'next/navigation';
import LegadoToolbar from '@/components/legado/LegadoToolbar';
import { useAppRouter } from '@/hooks/useAppRouter';
import { useTranslation } from '@/hooks/useTranslation';
import {
  DiscoverApiError,
  getLegadoSource,
  patchLegadoSource,
} from '@/services/bookroom/discoverApi';
import { friendlyErrorMessage } from '@/services/bookroom/friendlyError';

interface SourceForm {
  name: string;
  group: string;
  enabled: boolean;
  enabledExplore: boolean;
  comment: string;
}

function SourceEditContent() {
  const _ = useTranslation();
  const tRef = useRef(_);
  tRef.current = _;
  const router = useAppRouter();
  const sourceId = useSearchParams()?.get('id') ?? '';

  const [form, setForm] = useState<SourceForm | null>(null);
  const [initialForm, setInitialForm] = useState<SourceForm | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [forbidden, setForbidden] = useState(false);

  useEffect(() => {
    if (!sourceId) {
      setLoading(false);
      setError(tRef.current('Not found'));
      return;
    }
    let alive = true;
    setLoading(true);
    getLegadoSource(sourceId)
      .then((source) => {
        if (!alive) return;
        const nextForm: SourceForm = {
          name: source.bookSourceName ?? '',
          group: source.bookSourceGroup ?? '',
          enabled: source.enabled ?? true,
          enabledExplore: source.enabledExplore ?? true,
          comment: source.bookSourceComment ?? '',
        };
        setForm(nextForm);
        setInitialForm(nextForm);
        setError(null);
      })
      .catch((err: unknown) => {
        if (!alive) return;
        if (err instanceof DiscoverApiError && err.status === 403) setForbidden(true);
        else setError(friendlyErrorMessage(tRef.current, err));
      })
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
    };
  }, [sourceId]);

  const handleSave = useCallback(async () => {
    if (!form || !form.name.trim()) return;
    setSaving(true);
    setError(null);
    const patch: Record<string, string | boolean> = {};
    const trimmedName = form.name.trim();
    const trimmedGroup = form.group.trim();
    if (!initialForm || trimmedName !== initialForm.name) patch['bookSourceName'] = trimmedName;
    if (!initialForm || trimmedGroup !== initialForm.group) patch['bookSourceGroup'] = trimmedGroup;
    if (!initialForm || form.enabled !== initialForm.enabled) patch['enabled'] = form.enabled;
    if (!initialForm || form.enabledExplore !== initialForm.enabledExplore) {
      patch['enabledExplore'] = form.enabledExplore;
    }
    try {
      if (Object.keys(patch).length > 0) {
        await patchLegadoSource(sourceId, patch);
      }
      router.back();
    } catch (err) {
      if (err instanceof DiscoverApiError && err.status === 403) setForbidden(true);
      else setError(friendlyErrorMessage(tRef.current, err));
    } finally {
      setSaving(false);
    }
  }, [form, initialForm, sourceId, router]);

  const update = <K extends keyof SourceForm>(key: K, value: SourceForm[K]) =>
    setForm((prev) => (prev ? { ...prev, [key]: value } : prev));

  const saveButton = form && !forbidden && (
    <button
      type='button'
      className='btn btn-ghost btn-sm btn-circle'
      aria-label={_('Save')}
      title={_('Save')}
      disabled={saving || !form.name.trim()}
      onClick={() => void handleSave()}
    >
      {saving ? (
        <span className='loading loading-spinner loading-xs' />
      ) : (
        <MdCheck className='h-5 w-5' />
      )}
    </button>
  );

  return (
    <div className='bg-base-100 flex h-dvh flex-col'>
      <LegadoToolbar title={_('Edit Book source')} backHref='/sources' actions={saveButton} />
      <main className='min-h-0 flex-1 overflow-y-auto'>
        <div className='mx-auto flex max-w-2xl flex-col gap-4 px-4 py-4'>
          {forbidden ? (
            <div className='text-base-content/70 py-10 text-center text-sm'>
              {_('Administrator permission required')}
            </div>
          ) : loading ? (
            <div className='text-base-content/60 flex items-center justify-center py-10 text-sm'>
              <span className='loading loading-spinner loading-sm me-2' />
              {_('Loading…')}
            </div>
          ) : (
            <>
              {error && <div className='text-error text-sm'>{error}</div>}
              {form && (
                <>
                  <label className='flex flex-col gap-1 text-sm'>
                    <span>{_('Source name')}</span>
                    <input
                      type='text'
                      value={form.name}
                      onChange={(e) => update('name', e.target.value)}
                      className='input input-sm input-bordered w-full'
                    />
                  </label>
                  <label className='flex flex-col gap-1 text-sm'>
                    <span>{_('Source group')}</span>
                    <input
                      type='text'
                      value={form.group}
                      onChange={(e) => update('group', e.target.value)}
                      className='input input-sm input-bordered w-full'
                    />
                  </label>
                  <label className='flex cursor-pointer items-center justify-between text-sm'>
                    <span>{_('Enabled')}</span>
                    <input
                      type='checkbox'
                      className='toggle toggle-sm toggle-primary'
                      checked={form.enabled}
                      onChange={(e) => update('enabled', e.target.checked)}
                    />
                  </label>
                  <label className='flex cursor-pointer items-center justify-between text-sm'>
                    <span>{_('Enable Discovery')}</span>
                    <input
                      type='checkbox'
                      className='toggle toggle-sm toggle-primary'
                      checked={form.enabledExplore}
                      onChange={(e) => update('enabledExplore', e.target.checked)}
                    />
                  </label>
                  {form.comment.trim() && (
                    <section className='flex flex-col gap-1 text-sm'>
                      <span>{_('Source comment')}</span>
                      <p className='bg-base-200 eink:border-base-content eink:border rounded-lg px-3 py-2 break-words whitespace-pre-wrap'>
                        {form.comment}
                      </p>
                    </section>
                  )}
                </>
              )}
            </>
          )}
        </div>
      </main>
    </div>
  );
}

export default function SourceEditPage() {
  return (
    <Suspense fallback={<div className='bg-base-100 h-dvh' />}>
      <SourceEditContent />
    </Suspense>
  );
}
