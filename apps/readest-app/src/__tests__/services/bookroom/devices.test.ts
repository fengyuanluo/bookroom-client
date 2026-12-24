// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getBaseUrl: vi.fn(() => 'https://books.example.com'),
  getValidAccessToken: vi.fn<() => Promise<string | null>>(async () => 'jwt-token'),
  fetch: vi.fn(),
}));

vi.mock('@/services/environment', () => ({
  getBaseUrl: () => mocks.getBaseUrl(),
}));

vi.mock('@/services/bookroom/session', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/bookroom/session')>()),
  getValidAccessToken: () => mocks.getValidAccessToken(),
}));

import { BookRoomAuthError } from '@/services/bookroom/session';
import { createDeviceKey, listDeviceKeys, revokeDeviceKey } from '@/services/bookroom/devices';

const originalFetch = globalThis.fetch;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getBaseUrl.mockReturnValue('https://books.example.com');
  mocks.getValidAccessToken.mockResolvedValue('jwt-token');
  globalThis.fetch = mocks.fetch as unknown as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe('services/bookroom/devices', () => {
  it('lists device keys with Bearer auth from GET /api/v1/devices', async () => {
    mocks.fetch.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          items: [{ id: 'd1', name: 'Kobo', createdAt: '2026-12-01T00:00:00Z' }],
        }),
        { status: 200 },
      ),
    );

    const items = await listDeviceKeys();
    expect(items).toEqual([{ id: 'd1', name: 'Kobo', createdAt: '2026-12-01T00:00:00Z' }]);
    const [url, init] = mocks.fetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://books.example.com/api/v1/devices');
    expect(init.method).toBe('GET');
    expect(new Headers(init.headers).get('Authorization')).toBe('Bearer jwt-token');
  });

  it('creates a trimmed device key via POST /api/v1/devices and forwards currentPassword when supplied', async () => {
    const created = {
      device: { id: 'd2', name: 'KOReader', createdAt: '2026-12-02T00:00:00Z' },
      key: 'secret-key-once',
      kosyncUsername: 'alice',
    };
    mocks.fetch.mockResolvedValueOnce(new Response(JSON.stringify(created), { status: 201 }));

    const result = await createDeviceKey('  KOReader  ');
    expect(result).toEqual(created);
    const [url, init] = mocks.fetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://books.example.com/api/v1/devices');
    expect(init.method).toBe('POST');
    expect(init.body).toBe(JSON.stringify({ name: 'KOReader' }));

    mocks.fetch.mockResolvedValueOnce(new Response(JSON.stringify(created), { status: 201 }));
    await createDeviceKey('KOReader', 'step-up-secret');
    const [, initWithPw] = mocks.fetch.mock.calls[1] as [string, RequestInit];
    expect(initWithPw.body).toBe(
      JSON.stringify({ name: 'KOReader', currentPassword: 'step-up-secret' }),
    );
  });

  it('revokes a device key via DELETE /api/v1/devices/{deviceId}', async () => {
    mocks.fetch.mockResolvedValueOnce(new Response(null, { status: 204 }));

    await revokeDeviceKey('dev/1');
    const [url, init] = mocks.fetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://books.example.com/api/v1/devices/dev%2F1');
    expect(init.method).toBe('DELETE');
  });

  it('throws BookRoomAuthError with RFC 9457 detail when request fails or unauthenticated', async () => {
    mocks.getValidAccessToken.mockResolvedValueOnce(null);
    await expect(listDeviceKeys()).rejects.toMatchObject({
      status: 401,
      message: 'Not authenticated',
    });

    mocks.fetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ detail: 'Device not found' }), { status: 404 }),
    );
    await expect(revokeDeviceKey('missing')).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof BookRoomAuthError &&
        err.status === 404 &&
        err.message === 'Device not found',
    );
  });
});
