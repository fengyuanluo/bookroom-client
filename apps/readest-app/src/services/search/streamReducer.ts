import {
  isSupportedServerFormat,
  PRIMARY_SOURCE_ID,
  serverBookToBook,
  type ServerBook,
} from '@/services/bookroom/api';
import type { Book } from '@/types/book';
import { rankWorksByRelevance } from './relevance';
import type {
  AggregatedSearchWork,
  ProviderStatusEntry,
  SearchCandidate,
  SearchServerBook,
  SearchSourceProvider,
  SearchStreamProgress,
  SearchStreamWarning,
} from './types';
import {
  buildCandidateBookSnapshot,
  mergeCandidatesIntoWorks,
  resolveServerBookWorkKey,
  serverBookToCandidates,
  type RawCandidateGroupItem,
} from './workGrouping';

export type ServerBookSearchStatus = 'idle' | 'loading' | 'ready' | 'fallback';

export interface SearchStreamState {
  epoch: number;
  query: string;
  precision: boolean;
  status: ServerBookSearchStatus;
  works: AggregatedSearchWork[];
  synthByKey: Map<string, Book>;
  providerStatuses: ProviderStatusEntry[];
  warnings: SearchStreamWarning[];
  total: number;
  truncated: boolean;
}

const EMPTY_SYNTH = new Map<string, Book>();

export const IDLE_STREAM_STATE: SearchStreamState = {
  epoch: 0,
  query: '',
  precision: true,
  status: 'idle',
  works: [],
  synthByKey: EMPTY_SYNTH,
  providerStatuses: [],
  warnings: [],
  total: 0,
  truncated: false,
};

export type SearchStreamAction =
  | { type: 'RESET' }
  | {
      type: 'PREPARE_LOADING';
      epoch: number;
      query: string;
      precision: boolean;
      providerStatuses: ProviderStatusEntry[];
    }
  | {
      type: 'START_SEARCH';
      epoch: number;
      query: string;
      precision: boolean;
      providerStatuses: ProviderStatusEntry[];
    }
  | {
      type: 'FLUSH_BATCH';
      epoch: number;
      groupedItems: RawCandidateGroupItem[];
      synthEntries: Array<[string, Book]>;
    }
  | {
      type: 'FLUSH_RANKED_WORKS';
      epoch: number;
      works: AggregatedSearchWork[];
      synthEntries: Array<[string, Book]>;
    }
  | {
      type: 'PROVIDER_STATUS';
      epoch: number;
      sourceId: string;
      patch: Partial<ProviderStatusEntry>;
    }
  | {
      type: 'PROVIDER_WARNING';
      epoch: number;
      warning: SearchStreamWarning;
    }
  | {
      type: 'LOAD_MORE_DONE';
      epoch: number;
      sourceId: string;
      addedCount: number;
      total?: number;
      nextCursor?: string;
      truncated: boolean;
    }
  | { type: 'STOP'; epoch: number };

export const isProviderActive = (s: ProviderStatusEntry): boolean =>
  s.status === 'pending' || s.status === 'streaming';

export const computeAggregateMeta = (statuses: readonly ProviderStatusEntry[]) => {
  let total = 0;
  let truncated = false;
  for (const s of statuses) {
    total += s.total ?? s.count;
    if (s.truncated || s.nextCursor) truncated = true;
  }
  return { total, truncated };
};

/**
 * Derive overall streaming progress directly from provider-reported `subSourcesDone`/`subSourcesTotal`
 * without fabricating `Math.max` fake completion on error or partial results (`CLI-SEARCH-013`).
 */
export const buildStreamProgress = (
  providerStatuses: readonly ProviderStatusEntry[],
  warnings: readonly SearchStreamWarning[],
): SearchStreamProgress => {
  let sourcesDone = 0;
  let sourcesTotal = 0;
  for (const ps of providerStatuses) {
    if (typeof ps.subSourcesTotal === 'number' && ps.subSourcesTotal > 0) {
      sourcesTotal += ps.subSourcesTotal;
      sourcesDone += Math.min(ps.subSourcesDone ?? 0, ps.subSourcesTotal);
    } else {
      sourcesTotal += 1;
      if (ps.status === 'done') {
        sourcesDone += 1;
      }
    }
  }
  return {
    active: providerStatuses.some(isProviderActive),
    sourcesDone,
    sourcesTotal,
    warnings: [...warnings],
  };
};

/**
 * Convert incoming provider `ServerBook` batches into `RawCandidateGroupItem[]` and
 * primary-server synthetic `Book` entries outside React's state updater.
 */
export function prepareIncomingServerItems(
  chunks: ReadonlyArray<{ provider: SearchSourceProvider; items: ServerBook[] }>,
  existingSynthByKey: ReadonlyMap<string, Book>,
  getLocalBookByHash: (hash: string) => Book | undefined,
): { groupedItems: RawCandidateGroupItem[]; synthEntries: Array<[string, Book]> } {
  const synthEntries: Array<[string, Book]> = [];
  const seenSynthKeys = new Set<string>();
  const groupedItems: RawCandidateGroupItem[] = [];

  for (const { provider, items } of chunks) {
    for (const rawItem of items) {
      const item = rawItem as SearchServerBook;
      const hasSupportedAlt =
        Array.isArray(item.alternates) &&
        item.alternates.some((alt) =>
          isSupportedServerFormat((alt.format ?? item.format ?? '').toUpperCase()),
        );
      if (!isSupportedServerFormat((item.format ?? '').toUpperCase()) && !hasSupportedAlt) {
        continue;
      }

      const localBook = provider.isPrimary ? getLocalBookByHash(item.hash) : undefined;
      const candidates = serverBookToCandidates(item, {
        topSourceId: provider.id,
        topSourceName: provider.name,
        isPrimary: provider.isPrimary,
        source: provider.source,
        localBook,
      });
      if (candidates.length === 0) continue;

      for (const candidate of candidates) {
        if (candidate.origin === 'primary_server' && candidate.serverBook) {
          const key = `${PRIMARY_SOURCE_ID}:${candidate.hash}`;
          if (!existingSynthByKey.has(key) && !seenSynthKeys.has(key)) {
            seenSynthKeys.add(key);
            synthEntries.push([key, serverBookToBook(candidate.serverBook)]);
          }
        }
      }

      const workKey = resolveServerBookWorkKey(item, provider.id);
      groupedItems.push({
        workKey,
        candidates,
        isbn: item.isbn,
        title: item.title,
        seriesIndex: item.seriesIndex,
      });
    }
  }

  return { groupedItems, synthEntries };
}

/**
 * Pure search stream reducer (`CLI-SEARCH-023` & `Product Decision 4`):
 * - Every incoming batch merges into works and immediately auto-reranks in real time
 *   with zero scroll-freeze or manual `pendingRerank` deferral.
 * - Executed outside React `setState(prev => ...)` updaters.
 */
export function searchStreamReducer(
  state: SearchStreamState,
  action: SearchStreamAction,
): SearchStreamState {
  switch (action.type) {
    case 'RESET':
      return IDLE_STREAM_STATE;

    case 'PREPARE_LOADING':
      return {
        ...state,
        epoch: action.epoch,
        query: action.query,
        precision: action.precision,
        status: 'loading',
        providerStatuses: action.providerStatuses,
      };

    case 'START_SEARCH':
      return {
        epoch: action.epoch,
        query: action.query,
        precision: action.precision,
        status: 'loading',
        works: [],
        synthByKey: new Map(),
        providerStatuses: action.providerStatuses,
        warnings: [],
        total: 0,
        truncated: false,
      };

    case 'FLUSH_BATCH': {
      if (action.epoch !== state.epoch || action.groupedItems.length === 0) {
        return state;
      }
      const nextSynth = new Map(state.synthByKey);
      for (const [key, book] of action.synthEntries) {
        if (!nextSynth.has(key)) {
          nextSynth.set(key, book);
        }
      }
      const mergedWorks = mergeCandidatesIntoWorks(
        state.works,
        action.groupedItems,
        (candidate: SearchCandidate) => {
          if (candidate.origin === 'primary_server') {
            const key = `${PRIMARY_SOURCE_ID}:${candidate.hash}`;
            return nextSynth.get(key) ?? buildCandidateBookSnapshot(candidate);
          }
          return buildCandidateBookSnapshot(candidate);
        },
      );
      const rankedWorks = rankWorksByRelevance(state.query, mergedWorks, {
        precision: state.precision,
      });
      return {
        ...state,
        works: rankedWorks,
        synthByKey: nextSynth,
      };
    }

    case 'FLUSH_RANKED_WORKS': {
      if (action.epoch !== state.epoch) {
        return state;
      }
      const nextSynth = new Map(state.synthByKey);
      for (const [key, book] of action.synthEntries) {
        if (!nextSynth.has(key)) {
          nextSynth.set(key, book);
        }
      }
      return {
        ...state,
        works: action.works,
        synthByKey: nextSynth,
      };
    }

    case 'PROVIDER_STATUS': {
      if (action.epoch !== state.epoch) return state;
      const { patch } = action;
      const nextStatuses = state.providerStatuses.map((s) => {
        if (s.sourceId !== action.sourceId) return s;
        const mergedSubSourcesDone =
          typeof patch.subSourcesDone === 'number'
            ? patch.status === 'streaming'
              ? patch.subSourcesDone
              : Math.max(s.subSourcesDone ?? 0, patch.subSourcesDone)
            : s.subSourcesDone;
        const resolvedTotal =
          typeof patch.total === 'number' && Number.isFinite(patch.total) ? patch.total : s.total;
        return {
          ...s,
          ...patch,
          total: resolvedTotal,
          subSourcesDone: mergedSubSourcesDone,
        };
      });

      const anyActive = nextStatuses.some(isProviderActive);
      const { total, truncated } = computeAggregateMeta(nextStatuses);
      let nextStatus: ServerBookSearchStatus = 'loading';
      let nextWorks = state.works;

      if (!anyActive) {
        const allFailed =
          nextStatuses.length > 0 && nextStatuses.every((s) => s.status === 'error');
        nextStatus = allFailed && state.works.length === 0 ? 'fallback' : 'ready';
        if (nextStatus === 'ready') {
          nextWorks = rankWorksByRelevance(state.query, state.works, {
            precision: state.precision,
          });
        }
      }

      return {
        ...state,
        status: nextStatus,
        works: nextWorks,
        providerStatuses: nextStatuses,
        total,
        truncated,
      };
    }

    case 'PROVIDER_WARNING': {
      if (action.epoch !== state.epoch) return state;
      const { warning } = action;
      const dup = state.warnings.some(
        (existing) =>
          existing.sourceId === warning.sourceId &&
          existing.provider === warning.provider &&
          existing.code === warning.code &&
          existing.message === warning.message,
      );
      if (dup) return state;
      return {
        ...state,
        warnings: [...state.warnings, warning],
      };
    }

    case 'LOAD_MORE_DONE': {
      if (action.epoch !== state.epoch) return state;
      const nextStatuses = state.providerStatuses.map((s) => {
        if (s.sourceId !== action.sourceId) return s;
        const nextCount = s.count + action.addedCount;
        const resolvedTotal =
          typeof action.total === 'number' && Number.isFinite(action.total)
            ? Math.max(s.total ?? 0, nextCount, action.total)
            : Math.max(s.total ?? 0, nextCount);
        return {
          ...s,
          count: nextCount,
          total: resolvedTotal,
          nextCursor: action.nextCursor,
          truncated: action.truncated,
        };
      });
      const { total, truncated } = computeAggregateMeta(nextStatuses);
      return {
        ...state,
        status: 'ready',
        providerStatuses: nextStatuses,
        total,
        truncated,
      };
    }

    case 'STOP': {
      if (action.epoch !== state.epoch) return state;
      const nextStatuses = state.providerStatuses.map((s) =>
        isProviderActive(s) ? { ...s, status: 'stopped' as const } : s,
      );
      return {
        ...state,
        status: 'ready',
        providerStatuses: nextStatuses,
      };
    }

    default:
      return state;
  }
}
