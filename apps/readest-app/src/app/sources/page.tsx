'use client';

import clsx from 'clsx';
import Link from 'next/link';
import React, { useCallback, useEffect, useRef, useState } from 'react';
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
  RiSettings3Line,
} from 'react-icons/ri';
import { useTranslation } from '@/hooks/useTranslation';
import {
  deleteLegadoSource,
  deleteReplaceRule,
  deleteRuleSub,
  exportLegadoSources,
  exportReplaceRules,
  getLegadoLoginUI,
  getLegadoSource,
  importLegadoSources,
  importReplaceRules,
  listLegadoSourcesSummary,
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
  type LegadoSourceSummary,
  type LoginRowUI,
} from '@/services/bookroom/discoverApi';

type Tab = 'sources' | 'subs' | 'replace';
const SOURCES_PAGE_SIZE = 80;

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

function dedupeSourcesById(items: LegadoSourceSummary[]): LegadoSourceSummary[] {
  const seen = new Set<string>();
  const out: LegadoSourceSummary[] = [];
  for (const item of items) {
    if (seen.has(item.sourceId)) continue;
    seen.add(item.sourceId);
    out.push(item);
  }
  return out;
}

export default function SourcesPage() {
  const _ = useTranslation();
  const [tab, setTab] = useState<Tab>('sources');
  const [sources, setSources] = useState<LegadoSourceSummary[]>([]);
  const [sourcesTotal, setSourcesTotal] = useState(0);
  const [subs, setSubs] = useState<LegadoRuleSub[]>([]);
  const [rules, setRules] = useState<LegadoReplaceRule[]>([]);
  const [sourceQuery, setSourceQuery] = useState('');
  const [sourceSubFilter, setSourceSubFilter] = useState('');
  const [loading, setLoading] = useState(false);
  const [loadingMoreSources, setLoadingMoreSources] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [testQuery, setTestQuery] = useState('三体');
  const [selectedSourceIds, setSelectedSourceIds] = useState<Set<string>>(() => new Set());
  const [batchBusy, setBatchBusy] = useState(false);
  const [batchCheckProgress, setBatchCheckProgress] = useState<{
    done: number;
    total: number;
    passed: number;
    failed: number;
  } | null>(null);
  const [testResults, setTestResults] = useState<
    Record<string, { ok: boolean; hits?: number; ms?: number; error?: string }>
  >({});
  const batchCheckCancelRef = useRef(false);

  const [subName, setSubName] = useState('');
  const [subUrl, setSubUrl] = useState('');
  const [subType, setSubType] = useState<number>(0);
  const [subInterval, setSubInterval] = useState<number>(24);
  const [subSilent, setSubSilent] = useState<boolean>(true);
  const [subJs, setSubJs] = useState('');
  const [subTrusted, setSubTrusted] = useState(true);
  const [subDefaultEnabled, setSubDefaultEnabled] = useState(false);
  const [cleanupOnDelete, setCleanupOnDelete] = useState(false);
  const [pruneOnSync, setPruneOnSync] = useState(false);
  const [updatingSubId, setUpdatingSubId] = useState<string | null>(null);
  const [enabledOnlyFilter, setEnabledOnlyFilter] = useState(false);
  const [jsonInput, setJsonInput] = useState('');

  const sourcesReqRef = useRef(0);
  const sourcesOffsetRef = useRef(0);
  const sourcesOrderDirtyRef = useRef(false);
  const filterMountedRef = useRef(false);
  const tRef = useRef(_);
  tRef.current = _;

  // LoginUI modal state
  const [loginModal, setLoginModal] = useState<{
    source: LegadoSourceSummary;
    rows: LoginRowUI[];
    infoMap: Record<string, string>;
    busy: boolean;
    message: string | null;
  } | null>(null);

  // Single-source inspect/edit modal (fetches full JSON by ID on demand)
  const [editModal, setEditModal] = useState<{
    source: LegadoSourceSummary;
    name: string;
    group: string;
    customOrder: number;
    enabledExplore: boolean;
    rawJson: string | null;
    loadingDetail: boolean;
    saving: boolean;
  } | null>(null);

  // Subscription deletion confirmation modal
  const [deleteSubModal, setDeleteSubModal] = useState<{
    sub: LegadoRuleSub;
    cleanupSources: boolean;
    deleteCount: number | null;
    busy: boolean;
  } | null>(null);

  // Single book source deletion confirmation modal
  const [deleteSourceModal, setDeleteSourceModal] = useState<{
    source: LegadoSourceSummary;
    busy: boolean;
  } | null>(null);

  // Replace rule deletion confirmation modal
  const [deleteRuleModal, setDeleteRuleModal] = useState<{
    rule: LegadoReplaceRule;
    busy: boolean;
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

  const loadSourcesPage = useCallback(
    async (
      nextOffset: number,
      append: boolean,
      qVal: string,
      enabledOnlyVal: boolean,
      subIdVal: string,
    ) => {
      const reqId = ++sourcesReqRef.current;
      setLoadingMoreSources(append);
      try {
        if (append && sourcesOrderDirtyRef.current) {
          // Enabling/disabling or changing customOrder shifts server sort boundaries;
          // re-sync from offset 0 across the already-loaded window + 1 new page so no row is skipped or duplicated.
          const prevOffset = Math.max(nextOffset, sourcesOffsetRef.current);
          const collected: LegadoSourceSummary[] = [];
          let cursor = 0;
          let latestTotal: number | null = null;
          while (cursor <= prevOffset && (latestTotal === null || cursor < latestTotal)) {
            const res = await listLegadoSourcesSummary({
              limit: SOURCES_PAGE_SIZE,
              offset: cursor,
              q: qVal.trim() || undefined,
              enabledOnly: enabledOnlyVal,
              subId: subIdVal || undefined,
            });
            if (reqId !== sourcesReqRef.current) return;
            latestTotal = res.total;
            if (res.items.length === 0) break;
            collected.push(...res.items);
            cursor += res.items.length;
          }
          sourcesOrderDirtyRef.current = false;
          sourcesOffsetRef.current = cursor;
          setSourcesTotal(latestTotal ?? collected.length);
          setSources(dedupeSourcesById(collected));
          return;
        }
        const effectiveOffset = append ? sourcesOffsetRef.current : nextOffset;
        const res = await listLegadoSourcesSummary({
          limit: SOURCES_PAGE_SIZE,
          offset: effectiveOffset,
          q: qVal.trim() || undefined,
          enabledOnly: enabledOnlyVal,
          subId: subIdVal || undefined,
        });
        if (reqId !== sourcesReqRef.current) return;
        sourcesOrderDirtyRef.current = false;
        sourcesOffsetRef.current = effectiveOffset + res.items.length;
        setSourcesTotal(res.total);
        setSources((prev) => dedupeSourcesById(append ? [...prev, ...res.items] : res.items));
      } catch (err) {
        if (reqId === sourcesReqRef.current) {
          setNotice(err instanceof Error ? err.message : tRef.current('Failed to load sources'));
        }
      } finally {
        if (reqId === sourcesReqRef.current) {
          setLoadingMoreSources(false);
        }
      }
    },
    [],
  );

  useEffect(() => {
    let active = true;
    setLoading(true);
    void Promise.all([
      loadSourcesPage(0, false, '', false, ''),
      listRuleSubs().then((list) => {
        if (active) setSubs(list);
      }),
      listReplaceRules().then((list) => {
        if (active) setRules(list);
      }),
    ])
      .catch((err) => {
        if (active) {
          setNotice(err instanceof Error ? err.message : tRef.current('Failed to load sources'));
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [loadSourcesPage]);

  useEffect(() => {
    if (!filterMountedRef.current) {
      filterMountedRef.current = true;
      return;
    }
    const timer = setTimeout(() => {
      void loadSourcesPage(0, false, sourceQuery, enabledOnlyFilter, sourceSubFilter);
    }, 180);
    return () => clearTimeout(timer);
  }, [sourceQuery, enabledOnlyFilter, sourceSubFilter, loadSourcesPage]);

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
      const syncRes = await refreshRuleSub(created.id ?? '', { pruneRemoved: pruneOnSync });
      setSubName('');
      setSubUrl('');
      setSubJs('');
      setNotice(
        syncRes.notModified
          ? _('Subscription "{{name}}" up to date (304 Not Modified)', {
              name: created.name ?? created.url,
            })
          : _('Subscription "{{name}}" synced {{count}} items', {
              name: created.name ?? created.url,
              count: syncRes.imported + (syncRes.updated ?? 0),
            }),
      );
      const [subList] = await Promise.all([
        listRuleSubs(),
        loadSourcesPage(0, false, sourceQuery, enabledOnlyFilter, sourceSubFilter),
      ]);
      setSubs(subList);
    } catch (err) {
      setNotice(
        err instanceof Error
          ? _('Subscription failed: {{message}}', { message: err.message })
          : _('Subscription failed'),
      );
    }
  };

  const handleRequestDeleteSub = async (sub: LegadoRuleSub) => {
    if (!sub.id) return;
    setNotice(null);
    const cleanupSources = cleanupOnDelete;
    if (!cleanupSources) {
      setDeleteSubModal({ sub, cleanupSources: false, deleteCount: 0, busy: false });
      return;
    }
    setDeleteSubModal({ sub, cleanupSources: true, deleteCount: null, busy: false });
    try {
      const [allRes, enabledRes] = await Promise.all([
        listLegadoSourcesSummary({ limit: 1, offset: 0, subId: sub.id }),
        listLegadoSourcesSummary({ limit: 1, offset: 0, subId: sub.id, enabledOnly: true }),
      ]);
      const disabledCount = Math.max(0, allRes.total - enabledRes.total);
      setDeleteSubModal((prev) =>
        prev && prev.sub.id === sub.id ? { ...prev, deleteCount: disabledCount } : prev,
      );
    } catch (err) {
      setDeleteSubModal(null);
      setNotice(
        err instanceof Error
          ? _('Delete failed: {{message}}', { message: err.message })
          : _('Delete failed'),
      );
    }
  };

  const handleConfirmDeleteSub = async () => {
    if (!deleteSubModal?.sub.id || deleteSubModal.busy) return;
    const { sub, cleanupSources } = deleteSubModal;
    setDeleteSubModal((prev) => (prev ? { ...prev, busy: true } : null));
    setNotice(null);
    try {
      await deleteRuleSub(sub.id!, { cleanupSources });
      setSubs((prev) => prev.filter((item) => item.id !== sub.id));
      const nextSubFilter = sourceSubFilter === sub.id ? '' : sourceSubFilter;
      if (sourceSubFilter === sub.id) {
        setSourceSubFilter('');
      }
      await loadSourcesPage(0, false, sourceQuery, enabledOnlyFilter, nextSubFilter);
      setDeleteSubModal(null);
    } catch (err) {
      setDeleteSubModal(null);
      setNotice(
        err instanceof Error
          ? _('Delete failed: {{message}}', { message: err.message })
          : _('Delete failed'),
      );
    }
  };

  const handleRefreshSub = async (sub: LegadoRuleSub) => {
    if (!sub.id) return;
    setNotice(null);
    try {
      const res = await refreshRuleSub(sub.id, { pruneRemoved: pruneOnSync });
      setNotice(
        res.notModified
          ? _('Subscription "{{name}}" up to date (304 Not Modified)', {
              name: sub.name ?? sub.url,
            })
          : _('Synced "{{name}}": {{count}} items', {
              name: sub.name ?? sub.url,
              count: res.imported + (res.updated ?? 0),
            }),
      );
      const [subList, ruleList] = await Promise.all([
        listRuleSubs(),
        sub.type === 3 ? listReplaceRules() : Promise.resolve(null),
        loadSourcesPage(0, false, sourceQuery, enabledOnlyFilter, sourceSubFilter),
      ]);
      setSubs(subList);
      if (ruleList) setRules(ruleList);
    } catch (err) {
      setNotice(
        err instanceof Error
          ? _('Sync failed: {{message}}', { message: err.message })
          : _('Sync failed'),
      );
    }
  };

  const handleToggleSubDefaultEnabled = async (sub: LegadoRuleSub) => {
    if (!sub.id || updatingSubId === sub.id) return;
    setUpdatingSubId(sub.id);
    setNotice(null);
    try {
      const nextDefault = !(sub.defaultEnabled ?? true);
      const saved = await upsertRuleSub({ ...sub, defaultEnabled: nextDefault });
      setSubs((prev) => prev.map((item) => (item.id === sub.id ? saved : item)));
      setNotice(_('Default enabled updated for "{{name}}"', { name: saved.name ?? saved.url }));
    } catch (err) {
      setNotice(
        err instanceof Error
          ? _('Update failed: {{message}}', { message: err.message })
          : _('Update failed'),
      );
    } finally {
      setUpdatingSubId(null);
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
        setJsonInput('');
        await loadSourcesPage(0, false, sourceQuery, enabledOnlyFilter, sourceSubFilter);
      } else if (tab === 'replace') {
        const res = await importReplaceRules(list as LegadoReplaceRule[]);
        setNotice(_('Imported {{count}} replace rules', { count: res.imported }));
        setJsonInput('');
        setRules(await listReplaceRules());
      }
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

  const handleToggleSource = async (src: LegadoSourceSummary) => {
    if (!src.sourceId) return;
    setNotice(null);
    try {
      const nextEnabled = !src.enabled;
      await patchLegadoSource(src.sourceId, { enabled: nextEnabled });
      if (enabledOnlyFilter && !nextEnabled) {
        setSources((prev) => prev.filter((item) => item.sourceId !== src.sourceId));
        setSourcesTotal((t) => Math.max(0, t - 1));
        sourcesOffsetRef.current = Math.max(0, sourcesOffsetRef.current - 1);
      } else {
        sourcesOrderDirtyRef.current = true;
        setSources((prev) =>
          prev.map((item) =>
            item.sourceId === src.sourceId ? { ...item, enabled: nextEnabled } : item,
          ),
        );
      }
    } catch (err) {
      setNotice(
        err instanceof Error
          ? _('Update failed: {{message}}', { message: err.message })
          : _('Update failed'),
      );
    }
  };

  const handleOpenEditSource = async (src: LegadoSourceSummary) => {
    setNotice(null);
    setEditModal({
      source: src,
      name: src.bookSourceName,
      group: src.bookSourceGroup ?? '',
      customOrder: src.customOrder,
      enabledExplore: src.enabledExplore,
      rawJson: null,
      loadingDetail: true,
      saving: false,
    });
    try {
      const full = await getLegadoSource(src.sourceId);
      setEditModal((prev) =>
        prev && prev.source.sourceId === src.sourceId
          ? {
              ...prev,
              name: full.bookSourceName ?? prev.name,
              group: full.bookSourceGroup ?? '',
              customOrder: full.customOrder ?? prev.customOrder,
              enabledExplore: Boolean(full.enabledExplore),
              rawJson: JSON.stringify(full, null, 2),
              loadingDetail: false,
            }
          : prev,
      );
    } catch (err) {
      setEditModal((prev) => (prev ? { ...prev, loadingDetail: false } : null));
      setNotice(err instanceof Error ? err.message : _('Failed to load sources'));
    }
  };

  const handleSaveEditSource = async () => {
    if (!editModal) return;
    setEditModal((prev) => (prev ? { ...prev, saving: true } : null));
    try {
      const saved = await patchLegadoSource(editModal.source.sourceId, {
        bookSourceName: editModal.name.trim() || editModal.source.bookSourceName,
        bookSourceGroup: editModal.group.trim(),
        customOrder: editModal.customOrder,
        enabledExplore: editModal.enabledExplore,
      });
      if (
        editModal.customOrder !== editModal.source.customOrder ||
        editModal.name.trim() !== editModal.source.bookSourceName
      ) {
        sourcesOrderDirtyRef.current = true;
      }
      setSources((prev) =>
        prev.map((item) =>
          item.sourceId === editModal.source.sourceId
            ? {
                ...item,
                bookSourceName: saved.bookSourceName ?? editModal.name,
                bookSourceGroup: saved.bookSourceGroup ?? editModal.group,
                customOrder: saved.customOrder ?? editModal.customOrder,
                enabledExplore: Boolean(saved.enabledExplore),
              }
            : item,
        ),
      );
      setEditModal(null);
    } catch (err) {
      setEditModal((prev) => (prev ? { ...prev, saving: false } : null));
      setNotice(
        err instanceof Error
          ? _('Update failed: {{message}}', { message: err.message })
          : _('Update failed'),
      );
    }
  };

  const handleTestSource = async (src: LegadoSourceSummary) => {
    if (!src.sourceId) return;
    const keyword = testQuery.trim() || '三体';
    setTestingId(src.sourceId);
    setNotice(null);
    try {
      const res = await testLegadoSource(src.sourceId, keyword);
      setTestResults((prev) => ({
        ...prev,
        [src.sourceId]: { ok: true, hits: res.hitsCount, ms: res.latencyMs },
      }));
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
      const message = err instanceof Error ? err.message : _('Test failed');
      setTestResults((prev) => ({
        ...prev,
        [src.sourceId]: { ok: false, error: message },
      }));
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

  const toggleSelectSource = (sourceId: string) => {
    setSelectedSourceIds((prev) => {
      const next = new Set(prev);
      if (next.has(sourceId)) next.delete(sourceId);
      else next.add(sourceId);
      return next;
    });
  };

  const allLoadedSelected =
    sources.length > 0 && sources.every((s) => s.sourceId && selectedSourceIds.has(s.sourceId));

  const toggleSelectAllLoaded = () => {
    if (allLoadedSelected) {
      setSelectedSourceIds(new Set());
      return;
    }
    setSelectedSourceIds(new Set(sources.map((s) => s.sourceId).filter(Boolean)));
  };

  const handleBatchToggleSources = async (nextEnabled: boolean) => {
    const targetIds = Array.from(selectedSourceIds);
    if (targetIds.length === 0 || batchBusy) return;
    setBatchBusy(true);
    setNotice(null);
    let updated = 0;
    let failed = 0;
    const succeededIds = new Set<string>();
    try {
      for (const id of targetIds) {
        try {
          await patchLegadoSource(id, { enabled: nextEnabled });
          succeededIds.add(id);
          updated += 1;
        } catch {
          failed += 1;
        }
      }
      if (succeededIds.size > 0) {
        if (enabledOnlyFilter && !nextEnabled) {
          setSources((prev) => prev.filter((item) => !succeededIds.has(item.sourceId)));
          setSourcesTotal((t) => Math.max(0, t - succeededIds.size));
          sourcesOffsetRef.current = Math.max(0, sourcesOffsetRef.current - succeededIds.size);
        } else {
          sourcesOrderDirtyRef.current = true;
          setSources((prev) =>
            prev.map((item) =>
              succeededIds.has(item.sourceId) ? { ...item, enabled: nextEnabled } : item,
            ),
          );
        }
      }
      setNotice(
        failed > 0
          ? _('Batch update finished: {{updated}} updated, {{failed}} failed', {
              updated,
              failed,
            })
          : nextEnabled
            ? _('Enabled {{count}} book sources', { count: updated })
            : _('Disabled {{count}} book sources', { count: updated }),
      );
    } finally {
      setBatchBusy(false);
    }
  };

  const handleBatchTestSources = async () => {
    const targets =
      selectedSourceIds.size > 0
        ? sources.filter((s) => s.sourceId && selectedSourceIds.has(s.sourceId))
        : sources.filter((s) => Boolean(s.sourceId));
    if (targets.length === 0 || batchBusy) return;
    const keyword = testQuery.trim() || '三体';
    batchCheckCancelRef.current = false;
    setBatchBusy(true);
    setNotice(null);
    let done = 0;
    let passed = 0;
    let failed = 0;
    setBatchCheckProgress({ done: 0, total: targets.length, passed: 0, failed: 0 });
    try {
      for (const src of targets) {
        if (batchCheckCancelRef.current) break;
        setTestingId(src.sourceId);
        try {
          const res = await testLegadoSource(src.sourceId, keyword);
          passed += 1;
          setTestResults((prev) => ({
            ...prev,
            [src.sourceId]: { ok: true, hits: res.hitsCount, ms: res.latencyMs },
          }));
          setSources((prev) =>
            prev.map((item) =>
              item.sourceId === src.sourceId ? { ...item, respondTime: res.latencyMs } : item,
            ),
          );
        } catch (err) {
          failed += 1;
          const message = err instanceof Error ? err.message : _('Test failed');
          setTestResults((prev) => ({
            ...prev,
            [src.sourceId]: { ok: false, error: message },
          }));
        }
        done += 1;
        setBatchCheckProgress({ done, total: targets.length, passed, failed });
      }
      setNotice(
        batchCheckCancelRef.current
          ? _('Batch check stopped: {{passed}} passed, {{failed}} failed ({{done}}/{{total}})', {
              passed,
              failed,
              done,
              total: targets.length,
            })
          : _('Batch check finished ("{{query}}"): {{passed}} passed, {{failed}} failed', {
              query: keyword,
              passed,
              failed,
            }),
      );
    } finally {
      setTestingId(null);
      setBatchBusy(false);
      setBatchCheckProgress(null);
    }
  };

  const handleOpenLoginUI = async (src: LegadoSourceSummary) => {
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

  const handleConfirmDeleteSource = async () => {
    if (!deleteSourceModal?.source.sourceId || deleteSourceModal.busy) return;
    const { source } = deleteSourceModal;
    setDeleteSourceModal((prev) => (prev ? { ...prev, busy: true } : null));
    setNotice(null);
    try {
      await deleteLegadoSource(source.sourceId);
      setSources((prev) => prev.filter((item) => item.sourceId !== source.sourceId));
      setSelectedSourceIds((prev) => {
        if (!prev.has(source.sourceId)) return prev;
        const next = new Set(prev);
        next.delete(source.sourceId);
        return next;
      });
      setSourcesTotal((t) => Math.max(0, t - 1));
      sourcesOffsetRef.current = Math.max(0, sourcesOffsetRef.current - 1);
      setDeleteSourceModal(null);
    } catch (err) {
      setDeleteSourceModal(null);
      setNotice(
        err instanceof Error
          ? _('Delete failed: {{message}}', { message: err.message })
          : _('Delete failed'),
      );
    }
  };

  const handleConfirmDeleteRule = async () => {
    if (!deleteRuleModal?.rule.id || deleteRuleModal.busy) return;
    const { rule } = deleteRuleModal;
    setDeleteRuleModal((prev) => (prev ? { ...prev, busy: true } : null));
    setNotice(null);
    try {
      await deleteReplaceRule(rule.id!);
      setRules((prev) => prev.filter((item) => item.id !== rule.id));
      setDeleteRuleModal(null);
    } catch (err) {
      setDeleteRuleModal(null);
      setNotice(
        err instanceof Error
          ? _('Delete failed: {{message}}', { message: err.message })
          : _('Delete failed'),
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
              ['sources', `${_('Book Sources')} (${sourcesTotal})`],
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

            <div className='bg-base-200/30 border-base-200 flex flex-wrap gap-4 rounded-xl border px-4 py-2.5 text-xs'>
              <label className='flex cursor-pointer items-center gap-2'>
                <input
                  type='checkbox'
                  className='checkbox checkbox-xs'
                  checked={cleanupOnDelete}
                  onChange={(e) => setCleanupOnDelete(e.target.checked)}
                />
                <span>{_('Also delete disabled orphan sources when deleting a subscription')}</span>
              </label>
              <label className='flex cursor-pointer items-center gap-2'>
                <input
                  type='checkbox'
                  className='checkbox checkbox-xs'
                  checked={pruneOnSync}
                  onChange={(e) => setPruneOnSync(e.target.checked)}
                />
                <span>{_('Prune removed disabled sources when syncing')}</span>
              </label>
            </div>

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
                      {sub.type !== 1 && sub.type !== 3 && sub.id && (
                        <button
                          type='button'
                          disabled={updatingSubId === sub.id}
                          onClick={() => void handleToggleSubDefaultEnabled(sub)}
                          title={_('Toggle default enabled state for newly imported sources')}
                          className={clsx(
                            'badge badge-xs cursor-pointer transition-opacity hover:opacity-80',
                            sub.defaultEnabled === false ? 'badge-ghost' : 'badge-secondary',
                          )}
                        >
                          {sub.defaultEnabled === false
                            ? _('New sources disabled')
                            : _('New sources enabled')}
                        </button>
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
                        onClick={() => void handleRequestDeleteSub(sub)}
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
                    onChange={(e) => setSourceQuery(e.target.value)}
                    placeholder={_('Search source name, group, or URL…')}
                    className='input input-sm input-bordered min-w-[200px] flex-1'
                  />
                  <select
                    value={sourceSubFilter}
                    onChange={(e) => setSourceSubFilter(e.target.value)}
                    aria-label={_('Subscriptions')}
                    className='select select-sm select-bordered max-w-48'
                  >
                    <option value=''>{_('All subscriptions')}</option>
                    <option value='__manual__'>{_('Manual / standalone')}</option>
                    {subs
                      .filter((s) => Boolean(s.id))
                      .map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.name || s.url}
                        </option>
                      ))}
                  </select>
                  <label className='flex cursor-pointer items-center gap-1.5 text-xs'>
                    <input
                      type='checkbox'
                      className='checkbox checkbox-xs'
                      checked={enabledOnlyFilter}
                      onChange={(e) => setEnabledOnlyFilter(e.target.checked)}
                    />
                    <span>{_('Enabled only')}</span>
                  </label>
                </div>
                <div className='bg-base-200/30 border-base-200 flex flex-wrap items-center justify-between gap-2 rounded-xl border px-3 py-2 text-xs'>
                  <div className='flex flex-wrap items-center gap-2'>
                    <label className='flex cursor-pointer items-center gap-1.5'>
                      <input
                        type='checkbox'
                        className='checkbox checkbox-xs'
                        checked={allLoadedSelected}
                        onChange={toggleSelectAllLoaded}
                        aria-label={_('Select all loaded sources')}
                      />
                      <span>
                        {selectedSourceIds.size > 0
                          ? _('{{count}} selected', { count: selectedSourceIds.size })
                          : _('Select All')}
                      </span>
                    </label>
                    {selectedSourceIds.size > 0 && (
                      <>
                        <button
                          type='button'
                          disabled={batchBusy}
                          className='btn btn-outline btn-xs'
                          onClick={() => void handleBatchToggleSources(true)}
                        >
                          {_('Enable selected')}
                        </button>
                        <button
                          type='button'
                          disabled={batchBusy}
                          className='btn btn-outline btn-xs'
                          onClick={() => void handleBatchToggleSources(false)}
                        >
                          {_('Disable selected')}
                        </button>
                      </>
                    )}
                  </div>
                  <div className='flex flex-wrap items-center gap-1.5'>
                    <input
                      type='text'
                      value={testQuery}
                      onChange={(e) => setTestQuery(e.target.value)}
                      placeholder={_('Test keyword…')}
                      aria-label={_('Test keyword')}
                      className='input input-xs input-bordered w-28'
                    />
                    <button
                      type='button'
                      disabled={batchBusy || sources.length === 0}
                      className='btn btn-ghost btn-xs bg-base-100/80 gap-1'
                      onClick={() => void handleBatchTestSources()}
                    >
                      <RiFlaskLine className='h-3.5 w-3.5' />
                      {batchCheckProgress
                        ? `${batchCheckProgress.done}/${batchCheckProgress.total}`
                        : selectedSourceIds.size > 0
                          ? _('Check selected')
                          : _('Check loaded')}
                    </button>
                    {batchCheckProgress && (
                      <button
                        type='button'
                        className='btn btn-ghost btn-xs text-error'
                        onClick={() => {
                          batchCheckCancelRef.current = true;
                        }}
                      >
                        {_('Stop')}
                      </button>
                    )}
                  </div>
                </div>
                <div className='divide-base-200 border-base-200 divide-y rounded-xl border'>
                  {sources.length === 0 && !loading && (
                    <div className='text-base-content/50 p-6 text-center text-sm'>
                      {_('No book sources yet')}
                    </div>
                  )}
                  {sources.map((src) => {
                    const checkResult = src.sourceId ? testResults[src.sourceId] : undefined;
                    return (
                      <div
                        key={src.sourceId || src.bookSourceUrl}
                        className='flex items-center justify-between gap-3 p-3.5'
                      >
                        {src.sourceId && (
                          <input
                            type='checkbox'
                            className='checkbox checkbox-xs shrink-0'
                            checked={selectedSourceIds.has(src.sourceId)}
                            onChange={() => toggleSelectSource(src.sourceId)}
                            aria-label={_('Select {{name}}', { name: src.bookSourceName ?? '' })}
                          />
                        )}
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
                            {checkResult &&
                              (checkResult.ok ? (
                                <span className='badge badge-xs badge-success badge-outline'>
                                  {_('{{hits}} hits', { hits: checkResult.hits ?? 0 })}
                                </span>
                              ) : (
                                <span
                                  className='badge badge-xs badge-error badge-outline max-w-44 truncate'
                                  title={checkResult.error}
                                >
                                  {checkResult.error || _('Failed')}
                                </span>
                              ))}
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
                          <button
                            type='button'
                            className='btn btn-ghost btn-xs'
                            onClick={() => void handleOpenEditSource(src)}
                            title={_('Inspect / edit source')}
                            aria-label={_('Inspect / edit source')}
                          >
                            <RiSettings3Line className='h-3.5 w-3.5' />
                          </button>
                          {src.hasLoginUi && (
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
                              onClick={() => setDeleteSourceModal({ source: src, busy: false })}
                              aria-label={_('Delete source')}
                            >
                              <RiDeleteBinLine className='h-3.5 w-3.5' />
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
                {sources.length < sourcesTotal && (
                  <div className='flex justify-center pt-1'>
                    <button
                      type='button'
                      disabled={loadingMoreSources}
                      className='btn btn-outline btn-xs'
                      onClick={() =>
                        void loadSourcesPage(
                          sourcesOffsetRef.current,
                          true,
                          sourceQuery,
                          enabledOnlyFilter,
                          sourceSubFilter,
                        )
                      }
                    >
                      {_('Load more ({{remaining}} remaining)', {
                        remaining: sourcesTotal - sources.length,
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
                        onClick={() => setDeleteRuleModal({ rule: r, busy: false })}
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

      {editModal && (
        <div
          className='fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4'
          onClick={() => setEditModal(null)}
        >
          <div
            role='dialog'
            aria-modal='true'
            className='bg-base-100 border-base-200 max-h-[88vh] w-full max-w-lg overflow-y-auto rounded-2xl border p-5 shadow-xl'
            onClick={(e) => e.stopPropagation()}
          >
            <div className='mb-3 flex items-center justify-between'>
              <h2 className='text-base font-semibold'>
                {_('Source Details · {{name}}', { name: editModal.source.bookSourceName })}
              </h2>
              <button
                type='button'
                className='btn btn-ghost btn-sm btn-circle'
                onClick={() => setEditModal(null)}
                aria-label={_('Close')}
              >
                <RiCloseLine className='h-5 w-5' />
              </button>
            </div>
            <div className='space-y-3 text-xs'>
              <label className='block space-y-1'>
                <span>{_('Source Name')}</span>
                <input
                  type='text'
                  value={editModal.name}
                  onChange={(e) =>
                    setEditModal((prev) => (prev ? { ...prev, name: e.target.value } : null))
                  }
                  className='input input-sm input-bordered w-full'
                />
              </label>
              <div className='grid grid-cols-2 gap-2'>
                <label className='block space-y-1'>
                  <span>{_('Group')}</span>
                  <input
                    type='text'
                    value={editModal.group}
                    onChange={(e) =>
                      setEditModal((prev) => (prev ? { ...prev, group: e.target.value } : null))
                    }
                    className='input input-sm input-bordered w-full'
                  />
                </label>
                <label className='block space-y-1'>
                  <span>{_('Order')}</span>
                  <input
                    type='number'
                    value={editModal.customOrder}
                    onChange={(e) =>
                      setEditModal((prev) =>
                        prev
                          ? { ...prev, customOrder: Number.parseInt(e.target.value, 10) || 0 }
                          : null,
                      )
                    }
                    className='input input-sm input-bordered w-full'
                  />
                </label>
              </div>
              <label className='flex cursor-pointer items-center gap-2'>
                <input
                  type='checkbox'
                  className='checkbox checkbox-xs'
                  checked={editModal.enabledExplore}
                  onChange={(e) =>
                    setEditModal((prev) =>
                      prev ? { ...prev, enabledExplore: e.target.checked } : null,
                    )
                  }
                />
                <span>{_('Enable explore discovery')}</span>
              </label>
              <div className='space-y-1'>
                <div className='text-base-content/60'>{_('Raw BookSource JSON (read-only)')}</div>
                {editModal.loadingDetail ? (
                  <div className='bg-base-200/40 rounded-lg p-3 text-center'>
                    <span className='loading loading-spinner loading-xs mr-1.5' />
                    {_('Loading…')}
                  </div>
                ) : (
                  <textarea
                    readOnly
                    rows={8}
                    value={editModal.rawJson ?? ''}
                    className='textarea textarea-bordered w-full font-mono text-[11px]'
                  />
                )}
              </div>
            </div>
            <div className='mt-4 flex justify-end gap-2'>
              <button
                type='button'
                className='btn btn-ghost btn-sm'
                onClick={() => setEditModal(null)}
              >
                {_('Close')}
              </button>
              <button
                type='button'
                disabled={editModal.saving}
                className='btn btn-primary btn-sm'
                onClick={() => void handleSaveEditSource()}
              >
                {editModal.saving ? _('Saving…') : _('Save changes')}
              </button>
            </div>
          </div>
        </div>
      )}

      {deleteSourceModal && (
        <div
          className='fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4'
          onClick={() => !deleteSourceModal.busy && setDeleteSourceModal(null)}
        >
          <div
            role='dialog'
            aria-modal='true'
            className='bg-base-100 border-base-200 w-full max-w-md rounded-2xl border p-5 shadow-xl'
            onClick={(e) => e.stopPropagation()}
          >
            <h2 className='text-base font-semibold'>{_('Delete Book Source?')}</h2>
            <p className='text-base-content/80 mt-2 text-xs leading-relaxed'>
              {_('Delete book source "{{name}}"? This action cannot be undone.', {
                name:
                  deleteSourceModal.source.bookSourceName || deleteSourceModal.source.bookSourceUrl,
              })}
            </p>
            <div className='mt-4 flex justify-end gap-2'>
              <button
                type='button'
                disabled={deleteSourceModal.busy}
                className='btn btn-ghost btn-sm'
                onClick={() => setDeleteSourceModal(null)}
              >
                {_('Cancel')}
              </button>
              <button
                type='button'
                disabled={deleteSourceModal.busy}
                className='btn btn-error btn-sm'
                onClick={() => void handleConfirmDeleteSource()}
              >
                {deleteSourceModal.busy ? _('Deleting…') : _('Confirm Delete')}
              </button>
            </div>
          </div>
        </div>
      )}

      {deleteRuleModal && (
        <div
          className='fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4'
          onClick={() => !deleteRuleModal.busy && setDeleteRuleModal(null)}
        >
          <div
            role='dialog'
            aria-modal='true'
            className='bg-base-100 border-base-200 w-full max-w-md rounded-2xl border p-5 shadow-xl'
            onClick={(e) => e.stopPropagation()}
          >
            <h2 className='text-base font-semibold'>{_('Delete Replace Rule?')}</h2>
            <p className='text-base-content/80 mt-2 text-xs leading-relaxed'>
              {_('Delete replace rule "{{name}}"? This action cannot be undone.', {
                name: deleteRuleModal.rule.name || deleteRuleModal.rule.pattern,
              })}
            </p>
            <div className='mt-4 flex justify-end gap-2'>
              <button
                type='button'
                disabled={deleteRuleModal.busy}
                className='btn btn-ghost btn-sm'
                onClick={() => setDeleteRuleModal(null)}
              >
                {_('Cancel')}
              </button>
              <button
                type='button'
                disabled={deleteRuleModal.busy}
                className='btn btn-error btn-sm'
                onClick={() => void handleConfirmDeleteRule()}
              >
                {deleteRuleModal.busy ? _('Deleting…') : _('Confirm Delete')}
              </button>
            </div>
          </div>
        </div>
      )}

      {deleteSubModal && (
        <div
          className='fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4'
          onClick={() => !deleteSubModal.busy && setDeleteSubModal(null)}
        >
          <div
            role='dialog'
            aria-modal='true'
            className='bg-base-100 border-base-200 w-full max-w-md rounded-2xl border p-5 shadow-xl'
            onClick={(e) => e.stopPropagation()}
          >
            <h2 className='text-base font-semibold'>{_('Delete Subscription?')}</h2>
            <p className='text-base-content/80 mt-2 text-xs leading-relaxed'>
              {deleteSubModal.deleteCount === null ? (
                <>
                  <span className='loading loading-spinner loading-xs mr-1.5 align-middle' />
                  {_('Loading…')}
                </>
              ) : deleteSubModal.cleanupSources ? (
                _(
                  'Delete subscription "{{name}}"? Up to {{count}} disabled sources owned by this subscription may be removed.',
                  {
                    name: deleteSubModal.sub.name ?? deleteSubModal.sub.url,
                    count: deleteSubModal.deleteCount,
                  },
                )
              ) : (
                _('Delete subscription "{{name}}"? Existing sources will be kept and detached.', {
                  name: deleteSubModal.sub.name ?? deleteSubModal.sub.url,
                })
              )}
            </p>
            <div className='mt-4 flex justify-end gap-2'>
              <button
                type='button'
                disabled={deleteSubModal.busy}
                className='btn btn-ghost btn-sm'
                onClick={() => setDeleteSubModal(null)}
              >
                {_('Cancel')}
              </button>
              <button
                type='button'
                disabled={deleteSubModal.busy || deleteSubModal.deleteCount === null}
                className='btn btn-error btn-sm'
                onClick={() => void handleConfirmDeleteSub()}
              >
                {deleteSubModal.busy ? _('Deleting…') : _('Confirm Delete')}
              </button>
            </div>
          </div>
        </div>
      )}

      {loginModal && (
        <div
          className='fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4'
          onClick={() => setLoginModal(null)}
        >
          <div
            role='dialog'
            aria-modal='true'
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
