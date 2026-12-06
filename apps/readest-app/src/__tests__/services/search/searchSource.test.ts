// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { Hlc, ReplicaRow } from '@/types/replica';
import type { SystemSettings } from '@/types/settings';

const h = vi.hoisted(() => ({
  publishUpsert: vi.fn(),
  publishDelete: vi.fn(),
  saveSettings: vi.fn(async () => {}),
  lockCrypto: vi.fn(),
  invalidateKeys: vi.fn(),
  clearSample: vi.fn(),
  clearExtSessions: vi.fn(),
  resetReplicaPull: vi.fn(),
  settings: {
    version: 1,
    lastSyncedAtBooks: 100,
    lastSyncedAtConfigs: 100,
    lastSyncedAtNotes: 100,
    lastSyncedAtReplicas: { search_source: 'hlc-1' },
    searchSources: [],
    opdsCatalogs: [],
  } as unknown as SystemSettings,
}));

vi.mock('@/services/sync/replicaPublish', () => ({
  publishReplicaUpsert: h.publishUpsert,
  publishReplicaDelete: h.publishDelete,
}));

vi.mock('@/store/settingsStore', () => ({
  useSettingsStore: {
    getState: () => ({
      settings: h.settings,
      setSettings: (s: SystemSettings) => {
        h.settings = s;
      },
      saveSettings: h.saveSettings,
    }),
  },
}));

vi.mock('@/libs/crypto/session', () => ({
  cryptoSession: {
    lock: h.lockCrypto,
  },
}));

vi.mock('@/libs/replicaSyncClient', () => ({
  replicaSyncClient: {
    invalidateReplicaKeysCache: h.invalidateKeys,
  },
}));

vi.mock('@/services/sync/passphraseGate', () => ({
  clearVerificationSample: h.clearSample,
}));

vi.mock('@/services/bookroom/externalSession', async (importOriginal) => {
  const orig = await importOriginal<typeof import('@/services/bookroom/externalSession')>();
  return {
    ...orig,
    clearAllSearchSourceSessions: (
      ...args: Parameters<typeof orig.clearAllSearchSourceSessions>
    ) => {
      h.clearExtSessions();
      return orig.clearAllSearchSourceSessions(...args);
    },
  };
});

vi.mock('@/hooks/useReplicaPull', () => ({
  resetReplicaPullSessionState: h.resetReplicaPull,
}));

vi.mock('@/services/environment', () => ({
  getInitializedAppService: () => ({
    saveSettings: h.saveSettings,
    saveLibraryBooks: vi.fn(async () => {}),
  }),
  isTauriAppPlatform: () => false,
  isWebAppPlatform: () => true,
  getBaseUrl: () => 'https://main.example.com',
  getAPIBaseUrl: () => 'https://main.example.com/api',
}));

import {
  applySearchSourceImportItems,
  buildSearchSourceImportPreview,
  exportSearchSourcesToJson,
} from '@/components/settings/integrations/SearchSourceManager';
import {
  computeSearchSourceContentId,
  SEARCH_SOURCE_KIND,
  searchSourceAdapter,
} from '@/services/sync/adapters/searchSource';
import { useSearchSourceStore } from '@/store/searchSourceStore';
import { sanitizeSettingsForBackup } from '@/services/backupService';
import { cleanupBookRoomAccountData } from '@/context/AuthContext';
import type { SearchSource } from '@/types/searchSource';
import type { EnvConfigType } from '@/services/environment';

const HLC_A = '0000000000064-00000000-dev-a' as Hlc;

const makeEnvConfig = (): EnvConfigType =>
  ({
    getAppService: async () => ({
      saveSettings: h.saveSettings,
    }),
  }) as unknown as EnvConfigType;

beforeEach(() => {
  localStorage.clear();
  h.publishUpsert.mockClear();
  h.publishDelete.mockClear();
  h.saveSettings.mockClear();
  h.lockCrypto.mockClear();
  h.invalidateKeys.mockClear();
  h.clearSample.mockClear();
  h.clearExtSessions.mockClear();
  h.resetReplicaPull.mockClear();
  h.settings = {
    version: 1,
    lastSyncedAtBooks: 100,
    lastSyncedAtConfigs: 100,
    lastSyncedAtNotes: 100,
    lastSyncedAtReplicas: { search_source: 'hlc-1' },
    searchSources: [],
    opdsCatalogs: [],
  } as unknown as SystemSettings;
  useSearchSourceStore.setState({ sources: [], loading: false });
});

afterEach(() => {
  localStorage.clear();
});

describe('searchSourceAdapter', () => {
  test('never emits empty strings for empty/omitted credentials and never packs tokens', () => {
    const source: SearchSource = {
      id: 's1',
      contentId: 'c1',
      name: 'Public Source',
      url: 'https://books.example.com/',
      enabled: true,
      anonymous: true,
      username: '',
      password: '',
      addedAt: 1000,
      // Simulate rogue token properties on object
      ...({ accessToken: 'tok', refreshToken: 'ref' } as Record<string, unknown>),
    };

    const packed = searchSourceAdapter.pack(source);
    expect(packed['username']).toBeUndefined();
    expect(packed['password']).toBeUndefined();
    expect('username' in packed).toBe(false);
    expect('password' in packed).toBe(false);
    expect('accessToken' in packed).toBe(false);
    expect('refreshToken' in packed).toBe(false);
    expect(packed['url']).toBe('https://books.example.com');
    expect(searchSourceAdapter.kind).toBe(SEARCH_SOURCE_KIND);
    expect(searchSourceAdapter.encryptedFields).toEqual(['username', 'password']);
  });

  test('unpackRow decodes valid row and returns null when name or url is missing', () => {
    const validRow: ReplicaRow = {
      user_id: 'u1',
      kind: 'search_source',
      replica_id: 'cid-1',
      fields_jsonb: {
        name: { v: 'Agg', t: HLC_A, s: 'dev-a' },
        url: { v: 'https://agg.example.com', t: HLC_A, s: 'dev-a' },
        enabled: { v: true, t: HLC_A, s: 'dev-a' },
        anonymous: { v: false, t: HLC_A, s: 'dev-a' },
        username: { v: 'alice', t: HLC_A, s: 'dev-a' },
        password: { v: 'secret', t: HLC_A, s: 'dev-a' },
      },
      manifest_jsonb: null,
      deleted_at_ts: null,
      reincarnation: 'r1',
      updated_at_ts: HLC_A,
      schema_version: 1,
    };

    const unpacked = searchSourceAdapter.unpackRow(validRow, '');
    expect(unpacked).toMatchObject({
      id: 'cid-1',
      contentId: 'cid-1',
      name: 'Agg',
      url: 'https://agg.example.com',
      enabled: true,
      anonymous: false,
      username: 'alice',
      password: 'secret',
      reincarnation: 'r1',
    });

    const missingUrl: ReplicaRow = {
      ...validRow,
      fields_jsonb: { name: { v: 'Agg', t: HLC_A, s: 'dev-a' } },
    };
    expect(searchSourceAdapter.unpackRow(missingUrl, '')).toBeNull();
  });

  test('computeSearchSourceContentId normalizes trailing slashes and case', () => {
    expect(computeSearchSourceContentId('https://BOOKS.Example.com/')).toBe(
      computeSearchSourceContentId('books.example.com'),
    );
  });
});

describe('useSearchSourceStore', () => {
  test('applyRemoteSource preserves local plaintext credentials when remote arrives unlocked/empty', () => {
    const store = useSearchSourceStore.getState();
    const added = store.addSource({
      name: 'Private',
      url: 'https://priv.example.com',
      username: 'bob',
      password: 'pw',
      anonymous: false,
    });

    store.applyRemoteSource({
      id: added.contentId!,
      contentId: added.contentId,
      name: 'Private Renamed',
      url: 'https://priv.example.com',
      enabled: true,
      anonymous: false,
      // No username/password because remote CryptoSession was locked or credentials sync off
    });

    const merged = useSearchSourceStore.getState().findByContentId(added.contentId!);
    expect(merged?.name).toBe('Private Renamed');
    expect(merged?.username).toBe('bob');
    expect(merged?.password).toBe('pw');
  });

  test('saveSearchSources strips tombstoned sources from settings persistence', async () => {
    const store = useSearchSourceStore.getState();
    const added = store.addSource({ name: 'S1', url: 'https://s1.example.com' });
    store.removeSource(added.id);
    await store.saveSearchSources(makeEnvConfig());

    expect(h.settings.searchSources).toEqual([]);
    expect(h.publishDelete).toHaveBeenCalledWith('search_source', added.contentId);
  });

  test('applyRemoteSource clears credentials when remote sends empty strings and preserves selectedSubSources when omitted (CLI-P1-09)', () => {
    const store = useSearchSourceStore.getState();
    const added = store.addSource({
      name: 'Private',
      url: 'https://priv.example.com',
      username: 'bob',
      password: 'pw',
      anonymous: false,
      selectedSubSources: ['sub:1', 'sub:2'],
    });

    // Simulate unpacking a remote row where username/password were explicitly cleared to ""
    // and selectedSubSources was omitted (partial edit from another device).
    const row: ReplicaRow = {
      user_id: 'u1',
      kind: 'search_source',
      replica_id: added.contentId!,
      fields_jsonb: {
        name: { v: 'Public Now', t: HLC_A, s: 'dev-a' },
        url: { v: 'https://priv.example.com', t: HLC_A, s: 'dev-a' },
        enabled: { v: true, t: HLC_A, s: 'dev-a' },
        anonymous: { v: true, t: HLC_A, s: 'dev-a' },
        username: { v: '', t: HLC_A, s: 'dev-a' },
        password: { v: '', t: HLC_A, s: 'dev-a' },
      },
      manifest_jsonb: null,
      deleted_at_ts: null,
      reincarnation: null,
      updated_at_ts: HLC_A,
      schema_version: 1,
    };
    const unpacked = searchSourceAdapter.unpackRow(row, '')!;
    store.applyRemoteSource(unpacked);

    const updated = useSearchSourceStore.getState().findByContentId(added.contentId!);
    expect(updated?.username).toBeUndefined();
    expect(updated?.password).toBeUndefined();
    expect(updated?.selectedSubSources).toEqual(['sub:1', 'sub:2']);

    // Remote row explicitly sending selectedSubSources: [] clears local selectedSubSources.
    const clearSubRow: ReplicaRow = {
      ...row,
      fields_jsonb: {
        ...row.fields_jsonb,
        selectedSubSources: { v: [], t: HLC_A, s: 'dev-a' },
      },
    };
    store.applyRemoteSource(searchSourceAdapter.unpackRow(clearSubRow, '')!);
    expect(
      useSearchSourceStore.getState().findByContentId(added.contentId!)?.selectedSubSources,
    ).toBeUndefined();
  });

  test('unrelated updateSource/reorderSources omit selectedSubSources when undefined (CLI-P1-09)', () => {
    const store = useSearchSourceStore.getState();
    const s1 = store.addSource({ name: 'S1', url: 'https://s1.example.com' });
    const s2 = store.addSource({ name: 'S2', url: 'https://s2.example.com' });
    h.publishUpsert.mockClear();

    store.updateSource(s1.id, { enabled: false });
    expect(h.publishUpsert).toHaveBeenLastCalledWith(
      'search_source',
      expect.objectContaining({ id: s1.id, enabled: false }),
      s1.contentId,
      s1.reincarnation,
      [],
      ['selectedSubSources'],
    );

    h.publishUpsert.mockClear();
    store.reorderSources([s2.id, s1.id]);
    expect(h.publishUpsert).toHaveBeenCalledTimes(2);
    for (const call of h.publishUpsert.mock.calls) {
      expect(call[5]).toEqual(['selectedSubSources']);
    }
  });

  test('URL change tombstones old contentId and remote delete/credential-change clears extSession (CLI-P1-10)', () => {
    const store = useSearchSourceStore.getState();
    const added = store.addSource({
      name: 'Ext',
      url: 'https://old.example.com',
      username: 'alice',
      password: 'pw',
      anonymous: false,
    });
    const oldContentId = added.contentId!;
    localStorage.setItem(
      `bookroom:extSession:${added.id}`,
      JSON.stringify({ accessToken: 'tok-1', refreshToken: 'ref-1', expiresAt: 9999999999999 }),
    );

    // Changing URL tombstones old contentId and clears extSession.
    h.publishDelete.mockClear();
    const updated = store.updateSource(added.id, { url: 'https://new.example.com' });
    expect(updated?.contentId).not.toBe(oldContentId);
    expect(h.publishDelete).toHaveBeenCalledWith('search_source', oldContentId);
    expect(localStorage.getItem(`bookroom:extSession:${added.id}`)).toBeNull();

    // Remote credential rotation clears extSession; name-only remote update keeps it.
    localStorage.setItem(
      `bookroom:extSession:${added.id}`,
      JSON.stringify({ accessToken: 'tok-2', refreshToken: 'ref-2', expiresAt: 9999999999999 }),
    );
    store.applyRemoteSource({
      ...updated!,
      name: 'Renamed Only',
    });
    expect(localStorage.getItem(`bookroom:extSession:${added.id}`)).not.toBeNull();

    store.applyRemoteSource({
      ...updated!,
      password: 'new-password',
    });
    expect(localStorage.getItem(`bookroom:extSession:${added.id}`)).toBeNull();

    // Remote soft delete clears extSession.
    localStorage.setItem(
      `bookroom:extSession:${added.id}`,
      JSON.stringify({ accessToken: 'tok-3', refreshToken: 'ref-3', expiresAt: 9999999999999 }),
    );
    store.softDeleteByContentId(updated!.contentId!);
    expect(localStorage.getItem(`bookroom:extSession:${added.id}`)).toBeNull();
  });

  test('JSON import update preserves credentials & sortOrder when omitted and clears only on explicit anonymous=true (CLI-P1-06)', () => {
    const store = useSearchSourceStore.getState();
    const added = store.addSource({
      name: 'Auth Hub',
      url: 'https://hub.example.com',
      username: 'alice',
      password: 'secret',
      anonymous: false,
      sortOrder: 3,
      selectedSubSources: ['sub:a'],
    });

    // Export without credentials, rename in JSON, re-import -> credentials and sortOrder survive.
    const exported = JSON.parse(exportSearchSourcesToJson([added], false)) as Array<
      Record<string, unknown>
    >;
    exported[0]!['name'] = 'Auth Hub Renamed';
    const preview = buildSearchSourceImportPreview(
      JSON.stringify(exported),
      useSearchSourceStore.getState().sources,
    );
    expect(preview.items[0]?.status).toBe('update');
    applySearchSourceImportItems(preview.items);

    const afterUpdate = useSearchSourceStore.getState().findByContentId(added.contentId!);
    expect(afterUpdate?.name).toBe('Auth Hub Renamed');
    expect(afterUpdate?.username).toBe('alice');
    expect(afterUpdate?.password).toBe('secret');
    expect(afterUpdate?.anonymous).toBe(false);
    expect(afterUpdate?.sortOrder).toBe(3);

    // Explicit anonymous: true clears local credentials AND emits clearedFields on replica publish.
    h.publishUpsert.mockClear();
    const previewAnon = buildSearchSourceImportPreview(
      JSON.stringify([{ name: 'Public Hub', url: 'https://hub.example.com', anonymous: true }]),
      useSearchSourceStore.getState().sources,
    );
    expect(previewAnon.items[0]?.status).toBe('update');
    applySearchSourceImportItems(previewAnon.items);

    const afterAnon = useSearchSourceStore.getState().findByContentId(added.contentId!);
    expect(afterAnon?.anonymous).toBe(true);
    expect(afterAnon?.username).toBeUndefined();
    expect(afterAnon?.password).toBeUndefined();
    expect(h.publishUpsert).toHaveBeenLastCalledWith(
      'search_source',
      expect.objectContaining({ anonymous: true }),
      added.contentId,
      added.reincarnation,
      ['username', 'password'],
      expect.any(Array),
    );
  });
});

describe('backupService & AuthContext account cleanup', () => {
  test('sanitizeSettingsForBackup strips searchSources credentials unless includeCredentials is true', () => {
    const input = {
      ...h.settings,
      searchSources: [
        {
          id: 's1',
          name: 'Src',
          url: 'https://src.example.com',
          enabled: true,
          anonymous: false,
          username: 'u1',
          password: 'p1',
        },
      ],
    } as SystemSettings;

    const sanitized = sanitizeSettingsForBackup(input, { includeCredentials: false });
    expect(sanitized.searchSources?.[0]?.username).toBeUndefined();
    expect(sanitized.searchSources?.[0]?.password).toBeUndefined();
    expect(sanitized.searchSources?.[0]?.url).toBe('https://src.example.com');

    const withCreds = sanitizeSettingsForBackup(input, { includeCredentials: true });
    expect(withCreds.searchSources?.[0]?.username).toBe('u1');
    expect(withCreds.searchSources?.[0]?.password).toBe('p1');
  });

  test('cleanupBookRoomAccountData locks crypto, invalidates keys, clears external sessions & ciphers', () => {
    localStorage.setItem(
      'bookroom:extSession:s1',
      JSON.stringify({ accessToken: 't', expiresAt: 9999999999999 }),
    );
    h.settings.searchSources = [
      {
        id: 's1',
        name: 'Src',
        url: 'https://src.example.com',
        enabled: true,
        anonymous: false,
        lastSeenCipher: { password: 'cipher-1' },
      },
    ];

    cleanupBookRoomAccountData();

    expect(h.clearExtSessions).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem('bookroom:extSession:s1')).toBeNull();
    expect(h.lockCrypto).toHaveBeenCalledTimes(1);
    expect(h.invalidateKeys).toHaveBeenCalledTimes(1);
    expect(h.clearSample).toHaveBeenCalledTimes(1);
    expect(h.resetReplicaPull).toHaveBeenCalledTimes(1);
    expect(h.settings.searchSources?.[0]?.lastSeenCipher).toBeUndefined();
  });
});
