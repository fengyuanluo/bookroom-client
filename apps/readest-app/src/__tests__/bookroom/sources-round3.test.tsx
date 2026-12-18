// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import SourcesPage from '@/app/sources/page';
import { DropdownProvider } from '@/context/DropdownContext';
import type { LegadoSourceSummary } from '@/services/bookroom/discoverApi';

const mocks = vi.hoisted(() => ({
  listLegadoSourcesSummary: vi.fn(),
  listLegadoSourceIds: vi.fn(),
  listLegadoSourceGroups: vi.fn(),
  patchLegadoSource: vi.fn(),
  batchLegadoSources: vi.fn(),
  exportSelectedLegadoSources: vi.fn(),
  streamLegadoSourceCheck: vi.fn(),
  saveFile: vi.fn(),
  push: vi.fn(),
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

vi.mock('@/hooks/useAppRouter', () => ({
  useAppRouter: () => ({ push: mocks.push, back: vi.fn(), replace: vi.fn() }),
}));

vi.mock('@/context/EnvContext', () => ({
  useEnv: () => ({ envConfig: {}, appService: { saveFile: mocks.saveFile } }),
}));

vi.mock('@/services/bookroom/discoverApi', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/bookroom/discoverApi')>()),
  listLegadoSourcesSummary: (...args: unknown[]) => mocks.listLegadoSourcesSummary(...args),
  listLegadoSourceIds: (...args: unknown[]) => mocks.listLegadoSourceIds(...args),
  listLegadoSourceGroups: (...args: unknown[]) => mocks.listLegadoSourceGroups(...args),
  patchLegadoSource: (...args: unknown[]) => mocks.patchLegadoSource(...args),
  batchLegadoSources: (...args: unknown[]) => mocks.batchLegadoSources(...args),
  exportSelectedLegadoSources: (...args: unknown[]) => mocks.exportSelectedLegadoSources(...args),
  streamLegadoSourceCheck: (...args: unknown[]) => mocks.streamLegadoSourceCheck(...args),
}));

const makeSource = (
  idx: number,
  patch: Partial<LegadoSourceSummary> = {},
): LegadoSourceSummary => ({
  sourceId: `src_${idx}`,
  bookSourceUrl: `https://s-${idx}.example.com`,
  bookSourceName: `Source ${idx}`,
  bookSourceType: 0,
  customOrder: idx,
  enabled: false,
  enabledExplore: true,
  respondTime: 100,
  ...patch,
});

type ListOpts = {
  limit?: number;
  offset?: number;
  q?: string;
  filter?: string;
  group?: string;
  sort?: string;
  order?: string;
};

const pageOf = (list: LegadoSourceSummary[], opts?: ListOpts) => {
  const limit = opts?.limit ?? 80;
  const offset = opts?.offset ?? 0;
  return { items: list.slice(offset, offset + limit), total: list.length, limit, offset };
};

const renderPage = () =>
  render(
    <DropdownProvider>
      <SourcesPage />
    </DropdownProvider>,
  );

const lastListCall = () => mocks.listLegadoSourcesSummary.mock.calls.at(-1)?.[0] as ListOpts;

const openSelectionMenu = () => {
  const buttons = screen.getAllByRole('button', { name: 'More menu' });
  fireEvent.click(buttons[buttons.length - 1]!);
};

describe('SourcesPage (Legado BookSourceActivity)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    mocks.listLegadoSourceGroups.mockResolvedValue([{ name: '精品', count: 3 }]);
    mocks.listLegadoSourceIds.mockResolvedValue({ ids: [], total: 0 });
    mocks.batchLegadoSources.mockResolvedValue(1);
    mocks.saveFile.mockResolvedValue(true);
  });

  afterEach(() => {
    cleanup();
  });

  it('drops a superseded load-more request without leaving a spinner', async () => {
    let resolveLoadMore!: (val: ReturnType<typeof pageOf>) => void;
    mocks.listLegadoSourcesSummary.mockImplementation((opts?: ListOpts) => {
      if ((opts?.offset ?? 0) > 0) {
        return new Promise((resolve) => {
          resolveLoadMore = resolve;
        });
      }
      if (opts?.q === 'Alpha') {
        return Promise.resolve({ items: [makeSource(999)], total: 10, limit: 80, offset: 0 });
      }
      return Promise.resolve({ items: [makeSource(1)], total: 5, limit: 80, offset: 0 });
    });

    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: 'Load more' }));
    expect(await screen.findByRole('status', { name: 'Loading…' })).toBeTruthy();

    fireEvent.change(screen.getByPlaceholderText('Search book sources'), {
      target: { value: 'Alpha' },
    });

    expect(await screen.findByText('Source 999')).toBeTruthy();
    expect(screen.queryByRole('status', { name: 'Loading…' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Load more' })).toBeTruthy();

    await act(async () => {
      resolveLoadMore({ items: [makeSource(2)], total: 5, limit: 80, offset: 1 });
      await Promise.resolve();
    });
    expect(screen.getByText('Source 999')).toBeTruthy();
    expect(screen.queryByText('Source 2')).toBeNull();
  });

  it('loads more after toggling a source without skipping or duplicating rows', async () => {
    const serverRows = [
      makeSource(0, {
        sourceId: 'src_e0',
        bookSourceName: 'Enabled E0',
        enabled: true,
        customOrder: 100,
      }),
      makeSource(1, {
        sourceId: 'src_e1',
        bookSourceName: 'Enabled E1',
        enabled: true,
        customOrder: 1,
      }),
      ...Array.from({ length: 80 }, (_, idx) =>
        makeSource(idx, {
          sourceId: `src_d${idx}`,
          bookSourceName: `Disabled D${String(idx).padStart(2, '0')}`,
        }),
      ),
    ];
    const sortedRows = () =>
      [...serverRows].sort((a, b) => {
        if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
        if (a.customOrder !== b.customOrder) return a.customOrder - b.customOrder;
        return a.bookSourceName.localeCompare(b.bookSourceName);
      });
    mocks.listLegadoSourcesSummary.mockImplementation(async (opts?: ListOpts) =>
      pageOf(sortedRows(), opts),
    );
    mocks.patchLegadoSource.mockImplementation(
      async (sourceId: string, patch: { enabled?: boolean }) => {
        const row = serverRows.find((r) => r.sourceId === sourceId)!;
        if (typeof patch.enabled === 'boolean') row.enabled = patch.enabled;
        return row;
      },
    );

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      renderPage();
      expect(await screen.findByText('Enabled E0')).toBeTruthy();
      expect(screen.queryByText('Disabled D78')).toBeNull();

      // Disabling E0 moves it past index 80 on the server, shifting D78 into page 1.
      fireEvent.click(screen.getByLabelText('Enable Enabled E0'));
      await waitFor(() => {
        expect(mocks.patchLegadoSource).toHaveBeenCalledWith('src_e0', { enabled: false });
      });

      fireEvent.click(screen.getByRole('button', { name: 'Load more' }));

      expect(await screen.findByText('Disabled D78')).toBeTruthy();
      expect(screen.getByText('Disabled D79')).toBeTruthy();
      expect(screen.getAllByText('Enabled E0')).toHaveLength(1);
      for (let i = 0; i < 80; i++) {
        expect(screen.getAllByText(`Disabled D${String(i).padStart(2, '0')}`)).toHaveLength(1);
      }
      expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
      expect(errSpy).not.toHaveBeenCalled();
    } finally {
      errSpy.mockRestore();
    }
  }, 15_000);

  it('sends Sort and Groups menu choices to the server query', async () => {
    mocks.listLegadoSourcesSummary.mockImplementation(async (opts?: ListOpts) =>
      pageOf([makeSource(1, { bookSourceGroup: '精品' })], opts),
    );
    renderPage();
    // The group is a subtitle, not part of the title (Legado `getDisPlayNameGroup`
    // style rows read badly on a phone: "Source 1 (精品)" truncates the name).
    expect(await screen.findByText('Source 1')).toBeTruthy();
    expect(screen.getByText('精品')).toBeTruthy();
    expect(lastListCall()).toMatchObject({ sort: 'manual', order: 'asc', offset: 0, limit: 80 });

    fireEvent.click(screen.getByRole('button', { name: 'More' }));
    fireEvent.click(screen.getByRole('menuitem', { name: /^Sort by name/ }));
    await waitFor(() => expect(lastListCall()).toMatchObject({ sort: 'name', order: 'asc' }));

    fireEvent.click(screen.getByRole('button', { name: 'More' }));
    fireEvent.click(screen.getByRole('menuitem', { name: /^Descend order/ }));
    await waitFor(() => expect(lastListCall()).toMatchObject({ sort: 'name', order: 'desc' }));

    fireEvent.click(screen.getByRole('button', { name: 'More' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'need login' }));
    await waitFor(() => expect(lastListCall()).toMatchObject({ filter: 'needLogin' }));

    fireEvent.click(screen.getByRole('button', { name: 'More' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: '精品' }));
    await waitFor(() => expect(lastListCall()).toMatchObject({ group: '精品' }));
    expect(lastListCall().filter).toBeUndefined();
  });

  it('selects the zone between the first and last selection and exports it in list order', async () => {
    mocks.listLegadoSourcesSummary.mockImplementation(async (opts?: ListOpts) =>
      pageOf(
        [1, 2, 3, 4].map((i) => makeSource(i)),
        opts,
      ),
    );
    mocks.exportSelectedLegadoSources.mockResolvedValue('[{"bookSourceName":"x"}]');
    renderPage();
    await screen.findByText('Source 1');

    fireEvent.click(screen.getByRole('checkbox', { name: 'Source 3' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Source 1' }));
    expect(screen.getByText('(2/4)')).toBeTruthy();

    openSelectionMenu();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Select zones' }));
    expect(screen.getByText('(3/4)')).toBeTruthy();
    expect((screen.getByRole('checkbox', { name: 'Source 4' }) as HTMLInputElement).checked).toBe(
      false,
    );

    openSelectionMenu();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Export selected' }));
    await waitFor(() =>
      expect(mocks.saveFile).toHaveBeenCalledWith('bookSource.json', '[{"bookSourceName":"x"}]', {
        mimeType: 'application/json',
      }),
    );
    expect(mocks.exportSelectedLegadoSources).toHaveBeenCalledWith(['src_1', 'src_2', 'src_3']);
  });

  it('selects every matching id through the ids endpoint without materialising the catalog', async () => {
    const rows = Array.from({ length: 250 }, (_, idx) => makeSource(idx));
    mocks.listLegadoSourcesSummary.mockImplementation(async (opts?: ListOpts) =>
      pageOf(rows, opts),
    );
    mocks.listLegadoSourceIds.mockResolvedValue({
      ids: rows.map((r) => r.sourceId),
      total: rows.length,
    });
    renderPage();
    await screen.findByText('Source 0');
    expect(screen.getAllByText(/^Source \d+$/)).toHaveLength(80);

    const bar = screen.getByRole('contentinfo');
    fireEvent.click(within(bar).getByRole('checkbox'));

    await waitFor(() => expect(mocks.listLegadoSourceIds).toHaveBeenCalledTimes(1));
    expect(mocks.listLegadoSourceIds.mock.calls[0]?.[0]).toMatchObject({
      sort: 'manual',
      order: 'asc',
    });
    expect(await screen.findByText('(250/250)')).toBeTruthy();
    // The catalog stays on the first page: select-all must not page in 2,891 rows.
    expect(screen.getAllByText(/^Source \d+$/)).toHaveLength(80);
    expect(mocks.listLegadoSourcesSummary).toHaveBeenCalledTimes(1);

    openSelectionMenu();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Enable selected' }));
    await waitFor(() => expect(mocks.batchLegadoSources).toHaveBeenCalledTimes(1));
    expect(mocks.batchLegadoSources.mock.calls[0]?.[0]).toHaveLength(250);
  });

  it('checks the selection with Legado defaults, shows invalid groups and refreshes the list', async () => {
    mocks.listLegadoSourcesSummary.mockImplementation(async (opts?: ListOpts) =>
      pageOf([makeSource(1), makeSource(2)], opts),
    );
    mocks.streamLegadoSourceCheck.mockImplementation(
      async (req: { ids: string[] }, onEvent: (e: Record<string, unknown>) => void) => {
        onEvent({
          type: 'progress',
          done: 0,
          total: req.ids.length,
          sourceId: 'src_2',
          sourceName: 'Source 2',
        });
        onEvent({
          type: 'result',
          sourceId: 'src_2',
          sourceName: 'Source 2',
          ok: false,
          invalidGroups: ['搜索失效'],
          group: '搜索失效',
          respondTime: 180000,
        });
        onEvent({ type: 'done', total: 1, passed: 0, failed: 1 });
      },
    );
    renderPage();
    await screen.findByText('Source 2');
    const callsBefore = mocks.listLegadoSourcesSummary.mock.calls.length;

    fireEvent.click(screen.getByRole('checkbox', { name: 'Source 2' }));
    openSelectionMenu();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Check the selected source' }));
    const dialog = await screen.findByText('Single book source check timeout (seconds)');
    // The warning names the tags in the UI language, never as raw Chinese tokens.
    expect(
      screen.getByText(
        'Failed checks tag the source in its group (Search failed / Discovery failed / Check timed out). You can clear these tags later from the selection menu.',
      ),
    ).toBeTruthy();
    fireEvent.click(
      within(dialog.closest('div.flex.flex-col.gap-3') as HTMLElement).getByRole('button', {
        name: 'OK',
      }),
    );

    await waitFor(() => expect(mocks.streamLegadoSourceCheck).toHaveBeenCalledTimes(1));
    expect(mocks.streamLegadoSourceCheck.mock.calls[0]?.[0]).toEqual({
      ids: ['src_2'],
      keyword: '我的',
      timeoutSeconds: 180,
      checkDomain: false,
      checkSearch: true,
      checkDiscovery: true,
      checkInfo: true,
      checkCategory: true,
      checkContent: true,
      mode: 'deep',
    });
    expect(await screen.findByText('Search failed')).toBeTruthy();
    await waitFor(() =>
      expect(mocks.listLegadoSourcesSummary.mock.calls.length).toBeGreaterThan(callsBefore),
    );
  });

  it('shows a plain permission message when the server answers 403', async () => {
    const { DiscoverApiError } = await import('@/services/bookroom/discoverApi');
    mocks.listLegadoSourcesSummary.mockRejectedValue(
      new DiscoverApiError('forbidden: admin only', 403, 'forbidden'),
    );
    renderPage();
    expect(await screen.findByText('Administrator permission required')).toBeTruthy();
    expect(screen.queryByText(/admin only/)).toBeNull();
  });
});
