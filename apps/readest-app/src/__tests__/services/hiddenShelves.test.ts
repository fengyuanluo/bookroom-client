// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Book } from '@/types/book';
import type { SystemSettings } from '@/types/settings';
import type { EnvConfigType } from '@/services/environment';
import { useSettingsStore } from '@/store/settingsStore';
import {
  applyShelfVisibilityChange,
  buildHiddenShelfEntries,
  getHidingAncestor,
  isBookInHiddenShelf,
  isShelfDirectlyHidden,
  isShelfHidden,
  normalizeHiddenShelves,
  normalizeShelfPath,
  renameHiddenShelfPaths,
  renameHiddenShelves,
  syncHiddenShelvesFromServer,
} from '@/services/bookshelves/hiddenShelves';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  fetchServerShelfList: vi.fn(),
  setServerShelfVisibility: vi.fn(),
  dispatch: vi.fn(),
  saveSettings: vi.fn(),
}));

vi.mock('@/services/bookroom/session', () => ({
  getSession: mocks.getSession,
}));

vi.mock('@/services/bookroom/api', () => ({
  fetchServerShelfList: mocks.fetchServerShelfList,
  setServerShelfVisibility: mocks.setServerShelfVisibility,
}));

vi.mock('@/utils/event', () => ({
  eventDispatcher: {
    dispatch: mocks.dispatch,
  },
}));

const envConfig = {
  getAppService: async () => ({ saveSettings: mocks.saveSettings }),
} as unknown as EnvConfigType;

const mkBook = (hash: string, groupName?: string, deletedAt?: number): Book =>
  ({
    hash,
    title: hash,
    author: 'Author',
    format: 'EPUB',
    createdAt: 1,
    updatedAt: 1,
    groupName,
    deletedAt,
  }) as Book;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getSession.mockReturnValue(null);
  mocks.saveSettings.mockResolvedValue(undefined);
  useSettingsStore.setState({
    settings: { hiddenShelves: [] } as unknown as SystemSettings,
    saveSettings: mocks.saveSettings,
  });
});

describe('hiddenShelves pure helpers', () => {
  it('normalizes shelf paths identically to BookRoom server NormalizeShelf', () => {
    expect(normalizeShelfPath('  小说 / 仙侠  ')).toBe('小说/仙侠');
    expect(normalizeShelfPath('///A//B///')).toBe('A/B');
    expect(normalizeShelfPath(' /  / ')).toBe('');
    expect(normalizeShelfPath('')).toBe('');
  });

  it('deduplicates, drops empties, and sorts hidden shelf paths', () => {
    expect(normalizeHiddenShelves([' B ', '', 'A/C', 'A', 'B/', ' / '])).toEqual(['A', 'A/C', 'B']);
    expect(normalizeHiddenShelves(undefined)).toEqual([]);
  });

  it('checks direct visibility and prefix inheritance without leaking to sibling names', () => {
    const hidden = ['小说', '私密/日记'];

    expect(isShelfDirectlyHidden('小说', hidden)).toBe(true);
    expect(isShelfDirectlyHidden('小说/仙侠', hidden)).toBe(false);
    expect(isShelfDirectlyHidden(' /小说/ ', hidden)).toBe(true);

    expect(isShelfHidden('小说', hidden)).toBe(true);
    expect(isShelfHidden('小说/仙侠', hidden)).toBe(true);
    expect(isShelfHidden('小说/仙侠/凡人', hidden)).toBe(true);
    expect(isShelfHidden('私密/日记/2026', hidden)).toBe(true);

    // Sibling / prefix-collision boundaries must NOT match.
    expect(isShelfHidden('小说集', hidden)).toBe(false);
    expect(isShelfHidden('私密', hidden)).toBe(false);
    expect(isShelfHidden('', hidden)).toBe(false);
  });

  it('finds the nearest strict hiding ancestor', () => {
    expect(getHidingAncestor('A', ['A'])).toBeNull();
    expect(getHidingAncestor('A/B', ['A'])).toBe('A');
    expect(getHidingAncestor('A/B/C', ['A'])).toBe('A');
    expect(getHidingAncestor('A/B/C', ['A', 'A/B'])).toBe('A/B');
    expect(getHidingAncestor('AB/C', ['A'])).toBeNull();
  });

  it('filters books by direct or ancestor hidden shelves', () => {
    const hidden = ['私密', '小说/仙侠'];
    expect(isBookInHiddenShelf(mkBook('1', undefined), hidden)).toBe(false);
    expect(isBookInHiddenShelf(mkBook('2', '小说'), hidden)).toBe(false);
    expect(isBookInHiddenShelf(mkBook('3', '小说/仙侠'), hidden)).toBe(true);
    expect(isBookInHiddenShelf(mkBook('4', '小说/仙侠/经典'), hidden)).toBe(true);
    expect(isBookInHiddenShelf(mkBook('5', '私密/漫画'), hidden)).toBe(true);
    expect(isBookInHiddenShelf(mkBook('6', '私密2'), hidden)).toBe(false);
  });

  it('migrates hidden paths when renaming a shelf subtree or clearing to empty', () => {
    const hidden = ['A', 'A/B', 'A/B/C', 'AB', 'X'];
    expect(renameHiddenShelfPaths(hidden, 'A', 'Z')).toEqual(['AB', 'X', 'Z', 'Z/B', 'Z/B/C']);
    expect(renameHiddenShelfPaths(['A', 'Z'], 'A', 'Z')).toEqual(['Z']);
    expect(renameHiddenShelfPaths(hidden, 'A', '')).toEqual(['AB', 'X']);
    expect(renameHiddenShelfPaths(hidden, 'A/B', 'M/N')).toEqual(['A', 'AB', 'M/N', 'M/N/C', 'X']);
  });

  it('merges local books, server shelves, and empty hidden paths in tree order', () => {
    const books = [
      mkBook('b1', 'A/B'),
      mkBook('b2', 'A'),
      mkBook('b3', 'A-2'),
      mkBook('b4', 'Deleted', 12345),
    ];
    const serverItems = [
      { path: 'A', count: 1, totalCount: 5 },
      { path: 'ServerOnly', count: 2, totalCount: 2 },
    ];
    const entries = buildHiddenShelfEntries(books, serverItems, ['A', 'EmptyHidden']);

    expect(entries).toEqual([
      { path: 'A', name: 'A', depth: 0, count: 5, hiddenDirectly: true, hidingAncestor: null },
      { path: 'A/B', name: 'B', depth: 1, count: 1, hiddenDirectly: false, hidingAncestor: 'A' },
      { path: 'A-2', name: 'A-2', depth: 0, count: 1, hiddenDirectly: false, hidingAncestor: null },
      {
        path: 'EmptyHidden',
        name: 'EmptyHidden',
        depth: 0,
        count: 0,
        hiddenDirectly: true,
        hidingAncestor: null,
      },
      {
        path: 'ServerOnly',
        name: 'ServerOnly',
        depth: 0,
        count: 2,
        hiddenDirectly: false,
        hidingAncestor: null,
      },
    ]);
  });
});

describe('hiddenShelves state mutations & server sync', () => {
  it('persists optimistic local updates when logged out', async () => {
    const ok = await applyShelfVisibilityChange(envConfig, ' 私密/小说 ', true);
    expect(ok).toBe(true);
    expect(useSettingsStore.getState().settings.hiddenShelves).toEqual(['私密/小说']);
    expect(mocks.saveSettings).toHaveBeenCalledTimes(1);
    expect(mocks.setServerShelfVisibility).not.toHaveBeenCalled();

    const unhideOk = await applyShelfVisibilityChange(envConfig, '私密/小说', false);
    expect(unhideOk).toBe(true);
    expect(useSettingsStore.getState().settings.hiddenShelves).toEqual([]);
  });

  it('reconciles authoritative server hiddenPaths when signed in', async () => {
    mocks.getSession.mockReturnValue({ user: { id: 'u1' } });
    mocks.setServerShelfVisibility.mockResolvedValueOnce({
      path: '私密',
      hidden: true,
      hiddenPaths: ['A', '私密'],
    });

    const ok = await applyShelfVisibilityChange(envConfig, '私密', true);
    expect(ok).toBe(true);
    expect(mocks.setServerShelfVisibility).toHaveBeenCalledWith('私密', true, undefined);
    expect(useSettingsStore.getState().settings.hiddenShelves).toEqual(['A', '私密']);
    expect(mocks.dispatch).not.toHaveBeenCalled();
  });

  it('rolls back local settings and dispatches an error toast when server update fails', async () => {
    mocks.getSession.mockReturnValue({ user: { id: 'u1' } });
    useSettingsStore.setState({
      settings: { hiddenShelves: ['Existing'] } as unknown as SystemSettings,
      saveSettings: mocks.saveSettings,
    });
    mocks.setServerShelfVisibility.mockRejectedValueOnce(new Error('network down'));

    const ok = await applyShelfVisibilityChange(envConfig, 'Secret', true, {
      errorMessage: 'Custom failure',
    });
    expect(ok).toBe(false);
    expect(useSettingsStore.getState().settings.hiddenShelves).toEqual(['Existing']);
    expect(mocks.dispatch).toHaveBeenCalledWith('toast', {
      type: 'error',
      message: 'Custom failure',
    });
  });

  it('syncs hiddenShelves from server only when normalized list differs', async () => {
    mocks.getSession.mockReturnValue({ user: { id: 'u1' } });
    mocks.fetchServerShelfList.mockResolvedValueOnce({
      items: [{ path: 'Secret', name: 'Secret', depth: 0, count: 1, totalCount: 1 }],
      hiddenPaths: ['Secret'],
    });

    await syncHiddenShelvesFromServer(envConfig);
    expect(useSettingsStore.getState().settings.hiddenShelves).toEqual(['Secret']);
    expect(mocks.saveSettings).toHaveBeenCalledTimes(1);

    // Repeating with same paths does not rewrite settings.
    mocks.fetchServerShelfList.mockResolvedValueOnce({
      items: [],
      hiddenPaths: ['Secret'],
    });
    await syncHiddenShelvesFromServer(envConfig);
    expect(mocks.saveSettings).toHaveBeenCalledTimes(1);
  });

  it('does not wipe local hiddenShelves when older server omits hiddenPaths', async () => {
    mocks.getSession.mockReturnValue({ user: { id: 'u1' } });
    useSettingsStore.setState({
      settings: { hiddenShelves: ['LocalOnly'] } as unknown as SystemSettings,
      saveSettings: mocks.saveSettings,
    });
    mocks.fetchServerShelfList.mockResolvedValueOnce({
      items: [],
      hiddenPaths: [],
      serverSupportsHiddenShelves: false,
    });

    await syncHiddenShelvesFromServer(envConfig);
    expect(useSettingsStore.getState().settings.hiddenShelves).toEqual(['LocalOnly']);
    expect(mocks.saveSettings).not.toHaveBeenCalled();
  });

  it('migrates local hidden paths and syncs added/removed paths on rename', async () => {
    mocks.getSession.mockReturnValue({ user: { id: 'u1' } });
    useSettingsStore.setState({
      settings: { hiddenShelves: ['Old', 'Old/Sub', 'Keep'] } as unknown as SystemSettings,
      saveSettings: mocks.saveSettings,
    });
    mocks.setServerShelfVisibility.mockResolvedValue({
      path: 'Old/Sub',
      hidden: false,
      hiddenPaths: ['Keep', 'New', 'New/Sub'],
    });

    const result = await renameHiddenShelves(envConfig, 'Old', 'New');
    expect(result).toEqual(['Keep', 'New', 'New/Sub']);
    expect(useSettingsStore.getState().settings.hiddenShelves).toEqual(['Keep', 'New', 'New/Sub']);
    expect(mocks.setServerShelfVisibility.mock.calls).toEqual([
      ['New', true],
      ['New/Sub', true],
      ['Old', false],
      ['Old/Sub', false],
    ]);
  });
});
