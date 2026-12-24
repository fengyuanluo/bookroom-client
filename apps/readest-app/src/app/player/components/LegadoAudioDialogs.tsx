'use client';

import clsx from 'clsx';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  MdCheck,
  MdDeleteOutline,
  MdDownload,
  MdGraphicEq,
  MdOutlineOfflinePin,
} from 'react-icons/md';
import { Virtuoso } from 'react-virtuoso';
import Dialog from '@/components/Dialog';
import { useEnv } from '@/context/EnvContext';
import { useTranslation } from '@/hooks/useTranslation';
import type { LegadoAudiobookController } from '@/services/audiobook/LegadoAudiobookController';
import {
  mergeDiscoverSearchWorks,
  streamDiscoverSearch,
  type DiscoverMergedWork,
  type DiscoverOriginHit,
} from '@/services/bookroom/discoverApi';
import { friendlyErrorMessage } from '@/services/bookroom/friendlyError';
import {
  clearLegadoOfflineCache,
  deleteLegadoOfflineChapter,
  downloadLegadoAudioChapter,
  downloadLegadoAudioChapters,
  getLegadoOfflineCachedIndices,
  type LegadoOfflineBatchProgress,
} from '@/services/bookroom/legadoAudioOffline';
import { eventDispatcher } from '@/utils/event';

interface LegadoChaptersSheetProps {
  bookHash: string;
  controller: LegadoAudiobookController;
  onSelectChapter: (index: number) => void;
}

export function LegadoChaptersSheet({
  bookHash,
  controller,
  onSelectChapter,
}: LegadoChaptersSheetProps) {
  const _ = useTranslation();
  const { envConfig, appService } = useEnv();
  const manifest = controller.getManifest();
  const chapters = manifest.chapters;
  const activeIndex = controller.getChapterIndex();

  const [cachedIndices, setCachedIndices] = useState<Set<number>>(() => new Set());
  const [busyChapters, setBusyChapters] = useState<Set<number>>(() => new Set());
  const [batchProgress, setBatchProgress] = useState<LegadoOfflineBatchProgress | null>(null);
  const batchAbortRef = useRef<AbortController | null>(null);
  const singleAbortsRef = useRef<Map<number, AbortController>>(new Map());
  const activeTasksRef = useRef<Set<Promise<unknown>>>(new Set());

  const getAppService = useCallback(
    async () => appService ?? (await envConfig.getAppService()),
    [appService, envConfig],
  );

  const refreshCached = useCallback(async () => {
    try {
      const svc = await getAppService();
      const cached = await getLegadoOfflineCachedIndices(
        svc,
        bookHash,
        manifest.sourceId,
        manifest.bookUrl,
      );
      setCachedIndices(cached);
    } catch {
      // Ignore storage read failures when displaying badges.
    }
  }, [bookHash, getAppService, manifest.sourceId, manifest.bookUrl]);

  useEffect(() => {
    void refreshCached();
  }, [refreshCached]);

  useEffect(() => {
    const singleAborts = singleAbortsRef.current;
    return () => {
      batchAbortRef.current?.abort();
      for (const abort of singleAborts.values()) {
        abort.abort();
      }
      singleAborts.clear();
    };
  }, []);

  const handleToggleChapterCache = async (chapterIndex: number) => {
    if (busyChapters.has(chapterIndex)) return;
    setBusyChapters((prev) => new Set(prev).add(chapterIndex));
    const abort = new AbortController();
    const task = (async () => {
      try {
        const svc = await getAppService();
        if (cachedIndices.has(chapterIndex)) {
          await deleteLegadoOfflineChapter(svc, bookHash, chapterIndex);
          setCachedIndices((prev) => {
            const next = new Set(prev);
            next.delete(chapterIndex);
            return next;
          });
        } else {
          singleAbortsRef.current.set(chapterIndex, abort);
          await downloadLegadoAudioChapter(svc, {
            bookHash,
            workId: manifest.workId,
            sourceId: manifest.sourceId,
            bookUrl: manifest.bookUrl,
            chapterIndex,
            signal: abort.signal,
          });
          if (!abort.signal.aborted) {
            setCachedIndices((prev) => new Set(prev).add(chapterIndex));
          }
        }
      } catch (err) {
        if (!abort.signal.aborted && (err as Error)?.name !== 'AbortError') {
          eventDispatcher.dispatch('toast', {
            type: 'error',
            message: friendlyErrorMessage(_, err),
          });
        }
      } finally {
        if (singleAbortsRef.current.get(chapterIndex) === abort) {
          singleAbortsRef.current.delete(chapterIndex);
        }
        setBusyChapters((prev) => {
          const next = new Set(prev);
          next.delete(chapterIndex);
          return next;
        });
      }
    })();
    activeTasksRef.current.add(task);
    try {
      await task;
    } finally {
      activeTasksRef.current.delete(task);
    }
  };

  const startBatchDownload = async (indices: number[]) => {
    if (batchAbortRef.current || indices.length === 0) return;
    const abort = new AbortController();
    batchAbortRef.current = abort;
    setBatchProgress({
      completed: 0,
      total: indices.length,
      failed: 0,
      currentChapter: indices[0] ?? 0,
    });
    const task = (async () => {
      try {
        const svc = await getAppService();
        const result = await downloadLegadoAudioChapters(svc, {
          bookHash,
          workId: manifest.workId,
          sourceId: manifest.sourceId,
          bookUrl: manifest.bookUrl,
          chapterIndices: indices,
          signal: abort.signal,
          onProgress: (p) => setBatchProgress(p),
        });
        await refreshCached();
        eventDispatcher.dispatch('toast', {
          type: result.failed.length > 0 ? 'warning' : 'info',
          message:
            result.failed.length > 0
              ? _('Cached {{saved}} chapters ({{failed}} failed)', {
                  saved: result.saved.length,
                  failed: result.failed.length,
                })
              : _('Cached {{count}} chapters', { count: result.saved.length }),
        });
      } catch (err) {
        if (!abort.signal.aborted) {
          eventDispatcher.dispatch('toast', {
            type: 'error',
            message: friendlyErrorMessage(_, err),
          });
        }
      } finally {
        if (batchAbortRef.current === abort) batchAbortRef.current = null;
        setBatchProgress(null);
      }
    })();
    activeTasksRef.current.add(task);
    try {
      await task;
    } finally {
      activeTasksRef.current.delete(task);
    }
  };

  const handleClearCache = async () => {
    batchAbortRef.current?.abort();
    for (const abort of singleAbortsRef.current.values()) {
      abort.abort();
    }
    singleAbortsRef.current.clear();
    if (activeTasksRef.current.size > 0) {
      await Promise.allSettled([...activeTasksRef.current]);
    }
    try {
      const svc = await getAppService();
      await clearLegadoOfflineCache(svc, bookHash);
      setCachedIndices(new Set());
      eventDispatcher.dispatch('toast', {
        type: 'info',
        message: _('Offline cache cleared'),
      });
    } catch (err) {
      eventDispatcher.dispatch('toast', {
        type: 'error',
        message: friendlyErrorMessage(_, err),
      });
    }
  };

  const activePos = Math.max(
    0,
    chapters.findIndex((ch) => ch.index === activeIndex),
  );
  const next20Indices = chapters.slice(activePos, activePos + 20).map((ch) => ch.index);
  const allIndices = chapters.map((ch) => ch.index);

  return (
    <div className='flex h-full min-h-64 w-full max-w-md flex-col gap-2'>
      <div className='flex flex-wrap items-center gap-1.5 pb-1'>
        <button
          type='button'
          className='btn btn-xs btn-outline'
          disabled={batchProgress !== null || next20Indices.length === 0}
          onClick={() => void startBatchDownload(next20Indices)}
        >
          <MdDownload className='h-3.5 w-3.5' />
          {_('Cache next 20')}
        </button>
        <button
          type='button'
          className='btn btn-xs btn-ghost'
          disabled={batchProgress !== null || allIndices.length === 0}
          onClick={() => void startBatchDownload(allIndices)}
        >
          {_('Cache all')}
        </button>
        {cachedIndices.size > 0 && (
          <button
            type='button'
            className='btn btn-xs btn-ghost text-error ms-auto'
            onClick={() => void handleClearCache()}
          >
            <MdDeleteOutline className='h-3.5 w-3.5' />
            {_('Clear cache ({{count}})', { count: cachedIndices.size })}
          </button>
        )}
      </div>

      {batchProgress && (
        <div className='bg-base-200 flex items-center gap-2 rounded-lg px-3 py-2 text-xs'>
          <span className='flex-1 truncate tabular-nums'>
            {_('Caching {{done}}/{{total}}…', {
              done: batchProgress.completed,
              total: batchProgress.total,
            })}
          </span>
          <progress
            className='progress progress-primary h-1.5 w-24'
            value={batchProgress.completed}
            max={Math.max(batchProgress.total, 1)}
          />
          <button
            type='button'
            className='btn btn-ghost btn-xs'
            onClick={() => batchAbortRef.current?.abort()}
          >
            {_('Cancel')}
          </button>
        </div>
      )}

      <div className='min-h-48 flex-1'>
        <Virtuoso
          style={{ height: '50vh', minHeight: 240 }}
          totalCount={chapters.length}
          initialTopMostItemIndex={Math.max(0, activePos - 2)}
          itemContent={(idx) => {
            const chapter = chapters[idx];
            if (!chapter) return null;
            const isActive = chapter.index === activeIndex;
            const isCached = cachedIndices.has(chapter.index);
            const isBusy = busyChapters.has(chapter.index);
            return (
              <div
                className={clsx(
                  'flex w-full items-center gap-1 rounded-lg px-1 py-1',
                  isActive && 'eink-bordered not-eink:bg-base-200',
                )}
              >
                <button
                  type='button'
                  onClick={() => onSelectChapter(chapter.index)}
                  className='flex min-w-0 flex-1 items-center gap-2 px-1 py-1.5 text-start'
                >
                  {isActive && (
                    <MdGraphicEq
                      className='text-base-content shrink-0'
                      aria-label={_('Now playing')}
                    />
                  )}
                  <span
                    className={clsx(
                      'line-clamp-1 min-w-0 flex-1 text-sm',
                      isActive && 'font-semibold',
                    )}
                  >
                    {chapter.title}
                  </span>
                  {isCached && (
                    <MdOutlineOfflinePin
                      className='text-success h-4 w-4 shrink-0'
                      aria-label={_('Cached offline')}
                    />
                  )}
                </button>
                <button
                  type='button'
                  className='btn btn-ghost btn-xs btn-circle shrink-0'
                  disabled={isBusy}
                  aria-label={isCached ? _('Remove cached chapter') : _('Cache chapter offline')}
                  onClick={() => void handleToggleChapterCache(chapter.index)}
                >
                  {isBusy ? (
                    <span className='loading loading-spinner loading-xs' />
                  ) : isCached ? (
                    <MdDeleteOutline className='h-4 w-4 opacity-70' />
                  ) : (
                    <MdDownload className='h-4 w-4 opacity-70' />
                  )}
                </button>
              </div>
            );
          }}
        />
      </div>
    </div>
  );
}

interface LegadoSwitchSourceDialogProps {
  isOpen: boolean;
  bookTitle: string;
  controller: LegadoAudiobookController;
  onClose: () => void;
}

interface AudioSourceCandidate {
  sourceId: string;
  sourceName: string;
  bookUrl: string;
  title: string;
  author?: string;
  lastChapter?: string;
}

export function LegadoSwitchSourceDialog({
  isOpen,
  bookTitle,
  controller,
  onClose,
}: LegadoSwitchSourceDialogProps) {
  const _ = useTranslation();
  const translateRef = useRef(_);
  translateRef.current = _;
  const [candidates, setCandidates] = useState<AudioSourceCandidate[]>([]);
  const [loading, setLoading] = useState(false);
  const [switchingKey, setSwitchingKey] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const currentSourceId = controller.getManifest().sourceId;
  const currentBookUrl = controller.getManifest().bookUrl;

  useEffect(() => {
    if (!isOpen) return;
    const query = bookTitle.trim();
    setCandidates([]);
    setErrorMsg(null);
    if (!query) {
      setLoading(false);
      return;
    }
    const abort = new AbortController();
    let works: DiscoverMergedWork[] = [];
    setLoading(true);

    const collect = (items: DiscoverMergedWork[]): AudioSourceCandidate[] => {
      const seen = new Set<string>();
      const out: AudioSourceCandidate[] = [];
      for (const work of items) {
        for (const origin of (work.origins ?? []) as DiscoverOriginHit[]) {
          if (origin.sourceType !== 1 || !origin.bookUrl) continue;
          const key = `${origin.sourceId}\0${origin.bookUrl}`;
          if (seen.has(key)) continue;
          seen.add(key);
          out.push({
            sourceId: origin.sourceId,
            sourceName: origin.sourceName || origin.sourceId,
            bookUrl: origin.bookUrl,
            title: origin.name || work.name,
            author: origin.author || work.author,
            lastChapter: origin.lastChapter || work.lastChapter,
          });
        }
      }
      return out;
    };

    void streamDiscoverSearch(
      query,
      { mediaType: 'audio', sourceType: 1, signal: abort.signal },
      (evt) => {
        if (abort.signal.aborted) return;
        if (evt.type === 'results') {
          works = evt.delta ? mergeDiscoverSearchWorks(works, evt.items) : evt.items;
          setCandidates(collect(works));
        }
      },
    )
      .catch((err) => {
        if (abort.signal.aborted || (err as Error)?.name === 'AbortError') return;
        setErrorMsg(friendlyErrorMessage(translateRef.current, err));
      })
      .finally(() => {
        if (!abort.signal.aborted) setLoading(false);
      });

    return () => abort.abort();
  }, [isOpen, bookTitle]);

  const handlePick = async (candidate: AudioSourceCandidate) => {
    const key = `${candidate.sourceId}\0${candidate.bookUrl}`;
    setSwitchingKey(key);
    setErrorMsg(null);
    try {
      await controller.switchSource(candidate.sourceId, candidate.bookUrl);
      eventDispatcher.dispatch('toast', {
        type: 'info',
        message: _('Switched source to {{name}}', { name: candidate.sourceName }),
      });
      onClose();
    } catch (err) {
      setErrorMsg(friendlyErrorMessage(_, err));
    } finally {
      setSwitchingKey(null);
    }
  };

  return (
    <Dialog
      isOpen={isOpen}
      title={_('Change Origin')}
      onClose={() => !switchingKey && onClose()}
      boxClassName='max-w-md'
    >
      <div className='flex flex-col gap-2 p-2'>
        {loading && (
          <div className='text-base-content/70 flex items-center gap-2 px-2 py-2 text-xs'>
            <span className='loading loading-spinner loading-xs' />
            <span>{_('Searching audio sources…')}</span>
          </div>
        )}
        {errorMsg && (
          <div className='alert alert-error py-2 text-xs' role='alert'>
            <span>{errorMsg}</span>
          </div>
        )}
        {!loading && candidates.length === 0 && !errorMsg ? (
          <p className='text-base-content/60 px-2 py-6 text-center text-sm'>
            {_('No alternative audio sources found')}
          </p>
        ) : (
          <ul className='divide-base-200 max-h-80 divide-y overflow-y-auto'>
            {candidates.map((candidate) => {
              const key = `${candidate.sourceId}\0${candidate.bookUrl}`;
              const isCurrent =
                candidate.sourceId === currentSourceId && candidate.bookUrl === currentBookUrl;
              const isBusy = switchingKey === key;
              return (
                <li key={key}>
                  <button
                    type='button'
                    disabled={Boolean(switchingKey)}
                    className={clsx(
                      'hover:bg-base-200 flex w-full items-center justify-between gap-2 rounded-lg px-3 py-2.5 text-start',
                      isCurrent && 'bg-base-200/80 font-semibold',
                    )}
                    onClick={() => void handlePick(candidate)}
                  >
                    <div className='min-w-0 flex-1'>
                      <div className='truncate text-sm'>{candidate.sourceName}</div>
                      <div className='text-base-content/65 truncate text-xs'>
                        {[candidate.title, candidate.author].filter(Boolean).join(' · ')}
                      </div>
                      {candidate.lastChapter && (
                        <div className='text-base-content/55 truncate text-xs'>
                          {candidate.lastChapter}
                        </div>
                      )}
                    </div>
                    {isBusy ? (
                      <span className='loading loading-spinner loading-xs shrink-0' />
                    ) : isCurrent ? (
                      <MdCheck className='text-primary h-4 w-4 shrink-0' />
                    ) : null}
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </Dialog>
  );
}
