// @vitest-environment happy-dom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import DiscoverPage from '@/app/discover/page';
import type { DiscoverSearchStreamEvent } from '@/services/bookroom/discoverApi';

const mocks = vi.hoisted(() => ({
  fetchDiscoverCatalog: vi.fn(),
  fetchDiscoverBooks: vi.fn(),
  streamDiscoverSearch: vi.fn(),
}));

vi.mock('next/link', () => ({
  default: ({
    href,
    children,
    ...rest
  }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

const translate = (key: string, opts?: Record<string, string | number>) => {
  if (!opts) return key;
  return key.replace(/\{\{(\w+)\}\}/g, (_, name: string) =>
    opts[name] !== undefined ? String(opts[name]) : '',
  );
};

vi.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => translate,
}));

vi.mock('@/services/bookroom/discoverCoverLoader', () => ({
  useDiscoverCover: () => null,
}));

vi.mock('@/services/bookroom/discoverApi', () => ({
  fetchDiscoverCatalog: (...args: unknown[]) => mocks.fetchDiscoverCatalog(...args),
  fetchDiscoverBooks: (...args: unknown[]) => mocks.fetchDiscoverBooks(...args),
  streamDiscoverSearch: (...args: unknown[]) => mocks.streamDiscoverSearch(...args),
  fetchDiscoverSourceKinds: vi.fn(),
  importDiscoverBook: vi.fn(),
  checkWorkUpdate: vi.fn(),
  rescrapeWork: vi.fn(),
  mergeDiscoverSearchWorks: vi.fn((prev, next) => [...prev, ...next]),
}));

describe('DiscoverPage capped search progress preservation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.fetchDiscoverCatalog.mockResolvedValue({ sources: [] });
    mocks.fetchDiscoverBooks.mockResolvedValue({ items: [], total: 0 });
  });

  afterEach(() => {
    cleanup();
  });

  it('retains availableTotal across subsequent progress events that omit it', async () => {
    let emitEvent!: (evt: DiscoverSearchStreamEvent) => void;
    let resolveStream!: () => void;

    mocks.streamDiscoverSearch.mockImplementation(
      (_q: string, _opts: unknown, onEvent: (evt: DiscoverSearchStreamEvent) => void) =>
        new Promise<void>((resolve) => {
          emitEvent = onEvent;
          resolveStream = resolve;
        }),
    );

    render(<DiscoverPage />);

    const input = await screen.findByPlaceholderText('Search across all sources…');
    fireEvent.change(input, { target: { value: '三体' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));

    // Initial capped progress includes availableTotal.
    await act(async () => {
      emitEvent({
        type: 'progress',
        searched: 1,
        total: 32,
        availableTotal: 100,
        capped: true,
      });
    });

    expect(
      screen.getByText(
        'Searched 1 of 100 enabled sources (source limit or search deadline reached)',
      ),
    ).toBeTruthy();

    // Subsequent progress omits availableTotal and capped: MUST keep availableTotal=100 rather than flipping to deadline-only text.
    await act(async () => {
      emitEvent({
        type: 'progress',
        searched: 2,
        total: 32,
      });
    });

    expect(
      screen.getByText(
        'Searched 2 of 100 enabled sources (source limit or search deadline reached)',
      ),
    ).toBeTruthy();
    expect(
      screen.queryByText('Search stopped at deadline; showing partial results returned so far'),
    ).toBeNull();

    // Final done event without availableTotal also preserves availableTotal=100.
    await act(async () => {
      emitEvent({
        type: 'done',
        searched: 32,
        total: 32,
      });
      resolveStream();
    });

    expect(
      screen.getByText(
        'Searched 32 of 100 enabled sources (source limit or search deadline reached)',
      ),
    ).toBeTruthy();
  });
});
