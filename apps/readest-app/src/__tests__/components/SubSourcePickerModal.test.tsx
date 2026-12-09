// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  isAndroidApp: true,
  acquireBack: vi.fn(),
  releaseBack: vi.fn(),
  listExternalSubSources: vi.fn(),
}));

vi.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => (key: string, vars?: Record<string, unknown>) =>
    vars ? key.replace(/\{\{(\w+)\}\}/g, (_m, k: string) => String(vars[k] ?? '')) : key,
}));

vi.mock('@/context/EnvContext', () => ({
  useOptionalEnv: () => ({
    appService: { isAndroidApp: h.isAndroidApp },
  }),
  useEnv: () => ({
    appService: { isAndroidApp: h.isAndroidApp },
  }),
}));

vi.mock('@/store/deviceStore', () => ({
  useDeviceControlStore: {
    getState: () => ({
      acquireBackKeyInterception: h.acquireBack,
      releaseBackKeyInterception: h.releaseBack,
    }),
  },
}));

vi.mock('@/services/bookroom/externalClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/bookroom/externalClient')>();
  return {
    ...actual,
    listExternalSubSources: (...args: unknown[]) => h.listExternalSubSources(...args),
  };
});

import SubSourcePickerModal from '@/components/settings/integrations/SubSourcePickerModal';
import { ExternalSourceError } from '@/services/bookroom/externalTransport';
import type { RemoteSubSource, SearchSource } from '@/types/searchSource';
import { eventDispatcher } from '@/utils/event';

describe('SubSourcePickerModal regressions (CLI-P1-18, CLI-P1-21, CLI-P2-15)', () => {
  beforeEach(() => {
    h.isAndroidApp = true;
    h.acquireBack.mockClear();
    h.releaseBack.mockClear();
    h.listExternalSubSources.mockReset();
  });

  afterEach(() => {
    cleanup();
  });

  it('intercepts Android Back and ignores IME composing Escape (CLI-P1-18)', () => {
    const onClose = vi.fn();
    const outerBack = vi.fn(() => true);
    eventDispatcher.onSync('native-key-down', outerBack);

    const staticItems: RemoteSubSource[] = [
      {
        id: 's1',
        name: 'Source 1',
        kind: 'opds',
        enabled: true,
        supportsSearch: true,
        supportsExplore: true,
      },
    ];

    try {
      const { unmount } = render(
        <SubSourcePickerModal
          isOpen
          title='Sub-sources'
          staticSubSources={staticItems}
          onSave={vi.fn()}
          onClose={onClose}
        />,
      );

      expect(h.acquireBack).toHaveBeenCalledTimes(1);

      // Composing Escape must not dismiss modal.
      fireEvent.keyDown(window, { key: 'Escape', keyCode: 229, isComposing: true });
      expect(onClose).not.toHaveBeenCalled();

      // Android Back consumes the event before underlying listeners (e.g. library search back).
      const handled = eventDispatcher.dispatchSync('native-key-down', { keyName: 'Back' });
      expect(handled).toBe(true);
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(outerBack).not.toHaveBeenCalled();

      unmount();
      expect(h.releaseBack).toHaveBeenCalledTimes(1);
    } finally {
      eventDispatcher.offSync('native-key-down', outerBack);
    }
  });

  it('never selects disabled sub-sources via Select All, Toggle Group, or initial seeding (CLI-P2-15)', () => {
    const onSave = vi.fn();
    const onClose = vi.fn();
    const items: RemoteSubSource[] = [
      {
        id: 'en-1',
        name: 'Enabled One',
        group: 'Mixed',
        kind: 'legado',
        enabled: true,
        supportsSearch: true,
        supportsExplore: true,
      },
      {
        id: 'dis-1',
        name: 'Disabled One',
        group: 'Mixed',
        kind: 'legado',
        enabled: false,
        supportsSearch: true,
        supportsExplore: true,
      },
      {
        id: 'dis-only',
        name: 'Disabled Only',
        group: 'DeadGroup',
        kind: 'legado',
        enabled: false,
        supportsSearch: true,
        supportsExplore: true,
      },
    ];

    render(
      <SubSourcePickerModal
        isOpen
        title='Sub-sources'
        staticSubSources={items}
        initialSelectedIds={['dis-1', 'en-1']}
        onSave={onSave}
        onClose={onClose}
      />,
    );

    // Disabled item passed in initialSelectedIds must not be checked or locked in.
    expect((screen.getByLabelText('Disabled One') as HTMLInputElement).checked).toBe(false);
    expect((screen.getByLabelText('Enabled One') as HTMLInputElement).checked).toBe(true);

    // Filter to DeadGroup (contains only disabled items), click Select All & Toggle Group.
    fireEvent.click(screen.getByRole('tab', { name: 'DeadGroup' }));
    fireEvent.click(screen.getByRole('button', { name: 'Select All' }));
    fireEvent.click(screen.getByRole('button', { name: 'Toggle Group' }));
    expect((screen.getByLabelText('Disabled Only') as HTMLInputElement).checked).toBe(false);

    // Save only includes enabled items (all enabled -> undefined).
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(onSave).toHaveBeenCalledWith(undefined);
  });

  it('disables Save when every sub-source is disabled', () => {
    const items: RemoteSubSource[] = [
      {
        id: 'dis-1',
        name: 'Disabled One',
        group: 'G1',
        kind: 'legado',
        enabled: false,
        supportsSearch: true,
        supportsExplore: true,
      },
    ];
    render(
      <SubSourcePickerModal
        isOpen
        title='Sub-sources'
        staticSubSources={items}
        onSave={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Select All' }));
    expect((screen.getByLabelText('Disabled One') as HTMLInputElement).checked).toBe(false);
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('uses E-Ink contrast classes without eink-bordered on active group tabs (CLI-P1-21)', () => {
    const items: RemoteSubSource[] = [
      {
        id: 's1',
        name: 'One',
        group: 'Literature',
        kind: 'opds',
        enabled: true,
        supportsSearch: true,
        supportsExplore: true,
      },
    ];
    render(
      <SubSourcePickerModal
        isOpen
        title='Sub-sources'
        staticSubSources={items}
        onSave={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const allTab = screen.getByRole('tab', { name: 'All' });
    const litTab = screen.getByRole('tab', { name: 'Literature' });
    expect(allTab.className).toContain('eink-contrast');
    expect(allTab.className).toContain('not-eink:bg-primary');
    expect(allTab.className).not.toContain('eink-bordered');
    expect(litTab.className).toContain('eink-bordered');
  });

  it('splits comma-separated group and groups[] pills and displays paused/unavailable/disabledReason (CLI-SS-003, CLI-SS-011)', () => {
    const onSave = vi.fn();
    const items: RemoteSubSource[] = [
      {
        id: 'src_1',
        name: 'Multi-Group Source',
        group: 'Audit,Test',
        groups: ['Audit', 'Test'],
        kind: 'legado',
        enabled: true,
        status: 'paused',
        disabledReason: 'Cooling down after challenge wall',
        challengeKind: 'cloudflare_turnstile',
        supportsSearch: true,
        supportsExplore: false,
      },
      {
        id: 'src_2',
        name: 'Fallback Comma Source',
        group: 'Classic, Fiction',
        kind: 'catalog',
        enabled: true,
        status: 'unavailable',
        supportsSearch: true,
        supportsExplore: false,
      },
    ];
    render(
      <SubSourcePickerModal
        isOpen
        title='Sub-sources'
        staticSubSources={items}
        onSave={onSave}
        onClose={vi.fn()}
      />,
    );

    expect(screen.getByText('Paused')).toBeTruthy();
    expect(screen.getByText('Unavailable')).toBeTruthy();
    expect(screen.getByText('Cooling down after challenge wall')).toBeTruthy();
    expect(screen.getByText('Turnstile challenge')).toBeTruthy();

    // Selecting "Test" pill must keep Multi-Group Source visible instead of emptying list!
    fireEvent.click(screen.getByRole('tab', { name: 'Test' }));
    expect(screen.getByText('Multi-Group Source')).toBeTruthy();
    expect(screen.queryByText('Fallback Comma Source')).toBeNull();

    // Selecting "Fiction" pill (parsed from comma-separated group string) must keep Fallback Comma Source visible!
    fireEvent.click(screen.getByRole('tab', { name: 'Fiction' }));
    expect(screen.getByText('Fallback Comma Source')).toBeTruthy();
    expect(screen.queryByText('Multi-Group Source')).toBeNull();

    // Toggle Group on Fiction toggles src_2 off
    fireEvent.click(screen.getByRole('button', { name: 'Toggle Group' }));
    expect((screen.getByLabelText('Fallback Comma Source') as HTMLInputElement).checked).toBe(
      false,
    );
  });

  it('surfaces explicit auth prompt with Edit Credentials action on 401/403 instead of notSupported (CLI-SEARCH-002, CLI-SS-005)', async () => {
    const source: SearchSource = {
      id: 'ext-brs',
      name: 'BRS',
      url: 'https://bs.example.com',
      enabled: true,
      anonymous: true,
    };
    const onEditCredentials = vi.fn();
    const onClose = vi.fn();
    h.listExternalSubSources.mockRejectedValueOnce(
      new ExternalSourceError('invalid or expired access token', 401, true),
    );

    render(
      <SubSourcePickerModal
        isOpen
        title='Sub-sources'
        source={source}
        onEditCredentials={onEditCredentials}
        onSave={vi.fn()}
        onClose={onClose}
      />,
    );

    await waitFor(() =>
      expect(
        screen.getByText('Authentication required — configure access token or login credentials'),
      ).toBeTruthy(),
    );
    expect(
      screen.queryByText(
        'This server does not expose individual sub-sources; all upstream sources on it will be searched.',
      ),
    ).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Edit Credentials' }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onEditCredentials).toHaveBeenCalledWith(source);
  });

  it('allows clearing stale saved sub-source filters when server reports notSupported (CLI-SS-015)', async () => {
    const source: SearchSource = {
      id: 'ext-old',
      name: 'Old Server',
      url: 'https://old.example.com',
      enabled: true,
      anonymous: true,
    };
    const onSave = vi.fn();
    const onClose = vi.fn();
    h.listExternalSubSources.mockResolvedValueOnce(null);

    render(
      <SubSourcePickerModal
        isOpen
        title='Sub-sources'
        source={source}
        initialSelectedIds={['stale-1', 'stale-2']}
        onSave={onSave}
        onClose={onClose}
      />,
    );

    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Clear Selection' })).toBeTruthy(),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Clear Selection' }));
    expect(onSave).toHaveBeenCalledWith(undefined);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
