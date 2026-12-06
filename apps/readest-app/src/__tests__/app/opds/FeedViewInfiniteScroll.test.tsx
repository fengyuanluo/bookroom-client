// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { FeedView } from '@/app/opds/components/FeedView';
import { getNextPageHref, mergeOPDSFeedPage } from '@/app/opds/utils/opdsPagination';
import type { OPDSFeed, OPDSPublication } from '@/types/opds';

vi.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => (s: string) => s,
}));

vi.mock('@/components/Dialog', () => ({
  default: ({ children, isOpen }: { children: React.ReactNode; isOpen: boolean }) =>
    isOpen ? <div role='dialog'>{children}</div> : null,
}));

vi.mock('@/components/CachedImage', () => ({
  CachedImage: () => <div data-testid='cached-image' />,
}));

const virtuosoHooks = vi.hoisted(() => ({
  triggerEndReached: [] as Array<(index: number) => void>,
}));

vi.mock('react-virtuoso', async () => {
  const React = await import('react');
  const renderVirtuoso = (
    {
      totalCount,
      itemContent,
      endReached,
      components,
      context,
    }: {
      totalCount: number;
      itemContent: (index: number) => React.ReactNode;
      endReached?: (index: number) => void;
      components?: { Footer?: React.ComponentType<{ context?: unknown }> };
      context?: unknown;
    },
    _ref: React.Ref<unknown>,
  ) => {
    if (endReached) {
      virtuosoHooks.triggerEndReached.push(endReached);
    }
    const Footer = components?.Footer;
    return (
      <div>
        {Array.from({ length: totalCount }, (_, index) => (
          <div key={index}>{itemContent(index)}</div>
        ))}
        {Footer ? <Footer context={context} /> : null}
      </div>
    );
  };
  return {
    Virtuoso: React.forwardRef(renderVirtuoso),
    VirtuosoGrid: React.forwardRef(renderVirtuoso),
  };
});

const makePub = (id: string, title: string, href?: string): OPDSPublication => ({
  metadata: { id, title },
  links: href
    ? [{ rel: 'http://opds-spec.org/acquisition', href, type: 'application/epub+zip' }]
    : [],
  images: [],
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  virtuosoHooks.triggerEndReached.length = 0;
});

describe('FeedView infinite scroll & OPDS pagination helpers', () => {
  it('triggers onLoadMore via VirtuosoGrid endReached and Virtuoso list endReached', () => {
    const onLoadMore = vi.fn();
    const feed: OPDSFeed = {
      metadata: { title: 'Catalog' },
      links: [{ rel: 'next', href: '/books?page=2' }],
      publications: [makePub('urn:1', 'Book One')],
    };

    const { rerender } = render(
      <FeedView
        feed={feed}
        baseURL='https://opds.example.com/books?page=1'
        resolveURL={(href, base) => new URL(href, base).toString()}
        onNavigate={vi.fn()}
        onPublicationSelect={vi.fn()}
        onGenerateCachedImageUrl={vi.fn(async (url: string) => url)}
        isOPDSCatalog={() => true}
        onLoadMore={onLoadMore}
        hasMore
      />,
    );

    expect(virtuosoHooks.triggerEndReached.length).toBeGreaterThan(0);
    virtuosoHooks.triggerEndReached[virtuosoHooks.triggerEndReached.length - 1]!(0);
    expect(onLoadMore).toHaveBeenCalledTimes(1);

    // List view also wires Virtuoso endReached and renders loading spinner & error retry footer.
    rerender(
      <FeedView
        feed={feed}
        baseURL='https://opds.example.com/books?page=1'
        resolveURL={(href, base) => new URL(href, base).toString()}
        onNavigate={vi.fn()}
        onPublicationSelect={vi.fn()}
        onGenerateCachedImageUrl={vi.fn(async (url: string) => url)}
        isOPDSCatalog={() => true}
        listView
        onLoadMore={onLoadMore}
        hasMore
        loadingMore
      />,
    );
    expect(screen.getByText('Loading more…')).toBeTruthy();

    rerender(
      <FeedView
        feed={feed}
        baseURL='https://opds.example.com/books?page=1'
        resolveURL={(href, base) => new URL(href, base).toString()}
        onNavigate={vi.fn()}
        onPublicationSelect={vi.fn()}
        onGenerateCachedImageUrl={vi.fn(async (url: string) => url)}
        isOPDSCatalog={() => true}
        listView
        onLoadMore={onLoadMore}
        hasMore
        loadMoreError='Gateway timeout'
      />,
    );
    expect(screen.getByText('Gateway timeout')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onLoadMore).toHaveBeenCalledTimes(2);
  });

  it('triggers onLoadMore via IntersectionObserver for non-virtualized multi-group feeds', () => {
    const callbacks: IntersectionObserverCallback[] = [];
    class MockIntersectionObserver {
      constructor(cb: IntersectionObserverCallback) {
        callbacks.push(cb);
      }
      observe() {}
      disconnect() {}
      unobserve() {}
      takeRecords() {
        return [];
      }
    }
    vi.stubGlobal('IntersectionObserver', MockIntersectionObserver);

    const onLoadMore = vi.fn();
    const multiGroupFeed: OPDSFeed = {
      metadata: { title: 'Groups' },
      links: [{ rel: 'next', href: '/groups?page=2' }],
      groups: [
        { metadata: { title: 'New' }, links: [], publications: [makePub('g1', 'New 1')] },
        { metadata: { title: 'Top' }, links: [], publications: [makePub('g2', 'Top 1')] },
      ],
    };

    render(
      <FeedView
        feed={multiGroupFeed}
        baseURL='https://opds.example.com/groups?page=1'
        resolveURL={(href, base) => new URL(href, base).toString()}
        onNavigate={vi.fn()}
        onPublicationSelect={vi.fn()}
        onGenerateCachedImageUrl={vi.fn(async (url: string) => url)}
        isOPDSCatalog={() => true}
        onLoadMore={onLoadMore}
        hasMore
      />,
    );

    expect(callbacks.length).toBeGreaterThan(0);
    callbacks[0]!(
      [{ isIntersecting: true } as IntersectionObserverEntry],
      {} as IntersectionObserver,
    );
    expect(onLoadMore).toHaveBeenCalledTimes(1);
  });

  it('merges next-page feeds with deduplication by metadata.id and href, and blocks cyclic rel=next loops', () => {
    const page1: OPDSFeed = {
      metadata: { title: 'Feed' },
      links: [
        { rel: 'self', href: '/opds?page=1' },
        { rel: 'next', href: '/opds?page=2' },
      ],
      publications: [
        makePub('urn:1', 'Book 1', '/dl/1.epub'),
        {
          metadata: { title: 'Href Only Book' },
          links: [{ rel: 'http://opds-spec.org/acquisition', href: './dl/href-book.epub' }],
          images: [],
        },
      ],
    };

    const page2: OPDSFeed = {
      metadata: { title: 'Feed' },
      links: [{ rel: 'next', href: 'https://opds.example.com/opds?page=3' }],
      publications: [
        makePub('urn:1', 'Book 1 Duplicate', '/dl/1.epub'),
        {
          metadata: { title: 'Href Only Duplicate' },
          links: [{ rel: 'http://opds-spec.org/acquisition', href: './dl/href-book.epub' }],
          images: [],
        },
        makePub('urn:2', 'Book 2', './dl/2.epub'),
      ],
    };

    const visited = new Set<string>([
      'https://opds.example.com/opds?page=1',
      'https://opds.example.com/opds?page=2',
    ]);

    const res2 = mergeOPDSFeedPage(
      page1,
      'https://opds.example.com/opds?page=1',
      page2,
      'https://opds.example.com/opds?page=2',
      visited,
    );

    expect(res2.appendedCount).toBe(1);
    expect(res2.feed.publications?.map((p) => p.metadata.title)).toEqual([
      'Book 1',
      'Href Only Book',
      'Book 2',
    ]);
    expect(res2.feed.publications?.[2]?.links[0]?.href).toBe('https://opds.example.com/dl/2.epub');
    expect(getNextPageHref(res2.feed)).toBe('https://opds.example.com/opds?page=3');

    // Cyclic page 3 pointing back to already-visited page 1 must strip rel="next" to prevent infinite loops.
    visited.add('https://opds.example.com/opds?page=3');
    const cyclicPage3: OPDSFeed = {
      metadata: { title: 'Feed' },
      links: [{ rel: 'next', href: '/opds?page=1' }],
      publications: [makePub('urn:3', 'Book 3', '/dl/3.epub')],
    };
    const res3 = mergeOPDSFeedPage(
      res2.feed,
      'https://opds.example.com/opds?page=1',
      cyclicPage3,
      'https://opds.example.com/opds?page=3',
      visited,
    );
    expect(res3.appendedCount).toBe(1);
    expect(res3.feed.publications).toHaveLength(4);
    expect(getNextPageHref(res3.feed)).toBeUndefined();
  });

  it('renders a manual "Load more" button when canLoadMore and auto-fills short VirtuosoGrid/Virtuoso viewports (CLI-P1-17)', () => {
    const onLoadMore = vi.fn();
    const feed: OPDSFeed = {
      metadata: { title: 'Catalog' },
      links: [{ rel: 'next', href: '/books?page=2' }],
      publications: [makePub('urn:1', 'Book One')],
    };

    const originalClientHeight = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      'clientHeight',
    );
    const originalScrollHeight = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      'scrollHeight',
    );
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      get: () => 600,
    });
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      get: () => 200,
    });

    try {
      const { rerender } = render(
        <FeedView
          feed={feed}
          baseURL='https://opds.example.com/books?page=1'
          resolveURL={(href, base) => new URL(href, base).toString()}
          onNavigate={vi.fn()}
          onPublicationSelect={vi.fn()}
          onGenerateCachedImageUrl={vi.fn(async (url: string) => url)}
          isOPDSCatalog={() => true}
          onLoadMore={onLoadMore}
          hasMore
        />,
      );

      // Viewport-fill auto-triggered loadMore once, and manual "Load more" button is visible.
      expect(onLoadMore).toHaveBeenCalledTimes(1);
      fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
      expect(onLoadMore).toHaveBeenCalledTimes(2);

      // List view also renders "Load more" and auto-fills short containers.
      rerender(
        <FeedView
          feed={feed}
          baseURL='https://opds.example.com/books?page=1'
          resolveURL={(href, base) => new URL(href, base).toString()}
          onNavigate={vi.fn()}
          onPublicationSelect={vi.fn()}
          onGenerateCachedImageUrl={vi.fn(async (url: string) => url)}
          isOPDSCatalog={() => true}
          listView
          onLoadMore={onLoadMore}
          hasMore
        />,
      );
      expect(onLoadMore).toHaveBeenCalledTimes(3);
      expect(screen.getByRole('button', { name: 'Load more' })).toBeTruthy();
    } finally {
      if (originalClientHeight) {
        Object.defineProperty(HTMLElement.prototype, 'clientHeight', originalClientHeight);
      } else {
        delete (HTMLElement.prototype as { clientHeight?: unknown }).clientHeight;
      }
      if (originalScrollHeight) {
        Object.defineProperty(HTMLElement.prototype, 'scrollHeight', originalScrollHeight);
      } else {
        delete (HTMLElement.prototype as { scrollHeight?: unknown }).scrollHeight;
      }
    }
  });

  it('locks useCarousel across pagination and renders mixed publications + groups without flex-1 collapse (CLI-P2-22)', () => {
    const page1: OPDSFeed = {
      metadata: { title: 'Catalog' },
      links: [{ rel: 'next', href: '/books?page=2' }],
      publications: [makePub('urn:p1', 'Top Pick')],
      groups: [{ metadata: { title: 'Group A' }, links: [], publications: [makePub('g1', 'GA')] }],
    };

    const { container, rerender } = render(
      <FeedView
        feed={page1}
        baseURL='https://opds.example.com/books'
        scrollKey='https://opds.example.com/books'
        resolveURL={(href, base) => new URL(href, base).toString()}
        onNavigate={vi.fn()}
        onPublicationSelect={vi.fn()}
        onGenerateCachedImageUrl={vi.fn(async (url: string) => url)}
        isOPDSCatalog={() => true}
        onLoadMore={vi.fn()}
        hasMore
      />,
    );

    expect(screen.queryByTestId('group-carousel')).toBeNull();
    const pubSection = container.querySelector('.opds-publications');
    expect(pubSection?.className).not.toContain('flex-1');
    expect(screen.getByText('Top Pick')).toBeTruthy();

    // Appending a 2nd group during pagination must NOT flip layout into horizontal carousels.
    const page2: OPDSFeed = {
      ...page1,
      groups: [
        ...page1.groups!,
        { metadata: { title: 'Group B' }, links: [], publications: [makePub('g2', 'GB')] },
      ],
    };
    rerender(
      <FeedView
        feed={page2}
        baseURL='https://opds.example.com/books'
        scrollKey='https://opds.example.com/books'
        resolveURL={(href, base) => new URL(href, base).toString()}
        onNavigate={vi.fn()}
        onPublicationSelect={vi.fn()}
        onGenerateCachedImageUrl={vi.fn(async (url: string) => url)}
        isOPDSCatalog={() => true}
        onLoadMore={vi.fn()}
        hasMore={false}
      />,
    );

    expect(screen.queryByTestId('group-carousel')).toBeNull();
    expect(screen.getByText('GB')).toBeTruthy();
  });
});
