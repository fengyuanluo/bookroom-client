/**
 * Assemble a ready-to-use OneDrive {@link FileSyncProvider} from the pieces built
 * in this folder: the env-baked OAuth client id, a CSP-bypassing native `fetch`,
 * the keychain token store, and the single-flight {@link createOneDriveAuth}.
 * Mirrors `gdrive/buildGoogleDriveProvider.ts`.
 *
 * Returns `null` when OneDrive cannot run here — no client id baked into the
 * build, or no secure token storage (a Tauri keychain that failed to probe).
 * Callers treat `null` as "this backend is unavailable" rather than surfacing a
 * half-built provider that would fail on first use.
 */
import { bufferedTauriFetch } from '@/services/sync/providers/bufferedFetch';
import { isTauriAppPlatform, isWebAppPlatform } from '@/services/environment';
import type { FileSyncProvider } from '@/services/sync/file/provider';
import { createOneDriveProvider, type FetchFn } from './OneDriveProvider';
import { createOneDriveAuth } from './onedriveAuth';
import { createOneDriveTokenPersistence } from './onedriveTokenStore';
import { webOneDriveTokenPersistence } from './webAuthCodeFlow';

/**
 * Official Readest Microsoft (Azure) app registration client id, baked into the
 * build so OneDrive sync works out of the box on native builds and official web
 * origins. Self-hosted web origins MUST set `NEXT_PUBLIC_MICROSOFT_CLIENT_ID`
 * (or `NEXT_PUBLIC_ONEDRIVE_CLIENT_ID`) at build time and register their own
 * SPA redirect URI on that app registration.
 */
const OFFICIAL_MICROSOFT_CLIENT_ID = '99ebebbc-a44b-40fc-b418-aade0f28900c';

const OFFICIAL_WEB_HOSTS = new Set(['web.readest.com', 'localhost', '127.0.0.1', '[::1]']);

const getCurrentWebHostname = (): string | undefined =>
  typeof window !== 'undefined' ? window.location?.hostname || undefined : undefined;

export const isOfficialOneDriveWebHost = (hostname?: string): boolean => {
  const host = hostname ?? getCurrentWebHostname();
  // In non-browser environments (Node tests / SSR) without a host, keep legacy fallback.
  if (!host) return true;
  return OFFICIAL_WEB_HOSTS.has(host.toLowerCase());
};

const getConfiguredMicrosoftClientId = (): string | undefined =>
  process.env['NEXT_PUBLIC_MICROSOFT_CLIENT_ID']?.trim() ||
  process.env['NEXT_PUBLIC_ONEDRIVE_CLIENT_ID']?.trim() ||
  undefined;

/**
 * Actionable configuration hint when running on a self-hosted web origin
 * without a user-configured Microsoft/OneDrive OAuth client id; `null` when
 * configured or on an official/non-web host.
 */
export const getOneDriveWebOAuthHint = (hostname?: string): string | null => {
  if (!isWebAppPlatform()) return null;
  if (getConfiguredMicrosoftClientId()) return null;
  const host = hostname ?? getCurrentWebHostname();
  if (!host || OFFICIAL_WEB_HOSTS.has(host.toLowerCase())) return null;
  return `OneDrive OAuth is disabled on self-hosted web host "${host}" because the built-in client id is restricted to official Readest origins. Set NEXT_PUBLIC_MICROSOFT_CLIENT_ID (or NEXT_PUBLIC_ONEDRIVE_CLIENT_ID) at build time and register your origin's /onedrive-callback SPA redirect URI.`;
};

export const getMicrosoftClientId = (): string | undefined => {
  const configured = getConfiguredMicrosoftClientId();
  if (configured) return configured;
  if (isWebAppPlatform() && !isOfficialOneDriveWebHost()) return undefined;
  return OFFICIAL_MICROSOFT_CLIENT_ID || undefined;
};

/** Native `fetch` bypasses the WebView CSP for the graph.microsoft.com host. */
const resolveFetch = (): FetchFn =>
  (isTauriAppPlatform() ? bufferedTauriFetch : globalThis.fetch) as unknown as FetchFn;

export const buildOneDriveProvider = async (): Promise<FileSyncProvider | null> => {
  // Web: token from the full-page redirect auth-code+PKCE flow, kept in
  // sessionStorage via the shared `PersistedOAuth` (webOneDriveTokenPersistence).
  // Buffered I/O (createOneDriveProvider omits the Tauri-only streaming methods
  // off-Tauri); the Graph REST API is CORS-enabled so plain fetch works.
  if (isWebAppPlatform()) {
    const clientId = getMicrosoftClientId();
    if (!clientId) {
      const hint = getOneDriveWebOAuthHint();
      if (hint) console.warn(`[onedrive] ${hint}`);
      return null;
    }
    // Bind to the global so `this.fetchFn(...)` inside the provider doesn't call
    // window.fetch with the wrong receiver ("Illegal invocation").
    const fetchFn = globalThis.fetch.bind(globalThis) as unknown as FetchFn;
    return createOneDriveProvider(
      createOneDriveAuth({ clientId, fetchFn, persistence: webOneDriveTokenPersistence }),
      fetchFn,
    );
  }
  const clientId = getMicrosoftClientId();
  if (!clientId) return null;
  // No ephemeral fallback for the refresh token: if secure storage is missing,
  // OneDrive is simply not available here.
  const persistence = await createOneDriveTokenPersistence();
  if (!persistence) return null;
  const fetchFn = resolveFetch();
  const auth = createOneDriveAuth({ clientId, fetchFn, persistence });
  return createOneDriveProvider(auth, fetchFn);
};
