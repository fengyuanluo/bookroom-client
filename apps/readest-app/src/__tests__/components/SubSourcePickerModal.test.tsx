// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  isAndroidApp: true,
  acquireBack: vi.fn(),
  releaseBack: vi.fn(),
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

import SubSourcePickerModal from '@/components/settings/integrations/SubSourcePickerModal';
import type { RemoteSubSource } from '@/types/searchSource';
import { eventDispatcher } from '@/utils/event';

describe('SubSourcePickerModal regressions (CLI-P1-18, CLI-P1-21, CLI-P2-15)', () => {
  beforeEach(() => {
    h.isAndroidApp = true;
    h.acquireBack.mockClear();
    h.releaseBack.mockClear();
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
});
