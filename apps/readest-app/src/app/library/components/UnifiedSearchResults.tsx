'use client';

import clsx from 'clsx';
import React, { useCallback, useRef, useState } from 'react';
import { MdManageSearch } from 'react-icons/md';
import { RiFilter3Line } from 'react-icons/ri';
import SearchResults from '@/components/legado/search/SearchResults';
import SearchScopeDialog from '@/components/legado/search/SearchScopeDialog';
import { describeSearchScope, usePrecisionSearch } from '@/components/legado/search/searchPrefs';
import { useCatalogSources } from '@/components/legado/search/useCatalogSources';
import { useTranslation } from '@/hooks/useTranslation';
import type { DiscoverMediaType } from '@/services/bookroom/discoverApi';
import type { Book } from '@/types/book';

interface UnifiedSearchResultsProps {
  books: Book[];
  query: string;
  immediateNonce?: number;
  onOpenLocalBook: (book: Book) => void;
  onSearchContents: () => void;
  onProgress?: (value: number | null) => void;
}

/**
 * The bookshelf's "all" search target: the same Legado search results component as /search
 * (bookshelf matches on top, streamed online results below), with the scope and precise-search
 * controls that /search keeps in its overflow menu shown inline.
 */
const UnifiedSearchResults: React.FC<UnifiedSearchResultsProps> = ({
  books,
  query,
  immediateNonce = 0,
  onOpenLocalBook,
  onSearchContents,
  onProgress,
}) => {
  const _ = useTranslation();
  const [scope, setScope] = useState('');
  const [mediaType, setMediaType] = useState<DiscoverMediaType>('all');
  const [precision, setPrecision] = usePrecisionSearch();
  const [scopeDialogOpen, setScopeDialogOpen] = useState(false);
  const { sources } = useCatalogSources(Boolean(scope));
  const scopeName = scope ? describeSearchScope(scope, sources).name : _('All Sources');
  // Bookshelf passes an inline callback; keep the row handler stable so memoized rows don't
  // re-render on every bookshelf render.
  const openLocalRef = useRef(onOpenLocalBook);
  openLocalRef.current = onOpenLocalBook;
  const openLocalBook = useCallback((book: Book) => openLocalRef.current(book), []);

  const fullTextButton = (
    <button type='button' onClick={onSearchContents} className='btn btn-outline btn-sm gap-1'>
      <MdManageSearch aria-hidden='true' className='h-4 w-4' />
      {_('Full Text Search')}
    </button>
  );

  return (
    <div className='unified-search-results flex h-full min-h-0 flex-col font-sans'>
      <div className='border-base-200/80 flex shrink-0 flex-wrap items-center gap-1.5 border-b px-4 py-1.5 sm:px-6'>
        <button
          type='button'
          onClick={() => setScopeDialogOpen(true)}
          className='btn btn-ghost btn-xs bg-base-100/80 max-w-48 gap-1 rounded-full'
          title={_('Search scope')}
        >
          <RiFilter3Line aria-hidden='true' className='h-3.5 w-3.5 shrink-0' />
          <span className='truncate'>{scopeName}</span>
        </button>
        <button
          type='button'
          aria-pressed={precision}
          onClick={() => setPrecision(!precision)}
          className={clsx(
            'btn btn-xs rounded-full',
            precision ? 'btn-secondary' : 'btn-ghost bg-base-100/80',
          )}
        >
          {_('Precise search')}
        </button>
        <div className='flex-1' />
        <button
          type='button'
          onClick={onSearchContents}
          className='btn btn-ghost btn-xs bg-base-100/80 gap-1 rounded-full'
        >
          <MdManageSearch aria-hidden='true' className='h-4 w-4' />
          <span>{_('Full Text Search')}</span>
        </button>
      </div>
      <div className='min-h-0 flex-1'>
        <SearchResults
          query={query}
          immediateNonce={immediateNonce}
          books={books}
          scope={scope}
          precision={precision}
          mediaType={mediaType}
          onScopeChange={setScope}
          onPrecisionChange={setPrecision}
          onMediaTypeChange={setMediaType}
          onOpenLocalBook={openLocalBook}
          onProgress={onProgress}
          emptyActions={fullTextButton}
        />
      </div>
      <SearchScopeDialog
        isOpen={scopeDialogOpen}
        scope={scope}
        onClose={() => setScopeDialogOpen(false)}
        onConfirm={setScope}
      />
    </div>
  );
};

export default UnifiedSearchResults;
