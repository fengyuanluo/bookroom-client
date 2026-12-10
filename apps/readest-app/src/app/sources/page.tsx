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

const RULE_SUB_TYPE_LABEL: Record<number, string> = {
  0: '书源',
  1: '订阅源',
  3: '替换规则',
};

export default function SourcesPage() {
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
  const [jsonInput, setJsonInput] = useState('');

  // LoginUI modal state
  const [loginModal, setLoginModal] = useState<{
    source: LegadoSourceRecord;
    rows: LoginRowUI[];
    infoMap: Record<string, string>;
    busy: boolean;
    message: string | null;
  } | null>(null);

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
      setNotice(err instanceof Error ? err.message : '加载书源失败');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  const filteredSources = useMemo(() => {
    const q = sourceQuery.trim().toLowerCase();
    if (!q) return sources;
    return sources.filter(
      (s) =>
        s.bookSourceName.toLowerCase().includes(q) ||
        (s.bookSourceGroup ?? '').toLowerCase().includes(q) ||
        s.bookSourceUrl.toLowerCase().includes(q),
    );
  }, [sources, sourceQuery]);

  const handleAddSub = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!subUrl.trim()) return;
    setNotice(null);
    try {
      const created = await upsertRuleSub({
        name: subName.trim() || 'BookRoom-Search 订阅',
        url: subUrl.trim(),
        type: subType,
        updateInterval: subInterval,
        silentUpdate: subSilent,
        autoUpdate: subInterval > 0,
        js: subJs.trim() || undefined,
        isTrusted: subTrusted,
      });
      const syncRes = await refreshRuleSub(created.id);
      setSubName('');
      setSubUrl('');
      setSubJs('');
      setNotice(`订阅「${created.name}」已拉取 ${syncRes.imported} 条记录`);
      await reload();
    } catch (err) {
      setNotice(err instanceof Error ? `订阅失败：${err.message}` : '订阅失败');
    }
  };

  const handleRefreshSub = async (sub: LegadoRuleSub) => {
    setNotice(null);
    try {
      const res = await refreshRuleSub(sub.id);
      setNotice(`已同步「${sub.name}」：${res.imported} 条记录`);
      await reload();
    } catch (err) {
      setNotice(err instanceof Error ? `同步失败：${err.message}` : '同步失败');
    }
  };

  const handleImportJson = async () => {
    if (!jsonInput.trim()) return;
    setNotice(null);
    try {
      const parsed = JSON.parse(jsonInput);
      const list = Array.isArray(parsed) ? parsed : [parsed];
      if (tab === 'sources') {
        const res = await importLegadoSources(list);
        setNotice(`已导入 ${res.imported} 条文本书源`);
      } else if (tab === 'replace') {
        const res = await importReplaceRules(list as LegadoReplaceRule[]);
        setNotice(`已导入 ${res.imported} 条净化替换规则`);
      }
      setJsonInput('');
      await reload();
    } catch (err) {
      setNotice(err instanceof Error ? `导入失败：${err.message}` : 'JSON 格式无效');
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
      setNotice(err instanceof Error ? `导出失败：${err.message}` : '导出失败');
    }
  };

  const handleToggleSource = async (src: LegadoSourceRecord) => {
    setNotice(null);
    try {
      await patchLegadoSource(src.sourceId, { enabled: !src.enabled });
      setSources((prev) =>
        prev.map((item) =>
          item.sourceId === src.sourceId ? { ...item, enabled: !item.enabled } : item,
        ),
      );
    } catch (err) {
      setNotice(err instanceof Error ? `更新失败：${err.message}` : '更新失败');
    }
  };

  const handleTestSource = async (src: LegadoSourceRecord) => {
    setTestingId(src.sourceId);
    setNotice(null);
    try {
      const res = await testLegadoSource(src.sourceId, '三体');
      setNotice(
        `测试「${src.bookSourceName}」成功：命中 ${res.hitsCount} 条（耗时 ${res.latencyMs}ms）`,
      );
      setSources((prev) =>
        prev.map((item) =>
          item.sourceId === src.sourceId ? { ...item, respondTime: res.latencyMs } : item,
        ),
      );
    } catch (err) {
      setNotice(
        err instanceof Error
          ? `测试「${src.bookSourceName}」失败：${err.message}`
          : '测试失败',
      );
    } finally {
      setTestingId(null);
    }
  };

  const handleOpenLoginUI = async (src: LegadoSourceRecord) => {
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
      setNotice(err instanceof Error ? `读取登录界面失败：${err.message}` : '读取登录界面失败');
    }
  };

  const handleRunLoginAction = async (action = '') => {
    if (!loginModal) return;
    setLoginModal((prev) => (prev ? { ...prev, busy: true, message: null } : null));
    try {
      const res = await runLegadoLoginAction(loginModal.source.sourceId, loginModal.infoMap, action);
      setLoginModal((prev) =>
        prev ? { ...prev, busy: false, message: res.message || '已保存并执行登录动作' } : null,
      );
    } catch (err) {
      setLoginModal((prev) =>
        prev
          ? { ...prev, busy: false, message: err instanceof Error ? err.message : '执行失败' }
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
      setNotice(err instanceof Error ? `切换失败：${err.message}` : '切换失败');
    }
  };

  return (
    <div className='bg-base-100 text-base-content flex min-h-screen flex-col'>
      <header className='border-base-200 bg-base-100 sticky top-0 z-20 border-b'>
        <div className='mx-auto flex max-w-4xl items-center gap-2 px-4 py-3'>
          <Link href='/library' className='btn btn-ghost btn-sm btn-circle' aria-label='返回书架'>
            <RiArrowLeftLine className='h-5 w-5' />
          </Link>
          <h1 className='text-base font-semibold'>书源管理</h1>
          <Link href='/discover' className='btn btn-ghost btn-sm ml-auto gap-1'>
            <RiCompass3Line className='h-4 w-4' />
            <span>发现</span>
          </Link>
        </div>
        <div className='mx-auto flex max-w-4xl items-center gap-2 px-4 pb-2'>
          {(
            [
              ['sources', `书源 (${sources.length})`],
              ['subs', `订阅 (${subs.length})`],
              ['replace', `净化替换 (${rules.length})`],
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
                <span>添加 Legado RuleSub / BookRoom-Search 订阅</span>
              </div>
              <div className='grid gap-2 sm:grid-cols-2'>
                <input
                  type='text'
                  value={subName}
                  onChange={(e) => setSubName(e.target.value)}
                  placeholder='订阅名称（如 BookRoom-Search）'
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
                  <span className='shrink-0'>类型</span>
                  <select
                    value={subType}
                    onChange={(e) => setSubType(Number(e.target.value))}
                    className='select select-xs select-bordered flex-1'
                  >
                    <option value={0}>书源 (type=0)</option>
                    <option value={1}>订阅源 (type=1)</option>
                    <option value={3}>替换规则 (type=3)</option>
                  </select>
                </label>
                <label className='flex items-center gap-1.5 text-xs'>
                  <span className='shrink-0'>周期(h)</span>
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
                  <span>静默后台更新</span>
                </label>
              </div>
              <input
                type='text'
                value={subJs}
                onChange={(e) => setSubJs(e.target.value)}
                placeholder='可选前置 JS 预处理规则（留空则直接拉取 URL）'
                className='input input-xs input-bordered w-full font-mono'
              />
              <div className='flex flex-wrap items-center justify-between gap-2'>
                <label className='flex cursor-pointer items-center gap-2 text-xs'>
                  <input
                    type='checkbox'
                    className='checkbox checkbox-xs'
                    checked={subTrusted}
                    onChange={(e) => setSubTrusted(e.target.checked)}
                  />
                  <span>标记为受信订阅（允许内网白名单 Host 与上游错误透传）</span>
                </label>
                <button type='submit' className='btn btn-primary btn-sm gap-1'>
                  <RiAddLine className='h-4 w-4' />
                  <span>添加并同步</span>
                </button>
              </div>
            </form>

            <div className='divide-base-200 border-base-200 divide-y rounded-xl border'>
              {subs.length === 0 && !loading && (
                <div className='text-base-content/50 p-6 text-center text-sm'>暂无订阅</div>
              )}
              {subs.map((sub) => (
                <div key={sub.id} className='flex items-center justify-between gap-3 p-3.5'>
                  <div className='min-w-0 flex-1'>
                    <div className='flex flex-wrap items-center gap-1.5 text-sm font-medium'>
                      <span className='truncate'>{sub.name}</span>
                      <span className='badge badge-xs badge-ghost'>
                        {RULE_SUB_TYPE_LABEL[sub.type] ?? `type=${sub.type}`}
                      </span>
                      {sub.isTrusted && <span className='badge badge-xs badge-primary'>受信</span>}
                      {sub.updateInterval ? (
                        <span className='text-base-content/55 text-[11px]'>
                          每 {sub.updateInterval}h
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
                      同步
                    </button>
                    <button
                      type='button'
                      className='btn btn-ghost btn-xs text-error'
                      onClick={async () => {
                        await deleteRuleSub(sub.id);
                        await reload();
                      }}
                      aria-label='删除订阅'
                    >
                      <RiDeleteBinLine className='h-3.5 w-3.5' />
                    </button>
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
                    ? '导入 / 导出 Legado 书源 JSON（支持章节源 type=0 与文件源 type=3）'
                    : '导入 / 导出 Legado 净化替换规则 JSON'}
                </div>
                <button
                  type='button'
                  className='btn btn-ghost btn-xs gap-1'
                  onClick={() => void handleExport()}
                >
                  <RiDownload2Line className='h-3.5 w-3.5' />
                  导出 JSON
                </button>
              </div>
              <textarea
                rows={3}
                value={jsonInput}
                onChange={(e) => setJsonInput(e.target.value)}
                placeholder='粘贴标准 Legado JSON 数组或单个对象…'
                className='textarea textarea-bordered w-full font-mono text-xs'
              />
              <div className='flex justify-end'>
                <button
                  type='button'
                  className='btn btn-primary btn-sm'
                  onClick={() => void handleImportJson()}
                >
                  导入 JSON
                </button>
              </div>
            </div>

            {tab === 'sources' ? (
              <div className='space-y-2'>
                <input
                  type='search'
                  value={sourceQuery}
                  onChange={(e) => setSourceQuery(e.target.value)}
                  placeholder='搜索书源名称、分组或 URL…'
                  className='input input-sm input-bordered w-full'
                />
                <div className='divide-base-200 border-base-200 divide-y rounded-xl border'>
                  {filteredSources.length === 0 && !loading && (
                    <div className='text-base-content/50 p-6 text-center text-sm'>暂无书源</div>
                  )}
                  {filteredSources.map((src) => (
                    <div
                      key={src.sourceId || src.bookSourceUrl}
                      className='flex items-center justify-between gap-3 p-3.5'
                    >
                      <label className='flex cursor-pointer items-center'>
                        <input
                          type='checkbox'
                          className='toggle toggle-xs toggle-primary'
                          checked={src.enabled}
                          onChange={() => void handleToggleSource(src)}
                          aria-label={`启用 ${src.bookSourceName}`}
                        />
                      </label>
                      <div className='min-w-0 flex-1'>
                        <div className='flex flex-wrap items-center gap-1.5 text-sm font-medium'>
                          <span className={clsx('truncate', !src.enabled && 'opacity-50')}>
                            {src.bookSourceName}
                          </span>
                          <span className='badge badge-xs badge-ghost'>
                            {src.bookSourceType === 3 ? '文件源' : '章节源'}
                          </span>
                          {src.isTrusted && (
                            <span className='badge badge-xs badge-primary'>受信</span>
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
                          title='搜索冒烟测试'
                        >
                          <RiFlaskLine className='h-3.5 w-3.5' />
                          <span className='hidden sm:inline'>
                            {testingId === src.sourceId ? '测速中' : '测试'}
                          </span>
                        </button>
                        {src.loginUi && (
                          <button
                            type='button'
                            className='btn btn-ghost btn-xs gap-1'
                            onClick={() => void handleOpenLoginUI(src)}
                            title='书源登录与变量配置'
                          >
                            <RiKey2Line className='h-3.5 w-3.5' />
                            <span className='hidden sm:inline'>登录</span>
                          </button>
                        )}
                        <button
                          type='button'
                          className='btn btn-ghost btn-xs text-error'
                          onClick={async () => {
                            await deleteLegadoSource(src.sourceId);
                            await reload();
                          }}
                          aria-label='删除书源'
                        >
                          <RiDeleteBinLine className='h-3.5 w-3.5' />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            ) : (
              <div className='divide-base-200 border-base-200 divide-y rounded-xl border'>
                {rules.length === 0 && !loading && (
                  <div className='text-base-content/50 p-6 text-center text-sm'>暂无替换规则</div>
                )}
                {rules.map((r) => (
                  <div key={r.id ?? r.name} className='flex items-center justify-between gap-3 p-3.5'>
                    {r.id && (
                      <input
                        type='checkbox'
                        className='toggle toggle-xs toggle-primary'
                        checked={r.isEnabled}
                        onChange={() => void handleToggleReplaceRule(r)}
                        aria-label={`启用 ${r.name}`}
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
                        {r.pattern} → {r.replacement || '(删除)'}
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
                        aria-label='删除规则'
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
                登录配置 · {loginModal.source.bookSourceName}
              </h2>
              <button
                type='button'
                className='btn btn-ghost btn-sm btn-circle'
                onClick={() => setLoginModal(null)}
                aria-label='关闭'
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
                关闭
              </button>
              <button
                type='button'
                className='btn btn-primary btn-sm'
                disabled={loginModal.busy}
                onClick={() => void handleRunLoginAction('')}
              >
                {loginModal.busy ? '提交中…' : '保存并登录'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
