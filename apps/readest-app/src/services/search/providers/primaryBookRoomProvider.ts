import {
  PRIMARY_SOURCE_ID,
  searchLibraryBooks,
  type ServerBookPage,
} from '@/services/bookroom/api';
import type { SearchProviderPage, SearchSourceProvider } from '@/services/search/types';

export function createPrimaryBookRoomProvider(name = 'BookRoom'): SearchSourceProvider {
  return {
    id: PRIMARY_SOURCE_ID,
    name,
    isPrimary: true,
    async search(query, opts) {
      const result = await searchLibraryBooks(query, {
        signal: opts.signal,
        cursor: opts.cursor,
        pageSize: opts.pageSize,
        maxResults: opts.maxResults,
        precision: opts.precision,
        onPage: opts.onPage
          ? (page: ServerBookPage) => {
              opts.onPage!({
                items: page.items,
                total: page.total,
                truncated: Boolean(page.nextCursor),
                nextCursor: page.nextCursor,
              });
            }
          : undefined,
      });
      if (!result) return null;
      return {
        items: result.items,
        total: result.total,
        truncated: result.truncated,
        nextCursor: result.nextCursor,
      } satisfies SearchProviderPage;
    },
  };
}
