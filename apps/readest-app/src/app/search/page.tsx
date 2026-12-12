'use client';

// Mirrors 阅读Sigma (legado-E) `ui/book/search/SearchActivity.kt`, `HistoryKeyAdapter.kt`,
// `res/layout/activity_book_search.xml` and `menu/book_search.xml`
// (https://github.com/Luoyacheng/legado-E, GPL-3.0): search box in the toolbar, overflow menu
// (Precise search, Sources management, Multi-group / book source), local search history chips,
// and the shared SearchResults view (bookshelf matches + streamed remote results).

import React, { Suspense, useCallback, useEffect, useMemo, useState } from 'react';
import { MdSearch } from 'react-icons/md';
import { useSearchParams } from 'next/navigation';
import { RiCloseLine, RiDeleteBinLine } from 'react-icons/ri';
import Dialog from '@/components/Dialog';
import LegadoToolbar from '@/components/legado/LegadoToolbar';
import SearchResults from '@/components/legado/search/SearchResults';
import SearchScopeDialog from '@/components/legado/search/SearchScopeDialog';
import { describeSearchScope, usePrecisionSearch } from '@/components/legado/search/searchPrefs';
import { useCatalogSources } from '@/components/legado/search/useCatalogSources';
import MenuItem from '@/components/MenuItem';
import { useAppRouter } from '@/hooks/useAppRouter';
import { useTranslation } from '@/hooks/useTranslation';
import { useLibraryStore } from '@/store/libraryStore';
import type { Book } from '@/types/book';
import { navigateToReader } from '@/utils/nav';

const HISTORY_STORAGE_KEY = 'legado-search-history';
const MAX_HISTORY_ITEMS = 30;

export function loadSearchHistory(): string[] {
  try {
    const raw = localStorage.getItem(HISTORY_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((x): x is string => typeof x === 'string' && x.trim().length > 0);
  } catch {
    return [];
  }
}

export function saveSearchHistory(items: string[]): void {
  try {
    localStorage.setItem(HISTORY_STORAGE_KEY, JSON.stringify(items.slice(0, MAX_HISTORY_ITEMS)));
  } catch {
    /* best effort */
  }
}

export function addSearchHistoryEntry(prev: string[], term: string): string[] {
  const clean = term.trim();
  if (!clean) return prev;
  const next = [clean, ...prev.filter((x) => x !== clean)].slice(0, MAX_HISTORY_ITEMS);
  saveSearchHistory(next);
  return next;
}

export function removeSearchHistoryEntry(prev: string[], term: string): string[] {
  const next = prev.filter((x) => x !== term);
  saveSearchHistory(next);
  return next;
}

export function clearSearchHistory(): string[] {
  saveSearchHistory([]);
  return [];
}

function SearchPageContent() {
  const _ = useTranslation();
  const router = useAppRouter();
  const searchParams = useSearchParams();
  const initialKey = searchParams?.get('key') ?? '';
  const initialScope = searchParams?.get('scope') ?? '';

  const library = useLibraryStore((s) => s.library);
  const activeBooks = useMemo(() => library.filter((b) => !b.deletedAt), [library]);

  const [inputValue, setInputValue] = useState(initialKey);
  const [submittedQuery, setSubmittedQuery] = useState(initialKey.trim());
  const [immediateNonce, setImmediateNonce] = useState(initialKey.trim() ? 1 : 0);
  const [scope, setScope] = useState(initialScope);
  const [precision, setPrecision] = usePrecisionSearch();
  const [scopeDialogOpen, setScopeDialogOpen] = useState(false);
  const [history, setHistory] = useState<string[]>([]);
  const [confirmClearOpen, setConfirmClearOpen] = useState(false);

  const { sources } = useCatalogSources(Boolean(scope));
  const scopeLabel = scope ? describeSearchScope(scope, sources).name : '';

  useEffect(() => {
    setHistory(loadSearchHistory());
  }, []);

  useEffect(() => {
    setInputValue(initialKey);
    setSubmittedQuery(initialKey.trim());
    if (initialKey.trim()) {
      setImmediateNonce((n) => n + 1);
    }
  }, [initialKey]);

  useEffect(() => {
    setScope(initialScope);
  }, [initialScope]);

  const syncUrl = useCallback(
    (nextKey: string, nextScope: string) => {
      const params = new URLSearchParams();
      if (nextKey.trim()) params.set('key', nextKey.trim());
      if (nextScope) params.set('scope', nextScope);
      const qs = params.toString();
      router.replace(qs ? `/search?${qs}` : '/search');
    },
    [router],
  );

  const runSearch = useCallback(
    (term: string, nextScope = scope) => {
      const clean = term.trim();
      setInputValue(clean);
      setSubmittedQuery(clean);
      syncUrl(clean, nextScope);
      if (clean) {
        setHistory((prev) => addSearchHistoryEntry(prev, clean));
        setImmediateNonce((n) => n + 1);
      }
    },
    [scope, syncUrl],
  );

  const handleScopeChange = useCallback(
    (nextScope: string) => {
      setScope(nextScope);
      syncUrl(submittedQuery || inputValue, nextScope);
      if (submittedQuery) {
        setImmediateNonce((n) => n + 1);
      }
    },
    [submittedQuery, inputValue, syncUrl],
  );

  const handleOpenLocalBook = useCallback(
    (book: Book) => {
      navigateToReader(router, [book.hash]);
    },
    [router],
  );

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    runSearch(inputValue);
  };

  return (
    <div className='bg-base-100 text-base-content flex min-h-screen flex-col font-sans'>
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
              className='min-w-0 flex-1 bg-transparent text-sm outline-hidden'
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

      <main className='mx-auto flex w-full max-w-5xl flex-1 flex-col'>
        {scopeLabel && (
          <div className='border-base-200 flex items-center gap-2 border-b px-3 py-1.5 text-xs'>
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

        {!submittedQuery ? (
          <div className='flex flex-col gap-4 p-4'>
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
                      onClick={() => handleOpenLocalBook(b)}
                      className='btn btn-xs btn-ghost bg-base-200/70 max-w-48 truncate font-normal'
                    >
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
            onScopeChange={handleScopeChange}
            onPrecisionChange={setPrecision}
            onOpenLocalBook={handleOpenLocalBook}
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
        <div className='flex min-h-screen items-center justify-center'>
          <span className='loading loading-spinner loading-md' />
        </div>
      }
    >
      <SearchPageContent />
    </Suspense>
  );
}
