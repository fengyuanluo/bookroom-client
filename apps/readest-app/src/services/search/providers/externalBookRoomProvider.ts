import {
  getExternalBookSources,
  searchExternalBooksStream,
} from '@/services/bookroom/externalClient';
import { ExternalSourceError } from '@/services/bookroom/externalTransport';
import type { SearchSource } from '@/types/searchSource';
import type { SearchSourceProvider } from '@/services/search/types';

const EXTERNAL_SEARCH_PAGE_SIZE = 100;

export function createExternalBookRoomProvider(source: SearchSource): SearchSourceProvider {
  return {
    id: source.id,
    name: source.name,
    isPrimary: false,
    source,
    async search(query, opts) {
      let totalFromDone: number | undefined;
      let nextCursorFromDone: string | undefined;
      let streamError: ExternalSourceError | null = null;

      const selectedSubSources = source.selectedSubSources
        ?.map((s) => s.trim())
        .filter((s) => s.length > 0);
      const page = await searchExternalBooksStream(
        source,
        {
          q: query,
          sources:
            selectedSubSources && selectedSubSources.length > 0 ? selectedSubSources : undefined,
          cursor: opts.cursor,
          limit: opts.pageSize ?? EXTERNAL_SEARCH_PAGE_SIZE,
          precision: opts.precision,
          signal: opts.signal,
        },
        {
          onStart: (frame) => {
            opts.onStart?.({ sourcesTotal: frame.sourcesTotal });
          },
          onBatch: (frame) => {
            if (frame.sourcesDone !== undefined || frame.sourcesTotal !== undefined) {
              opts.onProgress?.({
                sourcesDone: frame.sourcesDone,
                sourcesTotal: frame.sourcesTotal,
              });
            }
            if (frame.items.length > 0) {
              opts.onPage?.({
                items: frame.items,
                total: undefined,
                truncated: false,
              });
            }
          },
          onProgress: (frame) => {
            opts.onProgress?.({
              sourcesDone: frame.sourcesDone,
              sourcesTotal: frame.sourcesTotal,
            });
          },
          onWarning: (frame) => {
            if (frame.sourcesDone !== undefined || frame.sourcesTotal !== undefined) {
              opts.onProgress?.({
                sourcesDone: frame.sourcesDone,
                sourcesTotal: frame.sourcesTotal,
              });
            }
            opts.onWarning?.({
              provider: frame.provider,
              providerName: frame.providerName,
              code: frame.code,
              message: frame.message,
              sourcesDone: frame.sourcesDone,
              sourcesTotal: frame.sourcesTotal,
            });
          },
          onDone: (frame) => {
            if (typeof frame.totalItems === 'number') {
              totalFromDone = frame.totalItems;
            }
            nextCursorFromDone = frame.nextCursor ?? undefined;
            if (frame.sourcesDone !== undefined || frame.sourcesTotal !== undefined) {
              opts.onProgress?.({
                sourcesDone: frame.sourcesDone,
                sourcesTotal: frame.sourcesTotal,
              });
            }
          },
          onError: (frame) => {
            streamError = new ExternalSourceError(
              frame.message || frame.code || 'Stream error',
              502,
            );
          },
        },
      );

      if (streamError) {
        throw streamError;
      }

      const nextCursor = nextCursorFromDone ?? page.nextCursor;
      const resolvedTotal =
        typeof totalFromDone === 'number'
          ? totalFromDone
          : typeof page.total === 'number'
            ? page.total
            : undefined;
      return {
        items: page.items ?? [],
        total: resolvedTotal,
        truncated: Boolean(nextCursor),
        nextCursor,
      };
    },
    async fetchBookSources(bookId, signal) {
      return getExternalBookSources(source, bookId, signal);
    },
  };
}
