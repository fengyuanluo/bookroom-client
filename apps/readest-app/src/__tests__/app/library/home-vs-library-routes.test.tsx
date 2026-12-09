// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const viewSpy = vi.hoisted(() => ({
  calls: [] as Array<{ enableDiscovery?: boolean }>,
}));

vi.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => (key: string, options?: Record<string, string | number>) => {
    if (!options) return key;
    return key.replace(/\{\{(\w+)\}\}/g, (_match, name) => String(options[name] ?? ''));
  },
}));

vi.mock('@/app/library/LibraryPageView', () => ({
  default: (props: { enableDiscovery?: boolean }) => {
    viewSpy.calls.push(props);
    return (
      <div
        data-testid='mock-library-page-view'
        data-enable-discovery={String(props.enableDiscovery)}
      />
    );
  },
}));

import HomePage from '@/app/page';
import LibraryPage from '@/app/library/page';
import { HomeBooksToolbar } from '@/app/library/components/LibraryDiscoveryPanel';
import { BrowseNavSidebar, resolveActiveBrowseNav } from '@/components/browse';
import { LibrarySortByType } from '@/types/settings';

afterEach(() => {
  cleanup();
  viewSpy.calls.length = 0;
});

describe('Home (/) vs Library (/library) route separation & navigation', () => {
  it('mounts HomePage (/) with enableDiscovery=false and LibraryPage (/library) with enableDiscovery=true', () => {
    const { unmount } = render(<HomePage />);
    expect(screen.getByTestId('mock-library-page-view').getAttribute('data-enable-discovery')).toBe(
      'false',
    );
    expect(viewSpy.calls[0]).toEqual({ enableDiscovery: false });
    unmount();

    render(<LibraryPage />);
    expect(screen.getByTestId('mock-library-page-view').getAttribute('data-enable-discovery')).toBe(
      'true',
    );
    expect(viewSpy.calls[1]).toEqual({ enableDiscovery: true });
  });

  it('renders HomeBooksToolbar with count + single SortMenu and zero category/tag chip walls', () => {
    const onChangeSort = vi.fn();
    const { container } = render(
      <HomeBooksToolbar
        bookCount={12}
        sortBy={LibrarySortByType.Updated}
        sortAscending={false}
        onChangeSort={onChangeSort}
      />,
    );

    expect(screen.getByTestId('home-books-toolbar')).toBeTruthy();
    expect(screen.getByText('Home')).toBeTruthy();
    expect(screen.getByText('12 book(s)')).toBeTruthy();
    expect(container.querySelector('[data-chip-group="true"]')).toBeNull();
    expect(screen.queryByTestId('library-discovery-view')).toBeNull();
    expect(screen.queryByTestId('library-categories-section')).toBeNull();
    expect(screen.queryByTestId('library-tags-section')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Sort by' }));
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Title' }));
    expect(onChangeSort).toHaveBeenCalledWith(LibrarySortByType.Title, true);
  });

  it('renders BrowseNavSidebar with Home, Library, and Online Library and highlights active route', () => {
    const onNavigate = vi.fn();
    const { rerender } = render(<BrowseNavSidebar activeRoute='home' onNavigate={onNavigate} />);

    const homeBtn = screen.getByRole('button', { name: 'Home' });
    const libraryBtn = screen.getByRole('button', { name: 'Library' });
    const onlineBtn = screen.getByRole('button', { name: 'Online Library' });

    expect(homeBtn.getAttribute('aria-current')).toBe('page');
    expect(libraryBtn.getAttribute('aria-current')).toBeNull();
    expect(onlineBtn.getAttribute('aria-current')).toBeNull();

    fireEvent.click(homeBtn);
    expect(onNavigate).toHaveBeenLastCalledWith('/');
    fireEvent.click(libraryBtn);
    expect(onNavigate).toHaveBeenLastCalledWith('/library');
    fireEvent.click(onlineBtn);
    expect(onNavigate).toHaveBeenLastCalledWith('/catalog?protocol=bookroom');

    rerender(<BrowseNavSidebar activeRoute='catalog' onNavigate={onNavigate} />);
    expect(screen.getByRole('button', { name: 'Home' }).getAttribute('aria-current')).toBeNull();
    expect(
      screen.getByRole('button', { name: 'Online Library' }).getAttribute('aria-current'),
    ).toBe('page');

    expect(resolveActiveBrowseNav('/')).toBe('home');
    expect(resolveActiveBrowseNav('/library')).toBe('library');
    expect(resolveActiveBrowseNav('/library/sub')).toBe('library');
    expect(resolveActiveBrowseNav('/catalog')).toBe('catalog');
    expect(resolveActiveBrowseNav(null)).toBe('home');
  });
});
