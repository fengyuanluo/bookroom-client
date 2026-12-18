// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearLibrarySwrSnapshots,
  mergeSyncedBooksBatch,
  readLibrarySwrSnapshot,
  writeLibrarySwrSnapshot,
} from '@/app/library/utils/mergeSyncedBooks';
import { isBookRoomSyncedBook } from '@/context/AuthContext';
import {
  clearServerBookCoverCache,
  fetchServerBookCoverUrl,
  hydrateServerBook,
  invalidateServerSyncBookCache,
  PRIMARY_SOURCE_ID,
  searchLibraryBooks,
} from '@/services/bookroom/api';
import {
  getSession,
  getValidAccessToken,
  isInsecureRemoteHttpUrl,
  login,
  logout,
} from '@/services/bookroom/session';
import { getBaseUrl } from '@/services/environment';
import type { Book } from '@/types/book';

const makeBook = (hash: string, overrides: Partial<Book> = {}): Book =>
  ({
    hash,
    title: `Book ${hash}`,
    author: 'Author',
    format: 'EPUB',
    createdAt: 1000,
    updatedAt: 1000,
    deletedAt: null,
    ...overrides,
  }) as Book;

describe('P0-D isolation, session hardening, and cover/search cache guards', () => {
  const originalFetch = globalThis.fetch;
  const origPlatform = process.env['NEXT_PUBLIC_APP_PLATFORM'];

  beforeEach(() => {
    localStorage.clear();
    clearServerBookCoverCache();
    invalidateServerSyncBookCache();
  });

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    if (origPlatform === undefined) delete process.env['NEXT_PUBLIC_APP_PLATFORM'];
    else process.env['NEXT_PUBLIC_APP_PLATFORM'] = origPlatform;
    vi.restoreAllMocks();
  });

  it('never classifies local (!b.remote) or file-sync books as BookRoom-synced and preserves remote on merge', () => {
    expect(isBookRoomSyncedBook(makeBook('local-untagged'))).toBe(false);
    expect(isBookRoomSyncedBook(makeBook('local-explicit', { remote: 'local' }))).toBe(false);
    expect(isBookRoomSyncedBook(makeBook('webdav-book', { remote: 'webdav' }))).toBe(false);
    expect(isBookRoomSyncedBook(makeBook('br-book', { remote: 'bookroom' }))).toBe(true);

    const existing = [
      makeBook('local-only', { remote: undefined, uploadedAt: undefined }),
      makeBook('webdav-only', { remote: 'webdav', uploadedAt: 1000 }),
    ];
    const incoming = [
      makeBook('local-only', { remote: 'bookroom', uploadedAt: 2000, updatedAt: 2000 }),
      makeBook('webdav-only', { remote: 'bookroom', uploadedAt: 2000, updatedAt: 2000 }),
    ];
    const merged = mergeSyncedBooksBatch(existing, incoming);
    expect(merged.merged.find((b) => b.hash === 'local-only')?.remote).toBeUndefined();
    expect(merged.merged.find((b) => b.hash === 'webdav-only')?.remote).toBe('webdav');
  });

  it('scopes SWR snapshots by serverUrl and clears them cleanly', () => {
    localStorage.setItem('bookroom:server', 'https://srv-a.example');
    writeLibrarySwrSnapshot('u1', [makeBook('a1', { remote: 'bookroom' })]);
    expect(readLibrarySwrSnapshot('u1')?.map((b) => b.hash)).toEqual(['a1']);

    localStorage.setItem('bookroom:server', 'https://srv-b.example');
    expect(readLibrarySwrSnapshot('u1')).toEqual([]);

    localStorage.setItem('bookroom:server', 'https://srv-a.example');
    clearLibrarySwrSnapshots();
    expect(readLibrarySwrSnapshot('u1')).toEqual([]);
  });

  it('rejects malformed stored sessions, expired token on network refresh failure, and warns on non-local http://', async () => {
    localStorage.setItem('bookroom:session', JSON.stringify({ accessToken: 123 }));
    expect(getSession()).toBeNull();
    expect(localStorage.getItem('bookroom:session')).toBeNull();

    expect(isInsecureRemoteHttpUrl('http://books.example.com')).toBe(true);
    expect(isInsecureRemoteHttpUrl('http://localhost:8080')).toBe(false);
    expect(isInsecureRemoteHttpUrl('https://books.example.com')).toBe(false);

    // Log in with an access token about to expire, let it expire, then fail refresh with network error:
    // getValidAccessToken() must return null instead of returning an expired token.
    const expiredAt = new Date(Date.now() + 5_000).toISOString();
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/login')) {
        return new Response(
          JSON.stringify({
            accessToken: 'short-tok',
            refreshToken: 'ref-1',
            expiresAt: expiredAt,
            user: { id: 'u1', username: 'alice' },
          }),
          { status: 200 },
        );
      }
      if (String(input).endsWith('/logout')) {
        return new Response(null, { status: 204 });
      }
      throw new TypeError('network down');
    }) as unknown as typeof fetch;

    await login('https://srv.example', 'alice', 'pw');
    // Force stored session to expired past Date.now()
    const cur = getSession()!;
    localStorage.setItem(
      'bookroom:session',
      JSON.stringify({ ...cur, expiresAt: Date.now() - 10_000 }),
    );
    expect(await getValidAccessToken()).toBeNull();
    await logout();
  });

  it('ignores stale cross-origin serverUrl overrides on Web same-origin deployments', () => {
    process.env['NEXT_PUBLIC_APP_PLATFORM'] = 'web';
    localStorage.setItem('bookroom:server', 'https://attacker.example');
    expect(getBaseUrl()).toBe(window.location.origin);
  });

  it('breaks infinite search cursor loops, negatively caches 404 covers, and preserves syncedAt on hydrate error', async () => {
    localStorage.setItem('bookroom:server', 'https://srv.example');
    localStorage.setItem(
      'bookroom:session',
      JSON.stringify({
        accessToken: 'tok-ok',
        refreshToken: 'ref-ok',
        expiresAt: Date.now() + 3600_000,
        user: { id: 'u1', username: 'alice' },
      }),
    );

    let searchCalls = 0;
    let cover404Calls = 0;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/v1/books?q=')) {
        searchCalls += 1;
        return new Response(
          JSON.stringify({
            items: [{ hash: 'b1', format: 'EPUB', title: 'Book 1', authors: [] }],
            total: 100,
            nextCursor: 'loop-cursor',
          }),
          { status: 200 },
        );
      }
      if (url.includes('/api/v1/books/cov-404/cover')) {
        cover404Calls += 1;
        return new Response(null, { status: 404 });
      }
      if (url.includes('/api/sync?since=0&type=books&book=err-hash')) {
        return new Response(null, { status: 503 });
      }
      return new Response(null, { status: 404 });
    }) as unknown as typeof fetch;

    const searchRes = await searchLibraryBooks('test', { cursor: 'loop-cursor' });
    expect(searchCalls).toBe(1);
    expect(searchRes?.items).toHaveLength(1);

    expect(
      await fetchServerBookCoverUrl('cov-404', PRIMARY_SOURCE_ID, undefined, { coverHash: 'c1' }),
    ).toBeNull();
    expect(
      await fetchServerBookCoverUrl('cov-404', PRIMARY_SOURCE_ID, undefined, { coverHash: 'c1' }),
    ).toBeNull();
    expect(cover404Calls).toBe(1);

    const hydrated = await hydrateServerBook(makeBook('err-hash', { syncedAt: undefined }));
    expect(hydrated.syncedAt).toBeUndefined();
  });
});
