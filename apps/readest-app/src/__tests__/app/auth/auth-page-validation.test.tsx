// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  push: vi.fn(),
  back: vi.fn(),
  adoptSession: vi.fn(),
  login: vi.fn(),
  saveSettings: vi.fn(async () => {}),
  setSettings: vi.fn(),
  loadSettings: vi.fn(async () => ({ keepLogin: true })),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push, back: mocks.back }),
}));
vi.mock('next/image', () => ({
  default: ({ alt }: { alt: string }) => <span data-alt={alt} />,
}));
vi.mock('@/context/AuthContext', () => ({
  useAuth: () => ({ login: mocks.adoptSession }),
}));
vi.mock('@/context/EnvContext', () => ({
  useEnv: () => ({
    envConfig: { getAppService: async () => ({ loadSettings: mocks.loadSettings }) },
    appService: { appPlatform: 'web', hasSafeAreaInset: false },
  }),
}));
vi.mock('@/hooks/useTheme', () => ({ useTheme: vi.fn() }));
vi.mock('@/hooks/useEnsureSettingsLoaded', () => ({ useEnsureSettingsLoaded: () => true }));
vi.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => (key: string) => key,
}));
vi.mock('@/store/themeStore', () => ({
  useThemeStore: () => ({
    safeAreaInsets: { top: 0, right: 0, bottom: 0, left: 0 },
    isRoundedWindow: false,
    isIPhoneDuo: false,
  }),
}));
vi.mock('@/store/settingsStore', () => ({
  useSettingsStore: () => ({
    settings: { keepLogin: true },
    setSettings: mocks.setSettings,
    saveSettings: mocks.saveSettings,
  }),
}));
vi.mock('@/store/trafficLightStore', () => ({
  useTrafficLightStore: () => ({ isTrafficLightVisible: false }),
}));
vi.mock('@/services/environment', () => ({
  getBaseUrl: () => '',
  isTauriAppPlatform: () => false,
}));
vi.mock('@/services/bookroom/session', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/bookroom/session')>()),
  login: (...args: unknown[]) => mocks.login(...args),
}));
vi.mock('@/components/WindowButtons', () => ({ default: () => null }));

import AuthPage from '@/app/auth/page';

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  cleanup();
});

describe('AuthPage form validation and navigation', () => {
  it('validates fields on submit, sets aria-invalid, and focuses first invalid field', () => {
    render(<AuthPage />);

    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));

    const serverInput = screen.getByLabelText('Remote Address');
    expect(serverInput.getAttribute('aria-invalid')).toBe('true');
    expect(serverInput.getAttribute('aria-describedby')).toBe('server-error');
    expect(screen.getByText('Enter the remote address')).toBeTruthy();
    expect(document.activeElement).toBe(serverInput);
    expect(mocks.login).not.toHaveBeenCalled();
  });

  it('validates invalid remote URL format on blur', () => {
    render(<AuthPage />);
    const serverInput = screen.getByLabelText('Remote Address');

    fireEvent.change(serverInput, { target: { value: 'ftp://books.example.com' } });
    fireEvent.blur(serverInput);

    expect(screen.getByText('Enter a valid HTTP or HTTPS address')).toBeTruthy();
    expect(serverInput.getAttribute('aria-invalid')).toBe('true');
  });

  it('toggles password visibility via accessible button', () => {
    render(<AuthPage />);
    const passwordInput = screen.getByLabelText('Password') as HTMLInputElement;
    expect(passwordInput.type).toBe('password');

    const toggle = screen.getByRole('button', { name: 'Show password' });
    expect(toggle.getAttribute('aria-pressed')).toBe('false');

    fireEvent.click(toggle);
    expect(passwordInput.type).toBe('text');
    expect(screen.getByRole('button', { name: 'Hide password' }).getAttribute('aria-pressed')).toBe(
      'true',
    );
  });

  it('awaits saveSettings(keepLogin: false) with double-click guard before leaving', async () => {
    let resolveSave: () => void = () => {};
    mocks.saveSettings.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveSave = resolve;
        }),
    );

    render(<AuthPage />);
    const backButton = screen.getByRole('button', { name: 'Go Back' });
    fireEvent.click(backButton);
    fireEvent.click(backButton);

    expect(mocks.back).not.toHaveBeenCalled();
    await waitFor(() => expect(mocks.saveSettings).toHaveBeenCalledTimes(1));

    resolveSave();
    await waitFor(() => expect(mocks.back).toHaveBeenCalledTimes(1));
  });
});
