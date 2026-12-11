'use client';

import clsx from 'clsx';
import Link from 'next/link';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  RiAddLine,
  RiArrowLeftLine,
  RiCloseLine,
  RiCompass3Line,
  RiDeleteBinLine,
  RiDownload2Line,
  RiFlaskLine,
  RiKey2Line,
  RiRefreshLine,
  RiRssLine,
} from 'react-icons/ri';
import { useTranslation } from '@/hooks/useTranslation';
import {
  deleteLegadoSource,
  deleteReplaceRule,
  deleteRuleSub,
  exportLegadoSources,
  exportReplaceRules,
  getLegadoLoginUI,
  importLegadoSources,
  importReplaceRules,
  listLegadoSources,
  listReplaceRules,
  listRuleSubs,
  patchLegadoSource,
  patchReplaceRule,
  refreshRuleSub,
  runLegadoLoginAction,
  testLegadoSource,
  upsertRuleSub,
  type LegadoReplaceRule,
  type LegadoRuleSub,
  type LegadoSourceRecord,
  type LoginRowUI,
} from '@/services/bookroom/discoverApi';

type Tab = 'sources' | 'subs' | 'replace';

function downloadTextFile(filename: string, content: string) {
  const blob = new Blob([content], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

export default function SourcesPage() {
  const _ = useTranslation();
  const [tab, setTab] = useState<Tab>('sources');
  const [sources, setSources] = useState<LegadoSourceRecord[]>([]);
  const [subs, setSubs] = useState<LegadoRuleSub[]>([]);
  const [rules, setRules] = useState<LegadoReplaceRule[]>([]);
  const [sourceQuery, setSourceQuery] = useState('');
  const [loading, setLoading] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [testingId, setTestingId] = useState<string | null>(null);

  const [subName, setSubName] = useState('');
  const [subUrl, setSubUrl] = useState('');
  const [subType, setSubType] = useState<number>(0);
  const [subInterval, setSubInterval] = useState<number>(24);
  const [subSilent, setSubSilent] = useState<boolean>(true);
  const [subJs, setSubJs] = useState('');
  const [subTrusted, setSubTrusted] = useState(true);
  const [subDefaultEnabled, setSubDefaultEnabled] = useState(false);
  const [enabledOnlyFilter, setEnabledOnlyFilter] = useState(false);
  const [visibleLimit, setVisibleLimit] = useState(80);
  const [jsonInput, setJsonInput] = useState('');

  // LoginUI modal state
  const [loginModal, setLoginModal] = useState<{
    source: LegadoSourceRecord;
    rows: LoginRowUI[];
    infoMap: Record<string, string>;
    busy: boolean;
    message: string | null;
  } | null>(null);

  const ruleSubTypeLabel = useCallback(
    (t?: number): string => {
      if (t === 0) return _('Book Source');
      if (t === 1) return _('Subscription');
      if (t === 3) return _('Replace Rules');
      return `type=${t ?? 0}`;
    },
    [_],
  );

  const reload = useCallback(async () => {
    setLoading(true);
    try {
      const [srcList, subList, ruleList] = await Promise.all([
        listLegadoSources(),
        listRuleSubs(),
        listReplaceRules(),
      ]);
      setSources(srcList);
      setSubs(subList);
      setRules(ruleList);
    } catch (err) {
      setNotice(err instanceof Error ? err.message : _('Failed to load sources'));
    } finally {
      setLoading(false);
    }
  }, [_]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const filteredSources = useMemo(() => {
    const q = sourceQuery.trim().toLowerCase();
    return sources.filter((s) => {
      if (enabledOnlyFilter && !s.enabled) return false;
      if (!q) return true;
      return (
        (s.bookSourceName ?? '').toLowerCase().includes(q) ||
        (s.bookSourceGroup ?? '').toLowerCase().includes(q) ||
        (s.bookSourceUrl ?? '').toLowerCase().includes(q)
      );
    });
  }, [sources, sourceQuery, enabledOnlyFilter]);

  const visibleSources = useMemo(
    () => filteredSources.slice(0, visibleLimit),
    [filteredSources, visibleLimit],
  );

  const handleAddSub = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!subUrl.trim()) return;
    setNotice(null);
    try {
      const created = await upsertRuleSub({
        name: subName.trim() || _('BookRoom-Search Subscription'),
        url: subUrl.trim(),
        type: subType,
        updateInterval: subInterval,
        silentUpdate: subSilent,
        autoUpdate: subInterval > 0,
        js: subJs.trim() || undefined,
        isTrusted: subTrusted,
        defaultEnabled: subDefaultEnabled,
      });
      const syncRes = await refreshRuleSub(created.id ?? '');
      setSubName('');
      setSubUrl('');
      setSubJs('');
      setNotice(
        _('Subscription "{{name}}" synced {{count}} items', {
          name: created.name ?? created.url,
          count: syncRes.imported,
        }),
      );
      await reload();
    } catch (err) {
      setNotice(
        err instanceof Error
          ? _('Subscription failed: {{message}}', { message: err.message })
          : _('Subscription failed'),
      );
    }
  };

  const handleRefreshSub = async (sub: LegadoRuleSub) => {
    if (!sub.id) return;
    setNotice(null);
    try {
      const res = await refreshRuleSub(sub.id);
      setNotice(
        _('Synced "{{name}}": {{count}} items', {
          name: sub.name ?? sub.url,
          count: res.imported,
        }),
      );
      await reload();
    } catch (err) {
      setNotice(
        err instanceof Error
          ? _('Sync failed: {{message}}', { message: err.message })
          : _('Sync failed'),
      );
    }
  };

  const handleImportJson = async () => {
    if (!jsonInput.trim()) return;
    setNotice(null);
    try {
      const parsed: unknown = JSON.parse(jsonInput);
      const list = Array.isArray(parsed) ? parsed : [parsed];
      if (tab === 'sources') {
        const res = await importLegadoSources(list as LegadoSourceRecord[]);
        setNotice(_('Imported {{count}} text book sources', { count: res.imported }));
      } else if (tab === 'replace') {
        const res = await importReplaceRules(list as LegadoReplaceRule[]);
        setNotice(_('Imported {{count}} replace rules', { count: res.imported }));
      }
      setJsonInput('');
      await reload();
    } catch (err) {
      setNotice(
        err instanceof Error
          ? _('Import failed: {{message}}', { message: err.message })
          : _('Invalid JSON format'),
      );
    }
  };

  const handleExport = async () => {
    setNotice(null);
    try {
      if (tab === 'sources') {
        const text = await exportLegadoSources();
        downloadTextFile('bookroom-legado-sources.json', text);
      } else if (tab === 'replace') {
        const text = await exportReplaceRules();
        downloadTextFile('bookroom-replace-rules.json', text);
      }
    } catch (err) {
      setNotice(
        err instanceof Error
          ? _('Export failed: {{message}}', { message: err.message })
          : _('Export failed'),
      );
    }
  };

  const handleToggleSource = async (src: LegadoSourceRecord) => {
    if (!src.sourceId) return;
    setNotice(null);
    try {
      await patchLegadoSource(src.sourceId, { enabled: !src.enabled });
      setSources((prev) =>
        prev.map((item) =>
          item.sourceId === src.sourceId ? { ...item, enabled: !item.enabled } : item,
        ),
      );
    } catch (err) {
      setNotice(
        err instanceof Error
          ? _('Update failed: {{message}}', { message: err.message })
          : _('Update failed'),
      );
    }
  };

  const handleTestSource = async (src: LegadoSourceRecord) => {
    if (!src.sourceId) return;
    setTestingId(src.sourceId);
    setNotice(null);
    try {
      const res = await testLegadoSource(src.sourceId, '三体');
      setNotice(
        _('Tested "{{name}}": {{hits}} hits ({{ms}}ms)', {
          name: src.bookSourceName ?? src.sourceId,
          hits: res.hitsCount,
          ms: res.latencyMs,
        }),
      );
      setSources((prev) =>
        prev.map((item) =>
          item.sourceId === src.sourceId ? { ...item, respondTime: res.latencyMs } : item,
        ),
      );
    } catch (err) {
      setNotice(
        err instanceof Error
          ? _('Test "{{name}}" failed: {{message}}', {
              name: src.bookSourceName ?? src.sourceId,
              message: err.message,
            })
          : _('Test failed'),
      );
    } finally {
      setTestingId(null);
    }
  };

  const handleOpenLoginUI = async (src: LegadoSourceRecord) => {
    if (!src.sourceId) return;
    setNotice(null);
    try {
      const res = await getLegadoLoginUI(src.sourceId);
      setLoginModal({
        source: src,
        rows: res.rows ?? [],
        infoMap: { ...(res.infoMap ?? {}) },
        busy: false,
        message: null,
      });
    } catch (err) {
      setNotice(
        err instanceof Error
          ? _('Failed to load login UI: {{message}}', { message: err.message })
          : _('Failed to load login UI'),
      );
    }
  };

  const handleRunLoginAction = async (action = '') => {
    if (!loginModal?.source.sourceId) return;
    setLoginModal((prev) => (prev ? { ...prev, busy: true, message: null } : null));
    try {
      const res = await runLegadoLoginAction(
        loginModal.source.sourceId,
        loginModal.infoMap,
        action,
      );
      setLoginModal((prev) =>
        prev
          ? { ...prev, busy: false, message: res.message || _('Saved and executed login action') }
          : null,
      );
    } catch (err) {
      setLoginModal((prev) =>
        prev
          ? {
              ...prev,
              busy: false,
              message: err instanceof Error ? err.message : _('Execution failed'),
            }
          : null,
      );
    }
  };

  const handleToggleReplaceRule = async (rule: LegadoReplaceRule) => {
    if (!rule.id) return;
    setNotice(null);
    try {
      const updated = await patchReplaceRule(rule.id, { ...rule, isEnabled: !rule.isEnabled });
      setRules((prev) => prev.map((r) => (r.id === rule.id ? updated : r)));
    } catch (err) {
      setNotice(
        err instanceof Error
          ? _('Toggle failed: {{message}}', { message: err.message })
          : _('Toggle failed'),
      );
    }
  };

  return (
    <div className='bg-base-100 text-base-content flex min-h-screen flex-col'>
      <header className='border-base-200 bg-base-100 sticky top-0 z-20 border-b'>
        <div className='mx-auto flex max-w-4xl items-center gap-2 px-4 py-3'>
          <Link
            href='/library'
            className='btn btn-ghost btn-sm btn-circle'
            aria-label={_('Back to Library')}
          >
            <RiArrowLeftLine className='h-5 w-5' />
          </Link>
          <h1 className='text-base font-semibold'>{_('Manage Sources')}</h1>
          <Link href='/discover' className='btn btn-ghost btn-sm ml-auto gap-1'>
            <RiCompass3Line className='h-4 w-4' />
            <span>{_('Discover')}</span>
          </Link>
        </div>
        <div className='mx-auto flex max-w-4xl items-center gap-2 px-4 pb-2'>
          {(
            [
              ['sources', `${_('Book Sources')} (${sources.length})`],
              ['subs', `${_('Subscriptions')} (${subs.length})`],
              ['replace', `${_('Replace Rules')} (${rules.length})`],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type='button'
              onClick={() => setTab(id)}
              className={clsx('btn btn-xs', tab === id ? 'btn-primary' : 'btn-ghost')}
            >
              {label}
            </button>
          ))}
        </div>
      </header>

      <main className='mx-auto w-full max-w-4xl flex-1 space-y-4 px-4 py-4'>
        {notice && <div className='bg-base-200 rounded-lg px-3 py-2 text-xs'>{notice}</div>}

        {tab === 'subs' && (
          <section className='space-y-4'>
            <form
              onSubmit={handleAddSub}
              className='card bg-base-200/40 border-base-200 space-y-2.5 border p-4'
            >
              <div className='flex items-center gap-1.5 text-sm font-medium'>
                <RiRssLine className='h-4 w-4' />
                <span>{_('Add Legado RuleSub / BookRoom-Search Subscription')}</span>
              </div>
              <div className='grid gap-2 sm:grid-cols-2'>
                <input
                  type='text'
                  value={subName}
                  onChange={(e) => setSubName(e.target.value)}
                  placeholder={_('Subscription name (e.g. BookRoom-Search)')}
                  className='input input-sm input-bordered'
                />
                <input
                  type='url'
                  required
                  value={subUrl}
                  onChange={(e) => setSubUrl(e.target.value)}
                  placeholder='http://bookroom-search:8080/sources.json?token=...'
                  className='input input-sm input-bordered'
                />
              </div>
              <div className='grid gap-2 sm:grid-cols-3'>
                <label className='flex items-center gap-1.5 text-xs'>
                  <span className='shrink-0'>{_('Type')}</span>
                  <select
                    value={subType}
                    onChange={(e) => setSubType(Number(e.target.value))}
                    className='select select-xs select-bordered flex-1'
                  >
                    <option value={0}>{_('Book Source (type=0)')}</option>
                    <option value={1}>{_('Subscription (type=1)')}</option>
                    <option value={3}>{_('Replace Rules (type=3)')}</option>
                  </select>
                </label>
                <label className='flex items-center gap-1.5 text-xs'>
                  <span className='shrink-0'>{_('Interval (h)')}</span>
                  <input
                    type='number'
                    min={0}
                    max={720}
                    value={subInterval}
                    onChange={(e) => setSubInterval(Number(e.target.value))}
                    className='input input-xs input-bordered w-20'
                  />
                </label>
                <label className='flex cursor-pointer items-center gap-1.5 text-xs'>
                  <input
                    type='checkbox'
                    className='checkbox checkbox-xs'
                    checked={subSilent}
                    onChange={(e) => setSubSilent(e.target.checked)}
                  />
                  <span>{_('Silent background update')}</span>
                </label>
              </div>
              <input
                type='text'
                value={subJs}
                onChange={(e) => setSubJs(e.target.value)}
                placeholder={_('Optional pre-fetch JS rule (leave empty to fetch URL directly)')}
                className='input input-xs input-bordered w-full font-mono'
              />
              <div className='flex flex-wrap items-center justify-between gap-2'>
                <div className='flex flex-col gap-1.5'>
                  <label className='flex cursor-pointer items-center gap-2 text-xs'>
                    <input
                      type='checkbox'
                      className='checkbox checkbox-xs'
                      checked={subTrusted}
                      onChange={(e) => setSubTrusted(e.target.checked)}
                    />
                    <span>
                      {_(
                        'Mark as trusted subscription (enables whitelisted internal hosts & upstream errors)',
                      )}
                    </span>
                  </label>
                  <label className='flex cursor-pointer items-center gap-2 text-xs'>
                    <input
                      type='checkbox'
                      className='checkbox checkbox-xs'
                      checked={subDefaultEnabled}
                      onChange={(e) => setSubDefaultEnabled(e.target.checked)}
                    />
                    <span>{_('Enable newly imported sources by default')}</span>
                  </label>
                </div>
                <button type='submit' className='btn btn-primary btn-sm gap-1'>
                  <RiAddLine className='h-4 w-4' />
                  <span>{_('Add & Sync')}</span>
                </button>
              </div>
            </form>

            <div className='divide-base-200 border-base-200 divide-y rounded-xl border'>
              {subs.length === 0 && !loading && (
                <div className='text-base-content/50 p-6 text-center text-sm'>
                  {_('No subscriptions yet')}
                </div>
              )}
              {subs.map((sub) => (
                <div
                  key={sub.id ?? sub.url}
                  className='flex items-center justify-between gap-3 p-3.5'
                >
                  <div className='min-w-0 flex-1'>
                    <div className='flex flex-wrap items-center gap-1.5 text-sm font-medium'>
                      <span className='truncate'>{sub.name || sub.url}</span>
                      <span className='badge badge-xs badge-ghost'>
                        {ruleSubTypeLabel(sub.type)}
                      </span>
                      {sub.isTrusted && (
                        <span className='badge badge-xs badge-primary'>{_('Trusted')}</span>
                      )}
                      {sub.defaultEnabled === false && (
                        <span className='badge badge-xs badge-ghost'>
                          {_('New sources disabled')}
                        </span>
                      )}
                      {sub.updateInterval ? (
                        <span className='text-base-content/55 text-[11px]'>
                          {_('Every {{hours}}h', { hours: sub.updateInterval })}
                        </span>
                      ) : null}
                    </div>
                    <div className='text-base-content/60 truncate text-xs'>{sub.url}</div>
                  </div>
                  <div className='flex shrink-0 items-center gap-1'>
                    <button
                      type='button'
                      className='btn btn-ghost btn-xs gap-1'
                      onClick={() => void handleRefreshSub(sub)}
                    >
                      <RiRefreshLine className='h-3.5 w-3.5' />
                      {_('Sync')}
                    </button>
                    {sub.id && (
                      <button
                        type='button'
                        className='btn btn-ghost btn-xs text-error'
                        onClick={async () => {
                          await deleteRuleSub(sub.id!);
                          await reload();
                        }}
                        aria-label={_('Delete subscription')}
                      >
                        <RiDeleteBinLine className='h-3.5 w-3.5' />
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </section>
        )}

        {(tab === 'sources' || tab === 'replace') && (
          <section className='space-y-4'>
            <div className='card bg-base-200/40 border-base-200 space-y-2 border p-4'>
              <div className='flex items-center justify-between gap-2'>
                <div className='text-sm font-medium'>
                  {tab === 'sources'
                    ? _(
                        'Import / Export Legado BookSource JSON (supports chapter type=0 & file type=3)',
                      )
                    : _('Import / Export Legado ReplaceRule JSON')}
                </div>
                <button
                  type='button'
                  className='btn btn-ghost btn-xs gap-1'
                  onClick={() => void handleExport()}
                >
                  <RiDownload2Line className='h-3.5 w-3.5' />
                  {_('Export JSON')}
                </button>
              </div>
              <textarea
                rows={3}
                value={jsonInput}
                onChange={(e) => setJsonInput(e.target.value)}
                placeholder={_('Paste standard Legado JSON array or object…')}
                className='textarea textarea-bordered w-full font-mono text-xs'
              />
              <div className='flex justify-end'>
                <button
                  type='button'
                  className='btn btn-primary btn-sm'
                  onClick={() => void handleImportJson()}
                >
                  {_('Import JSON')}
                </button>
              </div>
            </div>

            {tab === 'sources' ? (
              <div className='space-y-2'>
                <div className='flex flex-wrap items-center gap-2'>
                  <input
                    type='search'
                    value={sourceQuery}
                    onChange={(e) => {
                      setSourceQuery(e.target.value);
                      setVisibleLimit(80);
                    }}
                    placeholder={_('Search source name, group, or URL…')}
                    className='input input-sm input-bordered min-w-[200px] flex-1'
                  />
                  <label className='flex cursor-pointer items-center gap-1.5 text-xs'>
                    <input
                      type='checkbox'
                      className='checkbox checkbox-xs'
                      checked={enabledOnlyFilter}
                      onChange={(e) => {
                        setEnabledOnlyFilter(e.target.checked);
                        setVisibleLimit(80);
                      }}
                    />
                    <span>{_('Enabled only')}</span>
                  </label>
                </div>
                <div className='divide-base-200 border-base-200 divide-y rounded-xl border'>
                  {filteredSources.length === 0 && !loading && (
                    <div className='text-base-content/50 p-6 text-center text-sm'>
                      {_('No book sources yet')}
                    </div>
                  )}
                  {visibleSources.map((src) => (
                    <div
                      key={src.sourceId || src.bookSourceUrl}
                      className='flex items-center justify-between gap-3 p-3.5'
                    >
                      <label className='flex cursor-pointer items-center'>
                        <input
                          type='checkbox'
                          className='toggle toggle-xs toggle-primary'
                          checked={Boolean(src.enabled)}
                          onChange={() => void handleToggleSource(src)}
                          aria-label={_('Enable {{name}}', { name: src.bookSourceName ?? '' })}
                        />
                      </label>
                      <div className='min-w-0 flex-1'>
                        <div className='flex flex-wrap items-center gap-1.5 text-sm font-medium'>
                          <span className={clsx('truncate', !src.enabled && 'opacity-50')}>
                            {src.bookSourceName}
                          </span>
                          <span className='badge badge-xs badge-ghost'>
                            {src.bookSourceType === 3 ? _('File Source') : _('Chapter Source')}
                          </span>
                          {src.isTrusted && (
                            <span className='badge badge-xs badge-primary'>{_('Trusted')}</span>
                          )}
                          {typeof src.respondTime === 'number' && src.respondTime > 0 && (
                            <span className='text-base-content/50 font-mono text-[11px]'>
                              {src.respondTime}ms
                            </span>
                          )}
                        </div>
                        <div className='text-base-content/60 truncate text-xs'>
                          {src.bookSourceGroup ? `[${src.bookSourceGroup}] ` : ''}
                          {src.bookSourceUrl}
                        </div>
                      </div>
                      <div className='flex shrink-0 items-center gap-1'>
                        <button
                          type='button'
                          className='btn btn-ghost btn-xs gap-1'
                          disabled={testingId === src.sourceId}
                          onClick={() => void handleTestSource(src)}
                          title={_('Run search smoke test')}
                        >
                          <RiFlaskLine className='h-3.5 w-3.5' />
                          <span className='hidden sm:inline'>
                            {testingId === src.sourceId ? _('Testing…') : _('Test')}
                          </span>
                        </button>
                        {src.loginUi && (
                          <button
                            type='button'
                            className='btn btn-ghost btn-xs gap-1'
                            onClick={() => void handleOpenLoginUI(src)}
                            title={_('Source login & variables')}
                          >
                            <RiKey2Line className='h-3.5 w-3.5' />
                            <span className='hidden sm:inline'>{_('Login')}</span>
                          </button>
                        )}
                        {src.sourceId && (
                          <button
                            type='button'
                            className='btn btn-ghost btn-xs text-error'
                            onClick={async () => {
                              await deleteLegadoSource(src.sourceId!);
                              await reload();
                            }}
                            aria-label={_('Delete source')}
                          >
                            <RiDeleteBinLine className='h-3.5 w-3.5' />
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
                {filteredSources.length > visibleSources.length && (
                  <div className='flex justify-center pt-1'>
                    <button
                      type='button'
                      className='btn btn-outline btn-xs'
                      onClick={() => setVisibleLimit((n) => n + 80)}
                    >
                      {_('Load more ({{remaining}} remaining)', {
                        remaining: filteredSources.length - visibleSources.length,
                      })}
                    </button>
                  </div>
                )}
              </div>
            ) : (
              <div className='divide-base-200 border-base-200 divide-y rounded-xl border'>
                {rules.length === 0 && !loading && (
                  <div className='text-base-content/50 p-6 text-center text-sm'>
                    {_('No replace rules yet')}
                  </div>
                )}
                {rules.map((r) => (
                  <div
                    key={r.id ?? r.name}
                    className='flex items-center justify-between gap-3 p-3.5'
                  >
                    {r.id && (
                      <input
                        type='checkbox'
                        className='toggle toggle-xs toggle-primary'
                        checked={Boolean(r.isEnabled)}
                        onChange={() => void handleToggleReplaceRule(r)}
                        aria-label={_('Enable {{name}}', { name: r.name ?? '' })}
                      />
                    )}
                    <div className='min-w-0 flex-1'>
                      <div className={clsx('text-sm font-medium', !r.isEnabled && 'opacity-50')}>
                        {r.name}
                        {r.isRegex && (
                          <span className='badge badge-xs badge-ghost ml-1.5'>Regex</span>
                        )}
                      </div>
                      <div className='text-base-content/60 truncate font-mono text-xs'>
                        {r.pattern} → {r.replacement || `(${_('delete')})`}
                      </div>
                    </div>
                    {r.id !== undefined && (
                      <button
                        type='button'
                        className='btn btn-ghost btn-xs text-error'
                        onClick={async () => {
                          await deleteReplaceRule(r.id!);
                          await reload();
                        }}
                        aria-label={_('Delete rule')}
                      >
                        <RiDeleteBinLine className='h-3.5 w-3.5' />
                      </button>
                    )}
                  </div>
                ))}
              </div>
            )}
          </section>
        )}
      </main>

      {loginModal && (
        <div
          className='fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4'
          onClick={() => setLoginModal(null)}
        >
          <div
            className='bg-base-100 border-base-200 max-h-[85vh] w-full max-w-md overflow-y-auto rounded-2xl border p-5 shadow-xl'
            onClick={(e) => e.stopPropagation()}
          >
            <div className='mb-3 flex items-center justify-between'>
              <h2 className='text-base font-semibold'>
                {_('Login Settings · {{name}}', { name: loginModal.source.bookSourceName ?? '' })}
              </h2>
              <button
                type='button'
                className='btn btn-ghost btn-sm btn-circle'
                onClick={() => setLoginModal(null)}
                aria-label={_('Close')}
              >
                <RiCloseLine className='h-5 w-5' />
              </button>
            </div>
            <div className='space-y-2.5'>
              {loginModal.rows.map((row, idx) => {
                const val = loginModal.infoMap[row.name] ?? row.default ?? '';
                if (row.type === 'button') {
                  return (
                    <button
                      key={`${row.name}-${idx}`}
                      type='button'
                      disabled={loginModal.busy}
                      className='btn btn-outline btn-sm w-full'
                      onClick={() => void handleRunLoginAction(row.action || row.name)}
                    >
                      {row.name}
                    </button>
                  );
                }
                if (row.type === 'toggle') {
                  const checked = val === 'true' || val === '1';
                  return (
                    <label
                      key={`${row.name}-${idx}`}
                      className='flex cursor-pointer items-center justify-between text-xs'
                    >
                      <span>{row.name}</span>
                      <input
                        type='checkbox'
                        className='toggle toggle-xs toggle-primary'
                        checked={checked}
                        onChange={(e) =>
                          setLoginModal((prev) =>
                            prev
                              ? {
                                  ...prev,
                                  infoMap: {
                                    ...prev.infoMap,
                                    [row.name]: e.target.checked ? 'true' : 'false',
                                  },
                                }
                              : null,
                          )
                        }
                      />
                    </label>
                  );
                }
                if (row.type === 'select' && row.chars && row.chars.length > 0) {
                  return (
                    <label key={`${row.name}-${idx}`} className='block space-y-1 text-xs'>
                      <span>{row.name}</span>
                      <select
                        value={val}
                        onChange={(e) =>
                          setLoginModal((prev) =>
                            prev
                              ? {
                                  ...prev,
                                  infoMap: { ...prev.infoMap, [row.name]: e.target.value },
                                }
                              : null,
                          )
                        }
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
                  <label key={`${row.name}-${idx}`} className='block space-y-1 text-xs'>
                    <span>{row.name}</span>
                    <input
                      type={row.type === 'password' ? 'password' : 'text'}
                      value={val}
                      onChange={(e) =>
                        setLoginModal((prev) =>
                          prev
                            ? {
                                ...prev,
                                infoMap: { ...prev.infoMap, [row.name]: e.target.value },
                              }
                            : null,
                        )
                      }
                      className='input input-sm input-bordered w-full'
                    />
                  </label>
                );
              })}
            </div>
            {loginModal.message && (
              <div className='bg-base-200 mt-3 rounded-lg px-3 py-2 text-xs'>
                {loginModal.message}
              </div>
            )}
            <div className='mt-4 flex justify-end gap-2'>
              <button
                type='button'
                className='btn btn-ghost btn-sm'
                onClick={() => setLoginModal(null)}
              >
                {_('Close')}
              </button>
              <button
                type='button'
                className='btn btn-primary btn-sm'
                disabled={loginModal.busy}
                onClick={() => void handleRunLoginAction('')}
              >
                {loginModal.busy ? _('Submitting…') : _('Save & Login')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
