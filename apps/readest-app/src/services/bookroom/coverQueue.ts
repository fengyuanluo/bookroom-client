export type CoverFetchPriority = 'high' | 'normal' | 'low';

const PRIORITY_RANK: Record<CoverFetchPriority, number> = {
  high: 0,
  normal: 1,
  low: 2,
};

interface CoverQueueItem {
  priorityRank: number;
  signal?: AbortSignal;
  run: () => Promise<void>;
  cancel: () => void;
}

interface SourceCoverQueueState {
  active: number;
  pending: CoverQueueItem[];
}

export interface CoverTaskQueue {
  enqueue: <T>(
    sourceId: string,
    signal: AbortSignal | undefined,
    task: () => Promise<T>,
    priority?: CoverFetchPriority,
  ) => Promise<T>;
  clearPending: () => void;
}

/**
 * Per-source priority + concurrency-limited cover fetch queue.
 * Viewport/eager requests (`high`) jump ahead of background prefetches (`low`),
 * and aborted signals remove pending items before consuming a slot.
 */
export function createCoverQueue(maxConcurrencyPerSource = 6): CoverTaskQueue {
  const queues = new Map<string, SourceCoverQueueState>();

  const getQueue = (sourceId: string): SourceCoverQueueState => {
    let q = queues.get(sourceId);
    if (!q) {
      q = { active: 0, pending: [] };
      queues.set(sourceId, q);
    }
    return q;
  };

  const insertSorted = (pending: CoverQueueItem[], item: CoverQueueItem) => {
    // Keep FIFO within the same priority rank
    let idx = pending.length;
    while (idx > 0 && pending[idx - 1]!.priorityRank > item.priorityRank) {
      idx--;
    }
    pending.splice(idx, 0, item);
  };

  const pump = (sourceId: string) => {
    const q = queues.get(sourceId);
    if (!q) return;
    while (q.active < maxConcurrencyPerSource && q.pending.length > 0) {
      const next = q.pending.shift()!;
      if (next.signal?.aborted) {
        next.cancel();
        continue;
      }
      q.active += 1;
      void next.run().finally(() => {
        q.active -= 1;
        if (q.active === 0 && q.pending.length === 0) {
          queues.delete(sourceId);
        } else {
          pump(sourceId);
        }
      });
    }
    if (q.active === 0 && q.pending.length === 0) {
      queues.delete(sourceId);
    }
  };

  return {
    enqueue<T>(
      sourceId: string,
      signal: AbortSignal | undefined,
      task: () => Promise<T>,
      priority: CoverFetchPriority = 'normal',
    ): Promise<T> {
      if (signal?.aborted) {
        return Promise.reject(new DOMException('Aborted', 'AbortError'));
      }
      return new Promise<T>((resolve, reject) => {
        const q = getQueue(sourceId);
        let settled = false;
        const detach = () => {
          signal?.removeEventListener('abort', onAbort);
        };
        const cancel = () => {
          detach();
          if (!settled) {
            settled = true;
            reject(new DOMException('Aborted', 'AbortError'));
          }
        };
        const onAbort = () => {
          const idx = q.pending.indexOf(item);
          if (idx >= 0) {
            q.pending.splice(idx, 1);
          }
          cancel();
        };
        const item: CoverQueueItem = {
          priorityRank: PRIORITY_RANK[priority],
          signal,
          cancel,
          run: async () => {
            detach();
            if (signal?.aborted) {
              cancel();
              return;
            }
            try {
              const res = await task();
              if (!settled) {
                settled = true;
                resolve(res);
              }
            } catch (err) {
              if (!settled) {
                settled = true;
                reject(err);
              }
            }
          },
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        insertSorted(q.pending, item);
        pump(sourceId);
      });
    },

    clearPending() {
      for (const [sourceId, q] of queues.entries()) {
        const pending = q.pending.splice(0, q.pending.length);
        for (const item of pending) {
          item.cancel();
        }
        if (q.active === 0 && q.pending.length === 0) {
          queues.delete(sourceId);
        }
      }
    },
  };
}
