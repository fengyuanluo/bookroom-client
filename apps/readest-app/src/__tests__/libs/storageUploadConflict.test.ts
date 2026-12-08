// @vitest-environment node
// regression: INV-2.1 HTTP 409 integrity conflict handling across storage/transfer upload paths
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const h = vi.hoisted(() => ({
  isWeb: true,
  token: 'test-token' as string | null,
  mockTauriUpload: vi.fn(),
}));

vi.mock('@/services/environment', () => ({
  getAPIBaseUrl: () => 'https://api.test',
  isWebAppPlatform: () => h.isWeb,
}));

vi.mock('@/utils/access', () => ({
  getAccessToken: vi.fn(async () => h.token),
  getUserID: vi.fn(async () => 'user-1'),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: h.mockTauriUpload,
  Channel: class {},
}));

import { uploadFile, uploadReplicaFile } from '@/libs/storage';
import { webUpload } from '@/utils/transfer';
import {
  formatUploadConflictMessage,
  isUploadIntegrityConflictError,
  UploadHttpError,
} from '@/utils/uploadErrors';

const ORIGINAL_FETCH = globalThis.fetch;
const ORIGINAL_XHR = (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest;

function installFakeXHR(status: number, responseText: string) {
  let requests = 0;
  class FakeXMLHttpRequest {
    status = 0;
    responseText = '';
    upload = { onprogress: null as ((ev: unknown) => void) | null };
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;

    open(_method: string, _url: string, _async?: boolean) {
      requests += 1;
    }

    send(_body: unknown) {
      this.status = status;
      this.responseText = responseText;
      this.onload?.();
    }
  }
  (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest = FakeXMLHttpRequest;
  return () => requests;
}

describe('storage & transfer HTTP 409 integrity conflict handling (INV-2.1)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.isWeb = true;
    h.token = 'test-token';
  });

  afterEach(() => {
    globalThis.fetch = ORIGINAL_FETCH;
    if (ORIGINAL_XHR === undefined) {
      delete (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest;
    } else {
      (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest = ORIGINAL_XHR;
    }
  });

  test('webUpload preserves HTTP 409 status and BookRoom collision detail from XHR responseText', async () => {
    const getRequests = installFakeXHR(
      409,
      JSON.stringify({ error: 'partial MD5 collision: existing book has different content' }),
    );
    const file = new File([new Uint8Array([1, 2, 3])], 'book.epub');

    let caught: unknown;
    try {
      await webUpload(file, 'https://api.test/api/storage/objects/tok123');
    } catch (err) {
      caught = err;
    }

    expect(getRequests()).toBe(1);
    expect(caught).toBeInstanceOf(UploadHttpError);
    const uploadErr = caught as UploadHttpError;
    expect(uploadErr.status).toBe(409);
    expect(uploadErr.detail).toBe('partial MD5 collision: existing book has different content');
    expect(isUploadIntegrityConflictError(uploadErr)).toBe(true);
  });

  test('uploadFile preserves HTTP 409 when Tauri upload_file rejects with a raw Rust error string', async () => {
    h.isWeb = false;
    globalThis.fetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ uploadUrl: 'https://api.test/api/storage/objects/tok123' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    ) as unknown as typeof fetch;
    h.mockTauriUpload.mockRejectedValueOnce(
      'request failed with status code 409: {"error":"partial MD5 collision: existing book has different file size"}',
    );

    const file = new File([new Uint8Array([1, 2, 3, 4])], 'book.epub');
    let caught: unknown;
    try {
      await uploadFile(file, '/tmp/book.epub', undefined, 'deadbeef');
    } catch (err) {
      caught = err;
    }

    expect(h.mockTauriUpload).toHaveBeenCalledTimes(1);
    expect(caught).toBeInstanceOf(UploadHttpError);
    expect((caught as UploadHttpError).status).toBe(409);
    expect((caught as UploadHttpError).detail).toBe(
      'partial MD5 collision: existing book has different file size',
    );
    expect(isUploadIntegrityConflictError(caught)).toBe(true);
  });

  test('uploadFile & uploadReplicaFile preserve 409 returned by /storage/upload reservation step', async () => {
    h.isWeb = false;
    globalThis.fetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ detail: 'file already belongs to another work' }), {
          status: 409,
          statusText: 'Conflict',
          headers: { 'Content-Type': 'application/json' },
        }),
    ) as unknown as typeof fetch;

    const file = new File([new Uint8Array([9, 8, 7])], 'dict.bin');
    await expect(
      uploadReplicaFile(file, '/tmp/dict.bin', 'Readest/Replicas/dict/id/dict.bin', 'dict', 'id'),
    ).rejects.toMatchObject({
      name: 'UploadHttpError',
      status: 409,
      detail: 'file already belongs to another work',
    });
    expect(h.mockTauriUpload).not.toHaveBeenCalled();
  });

  test('isUploadIntegrityConflictError distinguishes 409 conflicts from transient or quota errors', () => {
    expect(
      isUploadIntegrityConflictError(
        new UploadHttpError(409, 'Upload failed with status 409: partial MD5 collision'),
      ),
    ).toBe(true);
    expect(isUploadIntegrityConflictError('request failed with status code 409: conflict')).toBe(
      true,
    );
    expect(isUploadIntegrityConflictError(new Error('Insufficient storage quota'))).toBe(false);
    expect(isUploadIntegrityConflictError(new UploadHttpError(502, 'Bad gateway'))).toBe(false);

    const msg = formatUploadConflictMessage(
      new UploadHttpError(409, 'Upload failed with status 409', 'partial MD5 collision'),
    );
    expect(msg).toContain('409');
    expect(msg).toContain('partial MD5 collision');
  });
});
