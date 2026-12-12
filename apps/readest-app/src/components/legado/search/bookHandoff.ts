// Hand-off from search / explore result lists to the book information page, mirroring how
// 阅读Sigma (legado-E) `ui/book/search/SearchActivity.kt` / `ui/book/explore/ExploreShowActivity.kt`
// open `ui/book/info/BookInfoActivity.kt` (https://github.com/Luoyacheng/legado-E, GPL-3.0).
// The clicked work (with every origin the result carried, used by 换源) is stored in
// sessionStorage keyed by its work key; the URL stays a plain deep link that works without it.

import type { DiscoverMergedWork, DiscoverOriginHit } from '@/services/bookroom/discoverApi';

const HANDOFF_PREFIX = 'legado-book-handoff:';

export const LIBRARY_SOURCE_ID = 'library';

export function saveBookHandoff(work: DiscoverMergedWork): void {
  try {
    sessionStorage.setItem(HANDOFF_PREFIX + work.key, JSON.stringify(work));
  } catch {
    /* best effort: the deep link still works with a single origin */
  }
}

export function loadBookHandoff(key: string | null | undefined): DiscoverMergedWork | null {
  if (!key) return null;
  try {
    const raw = sessionStorage.getItem(HANDOFF_PREFIX + key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as DiscoverMergedWork;
    return parsed && typeof parsed.key === 'string' && Array.isArray(parsed.origins)
      ? parsed
      : null;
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
