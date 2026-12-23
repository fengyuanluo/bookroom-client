import type { Book } from '@/types/book';
import type { SystemSettings } from '@/types/settings';
import type { EnvConfigType } from '@/services/environment';
import {
  fetchServerShelfList,
  setServerShelfVisibility,
  type ServerShelf,
  type ServerShelfList,
} from '@/services/bookroom/api';
import { getSession } from '@/services/bookroom/session';
import { useSettingsStore } from '@/store/settingsStore';
import { eventDispatcher } from '@/utils/event';
import { stubTranslation as _ } from '@/utils/misc';

export interface ApplyShelfVisibilityOptions {
  signal?: AbortSignal;
  errorMessage?: string;
}

export interface HiddenShelfEntry {
  path: string;
  name: string;
  depth: number;
  count: number;
  hiddenDirectly: boolean;
  hidingAncestor: string | null;
}

const compareShelfPaths = (a: string, b: string): number => {
  const segA = a.split('/');
  const segB = b.split('/');
  const len = Math.min(segA.length, segB.length);
  for (let i = 0; i < len; i++) {
    const cmp = segA[i]!.localeCompare(segB[i]!);
    if (cmp !== 0) return cmp;
  }
  return segA.length - segB.length;
};

const arraysEqual = (a: readonly string[], b: readonly string[]): boolean => {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
};

/**
 * Mirrors BookRoom server `store.NormalizeShelf`: split by `/`, trim each
 * segment, drop empty segments, and rejoin with `/`.
 */
export const normalizeShelfPath = (raw: string): string =>
  raw
    .split('/')
    .map((segment) => segment.trim())
    .filter(Boolean)
    .join('/');

/**
 * Normalize, deduplicate, and lexicographically sort directly hidden shelf paths.
 */
export const normalizeHiddenShelves = (paths?: readonly string[]): string[] => {
  if (!paths || paths.length === 0) return [];
  const unique = new Set<string>();
  for (const raw of paths) {
    const norm = normalizeShelfPath(raw);
    if (norm) unique.add(norm);
  }
  return [...unique].sort();
};

/**
 * True when `path` itself is explicitly stored in `hiddenShelves`.
 */
export const isShelfDirectlyHidden = (path: string, hiddenShelves?: readonly string[]): boolean => {
  const norm = normalizeShelfPath(path);
  if (!norm || !hiddenShelves?.length) return false;
  for (const raw of hiddenShelves) {
    if (normalizeShelfPath(raw) === norm) return true;
  }
  return false;
};

/**
 * True when `path` is hidden directly or via any ancestor prefix in `hiddenShelves`.
 */
export const isShelfHidden = (path: string, hiddenShelves?: readonly string[]): boolean => {
  const norm = normalizeShelfPath(path);
  if (!norm || !hiddenShelves?.length) return false;
  for (const raw of hiddenShelves) {
    const hidden = normalizeShelfPath(raw);
    if (hidden && (norm === hidden || norm.startsWith(`${hidden}/`))) {
      return true;
    }
  }
  return false;
};

/**
 * Returns the nearest strict ancestor in `hiddenShelves` that hides `path`,
 * or `null` when no ancestor is directly hidden.
 */
export const getHidingAncestor = (
  path: string,
  hiddenShelves?: readonly string[],
): string | null => {
  const norm = normalizeShelfPath(path);
  if (!norm || !hiddenShelves?.length) return null;
  let nearest: string | null = null;
  for (const raw of hiddenShelves) {
    const hidden = normalizeShelfPath(raw);
    if (!hidden || !norm.startsWith(`${hidden}/`)) continue;
    if (!nearest || hidden.length > nearest.length) {
      nearest = hidden;
    }
  }
  return nearest;
};

/**
 * True when `book` belongs to a directly or transitively hidden manual shelf.
 */
export const isBookInHiddenShelf = (
  book: Pick<Book, 'groupName'>,
  hiddenShelves?: readonly string[],
): boolean => {
  if (!book.groupName || !hiddenShelves?.length) return false;
  return isShelfHidden(book.groupName, hiddenShelves);
};

/**
 * Migrates hidden shelf paths affected by renaming `oldPath` (and its subtree)
 * to `newPath`. When `newPath` normalizes to empty, matching hidden paths are removed.
 */
export const renameHiddenShelfPaths = (
  hiddenShelves: readonly string[],
  oldPath: string,
  newPath: string,
): string[] => {
  const current = normalizeHiddenShelves(hiddenShelves);
  const from = normalizeShelfPath(oldPath);
  const to = normalizeShelfPath(newPath);
  if (!from || from === to || current.length === 0) return current;

  const prefix = `${from}/`;
  const updated: string[] = [];
  for (const path of current) {
    if (path === from) {
      if (to) updated.push(to);
    } else if (path.startsWith(prefix)) {
      if (to) updated.push(`${to}${path.slice(from.length)}`);
    } else {
      updated.push(path);
    }
  }
  return normalizeHiddenShelves(updated);
};

/**
 * Merges local manual shelves, server shelf items, and any empty paths still
 * present in `hiddenShelves` into a depth-indented, tree-ordered list.
 */
export const buildHiddenShelfEntries = (
  libraryBooks: readonly Pick<Book, 'groupName' | 'deletedAt'>[],
  serverItems: readonly Pick<ServerShelf, 'path' | 'count' | 'totalCount'>[],
  hiddenShelves?: readonly string[],
): HiddenShelfEntry[] => {
  const normalizedHidden = normalizeHiddenShelves(hiddenShelves);
  const localTotalCounts = new Map<string, number>();
  const serverCounts = new Map<string, number>();
  const allPaths = new Set<string>();

  for (const book of libraryBooks) {
    if (book.deletedAt || !book.groupName) continue;
    const norm = normalizeShelfPath(book.groupName);
    if (!norm) continue;
    const segments = norm.split('/');
    for (let i = 0; i < segments.length; i++) {
      const prefix = segments.slice(0, i + 1).join('/');
      allPaths.add(prefix);
      localTotalCounts.set(prefix, (localTotalCounts.get(prefix) ?? 0) + 1);
    }
  }

  for (const item of serverItems) {
    const norm = normalizeShelfPath(item.path);
    if (!norm) continue;
    const segments = norm.split('/');
    for (let i = 0; i < segments.length; i++) {
      allPaths.add(segments.slice(0, i + 1).join('/'));
    }
    const count = Math.max(0, item.totalCount ?? item.count ?? 0);
    serverCounts.set(norm, Math.max(serverCounts.get(norm) ?? 0, count));
  }

  for (const hiddenPath of normalizedHidden) {
    allPaths.add(hiddenPath);
  }

  return [...allPaths].sort(compareShelfPaths).map((path) => {
    const segments = path.split('/');
    let depth = 0;
    for (let i = 1; i < segments.length; i++) {
      if (allPaths.has(segments.slice(0, i).join('/'))) {
        depth += 1;
      }
    }
    const parent = segments.length > 1 ? segments.slice(0, -1).join('/') : '';
    const hasParentInList = parent ? allPaths.has(parent) : false;
    const name = hasParentInList ? segments[segments.length - 1]! : path;
    const count = Math.max(localTotalCounts.get(path) ?? 0, serverCounts.get(path) ?? 0);
    return {
      path,
      name,
      depth,
      count,
      hiddenDirectly: isShelfDirectlyHidden(path, normalizedHidden),
      hidingAncestor: getHidingAncestor(path, normalizedHidden),
    };
  });
};

let mutationGeneration = 0;
let serverMutationQueue: Promise<unknown> = Promise.resolve();

const enqueueServerMutation = <T>(task: () => Promise<T>): Promise<T> => {
  const run = serverMutationQueue.then(task, task);
  serverMutationQueue = run.catch(() => {});
  return run;
};

const persistHiddenShelves = async (
  envConfig: EnvConfigType,
  next: readonly string[],
): Promise<string[]> => {
  const normalized = normalizeHiddenShelves(next);
  const { settings, setSettings, saveSettings } = useSettingsStore.getState();
  const raw = settings.hiddenShelves ?? [];
  if (arraysEqual(raw, normalized)) {
    return normalized;
  }
  // Build a fresh settings object so selectors like `useSettingsStore(s => s.settings)`
  // re-render immediately while `settingsStore` preserves `bookshelves` reference stability.
  const nextSettings: SystemSettings = { ...settings, hiddenShelves: normalized };
  setSettings(nextSettings);
  await saveSettings(envConfig, nextSettings);
  return normalized;
};

/**
 * Optimistically toggles `path`'s direct hidden flag in local settings and,
 * when signed into BookRoom, persists it via `PUT /api/v1/shelves/visibility`.
 * Rolls back local state and dispatches an error toast if the server rejects.
 */
export const applyShelfVisibilityChange = async (
  envConfig: EnvConfigType,
  path: string,
  hidden: boolean,
  options?: ApplyShelfVisibilityOptions,
): Promise<boolean> => {
  const norm = normalizeShelfPath(path);
  if (!norm) return false;

  const myGen = ++mutationGeneration;
  const prev = normalizeHiddenShelves(useSettingsStore.getState().settings.hiddenShelves);
  const wasDirectlyHidden = prev.includes(norm);
  const optimistic = hidden
    ? normalizeHiddenShelves([...prev, norm])
    : prev.filter((item) => item !== norm);

  await persistHiddenShelves(envConfig, optimistic);

  if (!getSession()) {
    return true;
  }

  return enqueueServerMutation(async () => {
    try {
      const result = await setServerShelfVisibility(norm, hidden, options?.signal);
      if (result && mutationGeneration === myGen) {
        await persistHiddenShelves(envConfig, result.hiddenPaths);
      }
      return true;
    } catch (error) {
      console.error('Failed to update shelf visibility:', error);
      try {
        if (mutationGeneration === myGen) {
          await persistHiddenShelves(envConfig, prev);
        } else {
          const live = normalizeHiddenShelves(useSettingsStore.getState().settings.hiddenShelves);
          const reverted = wasDirectlyHidden
            ? normalizeHiddenShelves([...live, norm])
            : live.filter((item) => item !== norm);
          await persistHiddenShelves(envConfig, reverted);
        }
      } catch (rollbackError) {
        console.error('Failed to roll back hidden shelves:', rollbackError);
      }
      eventDispatcher.dispatch('toast', {
        type: 'error',
        message: options?.errorMessage || _('Failed to update shelf visibility.'),
      });
      return false;
    }
  });
};

/**
 * Migrates local hidden shelf paths after a manual group rename and syncs
 * affected paths to BookRoom when signed in (best-effort).
 */
export const renameHiddenShelves = async (
  envConfig: EnvConfigType,
  oldPath: string,
  newPath: string,
): Promise<string[]> => {
  const prev = normalizeHiddenShelves(useSettingsStore.getState().settings.hiddenShelves);
  const next = renameHiddenShelfPaths(prev, oldPath, newPath);
  if (arraysEqual(prev, next)) {
    return next;
  }

  const myGen = ++mutationGeneration;
  await persistHiddenShelves(envConfig, next);

  if (!getSession()) {
    return next;
  }

  const prevSet = new Set(prev);
  const nextSet = new Set(next);
  const added = next.filter((path) => !prevSet.has(path));
  const removed = prev.filter((path) => !nextSet.has(path));

  return enqueueServerMutation(async () => {
    try {
      let lastHiddenPaths: string[] | null = null;
      // Add new paths before removing old ones so an interrupted rename never exposes hidden books.
      for (const path of added) {
        const res = await setServerShelfVisibility(path, true);
        if (res) lastHiddenPaths = res.hiddenPaths;
      }
      for (const path of removed) {
        const res = await setServerShelfVisibility(path, false);
        if (res) lastHiddenPaths = res.hiddenPaths;
      }
      if (lastHiddenPaths && mutationGeneration === myGen) {
        return await persistHiddenShelves(envConfig, lastHiddenPaths);
      }
    } catch (error) {
      console.warn('Failed to sync renamed hidden shelves to server:', error);
    }
    return next;
  });
};

/**
 * Fetches `/api/v1/shelves` when signed in and reconciles `settings.hiddenShelves`
 * if the normalized list differs from local state. Non-blocking / best-effort.
 */
export const syncHiddenShelvesFromServer = async (
  envConfig: EnvConfigType,
  signal?: AbortSignal,
): Promise<ServerShelfList | null> => {
  if (!getSession()) return null;

  const genBefore = mutationGeneration;
  try {
    const result = await fetchServerShelfList(signal);
    if (!result || result.serverSupportsHiddenShelves === false) {
      return result;
    }
    if (mutationGeneration !== genBefore) {
      return result;
    }
    const serverHidden = normalizeHiddenShelves(result.hiddenPaths);
    const current = normalizeHiddenShelves(useSettingsStore.getState().settings.hiddenShelves);
    if (!arraysEqual(current, serverHidden)) {
      await persistHiddenShelves(envConfig, serverHidden);
    }
    return result;
  } catch (error) {
    if (!signal?.aborted) {
      console.warn('Failed to sync hidden shelves from server:', error);
    }
    return null;
  }
};
