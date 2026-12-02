// @vitest-environment happy-dom
import { describe, test, expect, vi, beforeEach } from 'vitest';

// Controllable WebSocket fake for the browser (isomorphic-ws) transport.
const wsState = vi.hoisted(() => ({
  instances: [] as Array<{
    url: string;
    binaryType: string;
    listeners: Record<string, Array<(event: unknown) => void>>;
    sent: unknown[];
    emit: (type: string, event?: unknown) => void;
  }>,
}));

vi.mock('isomorphic-ws', () => ({
  default: class MockWebSocket {
    url: string;
    opts?: unknown;
    binaryType = '';
    listeners: Record<string, Array<(event: unknown) => void>> = {};
    sent: unknown[] = [];
    constructor(url: string, opts?: unknown) {
      this.url = url;
      this.opts = opts;
      wsState.instances.push(this);
    }
    addEventListener(type: string, cb: (event: unknown) => void) {
      (this.listeners[type] ??= []).push(cb);
    }
    send(data: unknown) {
      this.sent.push(data);
    }
    close() {}
    emit(type: string, event?: unknown) {
      for (const cb of this.listeners[type] ?? []) cb(event);
    }
  },
}));

vi.mock('@/services/environment', () => ({
  isTauriAppPlatform: () => false,
}));

import { EdgeSpeechTTS } from '@/libs/edgeTTS';

// Records where a promise stands: 'pending', 'resolved', or its rejection message.
const track = (promise: Promise<unknown>) => {
  const outcome = { state: 'pending' };
  promise.then(
    () => {
      outcome.state = 'resolved';
    },
    (err: Error) => {
      outcome.state = err.message;
    },
  );
  return outcome;
};

const makeBinaryAudioFrame = (audio: Uint8Array) => {
  const header = new TextEncoder().encode('Path:audio\r\n');
  const buf = new ArrayBuffer(2 + header.length + audio.length);
  new DataView(buf).setInt16(0, header.length);
  new Uint8Array(buf).set(header, 2);
  new Uint8Array(buf).set(audio, 2 + header.length);
  return buf;
};

const makeMetadataFrame = (text: string, offset: number, duration: number) =>
  'X-RequestId:abc\r\nContent-Type:application/json; charset=utf-8\r\nPath:audio.metadata\r\n\r\n' +
  JSON.stringify({
    Metadata: [
      {
        Type: 'WordBoundary',
        Data: { Offset: offset, Duration: duration, text: { Text: text, Length: text.length } },
      },
    ],
  });

describe('EdgeSpeechTTS.createAudioData word boundaries (browser WebSocket path)', () => {
  beforeEach(() => {
    wsState.instances.length = 0;
    (URL as unknown as { createObjectURL?: (blob: Blob) => string }).createObjectURL = vi.fn(
      () => 'blob:mock-object-url',
    );
  });

  test('captures word boundaries from audio.metadata frames and caches them', async () => {
    const tts = new EdgeSpeechTTS();
    const payload = {
      lang: 'en',
      text: 'Hello brave world',
      voice: 'en-US-AriaNeural',
      rate: 1.0,
      pitch: 1.0,
    };

    const promise = tts.createAudioData(payload);
    await vi.waitFor(() => expect(wsState.instances.length).toBe(1));
    const ws = wsState.instances[0]!;
    // In a browser (jsdom has `window`), the WebSocket constructor must be
    // called WITHOUT an options argument: native WebSocket treats a second
    // argument as subprotocols and throws SyntaxError on an options object.
    expect((ws as unknown as { opts?: unknown }).opts).toBeUndefined();
    ws.emit('open');
    ws.emit('message', { data: makeMetadataFrame('Hello', 1000000, 4000000) });
    ws.emit('message', { data: makeBinaryAudioFrame(new Uint8Array([1, 2, 3, 4])) });
    ws.emit('message', { data: makeMetadataFrame('brave', 6000000, 4000000) });
    ws.emit('message', { data: 'Path:turn.end\r\n\r\n' });

    const { data, boundaries } = await promise;
    expect(new Uint8Array(data)).toEqual(new Uint8Array([1, 2, 3, 4]));
    expect(boundaries).toEqual([
      { offset: 1000000, duration: 4000000, text: 'Hello' },
      { offset: 6000000, duration: 4000000, text: 'brave' },
    ]);

    // A second call for the same payload is served from the cache: no new
    // WebSocket connection, same boundaries.
    const cached = await tts.createAudioData(payload);
    expect(wsState.instances.length).toBe(1);
    expect(new Uint8Array(cached.data)).toEqual(new Uint8Array([1, 2, 3, 4]));
    expect(cached.boundaries).toEqual(boundaries);
  });

  test('fails after 30s when the socket never opens, and closes it', async () => {
    vi.useFakeTimers();
    try {
      const created = new EdgeSpeechTTS().createAudioData({
        lang: 'en',
        text: 'A socket that never opens',
        voice: 'en-US-AriaNeural',
        rate: 1.0,
        pitch: 1.0,
      });
      const outcome = track(created);
      await vi.waitFor(() => expect(wsState.instances).toHaveLength(1));
      const ws = wsState.instances[0]!;
      const close = vi.spyOn(ws as unknown as { close: () => void }, 'close');
      await vi.advanceTimersByTimeAsync(30_000);
      expect(outcome.state).toBe('WebSocket timed out waiting for audio.');
      expect(close).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  test('resolves with empty boundaries when no metadata frames arrive', async () => {
    const tts = new EdgeSpeechTTS();

    const promise = tts.createAudioData({
      lang: 'en',
      text: 'No metadata here',
      voice: 'en-US-AriaNeural',
      rate: 1.0,
      pitch: 1.0,
    });
    await vi.waitFor(() => expect(wsState.instances.length).toBe(1));
    const ws = wsState.instances[0]!;
    ws.emit('open');
    ws.emit('message', { data: makeBinaryAudioFrame(new Uint8Array([9, 9])) });
    ws.emit('message', { data: 'Path:turn.end\r\n\r\n' });

    const { boundaries } = await promise;
    expect(boundaries).toEqual([]);
  });
});
