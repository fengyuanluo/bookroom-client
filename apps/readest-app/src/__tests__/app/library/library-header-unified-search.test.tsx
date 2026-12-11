// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import LibraryHeader from '@/app/library/components/LibraryHeader';
import { loadLibrarySearchHistory } from '@/app/library/utils/searchHistory';
import type { LibrarySearchTarget } from '@/types/book';

vi.mock('@/context/EnvContext', () => ({ useEnv: () => ({ appService: null }) }));
vi.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => (key: string, values?: Record<string, string | number>) =>
    Object.entries(values ?? {}).reduce(
      (text, [name, value]) => text.replace(`{{${name}}}`, String(value)),
      key,
    ),
}));
vi.mock('@/store/themeStore', () => ({
  useThemeStore: () => ({ safeAreaInsets: { top: 0, right: 0, bottom: 0, left: 0 } }),
}));
vi.mock('@/store/libraryStore', () => ({ useLibraryStore: () => ({ currentBookshelf: [] }) }));
vi.mock('@/hooks/useTrafficLight', () => ({
  useTrafficLight: () => ({ isTrafficLightVisible: false }),
}));
vi.mock('@/hooks/useResponsiveSize', () => ({ useResponsiveSize: (size: number) => size }));
vi.mock('@/hooks/useShortcuts', () => ({ default: () => {} }));
vi.mock('@/components/WindowButtons', () => ({ default: () => null }));
vi.mock('@/app/library/components/SettingsMenu', () => ({ default: () => null }));
vi.mock('@/app/library/components/ViewMenu', () => ({ default: () => null }));

const noop = () => {};

const UnifiedHeader = ({ initialTarget = 'all' }: { initialTarget?: LibrarySearchTarget }) => {
  const [query, setQuery] = useState('');
  const [target, setTarget] = useState<LibrarySearchTarget>(initialTarget);
  return (
    <LibraryHeader
      isSelectMode={false}
      isSelectAll={false}
      onPullLibrary={noop}
      onToggleSelectMode={noop}
      onSelectAll={noop}
      onDeselectAll={noop}
      searchQuery={query}
      searchTarget={target}
      searchConfig={{ scope: 'book', mode: 'contains', matchCase: false, matchDiacritics: false }}
      onSearchConfigChange={noop}
      onSearchQueryChange={setQuery}
      onSearchQueryApply={setQuery}
      onSearchTargetChange={setTarget}
    />
  );
};

beforeEach(() => localStorage.clear());
afterEach(cleanup);

describe('LibraryHeader unified search & compass removal', () => {
  it('omits the /discover compass entry from the library header', () => {
    const { container } = render(<UnifiedHeader />);
    expect(container.querySelector('a[href="/discover"]')).toBeNull();
    expect(screen.queryByRole('link', { name: 'Discover' })).toBeNull();
  });

  it('toggles between all search and full-text search and records history for all target', () => {
    render(<UnifiedHeader initialTarget='all' />);
    const toggle = screen.getByRole('button', { name: 'Search All' });
    expect(toggle.getAttribute('aria-pressed')).toBe('false');

    const input = screen.getByRole('textbox', { name: 'Search All' });
    fireEvent.change(input, { target: { value: '三体' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(loadLibrarySearchHistory('all')).toEqual(['三体']);
    expect(loadLibrarySearchHistory('text')).toEqual([]);

    fireEvent.click(toggle);
    const fullTextToggle = screen.getByRole('button', { name: 'Full Text Search' });
    expect(fullTextToggle.getAttribute('aria-pressed')).toBe('true');

    fireEvent.click(fullTextToggle);
    expect(screen.getByRole('button', { name: 'Search All' }).getAttribute('aria-pressed')).toBe(
      'false',
    );
  });
});
