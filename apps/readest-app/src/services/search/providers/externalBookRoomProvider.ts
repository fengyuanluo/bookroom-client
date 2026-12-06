import { getExternalBookSources, listExternalBooks } from '@/services/bookroom/externalClient';
import type { SearchSource } from '@/types/searchSource';
import type { SearchProviderPage, SearchSourceProvider } from '@/services/search/types';

const EXTERNAL_SEARCH_PAGE_SIZE = 40;

export function createExternalBookRoomProvider(source: SearchSource): SearchSourceProvider {
  return {
    id: source.id,
    name: source.name,
    isPrimary: false,
    source,
    async search(query, opts) {
      const page = await listExternalBooks(source, {
        q: query,
        cursor: opts.cursor,
        limit: opts.pageSize ?? EXTERNAL_SEARCH_PAGE_SIZE,
        signal: opts.signal,
      });
      const result: SearchProviderPage = {
        items: page.items ?? [],
        total: page.total ?? page.items?.length ?? 0,
        truncated: Boolean(page.nextCursor),
        nextCursor: page.nextCursor,
      };
      opts.onPage?.(result);
      return result;
    },
    async fetchBookSources(bookId, signal) {
      return getExternalBookSources(source, bookId, signal);
    },
  };
}
