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

  it('prevents duplicate keys and skipped rows after disabling an enabled source before loading more', async () => {
    const serverRows = [
      {
        sourceId: 'src_e0',
        bookSourceUrl: 'https://e0.example.com',
        bookSourceName: 'Enabled High Order E0',
        bookSourceType: 0,
        customOrder: 100,
        enabled: true,
        enabledExplore: true,
        respondTime: 50,
      },
      {
        sourceId: 'src_e1',
        bookSourceUrl: 'https://e1.example.com',
        bookSourceName: 'Enabled First E1',
        bookSourceType: 0,
        customOrder: 1,
        enabled: true,
        enabledExplore: true,
        respondTime: 50,
      },
      ...Array.from({ length: 80 }, (_, idx) => ({
        sourceId: `src_d${idx}`,
        bookSourceUrl: `https://d-${idx}.example.com`,
        bookSourceName: `Disabled Row D${String(idx).padStart(2, '0')}`,
        bookSourceType: 0,
        customOrder: idx,
        enabled: false,
        enabledExplore: true,
        respondTime: 50,
      })),
    ];

    const sortedRows = () =>
      [...serverRows].sort((a, b) => {
        if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
        if (a.customOrder !== b.customOrder) return a.customOrder - b.customOrder;
        return a.bookSourceName.localeCompare(b.bookSourceName);
      });

    mocks.listLegadoSourcesSummary.mockImplementation(
      async (opts?: { limit?: number; offset?: number }) => {
        const list = sortedRows();
        const limit = opts?.limit ?? 80;
        const offset = opts?.offset ?? 0;
        return {
          items: list.slice(offset, offset + limit),
          total: list.length,
          limit,
          offset,
        };
      },
    );

    mocks.patchLegadoSource.mockImplementation(
      async (sourceId: string, patch: { enabled?: boolean }) => {
        const row = serverRows.find((r) => r.sourceId === sourceId);
        if (!row) throw new Error('not found');
        if (typeof patch.enabled === 'boolean') row.enabled = patch.enabled;
        return row;
      },
    );

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      render(<SourcesPage />);

      // Page 1 shows E0 and E1 plus D0..D77 (80 rows); D78 is still on page 2.
      expect(await screen.findByText('Enabled High Order E0')).toBeTruthy();
      expect(screen.queryByText('Disabled Row D78')).toBeNull();
      expect(screen.getByRole('button', { name: 'Load more (2 remaining)' })).toBeTruthy();

      // Disabling E0 drops it past index 80 on the server, shifting D78 into index 79.
      fireEvent.click(screen.getByLabelText('Enable Enabled High Order E0'));
      await waitFor(() => {
        expect(mocks.patchLegadoSource).toHaveBeenCalledWith('src_e0', { enabled: false });
      });

      // Clicking Load more reconciles shifted server ordering without dropping D78 or duplicating E0.
      fireEvent.click(screen.getByRole('button', { name: 'Load more (2 remaining)' }));

      expect(await screen.findByText('Disabled Row D78')).toBeTruthy();
      expect(screen.getByText('Disabled Row D79')).toBeTruthy();
      expect(screen.getAllByText('Enabled High Order E0')).toHaveLength(1);
      for (let i = 0; i < 80; i++) {
        expect(screen.getAllByText(`Disabled Row D${String(i).padStart(2, '0')}`)).toHaveLength(1);
      }
      expect(screen.queryByRole('button', { name: /Load more/ })).toBeNull();
      expect(errSpy).not.toHaveBeenCalled();
    } finally {
      errSpy.mockRestore();
    }
  });
});
