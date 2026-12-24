'use client';

// Mirrors 阅读Sigma (legado-E) `ui/book/search/SearchActivity.kt`, `HistoryKeyAdapter.kt`,
// `res/layout/activity_book_search.xml` and `menu/book_search.xml`
// (https://github.com/Luoyacheng/legado-E, GPL-3.0): search box in the toolbar, overflow menu
// (Precise search, Sources management, Multi-group / book source), local search history chips,
// and the shared SearchResults view (bookshelf matches + streamed remote results).

import React, { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { MdSearch } from 'react-icons/md';
import { useSearchParams } from 'next/navigation';
import { RiCloseLine, RiDeleteBinLine } from 'react-icons/ri';
import Dialog from '@/components/Dialog';
import LegadoToolbar from '@/components/legado/LegadoToolbar';
import SearchResults from '@/components/legado/search/SearchResults';
import SearchScopeDialog from '@/components/legado/search/SearchScopeDialog';
import {
  addSearchHistoryEntry,
  clearSearchHistory,
  describeSearchScope,
  getPrefsScopeSuffix,
  loadSearchHistory,
  removeSearchHistoryEntry,
  usePrecisionSearch,
} from '@/components/legado/search/searchPrefs';
import { useCatalogSources } from '@/components/legado/search/useCatalogSources';
import MenuItem from '@/components/MenuItem';
import { useEnv } from '@/context/EnvContext';
import { useAppRouter } from '@/hooks/useAppRouter';
import { useTranslation } from '@/hooks/useTranslation';
import type { DiscoverMediaType } from '@/services/bookroom/discoverApi';
import { friendlyErrorMessage } from '@/services/bookroom/friendlyError';
import { ensureBookRoomBookOnDevice } from '@/services/bookroom/openBook';
import { useLibraryStore } from '@/store/libraryStore';
import { useThemeStore } from '@/store/themeStore';
import type { Book } from '@/types/book';
import { isAudiobook } from '@/utils/audiobook';
import { eventDispatcher } from '@/utils/event';
import { navigateToPlayer, navigateToReader } from '@/utils/nav';

const parseMediaTypeParam = (raw: string | null): DiscoverMediaType => {
  if (raw === 'text' || raw === 'audio') return raw;
  return 'all';
};

function SearchPageContent() {
  const _ = useTranslation();
  const router = useAppRouter();
  const { envConfig, appService } = useEnv();
  const safeAreaInsets = useThemeStore((s) => s.safeAreaInsets);
  const searchParams = useSearchParams();
  const initialKey = searchParams?.get('key') ?? '';
  const initialScope = searchParams?.get('scope') ?? '';
  const initialMediaType = parseMediaTypeParam(searchParams?.get('mediaType') ?? null);

  const library = useLibraryStore((s) => s.library);
  const activeBooks = useMemo(() => library.filter((b) => !b.deletedAt), [library]);

  const [inputValue, setInputValue] = useState(initialKey);
  const [submittedQuery, setSubmittedQuery] = useState(initialKey.trim());
  const [immediateNonce, setImmediateNonce] = useState(initialKey.trim() ? 1 : 0);
  const [scope, setScope] = useState(initialScope);
  const [mediaType, setMediaType] = useState<DiscoverMediaType>(initialMediaType);
  const [precision, setPrecision] = usePrecisionSearch();
  const [scopeDialogOpen, setScopeDialogOpen] = useState(false);
  const [history, setHistory] = useState<string[]>([]);
  const [confirmClearOpen, setConfirmClearOpen] = useState(false);
  const [openingBookHash, setOpeningBookHash] = useState<string | null>(null);
  const [openBookError, setOpenBookError] = useState<string | null>(null);
  const openBookAbortRef = useRef<AbortController | null>(null);
  const syncedUrlKeyRef = useRef<string | null>(null);
  const syncedUrlScopeRef = useRef<string | null>(null);
  const syncedUrlMediaTypeRef = useRef<DiscoverMediaType | null>(null);
  const prefsScope = getPrefsScopeSuffix();

  const { sources } = useCatalogSources(Boolean(scope));
  const scopeLabel = scope ? describeSearchScope(scope, sources).name : '';

  useEffect(() => {
    setHistory(loadSearchHistory());
  }, [prefsScope]);

  useEffect(
    () => () => {
      openBookAbortRef.current?.abort();
      openBookAbortRef.current = null;
    },
    [],
  );

  useEffect(() => {
    if (syncedUrlKeyRef.current === initialKey) {
      syncedUrlKeyRef.current = null;
      return;
    }
    setInputValue(initialKey);
    const trimmed = initialKey.trim();
    setSubmittedQuery(trimmed);
    if (trimmed) {
      setImmediateNonce((n) => n + 1);
    }
  }, [initialKey]);

  useEffect(() => {
    if (syncedUrlScopeRef.current === initialScope) {
      syncedUrlScopeRef.current = null;
      return;
    }
    setScope(initialScope);
  }, [initialScope]);

  useEffect(() => {
    if (syncedUrlMediaTypeRef.current === initialMediaType) {
      syncedUrlMediaTypeRef.current = null;
      return;
    }
    setMediaType(initialMediaType);
  }, [initialMediaType]);

  const syncUrl = useCallback(
    (nextKey: string, nextScope: string, nextMediaType: DiscoverMediaType = mediaType) => {
      const cleanKey = nextKey.trim();
      syncedUrlKeyRef.current = cleanKey;
      syncedUrlScopeRef.current = nextScope;
      syncedUrlMediaTypeRef.current = nextMediaType;
      const params = new URLSearchParams();
      if (cleanKey) params.set('key', cleanKey);
      if (nextScope) params.set('scope', nextScope);
      if (nextMediaType !== 'all') params.set('mediaType', nextMediaType);
      const qs = params.toString();
      router.replace(qs ? `/search?${qs}` : '/search');
    },
    [mediaType, router],
  );

  const runSearch = useCallback(
    (term: string, nextScope = scope, nextMediaType = mediaType) => {
      const clean = term.trim();
      setInputValue(clean);
      setSubmittedQuery(clean);
      syncUrl(clean, nextScope, nextMediaType);
      if (clean) {
        setHistory((prev) => addSearchHistoryEntry(prev, clean));
        setImmediateNonce((n) => n + 1);
      }
    },
    [mediaType, scope, syncUrl],
  );

  const handleScopeChange = useCallback(
    (nextScope: string) => {
      setScope(nextScope);
      syncUrl(submittedQuery || inputValue, nextScope, mediaType);
      if (submittedQuery) {
        setImmediateNonce((n) => n + 1);
      }
    },
    [submittedQuery, inputValue, mediaType, syncUrl],
  );

  const handleMediaTypeChange = useCallback(
    (nextMediaType: DiscoverMediaType) => {
      setMediaType(nextMediaType);
      syncUrl(submittedQuery || inputValue, scope, nextMediaType);
      if (submittedQuery) {
        setImmediateNonce((n) => n + 1);
      }
    },
    [submittedQuery, inputValue, scope, syncUrl],
  );

  const handleOpenLocalBook = useCallback(
    async (book: Book) => {
      if (isAudiobook(book)) {
        navigateToPlayer(router, book.hash);
        return;
      }
      openBookAbortRef.current?.abort();
      const controller = new AbortController();
      openBookAbortRef.current = controller;
      setOpeningBookHash(book.hash);
      setOpenBookError(null);
      try {
        if (book.remote === 'bookroom' && appService && !(await appService.isBookAvailable(book))) {
          const ready = await ensureBookRoomBookOnDevice(
            envConfig,
            book.hash,
            undefined,
            controller.signal,
          );
          if (controller.signal.aborted) return;
          if (!ready) {
            const message = _('Unable to open book');
            setOpenBookError(message);
            void eventDispatcher.dispatch('toast', { type: 'error', message });
            return;
          }
        }
        if (controller.signal.aborted) return;
        navigateToReader(router, [book.hash]);
      } catch (err) {
        if (controller.signal.aborted || (err as Error)?.name === 'AbortError') return;
        const message = friendlyErrorMessage(_, err);
        setOpenBookError(message);
        void eventDispatcher.dispatch('toast', { type: 'error', message });
      } finally {
        if (openBookAbortRef.current === controller) {
          openBookAbortRef.current = null;
          setOpeningBookHash(null);
        }
      }
    },
    [appService, envConfig, router, _],
  );

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    runSearch(inputValue);
  };

  return (
    <div className='bg-base-100 text-base-content flex h-dvh flex-col overflow-hidden font-sans'>
      <LegadoToolbar
        title={_('Search')}
        backHref='/discover'
        menu={
          <>
            <MenuItem
              label={_('Precise search')}
              toggled={precision}
              onClick={() => setPrecision(!precision)}
            />
            <MenuItem label={_('Sources management')} onClick={() => router.push('/sources')} />
            <MenuItem
              label={_('Multi-group / book source')}
              onClick={() => setScopeDialogOpen(true)}
            />
          </>
        }
      >
        <form onSubmit={handleSubmit} className='flex min-w-0 flex-1 items-center gap-1'>
          <label className='input input-sm input-bordered flex min-w-0 flex-1 items-center gap-1'>
            <MdSearch className='text-base-content/50 h-4 w-4 shrink-0' />
            <input
              type='search'
              enterKeyHint='search'
              value={inputValue}
              onChange={(e) => {
                const v = e.target.value;
                setInputValue(v);
                if (!v.trim()) {
                  setSubmittedQuery('');
                  syncUrl('', scope);
                }
              }}
              placeholder={_('Search book name/author')}
              className='min-w-0 flex-1 bg-transparent text-base outline-hidden sm:text-sm'
              aria-label={_('Search book name/author')}
            />
            {inputValue && (
              <button
                type='button'
                className='btn btn-ghost btn-xs btn-circle'
                onClick={() => {
                  setInputValue('');
                  setSubmittedQuery('');
                  syncUrl('', scope);
                }}
                aria-label={_('Clear')}
              >
                <RiCloseLine className='h-3.5 w-3.5' />
              </button>
            )}
          </label>
          <button type='submit' className='btn btn-primary btn-sm shrink-0'>
            {_('Search')}
          </button>
        </form>
      </LegadoToolbar>

      <main className='mx-auto flex min-h-0 w-full max-w-5xl flex-1 flex-col overflow-hidden'>
        {scopeLabel && (
          <div className='border-base-200 flex shrink-0 items-center gap-2 border-b px-3 py-1.5 text-xs'>
            <button
              type='button'
              className='badge badge-primary badge-sm gap-1'
              onClick={() => setScopeDialogOpen(true)}
            >
              {scopeLabel}
            </button>
            <button
              type='button'
              className='text-base-content/60 hover:text-base-content'
              onClick={() => handleScopeChange('')}
            >
              {_('All')}
            </button>
          </div>
        )}

        {openingBookHash && (
          <div
            role='status'
            className='border-base-200 bg-base-200/60 flex shrink-0 items-center gap-2 border-b px-3 py-1.5 text-xs'
          >
            <span className='loading loading-spinner loading-xs' aria-hidden='true' />
            <span>{_('Preparing book...')}</span>
          </div>
        )}

        {openBookError && (
          <div
            role='alert'
            className='alert alert-error mx-3 mt-2 flex shrink-0 items-center justify-between gap-2 py-2 text-xs'
          >
            <span>{openBookError}</span>
            <button
              type='button'
              className='btn btn-ghost btn-xs btn-circle'
              aria-label={_('Close')}
              onClick={() => setOpenBookError(null)}
            >
              <RiCloseLine className='h-3.5 w-3.5' />
            </button>
          </div>
        )}

        {!submittedQuery ? (
          <div
            className='flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4'
            style={{
              paddingBottom: safeAreaInsets?.bottom
                ? `calc(1rem + ${safeAreaInsets.bottom}px)`
                : undefined,
            }}
          >
            {history.length > 0 && (
              <section aria-label={_('Search history')}>
                <div className='mb-2 flex items-center justify-between'>
                  <h2 className='text-base-content/70 text-xs font-semibold'>
                    {_('Search history')}
                  </h2>
                  <button
                    type='button'
                    className='btn btn-ghost btn-xs text-base-content/60 gap-1'
                    onClick={() => setConfirmClearOpen(true)}
                  >
                    <RiDeleteBinLine className='h-3.5 w-3.5' />
                    {_('Clear')}
                  </button>
                </div>
                <div className='flex flex-wrap gap-2'>
                  {history.map((term) => (
                    <div
                      key={term}
                      className='badge badge-ghost bg-base-200 flex h-auto items-center gap-1 py-1 pe-1 ps-2.5 text-xs'
                    >
                      <button
                        type='button'
                        className='hover:underline'
                        onClick={() => runSearch(term)}
                      >
                        {term}
                      </button>
                      <button
                        type='button'
                        className='hover:text-error rounded-full p-0.5'
                        aria-label={_('Delete')}
                        onClick={() => setHistory((prev) => removeSearchHistoryEntry(prev, term))}
                      >
                        <RiCloseLine className='h-3 w-3' />
                      </button>
                    </div>
                  ))}
                </div>
              </section>
            )}

            {activeBooks.length > 0 && (
              <section aria-label={_('Bookshelf')}>
                <h2 className='text-base-content/70 mb-2 text-xs font-semibold'>
                  {_('Bookshelf')}
                </h2>
                <div className='flex flex-wrap gap-1.5'>
                  {activeBooks.slice(0, 12).map((b) => (
                    <button
                      key={b.hash}
                      type='button'
                      disabled={openingBookHash === b.hash}
                      onClick={() => void handleOpenLocalBook(b)}
                      className='btn btn-xs btn-ghost bg-base-200/70 max-w-48 truncate font-normal'
                    >
                      {openingBookHash === b.hash && (
                        <span className='loading loading-spinner loading-xs' aria-hidden='true' />
                      )}
                      {b.title}
                    </button>
                  ))}
                </div>
              </section>
            )}
          </div>
        ) : (
          <SearchResults
            query={submittedQuery}
            immediateNonce={immediateNonce}
            books={activeBooks}
            scope={scope}
            precision={precision}
            mediaType={mediaType}
            onScopeChange={handleScopeChange}
            onPrecisionChange={setPrecision}
            onMediaTypeChange={handleMediaTypeChange}
            onOpenLocalBook={(b) => void handleOpenLocalBook(b)}
          />
        )}
      </main>

      <SearchScopeDialog
        isOpen={scopeDialogOpen}
        scope={scope}
        onClose={() => setScopeDialogOpen(false)}
        onConfirm={(nextScope) => {
          setScopeDialogOpen(false);
          handleScopeChange(nextScope);
        }}
      />

      <Dialog
        isOpen={confirmClearOpen}
        title={_('Clear')}
        onClose={() => setConfirmClearOpen(false)}
        boxClassName='max-w-sm'
      >
        <div className='flex flex-col gap-4 p-4'>
          <p className='text-sm'>{_('Are you sure to clear all search history')}</p>
          <div className='flex justify-end gap-2'>
            <button
              type='button'
              className='btn btn-ghost btn-sm'
              onClick={() => setConfirmClearOpen(false)}
            >
              {_('Cancel')}
            </button>
            <button
              type='button'
              className='btn btn-error btn-sm'
              onClick={() => {
                setHistory(clearSearchHistory());
                setConfirmClearOpen(false);
              }}
            >
              {_('OK')}
            </button>
          </div>
        </div>
      </Dialog>
    </div>
  );
}

export default function SearchPage() {
  return (
    <Suspense
      fallback={
        <div className='flex min-h-dvh items-center justify-center'>
          <span className='loading loading-spinner loading-md' />
        </div>
      }
    >
      <SearchPageContent />
    </Suspense>
  );
}
