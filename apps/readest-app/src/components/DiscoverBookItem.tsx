'use client';

import clsx from 'clsx';
import React from 'react';
import { RiBookOpenLine } from 'react-icons/ri';
import { useTranslation } from '@/hooks/useTranslation';
import type { DiscoverMergedWork } from '@/services/bookroom/discoverApi';
import { useDiscoverCover } from '@/services/bookroom/discoverCoverLoader';
import { isLocalDiscoverWork } from '@/services/bookroom/unifiedSearch';

export interface DiscoverBookItemProps {
  book: DiscoverMergedWork;
  onSelect: (book: DiscoverMergedWork) => void;
  isLocal?: boolean;
}

const DiscoverBookItem: React.FC<DiscoverBookItemProps> = ({ book, onSelect, isLocal }) => {
  const _ = useTranslation();
  const localItem = isLocal ?? isLocalDiscoverWork(book);
  const primaryOrigin = book.origins[0];
  const remoteCoverSrc = useDiscoverCover(
    primaryOrigin?.sourceId ?? 'library',
    localItem ? undefined : book.coverUrl,
    'normal',
  );
  const coverSrc = localItem ? (book.coverUrl ?? null) : remoteCoverSrc;

  return (
    <button
      type='button'
      onClick={() => onSelect(book)}
      className={clsx(
        'card bg-base-100 border-base-200 hover:border-primary/50 group flex flex-col overflow-hidden border text-left transition-colors',
      )}
    >
      <div className='bg-base-200 relative aspect-[3/4] w-full overflow-hidden'>
        {coverSrc ? (
          /* eslint-disable-next-line @next/next/no-img-element */
          <img
            src={coverSrc}
            alt={book.name}
            className='h-full w-full object-cover transition-transform duration-200 group-hover:scale-[1.02]'
          />
        ) : (
          <div className='text-base-content/40 flex h-full w-full flex-col items-center justify-center p-3 text-center'>
            <RiBookOpenLine className='mb-1 h-7 w-7' />
            <span className='line-clamp-2 text-xs'>{book.name}</span>
          </div>
        )}
        {book.format && (
          <span className='badge badge-xs bg-base-100/90 text-base-content/75 absolute top-1.5 left-1.5 border-0 font-mono uppercase backdrop-blur-xs'>
            {book.format}
          </span>
        )}
        {localItem ? (
          <span className='badge badge-sm badge-primary absolute right-1.5 bottom-1.5 max-w-[90%] truncate border-0 shadow-xs'>
            {_('Local')}
          </span>
        ) : (
          <span className='badge badge-sm bg-base-100/90 text-base-content/80 absolute right-1.5 bottom-1.5 max-w-[90%] truncate border-0 backdrop-blur-xs'>
            {book.inLibrary ? _('In Library') : (primaryOrigin?.sourceName ?? _('External Source'))}
            {book.origins.length > 1 ? ` +${book.origins.length - 1}` : ''}
          </span>
        )}
      </div>
      <div className='flex flex-1 flex-col gap-0.5 p-2.5'>
        <div className='line-clamp-2 text-sm leading-snug font-medium'>{book.name}</div>
        {book.author && <div className='text-base-content/65 truncate text-xs'>{book.author}</div>}
        {book.lastChapter && (
          <div className='text-base-content/50 mt-auto truncate pt-1 text-[11px]'>
            {book.lastChapter}
          </div>
        )}
      </div>
    </button>
  );
};

export default DiscoverBookItem;
