import { createContext, useContext, type ComponentType, type ReactNode } from 'react';
import type { Book, BooksGroup } from '@/types/book';
import type { BookshelfDefinition } from '@/types/bookshelf';
import { bookshelfItemId } from '@/services/bookshelves/ordering';

export const BookshelfDragActiveContext = createContext<string | null>(null);

export const useBookshelfDragActiveId = (): string | null => useContext(BookshelfDragActiveContext);

export type DragItemProps = {
  item: Book | BooksGroup;
  shelf: BookshelfDefinition;
  disabled: boolean;
  children: ReactNode;
};

export const BookshelfDragItemRendererContext = createContext<ComponentType<DragItemProps> | null>(
  null,
);

export const bookshelfDragId = (shelf: BookshelfDefinition, item: Book | BooksGroup): string =>
  JSON.stringify([shelf.id, bookshelfItemId(item)]);
