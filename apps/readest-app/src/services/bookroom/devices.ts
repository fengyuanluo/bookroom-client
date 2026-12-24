// Typed client for BookRoom's device keys API (`/api/v1/devices`).
// Device keys authenticate KOSync (`/kosync`) and OPDS (`/opds`) clients
// per device so each device can be revoked without rotating the account password.
import { sendAuthedRequest } from '@/services/bookroom/api';
import type { components } from '@/services/bookroom/contract.gen';
import { BookRoomAuthError } from '@/services/bookroom/session';

export type Device = components['schemas']['Device'];
export type DeviceList = components['schemas']['DeviceList'];
export type DeviceCreated = components['schemas']['DeviceCreated'];
export type CreateDeviceRequest = components['schemas']['CreateDeviceRequest'];

export type DeviceKey = Device;
export type DeviceKeyList = DeviceList;
export type CreatedDeviceKey = DeviceCreated;

const requestDevicesApi = async (path: string, init: RequestInit = {}): Promise<Response> => {
  const headerMap: Record<string, string> = { Accept: 'application/json' };
  if (init.headers) {
    new Headers(init.headers).forEach((value, key) => {
      headerMap[key] = value;
    });
  }
  const method = (init.method?.toUpperCase() || 'GET') as 'GET' | 'POST' | 'PUT' | 'DELETE';
  const response = await sendAuthedRequest(path, {
    method,
    headers: headerMap,
    body: init.body,
    signal: init.signal ?? undefined,
  });
  if (!response) {
    throw new BookRoomAuthError('Not authenticated', 401);
  }
  if (!response.ok) {
    const problem = (await response.json().catch(() => null)) as { detail?: string } | null;
    throw new BookRoomAuthError(problem?.detail || response.statusText, response.status);
  }
  return response;
};

export const listDeviceKeys = async (signal?: AbortSignal): Promise<DeviceKey[]> => {
  const response = await requestDevicesApi('/api/v1/devices', { method: 'GET', signal });
  const data = (await response.json()) as DeviceKeyList;
  return data.items ?? [];
};

export const createDeviceKey = async (
  name: string,
  currentPassword?: string,
): Promise<CreatedDeviceKey> => {
  const trimmed = name.trim();
  const body: CreateDeviceRequest = { name: trimmed };
  if (currentPassword !== undefined && currentPassword.length > 0) {
    body.currentPassword = currentPassword;
  }
  const response = await requestDevicesApi('/api/v1/devices', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return (await response.json()) as CreatedDeviceKey;
};

export const revokeDeviceKey = async (id: string): Promise<void> => {
  await requestDevicesApi(`/api/v1/devices/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
};
