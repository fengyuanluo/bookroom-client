import { md5 } from '@/utils/md5';
import { normalizeServerUrl } from '@/services/bookroom/session';
import type { SearchSource, SearchSourceAuthMode } from '@/types/searchSource';
import type { ReplicaAdapter } from '@/services/sync/replicaRegistry';
import type { FieldsObject, ReplicaRow } from '@/types/replica';
import { defaultComputeId, unwrap } from './helpers';

export const SEARCH_SOURCE_KIND = 'search_source';
export const SEARCH_SOURCE_SCHEMA_VERSION = 1;

const VALID_AUTH_MODES = new Set<SearchSourceAuthMode>([
  'public',
  'token',
  'account',
  'delegated',
]);

const parseAuthMode = (raw: unknown): SearchSourceAuthMode | undefined =>
  typeof raw === 'string' && VALID_AUTH_MODES.has(raw as SearchSourceAuthMode)
    ? (raw as SearchSourceAuthMode)
    : undefined;

interface UnwrappedSearchSourceFields {
  name?: string;
  url?: string;
  group?: string;
  enabled?: boolean;
  anonymous?: boolean;
  authMode?: SearchSourceAuthMode;
  recommendedId?: string;
  allowSelfSignedCert?: boolean;
  viaProxy?: boolean;
  selectedSubSources?: string[];
  addedAt?: number;
  sortOrder?: number;
  username?: string;
  password?: string;
}

const normalizeSelectedSubSources = (raw: unknown): string[] | undefined => {
  if (!Array.isArray(raw)) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string') continue;
    const trimmed = entry.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out.length > 0 ? out : undefined;
};

const normalizeSelectedSubSourcesPresence = (raw: unknown): string[] | undefined => {
  if (!Array.isArray(raw)) return undefined;
  return normalizeSelectedSubSources(raw) ?? [];
};

export const normalizeSearchSourceUrl = (url: string): string => {
  const trimmed = url.trim();
  if (!trimmed) return '';
  try {
    return normalizeServerUrl(trimmed);
  } catch {
    return trimmed.replace(/\/+$/, '');
  }
};

/**
 * Stable cross-device identity for a search source.
 * Computed from normalized URL so trailing-slash/case differences converge.
 */
export const computeSearchSourceContentId = (url: string): string =>
  md5(`search_source:${normalizeSearchSourceUrl(url).toLowerCase()}`);

const unwrapSearchSourceFields = (fields: FieldsObject): UnwrappedSearchSourceFields => {
  const name = unwrap(fields['name']);
  const url = unwrap(fields['url']);
  const group = unwrap(fields['group']);
  const enabled = unwrap(fields['enabled']);
  const anonymous = unwrap(fields['anonymous']);
  const authMode = parseAuthMode(unwrap(fields['authMode']));
  const recommendedId = unwrap(fields['recommendedId']);
  const allowSelfSignedCert = unwrap(fields['allowSelfSignedCert']);
  const viaProxy = unwrap(fields['viaProxy']);
  const selectedSubSources = unwrap(fields['selectedSubSources']);
  const addedAt = unwrap(fields['addedAt']);
  const sortOrder = unwrap(fields['sortOrder']);
  const username = unwrap(fields['username']);
  const password = unwrap(fields['password']);
  return {
    name: typeof name === 'string' ? name : undefined,
    url: typeof url === 'string' ? url : undefined,
    group: typeof group === 'string' ? group : undefined,
    enabled: typeof enabled === 'boolean' ? enabled : undefined,
    anonymous: typeof anonymous === 'boolean' ? anonymous : undefined,
    authMode,
    recommendedId:
      typeof recommendedId === 'string' && recommendedId.length > 0 ? recommendedId : undefined,
    allowSelfSignedCert: typeof allowSelfSignedCert === 'boolean' ? allowSelfSignedCert : undefined,
    viaProxy: typeof viaProxy === 'boolean' ? viaProxy : undefined,
    selectedSubSources: normalizeSelectedSubSourcesPresence(selectedSubSources),
    addedAt: typeof addedAt === 'number' ? addedAt : undefined,
    sortOrder: typeof sortOrder === 'number' ? sortOrder : undefined,
    username: typeof username === 'string' ? username : undefined,
    password: typeof password === 'string' ? password : undefined,
  };
};

export const searchSourceAdapter: ReplicaAdapter<SearchSource> = {
  kind: SEARCH_SOURCE_KIND,
  schemaVersion: SEARCH_SOURCE_SCHEMA_VERSION,

  pack(source: SearchSource): Record<string, unknown> {
    const fields: Record<string, unknown> = {
      name: source.name,
      url: normalizeSearchSourceUrl(source.url) || source.url.trim(),
      enabled: source.enabled,
      anonymous: source.anonymous,
      addedAt: source.addedAt ?? Date.now(),
    };
    if (source.group !== undefined && source.group !== '') {
      fields['group'] = source.group;
    }
    if (source.authMode !== undefined) {
      fields['authMode'] = source.authMode;
    }
    if (source.recommendedId !== undefined && source.recommendedId !== '') {
      fields['recommendedId'] = source.recommendedId;
    }
    if (source.allowSelfSignedCert !== undefined) {
      fields['allowSelfSignedCert'] = source.allowSelfSignedCert;
    }
    if (source.viaProxy !== undefined) {
      fields['viaProxy'] = source.viaProxy;
    }
    if (source.sortOrder !== undefined) {
      fields['sortOrder'] = source.sortOrder;
    }
    fields['selectedSubSources'] = normalizeSelectedSubSources(source.selectedSubSources) ?? [];
    // Never emit empty strings for encrypted credentials so locked/unedited saves
    // never bypass replicaCryptoMiddleware or overwrite remote ciphertext with "".
    if (source.username !== undefined && source.username !== '') {
      fields['username'] = source.username;
    }
    if (source.password !== undefined && source.password !== '') {
      fields['password'] = source.password;
    }
    return fields;
  },

  unpack(fields: Record<string, unknown>): SearchSource {
    const username =
      typeof fields['username'] === 'string' && fields['username'].length > 0
        ? fields['username']
        : undefined;
    const password =
      typeof fields['password'] === 'string' && fields['password'].length > 0
        ? fields['password']
        : undefined;
    const authMode = parseAuthMode(fields['authMode']);
    const recommendedId =
      typeof fields['recommendedId'] === 'string' && fields['recommendedId'].length > 0
        ? fields['recommendedId']
        : undefined;
    return {
      id: '',
      name: String(fields['name'] ?? ''),
      url: String(fields['url'] ?? ''),
      group: typeof fields['group'] === 'string' && fields['group'] ? fields['group'] : undefined,
      enabled: fields['enabled'] !== false,
      anonymous:
        typeof fields['anonymous'] === 'boolean' ? fields['anonymous'] : !username && !password,
      ...(authMode ? { authMode } : {}),
      ...(recommendedId ? { recommendedId } : {}),
      allowSelfSignedCert:
        typeof fields['allowSelfSignedCert'] === 'boolean'
          ? fields['allowSelfSignedCert']
          : undefined,
      viaProxy: typeof fields['viaProxy'] === 'boolean' ? fields['viaProxy'] : undefined,
      selectedSubSources: normalizeSelectedSubSources(fields['selectedSubSources']),
      addedAt: fields['addedAt'] !== undefined ? Number(fields['addedAt']) : undefined,
      sortOrder: fields['sortOrder'] !== undefined ? Number(fields['sortOrder']) : undefined,
      username,
      password,
    };
  },

  computeId: defaultComputeId,

  unpackRow(row: ReplicaRow): SearchSource | null {
    const fields = unwrapSearchSourceFields(row.fields_jsonb);
    if (!fields.name || !fields.url) return null;
    const source: SearchSource = {
      id: row.replica_id,
      contentId: row.replica_id,
      name: fields.name,
      url: fields.url,
      enabled: fields.enabled ?? true,
      anonymous: fields.anonymous ?? (!fields.username && !fields.password),
    };
    if (fields.group !== undefined) source.group = fields.group;
    if (fields.authMode !== undefined) source.authMode = fields.authMode;
    if (fields.recommendedId !== undefined) source.recommendedId = fields.recommendedId;
    if (fields.allowSelfSignedCert !== undefined) {
      source.allowSelfSignedCert = fields.allowSelfSignedCert;
    }
    if (fields.viaProxy !== undefined) {
      source.viaProxy = fields.viaProxy;
    }
    if (fields.selectedSubSources !== undefined) {
      source.selectedSubSources = fields.selectedSubSources;
    }
    if (fields.addedAt !== undefined) source.addedAt = fields.addedAt;
    if (fields.sortOrder !== undefined) source.sortOrder = fields.sortOrder;
    if (fields.username !== undefined) source.username = fields.username;
    if (fields.password !== undefined) source.password = fields.password;
    if (row.reincarnation) source.reincarnation = row.reincarnation;
    return source;
  },

  encryptedFields: ['username', 'password'] as const,
};
