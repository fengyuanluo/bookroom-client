import type { Book } from '@/types/book';
import { DiscoverApiError, type DiscoverMergedWork } from './discoverApi';
import { BookRoomAuthError } from './session';

const JUNK_AUTHORS = new Set([
  'unknown',
  'unknown author',
  'anonymous',
  'n/a',
  'na',
  'none',
  'null',
  '佚名',
  '未知',
  '无',
  '不详',
]);

const AUTHOR_SPLIT_RE = /\s*(?:[/、，,;；&]|(?:\band\b)|与|和|·|•)\s*/gi;
const NOISE_RE = /[\p{P}\p{S}\s]+/gu;

/**
 * Normalize book titles/metadata for cross-source deduplication:
 * NFKC folds full-width CJK/ASCII forms, then strips punctuation/symbols/whitespace and lowercases.
 */
export function normalizeWorkText(value: string | undefined): string {
  if (!value) return '';
  return value.normalize('NFKC').replace(NOISE_RE, '').toLowerCase();
}

/**
 * Normalize author names across multi-author separators, ordering, full/half-width punctuation,
 * and junk placeholder tokens so `"刘慈欣 / Ken Liu"` matches `"Ken Liu、刘慈欣"`.
 */
export function normalizeAuthorKey(author: string | undefined): string {
  if (!author) return '';
  const folded = author.normalize('NFKC').trim();
  if (!folded) return '';
  if (JUNK_AUTHORS.has(folded.toLowerCase())) return '';

  const parts = folded
    .split(AUTHOR_SPLIT_RE)
    .map((part) => part.trim())
    .filter((part) => part.length > 0 && !JUNK_AUTHORS.has(part.toLowerCase()))
    .map((part) => normalizeWorkText(part))
    .filter((part) => part.length > 0);

  if (parts.length === 0) return '';
  return Array.from(new Set(parts)).sort().join('|');
}

export function isLocalDiscoverWork(work: Pick<DiscoverMergedWork, 'key'>): boolean {
  return work.key.startsWith('local:');
}

/**
 * Adapter converting a local bookshelf `Book` into the unified `DiscoverWork` view model.
 */
export function bookToDiscoverWork(book: Book): DiscoverMergedWork {
  return {
    key: `local:${book.hash}`,
    name: book.title,
    author: book.author || undefined,
    coverUrl: book.coverImageUrl || undefined,
    format: book.format,
    inLibrary: true,
    bookHash: book.hash,
    tier: 4,
    origins: [],
  };
}

function authorsMatch(localAuthorKey: string, remoteAuthorKey: string): boolean {
  if (!localAuthorKey && !remoteAuthorKey) return true;
  if (!localAuthorKey || !remoteAuthorKey) return false;
  if (localAuthorKey === remoteAuthorKey) return true;
  const localParts = new Set(localAuthorKey.split('|'));
  const remoteParts = remoteAuthorKey.split('|');
  // Match if one author list is a non-empty subset of the other (e.g. primary author vs author + translator)
  return (
    remoteParts.every((p) => localParts.has(p)) ||
    Array.from(localParts).every((p) => remoteParts.includes(p))
  );
}

/**
 * Removes remote works that duplicate a local bookshelf match:
 * 1) exact `bookHash` match
 * 2) normalized `title + author` match (full/half-width, punctuation, multi-author separators)
 */
export function dedupeRemoteAgainstLocal(
  localBooks: Book[],
  remoteWorks: DiscoverMergedWork[],
): DiscoverMergedWork[] {
  if (localBooks.length === 0 || remoteWorks.length === 0) {
    return remoteWorks;
  }

  const localHashes = new Set<string>();
  const localByTitle = new Map<string, string[]>();

  for (const book of localBooks) {
    if (book.hash) localHashes.add(book.hash);
    const titleKey = normalizeWorkText(book.title);
    if (!titleKey) continue;
    const authorKey = normalizeAuthorKey(book.author);
    const list = localByTitle.get(titleKey);
    if (list) list.push(authorKey);
    else localByTitle.set(titleKey, [authorKey]);
  }

  return remoteWorks.filter((remote) => {
    if (remote.bookHash && localHashes.has(remote.bookHash)) {
      return false;
    }
    const remoteTitleKey = normalizeWorkText(remote.name);
    if (!remoteTitleKey) return true;
    const candidateAuthors = localByTitle.get(remoteTitleKey);
    if (!candidateAuthors) return true;
    const remoteAuthorKey = normalizeAuthorKey(remote.author);
    return !candidateAuthors.some((localAuthorKey) =>
      authorsMatch(localAuthorKey, remoteAuthorKey),
    );
  });
}

export function isUnauthorizedSearchError(err: unknown): boolean {
  if (err instanceof DiscoverApiError && err.status === 401) return true;
  if (err instanceof BookRoomAuthError && err.status === 401) return true;
  if (err instanceof Error) {
    return /\b401\b|unauthorized/i.test(err.message);
  }
  return false;
}
