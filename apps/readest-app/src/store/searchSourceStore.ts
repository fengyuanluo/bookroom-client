import { create } from 'zustand';
import type { EnvConfigType } from '@/services/environment';
import type { SearchSource } from '@/types/searchSource';
import { useSettingsStore } from './settingsStore';
import { getReplicaPersistEnv } from '@/services/sync/replicaPersist';
import { publishReplicaDelete, publishReplicaUpsert } from '@/services/sync/replicaPublish';
import {
  computeSearchSourceContentId,
  normalizeSearchSourceUrl,
  SEARCH_SOURCE_KIND,
} from '@/services/sync/adapters/searchSource';
import { clearSearchSourceSession } from '@/services/bookroom/externalSession';

const publishSearchSourceUpsert = (
  source: SearchSource,
  clearedFields: readonly string[] = [],
  omitFields: readonly string[] = [],
): void => {
  if (!source.contentId) return;
  void publishReplicaUpsert(
    SEARCH_SOURCE_KIND,
    source,
    source.contentId,
    source.reincarnation,
    clearedFields,
    omitFields,
  );
};

const publishSearchSourceDelete = (contentId: string): void => {
  void publishReplicaDelete(SEARCH_SOURCE_KIND, contentId);
};

const normalizeSelectedSubSources = (raw: unknown): string[] | undefined => {
  if (!Array.isArray(raw)) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out.length > 0 ? out : undefined;
};

const backfillSyncFields = (sources: SearchSource[]): SearchSource[] => {
  let mutated = false;
  const baseTime = Date.now();
  const next = sources.map((s, i) => {
    const normalizedUrl = normalizeSearchSourceUrl(s.url) || s.url;
    const expectedContentId = s.contentId ?? computeSearchSourceContentId(normalizedUrl);
    const expectedId = s.id || expectedContentId;
    const expectedAddedAt = s.addedAt ?? baseTime - i;
    const expectedAnonymous = s.anonymous ?? (!s.username && !s.password);
    if (
      s.contentId === expectedContentId &&
      s.id === expectedId &&
      s.addedAt === expectedAddedAt &&
      s.anonymous === expectedAnonymous &&
      s.url === normalizedUrl
    ) {
      return s;
    }
    mutated = true;
    return {
      ...s,
      id: expectedId,
      contentId: expectedContentId,
      url: normalizedUrl,
      addedAt: expectedAddedAt,
      anonymous: expectedAnonymous,
    };
  });
  return mutated ? next : sources;
};

const compareForDisplay = (a: SearchSource, b: SearchSource): number => {
  const ao = a.sortOrder;
  const bo = b.sortOrder;
  if (ao === undefined && bo === undefined) return (b.addedAt || 0) - (a.addedAt || 0);
  if (ao === undefined) return -1;
  if (bo === undefined) return 1;
  return ao - bo;
};

export interface AddSearchSourceInput
  extends Omit<SearchSource, 'id' | 'contentId' | 'enabled' | 'anonymous'> {
  id?: string;
  contentId?: string;
  enabled?: boolean;
  anonymous?: boolean;
}

interface SearchSourceStoreState {
  sources: SearchSource[];
  loading: boolean;

  getAvailableSources(): SearchSource[];
  getEnabledSources(): SearchSource[];
  getSource(id: string): SearchSource | undefined;
  findByUrl(url: string): SearchSource | undefined;
  findByContentId(contentId: string): SearchSource | undefined;

  addSource(source: AddSearchSourceInput): SearchSource;
  updateSource(id: string, patch: Partial<SearchSource>): SearchSource | undefined;
  removeSource(id: string): boolean;
  reorderSources(orderedIds: string[]): void;

  applyRemoteSource(source: SearchSource): void;
  softDeleteByContentId(contentId: string): void;

  loadSearchSources(envConfig: EnvConfigType): Promise<void>;
  saveSearchSources(envConfig: EnvConfigType): Promise<void>;
}

export const useSearchSourceStore = create<SearchSourceStoreState>((set, get) => ({
  sources: [],
  loading: false,

  getAvailableSources: () =>
    get()
      .sources.filter((s) => !s.deletedAt)
      .sort(compareForDisplay),

  getEnabledSources: () =>
    get()
      .sources.filter((s) => !s.deletedAt && s.enabled)
      .sort(compareForDisplay),

  getSource: (id) => get().sources.find((s) => s.id === id && !s.deletedAt),

  findByUrl: (url) => {
    const normalized = normalizeSearchSourceUrl(url).toLowerCase();
    if (!normalized) return undefined;
    return get().sources.find(
      (s) => !s.deletedAt && normalizeSearchSourceUrl(s.url).toLowerCase() === normalized,
    );
  },

  findByContentId: (contentId) =>
    contentId ? get().sources.find((s) => s.contentId === contentId) : undefined,

  addSource: (input) => {
    const url = normalizeSearchSourceUrl(input.url) || input.url.trim();
    const contentId = input.contentId ?? computeSearchSourceContentId(url);
    const existing = get().sources.find((s) => s.contentId === contentId);
    const reincarnation =
      input.reincarnation ?? existing?.reincarnation ?? Math.random().toString(36).slice(2);
    const username = input.username?.trim() ? input.username : undefined;
    const password = input.password ? input.password : undefined;
    const anonymous = input.anonymous ?? (!username && !password);
    const source: SearchSource = {
      ...input,
      id: input.id || existing?.id || contentId,
      contentId,
      url,
      enabled: input.enabled ?? true,
      anonymous,
      allowSelfSignedCert: input.allowSelfSignedCert ?? true,
      username,
      password,
      selectedSubSources: normalizeSelectedSubSources(input.selectedSubSources),
      addedAt: input.addedAt ?? existing?.addedAt ?? Date.now(),
      deletedAt: undefined,
      reincarnation,
    };
    set((state) => {
      const idx = state.sources.findIndex((s) => s.contentId === contentId);
      const sources =
        idx >= 0
          ? state.sources.map((s, i) => (i === idx ? source : s))
          : [...state.sources, source];
      return { sources };
    });
    publishSearchSourceUpsert(
      source,
      [],
      source.selectedSubSources === undefined ? ['selectedSubSources'] : [],
    );
    return source;
  },

  updateSource: (id, patch) => {
    let updated: SearchSource | undefined;
    let previousContentId: string | undefined;
    const clearedFields: string[] = [];
    set((state) => {
      const idx = state.sources.findIndex((s) => s.id === id);
      if (idx < 0) return state;
      const old = state.sources[idx]!;
      if (old.deletedAt) return state;

      const nextUrl = patch.url ? normalizeSearchSourceUrl(patch.url) || patch.url.trim() : old.url;
      const merged: SearchSource = {
        ...old,
        ...patch,
        url: nextUrl,
      };
      if (patch.username === '') {
        merged.username = undefined;
        if (old.username) clearedFields.push('username');
      }
      if (patch.password === '') {
        merged.password = undefined;
        if (old.password) clearedFields.push('password');
      }
      if (patch.anonymous === true) {
        if (old.username && !patch.username) clearedFields.push('username');
        if (old.password && !patch.password) clearedFields.push('password');
        merged.username = undefined;
        merged.password = undefined;
      }
      if (patch.url && nextUrl !== old.url) {
        merged.contentId = computeSearchSourceContentId(nextUrl);
        if (old.contentId && merged.contentId && old.contentId !== merged.contentId) {
          previousContentId = old.contentId;
        }
      }
      if ('selectedSubSources' in patch) {
        merged.selectedSubSources = normalizeSelectedSubSources(patch.selectedSubSources);
      }
      updated = merged;
      return {
        sources: state.sources.map((s, i) => (i === idx ? merged : s)),
      };
    });
    if (updated) {
      if (
        patch.url !== undefined ||
        patch.username !== undefined ||
        patch.password !== undefined ||
        patch.anonymous !== undefined
      ) {
        clearSearchSourceSession(id);
      }
      if (previousContentId) {
        publishSearchSourceDelete(previousContentId);
      }
      const omitFields =
        !('selectedSubSources' in patch) && updated.selectedSubSources === undefined
          ? ['selectedSubSources']
          : [];
      publishSearchSourceUpsert(updated, [...new Set(clearedFields)], omitFields);
    }
    return updated;
  },

  removeSource: (id) => {
    const source = get().sources.find((s) => s.id === id);
    if (!source) return false;
    clearSearchSourceSession(id);
    set((state) => ({
      sources: state.sources.map((s) => (s.id === id ? { ...s, deletedAt: Date.now() } : s)),
    }));
    if (source.contentId) publishSearchSourceDelete(source.contentId);
    return true;
  },

  reorderSources: (orderedIds) => {
    const visible = get().sources.filter((s) => !s.deletedAt);
    const byId = new Map(visible.map((s) => [s.id, s]));
    const leading = orderedIds.map((id) => byId.get(id)).filter((s): s is SearchSource => !!s);
    const leadingIds = new Set(leading.map((s) => s.id));
    const trailing = visible.filter((s) => !leadingIds.has(s.id)).sort(compareForDisplay);
    const nextOrder = new Map([...leading, ...trailing].map((s, i) => [s.id, i]));

    const updated: SearchSource[] = [];
    const sources = get().sources.map((s) => {
      const order = nextOrder.get(s.id);
      if (order === undefined || s.sortOrder === order) return s;
      const next = { ...s, sortOrder: order };
      updated.push(next);
      return next;
    });
    if (!updated.length) return;
    set({ sources });
    updated.forEach((s) =>
      publishSearchSourceUpsert(
        s,
        [],
        s.selectedSubSources === undefined ? ['selectedSubSources'] : [],
      ),
    );
  },

  applyRemoteSource: (source) => {
    let sessionIdToClear: string | undefined;
    set((state) => {
      const idx = state.sources.findIndex((s) => s.contentId === source.contentId);
      if (idx >= 0) {
        const old = state.sources[idx]!;
        const nextUsername =
          source.username !== undefined ? source.username || undefined : old.username;
        const nextPassword =
          source.password !== undefined ? source.password || undefined : old.password;
        if (
          old.url !== source.url ||
          old.anonymous !== source.anonymous ||
          old.username !== nextUsername ||
          old.password !== nextPassword
        ) {
          sessionIdToClear = old.id || source.id;
        }
        const merged: SearchSource = {
          ...source,
          id: old.id || source.id,
          username: nextUsername,
          password: nextPassword,
          selectedSubSources:
            'selectedSubSources' in source
              ? normalizeSelectedSubSources(source.selectedSubSources)
              : old.selectedSubSources,
          lastSeenCipher: source.lastSeenCipher ?? old.lastSeenCipher,
          deletedAt: undefined,
        };
        return { sources: state.sources.map((s, i) => (i === idx ? merged : s)) };
      }
      const normalizedNew: SearchSource = {
        ...source,
        username: source.username || undefined,
        password: source.password || undefined,
        selectedSubSources: normalizeSelectedSubSources(source.selectedSubSources),
      };
      return { sources: [...state.sources, normalizedNew] };
    });
    if (sessionIdToClear) {
      clearSearchSourceSession(sessionIdToClear);
    }
    const env = getReplicaPersistEnv();
    if (env) void get().saveSearchSources(env);
  },

  softDeleteByContentId: (contentId) => {
    const target = get().sources.find((s) => s.contentId === contentId && !s.deletedAt);
    if (!target) return;
    clearSearchSourceSession(target.id);
    set((state) => ({
      sources: state.sources.map((s) => (s.id === target.id ? { ...s, deletedAt: Date.now() } : s)),
    }));
    const env = getReplicaPersistEnv();
    if (env) void get().saveSearchSources(env);
  },

  loadSearchSources: async (_envConfig) => {
    try {
      const { settings } = useSettingsStore.getState();
      const persisted = settings?.searchSources ?? [];
      const backfilled = backfillSyncFields(persisted);
      const current = get().sources;
      const unchanged =
        current.length === backfilled.length &&
        current.every((item, idx) => item === backfilled[idx]);
      if (!unchanged) {
        set({ sources: backfilled });
      }
      if (backfilled !== persisted) {
        await get().saveSearchSources(_envConfig);
        for (const s of backfilled) {
          if (s.contentId && !s.deletedAt) {
            publishSearchSourceUpsert(
              s,
              [],
              s.selectedSubSources === undefined ? ['selectedSubSources'] : [],
            );
          }
        }
      }
    } catch (error) {
      console.error('Failed to load search sources:', error);
    }
  },

  saveSearchSources: async (_envConfig) => {
    try {
      const { settings, setSettings, saveSettings } = useSettingsStore.getState();
      const { sources } = get();
      const nextSettings = {
        ...settings,
        searchSources: sources.filter((s) => !s.deletedAt),
      };
      setSettings(nextSettings);
      await saveSettings(_envConfig, nextSettings);
    } catch (error) {
      console.error('Failed to save search sources:', error);
      throw error;
    }
  },
}));

export const findSearchSourceByContentId = (contentId: string): SearchSource | undefined => {
  if (!contentId) return undefined;
  const inMemory = useSearchSourceStore.getState().findByContentId(contentId);
  if (inMemory) return inMemory;
  const persisted = useSettingsStore.getState().settings?.searchSources ?? [];
  return persisted.find((s) => s.contentId === contentId && !s.deletedAt);
};
