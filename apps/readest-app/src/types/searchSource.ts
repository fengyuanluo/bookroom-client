import type {
  ChallengeKind,
  RecommendedSearchSourceAuthMode,
  SubSource as ContractSubSource,
  SubSourceKind,
  SubSourceListResponse as ContractSubSourceListResponse,
  SubSourceStatus,
} from '@/services/bookroom/contract.gen';

export type { ChallengeKind, SubSourceKind, SubSourceStatus };

export type RemoteSubSourceKind = SubSourceKind | (string & {});

export type RemoteSubSource = Omit<ContractSubSource, 'kind'> & {
  kind: RemoteSubSourceKind;
};

export type RemoteSubSourceList = Omit<ContractSubSourceListResponse, 'items'> & {
  items: RemoteSubSource[];
};

export type SearchSourceAuthMode = RecommendedSearchSourceAuthMode;

export interface SearchSource {
  id: string;
  contentId?: string;
  name: string;
  url: string;
  group?: string;
  enabled: boolean;
  anonymous: boolean;
  /** Explicit authentication mode: public, static Bearer token, account login, or primary-delegated token. */
  authMode?: SearchSourceAuthMode;
  /** Static Bearer token for `authMode: 'token'` (device-local; never synced in plaintext). */
  apiToken?: string;
  /** Primary server recommendation ID for `authMode: 'delegated'`. */
  recommendedId?: string;
  allowSelfSignedCert?: boolean;
  viaProxy?: boolean;
  username?: string;
  password?: string;
  /** Optional subset of remote sub-source IDs; undefined or empty = all sub-sources enabled. */
  selectedSubSources?: string[];
  addedAt?: number;
  sortOrder?: number;
  deletedAt?: number;
  reincarnation?: string;
  lastSeenCipher?: Record<string, string>;
}

const VALID_AUTH_MODES = new Set<SearchSourceAuthMode>([
  'public',
  'token',
  'account',
  'delegated',
]);

/**
 * Resolve the effective authentication mode for a SearchSource, preserving
 * backward compatibility with legacy sources that only set `anonymous` + credentials.
 */
export function resolveSearchSourceAuthMode(
  source: Pick<
    SearchSource,
    'authMode' | 'anonymous' | 'apiToken' | 'username' | 'password' | 'recommendedId'
  >,
): SearchSourceAuthMode {
  if (source.authMode && VALID_AUTH_MODES.has(source.authMode)) {
    return source.authMode;
  }
  if (!source.anonymous) {
    if (source.recommendedId?.trim()) return 'delegated';
    if (source.apiToken?.trim()) return 'token';
    if (source.username?.trim() || source.password) return 'account';
  }
  return 'public';
}
