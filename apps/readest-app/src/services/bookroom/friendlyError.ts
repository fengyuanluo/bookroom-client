import type { TranslationFunc } from '@/hooks/useTranslation';
import { DiscoverApiError } from './discoverApi';

/**
 * Plain-language messages for BookRoom/Legado failures. Raw upstream errors, stack text and
 * rule snippets are never shown to users; only these categories are.
 */
export function friendlyErrorMessage(_: TranslationFunc, err: unknown): string {
  const code = err instanceof DiscoverApiError ? err.code : undefined;
  const status = err instanceof DiscoverApiError ? err.status : undefined;
  return friendlyCodeMessage(_, code, status, err instanceof TypeError);
}

/** Same categories for codes carried by SSE frames (e.g. search `source_error`). */
export function friendlyCodeMessage(
  _: TranslationFunc,
  code?: string,
  status?: number,
  network = false,
): string {
  switch (code) {
    case 'timeout':
    case 'canceled':
      return _('Timed out');
    case 'auth_required':
    case 'session_expired':
      return _('Login required');
    case 'unauthorized':
      return _('Please sign in again');
    case 'forbidden':
      return _('Administrator permission required');
    case 'challenge_required':
    case 'upstream_error':
    case 'ssrf_blocked':
    case 'flood_wait':
      return _('Website unavailable');
    case 'script_failed':
      return _('Source rules are broken');
    case 'unsupported_browser_capability':
      return _('This source is not supported');
    case 'rate_limited':
    case 'quota_exhausted':
      return _('Too many requests, try again later');
    case 'source_disabled':
      return _('This source is disabled');
    case 'not_found':
      return _('Not found');
    case 'bad_request':
    case 'validation_failed':
      return _('Invalid content');
    default:
      break;
  }
  if (status === 401) return _('Please sign in again');
  if (status === 403) return _('Administrator permission required');
  if (status === 404) return _('Not found');
  if (status === 504 || status === 408) return _('Timed out');
  if (network) return _('Network error');
  return _('Operation failed');
}
