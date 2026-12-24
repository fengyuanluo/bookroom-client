'use client';

// Mirrors 阅读Sigma (legado-E) `ui/book/info/BookInfoActivity.kt`,
// `res/layout/activity_book_info.xml`, `menu/book_info.xml` and the origin-switch list from
// `ui/book/changesource/ChangeBookSourceDialog.kt` (https://github.com/Luoyacheng/legado-E, GPL-3.0):
// blurred cover backdrop, cover + title + kind labels + author + origin with Change Origin +
// latest chapter + intro; bottom bar has exactly two buttons (Add to Bookshelf / Start reading);
// overflow menu offers TXT snapshot import plus Refresh and Full re-scrape for in-library serials.

import clsx from 'clsx';
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { RiBookOpenLine, RiCheckLine, RiRefreshLine, RiSwapLine } from 'react-icons/ri';
import Dialog from '@/components/Dialog';
import LegadoToolbar from '@/components/legado/LegadoToolbar';
import { splitKindLabels } from '@/components/legado/SearchBookRow';
import {
  loadBookHandoff,
  remoteOrigins,
  type HandoffMediaKind,
} from '@/components/legado/search/bookHandoff';
import { useCatalogSources } from '@/components/legado/search/useCatalogSources';
import MenuItem from '@/components/MenuItem';
import { useEnv } from '@/context/EnvContext';
import { useAppRouter } from '@/hooks/useAppRouter';
import { useTranslation } from '@/hooks/useTranslation';
import {
  checkWorkUpdate,
  DiscoverApiError,
  fetchDiscoverBookInfo,
  importDiscoverBook,
  rescrapeWork,
  switchWorkAudioSource,
  type DiscoverBookInfo,
  type DiscoverImportProgress,
  type DiscoverImportResult,
  type DiscoverMetadataHint,
  type DiscoverOriginHit,
} from '@/services/bookroom/discoverApi';
import {
  clearServerBookCoverCache,
  fetchServerSyncBook,
  invalidateServerSyncBookCache,
  PRIMARY_SOURCE_ID,
  registerBookSourceMeta,
} from '@/services/bookroom/api';
import { useDiscoverCover } from '@/services/bookroom/discoverCoverLoader';
import { friendlyErrorMessage } from '@/services/bookroom/friendlyError';
import * as bookroomOpenBook from '@/services/bookroom/openBook';
import * as bookroomSession from '@/services/bookroom/session';
import { useLibraryStore } from '@/store/libraryStore';
import { useThemeStore } from '@/store/themeStore';
import type { Book, BookFormat } from '@/types/book';
import type { DBBook } from '@/types/records';
import { makeLegadoAudioFilePath, restoreLegadoAudioBookFields } from '@/utils/audiobook';
import { getPrimaryLanguage } from '@/utils/book';
import { eventDispatcher } from '@/utils/event';
import { navigateToPlayer, navigateToReader } from '@/utils/nav';
import { transformBookFromDB } from '@/utils/transform';

const IMPORT_STAGE_LABEL: Record<string, string> = {
  book_info: 'Reading book details…',
  download: 'Downloading file…',
  toc: 'Fetching chapters…',
  chapters: 'Downloading chapter {{current}}/{{total}}',
  packaging: 'Packaging and saving…',
};

function formatBytes(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0 B';
  const units = ['B', 'KiB', 'MiB', 'GiB'];
  const index = Math.min(units.length - 1, Math.floor(Math.log(value) / Math.log(1024)));
  const scaled = value / 1024 ** index;
  return `${scaled >= 10 || index === 0 ? Math.round(scaled) : scaled.toFixed(1)} ${units[index]}`;
}

function cleanMetaField(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.toLowerCase() === 'unknown') return undefined;
  return trimmed;
}

function buildMetadataHint(
  info: DiscoverBookInfo | null,
  origin: DiscoverOriginHit | null,
  handoff: {
    name?: string;
    author?: string;
    kind?: string;
    intro?: string;
    coverUrl?: string;
    lastChapter?: string;
    wordCount?: string;
  } | null,
  originMatchesHandoffPrimary: boolean,
): DiscoverMetadataHint | undefined {
  const hint: DiscoverMetadataHint = {
    name:
      cleanMetaField(info?.name) ??
      cleanMetaField(origin?.name) ??
      (originMatchesHandoffPrimary ? cleanMetaField(handoff?.name) : undefined),
    author:
      cleanMetaField(info?.author) ??
      cleanMetaField(origin?.author) ??
      (originMatchesHandoffPrimary ? cleanMetaField(handoff?.author) : undefined),
    kind:
      cleanMetaField(info?.kind) ??
      cleanMetaField(origin?.kind) ??
      (originMatchesHandoffPrimary ? cleanMetaField(handoff?.kind) : undefined),
    intro:
      cleanMetaField(info?.intro) ??
      cleanMetaField(origin?.intro) ??
      (originMatchesHandoffPrimary ? cleanMetaField(handoff?.intro) : undefined),
    coverUrl:
      cleanMetaField(info?.coverUrl) ??
      cleanMetaField(origin?.coverUrl) ??
      (originMatchesHandoffPrimary ? cleanMetaField(handoff?.coverUrl) : undefined),
    lastChapter:
      cleanMetaField(info?.lastChapter) ??
      cleanMetaField(origin?.lastChapter) ??
      (originMatchesHandoffPrimary ? cleanMetaField(handoff?.lastChapter) : undefined),
    wordCount:
      cleanMetaField(origin?.wordCount) ??
      (originMatchesHandoffPrimary ? cleanMetaField(handoff?.wordCount) : undefined),
  };
  const entries = Object.entries(hint).filter(([, v]) => v !== undefined);
  return entries.length > 0 ? (Object.fromEntries(entries) as DiscoverMetadataHint) : undefined;
}

function awaitWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    const err = new Error('Aborted');
    err.name = 'AbortError';
    return Promise.reject(err);
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      const err = new Error('Aborted');
      err.name = 'AbortError';
      reject(err);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

function stripUndefinedFields<T extends object>(obj: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(obj as Record<string, unknown>).filter(([, v]) => v !== undefined),
  ) as Partial<T>;
}

function parseEpochMs(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return undefined;
}

function normalizeImportedBookPayload(
  rawInput: NonNullable<DiscoverImportResult['book']> | Record<string, unknown>,
  res: Partial<DiscoverImportResult> & { hash?: string; oldHash?: string },
  fallbackMeta: {
    title?: string;
    author?: string;
    format?: string;
    prior?: Book;
  },
): Book | null {
  const raw = rawInput as Record<string, unknown>;
  const resolvedHash =
    (typeof raw['book_hash'] === 'string' && raw['book_hash']) ||
    (typeof raw['hash'] === 'string' && raw['hash']) ||
    res.bookHash ||
    res.hash;
  const hashSwapped = Boolean(res.oldHash && resolvedHash && res.oldHash !== resolvedHash);

  if (typeof raw['book_hash'] === 'string') {
    const transformed = transformBookFromDB(raw as unknown as DBBook);
    transformed.remote = 'bookroom';
    if (res.isSerial !== undefined) {
      transformed.isSerial = res.isSerial;
    } else if (fallbackMeta.prior?.isSerial !== undefined) {
      transformed.isSerial = fallbackMeta.prior.isSerial;
    }
    transformed.syncedAt = Date.now();
    if (res.metaHash) transformed.metaHash = res.metaHash;
    if (transformed.metadata?.language && !transformed.primaryLanguage) {
      transformed.primaryLanguage = getPrimaryLanguage(transformed.metadata.language);
    }
    const definedTransformed = stripUndefinedFields(transformed);
    const merged: Book = {
      ...(fallbackMeta.prior ?? {}),
      ...definedTransformed,
      hash: transformed.hash,
    } as Book;
    if (hashSwapped) {
      delete merged.downloadedAt;
      delete merged.coverImageUrl;
    } else if (fallbackMeta.prior?.downloadedAt) {
      merged.downloadedAt = fallbackMeta.prior.downloadedAt;
    }
    return merged;
  }
  const hash = (typeof raw['hash'] === 'string' && raw['hash']) || res.bookHash || res.hash;
  if (!hash) return null;
  const now = Date.now();
  const apiAuthors = Array.isArray(raw['authors'])
    ? (raw['authors'] as unknown[])
        .filter((a): a is string => typeof a === 'string' && a.trim().length > 0)
        .join(', ')
    : undefined;
  const apiTags = Array.isArray(raw['tags'])
    ? (raw['tags'] as unknown[]).filter((t): t is string => typeof t === 'string')
    : undefined;
  const resolvedTitle =
    (typeof raw['title'] === 'string' && raw['title']) ||
    fallbackMeta.title ||
    fallbackMeta.prior?.title ||
    hash;
  const resolvedAuthor =
    (typeof raw['author'] === 'string' && raw['author']) ||
    apiAuthors ||
    fallbackMeta.author ||
    fallbackMeta.prior?.author ||
    '';
  const language = typeof raw['language'] === 'string' ? raw['language'] : undefined;
  const extraMetadata = {
    ...(typeof raw['description'] === 'string' ? { description: raw['description'] } : {}),
    ...(typeof raw['publisher'] === 'string' ? { publisher: raw['publisher'] } : {}),
    ...(typeof raw['published'] === 'string' ? { published: raw['published'] } : {}),
    ...(typeof raw['isbn'] === 'string' ? { identifier: raw['isbn'] } : {}),
    ...(typeof raw['series'] === 'string' ? { series: raw['series'] } : {}),
    ...(typeof raw['seriesIndex'] === 'number' ? { seriesIndex: raw['seriesIndex'] } : {}),
    ...(language ? { language } : {}),
  };
  const apiMetadata: Book['metadata'] =
    fallbackMeta.prior?.metadata || Object.keys(extraMetadata).length > 0
      ? {
          title: fallbackMeta.prior?.metadata?.title ?? resolvedTitle,
          author: fallbackMeta.prior?.metadata?.author ?? resolvedAuthor,
          language: language ?? fallbackMeta.prior?.metadata?.language ?? '',
          ...(fallbackMeta.prior?.metadata ?? {}),
          ...extraMetadata,
        }
      : undefined;
  const createdAt =
    parseEpochMs(raw['createdAt']) ??
    parseEpochMs(raw['addedAt']) ??
    fallbackMeta.prior?.createdAt ??
    now;
  const updatedAt = parseEpochMs(raw['updatedAt']) ?? now;
  const rawFormat =
    typeof raw['format'] === 'string' && raw['format'] ? raw['format'].toUpperCase() : undefined;
  const resolvedCoverHash =
    raw['hasCover'] === false || raw['coverHash'] === null
      ? null
      : (typeof raw['coverHash'] === 'string' && raw['coverHash']) || fallbackMeta.prior?.coverHash;

  const bookRow: Book = {
    ...(fallbackMeta.prior ?? {}),
    hash,
    title: resolvedTitle,
    author: resolvedAuthor,
    format: (rawFormat ||
      fallbackMeta.format?.toUpperCase() ||
      fallbackMeta.prior?.format ||
      'EPUB') as BookFormat,
    createdAt,
    updatedAt,
    remote: 'bookroom',
    isSerial: res.isSerial !== undefined ? res.isSerial : fallbackMeta.prior?.isSerial,
    coverHash: resolvedCoverHash,
    metaHash:
      res.metaHash ||
      (typeof raw['metaHash'] === 'string' ? raw['metaHash'] : fallbackMeta.prior?.metaHash),
    tags: apiTags ?? fallbackMeta.prior?.tags,
    pageCount:
      typeof raw['pageCount'] === 'number' ? raw['pageCount'] : fallbackMeta.prior?.pageCount,
    originalFilename:
      typeof raw['originalFilename'] === 'string'
        ? raw['originalFilename']
        : fallbackMeta.prior?.originalFilename,
    primaryLanguage:
      (language ? getPrimaryLanguage(language) : undefined) || fallbackMeta.prior?.primaryLanguage,
    ...(apiMetadata ? { metadata: apiMetadata } : {}),
    syncedAt: now,
  };
  if (hashSwapped) {
    delete bookRow.downloadedAt;
    delete bookRow.coverImageUrl;
  }
  if (bookRow.format === 'LEGADOAUDIO') {
    if (res.workId && (!bookRow.metadata || !bookRow.metadata.workId)) {
      bookRow.metadata = {
        title: bookRow.metadata?.title ?? bookRow.title,
        author: bookRow.metadata?.author ?? bookRow.author,
        language: bookRow.metadata?.language ?? '',
        ...(bookRow.metadata ?? {}),
        workId: res.workId,
        filePath: makeLegadoAudioFilePath(res.workId),
        ...(res.chapterCount ? { chapterCount: res.chapterCount } : {}),
      };
    }
    restoreLegadoAudioBookFields(bookRow);
  }
  return bookRow;
}

function BookDetailContent() {
  const _ = useTranslation();
  const router = useAppRouter();
  const { envConfig, appService } = useEnv();
  const { safeAreaInsets } = useThemeStore();
  const searchParams = useSearchParams();
  const paramSource = searchParams?.get('source') ?? '';
  const paramUrl = searchParams?.get('url') ?? '';
  const paramWork = searchParams?.get('work') ?? '';
  const paramKey = searchParams?.get('key') ?? '';
  const paramMediaRaw = searchParams?.get('media');
  const paramMedia: HandoffMediaKind | undefined =
    paramMediaRaw === 'audio' ? 'audio' : paramMediaRaw === 'text' ? 'text' : undefined;

  const library = useLibraryStore((s) => s.library);
  const handoff = useMemo(() => loadBookHandoff(paramKey, paramMedia), [paramKey, paramMedia]);

  const carriedOrigins = useMemo<DiscoverOriginHit[]>(() => {
    const list = handoff ? remoteOrigins(handoff) : [];
    if (
      paramSource &&
      paramUrl &&
      !list.some((o) => o.sourceId === paramSource && o.bookUrl === paramUrl)
    ) {
      return [
        {
          sourceId: paramSource,
          sourceName: paramSource,
          bookUrl: paramUrl,
        },
        ...list,
      ];
    }
    return list;
  }, [handoff, paramSource, paramUrl]);

  const [activeOrigin, setActiveOrigin] = useState<DiscoverOriginHit | null>(() => {
    if (paramSource && paramUrl) {
      return (
        carriedOrigins.find((o) => o.sourceId === paramSource && o.bookUrl === paramUrl) ?? {
          sourceId: paramSource,
          sourceName: paramSource,
          bookUrl: paramUrl,
        }
      );
    }
    return carriedOrigins[0] ?? null;
  });

  useEffect(() => {
    if (paramSource && paramUrl) {
      setActiveOrigin(
        carriedOrigins.find((o) => o.sourceId === paramSource && o.bookUrl === paramUrl) ?? {
          sourceId: paramSource,
          sourceName: paramSource,
          bookUrl: paramUrl,
        },
      );
    }
  }, [paramSource, paramUrl, carriedOrigins]);

  const isLocalOnly = !activeOrigin && Boolean(paramWork);
  const localBook = useMemo(() => {
    if (!paramWork) return null;
    const matchHash = handoff?.bookHash || paramWork;
    return library.find((b) => !b.deletedAt && b.hash === matchHash) ?? null;
  }, [library, paramWork, handoff?.bookHash]);

  const [bookInfo, setBookInfo] = useState<DiscoverBookInfo | null>(null);
  const [loadedOriginKey, setLoadedOriginKey] = useState<string>('');
  const [loading, setLoading] = useState(!isLocalOnly);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [errorInfo, setErrorInfo] = useState<unknown>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [coverError, setCoverError] = useState(false);

  const [originDialogOpen, setOriginDialogOpen] = useState(false);
  const [switchingOriginKey, setSwitchingOriginKey] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<
    'import' | 'read' | 'txt' | 'update' | 'rescrape' | null
  >(null);
  const [importProgress, setImportProgress] = useState<DiscoverImportProgress | null>(null);
  const [confirmRescrape, setConfirmRescrape] = useState(false);
  const importAbortRef = useRef<AbortController | null>(null);
  const recoveryAbortRef = useRef<AbortController | null>(null);
  const switchOriginAbortRef = useRef<AbortController | null>(null);
  const infoAbortRef = useRef<AbortController | null>(null);
  const infoSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const alertRef = useRef<HTMLDivElement>(null);

  const activeOriginKey = activeOrigin
    ? `${activeOrigin.sourceId}:${activeOrigin.bookUrl ?? ''}`
    : '';
  const activeOriginKeyRef = useRef(activeOriginKey);
  activeOriginKeyRef.current = activeOriginKey;

  const abortAllInFlightActions = useCallback(() => {
    importAbortRef.current?.abort();
    importAbortRef.current = null;
    recoveryAbortRef.current?.abort();
    recoveryAbortRef.current = null;
    switchOriginAbortRef.current?.abort();
    switchOriginAbortRef.current = null;
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortAllInFlightActions();
      infoAbortRef.current?.abort();
      infoAbortRef.current = null;
    };
  }, [abortAllInFlightActions]);

  // Abort any in-flight import/download/recovery/origin-switch when the route switches
  // to a different book on the same mounted page instance.
  const routeIdentity = `${paramSource}\0${paramUrl}\0${paramWork}`;
  const prevRouteIdentityRef = useRef(routeIdentity);
  useEffect(() => {
    if (prevRouteIdentityRef.current !== routeIdentity) {
      prevRouteIdentityRef.current = routeIdentity;
      abortAllInFlightActions();
      setBusyAction(null);
      setImportProgress(null);
      setSwitchingOriginKey(null);
      setNotice(null);
      setErrorMsg(null);
      setErrorInfo(null);
      setOriginDialogOpen(false);
      setConfirmRescrape(false);
    }
  }, [routeIdentity, abortAllInFlightActions]);

  const loadInfo = useCallback(async () => {
    infoAbortRef.current?.abort();
    infoAbortRef.current = null;
    if (!activeOrigin?.sourceId || !activeOrigin.bookUrl) {
      setLoading(false);
      setBookInfo(null);
      setLoadedOriginKey('');
      return;
    }
    const seq = ++infoSeqRef.current;
    const reqKey = `${activeOrigin.sourceId}:${activeOrigin.bookUrl}`;
    const controller = new AbortController();
    infoAbortRef.current = controller;
    setBookInfo(null);
    setLoadedOriginKey('');
    setLoading(true);
    setErrorMsg(null);
    setErrorInfo(null);
    try {
      const info = await fetchDiscoverBookInfo(
        activeOrigin.sourceId,
        activeOrigin.bookUrl,
        controller.signal,
      );
      if (seq !== infoSeqRef.current || controller.signal.aborted) return;
      setBookInfo(info);
      setLoadedOriginKey(reqKey);
    } catch (err) {
      if (
        seq !== infoSeqRef.current ||
        controller.signal.aborted ||
        (err as Error)?.name === 'AbortError'
      ) {
        return;
      }
      setErrorMsg(friendlyErrorMessage(_, err));
      setErrorInfo(err);
    } finally {
      if (infoAbortRef.current === controller) infoAbortRef.current = null;
      if (seq === infoSeqRef.current) {
        setLoading(false);
      }
    }
  }, [activeOrigin?.sourceId, activeOrigin?.bookUrl, _]);

  useEffect(() => {
    if (!isLocalOnly) {
      void loadInfo();
    }
  }, [isLocalOnly, loadInfo]);

  const { sources: catalogSources } = useCatalogSources(
    Boolean(!isLocalOnly && activeOrigin?.sourceId),
  );
  const catalogSource = catalogSources.find((s) => s.id === activeOrigin?.sourceId);

  const matchedBookInfo = loadedOriginKey === activeOriginKey ? bookInfo : null;
  const primaryRemoteOrigin = carriedOrigins[0] ?? null;
  const isPrimaryHandoffOrigin =
    Boolean(activeOrigin) &&
    (!primaryRemoteOrigin ||
      (primaryRemoteOrigin.sourceId === activeOrigin?.sourceId &&
        primaryRemoteOrigin.bookUrl === activeOrigin?.bookUrl));

  const displayName =
    matchedBookInfo?.name ||
    activeOrigin?.name ||
    (isPrimaryHandoffOrigin ? handoff?.name : undefined) ||
    localBook?.title ||
    '';
  const displayAuthor =
    matchedBookInfo?.author ||
    activeOrigin?.author ||
    (isPrimaryHandoffOrigin ? handoff?.author : undefined) ||
    localBook?.author ||
    '';
  const displayKind =
    matchedBookInfo?.kind ||
    activeOrigin?.kind ||
    (isPrimaryHandoffOrigin ? handoff?.kind : undefined) ||
    '';
  const displayLatest =
    matchedBookInfo?.lastChapter ||
    activeOrigin?.lastChapter ||
    (isPrimaryHandoffOrigin ? handoff?.lastChapter : undefined) ||
    '';
  const displayIntro =
    matchedBookInfo?.intro ||
    activeOrigin?.intro ||
    (isPrimaryHandoffOrigin ? handoff?.intro : undefined) ||
    '';
  const carriedSourceName =
    activeOrigin?.sourceName && activeOrigin.sourceName !== activeOrigin.sourceId
      ? activeOrigin.sourceName
      : '';
  const displaySourceName =
    matchedBookInfo?.sourceName ||
    catalogSource?.name ||
    carriedSourceName ||
    (isLocalOnly ? _('Bookshelf') : _('Unknown source'));
  const handoffSourceType = isPrimaryHandoffOrigin ? handoff?.sourceType : undefined;
  const activeSourceType =
    matchedBookInfo?.sourceType ??
    activeOrigin?.sourceType ??
    catalogSource?.sourceType ??
    handoffSourceType ??
    0;
  const resolvedLibraryHash =
    matchedBookInfo?.bookHash ||
    activeOrigin?.bookHash ||
    (isPrimaryHandoffOrigin ? handoff?.bookHash : undefined) ||
    '';
  const matchingLibraryRow = useMemo(() => {
    if (!resolvedLibraryHash) return null;
    return library.find((b) => !b.deletedAt && b.hash === resolvedLibraryHash) ?? null;
  }, [library, resolvedLibraryHash]);
  const isAudioBook =
    activeSourceType === 1 ||
    matchedBookInfo?.format?.toUpperCase() === 'LEGADOAUDIO' ||
    (isPrimaryHandoffOrigin && handoff?.format?.toUpperCase() === 'LEGADOAUDIO') ||
    localBook?.format === 'LEGADOAUDIO' ||
    matchingLibraryRow?.format === 'LEGADOAUDIO';
  const isFileSource = !isAudioBook && activeSourceType === 3;
  const switchableOrigins = useMemo(
    () => carriedOrigins.filter((o) => (isAudioBook ? o.sourceType === 1 : o.sourceType !== 1)),
    [carriedOrigins, isAudioBook],
  );
  const errorCode = errorInfo instanceof DiscoverApiError ? errorInfo.code : undefined;
  const needsSourceLogin =
    errorCode === 'auth_required' ||
    errorCode === 'session_expired' ||
    errorCode === 'login_required' ||
    errorCode === 'no_available_credential';

  const inLibrary = Boolean(
    isLocalOnly
      ? localBook
      : matchedBookInfo
        ? matchedBookInfo.inLibrary || Boolean(matchingLibraryRow)
        : activeOrigin?.inLibrary ||
          (isPrimaryHandoffOrigin && handoff?.inLibrary) ||
          Boolean(matchingLibraryRow),
  );
  const bookHash = isLocalOnly ? localBook?.hash || '' : resolvedLibraryHash;
  const workId = isLocalOnly
    ? paramWork || handoff?.workId || ''
    : matchedBookInfo?.workId ||
      activeOrigin?.workId ||
      (isPrimaryHandoffOrigin ? handoff?.workId : undefined) ||
      paramWork ||
      '';
  const isSerial = Boolean(
    matchedBookInfo
      ? matchedBookInfo.isSerial
      : isPrimaryHandoffOrigin
        ? handoff?.isSerial
        : matchingLibraryRow?.isSerial,
  );
  // The detail request failed and nothing trustworthy came with the handoff:
  // the bottom actions would act on unknown metadata, so keep them inert.
  const detailUnavailable =
    !isLocalOnly && !matchedBookInfo && Boolean(errorMsg) && !(inLibrary && bookHash);

  const remoteCoverUrl =
    matchedBookInfo?.coverUrl ||
    activeOrigin?.coverUrl ||
    (isPrimaryHandoffOrigin ? handoff?.coverUrl : undefined);
  const proxiedCover = useDiscoverCover(
    activeOrigin?.sourceId ?? '',
    isLocalOnly ? undefined : remoteCoverUrl,
    'high',
  );
  const coverSrc = isLocalOnly ? (localBook?.coverImageUrl ?? null) : proxiedCover;
  const showCover = Boolean(coverSrc) && !coverError;
  useEffect(() => setCoverError(false), [coverSrc]);
  const kindLabels = useMemo(() => splitKindLabels(displayKind), [displayKind]);

  const sessionUser = bookroomSession.getSession?.()?.user ?? null;
  // Hide admin-only Full re-scrape for non-admin accounts. When no session is mounted
  // (e.g. isolated unit tests without Auth/session storage), defer to server enforcement.
  const canRescrape = sessionUser ? Boolean(sessionUser.isAdmin) : true;

  const syncImportedBookToStore = useCallback(
    async (
      res: Partial<DiscoverImportResult> & { hash?: string; oldHash?: string },
    ): Promise<Book | null> => {
      const nextHash = res.bookHash || res.hash;
      if (!nextHash) return null;
      invalidateServerSyncBookCache(nextHash);
      const hashSwapped = Boolean(res.oldHash && res.oldHash !== nextHash);
      if (hashSwapped && res.oldHash) {
        invalidateServerSyncBookCache(res.oldHash);
      }

      const getStore = () =>
        typeof useLibraryStore.getState === 'function' ? useLibraryStore.getState() : null;
      const initialStore = getStore();
      if (!initialStore) return null;
      const prior =
        initialStore.getBookByHash(nextHash) ??
        (res.oldHash ? initialStore.getBookByHash(res.oldHash) : undefined);
      const oldBookForLocalCleanup =
        hashSwapped && res.oldHash ? initialStore.getBookByHash(res.oldHash) : undefined;

      let bookRow = res.book
        ? normalizeImportedBookPayload(res.book, res, {
            title: displayName,
            author: displayAuthor,
            format: res.format,
            prior,
          })
        : null;
      if (!bookRow) {
        const fetched = await fetchServerSyncBook(nextHash);
        if (fetched) {
          const definedFetched = stripUndefinedFields(fetched);
          bookRow = {
            ...(prior ?? {}),
            ...definedFetched,
            hash: nextHash,
          } as Book;
          if (hashSwapped) {
            delete bookRow.downloadedAt;
            delete bookRow.coverImageUrl;
          }
        }
      }
      if (!bookRow) return null;

      bookRow.remote = 'bookroom';
      if (res.isSerial !== undefined) {
        bookRow.isSerial = res.isSerial;
      } else if (prior?.isSerial !== undefined && bookRow.isSerial === undefined) {
        bookRow.isSerial = prior.isSerial;
      }
      if (bookRow.format === 'LEGADOAUDIO' && res.workId) {
        bookRow.filePath = makeLegadoAudioFilePath(res.workId);
        bookRow.metadata = {
          title: bookRow.metadata?.title ?? bookRow.title,
          author: bookRow.metadata?.author ?? bookRow.author,
          language: bookRow.metadata?.language ?? '',
          ...(bookRow.metadata ?? {}),
          workId: res.workId,
          filePath: makeLegadoAudioFilePath(res.workId),
          ...(res.chapterCount ? { chapterCount: res.chapterCount } : {}),
        };
      }
      if (res.metaHash && prior?.metaHash && res.metaHash !== prior.metaHash) {
        clearServerBookCoverCache();
      }
      if (res.metaHash) {
        bookRow.metaHash = res.metaHash;
      }
      if (!bookRow.coverImageUrl && appService) {
        bookRow.coverImageUrl = await appService
          .generateCoverImageUrl(bookRow)
          .catch(() => bookRow?.coverImageUrl ?? '');
      }
      // Clean up ONLY the local cached file for the superseded hash; never delete cloud copies.
      if (hashSwapped && oldBookForLocalCleanup && typeof appService?.deleteBook === 'function') {
        await appService.deleteBook(oldBookForLocalCleanup, 'local').catch(() => {});
      }

      // Read fresh library store state AFTER all awaits so concurrent syncs are never overwritten.
      const freshStore = getStore();
      if (!freshStore) return bookRow;

      if (hashSwapped && res.oldHash) {
        clearServerBookCoverCache();
        const filtered = freshStore.library.filter((b) => b.hash !== res.oldHash);
        freshStore.setLibrary(filtered);
      }
      const importedSize =
        res.book && typeof (res.book as { size?: unknown }).size === 'number'
          ? (res.book as { size: number }).size
          : undefined;
      if (typeof importedSize === 'number' && Number.isFinite(importedSize) && importedSize > 0) {
        registerBookSourceMeta(bookRow, {
          sourceId: PRIMARY_SOURCE_ID,
          size: importedSize,
        });
      }
      await freshStore.upsertBook(envConfig, bookRow);
      return bookRow;
    },
    [appService, displayAuthor, displayName, envConfig],
  );

  const performImport = useCallback(
    async (format: 'epub' | 'txt' | 'audio', openAfter: boolean) => {
      if (!activeOrigin?.sourceId || !activeOrigin.bookUrl) return;
      const originSourceId = activeOrigin.sourceId;
      const originBookUrl = activeOrigin.bookUrl;
      const originSnapshot = activeOrigin;
      importAbortRef.current?.abort();
      recoveryAbortRef.current?.abort();
      recoveryAbortRef.current = null;
      const controller = new AbortController();
      importAbortRef.current = controller;
      const originKeySnapshot = `${originSourceId}:${originBookUrl}`;
      const isCurrent = () =>
        mountedRef.current && activeOriginKeyRef.current === originKeySnapshot;
      const metadataHint = buildMetadataHint(
        matchedBookInfo,
        originSnapshot,
        handoff,
        isPrimaryHandoffOrigin,
      );
      setBusyAction(openAfter ? 'read' : format === 'txt' ? 'txt' : 'import');
      setErrorMsg(null);
      setErrorInfo(null);
      setNotice(null);
      setImportProgress(null);
      let importCommitted = false;
      try {
        const res = await importDiscoverBook(
          {
            sourceId: originSourceId,
            bookUrl: originBookUrl,
            format,
            ...(metadataHint ? { metadataHint } : {}),
          },
          {
            onProgress: (p: DiscoverImportProgress) => {
              if (isCurrent() && !controller.signal.aborted) {
                setImportProgress(p);
              }
            },
            signal: controller.signal,
          },
        );
        if (controller.signal.aborted || !isCurrent()) return;
        importCommitted = true;
        const importedHash = res.bookHash || res.hash;
        await syncImportedBookToStore({ ...res, hash: importedHash });
        if (controller.signal.aborted || !isCurrent()) return;
        setLoadedOriginKey(originKeySnapshot);
        setBookInfo((prev) =>
          prev
            ? {
                ...prev,
                inLibrary: true,
                bookHash: importedHash,
                workId: res.workId || prev.workId,
                format: res.format || format,
                isSerial: res.isSerial ?? (format === 'epub' && !isFileSource),
              }
            : prev,
        );
        if (openAfter && importedHash) {
          if (format === 'audio' || res.format?.toUpperCase() === 'LEGADOAUDIO') {
            navigateToPlayer(router, importedHash);
            return;
          }
          let unsubProgress: (() => void) | undefined;
          try {
            unsubProgress = bookroomOpenBook.subscribeBookDownloadProgress?.(
              importedHash,
              (progress) => {
                if (isCurrent() && !controller.signal.aborted) {
                  setImportProgress({
                    stage: 'download',
                    current: progress.progress,
                    total: progress.total,
                    message: '',
                  });
                }
              },
            );
          } catch {}
          let ready: Book | null = null;
          try {
            ready = await awaitWithAbort(
              bookroomOpenBook.ensureBookRoomBookOnDevice(
                envConfig,
                importedHash,
                undefined,
                controller.signal,
              ),
              controller.signal,
            );
          } finally {
            unsubProgress?.();
          }
          if (controller.signal.aborted) {
            const abortErr = new Error('Aborted');
            abortErr.name = 'AbortError';
            throw abortErr;
          }
          if (!isCurrent()) return;
          if (!ready) {
            const message = _('Unable to open book');
            setErrorMsg(message);
            void eventDispatcher.dispatch('toast', { type: 'error', message });
            return;
          }
          navigateToReader(router, [importedHash]);
        } else {
          setNotice(_('Added to bookshelf'));
        }
      } catch (err) {
        if (controller.signal.aborted || (err as Error)?.name === 'AbortError') {
          if (!isCurrent()) return;
          if (importCommitted) {
            setNotice(_('Download cancelled'));
            return;
          }
          // Verify actual server state in case import completed just before abort landed.
          const recoveryController = new AbortController();
          recoveryAbortRef.current = recoveryController;
          let settledInLibrary = false;
          try {
            const latestInfo = await awaitWithAbort(
              fetchDiscoverBookInfo(
                originSnapshot.sourceId,
                originSnapshot.bookUrl ?? '',
                recoveryController.signal,
              ),
              recoveryController.signal,
            );
            if (recoveryController.signal.aborted || !isCurrent()) return;
            if (latestInfo.inLibrary && latestInfo.bookHash) {
              settledInLibrary = true;
              setLoadedOriginKey(originKeySnapshot);
              setBookInfo(latestInfo);
              invalidateServerSyncBookCache(latestInfo.bookHash);
              const fetched = await fetchServerSyncBook(latestInfo.bookHash);
              if (recoveryController.signal.aborted || !isCurrent()) return;
              if (fetched && typeof useLibraryStore.getState === 'function') {
                await useLibraryStore.getState().upsertBook(envConfig, fetched);
              }
              if (recoveryController.signal.aborted || !isCurrent()) return;
              setNotice(_('Added to bookshelf'));
            }
          } catch {
            if (recoveryController.signal.aborted || !isCurrent()) return;
          } finally {
            if (recoveryAbortRef.current === recoveryController) {
              recoveryAbortRef.current = null;
            }
          }
          if (!settledInLibrary && isCurrent()) {
            setNotice(_('Import cancelled'));
          }
          return;
        }
        if (!isCurrent()) return;
        const message = friendlyErrorMessage(_, err);
        const code = err instanceof DiscoverApiError ? err.code : undefined;
        setErrorMsg(message);
        setErrorInfo(err);
        if ((code === 'not_found' || code === 'not-found') && matchedBookInfo?.inLibrary) {
          setNotice(_('Already in library'));
        } else {
          void eventDispatcher.dispatch('toast', { type: 'error', message });
        }
        requestAnimationFrame(() => alertRef.current?.scrollIntoView?.({ block: 'nearest' }));
      } finally {
        if (importAbortRef.current === controller) {
          importAbortRef.current = null;
          if (mountedRef.current) {
            setBusyAction(null);
            setImportProgress(null);
          }
        }
      }
    },
    [
      activeOrigin,
      matchedBookInfo,
      handoff,
      isPrimaryHandoffOrigin,
      isFileSource,
      router,
      _,
      envConfig,
      syncImportedBookToStore,
    ],
  );

  const cancelImport = useCallback(() => {
    recoveryAbortRef.current?.abort();
    importAbortRef.current?.abort();
  }, []);

  const handleAddToBookshelf = useCallback(() => {
    if (inLibrary) return;
    void performImport(isAudioBook ? 'audio' : 'epub', false);
  }, [inLibrary, isAudioBook, performImport]);

  const handleStartReading = useCallback(async () => {
    if (inLibrary && bookHash) {
      if (isAudioBook) {
        navigateToPlayer(router, bookHash);
        return;
      }
      importAbortRef.current?.abort();
      recoveryAbortRef.current?.abort();
      recoveryAbortRef.current = null;
      const controller = new AbortController();
      importAbortRef.current = controller;
      const originKeySnapshot = activeOriginKeyRef.current;
      const isCurrent = () =>
        mountedRef.current && activeOriginKeyRef.current === originKeySnapshot;
      setBusyAction('read');
      setErrorMsg(null);
      setErrorInfo(null);
      setNotice(null);
      setImportProgress(null);
      // The row can be in the shelf while its file is not yet on this device
      // (it was imported on another client). Fetch it before navigating, or
      // the reader would open on a missing file.
      let unsubProgress: (() => void) | undefined;
      try {
        try {
          unsubProgress = bookroomOpenBook.subscribeBookDownloadProgress?.(bookHash, (progress) => {
            if (isCurrent() && !controller.signal.aborted) {
              setImportProgress({
                stage: 'download',
                current: progress.progress,
                total: progress.total,
                message: '',
              });
            }
          });
        } catch {}
        const ready = await awaitWithAbort(
          bookroomOpenBook.ensureBookRoomBookOnDevice(
            envConfig,
            bookHash,
            undefined,
            controller.signal,
          ),
          controller.signal,
        );
        if (controller.signal.aborted) {
          const abortErr = new Error('Aborted');
          abortErr.name = 'AbortError';
          throw abortErr;
        }
        if (!isCurrent()) return;
        if (!ready) {
          const message = _('Unable to open book');
          setErrorMsg(message);
          void eventDispatcher.dispatch('toast', { type: 'error', message });
          return;
        }
      } catch (err) {
        if (controller.signal.aborted || (err as Error)?.name === 'AbortError') {
          if (isCurrent()) setNotice(_('Download cancelled'));
          return;
        }
        if (!isCurrent()) return;
        const message = friendlyErrorMessage(_, err);
        setErrorMsg(message);
        void eventDispatcher.dispatch('toast', { type: 'error', message });
        return;
      } finally {
        unsubProgress?.();
        if (importAbortRef.current === controller) {
          importAbortRef.current = null;
          if (mountedRef.current) {
            setBusyAction(null);
            setImportProgress(null);
          }
        }
      }
      if (isCurrent()) {
        navigateToReader(router, [bookHash]);
      }
      return;
    }
    await performImport(isAudioBook ? 'audio' : 'epub', true);
  }, [inLibrary, bookHash, isAudioBook, envConfig, router, _, performImport]);

  const handleCheckUpdate = useCallback(async () => {
    if (!workId) return;
    const originKeySnapshot = activeOriginKeyRef.current;
    const isCurrent = () => mountedRef.current && activeOriginKeyRef.current === originKeySnapshot;
    setBusyAction('update');
    setErrorMsg(null);
    setNotice(null);
    try {
      const res = await checkWorkUpdate(workId);
      let synced: Book | null = null;
      if (res.hash) {
        synced = await syncImportedBookToStore({
          hash: res.hash,
          oldHash: res.oldHash,
          workId,
          isSerial: res.isSerial,
          metaHash: res.metaHash,
        });
      }
      if (!isCurrent()) return;
      if (res.hash && !synced) {
        setErrorMsg(_('Operation failed'));
      } else {
        setNotice(
          res.addedCount > 0
            ? _('Updated {{count}} new chapters', { count: res.addedCount })
            : _('Already up to date'),
        );
      }
      await loadInfo();
    } catch (err) {
      if (isCurrent()) {
        setErrorMsg(friendlyErrorMessage(_, err));
      }
    } finally {
      if (mountedRef.current) {
        setBusyAction(null);
      }
    }
  }, [workId, _, loadInfo, syncImportedBookToStore]);

  const handleConfirmRescrape = useCallback(async () => {
    if (!workId) return;
    const originKeySnapshot = activeOriginKeyRef.current;
    const isCurrent = () => mountedRef.current && activeOriginKeyRef.current === originKeySnapshot;
    setConfirmRescrape(false);
    setBusyAction('rescrape');
    setErrorMsg(null);
    setNotice(null);
    try {
      const res = await rescrapeWork(workId);
      await syncImportedBookToStore(res);
      if (!isCurrent()) return;
      setNotice(_('Full re-scrape completed'));
      await loadInfo();
    } catch (err) {
      if (isCurrent()) {
        setErrorMsg(friendlyErrorMessage(_, err));
      }
    } finally {
      if (mountedRef.current) {
        setBusyAction(null);
      }
    }
  }, [workId, _, loadInfo, syncImportedBookToStore]);

  const handleSelectOrigin = useCallback(
    async (origin: DiscoverOriginHit) => {
      const originKey = `${origin.sourceId}:${origin.bookUrl ?? ''}`;
      const isChanged =
        origin.sourceId !== activeOrigin?.sourceId || origin.bookUrl !== activeOrigin?.bookUrl;
      if (isAudioBook && inLibrary && workId && isChanged && origin.bookUrl) {
        switchOriginAbortRef.current?.abort();
        const controller = new AbortController();
        switchOriginAbortRef.current = controller;
        const originKeySnapshot = activeOriginKeyRef.current;
        const isCurrent = () =>
          mountedRef.current &&
          !controller.signal.aborted &&
          switchOriginAbortRef.current === controller &&
          activeOriginKeyRef.current === originKeySnapshot;
        setSwitchingOriginKey(originKey);
        setErrorMsg(null);
        setNotice(null);
        try {
          const manifest = await awaitWithAbort(
            switchWorkAudioSource(
              workId,
              {
                sourceId: origin.sourceId,
                bookUrl: origin.bookUrl,
              },
              controller.signal,
            ),
            controller.signal,
          );
          if (!isCurrent()) return;
          const storeState =
            typeof useLibraryStore.getState === 'function' ? useLibraryStore.getState() : null;
          const existing = bookHash ? storeState?.getBookByHash(bookHash) : undefined;
          if (existing) {
            const now = Date.now();
            await useLibraryStore.getState().upsertBook(envConfig, {
              ...existing,
              filePath: makeLegadoAudioFilePath(manifest.workId),
              metadata: {
                title: existing.metadata?.title ?? manifest.title,
                author: existing.metadata?.author ?? manifest.author ?? '',
                language: existing.metadata?.language ?? '',
                ...(existing.metadata ?? {}),
                workId: manifest.workId,
                filePath: makeLegadoAudioFilePath(manifest.workId),
                sourceId: manifest.sourceId,
                chapterCount: manifest.totalChapters,
              },
              updatedAt: now,
              metadataUpdatedAt: now,
            });
          }
          if (!isCurrent()) return;
          setNotice(
            _('Switched source to {{name}}', { name: origin.sourceName || origin.sourceId }),
          );
        } catch (err) {
          if (
            controller.signal.aborted ||
            (err as Error)?.name === 'AbortError' ||
            !mountedRef.current
          ) {
            return;
          }
          setErrorMsg(friendlyErrorMessage(_, err));
          return;
        } finally {
          if (switchOriginAbortRef.current === controller) {
            switchOriginAbortRef.current = null;
            if (mountedRef.current) {
              setSwitchingOriginKey(null);
            }
          }
        }
      }
      if (!mountedRef.current) return;
      infoAbortRef.current?.abort();
      setBookInfo(null);
      setLoadedOriginKey('');
      setErrorMsg(null);
      setErrorInfo(null);
      if (!(isAudioBook && inLibrary && workId && isChanged)) {
        setNotice(null);
      }
      setActiveOrigin(origin);
      setOriginDialogOpen(false);
      const params = new URLSearchParams({
        source: origin.sourceId,
        url: origin.bookUrl ?? '',
      });
      if (paramKey) params.set('key', paramKey);
      if (paramMedia) params.set('media', paramMedia);
      router.replace(`/book?${params.toString()}`);
    },
    [
      activeOrigin,
      bookHash,
      envConfig,
      inLibrary,
      isAudioBook,
      paramKey,
      paramMedia,
      router,
      workId,
      _,
    ],
  );

  const hasOverflowMenu = !isLocalOnly;
  // Only stage reports that actually count work get a bar; `book_info`, `toc`
  // and `packaging` report no usable total, so they spin instead of showing a
  // half-filled determinate bar.
  const importDeterminate = Boolean(
    importProgress && importProgress.total > 0 && importProgress.stage !== 'packaging',
  );
  const importStageKey = importProgress ? IMPORT_STAGE_LABEL[importProgress.stage] : undefined;
  const importStageLabel = !importProgress
    ? ''
    : importProgress.stage === 'chapters' && importStageKey
      ? _(importStageKey, { current: importProgress.current, total: importProgress.total })
      : importStageKey
        ? _(importStageKey)
        : importProgress.message || _('Importing...');

  return (
    <div className='bg-base-100 text-base-content flex min-h-dvh flex-col font-sans'>
      <LegadoToolbar
        title={_('Book information')}
        backHref='/discover'
        menu={
          hasOverflowMenu ? (
            <>
              {!isFileSource && !isAudioBook && (
                <MenuItem
                  label={_('Import as TXT snapshot')}
                  disabled={Boolean(busyAction) || loading || detailUnavailable}
                  onClick={() => void performImport('txt', false)}
                />
              )}
              {inLibrary && (isSerial || isAudioBook) && workId && (
                <>
                  <MenuItem
                    label={_('Refresh')}
                    Icon={RiRefreshLine}
                    disabled={Boolean(busyAction)}
                    onClick={() => void handleCheckUpdate()}
                  />
                  {canRescrape && (
                    <MenuItem
                      label={_('Full re-scrape')}
                      disabled={Boolean(busyAction)}
                      onClick={() => setConfirmRescrape(true)}
                    />
                  )}
                </>
              )}
            </>
          ) : undefined
        }
      />

      <main
        className='mx-auto flex w-full max-w-3xl flex-1 flex-col'
        style={{
          paddingBottom: safeAreaInsets?.bottom
            ? `calc(6rem + ${safeAreaInsets.bottom}px)`
            : '6rem',
        }}
      >
        {/* Blurred cover backdrop + header (Legado activity_book_info) */}
        <section className='bg-base-200/70 relative overflow-hidden px-4 py-5'>
          {coverSrc && (
            <img
              src={coverSrc}
              alt=''
              aria-hidden='true'
              className='eink:hidden pointer-events-none absolute inset-0 h-full w-full scale-110 object-cover opacity-20 blur-2xl'
            />
          )}
          <div className='relative flex gap-4'>
            <div className='bg-base-300 relative h-36 w-24 shrink-0 overflow-hidden rounded-md shadow-sm'>
              {showCover ? (
                /* eslint-disable-next-line @next/next/no-img-element */
                <img
                  src={coverSrc ?? undefined}
                  alt=''
                  onError={() => setCoverError(true)}
                  className='h-full w-full object-cover'
                />
              ) : (
                <div className='text-base-content/30 flex h-full w-full items-center justify-center'>
                  <RiBookOpenLine className='h-8 w-8' />
                </div>
              )}
            </div>

            <div className='flex min-w-0 flex-1 flex-col justify-between gap-1.5'>
              <div>
                {(displayName || loading || errorMsg) && (
                  <h2 className='line-clamp-2 text-lg font-bold leading-snug'>
                    {displayName || (errorMsg ? _('Unable to load book') : _('Loading...'))}
                  </h2>
                )}
                {displayAuthor && (
                  <p className='text-base-content/75 mt-1 truncate text-sm'>
                    {_('Author: {{author}}', { author: displayAuthor })}
                  </p>
                )}
              </div>

              {(isAudioBook || kindLabels.length > 0) && (
                <div className='flex flex-wrap gap-1'>
                  {isAudioBook && (
                    <span className='badge badge-sm badge-secondary eink:badge-outline'>
                      {_('Audio')}
                    </span>
                  )}
                  {kindLabels.map((tag) => (
                    <span key={tag} className='badge badge-sm badge-ghost bg-base-100/80'>
                      {tag}
                    </span>
                  ))}
                </div>
              )}

              {displaySourceName && (
                <div className='flex flex-wrap items-center gap-2 text-xs'>
                  <span className='text-base-content/70 truncate'>
                    {_('Origin: {{origin}}', { origin: displaySourceName })}
                  </span>
                  {switchableOrigins.length > 1 && (
                    <button
                      type='button'
                      className='btn btn-xs btn-outline gap-1'
                      onClick={() => setOriginDialogOpen(true)}
                      disabled={Boolean(busyAction)}
                    >
                      <RiSwapLine className='h-3.5 w-3.5' />
                      {_('Change Origin')}
                    </button>
                  )}
                </div>
              )}
            </div>
          </div>
        </section>

        {/* Latest chapter + notices + intro */}
        <section className='flex flex-col gap-3 px-4 py-4'>
          {displayLatest && (
            <div className='border-base-200 border-b pb-3 text-sm'>
              <span className='text-base-content/80'>
                {_('Latest: {{chapter}}', { chapter: displayLatest })}
              </span>
            </div>
          )}

          {(importProgress ||
            busyAction === 'import' ||
            busyAction === 'read' ||
            busyAction === 'txt') && (
            <div className='bg-base-200 flex flex-col gap-1.5 rounded-lg p-3 text-xs'>
              <div className='flex items-center justify-between gap-2'>
                <span className='flex min-w-0 items-center gap-2'>
                  {!importDeterminate && (
                    <span className='loading loading-spinner loading-xs shrink-0' />
                  )}
                  <span className='truncate'>
                    {importStageLabel ||
                      (busyAction === 'read' ? _('Preparing book...') : _('Importing...'))}
                  </span>
                </span>
                <span className='flex shrink-0 items-center gap-2'>
                  {importProgress?.stage === 'download'
                    ? (importProgress.current > 0 || importProgress.total > 0) && (
                        <span className='tabular-nums'>
                          {importProgress.total > 0
                            ? `${formatBytes(importProgress.current)} / ${formatBytes(importProgress.total)}`
                            : formatBytes(importProgress.current)}
                        </span>
                      )
                    : importProgress &&
                      importProgress.total > 0 && (
                        <span className='tabular-nums'>
                          {importProgress.current}/{importProgress.total}
                        </span>
                      )}
                  <button type='button' className='btn btn-ghost btn-xs' onClick={cancelImport}>
                    {_('Cancel')}
                  </button>
                </span>
              </div>
              {importDeterminate && importProgress && (
                <progress
                  className='progress progress-primary w-full'
                  value={importProgress.current}
                  max={importProgress.total}
                />
              )}
            </div>
          )}

          {notice && (
            <div className='alert alert-success py-2 text-sm' role='status'>
              <span>{notice}</span>
            </div>
          )}

          {errorMsg && (
            <div ref={alertRef} className='alert alert-error py-2 text-sm' role='alert'>
              <div className='flex min-w-0 flex-1 flex-col gap-1'>
                <span>{errorMsg}</span>
                {needsSourceLogin && (
                  <span className='text-xs'>
                    {_('This source needs a login; see the source manager.')}
                  </span>
                )}
              </div>
              {!isLocalOnly && (
                <button
                  type='button'
                  className='btn btn-ghost btn-xs'
                  onClick={() => void loadInfo()}
                >
                  {_('Retry')}
                </button>
              )}
            </div>
          )}

          {loading && !displayIntro ? (
            <div className='flex items-center gap-2 py-4 text-sm opacity-70'>
              <span className='loading loading-spinner loading-sm' />
              <span>{_('Loading...')}</span>
            </div>
          ) : (
            <div className='text-base-content/85 whitespace-pre-line text-sm leading-relaxed'>
              {displayIntro || _('No description')}
            </div>
          )}
        </section>
      </main>

      {/* Bottom sticky bar */}
      <footer
        className='border-base-200 bg-base-100 eink:border-base-content fixed inset-x-0 bottom-0 z-20 border-t'
        style={{
          paddingBottom: safeAreaInsets?.bottom ? `${safeAreaInsets.bottom}px` : undefined,
        }}
      >
        <div className='mx-auto flex max-w-3xl items-center gap-3 px-4 py-3'>
          {isLocalOnly ? (
            <button
              type='button'
              className='btn btn-primary flex-1'
              disabled={!bookHash || Boolean(busyAction)}
              onClick={handleStartReading}
            >
              {busyAction === 'read' && <span className='loading loading-spinner loading-xs' />}
              {isAudioBook ? _('Start listening') : _('Start reading')}
            </button>
          ) : (
            <>
              <button
                type='button'
                className={clsx('btn flex-1', inLibrary ? 'btn-ghost bg-base-200' : 'btn-outline')}
                disabled={
                  inLibrary ||
                  Boolean(busyAction) ||
                  loading ||
                  detailUnavailable ||
                  (needsSourceLogin && !inLibrary)
                }
                title={
                  needsSourceLogin && !inLibrary
                    ? _('This source needs a login; see the source manager.')
                    : undefined
                }
                onClick={handleAddToBookshelf}
              >
                {busyAction === 'import' && <span className='loading loading-spinner loading-xs' />}
                {inLibrary ? (
                  <>
                    <RiCheckLine className='h-4 w-4' />
                    {_('In Bookshelf')}
                  </>
                ) : isFileSource ? (
                  _('Download')
                ) : (
                  _('Add to Bookshelf')
                )}
              </button>
              <button
                type='button'
                className='btn btn-primary flex-1'
                disabled={Boolean(busyAction) || (loading && !bookHash) || detailUnavailable}
                onClick={handleStartReading}
              >
                {busyAction === 'read' && <span className='loading loading-spinner loading-xs' />}
                {isAudioBook ? _('Start listening') : _('Start reading')}
              </button>
            </>
          )}
        </div>
      </footer>

      {/* Change Origin dialog (only carried origins) */}
      <Dialog
        isOpen={originDialogOpen}
        title={_('Change Origin')}
        onClose={() => {
          if (!switchingOriginKey) setOriginDialogOpen(false);
        }}
        boxClassName='max-w-md'
      >
        <ul className='divide-base-200 max-h-80 divide-y overflow-y-auto p-2'>
          {switchableOrigins.map((origin) => {
            const originKey = `${origin.sourceId}:${origin.bookUrl ?? ''}`;
            const isCurrent =
              activeOrigin?.sourceId === origin.sourceId &&
              activeOrigin?.bookUrl === origin.bookUrl;
            const isSwitching = switchingOriginKey === originKey;
            return (
              <li key={originKey}>
                <button
                  type='button'
                  disabled={Boolean(switchingOriginKey)}
                  className={clsx(
                    'hover:bg-base-200 flex w-full items-center justify-between gap-2 rounded-lg px-3 py-2.5 text-start',
                    isCurrent && 'bg-base-200/80 font-semibold',
                  )}
                  onClick={() => void handleSelectOrigin(origin)}
                >
                  <div className='min-w-0 flex-1'>
                    <div className='truncate text-sm'>{origin.sourceName}</div>
                    {origin.lastChapter && (
                      <div className='text-base-content/60 truncate text-xs'>
                        {origin.lastChapter}
                      </div>
                    )}
                  </div>
                  {isSwitching ? (
                    <span className='loading loading-spinner loading-xs shrink-0' />
                  ) : isCurrent ? (
                    <RiCheckLine className='text-primary h-4 w-4 shrink-0' />
                  ) : null}
                </button>
              </li>
            );
          })}
        </ul>
      </Dialog>

      {/* Full re-scrape confirmation */}
      <Dialog
        isOpen={confirmRescrape}
        title={_('Full re-scrape')}
        onClose={() => setConfirmRescrape(false)}
        boxClassName='max-w-sm'
      >
        <div className='flex flex-col gap-4 p-4'>
          <p className='text-sm'>
            {_('Re-download every chapter and re-apply replacement rules?')}
          </p>
          <div className='flex justify-end gap-2'>
            <button
              type='button'
              className='btn btn-ghost btn-sm'
              onClick={() => setConfirmRescrape(false)}
            >
              {_('Cancel')}
            </button>
            <button
              type='button'
              className='btn btn-warning btn-sm'
              onClick={() => void handleConfirmRescrape()}
            >
              {_('OK')}
            </button>
          </div>
        </div>
      </Dialog>
    </div>
  );
}

export default function BookDetailPage() {
  return (
    <Suspense
      fallback={
        <div className='flex min-h-dvh items-center justify-center'>
          <span className='loading loading-spinner loading-md' />
        </div>
      }
    >
      <BookDetailContent />
    </Suspense>
  );
}
