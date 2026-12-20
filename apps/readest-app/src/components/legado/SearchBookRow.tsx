'use client';

// Layout follows 阅读Sigma (legado-E) `res/layout/item_search.xml`
// (https://github.com/Luoyacheng/legado-E, GPL-3.0): cover with in-bookshelf marker and
// origin-count badge, then name, author + kind labels, latest chapter and a two-line intro.

import clsx from 'clsx';
import React, { memo, useEffect, useState } from 'react';
import { RiBookOpenLine, RiCheckLine } from 'react-icons/ri';
import { useTranslation } from '@/hooks/useTranslation';
import type { DiscoverMergedWork } from '@/services/bookroom/discoverApi';
import { useDiscoverCover } from '@/services/bookroom/discoverCoverLoader';
import { isLocalDiscoverWork } from '@/services/bookroom/unifiedSearch';

export interface SearchBookRowProps {
  book: DiscoverMergedWork;
  onSelect: (book: DiscoverMergedWork) => void;
}

/** Split Legado `kind` strings ("玄幻,连载" / "玄幻|连载") into deduplicated display labels matching NormalizeKind. */
export function splitKindLabels(kind: string | undefined): string[] {
  if (!kind) return [];
  const seen = new Set<string>();
  const labels: string[] = [];
  for (const part of kind.split(/[,，;；、/|·•\s\n]+/)) {
    const trimmed = part.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    labels.push(trimmed);
    if (labels.length >= 4) break;
  }
  return labels;
}

const SearchBookRow: React.FC<SearchBookRowProps> = ({ book, onSelect }) => {
  const _ = useTranslation();
  const local = isLocalDiscoverWork(book);
  const primaryOrigin = book.origins[0];
  const remoteCover = useDiscoverCover(
    primaryOrigin?.sourceId ?? 'library',
    local ? undefined : book.coverUrl,
    'normal',
  );
  const coverSrc = local ? (book.coverUrl ?? null) : remoteCover;
  const [imgError, setImgError] = useState(false);
  useEffect(() => setImgError(false), [coverSrc]);
  const originCount = book.origins.length;
  const kinds = splitKindLabels(book.kind);
  const isAudioWork =
    book.sourceType === 1 ||
    book.format?.toUpperCase() === 'LEGADOAUDIO' ||
    book.format?.toUpperCase() === 'ABS' ||
    book.format?.toUpperCase() === 'OPDSAUDIO' ||
    book.format?.toUpperCase() === 'BOOKORBIT' ||
    (book.origins.length > 0 && book.origins.every((o) => o.sourceType === 1));
  const showCover = Boolean(coverSrc) && !imgError;

  return (
    <button
      type='button'
      onClick={() => onSelect(book)}
      className={clsx(
        'hover:bg-base-200/60 flex w-full items-start gap-3 px-3 py-2.5 text-left transition-colors',
        'focus-visible:bg-base-200 focus-visible:outline-hidden',
      )}
    >
      <div className='relative h-[84px] w-[60px] shrink-0'>
        <div className='bg-base-200 h-full w-full overflow-hidden rounded'>
          {showCover ? (
            /* eslint-disable-next-line @next/next/no-img-element */
            <img
              src={coverSrc ?? undefined}
              alt=''
              loading='lazy'
              onError={() => setImgError(true)}
              className='h-full w-full object-cover'
            />
          ) : (
            <div className='text-base-content/35 flex h-full w-full items-center justify-center'>
              <RiBookOpenLine className='h-6 w-6' />
            </div>
          )}
          {originCount > 1 && (
            <span className='badge badge-xs badge-primary absolute right-0.5 bottom-0.5 border-0 px-1'>
              {originCount}
            </span>
          )}
        </div>
        {(book.inLibrary || local) && (
          <span
            className='bg-primary text-primary-content absolute -top-1 -left-1 z-10 flex h-4 w-4 items-center justify-center rounded-full'
            title={_('In bookshelf')}
          >
            <RiCheckLine className='h-3 w-3' />
          </span>
        )}
      </div>
      <div className='flex min-w-0 flex-1 flex-col gap-0.5'>
        <div className='truncate text-sm font-medium'>{book.name}</div>
        <div className='flex min-w-0 flex-wrap items-center gap-1 text-xs'>
          {isAudioWork && (
            <span className='badge badge-xs badge-secondary eink:badge-outline shrink-0'>
              {_('Audio')}
            </span>
          )}
          {book.author && (
            <span className='text-base-content/70 max-w-full truncate'>{book.author}</span>
          )}
          {kinds.map((k) => (
            <span key={k} className='badge badge-xs badge-ghost'>
              {k}
            </span>
          ))}
        </div>
        {book.lastChapter && (
          <div className='text-base-content/55 truncate text-xs'>
            {_('Latest: {{chapter}}', { chapter: book.lastChapter })}
          </div>
        )}
        {book.intro && (
          <div className='text-base-content/55 line-clamp-2 text-xs leading-snug'>
            {book.intro.trim()}
          </div>
        )}
      </div>
    </button>
  );
};

export default memo(SearchBookRow);
