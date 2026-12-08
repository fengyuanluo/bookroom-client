import { useContext, useEffect, useState, type ComponentType, type ReactNode } from 'react';
import type { Book, BooksGroup } from '@/types/book';
import type { BookshelfDefinition } from '@/types/bookshelf';
import type { LibraryGroupByType } from '@/types/settings';
import type { ShelfSection } from './BookshelfStream';
import {
  BookshelfDragItemRendererContext,
  bookshelfDragId,
  type DragItemProps,
} from './BookshelfDragContext';
import type { BookshelfDragDropDndProps } from './BookshelfDragDropDnd';

type DropMode = 'before' | 'after' | 'group';
export type BookshelfDrop = {
  source: Book | BooksGroup;
  shelf: BookshelfDefinition;
} & ({ target: Book | BooksGroup; mode: DropMode } | { target?: never; mode: 'parent' });

let cachedDndImpl: ComponentType<BookshelfDragDropDndProps> | null = null;
let dndImplPromise: Promise<ComponentType<BookshelfDragDropDndProps>> | null = null;

const loadDndImpl = (): Promise<ComponentType<BookshelfDragDropDndProps>> => {
  dndImplPromise ??= import('./BookshelfDragDropDnd').then((m) => {
    cachedDndImpl = m.default;
    return m.default;
  });
  return dndImplPromise;
};

export const BookshelfDragDrop = ({
  sections,
  groupBy,
  disabled,
  onDrop,
  children,
  parentGroupName = '',
}: {
  sections: ShelfSection[];
  groupBy: LibraryGroupByType;
  disabled: boolean;
  onDrop: (drop: BookshelfDrop) => void | Promise<void>;
  children: ReactNode;
  parentGroupName?: string;
}) => {
  const [DndImpl, setDndImpl] = useState<ComponentType<BookshelfDragDropDndProps> | null>(
    () => cachedDndImpl,
  );

  useEffect(() => {
    if (disabled || DndImpl) return;
    let active = true;
    void loadDndImpl().then((Impl) => {
      if (active) setDndImpl(() => Impl);
    });
    return () => {
      active = false;
    };
  }, [disabled, DndImpl]);

  if (disabled || !DndImpl) {
    return <div className='contents'>{children}</div>;
  }
  return (
    <DndImpl
      sections={sections}
      groupBy={groupBy}
      disabled={disabled}
      onDrop={onDrop}
      parentGroupName={parentGroupName}
    >
      {children}
    </DndImpl>
  );
};

export const BookshelfDragItem = ({ item, shelf, disabled, children }: DragItemProps) => {
  const SortableItem = useContext(BookshelfDragItemRendererContext);
  if (!disabled && SortableItem) {
    return (
      <SortableItem item={item} shelf={shelf} disabled={disabled}>
        {children}
      </SortableItem>
    );
  }
  return (
    <div
      data-bookshelf-drag-id={bookshelfDragId(shelf, item)}
      className='bookshelf-drag-item relative h-full min-w-0'
    >
      {children}
    </div>
  );
};
