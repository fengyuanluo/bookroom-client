'use client';

import clsx from 'clsx';
import Link from 'next/link';
import React, { useCallback, useEffect, useState } from 'react';
import {
  RiAddLine,
  RiArrowLeftLine,
  RiCompass3Line,
  RiDeleteBinLine,
  RiRefreshLine,
  RiRssLine,
} from 'react-icons/ri';
import {
  deleteLegadoSource,
  deleteReplaceRule,
  importLegadoSources,
  importReplaceRules,
  listLegadoSources,
  listReplaceRules,
  listRuleSubs,
  refreshRuleSub,
  upsertRuleSub,
  type LegadoReplaceRule,
  type LegadoRuleSub,
  type LegadoSourceRecord,
} from '@/services/bookroom/discoverApi';

type Tab = 'sources' | 'subs' | 'replace';

export default function SourcesPage() {
  const [tab, setTab] = useState<Tab>('sources');
  const [sources, setSources] = useState<LegadoSourceRecord[]>([]);
  const [subs, setSubs] = useState<LegadoRuleSub[]>([]);
  const [rules, setRules] = useState<LegadoReplaceRule[]>([]);
  const [loading, setLoading] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const [subName, setSubName] = useState('');
  const [subUrl, setSubUrl] = useState('');
  const [subTrusted, setSubTrusted] = useState(true);
  const [jsonInput, setJsonInput] = useState('');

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

  const handleAddSub = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!subUrl.trim()) return;
    setNotice(null);
    try {
      const created = await upsertRuleSub({
        name: subName.trim() || 'BookRoom-Search 订阅',
        url: subUrl.trim(),
        type: 0,
        isTrusted: subTrusted,
      });
      const syncRes = await refreshRuleSub(created.id);
      setSubName('');
      setSubUrl('');
      setNotice(`订阅「${created.name}」已拉取 ${syncRes.imported} 条书源`);
      await reload();
    } catch (err) {
      setNotice(err instanceof Error ? `订阅失败：${err.message}` : '订阅失败');
    }
  };

  const handleRefreshSub = async (sub: LegadoRuleSub) => {
    setNotice(null);
    try {
      const res = await refreshRuleSub(sub.id);
      setNotice(`已同步「${sub.name}」：${res.imported} 条书源`);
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
        setNotice(`已导入 ${res.imported} 条书源`);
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
        <div className='mx-auto flex max-w-4xl gap-2 px-4 pb-2'>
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
              <div className='flex items-center justify-between'>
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
                    <div className='flex items-center gap-2 text-sm font-medium'>
                      <span className='truncate'>{sub.name}</span>
                      {sub.isTrusted && <span className='badge badge-xs badge-primary'>受信</span>}
                    </div>
                    <div className='text-base-content/60 truncate text-xs'>{sub.url}</div>
                  </div>
                  <button
                    type='button'
                    className='btn btn-ghost btn-xs gap-1'
                    onClick={() => void handleRefreshSub(sub)}
                  >
                    <RiRefreshLine className='h-3.5 w-3.5' />
                    同步
                  </button>
                </div>
              ))}
            </div>
          </section>
        )}

        {(tab === 'sources' || tab === 'replace') && (
          <section className='space-y-4'>
            <div className='card bg-base-200/40 border-base-200 space-y-2 border p-4'>
              <div className='text-sm font-medium'>
                {tab === 'sources'
                  ? '导入 Legado 书源 JSON（支持文本章节源 type=0 与文件源 type=3）'
                  : '导入 Legado 净化替换规则 JSON'}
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
              <div className='divide-base-200 border-base-200 divide-y rounded-xl border'>
                {sources.length === 0 && !loading && (
                  <div className='text-base-content/50 p-6 text-center text-sm'>暂无书源</div>
                )}
                {sources.map((src) => (
                  <div
                    key={src.sourceId || src.bookSourceUrl}
                    className='flex items-center justify-between gap-3 p-3.5'
                  >
                    <div className='min-w-0 flex-1'>
                      <div className='flex items-center gap-2 text-sm font-medium'>
                        <span className='truncate'>{src.bookSourceName}</span>
                        <span className='badge badge-xs badge-ghost'>
                          {src.bookSourceType === 3 ? '文件源' : '章节源'}
                        </span>
                        {src.isTrusted && <span className='badge badge-xs badge-primary'>受信</span>}
                      </div>
                      <div className='text-base-content/60 truncate text-xs'>
                        {src.bookSourceGroup ? `[${src.bookSourceGroup}] ` : ''}
                        {src.bookSourceUrl}
                      </div>
                    </div>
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
                ))}
              </div>
            ) : (
              <div className='divide-base-200 border-base-200 divide-y rounded-xl border'>
                {rules.length === 0 && !loading && (
                  <div className='text-base-content/50 p-6 text-center text-sm'>暂无替换规则</div>
                )}
                {rules.map((r) => (
                  <div key={r.id ?? r.name} className='flex items-center justify-between gap-3 p-3.5'>
                    <div className='min-w-0 flex-1'>
                      <div className='text-sm font-medium'>{r.name}</div>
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
    </div>
  );
}
