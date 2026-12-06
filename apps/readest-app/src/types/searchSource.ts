export type RemoteSubSourceKind =
  | 'library'
  | 'catalog'
  | 'legado'
  | 'opds'
  | 'custom'
  | (string & {});

export interface RemoteSubSource {
  id: string;
  name: string;
  group?: string;
  kind: RemoteSubSourceKind;
  enabled: boolean;
  supportsSearch: boolean;
  supportsExplore: boolean;
  description?: string;
  formats?: string[];
  weight?: number;
  hasLogin?: boolean;
}

export interface RemoteSubSourceList {
  items: RemoteSubSource[];
  groups?: string[];
  total: number;
}

export interface SearchSource {
  id: string;
  contentId?: string;
  name: string;
  url: string;
  group?: string;
  enabled: boolean;
  anonymous: boolean;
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
