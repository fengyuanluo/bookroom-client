// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  changePassword: vi.fn(),
  dispatch: vi.fn(),
}));

vi.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => (key: string) => key,
}));

vi.mock('@/services/bookroom/session', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/bookroom/session')>()),
  changePassword: (...args: unknown[]) => mocks.changePassword(...args),
}));

vi.mock('@/utils/event', () => ({
  eventDispatcher: { dispatch: mocks.dispatch },
}));

import AccountActions from '@/app/user/components/AccountActions';

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  cleanup();
});

describe('AccountActions change password form', () => {
  it('renders visible labels for all 3 password fields and toggles password visibility', () => {
    render(<AccountActions onLogout={vi.fn()} onManageSync={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: 'Change Password' }));

    const currentInput = screen.getByLabelText('Current password') as HTMLInputElement;
    const newInput = screen.getByLabelText('New password') as HTMLInputElement;
    const confirmInput = screen.getByLabelText('Confirm new password') as HTMLInputElement;

    expect(currentInput.type).toBe('password');
    expect(newInput.type).toBe('password');
    expect(confirmInput.type).toBe('password');

    fireEvent.click(screen.getByRole('button', { name: 'Show new password' }));
    expect(newInput.type).toBe('text');
  });

  it('validates min 8 chars and confirmation match, focuses first invalid field, and clears errors on Cancel', () => {
    render(<AccountActions onLogout={vi.fn()} onManageSync={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Change Password' }));

    fireEvent.change(screen.getByLabelText('Current password'), { target: { value: 'oldpass1' } });
    fireEvent.change(screen.getByLabelText('New password'), { target: { value: 'short' } });
    fireEvent.change(screen.getByLabelText('Confirm new password'), {
      target: { value: 'different' },
    });

    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    expect(screen.getByText('Password must be at least 8 characters')).toBeTruthy();
    expect(screen.getByText('The new passwords do not match')).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByLabelText('New password'));
    expect(mocks.changePassword).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByLabelText('Current password')).toBeNull();

    // Reopening starts clean without stale error messages.
    fireEvent.click(screen.getByRole('button', { name: 'Change Password' }));
    expect(screen.queryByText('Password must be at least 8 characters')).toBeNull();
  });

  it('submits valid password change and shows success toast', async () => {
    mocks.changePassword.mockResolvedValueOnce(undefined);
    render(<AccountActions onLogout={vi.fn()} onManageSync={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Change Password' }));

    fireEvent.change(screen.getByLabelText('Current password'), { target: { value: 'oldpass1' } });
    fireEvent.change(screen.getByLabelText('New password'), { target: { value: 'newpass123' } });
    fireEvent.change(screen.getByLabelText('Confirm new password'), {
      target: { value: 'newpass123' },
    });

    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() =>
      expect(mocks.changePassword).toHaveBeenCalledWith('oldpass1', 'newpass123'),
    );
    expect(mocks.dispatch).toHaveBeenCalledWith('toast', {
      type: 'success',
      message: 'Password changed',
    });
  });
});
