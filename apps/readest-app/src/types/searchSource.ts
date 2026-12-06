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
  addedAt?: number;
  sortOrder?: number;
  deletedAt?: number;
  reincarnation?: string;
  lastSeenCipher?: Record<string, string>;
}
