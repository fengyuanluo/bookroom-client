import { isWebAppPlatform } from '@/services/environment';
import { AppService } from '@/types/system';
import { BufferedTTSClient } from './BufferedTTSClient';
import { createBookTTSCacheStore } from './providers/bookCacheStore';
import { CachingProvider, type TTSCacheStore } from './providers/cache';
import { EdgeSpeechProvider } from './providers/edge';
import { SpeechProvider } from './providers/types';
import { TTSController } from './TTSController';

// Everything engine-independent (scheduler, playout, word tracking, preload)
// lives in BufferedTTSClient; the Edge specifics live in EdgeSpeechProvider.
// This subclass keeps the persisted 'edge-tts' client name and owns the one
// policy that needs app context: the wss -> https transport fallback, which
// depends on the user's auth state.
export { DEFAULT_SENTENCE_GAP_SEC } from './BufferedTTSClient';

export class EdgeTTSClient extends BufferedTTSClient {
  #edgeProvider: EdgeSpeechProvider;

  // `store` is the controller's shared per-book cache store (null: caching
  // off). Omitted, the client builds its own (standalone use and tests).
  constructor(
    controller?: TTSController,
    appService?: AppService | null,
    store?: TTSCacheStore | null,
  ) {
    const edgeProvider = new EdgeSpeechProvider();
    let provider: SpeechProvider = edgeProvider;
    // Per-book persistent cache on every platform: appService.openDatabase
    // rides tauri-plugin-turso natively and turso WASM over OPFS on the
    // web. The book key lands on the controller in init(), after this
    // constructor, hence the lazy resolver — the hash is the part of the
    // key before the first dash (see TTSSessionManager.getBookHashFromKey;
    // inlined to avoid a module cycle through the session manager).
    const cacheStore =
      store === undefined
        ? createBookTTSCacheStore(appService, () => controller?.bookKey?.split('-')[0] || null)
        : store;
    if (cacheStore) {
      provider = new CachingProvider(edgeProvider, cacheStore);
    }
    super(provider, controller, appService);
    this.#edgeProvider = edgeProvider;
  }

  override async init(): Promise<boolean> {
    // Web builds cannot set custom WebSocket headers required by Edge TTS and
    // BookRoom does not expose an /api/tts/edge proxy, so Edge TTS is disabled
    // on web even when a persistent per-book cache store is attached.
    if (isWebAppPlatform()) {
      this.voices = [];
      this.initialized = false;
      return false;
    }
    this.voices = await this.#edgeProvider.getAllVoices();
    if (await this.#edgeProvider.init()) {
      this.initialized = true;
      return true;
    }
    // The probe failed: blocked, or offline. With a persistent cache a
    // pre-downloaded book still plays (hits play, misses skip via the
    // provider's permanent error), so init as cache-only rather than fail.
    if (this.provider instanceof CachingProvider) {
      this.initialized = true;
      return true;
    }
    this.initialized = false;
    return false;
  }

  override canDownload(): boolean {
    return !isWebAppPlatform() && super.canDownload();
  }
}
