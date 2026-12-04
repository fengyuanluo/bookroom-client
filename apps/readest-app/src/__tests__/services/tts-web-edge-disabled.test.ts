// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { AppService } from '@/types/system';
import type { TTSCacheStore } from '@/services/tts/providers/cache';

const h = vi.hoisted(() => {
  const create = vi.fn().mockResolvedValue(undefined);
  const createAudioData = vi.fn().mockResolvedValue({ data: new ArrayBuffer(8), boundaries: [] });
  const webSpeak = vi.fn(async function* () {
    yield { code: 'end' as const };
  });
  return {
    webPlatform: true,
    create,
    createAudioData,
    webSpeak,
  };
});

vi.mock('@/services/environment', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/environment')>()),
  isWebAppPlatform: () => h.webPlatform,
  isTauriAppPlatform: () => !h.webPlatform,
}));

vi.mock('@/libs/edgeTTS', () => ({
  EdgeSpeechTTS: class MockEdgeSpeechTTS {
    static voices = [
      { id: 'en-US-AriaNeural', name: 'Aria', lang: 'en-US' },
      { id: 'zh-CN-XiaoxiaoNeural', name: 'Xiaoxiao', lang: 'zh-CN' },
    ];
    create = h.create;
    createAudioData = h.createAudioData;
  },
}));

vi.mock('@/services/tts/WebSpeechClient', () => ({
  WebSpeechClient: class MockWebSpeechClient {
    name = 'web-speech';
    initialized = false;
    init = vi.fn(async () => {
      this.initialized = true;
      return true;
    });
    shutdown = vi.fn().mockResolvedValue(undefined);
    speak = h.webSpeak;
    pause = vi.fn().mockResolvedValue(true);
    resume = vi.fn().mockResolvedValue(true);
    stop = vi.fn().mockResolvedValue(undefined);
    setPrimaryLang = vi.fn();
    setRate = vi.fn().mockResolvedValue(undefined);
    setPitch = vi.fn().mockResolvedValue(undefined);
    setVoice = vi.fn().mockResolvedValue(undefined);
    getAllVoices = vi.fn(async () => [{ id: 'web-en', name: 'System English', lang: 'en-US' }]);
    getVoices = vi.fn(async (lang: string) =>
      lang.toLowerCase().startsWith('en')
        ? [
            {
              id: 'web-speech',
              name: 'Web Speech',
              engine: 'web-speech',
              voices: [{ id: 'web-en', name: 'System English', lang: 'en-US' }],
            },
          ]
        : [],
    );
    getGranularities = vi.fn(() => ['word', 'sentence']);
    getCapabilities = vi.fn(() => ({
      wordBoundaries: false,
      mediaClock: false,
      gapControl: false,
      liveRateChange: false,
    }));
    getVoiceId = vi.fn(() => 'web-en');
    getSpeakingLang = vi.fn(() => 'en');
  },
}));

vi.mock('@/services/tts/WebAudioPlayer', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/tts/WebAudioPlayer')>()),
  WebAudioPlayer: class MockWebAudioPlayer {
    ensureContext = vi.fn().mockResolvedValue({});
    decode = vi.fn().mockResolvedValue({ duration: 0.5 });
    startSession = vi.fn(() => 1);
    scheduleChunk = vi.fn();
    endSession = vi.fn();
    abortSession = vi.fn();
    shutdown = vi.fn().mockResolvedValue(undefined);
  },
}));

vi.mock('@/utils/misc', () => ({
  getUserLocale: vi.fn((lang: string) => (lang === 'en' ? 'en-US' : lang)),
  getOSPlatform: vi.fn(() => 'linux'),
  stubTranslation: (key: string) => key,
}));

import { EdgeTTSClient } from '@/services/tts/EdgeTTSClient';
import { TTSController } from '@/services/tts/TTSController';
import { loadVoiceLibrary } from '@/services/tts/voiceLibrary';
import { canPreviewEngine, playVoicePreview } from '@/services/tts/voicePreview';
import { pronounceWord } from '@/services/tts/wordPronouncer';
import type { FoliateView } from '@/types/view';

const noopCacheStore: TTSCacheStore = {
  get: vi.fn().mockResolvedValue(null),
  put: vi.fn().mockResolvedValue(undefined),
  close: vi.fn().mockResolvedValue(undefined),
};

describe('Web platform disables Edge TTS thoroughly (FN-P1-1)', () => {
  beforeEach(() => {
    h.webPlatform = true;
    vi.clearAllMocks();
    (globalThis as unknown as { AudioContext: unknown }).AudioContext = vi.fn();
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
  });

  afterEach(() => {
    h.webPlatform = false;
  });

  test('EdgeTTSClient.init() returns false on web even when backed by CachingProvider', async () => {
    const client = new EdgeTTSClient(undefined, null, noopCacheStore);
    await expect(client.init()).resolves.toBe(false);
    expect(client.initialized).toBe(false);
    expect(h.create).not.toHaveBeenCalled();
    expect(await client.getAllVoices()).toEqual([]);
    expect(client.canDownload()).toBe(false);
  });

  test('EdgeTTSClient.init() stays intact on non-web platforms with CachingProvider', async () => {
    h.webPlatform = false;
    const client = new EdgeTTSClient(undefined, null, noopCacheStore);
    await expect(client.init()).resolves.toBe(true);
    expect(client.initialized).toBe(true);
    expect(h.create).toHaveBeenCalledTimes(1);
    expect(client.canDownload()).toBe(true);
  });

  test('TTSController skips Edge TTS on web and defaults to Web Speech', async () => {
    const mockView = {
      renderer: { primaryIndex: 0, getContents: vi.fn(() => []) },
      book: { sections: [] },
      language: { isCJK: false },
      tts: null,
    } as unknown as FoliateView;
    const controller = new TTSController(null, mockView);
    await controller.init();

    expect(controller.ttsEdgeClient.initialized).toBe(false);
    expect(controller.ttsClient).toBe(controller.ttsWebClient);
    expect(controller.ttsEdgeVoices).toEqual([]);
    expect(h.create).not.toHaveBeenCalled();

    const groups = await controller.getVoices('en');
    expect(groups.map((g) => g.id)).toEqual(['web-speech']);
    expect(groups.some((g) => g.id === 'edge-tts')).toBe(false);
    expect(controller.canDownload()).toBe(false);
  });

  test('loadVoiceLibrary excludes Edge voices on web but keeps them off-web', async () => {
    const webLib = await loadVoiceLibrary({
      appService: { isAndroidApp: false, isIOSApp: false, isLinuxApp: false } as AppService,
      customServices: () => [],
    });
    expect(webLib.languages).toEqual(['en']);
    expect((await webLib.getVoices('en')).map((g) => g.id)).toEqual(['web-speech']);
    expect(await webLib.getVoices('zh')).toEqual([]);

    h.webPlatform = false;
    const nativeLib = await loadVoiceLibrary({
      appService: { isAndroidApp: false, isIOSApp: false, isLinuxApp: false } as AppService,
      customServices: () => [],
    });
    expect(nativeLib.languages).toContain('zh');
    expect((await nativeLib.getVoices('en')).map((g) => g.id)).toContain('edge-tts');
  });

  test('voicePreview disallows Edge TTS preview on web', async () => {
    expect(canPreviewEngine('edge-tts')).toBe(false);
    expect(canPreviewEngine('web-speech')).toBe(true);

    await expect(
      playVoicePreview(
        { engine: 'edge-tts', voiceId: 'en-US-AriaNeural', lang: 'en', text: 'hello' },
        new AbortController().signal,
      ),
    ).rejects.toThrow(/not available on the web platform/i);
    expect(h.createAudioData).not.toHaveBeenCalled();

    h.webPlatform = false;
    expect(canPreviewEngine('edge-tts')).toBe(true);
  });

  test('wordPronouncer skips Edge TTS on web and uses Web Speech directly', async () => {
    const onStatus = vi.fn();
    await pronounceWord('hello', 'en', {}, onStatus);

    expect(h.createAudioData).not.toHaveBeenCalled();
    expect(h.webSpeak).toHaveBeenCalledTimes(1);
    expect(onStatus).toHaveBeenLastCalledWith('ended');
  });
});
