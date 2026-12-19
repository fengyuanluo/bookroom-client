// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ViewSettings } from '@/types/book';

const state = vi.hoisted(() => ({
  uiLocale: 'ja',
  viewSettings: {
    ttsMediaMetadata: 'sentence',
    ttsPlayerStyle: 'full',
    ttsHighlightGranularity: 'word',
    ttsHighlightOptions: { style: 'highlight', color: '#808080' },
    ttsSkipInlineAnnotations: false,
  } as unknown as ViewSettings,
  token: null as string | null,
  user: null as { id: string } | null,
  push: vi.fn(),
}));

vi.mock('@/context/AuthContext', () => ({
  useAuth: () => ({ token: state.token, user: state.user }),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: state.push }),
}));

vi.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => (value: string, opts?: Record<string, unknown>) =>
    opts ? value.replace(/{{(\w+)}}/g, (_m, k) => String(opts[k])) : value,
}));

vi.mock('@/utils/misc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/utils/misc')>()),
  getLocale: () => state.uiLocale,
}));

vi.mock('@/context/EnvContext', () => ({
  useEnv: () => ({ envConfig: {} }),
}));

vi.mock('@/store/readerStore', () => ({
  useReaderStore: () => ({ getViewSettings: () => state.viewSettings }),
}));

vi.mock('@/store/settingsStore', () => {
  const store = {
    settings: {
      globalViewSettings: state.viewSettings,
      globalReadSettings: { customTtsHighlightColors: [] },
    },
    setSettings: vi.fn((settings: typeof store.settings) => {
      store.settings = settings;
    }),
    saveSettings: vi.fn(),
  };
  return { useSettingsStore: Object.assign(() => store, { getState: () => store }) };
});

vi.mock('@/hooks/useResetSettings', () => ({
  useResetViewSettings: () => vi.fn(),
}));

vi.mock('@/helpers/settings', () => ({
  saveViewSettings: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@/services/tts/providers/bookCacheStore', () => ({
  getTTSCacheConfig: () => ({ enabled: false, budgetMB: 200 }),
  setTTSCacheConfig: vi.fn(),
}));

vi.mock('@/components/settings/theme/TTSHighlightStyleEditor', () => ({
  default: (p: {
    onCustomColorsChange: (c: string[]) => void;
    hideTextAhead?: boolean;
    onHideTextAheadChange?: (h: boolean) => void;
  }) => (
    <>
      <button onClick={() => p.onCustomColorsChange(['#123456'])}>Add TTS color</button>
      <button onClick={() => p.onHideTextAheadChange?.(!p.hideTextAhead)}>Toggle ahead</button>
    </>
  ),
}));

const ARIA = { id: 'en-US-AriaNeural', name: 'Aria', lang: 'en-US', gender: 'female' as const };
const HEART = { id: 'kokoro:af_heart', name: 'Heart', lang: 'en-US', tier: 'plus' as const };
const ETHAN = {
  id: 'omnivoice:ethan',
  name: 'Ethan',
  lang: 'en-US',
  tier: 'pro' as const,
  disabled: true,
};
vi.mock('@/services/tts/voiceLibrary', () => ({
  loadVoiceLibrary: async () => ({
    languages: ['en', 'fr'],
    getVoices: async (lang: string) =>
      lang === 'en'
        ? [
            {
              id: 'readest-tts',
              name: 'Readest Voice',
              engine: 'readest-tts',
              voices: [HEART, ETHAN],
            },
            { id: 'edge-tts', name: 'Edge TTS', engine: 'edge-tts', voices: [ARIA] },
          ]
        : [],
  }),
}));

vi.mock('@/services/tts/voicePreview', () => ({
  canPreviewEngine: () => true,
  primeVoicePreview: vi.fn(),
  suspendReadingForPreview: vi.fn().mockResolvedValue(false),
  playVoicePreview: vi.fn().mockResolvedValue(undefined),
  READEST_TTS_ENGINE: 'readest-tts',
}));

import { saveViewSettings } from '@/helpers/settings';
import { playVoicePreview } from '@/services/tts/voicePreview';
import { useSettingsStore } from '@/store/settingsStore';
import { TTSUtils } from '@/services/tts/TTSUtils';
import TTSPanel from '@/components/settings/TTSPanel';

describe('TTSPanel voice library row', () => {
  beforeEach(() => {
    localStorage.clear();
    state.uiLocale = 'en-US';
  });

  afterEach(cleanup);

  it("names the language's default voice, else says it is automatic", async () => {
    const { unmount } = render(<TTSPanel bookKey='' onRegisterReset={vi.fn()} />);
    expect(await screen.findByText('English · Automatic')).toBeTruthy();
    unmount();
    TTSUtils.setDefaultVoice('edge-tts', 'en', ARIA.id);
    render(<TTSPanel bookKey='' onRegisterReset={vi.fn()} />);
    expect(await screen.findByText('English · Aria')).toBeTruthy();
  });

  it('opens the voice library, whose pick names the new default on return', async () => {
    render(<TTSPanel bookKey='' onRegisterReset={vi.fn()} />);
    fireEvent.click(await screen.findByText('Voice Library'));
    fireEvent.click(await screen.findByText('Aria'));
    expect(TTSUtils.getDefaultVoice('en')).toEqual({ engine: 'edge-tts', voiceId: ARIA.id });
    fireEvent.click(screen.getByText('TTS'));
    expect(await screen.findByText('English · Aria')).toBeTruthy();
  });
});

describe('TTSPanel sign-in round trip from the voice library', () => {
  // Leaving for /auth or /user unmounts Settings; coming back mounts it afresh.
  const mount = () => render(<TTSPanel bookKey='' onRegisterReset={vi.fn()} />);
  const openVoiceLibrary = async () => {
    const view = mount();
    fireEvent.click(await screen.findByText('Voice Library'));
    await screen.findByText('Ethan');
    return view;
  };
  const expectPanel = async () => {
    expect(await screen.findByText('Custom TTS Services')).toBeTruthy();
    expect(screen.queryByLabelText('Language'), 'opens on the TTS panel').toBeNull();
  };

  beforeEach(() => {
    localStorage.clear();
    state.uiLocale = 'en-US';
    state.user = null;
    state.push.mockReset();
    vi.mocked(playVoicePreview).mockClear();
  });

  afterEach(cleanup);

  it('a preview that plays stays on the page, so a later open starts on the panel', async () => {
    state.user = { id: 'u' };
    const { unmount } = await openVoiceLibrary();
    fireEvent.click(screen.getByLabelText('Preview Aria'));
    await waitFor(() => expect(playVoicePreview).toHaveBeenCalled());
    expect(state.push).not.toHaveBeenCalled();
    unmount();

    mount();
    await expectPanel();
  });
});

describe('TTSPanel inline reading annotations', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.uiLocale = 'ja';
    state.viewSettings.ttsSkipInlineAnnotations = false;
  });

  afterEach(cleanup);

  it('shows an opt-in switch and persists it as a view setting', async () => {
    render(<TTSPanel bookKey='book-1' onRegisterReset={vi.fn()} />);
    const row = screen.getByText('Skip Parenthetical Readings').closest('label')!;
    const toggle = row.querySelector('input[type="checkbox"]') as HTMLInputElement;

    expect(toggle.checked).toBe(false);
    fireEvent.click(toggle);

    await waitFor(() =>
      expect(saveViewSettings).toHaveBeenCalledWith(
        {},
        'book-1',
        'ttsSkipInlineAnnotations',
        true,
        false,
        false,
      ),
    );
  });

  it('shows the switch when the UI language is Korean', () => {
    state.uiLocale = 'ko';

    render(<TTSPanel bookKey='book-1' onRegisterReset={vi.fn()} />);

    expect(screen.getByText('Skip Parenthetical Readings')).toBeTruthy();
  });

  it('hides the switch when the UI language is not Japanese or Korean', () => {
    state.uiLocale = 'en-US';

    render(<TTSPanel bookKey='book-1' onRegisterReset={vi.fn()} />);

    expect(screen.queryByText('Skip Parenthetical Readings')).toBeNull();
  });
});

const getCustomServicesRow = () =>
  screen.getByText('Custom TTS Services').closest('button') as HTMLButtonElement;

describe('TTSPanel audio cache', () => {
  afterEach(cleanup);

  it('has no audio sync switch of its own (Book Data sync covers it)', () => {
    const { container } = render(<TTSPanel bookKey='book-1' onRegisterReset={vi.fn()} />);
    expect(container.querySelector("[data-setting-id='settings.tts.audioCache']")).not.toBeNull();
    expect(container.querySelector("[data-setting-id='settings.tts.audioCacheSync']")).toBeNull();
  });
});

describe('TTSPanel custom TTS services', () => {
  beforeEach(() => {
    state.push.mockReset();
  });

  afterEach(cleanup);

  it('opens the services page', () => {
    render(<TTSPanel bookKey='book-1' onRegisterReset={vi.fn()} />);
    expect(getCustomServicesRow().textContent).not.toContain('Premium');
    fireEvent.click(getCustomServicesRow());
    expect(state.push).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('Add TTS Service'));
    expect(screen.getByLabelText('Base URL')).toBeTruthy();
  });
});

describe('TTSPanel custom highlight colors (#7490)', () => {
  afterEach(cleanup);

  it('hands the store a new settings snapshot so account sync publishes it', () => {
    const store = useSettingsStore.getState();
    const previous = store.settings;
    render(<TTSPanel bookKey='' onRegisterReset={vi.fn()} />);
    fireEvent.click(screen.getByText('Add TTS color'));

    const next = useSettingsStore.getState().settings;
    expect(next).not.toBe(previous);
    expect(next.globalReadSettings.customTtsHighlightColors).toEqual(['#123456']);
    expect(previous.globalReadSettings.customTtsHighlightColors).toEqual([]);
    expect(store.saveSettings).toHaveBeenLastCalledWith({}, next);
  });
});

describe('TTSPanel hide text ahead (#8715)', () => {
  afterEach(cleanup);

  it('persists ttsHideTextAhead toggle and resets it to false', () => {
    let resetFn: (() => void) | undefined;
    vi.mocked(saveViewSettings).mockClear();
    render(
      <TTSPanel
        bookKey='book-1'
        onRegisterReset={(fn) => {
          resetFn = fn;
        }}
      />,
    );
    fireEvent.click(screen.getByText('Toggle ahead'));
    expect(saveViewSettings).toHaveBeenCalledWith(
      {},
      'book-1',
      'ttsHideTextAhead',
      true,
      false,
      false,
    );
    resetFn?.();
    expect(saveViewSettings).toHaveBeenCalledWith(
      {},
      'book-1',
      'ttsHideTextAhead',
      false,
      false,
      false,
    );
  });
});
