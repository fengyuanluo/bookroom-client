// Hand-off from search / explore result lists to the book information page, mirroring how
// 阅读Sigma (legado-E) `ui/book/search/SearchActivity.kt` / `ui/book/explore/ExploreShowActivity.kt`
// open `ui/book/info/BookInfoActivity.kt` (https://github.com/Luoyacheng/legado-E, GPL-3.0).
// The clicked work (with every origin the result carried, used by 换源) is stored in
// sessionStorage keyed by its work key; the URL stays a plain deep link that works without it.

import { getBaseUrl } from '@/services/environment';
import * as bookroomSession from '@/services/bookroom/session';
import {
  isAudioDiscoverWork,
  type DiscoverMergedWork,
  type DiscoverOriginHit,
} from '@/services/bookroom/discoverApi';

const HANDOFF_PREFIX = 'legado-book-handoff:';
const HANDOFF_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_HANDOFF_ENTRIES = 50;

export const LIBRARY_SOURCE_ID = 'library';
export type HandoffMediaKind = 'text' | 'audio';

interface StoredBookHandoff {
  scope: string;
  savedAt: number;
  work: DiscoverMergedWork;
}

const normalizeScopeBase = (raw: string | null | undefined): string => {
  if (!raw) return 'local';
  const trimmed = raw.trim().replace(/\/+$/, '');
  return trimmed || 'local';
};

const currentHandoffScope = (): string => {
  const configured = bookroomSession.getServerUrl?.();
  const base = normalizeScopeBase(configured || getBaseUrl?.());
  const uid = bookroomSession.getSession?.()?.user?.id || 'anon';
  return `${uid}@${base}`;
};

const handoffMediaKind = (
  work: Pick<DiscoverMergedWork, 'sourceType' | 'format' | 'origins'>,
): HandoffMediaKind => (isAudioDiscoverWork(work) ? 'audio' : 'text');

const buildScopedHandoffKey = (scope: string, key: string, media: HandoffMediaKind): string =>
  `${HANDOFF_PREFIX}${scope}\0${key}\0${media}`;

const clearHandoffs = () => {
  try {
    const keys: string[] = [];
    for (let i = 0; i < sessionStorage.length; i++) {
      const k = sessionStorage.key(i);
      if (k && k.startsWith(HANDOFF_PREFIX)) keys.push(k);
    }
    for (const k of keys) sessionStorage.removeItem(k);
  } catch {}
};

try {
  if (typeof bookroomSession.onAccountReset === 'function') {
    bookroomSession.onAccountReset(() => {
      clearHandoffs();
    });
  }
} catch {
  // Partial unit-test mocks may omit onAccountReset.
}

function collectHandoffEntries(now: number): Array<{ key: string; savedAt: number }> {
  const live: Array<{ key: string; savedAt: number }> = [];
  const toRemove: string[] = [];
  for (let i = 0; i < sessionStorage.length; i++) {
    const k = sessionStorage.key(i);
    if (!k || !k.startsWith(HANDOFF_PREFIX)) continue;
    const raw = sessionStorage.getItem(k);
    if (!raw) {
      toRemove.push(k);
      continue;
    }
    try {
      const parsed = JSON.parse(raw) as Partial<StoredBookHandoff>;
      if (
        !parsed ||
        typeof parsed.scope !== 'string' ||
        !parsed.work ||
        typeof parsed.savedAt !== 'number' ||
        now - parsed.savedAt > HANDOFF_TTL_MS
      ) {
        toRemove.push(k);
        continue;
      }
      live.push({ key: k, savedAt: parsed.savedAt });
    } catch {
      toRemove.push(k);
    }
  }
  for (const k of toRemove) {
    sessionStorage.removeItem(k);
  }
  return live;
}

function evictOldestHandoffs(
  entries: Array<{ key: string; savedAt: number }>,
  keepCount: number,
  preserveKey?: string,
): void {
  const candidates = entries
    .filter((e) => e.key !== preserveKey)
    .sort((a, b) => a.savedAt - b.savedAt);
  const removeCount = Math.max(0, candidates.length - Math.max(0, keepCount));
  for (let i = 0; i < removeCount; i++) {
    const item = candidates[i];
    if (item) sessionStorage.removeItem(item.key);
  }
}

export function saveBookHandoff(work: DiscoverMergedWork): void {
  try {
    const now = Date.now();
    const scope = currentHandoffScope();
    const media = handoffMediaKind(work);
    const storageKey = buildScopedHandoffKey(scope, work.key, media);
    const payload: StoredBookHandoff = {
      scope,
      savedAt: now,
      work,
    };
    const serialized = JSON.stringify(payload);

    const live = collectHandoffEntries(now);
    if (live.length >= MAX_HANDOFF_ENTRIES) {
      evictOldestHandoffs(live, MAX_HANDOFF_ENTRIES - 1, storageKey);
    }

    try {
      sessionStorage.setItem(storageKey, serialized);
    } catch {
      // QuotaExceededError (or similar storage pressure): evict oldest entries and retry once.
      const remaining = collectHandoffEntries(now);
      const targetKeep = Math.floor(remaining.length / 2);
      evictOldestHandoffs(remaining, targetKeep, storageKey);
      try {
        sessionStorage.setItem(storageKey, serialized);
      } catch {
        evictOldestHandoffs(remaining, 0, storageKey);
        sessionStorage.setItem(storageKey, serialized);
      }
    }
  } catch {
    /* best effort: the deep link still works with a single origin */
  }
}

function readScopedHandoffEntry(
  storageKey: string,
  expectedKey: string,
  expectedScope: string,
  expectedMedia?: HandoffMediaKind,
): DiscoverMergedWork | null {
  const raw = sessionStorage.getItem(storageKey);
  if (!raw) return null;
  let parsed: Partial<StoredBookHandoff>;
  try {
    parsed = JSON.parse(raw) as Partial<StoredBookHandoff>;
  } catch {
    sessionStorage.removeItem(storageKey);
    return null;
  }
  // Reject unscoped legacy entries (must carry explicit scope + work wrapper).
  if (!parsed || !parsed.work || typeof parsed.scope !== 'string') {
    return null;
  }
  if (parsed.scope !== expectedScope) {
    return null;
  }
  if (typeof parsed.savedAt === 'number' && Date.now() - parsed.savedAt > HANDOFF_TTL_MS) {
    sessionStorage.removeItem(storageKey);
    return null;
  }
  const w = parsed.work;
  if (!w || typeof w.key !== 'string' || w.key !== expectedKey || !Array.isArray(w.origins)) {
    return null;
  }
  if (expectedMedia && handoffMediaKind(w) !== expectedMedia) {
    return null;
  }
  return w;
}

export function loadBookHandoff(
  key: string | null | undefined,
  media?: HandoffMediaKind,
): DiscoverMergedWork | null {
  if (!key) return null;
  try {
    const scope = currentHandoffScope();
    const candidates = media
      ? [buildScopedHandoffKey(scope, key, media), `${HANDOFF_PREFIX}${key}`]
      : [
          buildScopedHandoffKey(scope, key, 'text'),
          buildScopedHandoffKey(scope, key, 'audio'),
          `${HANDOFF_PREFIX}${key}`,
        ];
    for (const storageKey of candidates) {
      const hit = readScopedHandoffEntry(storageKey, key, scope, media);
      if (hit) return hit;
    }
    return null;
  } catch {
    return null;
  }
}

/** Online origins that can be opened, imported or switched to (换源). */
export function remoteOrigins(work: Pick<DiscoverMergedWork, 'origins'>): DiscoverOriginHit[] {
  return work.origins.filter((o) => o.sourceId !== LIBRARY_SOURCE_ID && Boolean(o.bookUrl));
}

export function bookInfoHref(
  work: DiscoverMergedWork,
  origin: DiscoverOriginHit | undefined = remoteOrigins(work)[0],
): string | null {
  const params = new URLSearchParams();
  if (origin?.bookUrl) {
    params.set('source', origin.sourceId);
    params.set('url', origin.bookUrl);
  } else if (work.workId) {
    params.set('work', work.workId);
  } else {
    return null;
  }
  params.set('key', work.key);
  params.set('media', handoffMediaKind(work));
  return `/book?${params.toString()}`;
}

/**
 * Opens the book information page for a result row. Returns false when the work has neither an
 * online origin nor a library work id (nothing to show).
 */
export function openBookInfo(
  router: { push: (href: string) => void },
  work: DiscoverMergedWork,
): boolean {
  const href = bookInfoHref(work);
  if (!href) return false;
  saveBookHandoff(work);
  router.push(href);
  return true;
}
