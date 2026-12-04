// Typed client for BookRoom's device keys API (`/api/v1/devices`).
// Device keys authenticate KOSync (`/kosync`) and OPDS (`/opds`) clients
// per device so each device can be revoked without rotating the account password.
import { getBaseUrl } from '@/services/environment';
import { BookRoomAuthError, getValidAccessToken } from '@/services/bookroom/session';

export interface DeviceKey {
  id: string;
  name: string;
  createdAt: string;
  lastUsedAt?: string;
}

export interface DeviceKeyList {
  items: DeviceKey[];
}

export interface CreatedDeviceKey {
  device: DeviceKey;
  key: string;
  kosyncUsername: string;
}

const requestDevicesApi = async (path: string, init: RequestInit = {}): Promise<Response> => {
  const base = getBaseUrl();
  const token = await getValidAccessToken();
  if (!base || !token) {
    throw new BookRoomAuthError('Not authenticated', 401);
  }
  const headers = new Headers(init.headers);
  headers.set('Accept', 'application/json');
  headers.set('Authorization', `Bearer ${token}`);
  const response = await fetch(`${base}${path}`, {
    ...init,
    headers,
  });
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

export const createDeviceKey = async (name: string): Promise<CreatedDeviceKey> => {
  const trimmed = name.trim();
  const response = await requestDevicesApi('/api/v1/devices', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: trimmed }),
  });
  return (await response.json()) as CreatedDeviceKey;
};

export const revokeDeviceKey = async (id: string): Promise<void> => {
  await requestDevicesApi(`/api/v1/devices/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
};
