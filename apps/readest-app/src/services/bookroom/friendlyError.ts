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
    case 'upstream-timeout':
    case 'upstream_timeout':
    case 'canceled':
    case 'deadline_exceeded':
      return _('Timed out');
    case 'auth_required':
    case 'session_expired':
    case 'no_available_credential':
    case 'login_required':
      return _('Login required');
    case 'permission_denied':
    case 'subscribe_required':
    case 'reply_required':
      return _('Permission required');
    case 'unauthorized':
      return _('Please sign in again');
    case 'forbidden':
      return _('Administrator permission required');
    case 'channel_paused':
      return _('Source is paused');
    case 'challenge_required':
    case 'upstream_error':
    case 'upstream':
    case 'upstream_unprocessable':
    case 'service-unavailable':
    case 'bad_gateway':
    case 'ssrf_blocked':
      return _('Website unavailable');
    case 'script_failed':
      return _('Source rules are broken');
    case 'unsupported_browser_capability':
      return _('This source is not supported');
    case 'rate_limited':
    case 'upstream_rate_limited':
    case 'quota_exhausted':
    case 'flood_wait':
      return _('Too many requests, try again later');
    case 'source_disabled':
      return _('This source is disabled');
    case 'unsupported-format':
    case 'unsupported_format':
    case 'file_too_large':
    case 'toc_empty':
      return _('Unsupported or invalid file');
    case 'download_url_missing':
      return _('Source returned no file');
    case 'not-found':
    case 'not_found':
      return _('Not found');
    case 'source_error':
      return _('Source error');
    case 'bad_request':
    case 'validation_failed':
      return _('Invalid content');
    default:
      break;
  }
  if (status === 401) return _('Please sign in again');
  if (status === 403) return _('Administrator permission required');
  if (status === 404) return _('Not found');
  if (status === 408 || status === 504) return _('Timed out');
  if (status === 415 || status === 422) return _('Unsupported or invalid file');
  if (status === 429) return _('Too many requests, try again later');
  if (status === 502 || status === 503) return _('Website unavailable');
  if (network) return _('Network error');
  return _('Operation failed');
}
