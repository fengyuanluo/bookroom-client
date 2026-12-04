// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  listDeviceKeys: vi.fn(),
  createDeviceKey: vi.fn(),
  revokeDeviceKey: vi.fn(),
  writeTextToClipboard: vi.fn(async (_text: string) => true),
  dispatch: vi.fn(),
}));

vi.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => (key: string, opts?: Record<string, unknown>) =>
    opts ? key.replace(/\{\{(\w+)\}\}/g, (_m, k: string) => String(opts[k] ?? '')) : key,
}));

vi.mock('@/services/bookroom/devices', () => ({
  listDeviceKeys: (...args: unknown[]) => mocks.listDeviceKeys(...args),
  createDeviceKey: (...args: unknown[]) => mocks.createDeviceKey(...args),
  revokeDeviceKey: (...args: unknown[]) => mocks.revokeDeviceKey(...args),
}));

vi.mock('@/utils/clipboard', () => ({
  writeTextToClipboard: (text: string) => mocks.writeTextToClipboard(text),
}));

vi.mock('@/utils/event', () => ({
  eventDispatcher: { dispatch: mocks.dispatch },
}));

import { DeviceKeysSection } from '@/app/user/components/DeviceKeysSection';

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  cleanup();
});

describe('DeviceKeysSection', () => {
  it('renders empty state when no device keys exist', async () => {
    mocks.listDeviceKeys.mockResolvedValueOnce([]);
    render(<DeviceKeysSection server='https://books.example.com' />);

    expect(await screen.findByText('No device keys yet')).toBeTruthy();
    expect(screen.getByLabelText('Device name')).toBeTruthy();
  });

  it('validates empty device name and focuses input on failed submit', async () => {
    mocks.listDeviceKeys.mockResolvedValueOnce([]);
    render(<DeviceKeysSection server='https://books.example.com' />);
    await screen.findByText('No device keys yet');

    fireEvent.click(screen.getByRole('button', { name: 'Issue Key' }));

    expect(screen.getByText('Enter a device name')).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByLabelText('Device name'));
    expect(mocks.createDeviceKey).not.toHaveBeenCalled();
  });

  it('creates a key, displays one-time secret with copy & KOSync details, and dismisses', async () => {
    mocks.listDeviceKeys.mockResolvedValueOnce([]);
    mocks.createDeviceKey.mockResolvedValueOnce({
      device: { id: 'dev-1', name: 'Kobo Clara', createdAt: '2026-12-01T10:00:00Z' },
      key: 'br_secret_once_123',
      kosyncUsername: 'alice',
    });
    render(<DeviceKeysSection server='https://books.example.com' />);
    await screen.findByText('No device keys yet');

    fireEvent.change(screen.getByLabelText('Device name'), { target: { value: 'Kobo Clara' } });
    fireEvent.click(screen.getByRole('button', { name: 'Issue Key' }));

    expect(await screen.findByText('br_secret_once_123')).toBeTruthy();
    expect(screen.getByText(/This key is shown only once/i)).toBeTruthy();
    expect(screen.getByText('alice')).toBeTruthy();
    expect(screen.getByText('https://books.example.com/kosync')).toBeTruthy();
    expect(screen.getByText('https://books.example.com/opds')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Copy device key' }));
    await waitFor(() =>
      expect(mocks.writeTextToClipboard).toHaveBeenCalledWith('br_secret_once_123'),
    );

    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(screen.queryByText('br_secret_once_123')).toBeNull();
    expect(screen.getByText('Kobo Clara')).toBeTruthy();
  });

  it('requires inline confirmation before revoking a device key', async () => {
    mocks.listDeviceKeys.mockResolvedValueOnce([
      {
        id: 'dev-1',
        name: 'KOReader PocketBook',
        createdAt: '2026-11-01T00:00:00Z',
        lastUsedAt: '2026-11-20T00:00:00Z',
      },
    ]);
    mocks.revokeDeviceKey.mockResolvedValueOnce(undefined);

    render(<DeviceKeysSection server='https://books.example.com' />);
    expect(await screen.findByText('KOReader PocketBook')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Revoke' }));
    expect(mocks.revokeDeviceKey).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('button', { name: 'Confirm Revoke' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Revoke' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm Revoke' }));

    await waitFor(() => expect(mocks.revokeDeviceKey).toHaveBeenCalledWith('dev-1'));
    expect(await screen.findByText('No device keys yet')).toBeTruthy();
  });

  it('shows error banner and retries loading on failure', async () => {
    mocks.listDeviceKeys
      .mockRejectedValueOnce(new Error('Network down'))
      .mockResolvedValueOnce([{ id: 'dev-2', name: 'Kindle', createdAt: '2026-12-01T00:00:00Z' }]);

    render(<DeviceKeysSection server='https://books.example.com' />);
    expect(await screen.findByText('Network down')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Kindle')).toBeTruthy();
  });
});
