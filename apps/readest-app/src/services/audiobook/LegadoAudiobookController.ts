// Episode-driven hybrid streaming controller for BookRoom Legado audiobooks (`LEGADOAUDIO`).
//
// Implements PlaybackSource (src/services/playback/playbackSource.ts) plus the
// chapter/metadata methods PlayerView consumes, so TTSSessionManager,
// ttsMediaBridge, NowPlayingBar, lock-screen controls, sleep timer,
// stopAtChapterEnd, playback rate, and skip controls all work identically to
// AudiobookController without probing 500-3,000 chapters up front.

import type { AudiobookClock } from './AudiobookClock';
import { getMediaProxyBase, proxiedMediaUrl } from './mediaProxy';
import {
  checkWorkUpdate,
  fetchWorkAudioManifest,
  resolveAbsoluteRelayUrl,
  resolveWorkAudioChapter,
  switchWorkAudioSource,
  type AudioChapterPlayback,
  type WorkAudioManifest,
} from '@/services/bookroom/discoverApi';
import {
  clearLegadoOfflineCache,
  deleteLegadoOfflineChapter,
  getLegadoOfflineChapterUrl,
} from '@/services/bookroom/legadoAudioOffline';
import {
  SKIP_BACKWARD_SEC,
  SKIP_FORWARD_SEC,
  type PlaybackInfo,
  type PlaybackSource,
  type PlaybackState,
} from '@/services/playback/playbackSource';
import type { TTSMark } from '@/services/tts/types';
import type { ABSChapter } from '@/types/audiobookshelf';
import type { AppService } from '@/types/system';
import { eventDispatcher } from '@/utils/event';
import { stubTranslation as _ } from '@/utils/misc';

const TICK_INTERVAL_MS = 15_000;
const EXPIRY_MARGIN_MS = 30_000;
const PREFETCH_REMAINING_SEC = 30;
const CHAPTER_RESTART_SEC = 3;

export type LegadoPlaybackTier = 'offline' | 'direct' | 'proxy' | 'relay';

export interface LegadoResolvedUrls {
  primaryUrl: string;
  fallbackUrl: string | null;
  tier: LegadoPlaybackTier;
  revoke?: () => void;
}

export interface ResolveLegadoUrlsOptions {
  appService: Pick<
    AppService,
    'exists' | 'readFile' | 'resolveFilePath' | 'appPlatform' | 'isIOSApp'
  >;
  bookHash: string;
  chapterIndex: number;
  playback: AudioChapterPlayback;
  sourceId?: string;
  bookUrl?: string;
  forceRelay?: boolean;
  skipOffline?: boolean;
  /** Override platform detection in unit tests. */
  isTauri?: boolean;
  getProxyBase?: typeof getMediaProxyBase;
}

const hasHeaders = (headers?: Record<string, string>): boolean =>
  !!headers && Object.keys(headers).length > 0;

/**
 * 3-tier hybrid URL resolver shared by `/player` and Read-Along narration:
 * 1) Offline chapter cache (`Books/<hash>/legado-audio-offline/<index>.audio`)
 * 2) Direct upstream CDN (or Tauri non-iOS loopback `mediaProxy` with header grant)
 * 3) Automatic BookRoom server `relayUrl` fallback
 */
export async function resolveLegadoChapterUrls(
  opts: ResolveLegadoUrlsOptions,
): Promise<LegadoResolvedUrls> {
  const {
    appService,
    bookHash,
    chapterIndex,
    playback,
    sourceId,
    bookUrl,
    forceRelay = false,
    skipOffline = false,
  } = opts;
  const isIOSNative = Boolean(appService.isIOSApp);
  const isTauri = opts.isTauri ?? appService.appPlatform === 'tauri';
  const relayUrl = resolveAbsoluteRelayUrl(playback.relayUrl);

  // Tier 1: offline chapter cache always wins when available for the current source.
  if (!forceRelay && !skipOffline) {
    const offline = await getLegadoOfflineChapterUrl(appService, bookHash, chapterIndex, {
      sourceId,
      bookUrl,
      preferFilePath: isIOSNative,
    }).catch(() => null);
    if (offline?.url) {
      return {
        primaryUrl: offline.url,
        fallbackUrl: null,
        tier: 'offline',
        revoke: offline.revoke,
      };
    }
  }

  // Tier 2: direct upstream CDN (empty headers) or Tauri non-iOS mediaProxy (with headers).
  const method = (playback.method || 'GET').toUpperCase();
  if (!forceRelay && !playback.preferRelay && method === 'GET' && playback.audioUrl) {
    if (!hasHeaders(playback.headers)) {
      return {
        primaryUrl: playback.audioUrl,
        fallbackUrl: relayUrl || null,
        tier: 'direct',
      };
    }
    if (isTauri && !isIOSNative) {
      try {
        const origin = new URL(playback.audioUrl).origin;
        const proxyFn = opts.getProxyBase ?? getMediaProxyBase;
        const proxyBase = await proxyFn({
          origin,
          headers: playback.headers,
        });
        if (proxyBase) {
          return {
            primaryUrl: proxiedMediaUrl(proxyBase, playback.audioUrl),
            fallbackUrl: relayUrl || null,
            tier: 'proxy',
          };
        }
      } catch {
        // Fall through to server relayUrl.
      }
    }
  }

  // Tier 3: BookRoom server HMAC-signed relay stream.
  if (!relayUrl || !relayUrl.trim()) {
    throw new Error('No playable audio URL available');
  }
  return {
    primaryUrl: relayUrl,
    fallbackUrl: null,
    tier: 'relay',
  };
}

export interface LegadoAudiobookHooks {
  onProgress?: (
    chapterIndex: number,
    offsetSec: number,
    totalChapters: number,
    force: boolean,
  ) => void;
  onManifestChange?: (manifest: WorkAudioManifest) => void;
}

export interface LegadoAudiobookDeps {
  appService: Pick<
    AppService,
    'exists' | 'readFile' | 'resolveFilePath' | 'deleteDir' | 'appPlatform' | 'isIOSApp'
  > &
    Partial<Pick<AppService, 'writeFile' | 'createDir' | 'deleteFile'>>;
  bookHash: string;
  initialChapterIndex: number;
  initialOffsetSec: number;
  resolveChapter?: typeof resolveWorkAudioChapter;
  fetchManifest?: typeof fetchWorkAudioManifest;
  refreshWork?: typeof checkWorkUpdate;
  switchSourceApi?: typeof switchWorkAudioSource;
  clearOfflineCache?: typeof clearLegadoOfflineCache;
  deleteOfflineChapter?: typeof deleteLegadoOfflineChapter;
  resolveUrls?: (opts: ResolveLegadoUrlsOptions) => Promise<LegadoResolvedUrls>;
  getProxyBase?: typeof getMediaProxyBase;
}

interface ActiveAttempt {
  seq: number;
  chapterIndex: number;
  tier: LegadoPlaybackTier;
  primaryUrl: string;
  fallbackUrl: string | null;
  playback: AudioChapterPlayback | null;
  retriedRelay: boolean;
  retriedRefresh: boolean;
}

export class LegadoAudiobookController extends EventTarget implements PlaybackSource {
  readonly kind = 'audiobook' as const;
  readonly isLegadoAudio = true;
  readonly isViewAttached = false;
  stopAtChapterEnd = false;

  #manifest: WorkAudioManifest;
  #clock: AudiobookClock;
  #deps: LegadoAudiobookDeps;
  #hooks: LegadoAudiobookHooks | undefined;
  #chapterIndex: number;
  #initialOffsetSec: number;
  #state: PlaybackState = 'stopped';
  #terminated = false;
  #started = false;
  #loaded = false;
  #pauses = 0;
  #loadSeq = 0;
  #lastKnownOffset = 0;
  #currentDuration = 0;
  #activeRevoke: (() => void) | null = null;
  #tickTimer: ReturnType<typeof setInterval> | null = null;
  #resolvedCache = new Map<number, AudioChapterPlayback>();
  #prefetchInFlight = new Map<number, Promise<AudioChapterPlayback | null>>();
  #activeAttempt: ActiveAttempt | null = null;
  #errorResumeAt: { chapterIndex: number; offsetSec: number; skipOffline?: boolean } | null = null;
  #recoveringError = false;

  #onEnded = (): void => {
    if (this.#terminated) return;
    if (this.stopAtChapterEnd) {
      void this.pause();
      return;
    }
    const lastIndex = this.#manifest.chapters.length - 1;
    if (this.#chapterIndex >= lastIndex) {
      this.#finish('ended');
      return;
    }
    const nextIndex = this.#chapterIndex + 1;
    const wasPlaying = this.#state === 'playing';
    const pauses = this.#pauses;
    void this.#loadChapter(nextIndex, 0)
      .then(async (loaded) => {
        if (
          !loaded ||
          this.#terminated ||
          !wasPlaying ||
          this.#state !== 'playing' ||
          this.#pauses !== pauses
        ) {
          return;
        }
        await this.#clock.play();
        if (this.#terminated || this.#state !== 'playing' || this.#pauses !== pauses) return;
        this.#prefetchChapter(nextIndex + 1);
      })
      .catch(() => this.#handlePlaybackError());
  };

  #onError = (): void => {
    if (this.#terminated) return;
    void this.#handlePlaybackError();
  };

  #onTimeUpdate = (): void => {
    if (this.#terminated) return;
    const cur = this.#safeCurrentTime();
    if (cur > 0 || this.#lastKnownOffset === 0) {
      this.#lastKnownOffset = cur;
    }
    const dur = this.#clock.duration ?? 0;
    if (dur > 0) {
      this.#currentDuration = dur;
    }
    if (
      this.#state === 'playing' &&
      this.#currentDuration > 0 &&
      this.#currentDuration - cur <= PREFETCH_REMAINING_SEC
    ) {
      this.#prefetchChapter(this.#chapterIndex + 1);
    }
  };

  constructor(
    manifest: WorkAudioManifest,
    clock: AudiobookClock,
    deps: LegadoAudiobookDeps,
    hooks?: LegadoAudiobookHooks,
  ) {
    super();
    this.#manifest = manifest;
    this.#clock = clock;
    this.#deps = deps;
    this.#hooks = hooks;
    const maxIndex = Math.max(0, manifest.chapters.length - 1);
    this.#chapterIndex = Math.max(0, Math.min(deps.initialChapterIndex, maxIndex));
    this.#initialOffsetSec = Math.max(0, deps.initialOffsetSec || 0);
    this.#lastKnownOffset = this.#initialOffsetSec;
    this.#clock.addEventListener('ended', this.#onEnded);
    this.#clock.addEventListener('error', this.#onError);
    this.#clock.addEventListener('timeupdate', this.#onTimeUpdate);
  }

  get state(): PlaybackState {
    return this.#state;
  }

  get terminated(): boolean {
    return this.#terminated;
  }

  get rate(): number {
    return this.#clock.playbackRate;
  }

  get nativePlayout(): boolean {
    return this.#clock.nativePlayout === true && this.#errorResumeAt === null;
  }

  getManifest(): WorkAudioManifest {
    return this.#manifest;
  }

  getChapterIndex(): number {
    return this.#chapterIndex;
  }

  getCurrentTier(): LegadoPlaybackTier | null {
    return this.#activeAttempt?.tier ?? null;
  }

  getSourceName(): string {
    return this.#manifest.sourceName || this.#manifest.sourceId;
  }

  getTitle(): string {
    return this.#manifest.title;
  }

  getEpisodeId(): string | undefined {
    return undefined;
  }

  getCurrentChapter(): ABSChapter | null {
    const ch = this.#manifest.chapters[this.#chapterIndex];
    if (!ch) return null;
    return {
      id: ch.index,
      title: ch.title,
      start: 0,
      end: this.#currentDuration,
    };
  }

  getChapters(): ABSChapter[] {
    return this.#manifest.chapters.map((ch) => ({
      id: ch.index,
      title: ch.title,
      start: 0,
      end: 0,
    }));
  }

  async start(): Promise<void> {
    if (this.#terminated) return;
    const pauses = this.#pauses;
    if (!this.#started) {
      this.#started = true;
      try {
        const loaded = await this.#loadChapter(this.#chapterIndex, this.#initialOffsetSec);
        if (!loaded || this.#terminated || this.#pauses !== pauses) return;
      } catch {
        this.#finish('error');
        return;
      }
    } else if (this.#errorResumeAt !== null) {
      const resume = this.#errorResumeAt;
      const expectedSeq = this.#loadSeq + 1;
      this.#errorResumeAt = null;
      try {
        const loaded = await this.#loadChapter(resume.chapterIndex, resume.offsetSec, {
          forceRefresh: true,
          skipOffline: resume.skipOffline,
        });
        if (!loaded || this.#terminated || this.#pauses !== pauses) {
          if (!loaded && !this.#terminated && this.#loadSeq === expectedSeq) {
            this.#errorResumeAt = resume;
          }
          return;
        }
      } catch {
        if (!this.#terminated && this.#loadSeq === expectedSeq) {
          this.#errorResumeAt = resume;
        }
        this.#setState('paused');
        return;
      }
    } else if (
      this.#activeAttempt?.playback &&
      Date.now() >= this.#activeAttempt.playback.expiresAt - EXPIRY_MARGIN_MS
    ) {
      const resumeAt = Math.max(0, this.#safeCurrentTime() || this.#lastKnownOffset);
      try {
        const loaded = await this.#loadChapter(this.#chapterIndex, resumeAt, {
          forceRefresh: true,
          forceRelay: this.#activeAttempt.retriedRelay,
        });
        if (!loaded || this.#terminated || this.#pauses !== pauses) return;
      } catch {
        this.#setState('paused');
        return;
      }
    }
    try {
      await this.#clock.play();
    } catch {
      this.#setState('paused');
      return;
    }
    if (this.#pauses !== pauses || this.#terminated) return;
    this.#setState('playing');
    this.#startTicking();
    this.#emitMark();
    this.#prefetchChapter(this.#chapterIndex + 1);
  }

  async pause(): Promise<void> {
    this.#pauses += 1;
    const offset = this.#safeCurrentTime();
    this.#lastKnownOffset = offset;
    this.#stopTicking();
    this.#clock.pause();
    this.#setState('paused');
    this.#persistProgress(offset, true);
  }

  async forward(byMark?: boolean): Promise<void> {
    if (this.#terminated) return;
    if (byMark) {
      const next = this.#safeCurrentTime() + SKIP_FORWARD_SEC;
      await this.seekToTime(next);
      return;
    }
    if (this.#chapterIndex + 1 >= this.#manifest.chapters.length) return;
    await this.seekToChapter(this.#chapterIndex + 1);
  }

  async backward(byMark?: boolean): Promise<void> {
    if (this.#terminated) return;
    if (byMark) {
      await this.seekToTime(Math.max(0, this.#safeCurrentTime() - SKIP_BACKWARD_SEC));
      return;
    }
    if (this.#safeCurrentTime() > CHAPTER_RESTART_SEC || this.#chapterIndex === 0) {
      await this.seekToTime(0);
      return;
    }
    await this.seekToChapter(this.#chapterIndex - 1);
  }

  async setRate(rate: number): Promise<void> {
    this.#clock.playbackRate = rate;
  }

  async seekToTime(seconds: number): Promise<void> {
    if (this.#terminated) return;
    const clamped =
      this.#currentDuration > 0
        ? Math.max(0, Math.min(seconds, this.#currentDuration))
        : Math.max(0, seconds);
    this.#clock.currentTime = clamped;
    this.#lastKnownOffset = clamped;
    this.#emitMark();
    this.#persistProgress(clamped, false);
  }

  async seekToChapter(index: number): Promise<void> {
    if (this.#terminated) return;
    if (index < 0 || index >= this.#manifest.chapters.length) return;
    const shouldPlay = this.#state === 'playing' || !this.#started;
    const pauses = this.#pauses;
    const loaded = await this.#loadChapter(index, 0);
    if (!loaded || this.#terminated) return;
    if (shouldPlay && this.#pauses === pauses) {
      try {
        await this.#clock.play();
        if (this.#pauses === pauses && !this.#terminated) {
          this.#setState('playing');
          this.#startTicking();
          this.#prefetchChapter(index + 1);
        }
      } catch {
        this.#setState('paused');
      }
    }
  }

  async ensureTimeline(): Promise<WorkAudioManifest> {
    return this.#manifest;
  }

  supportsPlaybackInfo(): boolean {
    return true;
  }

  getPlaybackInfo(): PlaybackInfo | null {
    return {
      position: this.#safeCurrentTime(),
      duration: Math.max(this.#clock.duration ?? 0, this.#currentDuration),
      measuredFraction: 1,
    };
  }

  applyManifest(
    nextManifest: WorkAudioManifest,
    options?: { reloadCurrent?: boolean; resetCache?: boolean },
  ): void {
    this.#manifest = nextManifest;
    this.#errorResumeAt = null;
    if (options?.resetCache) {
      this.#resolvedCache.clear();
      this.#prefetchInFlight.clear();
    }
    const maxIndex = Math.max(0, nextManifest.chapters.length - 1);
    this.#chapterIndex = Math.min(this.#chapterIndex, maxIndex);
    this.#hooks?.onManifestChange?.(nextManifest);
    this.dispatchEvent(new CustomEvent('legado-manifest-change', { detail: nextManifest }));
    this.#emitMark();
    this.#persistProgress(options?.reloadCurrent ? 0 : this.#lastKnownOffset, true);

    if (options?.reloadCurrent && !this.#terminated && nextManifest.chapters.length > 0) {
      const shouldResume = this.#state === 'playing';
      const pauses = this.#pauses;
      void this.#loadChapter(this.#chapterIndex, 0, { forceRefresh: true })
        .then(async (loaded) => {
          if (
            !loaded ||
            this.#terminated ||
            !shouldResume ||
            this.#state !== 'playing' ||
            this.#pauses !== pauses
          ) {
            return;
          }
          await this.#clock.play();
          if (this.#terminated || this.#state !== 'playing' || this.#pauses !== pauses) return;
          this.#prefetchChapter(this.#chapterIndex + 1);
        })
        .catch(() => this.#handlePlaybackError());
    }
  }

  async refreshCatalog(): Promise<WorkAudioManifest> {
    const refreshFn = this.#deps.refreshWork ?? checkWorkUpdate;
    const manifestFn = this.#deps.fetchManifest ?? fetchWorkAudioManifest;
    await refreshFn(this.#manifest.workId);
    if (this.#terminated) return this.#manifest;
    const updated = await manifestFn(this.#manifest.workId);
    if (this.#terminated) return updated;
    this.applyManifest(updated, { reloadCurrent: false, resetCache: false });
    return updated;
  }

  async switchSource(sourceId: string, bookUrl: string): Promise<WorkAudioManifest> {
    const switchFn = this.#deps.switchSourceApi ?? switchWorkAudioSource;
    const clearFn = this.#deps.clearOfflineCache ?? clearLegadoOfflineCache;
    const updated = await switchFn(this.#manifest.workId, { sourceId, bookUrl });
    if (this.#terminated) return updated;
    await clearFn(this.#deps.appService, this.#deps.bookHash).catch(() => {});
    if (this.#terminated) return updated;
    this.applyManifest(updated, { reloadCurrent: true, resetCache: true });
    return updated;
  }

  detachView(): void {
    // No attached reader view.
  }

  async shutdown(): Promise<void> {
    if (!this.#terminated) {
      this.#persistProgress(this.#loaded ? this.#safeCurrentTime() : this.#lastKnownOffset, true);
    }
    this.#terminated = true;
    this.#stopTicking();
    this.#releaseObjectUrl();
    this.#resolvedCache.clear();
    this.#prefetchInFlight.clear();
    this.#clock.removeEventListener('ended', this.#onEnded);
    this.#clock.removeEventListener('error', this.#onError);
    this.#clock.removeEventListener('timeupdate', this.#onTimeUpdate);
    this.#clock.destroy();
  }

  #safeCurrentTime(): number {
    const t = this.#clock.currentTime;
    return Number.isFinite(t) && t >= 0 ? t : 0;
  }

  #releaseObjectUrl(): void {
    if (this.#activeRevoke) {
      try {
        this.#activeRevoke();
      } catch {}
      this.#activeRevoke = null;
    }
  }

  #persistProgress(offsetSec: number, force: boolean): void {
    this.#hooks?.onProgress?.(
      this.#chapterIndex,
      Math.max(0, offsetSec),
      this.#manifest.chapters.length,
      force,
    );
  }

  async #getPlaybackDescriptor(
    chapterIndex: number,
    forceRefresh = false,
  ): Promise<AudioChapterPlayback> {
    if (!forceRefresh) {
      const cached = this.#resolvedCache.get(chapterIndex);
      if (cached && Date.now() < cached.expiresAt - EXPIRY_MARGIN_MS) {
        return cached;
      }
      const inFlight = this.#prefetchInFlight.get(chapterIndex);
      if (inFlight) {
        const prefetched = await inFlight;
        if (prefetched && Date.now() < prefetched.expiresAt - EXPIRY_MARGIN_MS) {
          return prefetched;
        }
      }
    }
    const resolveFn = this.#deps.resolveChapter ?? resolveWorkAudioChapter;
    const fresh = await resolveFn(
      this.#manifest.workId,
      chapterIndex,
      forceRefresh ? { forceRefresh: true } : undefined,
    );
    this.#resolvedCache.set(chapterIndex, fresh);
    return fresh;
  }

  #prefetchChapter(chapterIndex: number): void {
    if (this.#terminated) return;
    if (chapterIndex < 0 || chapterIndex >= this.#manifest.chapters.length) return;
    const cached = this.#resolvedCache.get(chapterIndex);
    if (cached && Date.now() < cached.expiresAt - EXPIRY_MARGIN_MS) return;
    if (this.#prefetchInFlight.has(chapterIndex)) return;

    const resolveFn = this.#deps.resolveChapter ?? resolveWorkAudioChapter;
    const promise = resolveFn(this.#manifest.workId, chapterIndex)
      .then((res) => {
        if (!this.#terminated) {
          this.#resolvedCache.set(chapterIndex, res);
        }
        return res;
      })
      .catch(() => null)
      .finally(() => {
        if (this.#prefetchInFlight.get(chapterIndex) === promise) {
          this.#prefetchInFlight.delete(chapterIndex);
        }
      });
    this.#prefetchInFlight.set(chapterIndex, promise);
  }

  async #loadChapter(
    chapterIndex: number,
    offsetSec: number,
    options?: {
      forceRefresh?: boolean;
      forceRelay?: boolean;
      skipOffline?: boolean;
      rejectIdenticalUrl?: string;
    },
  ): Promise<boolean> {
    const seq = ++this.#loadSeq;
    const resolver = this.#deps.resolveUrls ?? resolveLegadoChapterUrls;

    // Check offline cache first when not forcing relay or skipping offline cache.
    let resolvedUrls: LegadoResolvedUrls | null = null;
    let playback: AudioChapterPlayback | null = null;

    if (!options?.forceRelay && !options?.skipOffline) {
      const offline = await getLegadoOfflineChapterUrl(
        this.#deps.appService,
        this.#deps.bookHash,
        chapterIndex,
        {
          sourceId: this.#manifest.sourceId,
          bookUrl: this.#manifest.bookUrl,
          preferFilePath: Boolean(this.#deps.appService.isIOSApp),
        },
      ).catch(() => null);
      if (seq !== this.#loadSeq || this.#terminated) {
        offline?.revoke?.();
        return false;
      }
      if (offline?.url) {
        resolvedUrls = {
          primaryUrl: offline.url,
          fallbackUrl: null,
          tier: 'offline',
          revoke: offline.revoke,
        };
      }
    }

    if (!resolvedUrls) {
      playback = await this.#getPlaybackDescriptor(chapterIndex, Boolean(options?.forceRefresh));
      if (seq !== this.#loadSeq || this.#terminated) return false;
      resolvedUrls = await resolver({
        appService: this.#deps.appService,
        bookHash: this.#deps.bookHash,
        chapterIndex,
        playback,
        sourceId: this.#manifest.sourceId,
        bookUrl: this.#manifest.bookUrl,
        forceRelay: options?.forceRelay,
        skipOffline: options?.skipOffline,
        getProxyBase: this.#deps.getProxyBase,
      });
      if (seq !== this.#loadSeq || this.#terminated) {
        resolvedUrls.revoke?.();
        return false;
      }
    }

    if (!resolvedUrls.primaryUrl || !resolvedUrls.primaryUrl.trim()) {
      resolvedUrls.revoke?.();
      throw new Error('No playable audio URL available');
    }

    if (options?.rejectIdenticalUrl && resolvedUrls.primaryUrl === options.rejectIdenticalUrl) {
      resolvedUrls.revoke?.();
      throw new Error('Refreshed playback URL is identical to failed URL');
    }

    this.#chapterIndex = chapterIndex;
    this.#started = true;
    this.#currentDuration = 0;
    this.#lastKnownOffset = offsetSec;
    this.#releaseObjectUrl();
    this.#activeRevoke = resolvedUrls.revoke ?? null;

    const attempt: ActiveAttempt = {
      seq,
      chapterIndex,
      tier: resolvedUrls.tier,
      primaryUrl: resolvedUrls.primaryUrl,
      fallbackUrl: resolvedUrls.fallbackUrl,
      playback,
      retriedRelay: resolvedUrls.tier === 'relay',
      retriedRefresh: Boolean(options?.forceRefresh),
    };
    this.#activeAttempt = attempt;

    try {
      await this.#clock.load(resolvedUrls.primaryUrl, offsetSec);
    } catch (err) {
      if (seq !== this.#loadSeq || this.#terminated) return false;
      // Seamless Tier 3 relay fallback on synchronous load rejection.
      if (attempt.fallbackUrl && attempt.fallbackUrl.trim() && !attempt.retriedRelay) {
        attempt.retriedRelay = true;
        attempt.tier = 'relay';
        const relayUrl = attempt.fallbackUrl;
        attempt.primaryUrl = relayUrl;
        attempt.fallbackUrl = null;
        await this.#clock.load(relayUrl, offsetSec);
      } else {
        throw err;
      }
    }

    if (seq !== this.#loadSeq || this.#terminated) return false;
    this.#loaded = true;
    this.#currentDuration = this.#clock.duration ?? 0;
    this.#emitMark();
    this.#persistProgress(offsetSec, true);
    return true;
  }

  async #handlePlaybackError(): Promise<void> {
    if (this.#terminated || this.#recoveringError) return;
    const attempt = this.#activeAttempt;
    const resumeAt = Math.max(0, this.#safeCurrentTime() || this.#lastKnownOffset);
    const wasPlaying = this.#state === 'playing';
    const pauses = this.#pauses;

    // Tier 2 -> Tier 3 seamless fallback without failing or toasting.
    if (attempt && attempt.fallbackUrl && attempt.fallbackUrl.trim() && !attempt.retriedRelay) {
      this.#recoveringError = true;
      const relayUrl = attempt.fallbackUrl;
      attempt.retriedRelay = true;
      attempt.tier = 'relay';
      attempt.primaryUrl = relayUrl;
      attempt.fallbackUrl = null;
      try {
        await this.#clock.load(relayUrl, resumeAt);
        if (this.#terminated || this.#activeAttempt !== attempt) return;
        this.#loaded = true;
        if (wasPlaying && this.#state === 'playing' && this.#pauses === pauses) {
          await this.#clock.play();
        }
        return;
      } catch {
        // Fall through to refresh check / user-facing pause.
      } finally {
        this.#recoveringError = false;
      }
    }

    // Corrupted offline cache recovery: quarantine the corrupt cached file and
    // retry once from network while keeping Tier 2 priority.
    if (attempt && attempt.tier === 'offline' && !attempt.retriedRefresh) {
      this.#quarantineOfflineChapter(attempt.chapterIndex);
      this.#recoveringError = true;
      try {
        const loaded = await this.#loadChapter(attempt.chapterIndex, resumeAt, {
          forceRefresh: true,
          skipOffline: true,
        });
        if (!loaded || this.#terminated) return;
        if (wasPlaying && this.#state === 'playing' && this.#pauses === pauses) {
          await this.#clock.play();
        }
        return;
      } catch {
        // Fall through to paused state + toast, remembering skipOffline for user retry.
      } finally {
        this.#recoveringError = false;
      }
    }

    // Automatic single forceRefresh retry: covers expired descriptors as well as
    // server restarts, LRU grant eviction, and short-TTL CDN links failing before expiresAt.
    if (attempt && attempt.playback && !attempt.retriedRefresh) {
      const isExpired = Date.now() >= attempt.playback.expiresAt - EXPIRY_MARGIN_MS;
      this.#recoveringError = true;
      try {
        const loaded = await this.#loadChapter(attempt.chapterIndex, resumeAt, {
          forceRefresh: true,
          forceRelay: attempt.retriedRelay,
          skipOffline: true,
          rejectIdenticalUrl: isExpired ? undefined : attempt.primaryUrl,
        });
        if (!loaded || this.#terminated) return;
        if (wasPlaying && this.#state === 'playing' && this.#pauses === pauses) {
          await this.#clock.play();
        }
        return;
      } catch {
        // Fall through to paused state + toast.
      } finally {
        this.#recoveringError = false;
      }
    }

    this.#errorResumeAt = {
      chapterIndex: this.#chapterIndex,
      offsetSec: resumeAt,
      ...(attempt?.tier === 'offline' ? { skipOffline: true } : {}),
    };
    this.#stopTicking();
    this.#clock.pause();
    this.#setState('paused');
    this.#persistProgress(resumeAt, true);
    eventDispatcher.dispatch('toast', {
      message: _('Playback interrupted, tap play to retry'),
      type: 'error',
    });
  }

  #quarantineOfflineChapter(chapterIndex: number): void {
    const appService = this.#deps.appService;
    if (this.#deps.deleteOfflineChapter) {
      void this.#deps
        .deleteOfflineChapter(
          appService as Pick<
            AppService,
            'exists' | 'readFile' | 'writeFile' | 'createDir' | 'deleteFile'
          >,
          this.#deps.bookHash,
          chapterIndex,
        )
        .catch(() => {});
      return;
    }
    if (
      typeof appService.writeFile === 'function' &&
      typeof appService.createDir === 'function' &&
      typeof appService.deleteFile === 'function'
    ) {
      void deleteLegadoOfflineChapter(
        appService as Pick<
          AppService,
          'exists' | 'readFile' | 'writeFile' | 'createDir' | 'deleteFile'
        >,
        this.#deps.bookHash,
        chapterIndex,
      ).catch(() => {});
    }
  }

  #setState(next: PlaybackState): void {
    if (this.#state === next) return;
    this.#state = next;
    queueMicrotask(() => {
      this.dispatchEvent(new CustomEvent('tts-state-change', { detail: { state: next } }));
    });
  }

  #emitMark(): void {
    const ch = this.#manifest.chapters[this.#chapterIndex];
    const mark: TTSMark = {
      offset: 0,
      name: `chapter-${this.#chapterIndex}`,
      text: ch?.title ?? this.#manifest.title,
      language: '',
    };
    this.dispatchEvent(new CustomEvent('tts-speak-mark', { detail: mark }));
  }

  #startTicking(): void {
    if (this.#tickTimer) return;
    this.#tickTimer = setInterval(() => {
      const offset = this.#safeCurrentTime();
      this.#lastKnownOffset = offset;
      this.#persistProgress(offset, false);
      this.#emitMark();
    }, TICK_INTERVAL_MS);
  }

  #stopTicking(): void {
    if (this.#tickTimer) {
      clearInterval(this.#tickTimer);
      this.#tickTimer = null;
    }
  }

  #finish(reason: 'ended' | 'error'): void {
    if (this.#terminated) return;
    this.#stopTicking();
    this.#clock.pause();
    this.#setState('stopped');
    this.#terminated = true;
    this.#persistProgress(this.#loaded ? this.#safeCurrentTime() : this.#lastKnownOffset, true);
    queueMicrotask(() => {
      this.dispatchEvent(new CustomEvent('tts-session-ended', { detail: { reason } }));
    });
  }
}

export const asLegadoAudiobookController = (
  source: PlaybackSource | null | undefined,
): LegadoAudiobookController | null =>
  source && 'isLegadoAudio' in source && (source as LegadoAudiobookController).isLegadoAudio
    ? (source as LegadoAudiobookController)
    : null;
