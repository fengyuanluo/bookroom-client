# Track A1–A4 & Contract Invariants Reference

Technical specification and regression guardrails for commits `066ace80b..02be37340` above `9e44fe220`.

## 1. Track A1 — Bundle Splitting, Cold Start & Service Worker (`066ace80b`)

- **EnvContext & System Type Decoupling**: Keep `import type` for `EnvConfigType` and `AppService` in `src/types/system.ts` and `src/context/EnvContext.tsx`.
- **Route & Panel Lazy Loading (`next/dynamic(..., { ssr: false })`)**:
  - `SettingsDialog.tsx`: dynamically imports all 9 settings panels (`FontPanel`, `LayoutPanel`, `ThemePanel`, `IntegrationsPanel`, `ControlPanel`, `LangPanel`, `MiscPanel`, `AIPanel`, `TTSPanel`), keeping `DialogMenu` static.
  - `LangPanel.tsx`: dynamically imports `CustomDictionaries`, `CustomTranslators`, `WordLensPanel`.
  - `Providers.tsx`: mounts `CommandPalette` via `CommandPaletteMount` gated on `isOpen`.
  - `ReaderContent.tsx`: dynamically imports `SettingsDialog`, `AudiobookPairingDialog`, `HardcoverLinkDialog`, `PageboundLinkDialog`, `BookDetailModal`; `Notebook.tsx` dynamically imports `AIAssistant`.
  - `BookshelfDragDrop.tsx` + `BookshelfDragContext.tsx` + `BookshelfDragDropDnd.tsx`: isolates `@dnd-kit/*` and haptics behind `disabled` (`custom` sort check).
- **Dynamic Connector & AI Providers**:
  - `OllamaProvider.ts` & `OpenRouterProvider.ts` delegate model execution through `src/services/ai/providers/lazyModel.ts`.
  - `useHardcoverSync.ts` uses `createLazyModule` (`src/utils/lazyModule.ts`); `useBookOrbitNotesSync`, `useGrimmoryNotesSync`, `grimmoryProgressProvider`, `useReadwiseSync`, `useNotionSync`, `useObsidianSync`, and `ReadingStatsTracker` defer heavy clients via dynamic `import()`.
  - `usePageboundSync.ts` keeps static `PageboundClient` (12 KB raw, `/reader`-only) so synchronous `pushManually()` deduplication assertions stay green.
- **No Hover Menu IPC**: `BookshelfItem.tsx` does NOT call `ensureMenu()` inside `onPointerEnter`; context menus build once on open (`book-context-menu-cache.test.tsx`).
- **Web Build & SW**: `apps/readest-app/package.json` `build-web` uses `next build --webpack` so `@serwist/next` emits the service worker to `public/sw.js` (served at `/sw.js`, precaching `/offline`). Web builds **are not** a static export: `next.config.mjs` sets `output: 'export'` only for `NEXT_PUBLIC_APP_PLATFORM !== 'web'`, so the Web artifact is the Next server (`.next/standalone` under `BUILD_STANDALONE=true`) with the `src/app/api/**` + `src/pages/api/**` proxies and `src/middleware.ts`. Run with `NODE_OPTIONS=--max-old-space-size=8192` on `>= 8 GiB` RAM containers with `experimental.webpackMemoryOptimizations: true`.

## 2. Track A2 — Library Grid & Streaming Search (`edf2fb1e1` + `02be37340`)

- **Zero-Cascade Grid Renders**:
  - `useDirectTransferProgressStore` & `useBookDownloadProgress(hash)` (`src/store/transferStore.ts`) isolate direct/queued progress updates to `BookTransferOverlay` & `BookTransferActionButton` inside `BookItem.tsx`.
  - `library/page.tsx` does NOT subscribe to the transfer store beyond its own selector (`isTransferQueueOpen`); `Bookshelf.tsx` does NOT subscribe to `useTransferStore((s) => s.transfers)` and only accepts an optional `booksTransferProgress` override prop.
  - `BookItem`, `BookshelfItem`, `GroupItem`, and `RecentSlide` are wrapped in `React.memo`; `groupSelectedBooks` (`Bookshelf.tsx`) and `handleSetSelectMode` (`library/page.tsx`) are memoized via `useCallback`/`useMemo` (search handlers are debounced through `debouncedSearchUrlUpdate`, not memoized).
  - The library search modes (`all` / `books` / `text`) are owned by `library/page.tsx` (`LibrarySearchTarget` in `src/types/book.ts`) and rendered by `LibraryHeader.tsx`; `all` hands off to `UnifiedSearchResults` (`hooks/useUnifiedSearch.ts`), `text` to `LibrarySearchResults`.
- **Streaming Multi-Source Search (server-side grouping)**:
  - Work grouping/dedup/ranking moved to the BookRoom server: the client only merges SSE deltas in `mergeDiscoverSearchWorks` (`src/services/bookroom/discoverApi.ts`) using the 4-bucket order `tier → inLibrary → origins.length → key`, and drops local duplicates via `dedupeRemoteAgainstLocal` (`src/services/bookroom/unifiedSearch.ts`).
  - The old client pipeline (`src/services/search/workGrouping.ts`, `workGrouperClient.ts`, `workers/work-grouping.worker.ts`, `pinnedWorks.ts`, `useServerBookSearch.ts`, `mergeCandidatesIntoWorks`, `rankWorksByRelevance`, `rehydrateAggregatedWork`) was deleted in `40ee4fafc`. Do not reintroduce a client-side grouper/reranker for Discover.
  - Any incremental results frame with `delta: true` must be merged, never assigned over accumulated results; `progress` frames that omit `availableTotal` must keep the previous value (regression: `__tests__/bookroom/discover-round3.test.tsx`).
- **Product Decision 4 (viewport stability)**: no rerank banners or deferred-result state — no `pendingRerankCount`, `scrollerScrolledDeep`, or `search-rerank-banner` anywhere. `BookshelfStream.tsx` keeps `VirtuosoShelf` scroll state per `scrollKey` and restores it in `useLayoutEffect`, so a re-render never yanks the viewport.

## 3. Track A3 Stage 1 — TXT Cache & Consolidated Search DB (`7b6227728` + `02be37340`)

- **Stage 1 Only (Zero CFI Drift)**: `src/utils/txtEpubCache.ts` caches converted EPUBs keyed by `(bookHash, TXT_CONVERTER_VERSION = 1)` in Web OPFS (`txt-epub-cache/`) or Tauri `appCacheDir`, returning `{ file, nativeFilePath }` into `DocumentLoader.open()` (`src/libs/document.ts`) so Tauri hits `tryNativePrefetchEpub`. Do NOT replace with synthetic section stubs (Stage 2 breaks CFI compatibility).
- **Consolidated `library_search.db`**:
  - `src/services/database/migrations/index.ts` & `src/services/librarySearchIndex.ts`: consolidated `library_search.db` (`SEARCH_INDEX_VERSION = 3`) under `'Books'` with composite `(book_hash, ...)` PKs, `runSerializedDbWrite` per-DB write mutex, `50`-section batched `BEGIN`/`COMMIT` transactions (`librarySearchService.ts`), and `deleteSearchIndexBook` per-book isolation when a missing book has no local file.
  - **2 KiB / `4,096`-bit 2-gram Bloom (`ngram_bloom BLOB`)**: 512 bytes per `2,048`-char chunk of `folded` text (`k = 3`). Strictly gated on `contains`/`whole-words` with `folded.length >= 2` (1-char, `regex`, `fuzzy`, `nearby-words`, and unaligned/null blobs bypass or fail open; adjacent chunk overlap handled accurately).
  - **Backups**: `backupService.ts` explicitly excludes `library_search.db*` (`-wal`/`-shm`/`-journal`) in `isRebuildableIndex` alongside rebuildable `<hash>/search.db*`.

## 4. Track A4 — `Book.coverHash`, CacheStorage LRU & Cover Queue (`22ed4b756` + `02be37340`)

- **Immutable Query Parameters**: Propagate `Book.coverHash` (`src/types/book.ts`) through `serverBookToBook` (`src/services/bookroom/api.ts`), `BookCover.tsx`, and `BookCoverViewer.tsx`. Primary covers request `?v=<coverHash>&w=320` on shelves (`DEFAULT_THUMBNAIL_COVER_WIDTH`) and `width: 0` (full-res) in `BookCoverViewer`. Discover result covers are a separate path: `src/services/bookroom/discoverCoverLoader.ts` proxies `/api/v1/discover/cover` with its own `bookroom-discover-covers-v1` CacheStorage.
- **Caching & Concurrency**:
  - `SERVER_COVER_CACHE_MAX = 2_000` for in-memory Blob URL LRU (`serverCoverCache`) and the shared persistent `CacheStorage` (`COVER_CACHE_STORAGE_NAME = 'readest-covers-v1'`, namespaced per `accountScope` = `${userScope}@${baseUrl}`, where `userScope` falls back to `'anon'`). `onAccountReset` (wired in `AuthContext.tsx` and via `bookroomSession.onAccountReset` in `api.ts`) calls `clearServerBookCoverCache()`, clearing in-memory Blob URLs/in-flight/meta/queue while persistent `CacheStorage` relies on `accountScope` isolation.
  - `createCoverQueue` (`src/services/bookroom/coverQueue.ts`) is the single shared queue implementation: `MAX_PRIMARY_COVER_CONCURRENCY = 6` in `api.ts` (`'high'` viewport, `'low'` preview) and 6 slots again in `discoverCoverLoader.ts`. Aborted signals purge pending entries before claiming a slot.
  - `getOrCreateInFlightCoverFetch` validates `(expectedCoverHash, expectedWidth)` against `serverCoverCache` and keys `serverCoverInFlight` by `${sourceId}:${hash}:${coverHash ?? ''}:${width ?? ''}`.
