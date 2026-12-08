/// <reference lib="webworker" />

import { PRIMARY_SOURCE_ID } from '@/services/bookroom/api';
import { rankWorksByRelevance } from '@/services/search/relevance';
import type { AggregatedSearchWork, SearchCandidate } from '@/services/search/types';
import {
  buildCandidateBookSnapshot,
  IncrementalWorkGrouper,
  type RawCandidateGroupItem,
} from '@/services/search/workGrouping';
import type { Book } from '@/types/book';

export type WorkGroupingWorkerRequest =
  | {
      type: 'reset';
      epoch: number;
      query: string;
      precision: boolean;
    }
  | {
      type: 'append';
      reqId: number;
      epoch: number;
      groupedItems: RawCandidateGroupItem[];
      synthEntries: Array<[string, Book]>;
      frozenWorkKeys: string[];
    }
  | {
      type: 'rerank';
      reqId: number;
      epoch: number;
      query: string;
      precision: boolean;
    };

export type WorkGroupingWorkerResponse = {
  type: 'result';
  reqId: number;
  epoch: number;
  stale: boolean;
  works: AggregatedSearchWork[];
  synthEntries?: Array<[string, Book]>;
};

let activeEpoch = -1;
let activeQuery = '';
let activePrecision = true;
let synthByKey = new Map<string, Book>();
let grouper = new IncrementalWorkGrouper();

const resolveDisplayBook = (candidate: SearchCandidate): Book => {
  if (candidate.origin === 'primary_server') {
    const key = `${PRIMARY_SOURCE_ID}:${candidate.hash}`;
    return synthByKey.get(key) ?? buildCandidateBookSnapshot(candidate);
  }
  return buildCandidateBookSnapshot(candidate);
};

self.onmessage = (event: MessageEvent<WorkGroupingWorkerRequest>) => {
  const msg = event.data;
  if (msg.type === 'reset') {
    activeEpoch = msg.epoch;
    activeQuery = msg.query;
    activePrecision = msg.precision;
    synthByKey = new Map();
    grouper = new IncrementalWorkGrouper([], resolveDisplayBook);
    return;
  }

  if (msg.epoch !== activeEpoch) {
    const response: WorkGroupingWorkerResponse = {
      type: 'result',
      reqId: msg.reqId,
      epoch: msg.epoch,
      stale: true,
      works: [],
    };
    self.postMessage(response);
    return;
  }

  if (msg.type === 'append') {
    for (const [key, book] of msg.synthEntries) {
      if (!synthByKey.has(key)) {
        synthByKey.set(key, book);
      }
    }
    const merged = grouper.appendBatch(msg.groupedItems, {
      resolveDisplayBook,
      frozenWorkKeys: msg.frozenWorkKeys.length > 0 ? new Set(msg.frozenWorkKeys) : undefined,
    });
    const ranked = rankWorksByRelevance(activeQuery, merged, { precision: activePrecision });
    const response: WorkGroupingWorkerResponse = {
      type: 'result',
      reqId: msg.reqId,
      epoch: msg.epoch,
      stale: false,
      works: ranked,
      synthEntries: msg.synthEntries,
    };
    self.postMessage(response);
    return;
  }

  if (msg.type === 'rerank') {
    activeQuery = msg.query;
    activePrecision = msg.precision;
    const ranked = rankWorksByRelevance(activeQuery, grouper.getWorks(), {
      precision: activePrecision,
    });
    const response: WorkGroupingWorkerResponse = {
      type: 'result',
      reqId: msg.reqId,
      epoch: msg.epoch,
      stale: false,
      works: ranked,
    };
    self.postMessage(response);
  }
};
