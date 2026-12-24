// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

const sessionMocks = vi.hoisted(() => ({
  getServerUrl: vi.fn(() => 'https://br.example.com'),
  getValidAccessToken: vi.fn(async () => 'tok-123'),
  onAccountReset: vi.fn(),
  getSession: vi.fn(() => ({ user: { id: 'u1' } })),
}));

vi.mock('@/services/bookroom/session', () => sessionMocks);

const offlineMocks = vi.hoisted(() => ({
  getLegadoOfflineChapterUrl: vi.fn(
    async () => null as { url: string; revoke?: () => void } | null,
  ),
  clearLegadoOfflineCache: vi.fn(async () => {}),
  deleteLegadoOfflineChapter: vi.fn(async () => {}),
}));

vi.mock('@/services/bookroom/legadoAudioOffline', () => offlineMocks);

import {
  LegadoAudiobookController,
  resolveLegadoChapterUrls,
} from '@/services/audiobook/LegadoAudiobookController';
import type { AudiobookClock, AudiobookClockEvent } from '@/services/audiobook/AudiobookClock';
import type { AudioChapterPlayback, WorkAudioManifest } from '@/services/bookroom/discoverApi';

class FakeClock implements AudiobookClock {
  currentTime = 0;
  duration = 120;
  playbackRate = 1;
  paused = true;
  loadedUrls: Array<{ url: string; startAt: number }> = [];
  failNextLoad = false;
  #listeners = new Map<AudiobookClockEvent, Set<() => void>>();

  async load(url: string, startAt: number): Promise<void> {
    this.loadedUrls.push({ url, startAt });
    if (this.failNextLoad) {
      this.failNextLoad = false;
      throw new Error('direct load rejected');
    }
    this.currentTime = startAt;
  }

  async play(): Promise<void> {
    this.paused = false;
  }

  pause(): void {
    this.paused = true;
  }

  addEventListener(type: AudiobookClockEvent, fn: () => void): void {
    let set = this.#listeners.get(type);
    if (!set) {
      set = new Set();
      this.#listeners.set(type, set);
    }
    set.add(fn);
  }

  removeEventListener(type: AudiobookClockEvent, fn: () => void): void {
    this.#listeners.get(type)?.delete(fn);
  }

  emit(type: AudiobookClockEvent): void {
    for (const fn of [...(this.#listeners.get(type) ?? [])]) {
      fn();
    }
  }

  destroy(): void {
    this.#listeners.clear();
  }
}

const makeManifest = (count = 3, sourceId = 'src-1'): WorkAudioManifest => ({
  workId: 'wk_1',
  bookHash: 'h_1',
  title: 'Audio Novel',
  author: 'Author',
  sourceId,
  sourceName: `Source ${sourceId}`,
  bookUrl: `https://${sourceId}/book`,
  totalChapters: count,
  lastCheckedAt: 1,
  lastUpdatedAt: 1,
  chapters: Array.from({ length: count }, (_, i) => ({
    index: i,
    title: `Chapter ${i + 1}`,
    chapterUrl: `https://${sourceId}/ch/${i}`,
  })),
});

const makePlayback = (
  chapterIndex: number,
  overrides?: Partial<AudioChapterPlayback>,
): AudioChapterPlayback => ({
  chapterIndex,
  title: `Chapter ${chapterIndex + 1}`,
  audioUrl: `https://cdn.example.com/ch-${chapterIndex}.mp3`,
  method: 'GET',
  headers: {},
  preferRelay: false,
  relayUrl: `/api/v1/audio/stream/token-${chapterIndex}`,
  expiresAt: Date.now() + 300_000,
  ...overrides,
});

const fakeAppService = (appPlatform: 'web' | 'tauri' = 'web', isIOSApp = false) => ({
  exists: vi.fn(async () => false),
  readFile: vi.fn(async () => new ArrayBuffer(0)),
  resolveFilePath: vi.fn(async (p: string) => `/abs/${p}`),
  deleteDir: vi.fn(async () => {}),
  appPlatform,
  isIOSApp,
});

describe('resolveLegadoChapterUrls (3-tier priority)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    offlineMocks.getLegadoOfflineChapterUrl.mockResolvedValue(null);
  });

  it('prefers Tier 1 offline cache over direct and relay URLs', async () => {
    offlineMocks.getLegadoOfflineChapterUrl.mockResolvedValue({ url: 'blob:offline-0' });
    const res = await resolveLegadoChapterUrls({
      appService: fakeAppService('web'),
      bookHash: 'h_1',
      chapterIndex: 0,
      playback: makePlayback(0),
      sourceId: 'src-1',
    });
    expect(res.tier).toBe('offline');
    expect(res.primaryUrl).toBe('blob:offline-0');
    expect(res.fallbackUrl).toBeNull();
  });

  it('uses Tier 2 direct CDN when headers are empty and keeps relayUrl as fallback', async () => {
    const res = await resolveLegadoChapterUrls({
      appService: fakeAppService('web'),
      bookHash: 'h_1',
      chapterIndex: 0,
      playback: makePlayback(0, { headers: {} }),
    });
    expect(res.tier).toBe('direct');
    expect(res.primaryUrl).toBe('https://cdn.example.com/ch-0.mp3');
    expect(res.fallbackUrl).toBe('https://br.example.com/api/v1/audio/stream/token-0');
  });

  it('uses Tier 2 mediaProxy on Tauri non-iOS when custom headers exist', async () => {
    const getProxyBase = vi.fn(async () => 'http://127.0.0.1:4444/sec');
    const res = await resolveLegadoChapterUrls({
      appService: fakeAppService('tauri', false),
      bookHash: 'h_1',
      chapterIndex: 0,
      playback: makePlayback(0, { headers: { Referer: 'https://ref.example.com/' } }),
      isTauri: true,
      getProxyBase,
    });
    expect(getProxyBase).toHaveBeenCalledWith({
      origin: 'https://cdn.example.com',
      headers: { Referer: 'https://ref.example.com/' },
    });
    expect(res.tier).toBe('proxy');
    expect(res.primaryUrl).toContain('http://127.0.0.1:4444/sec/media?u=');
    expect(res.fallbackUrl).toBe('https://br.example.com/api/v1/audio/stream/token-0');
  });

  it('skips straight to Tier 3 relayUrl on Web and iOS when custom headers are required', async () => {
    const webRes = await resolveLegadoChapterUrls({
      appService: fakeAppService('web', false),
      bookHash: 'h_1',
      chapterIndex: 0,
      playback: makePlayback(0, { headers: { Referer: 'https://ref.example.com/' } }),
      isTauri: false,
    });
    expect(webRes.tier).toBe('relay');
    expect(webRes.primaryUrl).toBe('https://br.example.com/api/v1/audio/stream/token-0');

    const iosRes = await resolveLegadoChapterUrls({
      appService: fakeAppService('tauri', true),
      bookHash: 'h_1',
      chapterIndex: 0,
      playback: makePlayback(0, { headers: { Referer: 'https://ref.example.com/' } }),
      isTauri: true,
    });
    expect(iosRes.tier).toBe('relay');
    expect(iosRes.primaryUrl).toBe('https://br.example.com/api/v1/audio/stream/token-0');
  });
});

describe('LegadoAudiobookController', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    offlineMocks.getLegadoOfflineChapterUrl.mockResolvedValue(null);
  });

  it('falls back seamlessly to relayUrl at current offset when clock fires error on direct CDN', async () => {
    const clock = new FakeClock();
    const resolveChapter = vi.fn(async (_workId: string, idx: number) => makePlayback(idx));
    const onProgress = vi.fn();
    const controller = new LegadoAudiobookController(
      makeManifest(3),
      clock,
      {
        appService: fakeAppService('web'),
        bookHash: 'h_1',
        initialChapterIndex: 0,
        initialOffsetSec: 12,
        resolveChapter,
      },
      { onProgress },
    );

    await controller.start();
    expect(clock.loadedUrls[0]).toEqual({
      url: 'https://cdn.example.com/ch-0.mp3',
      startAt: 12,
    });
    expect(controller.getCurrentTier()).toBe('direct');
    // Prefetches chapter 1 right after chapter 0 starts playing.
    await Promise.resolve();
    expect(resolveChapter).toHaveBeenCalledWith('wk_1', 1);

    // Simulate mid-chapter CDN 403 error at offset 45s.
    clock.currentTime = 45;
    clock.emit('error');
    await new Promise((r) => setTimeout(r, 10));

    expect(controller.getCurrentTier()).toBe('relay');
    expect(clock.loadedUrls[1]).toEqual({
      url: 'https://br.example.com/api/v1/audio/stream/token-0',
      startAt: 45,
    });
    expect(controller.state).toBe('playing');
    await controller.shutdown();
  });

  it('re-resolves with forceRefresh when descriptor is expired and switches/refreshes manifest cleanly', async () => {
    const clock = new FakeClock();
    const resolveChapter = vi.fn(
      async (_w: string, idx: number, body?: { forceRefresh?: boolean }) =>
        makePlayback(idx, {
          audioUrl: body?.forceRefresh
            ? `https://cdn.example.com/fresh-${idx}.mp3`
            : `https://cdn.example.com/ch-${idx}.mp3`,
          expiresAt: body?.forceRefresh ? Date.now() + 300_000 : Date.now() - 5_000,
        }),
    );
    const switchSourceApi = vi.fn(async () => makeManifest(2, 'src-2'));
    const refreshWork = vi.fn(async () => ({
      workId: 'wk_1',
      updated: true,
      chapterCount: 5,
      addedCount: 2,
    }));
    const fetchManifest = vi.fn(async () => makeManifest(5, 'src-1'));
    const onManifestChange = vi.fn();

    const controller = new LegadoAudiobookController(
      makeManifest(4, 'src-1'),
      clock,
      {
        appService: fakeAppService('web'),
        bookHash: 'h_1',
        initialChapterIndex: 3,
        initialOffsetSec: 0,
        resolveChapter,
        switchSourceApi,
        refreshWork,
        fetchManifest,
      },
      { onManifestChange },
    );

    await controller.start();
    // Triggers error on direct -> relay -> expired descriptor forceRefresh.
    clock.emit('error');
    await new Promise((r) => setTimeout(r, 10));
    clock.emit('error');
    await new Promise((r) => setTimeout(r, 10));
    expect(resolveChapter).toHaveBeenCalledWith('wk_1', 3, { forceRefresh: true });

    await controller.refreshCatalog();
    expect(refreshWork).toHaveBeenCalledWith('wk_1');
    expect(controller.getManifest().totalChapters).toBe(5);

    // Switch to a 2-chapter source -> clamps chapterIndex 3 -> 1 and clears offline cache.
    await controller.switchSource('src-2', 'https://src-2/book');
    await new Promise((r) => setTimeout(r, 10));
    expect(offlineMocks.clearLegadoOfflineCache).toHaveBeenCalledWith(expect.anything(), 'h_1');
    expect(controller.getChapterIndex()).toBe(1);
    expect(controller.getManifest().sourceId).toBe('src-2');
    expect(onManifestChange).toHaveBeenCalled();
    await controller.shutdown();
  });

  it('auto-advances at chapter end and honors stopAtChapterEnd', async () => {
    const clock = new FakeClock();
    const resolveChapter = vi.fn(async (_w: string, idx: number) => makePlayback(idx));
    const onProgress = vi.fn();
    const controller = new LegadoAudiobookController(
      makeManifest(3),
      clock,
      {
        appService: fakeAppService('web'),
        bookHash: 'h_1',
        initialChapterIndex: 0,
        initialOffsetSec: 0,
        resolveChapter,
      },
      { onProgress },
    );

    await controller.start();
    clock.emit('ended');
    await new Promise((r) => setTimeout(r, 10));
    expect(controller.getChapterIndex()).toBe(1);
    expect(onProgress).toHaveBeenCalledWith(1, 0, 3, true);

    controller.stopAtChapterEnd = true;
    clock.emit('ended');
    await new Promise((r) => setTimeout(r, 10));
    expect(controller.getChapterIndex()).toBe(1);
    expect(controller.state).toBe('paused');
    await controller.shutdown();
  });

  it('skips corrupted offline cache on playback failure while preserving Tier 2 direct CDN priority (C4-01)', async () => {
    offlineMocks.getLegadoOfflineChapterUrl.mockResolvedValue({ url: 'blob:corrupt-0' });
    const clock = new FakeClock();
    const resolveChapter = vi.fn(async (_w: string, idx: number) => makePlayback(idx));

    const controller = new LegadoAudiobookController(makeManifest(2), clock, {
      appService: fakeAppService('web'),
      bookHash: 'h_1',
      initialChapterIndex: 0,
      initialOffsetSec: 15,
      resolveChapter,
    });

    await controller.start();
    expect(controller.getCurrentTier()).toBe('offline');
    clock.emit('error');
    await new Promise((r) => setTimeout(r, 15));

    expect(resolveChapter).toHaveBeenCalledWith('wk_1', 0, { forceRefresh: true });
    expect(controller.getCurrentTier()).toBe('direct');
    expect(clock.loadedUrls.at(-1)).toEqual({
      url: 'https://cdn.example.com/ch-0.mp3',
      startAt: 15,
    });
    await controller.shutdown();
  });

  it('auto-refreshes evicted relay token before expiresAt and proactively refreshes on start() after expiry (C4-02)', async () => {
    let now = 1_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const clock = new FakeClock();
      let refreshCount = 0;
      const resolveChapter = vi.fn(
        async (_w: string, idx: number, body?: { forceRefresh?: boolean }) => {
          if (body?.forceRefresh) refreshCount += 1;
          return makePlayback(idx, {
            preferRelay: true,
            relayUrl: `/api/v1/audio/stream/tok-${idx}-r${refreshCount}`,
            expiresAt: now + 7_200_000,
          });
        },
      );

      const controller = new LegadoAudiobookController(makeManifest(2), clock, {
        appService: fakeAppService('web'),
        bookHash: 'h_1',
        initialChapterIndex: 0,
        initialOffsetSec: 0,
        resolveChapter,
      });

      await controller.start();
      clock.currentTime = 25;
      clock.emit('error');
      await new Promise((r) => setTimeout(r, 15));
      expect(clock.loadedUrls.at(-1)).toEqual({
        url: 'https://br.example.com/api/v1/audio/stream/tok-0-r1',
        startAt: 25,
      });

      await controller.pause();
      now += 7_200_000 + 60_000;
      await controller.start();
      expect(clock.loadedUrls.at(-1)).toEqual({
        url: 'https://br.example.com/api/v1/audio/stream/tok-0-r2',
        startAt: 25,
      });
      await controller.shutdown();
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('rejects empty relayUrl instead of passing empty string to clock.load (C4-07)', async () => {
    await expect(
      resolveLegadoChapterUrls({
        appService: fakeAppService('web'),
        bookHash: 'h_1',
        chapterIndex: 0,
        playback: makePlayback(0, { preferRelay: true, audioUrl: '', relayUrl: '' }),
      }),
    ).rejects.toThrow(/No playable audio URL/i);
  });

  it('quarantines corrupt offline chapter and preserves errorResumeAt across failed manual retries (R2-C5-02)', async () => {
    offlineMocks.getLegadoOfflineChapterUrl.mockResolvedValue({ url: 'blob:corrupt-0' });
    const deleteOfflineChapter = vi.fn(async () => {});
    const clock = new FakeClock();
    let failResolve = true;
    const resolveChapter = vi.fn(async (_w: string, idx: number) => {
      if (failResolve) throw new Error('temporary network outage');
      return makePlayback(idx);
    });

    const controller = new LegadoAudiobookController(makeManifest(2), clock, {
      appService: fakeAppService('web'),
      bookHash: 'h_1',
      initialChapterIndex: 0,
      initialOffsetSec: 22,
      resolveChapter,
      deleteOfflineChapter,
    });

    await controller.start();
    expect(controller.getCurrentTier()).toBe('offline');

    // Trigger offline failure while network is down: corrupt file is quarantined
    // and #errorResumeAt remembers offset=22 + skipOffline=true.
    clock.currentTime = 22;
    clock.emit('error');
    await new Promise((r) => setTimeout(r, 15));
    expect(deleteOfflineChapter).toHaveBeenCalledWith(expect.anything(), 'h_1', 0);
    expect(controller.state).toBe('paused');

    // First manual retry fails: must preserve #errorResumeAt (offset=22, skipOffline=true).
    await controller.start();
    expect(controller.state).toBe('paused');

    // Second manual retry succeeds: must STILL skip offline and resume at 22s.
    failResolve = false;
    await controller.start();
    expect(controller.state).toBe('playing');
    expect(controller.getCurrentTier()).toBe('direct');
    expect(clock.loadedUrls.at(-1)).toEqual({
      url: 'https://cdn.example.com/ch-0.mp3',
      startAt: 22,
    });
    await controller.shutdown();
  });
});
