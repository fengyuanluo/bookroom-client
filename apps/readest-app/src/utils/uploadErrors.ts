import type { TranslationFunc } from '@/hooks/useTranslation';

const MAX_DETAIL_LEN = 240;

/**
 * Structured HTTP error raised by cloud storage upload paths (`/storage/upload`
 * and `/api/storage/objects/...`). Preserves HTTP status and any extracted server
 * detail across XHR (`webUpload`) and Tauri (`tauriUpload`) error boundaries.
 */
export class UploadHttpError extends Error {
  readonly status: number;
  readonly detail?: string;

  constructor(status: number, message: string, detail?: string) {
    super(message);
    this.name = 'UploadHttpError';
    this.status = status;
    this.detail = detail;
  }
}

function clampDetail(text: string): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (!normalized) return '';
  return normalized.length > MAX_DETAIL_LEN
    ? `${normalized.slice(0, MAX_DETAIL_LEN)}...`
    : normalized;
}

/**
 * Extract a concise human-readable error detail from an HTTP upload response
 * body (`{"error": ...}`, RFC 9457 `{"detail": ...}`, or S3 XML `<Code>`).
 */
export function parseUploadErrorDetail(rawText: string | null | undefined): string | undefined {
  if (!rawText) return undefined;
  const trimmed = rawText.trim();
  if (!trimmed) return undefined;

  if (trimmed.startsWith('<')) {
    const s3Code = trimmed.match(/<Code>([^<]+)<\/Code>/i)?.[1];
    if (s3Code) return clampDetail(s3Code);
    return undefined;
  }

  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown> | null;
    if (parsed && typeof parsed === 'object') {
      const candidate =
        (typeof parsed['error'] === 'string' && parsed['error']) ||
        (typeof parsed['detail'] === 'string' && parsed['detail']) ||
        (typeof parsed['message'] === 'string' && parsed['message']) ||
        (typeof parsed['title'] === 'string' && parsed['title']) ||
        '';
      const cleaned = clampDetail(candidate);
      return cleaned || undefined;
    }
  } catch {
    // Non-JSON plain text body.
  }

  const cleaned = clampDetail(trimmed);
  return cleaned || undefined;
}

export function formatUploadStatusMessage(status: number, detail?: string): string {
  if (detail) {
    return `Upload failed with status ${status}: ${detail}`;
  }
  return `Upload failed with status ${status}`;
}

/**
 * Extract an HTTP status code from structured `UploadHttpError`, fetch errors,
 * XHR error strings, or Tauri `Error::HttpErrorCode` rejections.
 */
export function extractUploadHttpStatus(error: unknown): number | undefined {
  if (error instanceof UploadHttpError) {
    return error.status;
  }
  if (
    error &&
    typeof error === 'object' &&
    'status' in error &&
    typeof (error as { status: unknown }).status === 'number'
  ) {
    return (error as { status: number }).status;
  }
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  const match = message.match(/\bstatus(?:\s+code)?\s+(\d{3})\b/i);
  if (match?.[1]) {
    const code = Number(match[1]);
    if (Number.isInteger(code) && code >= 100 && code <= 599) {
      return code;
    }
  }
  return undefined;
}

/**
 * Normalize an upload rejection from `webUpload`, `tauriUpload` (which may
 * reject with a raw string `"request failed with status code 409: ..."`), or
 * `fetchWithAuth` into an `Error` (and `UploadHttpError` whenever status is known).
 */
export function normalizeUploadError(error: unknown): Error {
  if (error instanceof UploadHttpError) {
    return error;
  }

  const rawMessage =
    error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  const status = extractUploadHttpStatus(error);
  if (status !== undefined) {
    const bodyMatch = rawMessage.match(/\bstatus(?:\s+code)?\s+\d{3}\s*:\s*([\s\S]+)$/i);
    const bodyDetail = bodyMatch?.[1] ? parseUploadErrorDetail(bodyMatch[1]) : undefined;
    const directDetail =
      bodyDetail ??
      (rawMessage && !/^Upload failed with status \d{3}$/i.test(rawMessage.trim())
        ? parseUploadErrorDetail(rawMessage)
        : undefined);
    return new UploadHttpError(
      status,
      formatUploadStatusMessage(status, directDetail),
      directDetail,
    );
  }

  if (error instanceof Error) {
    return error;
  }
  if (typeof error === 'string' && error.trim()) {
    return new Error(error);
  }
  return new Error('File upload failed');
}

/**
 * Return `true` when an upload failure represents a non-retryable HTTP `409`
 * content-hash / `full_sha256` integrity conflict (not a transient error).
 */
export function isUploadIntegrityConflictError(error: unknown): boolean {
  if (!error) return false;
  if (extractUploadHttpStatus(error) === 409) {
    return true;
  }
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  return (
    /\bHTTP\s+409\b/i.test(message) ||
    /integrity conflict/i.test(message) ||
    /partial md5 collision/i.test(message) ||
    /\bfull_sha256\b/i.test(message)
  );
}

const defaultTranslate: TranslationFunc = (key, vars) =>
  vars ? key.replace(/\{\{(\w+)\}\}/g, (_m, k: string) => String(vars[k] ?? '')) : key;

/**
 * Format a clear user-facing integrity failure message for HTTP `409 Conflict`
 * responses, preserving any server collision explanation without suggesting retry.
 */
export function formatUploadConflictMessage(
  error: unknown,
  _: TranslationFunc = defaultTranslate,
): string {
  const normalized = normalizeUploadError(error);
  const rawDetail =
    normalized instanceof UploadHttpError && normalized.detail
      ? normalized.detail
      : parseUploadErrorDetail(normalized.message);
  const detail =
    rawDetail && !/^Upload failed with status 409$/i.test(rawDetail) ? rawDetail : undefined;

  if (detail) {
    return _('Upload blocked (HTTP 409 integrity conflict): {{detail}}', { detail });
  }
  return _(
    'Upload blocked (HTTP 409 integrity conflict): file content conflicts with an existing book on the server',
  );
}
