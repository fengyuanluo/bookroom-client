import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { Book, BooksGroup } from '@/types/book';
import type { SystemSettings } from '@/types/settings';
import { DEFAULT_SYSTEM_SETTINGS } from '@/services/constants';
import { useLibraryStore } from '@/store/libraryStore';
import { useSettingsStore } from '@/store/settingsStore';
import { eventDispatcher } from '@/utils/event';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  fetchServerShelfList: vi.fn(),
  setServerShelfVisibility: vi.fn(),
  saveSettings: vi.fn(),
  appService: {
    hasContextMenu: true,
    isLinuxApp: true,
    isAndroidApp: false,
    isMobileApp: false,
    isMobile: false,
  },
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('@/context/EnvContext', () => ({
  useEnv: () => ({
    envConfig: { getAppService: async () => ({ saveSettings: mocks.saveSettings }) },
    appService: mocks.appService,
  }),
}));
vi.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => (key: string, opts?: Record<string, unknown>) => {
    if (!opts) return key;
    return Object.entries(opts).reduce((acc, [k, v]) => acc.replaceAll(`{{${k}}}`, String(v)), key);
  },
}));
vi.mock('@/hooks/useResponsiveSize', () => ({ useResponsiveSize: (size: number) => size }));
vi.mock('@/services/bookroom/session', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/bookroom/session')>()),
  getSession: mocks.getSession,
}));
vi.mock('@/services/bookroom/api', () => ({
  fetchServerShelfList: mocks.fetchServerShelfList,
  setServerShelfVisibility: mocks.setServerShelfVisibility,
}));
vi.mock('@/app/library/hooks/useOpenBook', () => ({
  useOpenBook: () => ({ openBook: vi.fn() }),
}));
vi.mock('@/app/library/components/BookItem', () => ({ default: () => null }));
vi.mock('@/app/library/components/GroupItem', () => ({ default: () => null }));
vi.mock('@/components/Dialog', () => ({
  default: ({
    isOpen,
    title,
    children,
  }: {
    isOpen: boolean;
    title?: string;
    children: React.ReactNode;
  }) =>
    isOpen ? (
      <div role='dialog' aria-label={title}>
        {children}
      </div>
    ) : null,
}));

const HiddenShelvesDialog = (await import('@/app/library/components/HiddenShelvesDialog')).default;
const ViewMenu = (await import('@/app/library/components/ViewMenu')).default;
const SelectModeActions = (await import('@/app/library/components/SelectModeActions')).default;
const BookshelfItem = (await import('@/app/library/components/BookshelfItem')).default;

const mkBook = (hash: string, groupName?: string): Book => ({
  hash,
  title: hash,
  author: 'Author',
  format: 'EPUB',
  createdAt: 1,
  updatedAt: 1,
  groupName,
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getSession.mockReturnValue(null);
  mocks.saveSettings.mockResolvedValue(undefined);
  useSettingsStore.setState({
    settings: {
      ...DEFAULT_SYSTEM_SETTINGS,
      localBooksDir: '/books',
      hiddenShelves: [],
    } as SystemSettings,
    saveSettings: mocks.saveSettings,
  });
  useLibraryStore.setState({ library: [], libraryLoaded: true, groups: {} });
});

afterEach(cleanup);

describe('HiddenShelvesDialog', () => {
  it('lists merged shelves, disables inherited child switches, and toggles direct visibility', async () => {
    useLibraryStore.setState({
      library: [mkBook('b1', '小说'), mkBook('b2', '小说/仙侠'), mkBook('b3', '工具')],
      libraryLoaded: true,
    });
    useSettingsStore.setState({
      settings: {
        ...useSettingsStore.getState().settings,
        hiddenShelves: ['小说'],
      },
      saveSettings: mocks.saveSettings,
    });

    render(<HiddenShelvesDialog isOpen onClose={vi.fn()} />);

    const parentSwitch = screen.getByRole('checkbox', { name: '小说' }) as HTMLInputElement;
    const childSwitch = screen.getByRole('checkbox', { name: '小说/仙侠' }) as HTMLInputElement;
    const siblingSwitch = screen.getByRole('checkbox', { name: '工具' }) as HTMLInputElement;

    expect(parentSwitch.checked).toBe(true);
    expect(parentSwitch.disabled).toBe(false);
    expect(childSwitch.checked).toBe(true);
    expect(childSwitch.disabled).toBe(true);
    expect(screen.getByText('Hidden by 小说')).toBeTruthy();
    expect(siblingSwitch.checked).toBe(false);
    expect(siblingSwitch.disabled).toBe(false);

    // Hide sibling directly (sorted lexicographically by Unicode code point: 小 U+5C0F < 工 U+5DE5)
    fireEvent.click(siblingSwitch);
    await waitFor(() =>
      expect(useSettingsStore.getState().settings.hiddenShelves).toEqual(['小说', '工具']),
    );

    // Unhide parent reveals child switch
    fireEvent.click(parentSwitch);
    await waitFor(() =>
      expect(useSettingsStore.getState().settings.hiddenShelves).toEqual(['工具']),
    );
    expect((screen.getByRole('checkbox', { name: '小说/仙侠' }) as HTMLInputElement).disabled).toBe(
      false,
    );
  });
});

describe('ViewMenu hidden shelves entry', () => {
  it('displays hidden count and dispatches show-hidden-shelves on click', () => {
    useSettingsStore.setState({
      settings: {
        ...useSettingsStore.getState().settings,
        hiddenShelves: ['A', 'B'],
      },
    });
    const listener = vi.fn();
    eventDispatcher.on('show-hidden-shelves', listener);
    const setOpen = vi.fn();
    try {
      render(<ViewMenu setIsDropdownOpen={setOpen} />);
      expect(screen.getByText('2 hidden')).toBeTruthy();
      fireEvent.click(screen.getByText('Hidden shelves'));
      expect(listener).toHaveBeenCalledTimes(1);
      expect(setOpen).toHaveBeenCalledWith(false);
    } finally {
      eventDispatcher.off('show-hidden-shelves', listener);
    }
  });
});

describe('Quick-hide UI shortcuts', () => {
  it('shows Hide button in SelectModeActions only when manual folder groups are selected', () => {
    const onHideGroups = vi.fn();
    const baseProps = {
      selectedBooks: ['a1'],
      safeAreaBottom: 0,
      onOpen: vi.fn(),
      onGroup: vi.fn(),
      onTag: vi.fn(),
      onDetails: vi.fn(),
      onStatus: vi.fn(),
      onDownload: vi.fn(),
      onSend: vi.fn(),
      onDelete: vi.fn(),
      onCancel: vi.fn(),
      onHideGroups,
    };

    const { rerender } = render(<SelectModeActions {...baseProps} canHideGroups={false} />);
    expect(screen.queryByRole('button', { name: 'Hide' })).toBeNull();

    rerender(<SelectModeActions {...baseProps} canHideGroups />);
    fireEvent.click(screen.getByRole('button', { name: 'Hide' }));
    expect(onHideGroups).toHaveBeenCalledTimes(1);
  });

  it('shows Hide Group context menu item only for manual folder groups', async () => {
    const group: BooksGroup = {
      id: 'g1',
      name: 'Private',
      displayName: 'Private',
      books: [mkBook('b1', 'Private')],
      updatedAt: 1,
    };
    const handleHideGroup = vi.fn();
    const commonProps = {
      mode: 'grid' as const,
      item: group,
      coverFit: 'crop' as const,
      isSelectMode: false,
      itemSelected: false,
      setLoading: vi.fn(),
      toggleSelection: vi.fn(),
      handleGroupBooks: vi.fn(),
      handleHideGroup,
      handleBookDownload: vi.fn(async () => true),
      handleBookUpload: vi.fn(async () => true),
      handleBookDelete: vi.fn(async () => true),
      handleSetSelectMode: vi.fn(),
      handleShowDetailsBook: vi.fn(),
      handleLibraryNavigation: vi.fn(),
      handleUpdateReadingStatus: vi.fn(),
      showTimeRemaining: false,
    };

    const { rerender } = render(<BookshelfItem {...commonProps} canHideGroup={false} />);
    fireEvent.contextMenu(screen.getByRole('button', { name: 'Private' }), {
      clientX: 10,
      clientY: 20,
    });
    expect(screen.queryByRole('menuitem', { name: 'Hide Group' })).toBeNull();

    cleanup();
    render(<BookshelfItem {...commonProps} canHideGroup />);
    fireEvent.contextMenu(screen.getByRole('button', { name: 'Private' }), {
      clientX: 10,
      clientY: 20,
    });
    const hideItem = await screen.findByRole('menuitem', { name: 'Hide Group' });
    fireEvent.click(hideItem);
    expect(handleHideGroup).toHaveBeenCalledWith('Private');
    void rerender;
  });

  it('normalizes unnormalized manual shelf paths in findSelectedManualGroups (C4-14)', async () => {
    const { findSelectedManualGroups } = await import('@/app/library/utils/libraryUtils');
    const { md5Fingerprint } = await import('@/utils/md5');
    const b1 = mkBook('h1', '  Private / Sub  ');
    const group: BooksGroup = {
      id: md5Fingerprint('Private'),
      name: 'Private',
      displayName: 'Private',
      books: [b1],
      updatedAt: 1000,
    };
    const matched = findSelectedManualGroups(['h1'], [group]);
    expect(matched).toHaveLength(1);
    expect(matched[0]?.name).toBe('Private');
  });
});
