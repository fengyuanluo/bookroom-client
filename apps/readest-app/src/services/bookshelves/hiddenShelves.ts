import type { Book } from '@/types/book';
import type { SystemSettings } from '@/types/settings';
import type { EnvConfigType } from '@/services/environment';
import * as bookroomApi from '@/services/bookroom/api';
import type { ServerShelf, ServerShelfList } from '@/services/bookroom/api';
import * as bookroomSession from '@/services/bookroom/session';
import { useSettingsStore } from '@/store/settingsStore';
import { eventDispatcher } from '@/utils/event';
import { stubTranslation as _ } from '@/utils/misc';

export const MAX_SHELF_PATH_BYTES = 512;

type RenameServerShelfFn = (
  from: string,
  to: string,
  signal?: AbortSignal,
) => Promise<{ moved: number } | null>;

const getOptionalExport = <T>(mod: object, key: string): T | undefined => {
  try {
    if (!(key in mod)) return undefined;
    return (mod as Record<string, unknown>)[key] as T;
  } catch {
    return undefined;
  }
};

export class ShelfMutationError extends Error {
  constructor(
    message: string,
    readonly toasted = false,
  ) {
    super(message);
    this.name = 'ShelfMutationError';
  }
}

export interface ApplyShelfVisibilityOptions {
  signal?: AbortSignal;
  errorMessage?: string;
  fallbackErrorMessage?: string;
}

export interface RenameHiddenShelvesOptions {
  signal?: AbortSignal;
  throwOnError?: boolean;
  errorMessage?: string;
  fallbackErrorMessage?: string;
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

type PendingMutation =
  | { id: number; kind: 'visibility'; path: string; hidden: boolean }
  | { id: number; kind: 'rename'; oldPath: string; newPath: string };

let mutationGeneration = 0;
let accountEpoch = 0;
let serverMutationQueue: Promise<unknown> = Promise.resolve();
let confirmedBaseline: string[] | null = null;
let baselineAccount: string | null = null;
const pendingMutations = new Map<number, PendingMutation>();
const inFlightControllers = new Set<AbortController>();

const utf8ByteLength = (value: string): number => new TextEncoder().encode(value).length;

const isAbortError = (error: unknown, signal?: AbortSignal): boolean =>
  Boolean(
    signal?.aborted ||
      (error instanceof Error && error.name === 'AbortError') ||
      (typeof error === 'object' &&
        error !== null &&
        'name' in error &&
        (error as { name?: unknown }).name === 'AbortError'),
  );

const formatShelfErrorMessage = (error: unknown, fallback?: string): string => {
  if (error instanceof Error && error.message.trim()) {
    return error.message.trim();
  }
  return fallback || _('Failed to update shelf visibility.');
};

const getCurrentAccountIdentity = (): string | null => {
  const getSessionFn = getOptionalExport<typeof bookroomSession.getSession>(
    bookroomSession,
    'getSession',
  );
  const session = typeof getSessionFn === 'function' ? getSessionFn() : null;
  const userId = session?.user?.id;
  if (!userId) return null;
  const getServerUrlFn = getOptionalExport<typeof bookroomSession.getServerUrl>(
    bookroomSession,
    'getServerUrl',
  );
  const server = typeof getServerUrlFn === 'function' ? (getServerUrlFn() ?? '') : '';
  return `${server}\0${userId}`;
};

const getAccountResetHook = (): typeof bookroomSession.onAccountReset | undefined => {
  const fn = getOptionalExport<typeof bookroomSession.onAccountReset>(
    bookroomSession,
    'onAccountReset',
  );
  return typeof fn === 'function' ? fn : undefined;
};

const hasAccountResetHook = (): boolean => getAccountResetHook() !== undefined;

const applyPendingMutation = (paths: readonly string[], mutation: PendingMutation): string[] => {
  if (mutation.kind === 'visibility') {
    return mutation.hidden
      ? normalizeHiddenShelves([...paths, mutation.path])
      : paths.filter((item) => item !== mutation.path);
  }
  return renameHiddenShelfPaths(paths, mutation.oldPath, mutation.newPath);
};

const projectHiddenShelves = (): string[] => {
  let state = normalizeHiddenShelves(
    confirmedBaseline ?? useSettingsStore.getState().settings.hiddenShelves,
  );
  for (const mutation of pendingMutations.values()) {
    state = applyPendingMutation(state, mutation);
  }
  return state;
};

const linkAbortController = (
  signal?: AbortSignal,
): { controller: AbortController; cleanup: () => void } => {
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) {
      controller.abort();
    } else {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  }
  inFlightControllers.add(controller);
  return {
    controller,
    cleanup: () => {
      signal?.removeEventListener('abort', onAbort);
      inFlightControllers.delete(controller);
    },
  };
};

export const resetHiddenShelvesSyncState = (): void => {
  accountEpoch += 1;
  for (const controller of [...inFlightControllers]) {
    try {
      controller.abort();
    } catch {}
  }
  inFlightControllers.clear();
  pendingMutations.clear();
  confirmedBaseline = null;
  baselineAccount = null;
  serverMutationQueue = Promise.resolve();
};

const accountResetHook = getAccountResetHook();
if (accountResetHook) {
  accountResetHook(resetHiddenShelvesSyncState);
}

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

const beginPendingMutation = (account: string, mutation: PendingMutation): void => {
  if (pendingMutations.size === 0 || baselineAccount !== account) {
    if (baselineAccount !== account) {
      pendingMutations.clear();
    }
    confirmedBaseline = normalizeHiddenShelves(useSettingsStore.getState().settings.hiddenShelves);
    baselineAccount = account;
  }
  pendingMutations.set(mutation.id, mutation);
};

const clearBaselineIfIdle = (): void => {
  if (pendingMutations.size === 0) {
    confirmedBaseline = null;
    baselineAccount = null;
  }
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

  if (hidden && utf8ByteLength(norm) > MAX_SHELF_PATH_BYTES) {
    eventDispatcher.dispatch('toast', {
      type: 'error',
      message: _('Shelf path is too long (max 512 bytes).'),
    });
    return false;
  }

  const myAccount = getCurrentAccountIdentity();
  if (!myAccount) {
    const prev = normalizeHiddenShelves(useSettingsStore.getState().settings.hiddenShelves);
    const optimistic = hidden
      ? normalizeHiddenShelves([...prev, norm])
      : prev.filter((item) => item !== norm);
    await persistHiddenShelves(envConfig, optimistic);
    return true;
  }

  const myEpoch = accountEpoch;
  const myGen = ++mutationGeneration;
  const mutation: PendingMutation = { id: myGen, kind: 'visibility', path: norm, hidden };
  beginPendingMutation(myAccount, mutation);
  await persistHiddenShelves(envConfig, projectHiddenShelves());

  return enqueueServerMutation(async () => {
    if (accountEpoch !== myEpoch || getCurrentAccountIdentity() !== myAccount) {
      pendingMutations.delete(myGen);
      clearBaselineIfIdle();
      return false;
    }

    const { controller, cleanup } = linkAbortController(options?.signal);
    const requestSignal = options?.signal || hasAccountResetHook() ? controller.signal : undefined;
    try {
      if (controller.signal.aborted) {
        const abortErr = new Error('The operation was aborted.');
        abortErr.name = 'AbortError';
        throw abortErr;
      }
      const result = await bookroomApi.setServerShelfVisibility(norm, hidden, requestSignal);
      if (accountEpoch !== myEpoch || getCurrentAccountIdentity() !== myAccount) {
        pendingMutations.delete(myGen);
        clearBaselineIfIdle();
        return false;
      }
      pendingMutations.delete(myGen);
      if (result) {
        confirmedBaseline = normalizeHiddenShelves(result.hiddenPaths);
      } else {
        confirmedBaseline = applyPendingMutation(confirmedBaseline ?? [], mutation);
      }
      const reconciled = projectHiddenShelves();
      clearBaselineIfIdle();
      await persistHiddenShelves(envConfig, reconciled);
      return true;
    } catch (error) {
      if (accountEpoch !== myEpoch || getCurrentAccountIdentity() !== myAccount) {
        pendingMutations.delete(myGen);
        clearBaselineIfIdle();
        return false;
      }
      const aborted = isAbortError(error, controller.signal);
      pendingMutations.delete(myGen);
      const rolledBack = projectHiddenShelves();
      clearBaselineIfIdle();
      try {
        await persistHiddenShelves(envConfig, rolledBack);
      } catch (rollbackError) {
        console.error('Failed to roll back hidden shelves:', rollbackError);
      }
      if (!aborted) {
        console.error('Failed to update shelf visibility:', error);
        eventDispatcher.dispatch('toast', {
          type: 'error',
          message:
            options?.errorMessage ?? formatShelfErrorMessage(error, options?.fallbackErrorMessage),
        });
      }
      return false;
    } finally {
      cleanup();
    }
  });
};

/**
 * Migrates local hidden shelf paths after a manual group rename and atomically
 * syncs via `POST /api/v1/shelves/rename` when signed in. Rolls back local state
 * and notifies the user if the server rejects.
 */
export const renameHiddenShelves = async (
  envConfig: EnvConfigType,
  oldPath: string,
  newPath: string,
  options?: RenameHiddenShelvesOptions,
): Promise<string[]> => {
  const from = normalizeShelfPath(oldPath);
  const to = normalizeShelfPath(newPath);
  const prev = normalizeHiddenShelves(useSettingsStore.getState().settings.hiddenShelves);
  const next = renameHiddenShelfPaths(prev, from, to);
  if (arraysEqual(prev, next)) {
    return next;
  }

  if (
    (to && utf8ByteLength(to) > MAX_SHELF_PATH_BYTES) ||
    next.some((path) => utf8ByteLength(path) > MAX_SHELF_PATH_BYTES)
  ) {
    const message = _('Shelf path is too long (max 512 bytes).');
    eventDispatcher.dispatch('toast', { type: 'error', message });
    if (options?.throwOnError) {
      throw new ShelfMutationError(message, true);
    }
    return prev;
  }

  const myAccount = getCurrentAccountIdentity();
  if (!myAccount) {
    return await persistHiddenShelves(envConfig, next);
  }

  const myEpoch = accountEpoch;
  const myGen = ++mutationGeneration;
  const mutation: PendingMutation = { id: myGen, kind: 'rename', oldPath: from, newPath: to };
  beginPendingMutation(myAccount, mutation);
  await persistHiddenShelves(envConfig, projectHiddenShelves());

  const prevSet = new Set(prev);
  const nextSet = new Set(next);
  const added = next.filter((path) => !prevSet.has(path));
  const removed = prev.filter((path) => !nextSet.has(path));

  return enqueueServerMutation(async () => {
    if (accountEpoch !== myEpoch || getCurrentAccountIdentity() !== myAccount) {
      pendingMutations.delete(myGen);
      clearBaselineIfIdle();
      return prev;
    }

    const { controller, cleanup } = linkAbortController(options?.signal);
    const requestSignal = options?.signal || hasAccountResetHook() ? controller.signal : undefined;
    try {
      if (controller.signal.aborted) {
        const abortErr = new Error('The operation was aborted.');
        abortErr.name = 'AbortError';
        throw abortErr;
      }

      const renameFn = getOptionalExport<RenameServerShelfFn>(bookroomApi, 'renameServerShelf');
      let serverHiddenPaths: string[] | null = null;
      if (typeof renameFn === 'function') {
        await renameFn(from, to, requestSignal);
      } else {
        // Fallback for older mocks / builds lacking `renameServerShelf`:
        // add new paths before removing old ones so an interrupted rename never exposes hidden books.
        for (const path of added) {
          const res = requestSignal
            ? await bookroomApi.setServerShelfVisibility(path, true, requestSignal)
            : await bookroomApi.setServerShelfVisibility(path, true);
          if (res) serverHiddenPaths = res.hiddenPaths;
        }
        for (const path of removed) {
          const res = requestSignal
            ? await bookroomApi.setServerShelfVisibility(path, false, requestSignal)
            : await bookroomApi.setServerShelfVisibility(path, false);
          if (res) serverHiddenPaths = res.hiddenPaths;
        }
      }

      if (accountEpoch !== myEpoch || getCurrentAccountIdentity() !== myAccount) {
        pendingMutations.delete(myGen);
        clearBaselineIfIdle();
        return prev;
      }

      pendingMutations.delete(myGen);
      if (serverHiddenPaths) {
        confirmedBaseline = normalizeHiddenShelves(serverHiddenPaths);
      } else {
        confirmedBaseline = applyPendingMutation(confirmedBaseline ?? prev, mutation);
      }
      const reconciled = projectHiddenShelves();
      clearBaselineIfIdle();
      return await persistHiddenShelves(envConfig, reconciled);
    } catch (error) {
      if (accountEpoch !== myEpoch || getCurrentAccountIdentity() !== myAccount) {
        pendingMutations.delete(myGen);
        clearBaselineIfIdle();
        return prev;
      }
      const aborted = isAbortError(error, controller.signal);
      pendingMutations.delete(myGen);
      const rolledBack = projectHiddenShelves();
      clearBaselineIfIdle();
      try {
        await persistHiddenShelves(envConfig, rolledBack);
      } catch (rollbackError) {
        console.error('Failed to roll back renamed hidden shelves:', rollbackError);
      }
      if (!aborted) {
        console.error('Failed to sync renamed hidden shelves to server:', error);
        const message =
          options?.errorMessage ?? formatShelfErrorMessage(error, options?.fallbackErrorMessage);
        eventDispatcher.dispatch('toast', {
          type: 'error',
          message,
        });
        if (options?.throwOnError) {
          throw new ShelfMutationError(message, true);
        }
      } else if (options?.throwOnError) {
        throw error;
      }
      return rolledBack;
    } finally {
      cleanup();
    }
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
  const myAccount = getCurrentAccountIdentity();
  if (!myAccount) return null;

  const myEpoch = accountEpoch;
  const genBefore = mutationGeneration;
  try {
    const result = await bookroomApi.fetchServerShelfList(signal);
    if (!result || result.serverSupportsHiddenShelves === false) {
      return result;
    }
    if (
      accountEpoch !== myEpoch ||
      getCurrentAccountIdentity() !== myAccount ||
      mutationGeneration !== genBefore ||
      pendingMutations.size > 0
    ) {
      return result;
    }
    const serverHidden = normalizeHiddenShelves(result.hiddenPaths);
    const current = normalizeHiddenShelves(useSettingsStore.getState().settings.hiddenShelves);
    if (!arraysEqual(current, serverHidden)) {
      await persistHiddenShelves(envConfig, serverHidden);
    }
    return result;
  } catch (error) {
    if (!isAbortError(error, signal)) {
      console.warn('Failed to sync hidden shelves from server:', error);
    }
    return null;
  }
};
