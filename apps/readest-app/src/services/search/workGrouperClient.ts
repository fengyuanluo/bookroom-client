import { PRIMARY_SOURCE_ID } from '@/services/bookroom/api';
import { rankWorksByRelevance } from '@/services/search/relevance';
import type { AggregatedSearchWork, SearchCandidate } from '@/services/search/types';
import {
  buildCandidateBookSnapshot,
  IncrementalWorkGrouper,
  rehydrateAggregatedWork,
  type RawCandidateGroupItem,
} from '@/services/search/workGrouping';
import type { Book } from '@/types/book';
import type {
  WorkGroupingWorkerRequest,
  WorkGroupingWorkerResponse,
} from '@/workers/work-grouping.worker';

export interface WorkGrouperResult {
  works: AggregatedSearchWork[];
  synthEntries: Array<[string, Book]>;
}

export interface WorkGrouperClient {
  readonly isWorkerActive: boolean;
  reset: (epoch: number, query: string, precision: boolean) => void;
  appendBatch: (
    epoch: number,
    groupedItems: RawCandidateGroupItem[],
    synthEntries: Array<[string, Book]>,
    opts: { frozenWorkKeys?: ReadonlySet<string>; preserveOrder?: boolean },
    onComplete: (result: WorkGrouperResult) => void,
  ) => void;
  rerank: (
    epoch: number,
    query: string,
    precision: boolean,
    onComplete: (works: AggregatedSearchWork[]) => void,
  ) => void;
  runWhenIdle: (epoch: number, fn: () => void) => void;
  dispose: () => void;
}

/**
 * Off-main-thread work grouper + relevance ranker backed by a reusable Web Worker.
 * Transparently falls back to an in-process stateful `IncrementalWorkGrouper`
 * (still O(k) per batch) in environments without `Worker` (SSR, happy-dom tests).
 */
export function createWorkGrouperClient(): WorkGrouperClient {
  let worker: Worker | null = null;
  let workerFailed = typeof Worker === 'undefined';
  let reqSeq = 0;

  let currentEpoch = -1;
  let currentQuery = '';
  let currentPrecision = true;
  let localSynthByKey = new Map<string, Book>();
  let localGrouper = new IncrementalWorkGrouper();
  let localOrderedKeys: string[] = [];

  const orderPreservingAppend = (merged: AggregatedSearchWork[]): AggregatedSearchWork[] => {
    const byKey = new Map(merged.map((w) => [w.workKey, w]));
    const ordered: AggregatedSearchWork[] = [];
    const seen = new Set<string>();
    for (const key of localOrderedKeys) {
      const work = byKey.get(key);
      if (work && !seen.has(key)) {
        ordered.push(work);
        seen.add(key);
      }
    }
    for (const work of merged) {
      if (!seen.has(work.workKey)) {
        ordered.push(work);
        seen.add(work.workKey);
      }
    }
    localOrderedKeys = ordered.map((w) => w.workKey);
    return ordered;
  };

  const pendingCallbacks = new Map<
    number,
    {
      epoch: number;
      resolve: (res: WorkGroupingWorkerResponse) => void;
    }
  >();
  const epochInFlight = new Map<number, number>();
  const epochIdleWaiters = new Map<number, Array<() => void>>();

  const resolveLocalDisplayBook = (candidate: SearchCandidate): Book => {
    if (candidate.origin === 'primary_server') {
      const key = `${PRIMARY_SOURCE_ID}:${candidate.hash}`;
      return localSynthByKey.get(key) ?? buildCandidateBookSnapshot(candidate);
    }
    return buildCandidateBookSnapshot(candidate);
  };

  const drainIdle = (epoch: number) => {
    if ((epochInFlight.get(epoch) ?? 0) > 0) return;
    const waiters = epochIdleWaiters.get(epoch);
    if (!waiters?.length) return;
    epochIdleWaiters.delete(epoch);
    for (const fn of waiters) fn();
  };

  const ensureWorker = (): Worker | null => {
    if (workerFailed) return null;
    if (worker) return worker;
    try {
      const instance = new Worker(
        new URL('../../workers/work-grouping.worker.ts', import.meta.url),
        { type: 'module' },
      );
      instance.onmessage = (event: MessageEvent<WorkGroupingWorkerResponse>) => {
        const data = event.data;
        const pending = pendingCallbacks.get(data.reqId);
        if (!pending) return;
        pendingCallbacks.delete(data.reqId);
        const count = Math.max(0, (epochInFlight.get(pending.epoch) ?? 1) - 1);
        if (count === 0) epochInFlight.delete(pending.epoch);
        else epochInFlight.set(pending.epoch, count);
        pending.resolve(data);
        drainIdle(pending.epoch);
      };
      instance.onerror = () => {
        workerFailed = true;
        worker?.terminate();
        worker = null;
        for (const [reqId, entry] of pendingCallbacks) {
          pendingCallbacks.delete(reqId);
          entry.resolve({
            type: 'result',
            reqId,
            epoch: entry.epoch,
            stale: true,
            works: [],
          });
        }
        const epochs = [...epochIdleWaiters.keys()];
        epochInFlight.clear();
        for (const ep of epochs) drainIdle(ep);
      };
      worker = instance;
      return instance;
    } catch {
      workerFailed = true;
      return null;
    }
  };

  const resetSync = (epoch: number, query: string, precision: boolean) => {
    currentEpoch = epoch;
    currentQuery = query;
    currentPrecision = precision;
    localSynthByKey = new Map();
    localGrouper = new IncrementalWorkGrouper([], resolveLocalDisplayBook);
    localOrderedKeys = [];
  };

  const appendBatchSync = (
    epoch: number,
    groupedItems: RawCandidateGroupItem[],
    synthEntries: Array<[string, Book]>,
    opts: { frozenWorkKeys?: ReadonlySet<string>; preserveOrder?: boolean },
    onComplete: (result: WorkGrouperResult) => void,
  ) => {
    if (epoch !== currentEpoch) return;
    for (const [key, book] of synthEntries) {
      if (!localSynthByKey.has(key)) {
        localSynthByKey.set(key, book);
      }
    }
    const merged = localGrouper.appendBatch(groupedItems, {
      resolveDisplayBook: resolveLocalDisplayBook,
      frozenWorkKeys: opts.frozenWorkKeys,
    });
    const works = opts.preserveOrder
      ? orderPreservingAppend(merged)
      : (() => {
          const ranked = rankWorksByRelevance(currentQuery, merged, {
            precision: currentPrecision,
          });
          localOrderedKeys = ranked.map((w) => w.workKey);
          return ranked;
        })();
    onComplete({ works, synthEntries });
  };

  return {
    get isWorkerActive() {
      return !workerFailed;
    },

    reset(epoch, query, precision) {
      resetSync(epoch, query, precision);
      const w = ensureWorker();
      if (!w) return;
      const msg: WorkGroupingWorkerRequest = { type: 'reset', epoch, query, precision };
      try {
        w.postMessage(msg);
      } catch {
        workerFailed = true;
        worker?.terminate();
        worker = null;
      }
    },

    appendBatch(epoch, groupedItems, synthEntries, opts, onComplete) {
      if (epoch !== currentEpoch) return;
      const w = ensureWorker();
      if (!w) {
        appendBatchSync(epoch, groupedItems, synthEntries, opts, onComplete);
        return;
      }
      // Keep local state mirrored only when fallback occurs — skip double CPU work in worker mode
      const reqId = ++reqSeq;
      epochInFlight.set(epoch, (epochInFlight.get(epoch) ?? 0) + 1);
      pendingCallbacks.set(reqId, {
        epoch,
        resolve: (res) => {
          if (res.stale || res.epoch !== currentEpoch) return;
          for (const work of res.works) {
            rehydrateAggregatedWork(work);
          }
          onComplete({ works: res.works, synthEntries: res.synthEntries ?? synthEntries });
        },
      });
      const msg: WorkGroupingWorkerRequest = {
        type: 'append',
        reqId,
        epoch,
        groupedItems,
        synthEntries,
        frozenWorkKeys: opts.frozenWorkKeys ? Array.from(opts.frozenWorkKeys) : [],
        preserveOrder: opts.preserveOrder,
      };
      try {
        w.postMessage(msg);
      } catch {
        pendingCallbacks.delete(reqId);
        const count = Math.max(0, (epochInFlight.get(epoch) ?? 1) - 1);
        if (count === 0) epochInFlight.delete(epoch);
        else epochInFlight.set(epoch, count);
        workerFailed = true;
        worker?.terminate();
        worker = null;
        appendBatchSync(epoch, groupedItems, synthEntries, opts, onComplete);
        drainIdle(epoch);
      }
    },

    rerank(epoch, query, precision, onComplete) {
      if (epoch !== currentEpoch) return;
      currentQuery = query;
      currentPrecision = precision;
      const w = ensureWorker();
      if (!w) {
        const ranked = rankWorksByRelevance(query, localGrouper.getWorks(), { precision });
        localOrderedKeys = ranked.map((work) => work.workKey);
        onComplete(ranked);
        return;
      }
      const reqId = ++reqSeq;
      epochInFlight.set(epoch, (epochInFlight.get(epoch) ?? 0) + 1);
      pendingCallbacks.set(reqId, {
        epoch,
        resolve: (res) => {
          if (res.stale || res.epoch !== currentEpoch) return;
          for (const work of res.works) {
            rehydrateAggregatedWork(work);
          }
          onComplete(res.works);
        },
      });
      const msg: WorkGroupingWorkerRequest = { type: 'rerank', reqId, epoch, query, precision };
      try {
        w.postMessage(msg);
      } catch {
        pendingCallbacks.delete(reqId);
        const count = Math.max(0, (epochInFlight.get(epoch) ?? 1) - 1);
        if (count === 0) epochInFlight.delete(epoch);
        else epochInFlight.set(epoch, count);
        workerFailed = true;
        worker?.terminate();
        worker = null;
        const ranked = rankWorksByRelevance(query, localGrouper.getWorks(), { precision });
        localOrderedKeys = ranked.map((work) => work.workKey);
        onComplete(ranked);
        drainIdle(epoch);
      }
    },

    runWhenIdle(epoch, fn) {
      if ((epochInFlight.get(epoch) ?? 0) === 0) {
        fn();
        return;
      }
      const list = epochIdleWaiters.get(epoch) ?? [];
      list.push(fn);
      epochIdleWaiters.set(epoch, list);
    },

    dispose() {
      pendingCallbacks.clear();
      epochInFlight.clear();
      epochIdleWaiters.clear();
      if (worker) {
        worker.terminate();
        worker = null;
      }
    },
  };
}
