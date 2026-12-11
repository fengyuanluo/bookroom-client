// @vitest-environment happy-dom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import SourcesPage from '@/app/sources/page';

const mocks = vi.hoisted(() => ({
  listLegadoSourcesSummary: vi.fn(),
  listRuleSubs: vi.fn(),
  listReplaceRules: vi.fn(),
  deleteRuleSub: vi.fn(),
  patchLegadoSource: vi.fn(),
  upsertRuleSub: vi.fn(),
  refreshRuleSub: vi.fn(),
  getLegadoSource: vi.fn(),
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

vi.mock('@/services/bookroom/discoverApi', () => ({
  listLegadoSourcesSummary: (...args: unknown[]) => mocks.listLegadoSourcesSummary(...args),
  listRuleSubs: (...args: unknown[]) => mocks.listRuleSubs(...args),
  listReplaceRules: (...args: unknown[]) => mocks.listReplaceRules(...args),
  deleteRuleSub: (...args: unknown[]) => mocks.deleteRuleSub(...args),
  patchLegadoSource: (...args: unknown[]) => mocks.patchLegadoSource(...args),
  upsertRuleSub: (...args: unknown[]) => mocks.upsertRuleSub(...args),
  refreshRuleSub: (...args: unknown[]) => mocks.refreshRuleSub(...args),
  getLegadoSource: (...args: unknown[]) => mocks.getLegadoSource(...args),
  deleteLegadoSource: vi.fn(),
  deleteReplaceRule: vi.fn(),
  exportLegadoSources: vi.fn(),
  exportReplaceRules: vi.fn(),
  getLegadoLoginUI: vi.fn(),
  importLegadoSources: vi.fn(),
  importReplaceRules: vi.fn(),
  patchReplaceRule: vi.fn(),
  runLegadoLoginAction: vi.fn(),
  testLegadoSource: vi.fn(),
}));

describe('SourcesPage Round 3 safety & pagination fixes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.listRuleSubs.mockResolvedValue([
      {
        id: 'sub_aoaostar',
        name: 'aoaostar/legado',
        url: 'https://example.com/sub.json',
        type: 0,
        defaultEnabled: false,
      },
    ]);
    mocks.listReplaceRules.mockResolvedValue([]);
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it('defaults subscription orphan cleanup to unchecked, requires confirmation with count, and surfaces delete errors', async () => {
    mocks.listLegadoSourcesSummary.mockImplementation(
      async (opts?: { subId?: string; enabledOnly?: boolean }) => {
        if (opts?.subId === 'sub_aoaostar' && opts.enabledOnly) {
          return { items: [], total: 3, limit: 1, offset: 0 };
        }
        if (opts?.subId === 'sub_aoaostar') {
          return { items: [], total: 103, limit: 1, offset: 0 };
        }
        return { items: [], total: 103, limit: 80, offset: 0 };
      },
    );
    mocks.deleteRuleSub.mockRejectedValueOnce(new Error('sqlite busy'));

    render(<SourcesPage />);

    // Switch to Subscriptions tab.
    const subsTab = await screen.findByRole('button', { name: /Subscriptions \(1\)/ });
    fireEvent.click(subsTab);

    // Checkbox "Also delete disabled orphan sources..." MUST default to false.
    const cleanupCheckbox = screen.getByLabelText(
      'Also delete disabled orphan sources when deleting a subscription',
    ) as HTMLInputElement;
    expect(cleanupCheckbox.checked).toBe(false);

    // Click Delete subscription -> opens confirmation modal WITHOUT calling deleteRuleSub yet.
    fireEvent.click(screen.getByRole('button', { name: 'Delete subscription' }));
    expect(mocks.deleteRuleSub).not.toHaveBeenCalled();
    expect(
      await screen.findByText(
        'Delete subscription "aoaostar/legado"? Existing sources will be kept and detached.',
      ),
    ).toBeTruthy();

    // Cancel closes dialog without deleting.
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(mocks.deleteRuleSub).not.toHaveBeenCalled();

    // Check cleanup option, re-open delete -> queries summary totals and shows 100 disabled sources (103 - 3).
    fireEvent.click(cleanupCheckbox);
    expect(cleanupCheckbox.checked).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Delete subscription' }));
    expect(
      await screen.findByText(
        'Delete subscription "aoaostar/legado"? Up to 100 disabled sources owned by this subscription may be removed.',
      ),
    ).toBeTruthy();
    expect(mocks.deleteRuleSub).not.toHaveBeenCalled();

    // Confirming when server rejects displays notice instead of crashing/leaving modal stuck.
    fireEvent.click(screen.getByRole('button', { name: 'Confirm Delete' }));
    await waitFor(() => {
      expect(mocks.deleteRuleSub).toHaveBeenCalledWith('sub_aoaostar', { cleanupSources: true });
    });
    expect(await screen.findByText('Delete failed: sqlite busy')).toBeTruthy();
  });

  it('resets loadingMoreSources when an in-flight Load more request is superseded by a filter change', async () => {
    const makeSource = (idx: number) => ({
      sourceId: `src_${idx}`,
      bookSourceUrl: `https://s-${idx}.example.com`,
      bookSourceName: `Source ${idx}`,
      bookSourceType: 0,
      customOrder: idx,
      enabled: false,
      enabledExplore: true,
      respondTime: 100,
    });

    let resolveLoadMore!: (val: {
      items: ReturnType<typeof makeSource>[];
      total: number;
      limit: number;
      offset: number;
    }) => void;

    mocks.listLegadoSourcesSummary.mockImplementation(
      (opts?: { offset?: number; q?: string; enabledOnly?: boolean }) => {
        if ((opts?.offset ?? 0) > 0) {
          return new Promise((resolve) => {
            resolveLoadMore = resolve;
          });
        }
        if (opts?.q === 'Alpha') {
          return Promise.resolve({
            items: [makeSource(999)],
            total: 10,
            limit: 80,
            offset: 0,
          });
        }
        return Promise.resolve({
          items: [makeSource(1)],
          total: 5,
          limit: 80,
          offset: 0,
        });
      },
    );

    render(<SourcesPage />);

    const loadMoreBtn = (await screen.findByRole('button', {
      name: /Load more \(4 remaining\)/,
    })) as HTMLButtonElement;
    expect(loadMoreBtn.disabled).toBe(false);

    // Click Load more (append=true stays in flight indefinitely via resolveLoadMore).
    fireEvent.click(loadMoreBtn);
    await waitFor(() => {
      expect(loadMoreBtn.disabled).toBe(true);
    });

    // Type a search filter while Load more is still pending (180ms debounce runs normally).
    const searchInput = screen.getByPlaceholderText('Search source name, group, or URL…');
    fireEvent.change(searchInput, { target: { value: 'Alpha' } });

    // Superseded Load more MUST NOT stay stuck disabled!
    const refreshedBtn = await screen.findByRole('button', {
      name: /Load more \(9 remaining\)/,
    });
    expect((refreshedBtn as HTMLButtonElement).disabled).toBe(false);

    // Resolving the stale Load more promise afterwards must not clobber newer filtered list.
    await act(async () => {
      resolveLoadMore({ items: [makeSource(2)], total: 5, limit: 80, offset: 1 });
      await Promise.resolve();
    });
    expect(screen.getByText('Source 999')).toBeTruthy();
    expect(screen.queryByText('Source 2')).toBeNull();
  });
});
