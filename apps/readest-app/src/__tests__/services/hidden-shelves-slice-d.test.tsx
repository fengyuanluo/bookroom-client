import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { Book } from '@/types/book';
import type { SystemSettings } from '@/types/settings';
import { DEFAULT_SYSTEM_SETTINGS } from '@/services/constants';
import { useLibraryStore } from '@/store/libraryStore';
import { useSettingsStore } from '@/store/settingsStore';
import { ShelfMutationError } from '@/services/bookshelves/hiddenShelves';

const mocks = vi.hoisted(() => ({
  refreshBookshelfWidget: vi.fn(async () => {}),
  refreshReadingWidget: vi.fn(async () => {}),
  saveBookshelfGroupChanges: vi.fn(async () => {}),
  renameHiddenShelves: vi.fn(),
  dispatch: vi.fn(),
  appService: {
    isMobileApp: true,
    isAndroidApp: false,
    saveLibraryBooks: vi.fn(async () => {}),
    saveSettings: vi.fn(async () => {}),
  },
}));

vi.mock('@tauri-apps/api/core', () => ({
  addPluginListener: vi.fn(async () => ({ unregister: vi.fn() })),
}));
vi.mock('@/context/EnvContext', () => ({
  useEnv: () => ({
    envConfig: { getAppService: async () => mocks.appService },
    appService: mocks.appService,
  }),
}));
vi.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => (key: string) => key,
}));
vi.mock('@/hooks/useResponsiveSize', () => ({ useResponsiveSize: (n: number) => n }));
vi.mock('@/hooks/useKeyDownActions', () => ({ useKeyDownActions: () => ({ current: null }) }));
vi.mock('@/services/widget/bookshelfWidget', () => ({
  refreshBookshelfWidget: mocks.refreshBookshelfWidget,
}));
vi.mock('@/services/widget/readingWidget', () => ({
  refreshReadingWidget: mocks.refreshReadingWidget,
}));
vi.mock('@/services/bookshelves/groupChanges', () => ({
  saveBookshelfGroupChanges: mocks.saveBookshelfGroupChanges,
}));
vi.mock('@/services/bookshelves/hiddenShelves', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/bookshelves/hiddenShelves')>();
  return {
    ...actual,
    renameHiddenShelves: mocks.renameHiddenShelves,
  };
});
vi.mock('@/utils/event', () => ({
  eventDispatcher: {
    on: vi.fn(),
    off: vi.fn(),
    dispatch: mocks.dispatch,
  },
}));

import { useHomeScreenWidgets } from '@/hooks/useHomeScreenWidgets';
import GroupingModal from '@/app/library/components/GroupingModal';
import { md5Fingerprint } from '@/utils/md5';

function WidgetHarness() {
  useHomeScreenWidgets();
  return null;
}

describe('Slice D hiddenShelves integration (C4-11 GroupingModal, C4-14 widgets)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useLibraryStore.setState({ library: [], libraryLoaded: true, groups: {} });
    useSettingsStore.setState({
      settings: {
        ...DEFAULT_SYSTEM_SETTINGS,
        hiddenShelves: [],
      } as SystemSettings,
    });
  });

  afterEach(cleanup);

  it('refreshes home-screen widgets immediately when settings.hiddenShelves changes in foreground (C4-14)', async () => {
    render(<WidgetHarness />);
    expect(mocks.refreshBookshelfWidget).not.toHaveBeenCalled();
    expect(mocks.refreshReadingWidget).not.toHaveBeenCalled();

    act(() => {
      useSettingsStore.setState({
        settings: {
          ...useSettingsStore.getState().settings,
          hiddenShelves: ['Private'],
        },
      });
    });

    await waitFor(() => {
      expect(mocks.refreshBookshelfWidget).toHaveBeenCalledTimes(1);
      expect(mocks.refreshReadingWidget).toHaveBeenCalledTimes(1);
    });
  });

  it('keeps GroupingModal open without duplicate toast when renameHiddenShelves fails (C4-11)', async () => {
    const book: Book = {
      hash: 'b1',
      title: 'Hidden Book',
      author: 'Author',
      format: 'EPUB',
      groupId: md5Fingerprint('Secret'),
      groupName: 'Secret',
      createdAt: 1,
      updatedAt: 1,
    };
    useLibraryStore.setState({ library: [book], libraryLoaded: true });
    useLibraryStore.getState().refreshGroups();
    mocks.renameHiddenShelves.mockRejectedValueOnce(new ShelfMutationError('server error', true));

    const onConfirm = vi.fn();
    render(
      <GroupingModal
        libraryBooks={[book]}
        selectedBooks={['b1']}
        parentGroupName=''
        renameGroupName='Secret'
        onCancel={vi.fn()}
        onConfirm={onConfirm}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Rename Group' }));
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: 'Archive' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() =>
      expect(mocks.renameHiddenShelves).toHaveBeenCalledWith(
        expect.anything(),
        'Secret',
        'Archive',
        expect.objectContaining({ throwOnError: true }),
      ),
    );
    expect(onConfirm).not.toHaveBeenCalled();
    // ShelfMutationError({ toasted: true }) must not emit a duplicate generic toast.
    expect(mocks.dispatch).not.toHaveBeenCalled();
    // R2-C6-01: Must roll back saveBookshelfGroupChanges with pre-rename book metadata.
    expect(mocks.saveBookshelfGroupChanges).toHaveBeenCalledTimes(2);
    expect(mocks.saveBookshelfGroupChanges).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      [expect.objectContaining({ hash: 'b1', groupName: 'Secret' })],
    );
  });
});
