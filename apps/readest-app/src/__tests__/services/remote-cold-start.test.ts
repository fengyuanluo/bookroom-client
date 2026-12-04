// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from 'vitest';
import type { Book } from '@/types/book';
import { useBookDataStore } from '@/store/bookDataStore';
import { useLibraryStore } from '@/store/libraryStore';
import { isBookRoomHash } from '@/services/remote';

const makeBook = (overrides: Partial<Book> = {}): Book =>
  ({
    hash: 'cold-book-1',
    format: 'EPUB',
    title: 'Cold Start Book',
    author: 'Author',
    remote: 'bookroom',
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  }) as Book;

describe('isBookRoomHash cold-start fallback (FN-P2-3)', () => {
  beforeEach(() => {
    useLibraryStore.setState({
      library: [],
      hashIndex: new Map(),
      visibleLibrary: [],
      visibleHashIndex: new Map(),
      libraryLoaded: false,
    });
    useBookDataStore.setState({ booksData: {} });
  });

  it('resolves BookRoom ownership from bookDataStore while libraryStore is still loading', () => {
    const book = makeBook({ hash: 'h-cold', remote: 'bookroom' });
    useBookDataStore.setState({
      booksData: {
        'h-cold': {
          id: 'h-cold',
          book,
          file: null,
          config: null,
          bookDoc: null,
          isFixedLayout: false,
        },
      },
    });

    expect(isBookRoomHash('h-cold')).toBe(true);
  });

  it('returns false for a local book in bookDataStore during cold start', () => {
    const book = makeBook({ hash: 'h-local', remote: 'local' });
    useBookDataStore.setState({
      booksData: {
        'h-local': {
          id: 'h-local',
          book,
          file: null,
          config: null,
          bookDoc: null,
          isFixedLayout: false,
        },
      },
    });

    expect(isBookRoomHash('h-local')).toBe(false);
  });

  it('stops falling back to bookDataStore once libraryLoaded is true', () => {
    const book = makeBook({ hash: 'h-removed', remote: 'bookroom' });
    useBookDataStore.setState({
      booksData: {
        'h-removed': {
          id: 'h-removed',
          book,
          file: null,
          config: null,
          bookDoc: null,
          isFixedLayout: false,
        },
      },
    });
    useLibraryStore.setState({ libraryLoaded: true });

    expect(isBookRoomHash('h-removed')).toBe(false);
  });
});
