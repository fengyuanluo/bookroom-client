// @vitest-environment happy-dom
import fs from 'node:fs';
import path from 'node:path';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  isAndroidApp: true,
  searchParams: new URLSearchParams('q=dune'),
  acquireBack: vi.fn(),
  releaseBack: vi.fn(),
  durations: {} as Record<string, number>,
  today: new Date('2026-01-01'),
  serverSearchState: {
    status: 'ready' as const,
    isStreaming: false,
    books: [],
    works: [],
    total: 0,
    truncated: false,
    loadingMore: false,
    loadMoreError: null,
    activeSourceId: 'ext-1',
    setActiveSourceId: vi.fn(),
    loadMore: vi.fn(),
    cancelActiveSearch: vi.fn(),
    retrySource: vi.fn(),
    providerStatuses: [{ sourceId: 'ext-1', sourceName: 'Ext 1', status: 'done' as const }],
    streamProgress: {
      sourcesDone: 1,
      sourcesTotal: 1,
      warnings: [{ sourceId: 'ext-2', sourceName: 'Ext 2', code: 'timeout', message: 'Timed out' }],
    },
  },
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => h.searchParams,
}));
vi.mock('@/context/EnvContext', () => ({
  useEnv: () => ({
    envConfig: {},
    appService: { isAndroidApp: h.isAndroidApp, isOnlineCatalogsAccessible: true },
  }),
  useOptionalEnv: () => ({
    appService: { isAndroidApp: h.isAndroidApp },
  }),
}));
vi.mock('@/context/AuthContext', () => ({ useAuth: () => ({ user: null }) }));
const mockTranslate = (key: string, vars?: Record<string, unknown>) =>
  vars ? key.replace(/\{\{(\w+)\}\}/g, (_m, k: string) => String(vars[k] ?? '')) : key;

vi.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => mockTranslate,
}));
vi.mock('@/hooks/useMedianPageDurationSecs', () => ({
  useMedianPageDurationsSecs: () => h.durations,
}));
vi.mock('@/hooks/useBookshelfDate', () => ({ useBookshelfDate: () => h.today }));
vi.mock('@/hooks/useResponsiveSize', () => ({ useResponsiveSize: (n: number) => n }));
vi.mock('@/hooks/useAutoFocus', () => ({ useAutoFocus: () => ({ current: null }) }));
vi.mock('@/hooks/useShortcuts', () => ({ default: () => {} }));
vi.mock('@/hooks/useTrafficLight', () => ({
  useTrafficLight: () => ({ isTrafficLightVisible: false }),
}));
vi.mock('@/app/library/hooks/useSpatialNavigation', () => ({ useSpatialNavigation: () => {} }));
vi.mock('@/app/library/hooks/useOpenBook', () => ({ useOpenBook: () => ({ openBook: vi.fn() }) }));
vi.mock('@/app/library/hooks/useServerBookSearch', () => ({
  useServerBookSearch: () => h.serverSearchState,
}));
vi.mock('overlayscrollbars-react', () => ({
  useOverlayScrollbars: () => [() => {}, () => undefined],
}));
vi.mock('@/app/library/components/BookshelfDragDrop', () => ({
  BookshelfDragDrop: ({ children }: { children: React.ReactNode }) => children,
  BookshelfDragItem: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock('@/app/library/components/BookshelfStream', () => ({
  default: () => <div data-testid='stream' />,
}));
vi.mock('@/app/library/components/BookshelfItem', () => ({ default: () => null }));
vi.mock('@/app/library/components/SelectModeActions', () => ({ default: () => null }));
vi.mock('@/app/library/components/LibrarySearchResults', () => ({ default: () => null }));
vi.mock('@/app/library/components/SettingsMenu', () => ({ default: () => null }));
vi.mock('@/app/library/components/ImportMenu', () => ({ default: () => null }));
vi.mock('@/app/library/components/LibrarySearchOptionsMenu', () => ({ default: () => null }));
vi.mock('@/app/library/components/ViewMenu', () => ({ default: () => null }));
vi.mock('@/store/deviceStore', () => {
  const state = {
    acquireBackKeyInterception: h.acquireBack,
    releaseBackKeyInterception: h.releaseBack,
  };
  const useDeviceControlStore = () => state;
  useDeviceControlStore.getState = () => state;
  return { useDeviceControlStore };
});

import Bookshelf from '@/app/library/components/Bookshelf';
import LibraryHeader from '@/app/library/components/LibraryHeader';
import { DEFAULT_SYSTEM_SETTINGS } from '@/services/constants';
import { useSearchSourceStore } from '@/store/searchSourceStore';
import { useSettingsStore } from '@/store/settingsStore';
import type { SystemSettings } from '@/types/settings';
import { eventDispatcher } from '@/utils/event';

afterEach(() => {
  cleanup();
  h.acquireBack.mockClear();
  h.releaseBack.mockClear();
});

describe('Bookshelf search tabs, warnings popover, LibraryHeader classes & i18n (CLI-P1-21, CLI-P2-23, CLI-P2-24, CLI-P2-25)', () => {
  it('applies eink-contrast without eink-bordered on active search source tabs and inner buttons, wraps status bar, and dismisses warnings popover on Escape/Back/outside click', () => {
    useSettingsStore.setState({ settings: DEFAULT_SYSTEM_SETTINGS as SystemSettings });
    useSearchSourceStore.setState({
      sources: [
        {
          id: 'ext-1',
          name: 'Ext One',
          url: 'https://ext1.example.com',
          enabled: true,
          anonymous: true,
        },
      ],
    });

    const { container } = render(
      <Bookshelf
        libraryBooks={[]}
        isSelectMode={false}
        isSelectAll={false}
        isSelectNone={false}
        onScrollerRef={vi.fn()}
        handleImportBooks={vi.fn()}
        handleBookDownload={vi.fn(async () => true)}
        handleBookUpload={vi.fn(async () => true)}
        handleBookDelete={vi.fn(async () => true)}
        handleBookPurge={vi.fn(async () => true)}
        handleBookDeleteLocalCopy={vi.fn(async () => true)}
        handleSetSelectMode={vi.fn()}
        handleShowDetailsBook={vi.fn()}
        handleLibraryNavigation={vi.fn()}
        handlePushLibrary={vi.fn(async () => {})}
        booksTransferProgress={{}}
        contentSearch={null}
        searchQuery='dune'
        onSearchContents={vi.fn()}
      />,
    );

    // Active external tab wrapper and BOTH inner buttons carry eink-contrast and drop eink-bordered.
    const extTabBtn = screen.getByRole('tab', { name: 'Ext One' });
    const extTuneBtn = screen.getByRole('button', { name: 'Configure sub-sources for Ext One' });
    const extWrapper = extTabBtn.parentElement!;
    expect(extWrapper.className).toContain('eink-contrast');
    expect(extWrapper.className).toContain('not-eink:bg-primary');
    expect(extWrapper.className).not.toContain('eink-bordered');
    expect(extTabBtn.className).toContain('eink-contrast');
    expect(extTuneBtn.className).toContain('eink-contrast');

    // Inactive tabs retain eink-bordered.
    expect(screen.getByRole('tab', { name: 'All' }).className).toContain('eink-bordered');

    // Status bar supports responsive wrapping.
    const statusBar = container.querySelector('[role="status"]')!;
    expect(statusBar.className).toContain('flex-wrap');
    expect(statusBar.className).toContain('min-h-9');
    expect(statusBar.className).toContain('h-auto');

    // Open warnings popover -> has eink-bordered; closes on IME-safe Escape, Android Back, and outside pointerdown.
    const skippedBtn = screen.getByRole('button', { name: '1 skipped' });
    fireEvent.click(skippedBtn);
    const popover = screen.getByRole('dialog', { name: 'Skipped sources' });
    expect(popover.className).toContain('eink-bordered');

    fireEvent.keyDown(window, { key: 'Escape', keyCode: 229, isComposing: true });
    expect(screen.getByRole('dialog', { name: 'Skipped sources' })).toBeTruthy();

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: 'Skipped sources' })).toBeNull();

    // Reopen and close via Android Back.
    fireEvent.click(skippedBtn);
    expect(screen.getByRole('dialog', { name: 'Skipped sources' })).toBeTruthy();
    let handledBack = false;
    act(() => {
      handledBack = eventDispatcher.dispatchSync('native-key-down', { keyName: 'Back' });
    });
    expect(handledBack).toBe(true);
    expect(screen.queryByRole('dialog', { name: 'Skipped sources' })).toBeNull();

    // Reopen and close via outside pointerdown.
    fireEvent.click(skippedBtn);
    expect(screen.getByRole('dialog', { name: 'Skipped sources' })).toBeTruthy();
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole('dialog', { name: 'Skipped sources' })).toBeNull();
  });

  it('uses valid Tailwind width classes for Select All/Deselect and accessible search controls without inline +/Select buttons in LibraryHeader', () => {
    const props = {
      isSelectMode: true,
      isSelectAll: false,
      onPullLibrary: vi.fn(),
      onToggleSelectMode: vi.fn(),
      onSelectAll: vi.fn(),
      onDeselectAll: vi.fn(),
      searchQuery: '',
      searchTarget: 'books' as const,
      searchConfig: {} as never,
      onSearchConfigChange: vi.fn(),
      onSearchQueryChange: vi.fn(),
      onSearchTargetChange: vi.fn(),
    };
    const { rerender } = render(<LibraryHeader {...props} />);

    const selectAllBtn = screen.getByRole('button', { name: 'Select All' });
    expect(selectAllBtn.className).toContain('min-w-[72px]');
    expect(selectAllBtn.className).toContain('w-auto');
    expect(selectAllBtn.className).toContain('px-2');
    expect(selectAllBtn.parentElement!.className).not.toContain('w-max-');
    expect(selectAllBtn.parentElement!.className).not.toContain('w-min-');

    const emptySearchInput = screen.getByRole('textbox', {
      name: 'Search Books',
    }) as HTMLInputElement;
    expect(emptySearchInput.value).toBe('');
    expect(screen.queryByRole('button', { name: 'Clear Search' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Search Options' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Import Books' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Select Books' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Browse Library' })).toBeNull();

    rerender(<LibraryHeader {...props} isSelectMode={false} searchQuery='dune' />);
    const activeSearchInput = screen.getByRole('textbox', {
      name: 'Search Books',
    }) as HTMLInputElement;
    expect(activeSearchInput.value).toBe('dune');
    const clearButton = screen.getByRole('button', { name: 'Clear Search' });
    expect(clearButton).toBeTruthy();
    expect(activeSearchInput.parentElement?.parentElement?.contains(clearButton)).toBe(true);
    fireEvent.click(clearButton);
    expect(props.onSearchQueryChange).toHaveBeenCalledWith('');
    expect(screen.queryByRole('button', { name: 'Import Books' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Select Books' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Browse Library' })).toBeNull();

    rerender(
      <LibraryHeader {...props} isSelectMode={false} searchTarget='text' searchQuery='dune' />,
    );
    const fullTextInput = screen.getByRole('textbox', {
      name: 'Full Text Search',
    }) as HTMLInputElement;
    const optionsButton = screen.getByRole('button', { name: 'Search Options' });
    expect(fullTextInput.parentElement?.contains(optionsButton)).toBe(true);
    expect(
      fullTextInput.parentElement?.parentElement?.contains(
        screen.getByRole('button', { name: 'Clear Search' }),
      ),
    ).toBe(true);
  });

  it('ensures zh-TW matches zh-CN keys completely, en pluralizes {{count}} book(s), and zero __STRING_NOT_TRANSLATED__ markers exist (CLI-P2-24)', () => {
    const localesDir = path.resolve(process.cwd(), 'public/locales');
    const en = JSON.parse(
      fs.readFileSync(path.join(localesDir, 'en/translation.json'), 'utf8'),
    ) as Record<string, string>;
    const zhCn = JSON.parse(
      fs.readFileSync(path.join(localesDir, 'zh-CN/translation.json'), 'utf8'),
    ) as Record<string, string>;
    const zhTw = JSON.parse(
      fs.readFileSync(path.join(localesDir, 'zh-TW/translation.json'), 'utf8'),
    ) as Record<string, string>;

    expect(en['{{count}} book(s)_one']).toBe('{{count}} book');
    expect(en['{{count}} book(s)_other']).toBe('{{count}} books');
    expect(en['{{count}} book(s)']).toBeUndefined();

    const missingInTw = Object.keys(zhCn).filter((k) => !(k in zhTw));
    expect(missingInTw).toEqual([]);

    for (const locale of fs.readdirSync(localesDir)) {
      const file = path.join(localesDir, locale, 'translation.json');
      if (!fs.existsSync(file)) continue;
      const content = fs.readFileSync(file, 'utf8');
      expect(content).not.toContain('__STRING_NOT_TRANSLATED__');
    }
  });
});
