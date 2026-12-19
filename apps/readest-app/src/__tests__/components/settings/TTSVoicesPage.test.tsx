// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { TTSVoicesGroup } from '@/services/tts/types';
import type { VoiceLibrary } from '@/services/tts/voiceLibrary';

const state = vi.hoisted(() => ({
  range: null as Range | null,
  play: vi.fn(),
}));

vi.mock('@/context/EnvContext', () => ({ useEnv: () => ({ envConfig: {}, appService: null }) }));
vi.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => (key: string, opts?: Record<string, unknown>) =>
    opts ? key.replace(/{{(\w+)}}/g, (_m, k) => String(opts[k])) : key,
}));
vi.mock('@/utils/misc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/utils/misc')>()),
  getLocale: () => 'en-US',
}));
vi.mock('@/store/readerProgressStore', () => ({
  getBookProgress: () => (state.range ? { range: state.range } : null),
}));
vi.mock('@/services/tts/voicePreview', () => ({
  canPreviewEngine: () => true,
  primeVoicePreview: vi.fn(),
  suspendReadingForPreview: vi.fn().mockResolvedValue(false),
  playVoicePreview: state.play,
}));

import { TTSUtils } from '@/services/tts/TTSUtils';
import TTSVoicesPage from '@/components/settings/TTSVoicesPage';

const VOICES: Record<string, TTSVoicesGroup[]> = {
  en: [
    {
      id: 'readest-tts',
      name: 'Readest Voice',
      engine: 'readest-tts',
      voices: [
        { id: 'kokoro:af_heart', name: 'Heart', lang: 'en-US', gender: 'female' },
        {
          id: 'omnivoice:ethan',
          name: 'Ethan',
          lang: 'en-US',
          gender: 'male',
          disabled: true,
        },
      ],
    },
    {
      id: 'edge-tts',
      name: 'Edge TTS',
      engine: 'edge-tts',
      voices: [{ id: 'en-GB-OliverNeural', name: 'Oliver', lang: 'en-GB', gender: 'male' }],
    },
  ],
  fr: [
    {
      id: 'edge-tts',
      name: 'Edge TTS',
      engine: 'edge-tts',
      voices: [{ id: 'fr-FR-YvetteNeural', name: 'Yvette', lang: 'fr-FR', gender: 'female' }],
    },
  ],
};

const library: VoiceLibrary = {
  languages: ['en', 'fr'],
  getVoices: async (lang) => VOICES[lang] ?? [],
};

// Each custom service is a group of its own under the one custom engine.
const customLibrary: VoiceLibrary = {
  languages: ['en'],
  getVoices: async () => [
    {
      id: 'custom-tts:kokoro',
      name: 'Kokoro',
      literalName: true,
      engine: 'custom-tts',
      voices: [{ id: 'kokoro:bella', name: 'Bella', lang: 'en-US', literalName: true }],
    },
    {
      id: 'custom-tts:openai',
      name: 'OpenAI',
      literalName: true,
      engine: 'custom-tts',
      voices: [{ id: 'openai:alloy', name: 'Alloy', lang: 'en-US', literalName: true }],
    },
    ...VOICES['en']!.filter((group) => group.engine === 'edge-tts'),
  ],
};

const engineSelect = () => screen.getByLabelText('Voice Engine') as HTMLSelectElement;
const pickEngine = (label: string) => {
  const option = [...engineSelect().options].find((o) => o.text === label)!;
  fireEvent.change(engineSelect(), { target: { value: option.value } });
};

const renderPage = (props: Partial<React.ComponentProps<typeof TTSVoicesPage>> = {}) => {
  const onDefaultChange = vi.fn();
  render(
    <TTSVoicesPage
      library={library}
      lang='en'
      bookKey={null}
      onBack={vi.fn()}
      onDefaultChange={onDefaultChange}
      initialSection=''
      onLeave={vi.fn()}
      {...props}
    />,
  );
  return { onDefaultChange };
};

describe('TTSVoicesPage', () => {
  beforeEach(() => {
    localStorage.clear();
    state.range = null;
    state.play.mockReset().mockResolvedValue(undefined);
  });

  afterEach(cleanup);

  it("picks a language's default voice without touching the other languages", async () => {
    const { onDefaultChange } = renderPage();
    fireEvent.click(await screen.findByText('Oliver'));
    expect(TTSUtils.getDefaultVoice('en')).toEqual({
      engine: 'edge-tts',
      voiceId: 'en-GB-OliverNeural',
    });
    expect(onDefaultChange).toHaveBeenCalled();
    expect(screen.getByText('Oliver').closest('button')!.getAttribute('aria-current')).toBe('true');

    fireEvent.change(screen.getByLabelText('Language'), { target: { value: 'fr' } });
    fireEvent.click(await screen.findByText('Yvette'));
    expect(TTSUtils.getDefaultVoice('fr')?.voiceId).toBe('fr-FR-YvetteNeural');
    expect(TTSUtils.getDefaultVoice('en')?.voiceId).toBe('en-GB-OliverNeural');
  });

  it('from the library, a preview reads a sample in the voice’s own language', async () => {
    renderPage();
    fireEvent.click(await screen.findByLabelText('Preview Oliver'));
    await waitFor(() => expect(state.play).toHaveBeenCalled());
    expect(state.play.mock.calls[0]![0]).toMatchObject({
      engine: 'edge-tts',
      voiceId: 'en-GB-OliverNeural',
      lang: 'en-GB',
      text: expect.stringMatching(/^Hello!/),
    });
  });

  it('with a book open, the language is the book’s and previews read its page', async () => {
    const doc = new DOMParser().parseFromString(
      '<body><p id="p">Call me Ishmael. Some years ago, never mind how long precisely, I went to sea.</p></body>',
      'text/html',
    );
    state.range = doc.createRange();
    state.range.selectNodeContents(doc.getElementById('p')!);
    renderPage({ bookKey: 'book-1' });
    expect(screen.queryByLabelText('Language')).toBeNull();
    expect(screen.getByText('English')).toBeTruthy();
    fireEvent.click(await screen.findByLabelText('Preview Heart'));
    await waitFor(() => expect(state.play).toHaveBeenCalled());
    expect(state.play.mock.calls[0]![0]).toMatchObject({
      lang: 'en',
      text: 'Call me Ishmael. Some years ago, never mind how long precisely, I went to sea.',
    });
  });

  it('offers each custom service on its own, by its name', async () => {
    renderPage({ library: customLibrary });
    await screen.findByText('Alloy');
    expect([...engineSelect().options].map((o) => o.text)).toEqual([
      'All',
      'Kokoro',
      'OpenAI',
      'Edge TTS',
    ]);
    pickEngine('OpenAI');
    expect(screen.getByText('Alloy')).toBeTruthy();
    expect(screen.queryByText('Bella')).toBeNull();
  });
});
