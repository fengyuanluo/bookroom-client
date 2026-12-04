// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SystemSettings } from '@/types/settings';
import { useSettingsStore } from '@/store/settingsStore';
import LibraryEmptyState from '@/app/library/components/LibraryEmptyState';

vi.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => (key: string, options?: Record<string, string | number>) => {
    if (!options) return key;
    return key.replace(/{{(\w+)}}/g, (_match, name) => String(options[name] ?? ''));
  },
}));

const useAuthMock = vi.fn();
vi.mock('@/context/AuthContext', () => ({
  useAuth: () => useAuthMock(),
}));

const navigateToLoginMock = vi.fn();
const routerStub = { push: vi.fn(), replace: vi.fn(), back: vi.fn() };
vi.mock('@/hooks/useAppRouter', () => ({
  useAppRouter: () => routerStub,
}));
vi.mock('@/utils/nav', () => ({
  navigateToLogin: (...args: unknown[]) => navigateToLoginMock(...args),
}));

const saveSysSettingsMock = vi.fn();
vi.mock('@/helpers/settings', () => ({
  saveSysSettings: (...args: unknown[]) => saveSysSettingsMock(...args),
}));

const useEnvMock = vi.fn();
vi.mock('@/context/EnvContext', () => ({
  useEnv: () => useEnvMock(),
}));

beforeEach(() => {
  useSettingsStore.setState({
    settings: { currentRemote: 'local' } as unknown as SystemSettings,
    isSettingsDialogOpen: false,
    requestedPanel: null,
    activeSettingsItemId: null,
  });
});

afterEach(() => {
  cleanup();
  useAuthMock.mockReset();
  navigateToLoginMock.mockReset();
  saveSysSettingsMock.mockReset();
  useEnvMock.mockReset();
  routerStub.push.mockReset();
});

describe('LibraryEmptyState', () => {
  it('renders local desktop copy, import CTA, and switch remote when on This Device', () => {
    useEnvMock.mockReturnValue({ envConfig: {}, appService: { isMobile: false } });
    useAuthMock.mockReturnValue({ user: null });
    render(<LibraryEmptyState onImport={vi.fn()} />);

    expect(screen.getByRole('heading', { name: 'Start your library' })).toBeTruthy();
    expect(screen.getByText(/drop a book anywhere on this window/i)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Import Books' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Switch Remote' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Sign in to sync your library' })).toBeTruthy();
  });

  it('renders mobile description (no drag-drop language) when appService.isMobile', () => {
    useEnvMock.mockReturnValue({ envConfig: {}, appService: { isMobile: true } });
    useAuthMock.mockReturnValue({ user: null });
    render(<LibraryEmptyState onImport={vi.fn()} />);

    expect(screen.getByText(/pick a book from your device/i)).toBeTruthy();
    expect(screen.queryByText(/drop a book anywhere on this window/i)).toBeNull();
  });

  it('highlights Sign in and Switch to This Device when signed out on BookRoom remote', () => {
    useSettingsStore.setState({
      settings: { currentRemote: 'bookroom' } as unknown as SystemSettings,
    });
    useEnvMock.mockReturnValue({ envConfig: {}, appService: { isMobile: false } });
    useAuthMock.mockReturnValue({ user: null });
    render(<LibraryEmptyState onImport={vi.fn()} />);

    expect(screen.getByRole('heading', { name: 'Sign in to BookRoom' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Sign in to BookRoom' }));
    expect(navigateToLoginMock).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Switch to This Device' }));
    expect(saveSysSettingsMock).toHaveBeenCalledWith({}, 'currentRemote', 'local');
  });

  it('shows BookRoom empty state with Browse Library, Import, and Switch Remote when signed in', () => {
    useSettingsStore.setState({
      settings: { currentRemote: 'bookroom' } as unknown as SystemSettings,
    });
    useEnvMock.mockReturnValue({ envConfig: {}, appService: { isMobile: false } });
    useAuthMock.mockReturnValue({ user: { id: 'stub-user' } });
    const handleImport = vi.fn();
    const handleBrowse = vi.fn();
    render(<LibraryEmptyState onImport={handleImport} onBrowseServerLibrary={handleBrowse} />);

    expect(screen.getByRole('heading', { name: 'Your BookRoom shelves are empty' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Browse Library' }));
    expect(handleBrowse).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Import Books' }));
    expect(handleImport).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Switch Remote' }));
    expect(useSettingsStore.getState().isSettingsDialogOpen).toBe(true);
    expect(useSettingsStore.getState().requestedPanel).toBe('Integrations');
    expect(useSettingsStore.getState().activeSettingsItemId).toBe(
      'settings.integrations.librarySource',
    );
  });

  it('explains OPDS remote without drag-drop import copy', () => {
    useSettingsStore.setState({
      settings: {
        currentRemote: 'opds:cat-1',
        opdsCatalogs: [
          {
            id: 'cat-1',
            contentId: 'cat-1',
            name: 'Standard Ebooks',
            url: 'https://se.example/opds',
          },
        ],
      } as unknown as SystemSettings,
    });
    useEnvMock.mockReturnValue({ envConfig: {}, appService: { isMobile: false } });
    useAuthMock.mockReturnValue({ user: { id: 'stub-user' } });
    render(<LibraryEmptyState onImport={vi.fn()} />);

    expect(screen.getByRole('heading', { name: 'No books from Standard Ebooks yet' })).toBeTruthy();
    expect(screen.queryByText(/drop a book anywhere/i)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Import Books' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Browse Catalog' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Switch Remote' })).toBeTruthy();
  });
});
