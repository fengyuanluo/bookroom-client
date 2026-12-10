// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

import LibraryEmptyState from '@/app/library/components/LibraryEmptyState';

const envState: { isMobile: boolean } = { isMobile: false };
const authState: { user: { id: string; username: string } | null } = { user: null };
const routerPush = vi.fn();

vi.mock('@/context/EnvContext', () => ({
  useEnv: () => ({
    appService: { isMobile: envState.isMobile },
    envConfig: {},
  }),
}));

vi.mock('@/context/AuthContext', () => ({
  useAuth: () => ({ user: authState.user }),
}));

vi.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => (key: string) => key,
}));

vi.mock('@/hooks/useAppRouter', () => ({
  useAppRouter: () => ({ push: routerPush }),
}));

vi.mock('@/utils/nav', () => ({
  navigateToLogin: (router: { push: (url: string) => void }) => router.push('/auth'),
}));

describe('LibraryEmptyState', () => {
  beforeEach(() => {
    envState.isMobile = false;
    authState.user = null;
    routerPush.mockClear();
  });

  afterEach(() => {
    cleanup();
  });

  it('shows sign-in and import actions when signed out on desktop', () => {
    const onImport = vi.fn();
    render(<LibraryEmptyState onImport={onImport} />);
    expect(screen.getByRole('heading', { name: 'Start your library' })).toBeTruthy();
    expect(screen.getByText(/drop a book onto this window/i)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Sign in to BookRoom' }));
    expect(routerPush).toHaveBeenCalledWith('/auth');
  });

  it('uses mobile copy when appService.isMobile is true', () => {
    envState.isMobile = true;
    render(<LibraryEmptyState onImport={vi.fn()} />);
    expect(screen.getByText(/import a book from your device/i)).toBeTruthy();
  });

  it('shows Discover CTA and Import Books when signed in', () => {
    authState.user = { id: 'u1', username: 'alice' };
    const onBrowse = vi.fn();
    const onImport = vi.fn();
    render(<LibraryEmptyState onImport={onImport} onBrowseServerLibrary={onBrowse} />);

    expect(screen.getByRole('heading', { name: 'Your BookRoom shelves are empty' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '发现书库' }));
    expect(onBrowse).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Import Books' }));
    expect(onImport).toHaveBeenCalledTimes(1);
  });
});
