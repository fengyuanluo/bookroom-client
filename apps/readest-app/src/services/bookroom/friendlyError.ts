import type { TranslationFunc } from '@/hooks/useTranslation';
import { DiscoverApiError } from './discoverApi';

const NETWORK_TYPE_ERROR_PATTERNS = [
  /failed to fetch/i,
  /networkerror/i,
  /network request failed/i,
  /load failed/i,
  /fetch failed/i,
  /internet connection appears to be offline/i,
  /err_network/i,
];

const isNetworkTypeError = (err: unknown): boolean => {
  if (!(err instanceof TypeError)) return false;
  const msg = err.message || '';
  return NETWORK_TYPE_ERROR_PATTERNS.some((re) => re.test(msg));
};

const normalizeErrorCode = (code?: string): string | undefined => {
  if (!code) return undefined;
  const trimmed = code.trim().toLowerCase();
  return trimmed ? trimmed.replace(/-/g, '_') : undefined;
};

/**
 * Plain-language messages for BookRoom/Legado failures. Raw upstream errors, stack text and
 * rule snippets are never shown to users; only these categories are.
 */
export function friendlyErrorMessage(_: TranslationFunc, err: unknown): string {
  let code: string | undefined;
  let status: number | undefined;
  if (err instanceof DiscoverApiError) {
    code = err.code;
    status = err.status;
  } else if (err instanceof Error) {
    // Recognizes BookRoomApiError, BookRoomAuthError, and other typed HTTP/RFC 9457 errors
    // without coupling friendlyError to session/api module imports mocked in isolated tests.
    const candidate = err as Error & { status?: unknown; code?: unknown };
    if (
      typeof candidate.status === 'number' &&
      Number.isInteger(candidate.status) &&
      candidate.status >= 100 &&
      candidate.status <= 599
    ) {
      status = candidate.status;
    }
    if (typeof candidate.code === 'string' && candidate.code) {
      code = candidate.code;
    } else if (candidate.name === 'TimeoutError') {
      code = 'timeout';
    }
  } else if (
    typeof DOMException !== 'undefined' &&
    err instanceof DOMException &&
    err.name === 'TimeoutError'
  ) {
    code = 'timeout';
  }
  return friendlyCodeMessage(_, code, status, isNetworkTypeError(err));
}

/** Same categories for codes carried by SSE frames (e.g. search `source_error`). */
export function friendlyCodeMessage(
  _: TranslationFunc,
  code?: string,
  status?: number,
  network = false,
): string {
  switch (normalizeErrorCode(code)) {
    case 'timeout':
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
    case 'service_unavailable':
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
    case 'source_not_ready':
      return _('Source is not ready yet');
    case 'check_task_running':
      return _('Another check is already running');
    case 'unsupported_format':
    case 'unsupported_media_type':
    case 'file_too_large':
    case 'toc_empty':
      return _('Unsupported or invalid file');
    case 'too_large':
      return _('File or request is too large');
    case 'archive_encrypted':
      return _('Archive is password-protected');
    case 'archive_no_book':
      return _('No supported book found in archive');
    case 'archive_bomb':
      return _('Archive could not be unpacked safely');
    case 'conflict':
      return _('Conflict with current state');
    case 'idempotency_conflict':
      return _('Request already in progress');
    case 'download_url_missing':
      return _('Source returned no file');
    case 'not_found':
      return _('Not found');
    case 'source_error':
      return _('Source error');
    case 'incomplete_stream':
      return _('Connection interrupted, please try again');
    case 'partial_aborted':
      return _('Operation interrupted before completion');
    case 'search_error':
      return _('Search failed, please try again');
    case 'import_error':
      return _('Import failed, please try again');
    case 'check_error':
      return _('Source check failed, please try again');
    case 'not_scheduled':
      return _('Task is not scheduled');
    case 'not_implemented':
      return _('Feature not supported by server');
    case 'internal_error':
      return _('Server error, please try again later');
    case 'bad_request':
    case 'validation_failed':
      return _('Invalid content');
    default:
      break;
  }
  if (status === 400) return _('Invalid content');
  if (status === 401) return _('Please sign in again');
  if (status === 403) return _('Administrator permission required');
  if (status === 404) return _('Not found');
  if (status === 408 || status === 504) return _('Timed out');
  if (status === 409) return _('Conflict with current state');
  if (status === 413) return _('File or request is too large');
  if (status === 415 || status === 422) return _('Unsupported or invalid file');
  if (status === 429) return _('Too many requests, try again later');
  if (status === 500) return _('Server error, please try again later');
  if (status === 501) return _('Feature not supported by server');
  if (status === 502 || status === 503) return _('Website unavailable');
  if (network) return _('Network error');
  return _('Operation failed');
}
