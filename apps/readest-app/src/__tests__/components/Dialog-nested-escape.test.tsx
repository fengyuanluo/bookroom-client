// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  acquireBack: vi.fn(),
  releaseBack: vi.fn(),
}));

vi.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => (s: string) => s,
}));

vi.mock('@/context/EnvContext', () => ({
  useEnv: () => ({
    envConfig: {
      getAppService: async () => ({
        isAndroidApp: true,
        getBookFileSize: async () => 1024,
        fetchBookDetails: async () => null,
      }),
    },
    appService: {
      isAndroidApp: true,
      getBookFileSize: async () => 1024,
      fetchBookDetails: async () => null,
    },
  }),
}));

vi.mock('@/context/AuthContext', () => ({
  useAuth: () => ({ user: { id: 'u1' } }),
}));

vi.mock('@/store/themeStore', () => ({
  useThemeStore: () => ({
    systemUIVisible: false,
    statusBarHeight: 0,
    safeAreaInsets: { top: 0, right: 0, bottom: 0, left: 0 },
    isIPhoneDuo: false,
  }),
}));

vi.mock('@/store/settingsStore', () => ({
  useSettingsStore: () => ({
    settings: {
      metadataSeriesCollapsed: true,
      metadataOthersCollapsed: true,
      metadataDescriptionCollapsed: true,
    },
  }),
}));

vi.mock('@/hooks/useResponsiveSize', () => ({
  useResponsiveSize: (n: number) => n,
  useDefaultIconSize: () => 20,
}));

vi.mock('@/hooks/useFileSelector', () => ({
  useFileSelector: () => ({ selectFiles: vi.fn() }),
}));

vi.mock('@/helpers/settings', () => ({ saveSysSettings: vi.fn() }));
vi.mock('@/services/environment', () => ({
  isWebAppPlatform: () => false,
  isTauriAppPlatform: () => false,
}));
vi.mock('@/libs/metadata', () => ({ searchMetadata: vi.fn(async () => []) }));
vi.mock('@tauri-apps/plugin-haptics', () => ({ impactFeedback: vi.fn() }));

vi.mock('@/store/deviceStore', () => {
  const state = {
    acquireBackKeyInterception: h.acquireBack,
    releaseBackKeyInterception: h.releaseBack,
  };
  const useDeviceControlStore = () => state;
  useDeviceControlStore.getState = () => state;
  return { useDeviceControlStore };
});

vi.mock('@/components/BookCover', () => ({
  default: () => <div data-testid='cover' />,
}));

import Dialog from '@/components/Dialog';
import BookDetailModal from '@/components/metadata/BookDetailModal';
import { DropdownProvider } from '@/context/DropdownContext';
import type { Book } from '@/types/book';
import { eventDispatcher } from '@/utils/event';

afterEach(() => {
  cleanup();
  h.acquireBack.mockClear();
  h.releaseBack.mockClear();
});

describe('Dialog & BookDetailModal nested Escape / Back isolation (CLI-P1-19)', () => {
  it('suspends Escape and Back dismissal when suspended=true and ignores IME composing Escape', () => {
    const onClose = vi.fn();
    const { rerender } = render(
      <Dialog isOpen suspended title='Suspended Dialog' onClose={onClose}>
        <p>Body</p>
      </Dialog>,
    );

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(eventDispatcher.dispatchSync('native-key-down', { keyName: 'Back' })).toBe(false);
    expect(onClose).not.toHaveBeenCalled();

    // Unsuspend -> composing Escape ignored, regular Escape closes once.
    rerender(
      <Dialog isOpen suspended={false} title='Suspended Dialog' onClose={onClose}>
        <p>Body</p>
      </Dialog>,
    );

    fireEvent.keyDown(window, { key: 'Escape', keyCode: 229, isComposing: true });
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('closes only DeleteConfirmAlert (not BookDetailModal underneath) on Escape', async () => {
    const onCloseModal = vi.fn();
    const book = {
      hash: 'b-nested',
      title: 'Nested Book',
      author: 'Author',
      format: 'EPUB',
      createdAt: 1,
      updatedAt: 1,
      metadata: { title: 'Nested Book', author: 'Author', language: 'en' },
    } as Book;

    const { container } = render(
      <DropdownProvider>
        <BookDetailModal
          book={book}
          isOpen
          onClose={onCloseModal}
          handleBookDelete={vi.fn()}
          handleBookDeleteCloudBackup={vi.fn()}
          handleBookDeleteLocalCopy={vi.fn()}
        />
      </DropdownProvider>,
    );

    // Open DeleteConfirmAlert (sibling outside <Dialog>)
    fireEvent.click(container.querySelector('button[aria-label="Delete Book Options"]')!);
    fireEvent.click(screen.getByText('Remove from Cloud & Device'));
    expect(screen.getByRole('alert')).toBeTruthy();

    // Press Escape while focus is on document.body -> closes alert only, NOT BookDetailModal!
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(onCloseModal).not.toHaveBeenCalled();

    // Pressing Escape again closes BookDetailModal.
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onCloseModal).toHaveBeenCalledTimes(1);
  });

  it('does not close BookDetailModal when suspended by sibling GroupingModal', () => {
    const onCloseModal = vi.fn();
    const book = {
      hash: 'b-shelf',
      title: 'Shelf Book',
      author: 'Author',
      format: 'EPUB',
      createdAt: 1,
      updatedAt: 1,
      metadata: { title: 'Shelf Book', author: 'Author', language: 'en' },
    } as Book;

    const { rerender } = render(
      <BookDetailModal book={book} isOpen suspended onClose={onCloseModal} />,
    );

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onCloseModal).not.toHaveBeenCalled();

    rerender(<BookDetailModal book={book} isOpen suspended={false} onClose={onCloseModal} />);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onCloseModal).toHaveBeenCalledTimes(1);
  });
});
