import { getFeed } from 'foliate-js/opds.js';
import type {
  OPDSBaseLink,
  OPDSFeed,
  OPDSGroup,
  OPDSNavigationItem,
  OPDSPublication,
} from '@/types/opds';
import { REL } from '@/types/opds';
import { looksLikeXMLContent, parseOPDSXML, resolveURL } from './opdsUtils';

export function linkHasRel(link: OPDSBaseLink, targetRel: string): boolean {
  if (!link.rel) return false;
  return Array.isArray(link.rel) ? link.rel.includes(targetRel) : link.rel === targetRel;
}

export function getNextPageHref(feed?: OPDSFeed): string | undefined {
  if (!feed?.links) return undefined;
  const link = feed.links.find((l) => linkHasRel(l, 'next') && Boolean(l.href?.trim()));
  return link?.href?.trim() || undefined;
}

function absolutizeLinkList<T extends OPDSBaseLink>(
  links: T[] | undefined,
  baseURL: string,
): T[] | undefined {
  if (!links || !baseURL) return links;
  return links.map((link) =>
    link.href ? { ...link, href: resolveURL(link.href, baseURL) } : link,
  );
}

function absolutizePublication(pub: OPDSPublication, baseURL: string): OPDSPublication {
  if (!baseURL) return pub;
  return {
    ...pub,
    links: absolutizeLinkList(pub.links, baseURL) ?? [],
    images: absolutizeLinkList(pub.images, baseURL) ?? [],
  };
}

function absolutizeGroup(group: OPDSGroup, baseURL: string): OPDSGroup {
  if (!baseURL) return group;
  return {
    ...group,
    links: absolutizeLinkList(group.links, baseURL) ?? [],
    navigation: absolutizeLinkList(group.navigation, baseURL) as OPDSNavigationItem[] | undefined,
    publications: group.publications?.map((pub) => absolutizePublication(pub, baseURL)),
  };
}

export function absolutizeFeed(feed: OPDSFeed, baseURL: string): OPDSFeed {
  if (!baseURL) return feed;
  return {
    ...feed,
    links: absolutizeLinkList(feed.links, baseURL) ?? [],
    navigation: absolutizeLinkList(feed.navigation, baseURL) as OPDSNavigationItem[] | undefined,
    publications: feed.publications?.map((pub) => absolutizePublication(pub, baseURL)),
    groups: feed.groups?.map((group) => absolutizeGroup(group, baseURL)),
  };
}

export function getPublicationDedupKey(pub: OPDSPublication, baseURL = ''): string | null {
  const id = pub.metadata?.id?.trim();
  if (id) return `id:${id}`;

  const links = pub.links ?? [];
  const preferredLink =
    links.find((l) => l.href && linkHasRel(l, 'self')) ??
    links.find((l) => {
      if (!l.href) return false;
      const rels = Array.isArray(l.rel) ? l.rel : [l.rel ?? ''];
      return rels.some((r) => r.startsWith(REL.ACQ));
    }) ??
    links.find((l) => Boolean(l.href?.trim()));

  if (preferredLink?.href?.trim()) {
    const raw = preferredLink.href.trim();
    const resolved = baseURL ? resolveURL(raw, baseURL) : raw;
    return `href:${resolved}`;
  }

  const imageHref = pub.images?.find((img) => Boolean(img.href?.trim()))?.href?.trim();
  if (pub.metadata?.title && imageHref) {
    const resolvedImg = baseURL ? resolveURL(imageHref, baseURL) : imageHref;
    return `title-img:${pub.metadata.title}::${resolvedImg}`;
  }

  return null;
}

function appendUniquePublications(
  existing: OPDSPublication[],
  incoming: OPDSPublication[],
  existingBaseURL: string,
  incomingBaseURL: string,
): { merged: OPDSPublication[]; addedCount: number } {
  if (incoming.length === 0) return { merged: existing, addedCount: 0 };

  const seen = new Set<string>();
  for (const pub of existing) {
    const key = getPublicationDedupKey(pub, existingBaseURL);
    if (key) seen.add(key);
  }

  const merged = [...existing];
  let addedCount = 0;
  for (const pub of incoming) {
    const key = getPublicationDedupKey(pub, incomingBaseURL);
    if (key && seen.has(key)) continue;
    if (key) seen.add(key);
    merged.push(pub);
    addedCount += 1;
  }
  return { merged, addedCount };
}

function mergeLinkNext(
  currentLinks: OPDSFeed['links'],
  nextLinks: OPDSFeed['links'] | undefined,
  nextBaseURL: string,
  visitedUrls?: ReadonlySet<string>,
): OPDSFeed['links'] {
  const withoutNext = (currentLinks ?? []).filter((link) => !linkHasRel(link, 'next'));
  const incomingNext = (nextLinks ?? []).filter((link) => {
    if (!linkHasRel(link, 'next') || !link.href?.trim()) return false;
    if (!visitedUrls) return true;
    const resolved = nextBaseURL ? resolveURL(link.href.trim(), nextBaseURL) : link.href.trim();
    return !visitedUrls.has(resolved);
  });
  return [...withoutNext, ...incomingNext];
}

function findMatchingGroupIndex(
  groups: OPDSGroup[],
  incoming: OPDSGroup,
  incomingTotalCount: number,
  currentBaseURL: string,
  incomingBaseURL: string,
): number {
  const title = incoming.metadata?.title?.trim();
  if (title) {
    const byTitle = groups.findIndex((g) => g.metadata?.title?.trim() === title);
    if (byTitle >= 0) return byTitle;
  }
  const incSelf = incoming.links?.find((l) => l.href && linkHasRel(l, 'self'))?.href;
  if (incSelf) {
    const resolvedIncSelf = incomingBaseURL ? resolveURL(incSelf, incomingBaseURL) : incSelf;
    const bySelf = groups.findIndex((g) => {
      const curSelf = g.links?.find((l) => l.href && linkHasRel(l, 'self'))?.href;
      if (!curSelf) return false;
      const resolvedCurSelf = currentBaseURL ? resolveURL(curSelf, currentBaseURL) : curSelf;
      return resolvedCurSelf === resolvedIncSelf;
    });
    if (bySelf >= 0) return bySelf;
  }
  if (groups.length === 1 && incomingTotalCount === 1) {
    return 0;
  }
  return -1;
}

/**
 * Parse an OPDS XML or OPDS 2.0 JSON feed response body into an `OPDSFeed`.
 * Returns `null` when the payload is not a valid feed document.
 */
export function parseOPDSFeedText(text: string): OPDSFeed | null {
  if (looksLikeXMLContent(text)) {
    const doc = parseOPDSXML(text);
    if (doc.documentElement?.localName !== 'feed') return null;
    return getFeed(doc) as OPDSFeed;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const candidate = parsed as Partial<OPDSFeed>;
  if (!candidate.metadata && !candidate.links && !candidate.publications && !candidate.groups) {
    return null;
  }
  return candidate as OPDSFeed;
}

/**
 * Merge a subsequent paginated OPDS feed page into `current`:
 * - Absolutizes incoming links/publications/groups against `nextBaseURL`
 * - Deduplicates & appends publications (`metadata.id` or `href`) on top-level and matching groups
 * - Replaces active `rel="next"` links with the new page's unvisited `rel="next"` links
 */
export function mergeOPDSFeedPage(
  current: OPDSFeed,
  currentBaseURL: string,
  nextPage: OPDSFeed,
  nextBaseURL: string,
  visitedUrls?: ReadonlySet<string>,
): { feed: OPDSFeed; appendedCount: number } {
  const effectiveNextBase = nextBaseURL || currentBaseURL;
  const absolutizedNext = absolutizeFeed(nextPage, effectiveNextBase);

  let appendedCount = 0;

  let mergedPublications = current.publications;
  if (absolutizedNext.publications && absolutizedNext.publications.length > 0) {
    const res = appendUniquePublications(
      current.publications ?? [],
      absolutizedNext.publications,
      currentBaseURL,
      effectiveNextBase,
    );
    mergedPublications = res.merged;
    appendedCount += res.addedCount;
  }

  let mergedGroups = current.groups;
  if (absolutizedNext.groups && absolutizedNext.groups.length > 0) {
    const nextGroups = (current.groups ?? []).map((g) => ({ ...g }));
    for (const incGroup of absolutizedNext.groups) {
      const idx = findMatchingGroupIndex(
        nextGroups,
        incGroup,
        absolutizedNext.groups.length,
        currentBaseURL,
        effectiveNextBase,
      );
      if (idx >= 0) {
        const target = nextGroups[idx]!;
        const res = appendUniquePublications(
          target.publications ?? [],
          incGroup.publications ?? [],
          currentBaseURL,
          effectiveNextBase,
        );
        appendedCount += res.addedCount;
        nextGroups[idx] = {
          ...target,
          links: mergeLinkNext(target.links ?? [], incGroup.links, effectiveNextBase, visitedUrls),
          publications: res.merged,
        };
      } else {
        appendedCount += incGroup.publications?.length ?? 0;
        nextGroups.push(incGroup);
      }
    }
    mergedGroups = nextGroups;
  }

  const nextLinks = mergeLinkNext(
    current.links ?? [],
    absolutizedNext.links,
    effectiveNextBase,
    visitedUrls,
  );

  return {
    feed: {
      ...current,
      links: nextLinks,
      publications: mergedPublications,
      groups: mergedGroups,
    },
    appendedCount,
  };
}
