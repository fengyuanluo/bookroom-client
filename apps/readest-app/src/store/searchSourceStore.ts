import { create } from 'zustand';
import {
  fetchRecommendedSearchSources,
  type RecommendedSearchSource,
} from '@/services/bookroom/api';
import { clearSearchSourceSession } from '@/services/bookroom/externalSession';
import { getServerUrl, getSession, onAccountReset, onPostLogin } from '@/services/bookroom/session';
import type { EnvConfigType } from '@/services/environment';
import {
  computeSearchSourceContentId,
  normalizeSearchSourceUrl,
  SEARCH_SOURCE_KIND,
} from '@/services/sync/adapters/searchSource';
import { getReplicaPersistEnv } from '@/services/sync/replicaPersist';
import { publishReplicaDelete, publishReplicaUpsert } from '@/services/sync/replicaPublish';
import {
  resolveSearchSourceAuthMode,
  type SearchSource,
  type SearchSourceAuthMode,
} from '@/types/searchSource';
import { useSettingsStore } from './settingsStore';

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
    const expectedAnonymous =
      s.anonymous ?? (!s.username && !s.password && !s.apiToken && s.authMode !== 'delegated');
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

const resolveRecommendedAuthMode = (rec: RecommendedSearchSource): SearchSourceAuthMode => {
  if (
    rec.authMode === 'delegated' ||
    (rec.delegatedTokenAvailable &&
      rec.authMode !== 'public' &&
      rec.authMode !== 'token' &&
      rec.authMode !== 'account')
  ) {
    return 'delegated';
  }
  return rec.authMode;
};

const syncedRecommendationAccounts = new Set<string>();
const inFlightRecommendationSync = new Map<string, Promise<RecommendedSearchSource[]>>();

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
  recommendations: RecommendedSearchSource[];
  loadingRecommendations: boolean;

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

  mountRecommendedSources(
    recs: RecommendedSearchSource[],
    opts?: { includeOptional?: boolean; respectDeleted?: boolean },
  ): SearchSource[];
  syncRecommendedSearchSources(
    envConfig?: EnvConfigType,
    opts?: { force?: boolean; signal?: AbortSignal },
  ): Promise<RecommendedSearchSource[]>;

  loadSearchSources(envConfig: EnvConfigType): Promise<void>;
  saveSearchSources(envConfig: EnvConfigType): Promise<void>;
}

export const useSearchSourceStore = create<SearchSourceStoreState>((set, get) => ({
  sources: [],
  loading: false,
  recommendations: [],
  loadingRecommendations: false,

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
    const username = input.username?.trim() ? input.username.trim() : undefined;
    const password = input.password ? input.password : undefined;
    const apiToken = input.apiToken?.trim() ? input.apiToken.trim() : undefined;
    const recommendedId = input.recommendedId?.trim() ? input.recommendedId.trim() : undefined;
    const authMode = input.authMode;
    const anonymous =
      authMode !== undefined
        ? authMode === 'public'
        : (input.anonymous ?? (!username && !password && !apiToken && !recommendedId));
    const source: SearchSource = {
      ...input,
      id: input.id || existing?.id || contentId,
      contentId,
      url,
      enabled: input.enabled ?? true,
      anonymous,
      ...(authMode !== undefined ? { authMode } : {}),
      allowSelfSignedCert: input.allowSelfSignedCert ?? true,
      username,
      password,
      ...(apiToken !== undefined ? { apiToken } : {}),
      ...(recommendedId !== undefined ? { recommendedId } : {}),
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
      if (patch.apiToken === '') {
        merged.apiToken = undefined;
      }
      if (patch.recommendedId === '') {
        merged.recommendedId = undefined;
        if (old.recommendedId) clearedFields.push('recommendedId');
      }
      if (patch.authMode !== undefined) {
        merged.anonymous = patch.authMode === 'public';
        if (patch.authMode !== 'account') {
          if (old.username && !patch.username) clearedFields.push('username');
          if (old.password && !patch.password) clearedFields.push('password');
          merged.username = undefined;
          merged.password = undefined;
        }
        if (patch.authMode !== 'token' && !patch.apiToken) {
          merged.apiToken = undefined;
        }
        if (patch.authMode !== 'delegated' && !patch.recommendedId) {
          if (old.recommendedId) clearedFields.push('recommendedId');
          merged.recommendedId = undefined;
        }
      }
      if (patch.anonymous === true) {
        if (old.username && !patch.username) clearedFields.push('username');
        if (old.password && !patch.password) clearedFields.push('password');
        if (old.recommendedId && !patch.recommendedId) clearedFields.push('recommendedId');
        merged.username = undefined;
        merged.password = undefined;
        merged.apiToken = undefined;
        merged.recommendedId = undefined;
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
        patch.anonymous !== undefined ||
        patch.authMode !== undefined ||
        patch.apiToken !== undefined ||
        patch.recommendedId !== undefined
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
        const nextApiToken =
          source.apiToken !== undefined ? source.apiToken || undefined : old.apiToken;
        const nextAuthMode = source.authMode ?? old.authMode;
        const nextRecommendedId =
          source.recommendedId !== undefined
            ? source.recommendedId || undefined
            : old.recommendedId;
        if (
          old.url !== source.url ||
          old.anonymous !== source.anonymous ||
          old.username !== nextUsername ||
          old.password !== nextPassword ||
          old.authMode !== nextAuthMode ||
          old.apiToken !== nextApiToken ||
          old.recommendedId !== nextRecommendedId
        ) {
          sessionIdToClear = old.id || source.id;
        }
        const merged: SearchSource = {
          ...source,
          id: old.id || source.id,
          username: nextUsername,
          password: nextPassword,
          ...(nextApiToken !== undefined ? { apiToken: nextApiToken } : {}),
          ...(nextAuthMode !== undefined ? { authMode: nextAuthMode } : {}),
          ...(nextRecommendedId !== undefined ? { recommendedId: nextRecommendedId } : {}),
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
        ...(source.apiToken ? { apiToken: source.apiToken } : {}),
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

  mountRecommendedSources: (recs, opts) => {
    const includeOptional = opts?.includeOptional ?? false;
    const respectDeleted = opts?.respectDeleted ?? true;
    const added: SearchSource[] = [];

    for (const rec of recs) {
      if (!includeOptional && !rec.enabledByDefault) continue;
      const normalizedRecUrl = normalizeSearchSourceUrl(rec.url).toLowerCase();
      if (!normalizedRecUrl) continue;

      const currentSources = get().sources;
      const duplicate = currentSources.find((s) => {
        if (!respectDeleted && s.deletedAt) return false;
        const sNorm = normalizeSearchSourceUrl(s.url).toLowerCase();
        return sNorm === normalizedRecUrl || (rec.id && s.recommendedId === rec.id);
      });
      if (duplicate) continue;

      const authMode = resolveRecommendedAuthMode(rec);
      const mounted = get().addSource({
        name: rec.name,
        url: rec.url,
        enabled: true,
        anonymous: authMode === 'public',
        authMode,
        ...(authMode === 'delegated' ? { recommendedId: rec.id } : {}),
        allowSelfSignedCert: true,
      });
      added.push(mounted);
    }

    return added;
  },

  syncRecommendedSearchSources: async (envConfig, opts) => {
    const session = typeof getSession === 'function' ? getSession() : null;
    const server = typeof getServerUrl === 'function' ? getServerUrl() : null;
    if (!session || !server) {
      if (get().recommendations.length > 0) {
        set({ recommendations: [] });
      }
      return [];
    }

    const accountKey = `${server}\0${session.user?.id ?? ''}`;
    if (!opts?.force && syncedRecommendationAccounts.has(accountKey)) {
      return get().recommendations;
    }

    const existingInFlight = inFlightRecommendationSync.get(accountKey);
    if (existingInFlight) {
      return existingInFlight;
    }

    set({ loadingRecommendations: true });
    let task: Promise<RecommendedSearchSource[]> | undefined;
    task = (async (): Promise<RecommendedSearchSource[]> => {
      try {
        const recs = await fetchRecommendedSearchSources(opts?.signal);
        syncedRecommendationAccounts.add(accountKey);
        set({ recommendations: recs });
        const added = get().mountRecommendedSources(recs, {
          includeOptional: false,
          respectDeleted: true,
        });
        if (added.length > 0) {
          const persistEnv = envConfig ?? getReplicaPersistEnv();
          if (persistEnv) {
            await get()
              .saveSearchSources(persistEnv)
              .catch(() => {});
          }
        }
        return recs;
      } catch {
        return get().recommendations;
      } finally {
        set({ loadingRecommendations: false });
        if (inFlightRecommendationSync.get(accountKey) === task) {
          inFlightRecommendationSync.delete(accountKey);
        }
      }
    })();

    inFlightRecommendationSync.set(accountKey, task);
    return task;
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
      if (typeof getSession === 'function' && getSession()) {
        void get().syncRecommendedSearchSources(_envConfig);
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

if (typeof onPostLogin === 'function') {
  onPostLogin(() => {
    syncedRecommendationAccounts.clear();
    void useSearchSourceStore
      .getState()
      .syncRecommendedSearchSources(getReplicaPersistEnv() ?? undefined);
  });
}

if (typeof onAccountReset === 'function') {
  onAccountReset(() => {
    syncedRecommendationAccounts.clear();
    if (useSearchSourceStore.getState().recommendations.length > 0) {
      useSearchSourceStore.setState({ recommendations: [] });
    }
  });
}

export const findSearchSourceByContentId = (contentId: string): SearchSource | undefined => {
  if (!contentId) return undefined;
  const inMemory = useSearchSourceStore.getState().findByContentId(contentId);
  if (inMemory) return inMemory;
  const persisted = useSettingsStore.getState().settings?.searchSources ?? [];
  return persisted.find((s) => s.contentId === contentId && !s.deletedAt);
};

export { resolveSearchSourceAuthMode };
