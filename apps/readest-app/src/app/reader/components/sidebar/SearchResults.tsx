import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Virtuoso, VirtuosoHandle } from 'react-virtuoso';
import { BookSearchMatch, BookSearchResult, SearchExcerpt } from '@/types/book';
import { FoliateView } from '@/types/view';
import { useReaderStore } from '@/store/readerStore';
import { useBookProgress } from '@/store/readerProgressStore';
import { useSidebarStore } from '@/store/sidebarStore';
import { useTranslation } from '@/hooks/useTranslation';
import { findNearestCfi } from '@/utils/cfi';
import { loadShortcuts } from '@/helpers/shortcuts';
import { matchesShortcut } from '@/utils/shortcutKeys';
import useScrollToItem from '../../hooks/useScrollToItem';
import clsx from 'clsx';

interface SearchResultItemProps {
  bookKey: string;
  cfi: string;
  excerpt: SearchExcerpt;
  isNearest?: boolean;
  isOnScreen?: boolean;
  onSelectResult: (cfi: string) => void;
}

// The excerpt stores ~50 chars of context per side, but the sidebar row clamps
// to three lines — clip the displayed lead-in so the match itself can never be
// pushed past the clamp.
const PRE_DISPLAY_LIMIT = 20;
const clipPre = (pre: string) => {
  const points = Array.from(pre);
  return points.length > PRE_DISPLAY_LIMIT ? `…${points.slice(-PRE_DISPLAY_LIMIT).join('')}` : pre;
};

// On a paginated multi-column page straddling a chapter boundary, foliate's
// relocate range only covers the primary section's document, so results in the
// adjacent visible section fall outside the location range (see #getVisibleRange
// in foliate-js/paginator.js). The body-text mark still shows — it lives in the
// DOM — but the location-based `isCurrent` check misses it. Complement it with a
// direct on-screen check for results in non-primary sections. `cfiSections`
// gives each result's section when the results are grouped by chapter, so only
// results in an on-screen section are resolved: resolving an EPUB CFI walks the
// package document, and this runs again after every chapter of a search (#7584).
export const getVisibleCfiSet = (
  view: FoliateView,
  cfis: string[],
  container: DOMRect,
  cfiSections?: Map<string, number>,
): Set<string> => {
  const renderer = view.renderer;
  const contents = renderer.getContents();
  if (contents.length <= 1) return new Set<string>();
  const primaryIndex = renderer.primaryIndex;

  const onScreenSections = new Set<number>();
  for (const content of contents) {
    if (content.index == null || content.index === primaryIndex) continue;
    const frame = content.doc?.defaultView?.frameElement?.getBoundingClientRect();
    if (!frame) continue;
    if (frame.right > container.left && frame.left < container.right) {
      onScreenSections.add(content.index);
    }
  }
  if (onScreenSections.size === 0) return new Set<string>();

  const visible = new Set<string>();
  for (const cfi of cfis) {
    const section = cfiSections?.get(cfi);
    if (section != null && !onScreenSections.has(section)) continue;
    try {
      const { index, anchor } = view.resolveCFI(cfi);
      if (!onScreenSections.has(index)) continue;
      const doc = contents.find((c) => c.index === index)?.doc;
      if (!doc) continue;
      const resolved = anchor(doc);
      if (typeof resolved === 'number') continue;
      const frame = doc.defaultView?.frameElement?.getBoundingClientRect();
      if (!frame) continue;
      const rect = resolved.getBoundingClientRect();
      const left = rect.left + frame.left;
      const right = rect.right + frame.left;
      const top = rect.top + frame.top;
      const bottom = rect.bottom + frame.top;
      if (
        right > container.left &&
        left < container.right &&
        bottom > container.top &&
        top < container.bottom
      ) {
        visible.add(cfi);
      }
    } catch {
      // malformed or unresolvable CFI — treat as not visible
    }
  }
  return visible;
};

// nearby-words excerpts emphasize each matched word; other modes bold the single match span.
const ExcerptBody: React.FC<{ excerpt: SearchExcerpt }> = ({ excerpt }) => {
  if (excerpt.segments) {
    return (
      <>
        <span>{clipPre(excerpt.pre)}</span>
        {excerpt.segments.map((seg, i) =>
          seg.emphasized ? (
            <span key={i} className='search-term-highlight'>
              {seg.text}
            </span>
          ) : (
            <span key={i}>{seg.text}</span>
          ),
        )}
        <span>{excerpt.post}</span>
      </>
    );
  }
  return (
    <>
      <span>{clipPre(excerpt.pre)}</span>
      <span className='search-term-highlight'>{excerpt.match}</span>
      <span>{excerpt.post}</span>
    </>
  );
};

const SearchResultItem: React.FC<SearchResultItemProps> = ({
  bookKey,
  cfi,
  excerpt,
  isNearest,
  isOnScreen,
  onSelectResult,
}) => {
  const getProgress = useReaderStore((s) => s.getProgress);
  const progress = getProgress(bookKey)!;
  const { isCurrent, viewRef } = useScrollToItem(cfi, progress, isNearest);

  return (
    <li
      // eslint-disable-next-line jsx-a11y/no-noninteractive-element-to-interactive-role
      role='button'
      ref={viewRef}
      className={clsx(
        'my-2 list-none cursor-pointer rounded-lg p-2 text-sm',
        isCurrent || isOnScreen
          ? 'bg-base-300 hover:bg-gray-300/70'
          : 'hover:bg-base-300 bg-base-100',
      )}
      tabIndex={0}
      onClick={() => onSelectResult(cfi)}
      onKeyDown={(e) => {
        // Search in Book (Ctrl/Cmd+F) still reaches the reader so the search
        // field selects its term.
        if (matchesShortcut(e, loadShortcuts().onShowSearchBar.keys)) return;
        if (e.key === 'Enter' || e.key === ' ') {
          onSelectResult(cfi);
        } else {
          e.stopPropagation();
        }
      }}
    >
      <div className='line-clamp-3'>
        <ExcerptBody excerpt={excerpt} />
      </div>
    </li>
  );
};

interface ChapterHeaderRowProps {
  label: string;
  matchCount: number;
  isExpanded: boolean;
  onToggle: () => void;
}

const ChapterHeaderRow: React.FC<ChapterHeaderRowProps> = ({
  label,
  matchCount,
  isExpanded,
  onToggle,
}) => (
  <h3 className='not-eink:bg-base-200 eink:bg-base-100 sticky top-0 z-10 font-normal'>
    <button
      type='button'
      className='not-eink:hover:bg-base-300 focus-visible:ring-base-content/15 flex w-full select-none items-center justify-between rounded-sm px-1 py-1 text-start focus-visible:outline-hidden focus-visible:ring-2'
      onClick={onToggle}
      aria-expanded={isExpanded}
    >
      <span className='flex min-w-0 items-center gap-1.5'>
        <svg
          viewBox='0 0 8 10'
          width='8'
          height='10'
          className={clsx(
            'text-base-content not-eink:transition-transform shrink-0',
            isExpanded ? 'rotate-90' : 'rotate-0',
          )}
          style={{ transformOrigin: 'center' }}
          fill='currentColor'
          aria-hidden='true'
          focusable='false'
        >
          <polygon points='0 0, 8 5, 0 10' />
        </svg>
        <span className='truncate'>{label}</span>
      </span>
      <span className='text-base-content/60 ms-2 shrink-0 whitespace-nowrap text-xs'>
        {matchCount}
      </span>
    </button>
  </h3>
);

type FlatSearchRow =
  | {
      kind: 'chapter-header';
      key: string;
      sectionKey: string;
      label: string;
      matchCount: number;
      isExpanded: boolean;
    }
  | {
      kind: 'match';
      key: string;
      cfi: string;
      excerpt: SearchExcerpt;
    };

interface SearchResultsVirtuosoContext {
  footerText: string | null;
}

const SearchResultsFooter: React.FC<{ context?: SearchResultsVirtuosoContext }> = ({ context }) => {
  if (!context?.footerText) return null;
  return (
    <div className='text-base-content/60 px-2 py-2 text-center text-xs'>{context.footerText}</div>
  );
};

const VIRTUOSO_COMPONENTS = {
  Footer: SearchResultsFooter,
};

interface SearchResultsProps {
  bookKey: string;
  results: BookSearchResult[] | BookSearchMatch[];
  onSelectResult: (cfi: string) => void;
}

const SearchResults: React.FC<SearchResultsProps> = ({ bookKey, results, onSelectResult }) => {
  const _ = useTranslation();
  const getView = useReaderStore((s) => s.getView);
  const { getSearchNavState } = useSidebarStore();
  // Reactive subscription: the highlight must track page turns even when the
  // sidebar store is quiet (a page with no search hits never bumps
  // searchResultIndex). See readerProgressStore for why this is a dedicated
  // store instead of readerStore.
  const progress = useBookProgress(bookKey);
  const { searchProgress, searchError } = getSearchNavState(bookKey);
  const [collapsedSections, setCollapsedSections] = useState<Set<string>>(() => new Set());
  const virtuosoRef = useRef<VirtuosoHandle>(null);
  const prevNearestCfiRef = useRef<string | null>(null);

  // Starting a search resets progress to 0 while the previous results stay
  // mounted until the first new hit arrives. Sections are keyed by index+label,
  // so a reused key would otherwise come back collapsed for results the reader
  // has never seen.
  useEffect(() => {
    if (searchProgress === 0) setCollapsedSections(new Set());
  }, [searchProgress]);

  const toggleSection = useCallback((sectionKey: string) => {
    setCollapsedSections((prev) => {
      const next = new Set(prev);
      if (!next.delete(sectionKey)) next.add(sectionKey);
      return next;
    });
  }, []);

  const { allCfis, cfiSections } = useMemo(() => {
    const cfis: string[] = [];
    const sections = new Map<string, number>();
    for (const result of results) {
      if ('subitems' in result) {
        for (const item of result.subitems) {
          cfis.push(item.cfi);
          if (result.index != null) sections.set(item.cfi, result.index);
        }
      } else {
        cfis.push(result.cfi);
      }
    }
    return { allCfis: cfis, cfiSections: sections };
  }, [results]);

  const nearestCfi = useMemo(() => {
    return findNearestCfi(allCfis, progress?.location);
  }, [progress?.location, allCfis]);

  // Cfis that are on screen but outside the reported location range (the
  // non-primary section of a page straddling a chapter boundary). Recomputes
  // when the reading position moves; the renderer geometry is authoritative.
  const visibleCfiSet = useMemo(() => {
    if (!allCfis.length) return new Set<string>();
    const view = getView?.(bookKey);
    if (!view?.renderer) return new Set<string>();
    const containerRect = view.getBoundingClientRect();
    if (containerRect.width === 0 && containerRect.height === 0) return new Set<string>();
    return getVisibleCfiSet(view, allCfis, containerRect, cfiSections);
  }, [allCfis, cfiSections, progress, getView, bookKey]);

  const totalMatches = useMemo(
    () =>
      results.reduce((sum, result) => sum + ('subitems' in result ? result.subitems.length : 1), 0),
    [results],
  );

  const flatRows = useMemo<FlatSearchRow[]>(() => {
    const rows: FlatSearchRow[] = [];
    for (let index = 0; index < results.length; index++) {
      const result = results[index]!;
      if ('subitems' in result) {
        const sectionKey = `${index}-${result.label}`;
        const isExpanded = !collapsedSections.has(sectionKey);
        rows.push({
          kind: 'chapter-header',
          key: `chapter-${sectionKey}`,
          sectionKey,
          label: result.label,
          matchCount: result.subitems.length,
          isExpanded,
        });
        if (isExpanded) {
          for (let subIndex = 0; subIndex < result.subitems.length; subIndex++) {
            const item = result.subitems[subIndex]!;
            rows.push({
              kind: 'match',
              key: `${sectionKey}-${subIndex}-${item.cfi}`,
              cfi: item.cfi,
              excerpt: item.excerpt,
            });
          }
        }
      } else {
        rows.push({
          kind: 'match',
          key: `${index}-${result.cfi}`,
          cfi: result.cfi,
          excerpt: result.excerpt,
        });
      }
    }
    return rows;
  }, [results, collapsedSections]);

  useEffect(() => {
    if (!nearestCfi || nearestCfi === prevNearestCfiRef.current) return;
    prevNearestCfiRef.current = nearestCfi;
    const idx = flatRows.findIndex((row) => row.kind === 'match' && row.cfi === nearestCfi);
    if (idx >= 0) {
      virtuosoRef.current?.scrollToIndex?.({ index: idx, align: 'center' });
    }
  }, [nearestCfi, flatRows]);

  const virtuosoContext = useMemo<SearchResultsVirtuosoContext>(
    () => ({
      footerText: searchProgress >= 1 ? _('{{count}} results', { count: totalMatches }) : null,
    }),
    [searchProgress, totalMatches, _],
  );

  const renderRow = useCallback(
    (index: number) => {
      const row = flatRows[index];
      if (!row) return null;
      if (row.kind === 'chapter-header') {
        return (
          <div className='px-2'>
            <ChapterHeaderRow
              label={row.label}
              matchCount={row.matchCount}
              isExpanded={row.isExpanded}
              onToggle={() => toggleSection(row.sectionKey)}
            />
          </div>
        );
      }
      return (
        <ul className='px-2'>
          <SearchResultItem
            bookKey={bookKey}
            cfi={row.cfi}
            excerpt={row.excerpt}
            isNearest={row.cfi === nearestCfi}
            isOnScreen={visibleCfiSet.has(row.cfi)}
            onSelectResult={onSelectResult}
          />
        </ul>
      );
    },
    [flatRows, bookKey, nearestCfi, visibleCfiSet, onSelectResult, toggleSection],
  );

  // The error itself is surfaced in the search bar; once the search has finished
  // with no hits, say so instead of leaving a blank panel.
  if (results.length === 0) {
    if (searchError || searchProgress < 1) return null;
    return (
      <div className='search-results text-base-content/60 p-4 text-center text-sm'>
        {_('No results found')}
      </div>
    );
  }

  return (
    <div className='search-results min-h-0 flex-1 px-2 font-sans text-sm font-light'>
      <Virtuoso
        ref={virtuosoRef}
        className='h-full'
        style={{ height: '100%' }}
        totalCount={flatRows.length}
        increaseViewportBy={400}
        context={virtuosoContext}
        components={VIRTUOSO_COMPONENTS}
        computeItemKey={(index) => flatRows[index]?.key ?? index}
        itemContent={renderRow}
      />
    </div>
  );
};

export default SearchResults;
