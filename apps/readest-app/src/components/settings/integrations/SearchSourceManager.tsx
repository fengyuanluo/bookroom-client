'use client';

import clsx from 'clsx';
import React, { useEffect, useMemo, useState } from 'react';
import {
  MdAdd,
  MdArrowDownward,
  MdArrowUpward,
  MdDeleteOutline,
  MdDownload,
  MdEdit,
  MdNetworkCheck,
  MdTune,
  MdUpload,
} from 'react-icons/md';
import { useEnv } from '@/context/EnvContext';
import { useTranslation } from '@/hooks/useTranslation';
import {
  testExternalSourceConnection,
  type ExternalConnectionTestResult,
} from '@/services/bookroom/externalClient';
import type { RecommendedSearchSource } from '@/services/bookroom/api';
import {
  POPULAR_CATALOG_DEFINITIONS,
  POPULAR_CATALOG_SUB_SOURCES,
} from '@/services/opds/popularCatalogs';
import { getSession, normalizeServerUrl } from '@/services/bookroom/session';
import { isTauriAppPlatform } from '@/services/environment';
import {
  computeSearchSourceContentId,
  normalizeSearchSourceUrl,
} from '@/services/sync/adapters/searchSource';
import { isCredentialsSyncEnabled } from '@/services/sync/syncCategories';
import { ensurePassphraseUnlocked } from '@/services/sync/passphraseGate';
import { cryptoSession } from '@/libs/crypto/session';
import { isSyncError } from '@/libs/errors';
import {
  resolveSearchSourceAuthMode,
  useSearchSourceStore,
} from '@/store/searchSourceStore';
import { useSettingsStore } from '@/store/settingsStore';
import type { SearchSource, SearchSourceAuthMode } from '@/types/searchSource';
import { eventDispatcher } from '@/utils/event';
import { allowsSelfSignedCert } from '@/utils/tls';
import SubPageHeader from '../SubPageHeader';
import SelfSignedCertSwitch from './SelfSignedCertSwitch';
import SubSourcePickerModal from './SubSourcePickerModal';
import { BoxedList, SettingsSwitchRow, Tips } from '../primitives';

interface SearchSourceManagerProps {
  onBack: () => void;
}

interface SourceFormState {
  id?: string;
  name: string;
  url: string;
  group: string;
  authMode: SearchSourceAuthMode;
  apiToken: string;
  recommendedId: string;
  username: string;
  password: string;
  allowSelfSignedCert: boolean;
  viaProxy: boolean;
}

const EMPTY_FORM: SourceFormState = {
  name: '',
  url: '',
  group: '',
  authMode: 'public',
  apiToken: '',
  recommendedId: '',
  username: '',
  password: '',
  allowSelfSignedCert: true,
  viaProxy: false,
};

const VALID_AUTH_MODES = new Set<SearchSourceAuthMode>([
  'public',
  'token',
  'account',
  'delegated',
]);

export function buildSearchSourceInput(
  form: SourceFormState,
  normalizedUrl: string,
  existing?: SearchSource,
): Omit<SearchSource, 'id'> {
  const authMode = form.authMode;
  const username = authMode === 'account' ? form.username.trim() || undefined : undefined;
  const password =
    authMode === 'account'
      ? form.password || (existing?.password && form.username.trim() ? existing.password : undefined)
      : undefined;
  const apiToken =
    authMode === 'token'
      ? form.apiToken.trim() || (existing?.apiToken ? existing.apiToken : undefined)
      : undefined;
  const recommendedId =
    authMode === 'delegated' ? form.recommendedId.trim() || existing?.recommendedId || undefined : undefined;

  return {
    name: form.name.trim(),
    url: normalizedUrl,
    group: form.group.trim() || undefined,
    enabled: existing?.enabled ?? true,
    anonymous: authMode === 'public',
    authMode,
    username,
    password,
    apiToken,
    recommendedId,
    allowSelfSignedCert: form.allowSelfSignedCert,
    viaProxy: form.viaProxy,
  };
}

export interface ImportPreviewItem {
  status: 'new' | 'update' | 'existing' | 'invalid';
  rawName: string;
  rawUrl: string;
  normalizedUrl?: string;
  contentId?: string;
  source?: Omit<SearchSource, 'id'>;
  explicitAnonymous?: boolean;
  error?: string;
}

export function buildSearchSourceImportPreview(
  jsonText: string,
  existingSources: SearchSource[],
): { items: ImportPreviewItem[]; parseError?: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    return { items: [], parseError: 'Invalid JSON format' };
  }

  const list = Array.isArray(parsed)
    ? parsed
    : parsed &&
        typeof parsed === 'object' &&
        Array.isArray((parsed as { sources?: unknown }).sources)
      ? (parsed as { sources: unknown[] }).sources
      : null;

  if (!list) {
    return { items: [], parseError: 'JSON must be an array of search sources' };
  }

  const existingByContentId = new Map<string, SearchSource>();
  for (const s of existingSources) {
    if (s.deletedAt) continue;
    const cid = s.contentId ?? computeSearchSourceContentId(s.url);
    existingByContentId.set(cid, s);
  }

  const items: ImportPreviewItem[] = [];
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') {
      items.push({ status: 'invalid', rawName: '', rawUrl: '', error: 'Invalid entry' });
      continue;
    }
    const rec = raw as Record<string, unknown>;
    const rawName = typeof rec['name'] === 'string' ? rec['name'].trim() : '';
    const rawUrl = typeof rec['url'] === 'string' ? rec['url'].trim() : '';

    if (!rawName || !rawUrl) {
      items.push({
        status: 'invalid',
        rawName: rawName || '?',
        rawUrl: rawUrl || '?',
        error: 'Name and URL are required',
      });
      continue;
    }

    let normalizedUrl: string;
    try {
      normalizedUrl = normalizeServerUrl(rawUrl);
    } catch {
      items.push({
        status: 'invalid',
        rawName,
        rawUrl,
        error: 'Invalid server URL',
      });
      continue;
    }

    const contentId = computeSearchSourceContentId(normalizedUrl);
    const username =
      typeof rec['username'] === 'string' && rec['username'].trim()
        ? rec['username'].trim()
        : undefined;
    const password =
      typeof rec['password'] === 'string' && rec['password'].length > 0
        ? rec['password']
        : undefined;
    const apiToken =
      typeof rec['apiToken'] === 'string' && rec['apiToken'].trim()
        ? rec['apiToken'].trim()
        : undefined;
    const recommendedId =
      typeof rec['recommendedId'] === 'string' && rec['recommendedId'].trim()
        ? rec['recommendedId'].trim()
        : undefined;
    const rawAuthMode =
      typeof rec['authMode'] === 'string' && VALID_AUTH_MODES.has(rec['authMode'] as SearchSourceAuthMode)
        ? (rec['authMode'] as SearchSourceAuthMode)
        : undefined;
    const group =
      typeof rec['group'] === 'string' && rec['group'].trim() ? rec['group'].trim() : undefined;
    const enabled = typeof rec['enabled'] === 'boolean' ? rec['enabled'] : true;
    const allowSelfSignedCert =
      typeof rec['allowSelfSignedCert'] === 'boolean' ? rec['allowSelfSignedCert'] : true;
    const viaProxy = typeof rec['viaProxy'] === 'boolean' ? rec['viaProxy'] : undefined;
    const hasExplicitAnonymous = typeof rec['anonymous'] === 'boolean';
    const anonymous =
      rawAuthMode !== undefined
        ? rawAuthMode === 'public'
        : hasExplicitAnonymous
          ? (rec['anonymous'] as boolean)
          : !username && !password && !apiToken && !recommendedId;
    const rawSubSources = Array.isArray(rec['selectedSubSources'])
      ? rec['selectedSubSources']
          .filter((v): v is string => typeof v === 'string')
          .map((v) => v.trim())
          .filter(Boolean)
      : [];
    const selectedSubSources = rawSubSources.length > 0 ? [...new Set(rawSubSources)] : undefined;

    const existing = existingByContentId.get(contentId);
    let status: ImportPreviewItem['status'] = 'new';
    if (existing) {
      const sameSubSources =
        JSON.stringify(existing.selectedSubSources ?? []) ===
        JSON.stringify(selectedSubSources ?? []);
      const effectiveAnonymous = hasExplicitAnonymous ? anonymous : existing.anonymous;
      const sameFields =
        existing.name === rawName &&
        (existing.group ?? undefined) === group &&
        existing.enabled === enabled &&
        existing.anonymous === effectiveAnonymous &&
        (rawAuthMode === undefined || existing.authMode === rawAuthMode) &&
        (recommendedId === undefined || existing.recommendedId === recommendedId) &&
        Boolean(existing.viaProxy) === Boolean(viaProxy) &&
        sameSubSources &&
        (username === undefined || existing.username === username) &&
        (password === undefined || existing.password === password) &&
        (apiToken === undefined || existing.apiToken === apiToken);
      status = sameFields ? 'existing' : 'update';
    }

    items.push({
      status,
      rawName,
      rawUrl,
      normalizedUrl,
      contentId,
      explicitAnonymous: hasExplicitAnonymous || rawAuthMode !== undefined,
      source: {
        contentId,
        name: rawName,
        url: normalizedUrl,
        group,
        enabled,
        anonymous,
        ...(rawAuthMode ? { authMode: rawAuthMode } : {}),
        ...(recommendedId ? { recommendedId } : {}),
        ...(apiToken ? { apiToken } : {}),
        allowSelfSignedCert,
        ...(viaProxy !== undefined ? { viaProxy } : {}),
        ...(selectedSubSources ? { selectedSubSources } : {}),
        username,
        password,
      },
    });
  }

  return { items };
}

export function applySearchSourceImportItems(items: ImportPreviewItem[]): number {
  const { findByContentId, addSource, updateSource } = useSearchSourceStore.getState();
  let importedCount = 0;
  for (const item of items) {
    if (item.status === 'invalid' || item.status === 'existing' || !item.source) continue;
    const normalizedUrl = normalizeSearchSourceUrl(item.source.url) || item.source.url;
    const existing = item.contentId ? findByContentId(item.contentId) : undefined;
    if (item.status === 'update' && existing && !existing.deletedAt) {
      const switchedToAnonymous = Boolean(item.explicitAnonymous && item.source.anonymous);
      const subSourcesTouched =
        item.source.selectedSubSources !== undefined || existing.selectedSubSources !== undefined;
      updateSource(existing.id, {
        name: item.source.name,
        url: normalizedUrl,
        group: item.source.group,
        enabled: item.source.enabled,
        ...(item.source.authMode ? { authMode: item.source.authMode } : {}),
        ...(item.source.recommendedId !== undefined
          ? { recommendedId: item.source.recommendedId }
          : {}),
        anonymous: switchedToAnonymous
          ? true
          : item.explicitAnonymous
            ? item.source.anonymous
            : existing.anonymous,
        allowSelfSignedCert: item.source.allowSelfSignedCert,
        viaProxy: item.source.viaProxy,
        ...(subSourcesTouched ? { selectedSubSources: item.source.selectedSubSources } : {}),
        username: switchedToAnonymous ? '' : (item.source.username ?? existing.username),
        password: switchedToAnonymous ? '' : (item.source.password ?? existing.password),
        apiToken: switchedToAnonymous ? '' : (item.source.apiToken ?? existing.apiToken),
        sortOrder: existing.sortOrder,
      });
    } else {
      addSource({
        ...item.source,
        url: normalizedUrl,
      });
    }
    importedCount += 1;
  }
  return importedCount;
}

export function exportSearchSourcesToJson(
  sources: SearchSource[],
  includeCredentials: boolean,
): string {
  const clean = sources
    .filter((s) => !s.deletedAt)
    .map((s) => {
      const entry: Record<string, unknown> = {
        name: s.name,
        url: s.url,
        enabled: s.enabled,
        anonymous: s.anonymous,
        allowSelfSignedCert: s.allowSelfSignedCert ?? true,
      };
      if (s.authMode) entry['authMode'] = s.authMode;
      if (s.recommendedId) entry['recommendedId'] = s.recommendedId;
      if (s.group) entry['group'] = s.group;
      if (s.viaProxy) entry['viaProxy'] = true;
      if (s.selectedSubSources && s.selectedSubSources.length > 0) {
        entry['selectedSubSources'] = s.selectedSubSources;
      }
      if (includeCredentials) {
        if (s.username) entry['username'] = s.username;
        if (s.password) entry['password'] = s.password;
        if (s.apiToken) entry['apiToken'] = s.apiToken;
      }
      return entry;
    });
  return JSON.stringify(clean, null, 2);
}

const SearchSourceManager: React.FC<SearchSourceManagerProps> = ({ onBack }) => {
  const _ = useTranslation();
  const { envConfig, appService } = useEnv();
  const { settings, setSettings, saveSettings } = useSettingsStore();
  const sourcesState = useSearchSourceStore((s) => s.sources);
  const recommendations = useSearchSourceStore((s) => s.recommendations);
  const addSource = useSearchSourceStore((s) => s.addSource);
  const updateSource = useSearchSourceStore((s) => s.updateSource);
  const removeSource = useSearchSourceStore((s) => s.removeSource);
  const reorderSources = useSearchSourceStore((s) => s.reorderSources);
  const mountRecommendedSources = useSearchSourceStore((s) => s.mountRecommendedSources);
  const syncRecommendedSearchSources = useSearchSourceStore((s) => s.syncRecommendedSearchSources);
  const loadSearchSources = useSearchSourceStore((s) => s.loadSearchSources);
  const saveSearchSources = useSearchSourceStore((s) => s.saveSearchSources);

  useEffect(() => {
    void loadSearchSources(envConfig);
    if (getSession()) {
      void syncRecommendedSearchSources(envConfig, { force: true });
    }
  }, [envConfig, loadSearchSources, syncRecommendedSearchSources]);

  const sources = useMemo(
    () =>
      sourcesState
        .filter((s) => !s.deletedAt)
        .sort((a, b) => {
          if (a.sortOrder === undefined && b.sortOrder === undefined) {
            return (b.addedAt || 0) - (a.addedAt || 0);
          }
          if (a.sortOrder === undefined) return -1;
          if (b.sortOrder === undefined) return 1;
          return a.sortOrder - b.sortOrder;
        }),
    [sourcesState],
  );

  const [editingForm, setEditingForm] = useState<SourceFormState | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [savingForm, setSavingForm] = useState(false);
  const [testResults, setTestResults] = useState<Record<string, ExternalConnectionTestResult>>({});
  const [testingIds, setTestingIds] = useState<Record<string, boolean>>({});
  const [showImportPanel, setShowImportPanel] = useState(false);
  const [importText, setImportText] = useState('');
  const [includeCredsExport, setIncludeCredsExport] = useState(false);
  const [subSourcePickerTarget, setSubSourcePickerTarget] = useState<
    { kind: 'external'; source: SearchSource } | { kind: 'popular' } | null
  >(null);

  const popularCatalogSearchEnabled = settings.popularCatalogSearchEnabled !== false;
  const selectedPopularCatalogIds = settings.selectedPopularCatalogIds;
  const popularCatalogTotal = POPULAR_CATALOG_DEFINITIONS.length;
  const popularCatalogSelectedCount =
    selectedPopularCatalogIds && selectedPopularCatalogIds.length > 0
      ? selectedPopularCatalogIds.length
      : popularCatalogTotal;

  const credentialsSyncOn = isCredentialsSyncEnabled();
  const hasEnteredCredentials = Boolean(
    editingForm &&
      editingForm.authMode === 'account' &&
      (editingForm.username.trim() || editingForm.password),
  );

  const importPreview = useMemo(
    () => (importText.trim() ? buildSearchSourceImportPreview(importText, sources) : null),
    [importText, sources],
  );

  const handleEnableCredentialsSync = async () => {
    const updated = {
      ...settings,
      syncCategories: {
        ...settings.syncCategories,
        credentials: true,
      },
    };
    setSettings(updated);
    await saveSettings(envConfig, updated);
    eventDispatcher.dispatch('toast', {
      type: 'success',
      timeout: 2500,
      message: _('Credential sync enabled'),
    });
  };

  const handleToggleEnabled = async (source: SearchSource) => {
    updateSource(source.id, { enabled: !source.enabled });
    await saveSearchSources(envConfig);
  };

  const handleTogglePopularCatalogSearch = async () => {
    const updated = {
      ...settings,
      popularCatalogSearchEnabled: !popularCatalogSearchEnabled,
    };
    setSettings(updated);
    await saveSettings(envConfig, updated);
  };

  const handleSaveSelectedSubSources = async (nextSelectedIds: string[] | undefined) => {
    if (!subSourcePickerTarget) return;
    if (subSourcePickerTarget.kind === 'popular') {
      const updated = {
        ...settings,
        selectedPopularCatalogIds:
          nextSelectedIds && nextSelectedIds.length > 0 ? nextSelectedIds : [],
      };
      setSettings(updated);
      await saveSettings(envConfig, updated);
      return;
    }
    updateSource(subSourcePickerTarget.source.id, { selectedSubSources: nextSelectedIds });
    await saveSearchSources(envConfig);
  };

  const handleMove = async (index: number, delta: -1 | 1) => {
    const targetIdx = index + delta;
    if (targetIdx < 0 || targetIdx >= sources.length) return;
    const ids = sources.map((s) => s.id);
    const [moved] = ids.splice(index, 1);
    ids.splice(targetIdx, 0, moved!);
    reorderSources(ids);
    await saveSearchSources(envConfig);
  };

  const handleDelete = async (source: SearchSource) => {
    removeSource(source.id);
    await saveSearchSources(envConfig);
  };

  const handleTestConnection = async (source: SearchSource) => {
    setTestingIds((prev) => ({ ...prev, [source.id]: true }));
    try {
      const result = await testExternalSourceConnection(source);
      setTestResults((prev) => ({ ...prev, [source.id]: result }));
    } finally {
      setTestingIds((prev) => ({ ...prev, [source.id]: false }));
    }
  };

  const openAddForm = () => {
    setFormError(null);
    setEditingForm({ ...EMPTY_FORM });
  };

  const openEditForm = (source: SearchSource) => {
    setFormError(null);
    setEditingForm({
      id: source.id,
      name: source.name,
      url: source.url,
      group: source.group ?? '',
      authMode: resolveSearchSourceAuthMode(source),
      apiToken: source.apiToken ?? '',
      recommendedId: source.recommendedId ?? '',
      username: source.username ?? '',
      password: source.password ?? '',
      allowSelfSignedCert: allowsSelfSignedCert(source),
      viaProxy: Boolean(source.viaProxy),
    });
  };

  const handleMountRecommended = async (rec: RecommendedSearchSource) => {
    const added = mountRecommendedSources([rec], {
      includeOptional: true,
      respectDeleted: false,
    });
    if (added.length > 0) {
      await saveSearchSources(envConfig);
      eventDispatcher.dispatch('toast', {
        type: 'success',
        timeout: 2500,
        message: _('Mounted {{name}}', { name: rec.name }),
      });
    }
  };

  const handleSaveForm = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingForm) return;
    const name = editingForm.name.trim();
    const rawUrl = editingForm.url.trim();
    if (!name || !rawUrl) {
      setFormError(_('Name and URL are required'));
      return;
    }

    let normalizedUrl: string;
    try {
      normalizedUrl = normalizeServerUrl(rawUrl);
    } catch {
      setFormError(_('Invalid server URL'));
      return;
    }

    const existing = editingForm.id ? sources.find((s) => s.id === editingForm.id) : undefined;
    const username = editingForm.username.trim();
    const password = editingForm.password;
    const apiToken = editingForm.apiToken.trim();
    if (editingForm.authMode === 'token' && !apiToken && !existing?.apiToken) {
      setFormError(_('Access token is required'));
      return;
    }
    if (editingForm.authMode === 'account' && !username && !password && !existing?.password) {
      setFormError(_('Username or password is required'));
      return;
    }

    const hasCreds = Boolean(
      editingForm.authMode === 'account' && (username || password),
    );

    if (hasCreds && credentialsSyncOn && !cryptoSession.isUnlocked()) {
      try {
        await ensurePassphraseUnlocked({ auto: false });
      } catch (err) {
        if (!isSyncError(err) || err.code !== 'NO_PASSPHRASE') {
          setFormError(err instanceof Error ? err.message : _('Failed to unlock sync passphrase'));
          return;
        }
      }
    }

    setSavingForm(true);
    setFormError(null);
    try {
      const built = buildSearchSourceInput(editingForm, normalizedUrl, existing);
      if (editingForm.id) {
        updateSource(editingForm.id, {
          name: built.name,
          url: built.url,
          group: built.group,
          anonymous: built.anonymous,
          authMode: built.authMode,
          username: built.authMode === 'account' ? username || '' : '',
          password:
            built.authMode === 'account'
              ? password || (existing?.password && !username ? '' : undefined)
              : '',
          apiToken: built.authMode === 'token' ? apiToken || '' : '',
          recommendedId: built.authMode === 'delegated' ? built.recommendedId ?? '' : '',
          allowSelfSignedCert: built.allowSelfSignedCert,
          viaProxy: built.viaProxy,
        });
      } else {
        addSource(built);
      }
      await saveSearchSources(envConfig);
      setEditingForm(null);
    } finally {
      setSavingForm(false);
    }
  };

  const handleExport = async () => {
    const json = exportSearchSourcesToJson(sources, includeCredsExport);
    if (appService) {
      const saved = await appService.saveFile('search-sources.json', json, {
        mimeType: 'application/json',
      });
      if (saved) {
        eventDispatcher.dispatch('toast', {
          type: 'success',
          timeout: 2500,
          message: _('Exported {{count}} search source(s)', { count: sources.length }),
        });
      }
    } else if (typeof navigator !== 'undefined' && navigator.clipboard) {
      await navigator.clipboard.writeText(json);
      eventDispatcher.dispatch('toast', {
        type: 'success',
        timeout: 2500,
        message: _('Copied search sources JSON to clipboard'),
      });
    }
  };

  const handleConfirmImport = async () => {
    if (!importPreview || importPreview.parseError) return;
    const importedCount = applySearchSourceImportItems(importPreview.items);
    await saveSearchSources(envConfig);
    setShowImportPanel(false);
    setImportText('');
    eventDispatcher.dispatch('toast', {
      type: 'success',
      timeout: 2500,
      message: _('Imported {{count}} search source(s)', { count: importedCount }),
    });
  };

  return (
    <div className='my-4 w-full space-y-4'>
      <SubPageHeader
        parentLabel={_('Integrations')}
        currentLabel={_('Search Sources')}
        description={_(
          'Add external BookRoom-compatible servers or aggregators for unified multi-source search.',
        )}
        onBack={onBack}
        rightSlot={
          <button
            type='button'
            onClick={openAddForm}
            className='btn btn-primary btn-xs h-8 min-h-8 gap-1 rounded-lg px-2.5 text-xs'
          >
            <MdAdd className='h-4 w-4' aria-hidden='true' />
            <span>{_('Add Source')}</span>
          </button>
        }
      />

      {editingForm && (
        <form
          onSubmit={(e) => void handleSaveForm(e)}
          className='card eink-bordered border-base-300 bg-base-100 mx-4 space-y-3 border p-4'
        >
          <div className='text-sm font-semibold'>
            {editingForm.id ? _('Edit Search Source') : _('Add Search Source')}
          </div>

          <div className='grid grid-cols-1 gap-3 sm:grid-cols-2'>
            <label className='form-control w-full'>
              <span className='label-text mb-1 text-xs font-medium'>{_('Name')}</span>
              <input
                type='text'
                value={editingForm.name}
                onChange={(e) => setEditingForm({ ...editingForm, name: e.target.value })}
                placeholder={_('e.g. Community Library')}
                className='input input-bordered input-sm w-full'
              />
            </label>
            <label className='form-control w-full'>
              <span className='label-text mb-1 text-xs font-medium'>{_('Group (optional)')}</span>
              <input
                type='text'
                value={editingForm.group}
                onChange={(e) => setEditingForm({ ...editingForm, group: e.target.value })}
                placeholder={_('e.g. Public')}
                className='input input-bordered input-sm w-full'
              />
            </label>
          </div>

          <label className='form-control block w-full'>
            <span className='label-text mb-1 block text-xs font-medium'>{_('Server URL')}</span>
            <input
              type='text'
              value={editingForm.url}
              onChange={(e) => setEditingForm({ ...editingForm, url: e.target.value })}
              placeholder='https://books.example.com'
              className='input input-bordered input-sm w-full'
            />
          </label>

          <label className='form-control block w-full'>
            <span className='label-text mb-1 block text-xs font-medium'>{_('Authentication')}</span>
            <select
              aria-label={_('Authentication Mode')}
              value={editingForm.authMode}
              onChange={(e) =>
                setEditingForm({
                  ...editingForm,
                  authMode: e.target.value as SearchSourceAuthMode,
                })
              }
              className='select select-bordered select-sm w-full'
            >
              <option value='public'>{_('Public (No authentication)')}</option>
              <option value='token'>{_('Access Token')}</option>
              <option value='account'>{_('Account (Username & Password)')}</option>
              {(editingForm.authMode === 'delegated' || editingForm.recommendedId) && (
                <option value='delegated'>{_('Delegated (BookRoom Server)')}</option>
              )}
            </select>
          </label>

          {editingForm.authMode === 'token' && (
            <label className='form-control block w-full'>
              <span className='label-text mb-1 block text-xs font-medium'>
                {_('Access Token')}
              </span>
              <input
                type='password'
                value={editingForm.apiToken}
                onChange={(e) => setEditingForm({ ...editingForm, apiToken: e.target.value })}
                placeholder={
                  editingForm.id ? _('Unchanged if blank') : _('Enter server access token')
                }
                autoComplete='off'
                className='input input-bordered input-sm w-full'
              />
            </label>
          )}

          {editingForm.authMode === 'account' && (
            <div className='grid grid-cols-1 gap-3 sm:grid-cols-2'>
              <label className='form-control w-full'>
                <span className='label-text mb-1 text-xs font-medium'>{_('Username')}</span>
                <input
                  type='text'
                  value={editingForm.username}
                  onChange={(e) => setEditingForm({ ...editingForm, username: e.target.value })}
                  placeholder={_('Enter username')}
                  autoComplete='off'
                  className='input input-bordered input-sm w-full'
                />
              </label>
              <label className='form-control w-full'>
                <span className='label-text mb-1 text-xs font-medium'>{_('Password')}</span>
                <input
                  type='password'
                  value={editingForm.password}
                  onChange={(e) => setEditingForm({ ...editingForm, password: e.target.value })}
                  placeholder={editingForm.id ? _('Unchanged if blank') : _('Enter password')}
                  autoComplete='new-password'
                  className='input input-bordered input-sm w-full'
                />
              </label>
            </div>
          )}

          {editingForm.authMode === 'delegated' && (
            <p className='text-base-content/70 rounded-lg border border-base-300 bg-base-200/40 px-3 py-2 text-xs'>
              {_(
                'Uses short-lived search credentials minted automatically by your signed-in BookRoom server.',
              )}
            </p>
          )}

          {hasEnteredCredentials && !credentialsSyncOn && (
            <div className='border-warning/40 bg-warning/10 flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs'>
              <span>
                {_(
                  'Credential sync is disabled in Manage Sync; username and password will stay on this device only.',
                )}
              </span>
              <button
                type='button'
                onClick={() => void handleEnableCredentialsSync()}
                className='btn btn-xs btn-outline'
              >
                {_('Enable Credential Sync')}
              </button>
            </div>
          )}

          {isTauriAppPlatform() && (
            <>
              <SelfSignedCertSwitch
                checked={editingForm.allowSelfSignedCert}
                onChange={() =>
                  setEditingForm({
                    ...editingForm,
                    allowSelfSignedCert: !editingForm.allowSelfSignedCert,
                  })
                }
              />
              <BoxedList
                description={_(
                  'Proxy requests through your signed-in BookRoom server instead of connecting directly.',
                )}
              >
                <SettingsSwitchRow
                  label={_('Route via BookRoom Server')}
                  checked={editingForm.viaProxy}
                  onChange={() =>
                    setEditingForm({
                      ...editingForm,
                      viaProxy: !editingForm.viaProxy,
                    })
                  }
                />
              </BoxedList>
            </>
          )}

          {formError && <p className='text-error text-xs'>{formError}</p>}

          <div className='flex justify-end gap-2 pt-1'>
            <button
              type='button'
              onClick={() => setEditingForm(null)}
              className='btn btn-ghost btn-sm'
            >
              {_('Cancel')}
            </button>
            <button type='submit' disabled={savingForm} className='btn btn-primary btn-sm'>
              {savingForm ? _('Saving…') : _('Save')}
            </button>
          </div>
        </form>
      )}

      <div className='px-4'>
        {sources.length === 0 ? (
          <div className='border-base-300 bg-base-100 text-base-content/65 rounded-xl border p-6 text-center text-sm'>
            {_(
              'No search sources added yet. Add a BookRoom-compatible server to search across sources.',
            )}
          </div>
        ) : (
          <div className='card eink-bordered border-base-200 bg-base-100 divide-base-200 divide-y overflow-hidden border'>
            {sources.map((source, idx) => {
              const testRes = testResults[source.id];
              const isTesting = Boolean(testingIds[source.id]);
              return (
                <div key={source.id} className='flex flex-col gap-2 px-4 py-3'>
                  {/* Row 1: Name, badges, URL + Enable switch */}
                  <div className='flex items-start justify-between gap-3'>
                    <div className='min-w-0 flex-1'>
                      <div className='flex min-w-0 flex-wrap items-center gap-1.5'>
                        <span className='truncate text-sm font-medium'>{source.name}</span>
                        {source.group && (
                          <span className='badge badge-ghost badge-xs shrink-0'>
                            {source.group}
                          </span>
                        )}
                        {(() => {
                          const mode = resolveSearchSourceAuthMode(source);
                          if (mode === 'delegated') {
                            return (
                              <span className='badge badge-primary badge-outline badge-xs shrink-0'>
                                {_('Delegated')}
                              </span>
                            );
                          }
                          if (mode === 'token') {
                            return (
                              <span className='badge badge-secondary badge-outline badge-xs shrink-0'>
                                {_('Token')}
                              </span>
                            );
                          }
                          if (mode === 'account') {
                            return (
                              <span className='badge badge-outline badge-xs shrink-0'>
                                {_('Account')}
                              </span>
                            );
                          }
                          return (
                            <span className='badge badge-outline badge-xs shrink-0'>
                              {_('Public')}
                            </span>
                          );
                        })()}
                        {source.viaProxy && isTauriAppPlatform() && (
                          <span className='badge badge-info badge-outline badge-xs shrink-0'>
                            {_('Proxied')}
                          </span>
                        )}
                      </div>
                      <div className='text-base-content/60 mt-0.5 truncate text-xs'>
                        {source.url}
                      </div>
                    </div>

                    <input
                      type='checkbox'
                      role='switch'
                      aria-label={_('Enable {{name}}', { name: source.name })}
                      aria-checked={source.enabled}
                      checked={source.enabled}
                      onChange={() => void handleToggleEnabled(source)}
                      className='toggle toggle-sm mt-0.5 shrink-0'
                    />
                  </div>

                  {/* Row 2: Reorder & management actions */}
                  <div className='flex items-center justify-between gap-2 pt-0.5'>
                    <div className='flex items-center gap-1'>
                      <button
                        type='button'
                        aria-label={_('Move up')}
                        disabled={idx === 0}
                        onClick={() => void handleMove(idx, -1)}
                        className='btn btn-ghost btn-xs h-8 min-h-8 w-8 p-0 disabled:opacity-30'
                      >
                        <MdArrowUpward className='h-4 w-4' />
                      </button>
                      <button
                        type='button'
                        aria-label={_('Move down')}
                        disabled={idx === sources.length - 1}
                        onClick={() => void handleMove(idx, 1)}
                        className='btn btn-ghost btn-xs h-8 min-h-8 w-8 p-0 disabled:opacity-30'
                      >
                        <MdArrowDownward className='h-4 w-4' />
                      </button>
                    </div>

                    <div className='flex flex-wrap items-center gap-1'>
                      <button
                        type='button'
                        aria-label={_('Sub-sources')}
                        onClick={() => setSubSourcePickerTarget({ kind: 'external', source })}
                        className='btn btn-ghost btn-xs h-8 min-h-8 gap-1 px-2.5 text-xs'
                      >
                        <MdTune className='h-4 w-4' aria-hidden='true' />
                        <span>{_('Sub-sources')}</span>
                        <span className='badge badge-ghost badge-xs tabular-nums'>
                          {source.selectedSubSources && source.selectedSubSources.length > 0
                            ? _('{{count}} selected', { count: source.selectedSubSources.length })
                            : _('All')}
                        </span>
                      </button>
                      <button
                        type='button'
                        aria-label={_('Test Connection')}
                        disabled={isTesting}
                        onClick={() => void handleTestConnection(source)}
                        className='btn btn-ghost btn-xs h-8 min-h-8 gap-1 px-2.5 text-xs'
                      >
                        {isTesting ? (
                          <span className='loading loading-spinner loading-xs' />
                        ) : (
                          <MdNetworkCheck className='h-4 w-4' />
                        )}
                        <span>{_('Test')}</span>
                      </button>
                      <button
                        type='button'
                        aria-label={_('Edit')}
                        onClick={() => openEditForm(source)}
                        className='btn btn-ghost btn-xs h-8 min-h-8 w-8 p-0'
                      >
                        <MdEdit className='h-4 w-4' />
                      </button>
                      <button
                        type='button'
                        aria-label={_('Delete')}
                        onClick={() => void handleDelete(source)}
                        className='btn btn-ghost btn-xs text-error h-8 min-h-8 w-8 p-0'
                      >
                        <MdDeleteOutline className='h-4 w-4' />
                      </button>
                    </div>
                  </div>
                  {testRes && (
                    <div className={clsx('text-xs', testRes.ok ? 'text-success' : 'text-error')}>
                      {testRes.ok
                        ? testRes.totalBooks && testRes.totalBooks > 0
                          ? _('Connected ({{latency}} ms · {{count}} books)', {
                              latency: testRes.latencyMs,
                              count: testRes.totalBooks,
                            })
                          : _('Connected ({{latency}} ms)', {
                              latency: testRes.latencyMs,
                            })
                        : _('Connection failed ({{latency}} ms): {{error}}', {
                            latency: testRes.latencyMs,
                            error: testRes.error || _('Unknown error'),
                          })}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {recommendations.length > 0 && (
        <div className='px-4'>
          <div className='card eink-bordered border-base-200 bg-base-100 divide-base-200 divide-y overflow-hidden border'>
            <div className='px-4 py-2.5'>
              <div className='text-sm font-medium'>{_('Recommended Search Sources')}</div>
              <p className='text-base-content/65 mt-0.5 text-xs'>
                {_('Suggested by your primary BookRoom server for one-click mounting.')}
              </p>
            </div>
            {recommendations.map((rec) => {
              const normalizedRecUrl = normalizeSearchSourceUrl(rec.url).toLowerCase();
              const isMounted = sources.some(
                (s) =>
                  normalizeSearchSourceUrl(s.url).toLowerCase() === normalizedRecUrl ||
                  s.recommendedId === rec.id,
              );
              return (
                <div
                  key={rec.id}
                  className='flex items-center justify-between gap-3 px-4 py-2.5'
                >
                  <div className='min-w-0 flex-1'>
                    <div className='flex flex-wrap items-center gap-1.5'>
                      <span className='truncate text-sm font-medium'>{rec.name}</span>
                      <span className='badge badge-outline badge-xs shrink-0 capitalize'>
                        {rec.authMode}
                      </span>
                    </div>
                    <div className='text-base-content/60 mt-0.5 truncate text-xs'>{rec.url}</div>
                  </div>
                  {isMounted ? (
                    <span className='badge badge-success badge-outline badge-xs shrink-0'>
                      {_('Mounted')}
                    </span>
                  ) : (
                    <button
                      type='button'
                      onClick={() => void handleMountRecommended(rec)}
                      className='btn btn-primary btn-xs h-7 min-h-7 shrink-0 px-2.5 text-xs'
                    >
                      {_('Mount')}
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {appService?.isOnlineCatalogsAccessible !== false && (
        <div className='px-4'>
          <div className='card eink-bordered border-base-200 bg-base-100 border px-4 py-3'>
            <div className='flex items-start justify-between gap-3'>
              <div className='min-w-0 flex-1'>
                <div className='text-sm font-medium'>{_('Built-in Online Catalogs in Search')}</div>
                <p className='text-base-content/65 mt-0.5 text-xs'>
                  {_(
                    'Include Project Gutenberg, Standard Ebooks, ManyBooks, Unglue.it, and Fireside Folio in unified library search.',
                  )}
                </p>
              </div>
              <input
                type='checkbox'
                role='switch'
                aria-label={_('Built-in Online Catalogs in Search')}
                aria-checked={popularCatalogSearchEnabled}
                checked={popularCatalogSearchEnabled}
                onChange={() => void handleTogglePopularCatalogSearch()}
                className='toggle toggle-sm mt-0.5 shrink-0'
              />
            </div>
            <div className='mt-2.5 flex items-center justify-between gap-2'>
              <span className='text-base-content/60 text-xs tabular-nums'>
                {selectedPopularCatalogIds && selectedPopularCatalogIds.length > 0
                  ? _('{{selected}}/{{total}} catalogs selected', {
                      selected: popularCatalogSelectedCount,
                      total: popularCatalogTotal,
                    })
                  : _('All {{total}} catalogs selected', { total: popularCatalogTotal })}
              </span>
              <button
                type='button'
                disabled={!popularCatalogSearchEnabled}
                onClick={() => setSubSourcePickerTarget({ kind: 'popular' })}
                className='btn btn-outline btn-xs eink-bordered h-8 min-h-8 gap-1 rounded-lg px-2.5 text-xs disabled:opacity-50'
              >
                <MdTune className='h-4 w-4' aria-hidden='true' />
                <span>{_('Choose Catalogs')}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* JSON Import / Export */}
      <div className='mx-4 flex flex-wrap items-center justify-between gap-2 pt-2'>
        <div className='flex flex-wrap items-center gap-2'>
          <button
            type='button'
            onClick={() => setShowImportPanel((v) => !v)}
            className='btn btn-outline btn-xs eink-bordered h-8 min-h-8 gap-1 rounded-lg px-2.5 text-xs'
          >
            <MdUpload className='h-4 w-4' aria-hidden='true' />
            <span>{_('Import JSON')}</span>
          </button>
          {sources.length > 0 && (
            <button
              type='button'
              onClick={() => void handleExport()}
              className='btn btn-outline btn-xs eink-bordered h-8 min-h-8 gap-1 rounded-lg px-2.5 text-xs'
            >
              <MdDownload className='h-4 w-4' aria-hidden='true' />
              <span>{_('Export JSON')}</span>
            </button>
          )}
        </div>
        {sources.length > 0 && (
          <label className='flex cursor-pointer items-center gap-1.5 text-xs'>
            <input
              type='checkbox'
              checked={includeCredsExport}
              onChange={(e) => setIncludeCredsExport(e.target.checked)}
              className='checkbox checkbox-xs'
            />
            <span>{_('Include credentials in export')}</span>
          </label>
        )}
      </div>

      {showImportPanel && (
        <div className='card eink-bordered border-base-300 bg-base-100 mx-4 space-y-3 border p-4'>
          <div className='text-xs font-semibold'>{_('Paste Search Sources JSON')}</div>
          <textarea
            rows={4}
            value={importText}
            onChange={(e) => setImportText(e.target.value)}
            placeholder='[{"name":"Demo","url":"https://books.example.com"}]'
            className='textarea textarea-bordered w-full font-mono text-xs'
          />
          {importPreview && (
            <div className='space-y-2 text-xs'>
              {importPreview.parseError ? (
                <p className='text-error'>{importPreview.parseError}</p>
              ) : (
                <>
                  <div className='flex flex-wrap gap-2'>
                    <span className='badge badge-success badge-sm'>
                      {_('New: {{count}}', {
                        count: importPreview.items.filter((i) => i.status === 'new').length,
                      })}
                    </span>
                    <span className='badge badge-info badge-sm'>
                      {_('Update: {{count}}', {
                        count: importPreview.items.filter((i) => i.status === 'update').length,
                      })}
                    </span>
                    <span className='badge badge-ghost badge-sm'>
                      {_('Existing: {{count}}', {
                        count: importPreview.items.filter((i) => i.status === 'existing').length,
                      })}
                    </span>
                  </div>
                  <ul className='max-h-36 space-y-1 overflow-y-auto'>
                    {importPreview.items.map((item, idx) => (
                      <li key={idx} className='flex items-center justify-between gap-2'>
                        <span className='truncate'>
                          {item.rawName} ({item.normalizedUrl || item.rawUrl})
                        </span>
                        <span className='badge badge-xs shrink-0 uppercase'>{item.status}</span>
                      </li>
                    ))}
                  </ul>
                </>
              )}
            </div>
          )}
          <div className='flex justify-end gap-2'>
            <button
              type='button'
              onClick={() => {
                setShowImportPanel(false);
                setImportText('');
              }}
              className='btn btn-ghost btn-xs h-8 min-h-8 px-3'
            >
              {_('Cancel')}
            </button>
            <button
              type='button'
              disabled={
                !importPreview ||
                !!importPreview.parseError ||
                !importPreview.items.some((i) => i.status === 'new' || i.status === 'update')
              }
              onClick={() => void handleConfirmImport()}
              className='btn btn-primary btn-xs h-8 min-h-8 px-3'
            >
              {_('Confirm Import')}
            </button>
          </div>
        </div>
      )}

      <div className='px-4'>
        <Tips>
          <li>
            {_(
              'Choose Public, Access Token, or Account authentication depending on your search server.',
            )}
          </li>
          <li>
            {_(
              'Auth tokens stay device-local and are never synced; only source metadata and encrypted credentials sync when enabled.',
            )}
          </li>
        </Tips>
      </div>

      <SubSourcePickerModal
        isOpen={subSourcePickerTarget !== null}
        title={
          subSourcePickerTarget?.kind === 'popular'
            ? _('Built-in Online Catalogs')
            : subSourcePickerTarget?.kind === 'external'
              ? _('Sub-sources · {{name}}', { name: subSourcePickerTarget.source.name })
              : _('Sub-sources')
        }
        subtitle={
          subSourcePickerTarget?.kind === 'popular'
            ? _('Select which built-in public OPDS catalogs to include in unified search.')
            : _(
                'Select which upstream sources on this server to query. Leave all selected to include newly added sources automatically.',
              )
        }
        source={
          subSourcePickerTarget?.kind === 'external' ? subSourcePickerTarget.source : undefined
        }
        staticSubSources={
          subSourcePickerTarget?.kind === 'popular' ? POPULAR_CATALOG_SUB_SOURCES : undefined
        }
        initialSelectedIds={
          subSourcePickerTarget?.kind === 'popular'
            ? selectedPopularCatalogIds
            : subSourcePickerTarget?.kind === 'external'
              ? subSourcePickerTarget.source.selectedSubSources
              : undefined
        }
        onEditCredentials={(src) => openEditForm(src)}
        onSave={(ids) => void handleSaveSelectedSubSources(ids)}
        onClose={() => setSubSourcePickerTarget(null)}
      />
    </div>
  );
};

export default SearchSourceManager;
