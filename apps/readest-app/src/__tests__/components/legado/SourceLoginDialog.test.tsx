// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import SourceLoginDialog from '@/components/legado/SourceLoginDialog';

const mocks = vi.hoisted(() => ({
  getLegadoLoginUI: vi.fn(),
  runLegadoLoginAction: vi.fn(),
}));

vi.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => (key: string) => key,
}));
vi.mock('@/context/EnvContext', () => ({
  useEnv: () => ({ envConfig: {}, appService: null }),
}));

vi.mock('@/services/bookroom/discoverApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/bookroom/discoverApi')>();
  return {
    ...actual,
    getLegadoLoginUI: (...args: unknown[]) => mocks.getLegadoLoginUI(...args),
    runLegadoLoginAction: (...args: unknown[]) => mocks.runLegadoLoginAction(...args),
  };
});

describe('SourceLoginDialog (P0-C hardening)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(cleanup);

  it('clears stale state on sourceId switch, masks password fields, and merges row defaults', async () => {
    mocks.getLegadoLoginUI.mockResolvedValueOnce({
      rows: [
        { name: '用户名', type: 'text', default: 'default-user' },
        { name: '密码', type: 'text' },
      ],
    });

    const { rerender } = render(
      <SourceLoginDialog sourceId='src-a' sourceName='Source A' onClose={vi.fn()} />,
    );

    const passwordInput = (await screen.findByLabelText('Password')) as HTMLInputElement;
    expect(passwordInput.type).toBe('password');

    fireEvent.change(passwordInput, { target: { value: 'secret-pass' } });
    mocks.runLegadoLoginAction.mockResolvedValueOnce({ ok: true, message: 'Signed in A' });
    fireEvent.click(screen.getByRole('button', { name: 'Login' }));

    await waitFor(() => expect(mocks.runLegadoLoginAction).toHaveBeenCalledTimes(1));
    expect(mocks.runLegadoLoginAction).toHaveBeenCalledWith(
      'src-a',
      { 用户名: 'default-user', 密码: 'secret-pass' },
      '',
      expect.any(AbortSignal),
    );

    // Switch to Source B whose login-ui fails -> old rows/credentials cleared and submit disabled.
    mocks.getLegadoLoginUI.mockRejectedValueOnce(new Error('Network fail'));
    rerender(<SourceLoginDialog sourceId='src-b' sourceName='Source B' onClose={vi.fn()} />);

    await waitFor(() => expect(screen.getByText('Operation failed')).toBeTruthy());
    expect(screen.queryByLabelText('Password')).toBeNull();
    const submitBtn = screen.getByRole('button', { name: 'Login' }) as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(true);
  });

  it('rejects javascript: loginUrl schemes and renders Invalid login URL notice', async () => {
    mocks.getLegadoLoginUI.mockResolvedValueOnce({
      unsupported: true,
      loginUrl: 'javascript:alert(1)',
      rows: [],
    });

    render(<SourceLoginDialog sourceId='src-unsafe' sourceName='Unsafe' onClose={vi.fn()} />);

    expect(await screen.findByText('Invalid login URL')).toBeTruthy();
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('discards stale run() callback response when sourceId changes mid-flight', async () => {
    mocks.getLegadoLoginUI
      .mockResolvedValueOnce({
        rows: [{ name: 'Token', type: 'text', default: 'tok-a' }],
      })
      .mockResolvedValueOnce({
        rows: [{ name: 'Email', type: 'text' }],
      });

    let resolveAction!: (val: { ok: boolean; message: string }) => void;
    mocks.runLegadoLoginAction.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveAction = resolve;
        }),
    );

    const onClose = vi.fn();
    const { rerender } = render(
      <SourceLoginDialog sourceId='src-1' sourceName='S1' onClose={onClose} />,
    );
    await screen.findByLabelText('Token');
    fireEvent.click(screen.getByRole('button', { name: 'Login' }));

    rerender(<SourceLoginDialog sourceId='src-2' sourceName='S2' onClose={onClose} />);
    await screen.findByLabelText('Email');

    resolveAction({ ok: true, message: 'Stale A' });
    await Promise.resolve();
    await Promise.resolve();

    expect(screen.queryByText('Stale A')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });
});
