// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CatalogManager } from '@/app/opds/components/CatalogManager';
import { useCustomOPDSStore } from '@/store/customOPDSStore';
import { useSettingsStore } from '@/store/settingsStore';
import type { SystemSettings } from '@/types/settings';

vi.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => (key: string, opts?: Record<string, unknown>) =>
    opts ? key.replace(/\{\{(\w+)\}\}/g, (_m, k: string) => String(opts[k] ?? '')) : key,
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
}));
vi.mock('@/context/EnvContext', () => ({
  useEnv: () => ({ envConfig: {}, appService: { isOnlineCatalogsAccessible: false } }),
}));
vi.mock('@/services/opds', () => ({
  loadSubscriptionState: vi.fn(async () => ({ lastCheckedAt: 0, failedEntries: [] })),
  deleteSubscriptionState: vi.fn(),
}));
vi.mock('@/app/opds/utils/opdsUtils', () => ({
  getUnaddedPopularCatalogs: () => [],
  validateOPDSURL: vi.fn(),
}));
vi.mock('@/services/sync/passphraseGate', () => ({ ensurePassphraseUnlocked: vi.fn() }));
vi.mock('@/services/sync/syncCategories', () => ({ isCredentialsSyncEnabled: () => false }));
vi.mock('@/services/sync/replicaPublish', () => ({
  publishReplicaUpsert: vi.fn(),
  publishReplicaDelete: vi.fn(),
}));

beforeEach(() => {
  useSettingsStore.setState({
    settings: {
      opdsCatalogs: [],
      kosync: { enabled: false },
      grimmory: { enabled: true },
    } as unknown as SystemSettings,
  });
  useCustomOPDSStore.setState({ catalogs: [], loading: false });
});

afterEach(() => {
  cleanup();
});

describe('CatalogManager Sync Progress With accessibility and configuration hint', () => {
  it('binds label and aria-describedby and warns when selected service is not connected', () => {
    render(<CatalogManager />);

    fireEvent.click(screen.getByRole('button', { name: 'Add Catalog' }));

    const select = screen.getByLabelText('Sync Progress With') as HTMLSelectElement;
    const describedBy = select.getAttribute('aria-describedby');
    expect(describedBy).toBeTruthy();
    expect(document.getElementById(describedBy!)?.textContent).toContain(
      'Progress and notes of books downloaded from this catalog',
    );

    fireEvent.change(select, { target: { value: 'kosync' } });
    expect(screen.getByText(/KOReader Sync is not connected yet/i)).toBeTruthy();

    fireEvent.change(select, { target: { value: 'grimmory' } });
    expect(screen.queryByText(/is not connected yet/i)).toBeNull();
  });
});
