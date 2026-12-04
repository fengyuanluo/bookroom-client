// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Book } from '@/types/book';
import type { SystemSettings } from '@/types/settings';
import { useLibraryStore } from '@/store/libraryStore';
import { useSettingsStore } from '@/store/settingsStore';

const mocks = vi.hoisted(() => ({
  saveSysSettings: vi.fn(),
  dispatch: vi.fn(),
}));

vi.mock('@/context/EnvContext', () => ({
  useEnv: () => ({ envConfig: {} }),
}));
vi.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => (key: string, opts?: Record<string, unknown>) =>
    opts ? key.replace(/\{\{(\w+)\}\}/g, (_m, k: string) => String(opts[k] ?? '')) : key,
}));
vi.mock('@/helpers/settings', () => ({
  saveSysSettings: (...args: unknown[]) => mocks.saveSysSettings(...args),
}));
vi.mock('@/utils/event', () => ({
  eventDispatcher: { dispatch: mocks.dispatch },
}));

import LibrarySourceSection from '@/components/settings/integrations/LibrarySourceSection';

const makeBook = (hash: string, remote: Book['remote'], deletedAt?: number): Book => ({
  hash,
  format: 'EPUB',
  title: `Book ${hash}`,
  author: 'Author',
  createdAt: 1,
  updatedAt: 1,
  remote,
  deletedAt,
});

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  cleanup();
});

describe('LibrarySourceSection', () => {
  it('shows live non-deleted book counts, falls back blank OPDS names to OPDS, and toasts on switch', () => {
    useSettingsStore.setState({
      settings: {
        currentRemote: 'bookroom',
        opdsCatalogs: [
          { id: 'c1', contentId: 'c1', name: '   ', url: 'https://blank.example/opds' },
          { id: 'c2', contentId: 'c2', name: 'Calibre', url: 'https://calibre.example/opds' },
        ],
      } as unknown as SystemSettings,
    });
    useLibraryStore.setState({
      library: [
        makeBook('1', 'bookroom'),
        makeBook('2', 'bookroom'),
        makeBook('3', 'bookroom', 999),
        makeBook('4', 'local'),
        makeBook('5', 'opds:c2'),
      ],
    });

    render(<LibrarySourceSection />);

    const select = screen.getByLabelText('Current Remote') as HTMLSelectElement;
    const labels = Array.from(select.options).map((o) => o.text);
    expect(labels).toContain('BookRoom (2)');
    expect(labels).toContain('This Device (1)');
    expect(labels).toContain('OPDS (0)');
    expect(labels).toContain('Calibre (1)');

    fireEvent.change(select, { target: { value: 'local' } });
    expect(mocks.saveSysSettings).toHaveBeenCalledWith({}, 'currentRemote', 'local');
    expect(mocks.dispatch).toHaveBeenCalledWith(
      'toast',
      expect.objectContaining({ message: 'Switched remote to This Device' }),
    );
  });
});
