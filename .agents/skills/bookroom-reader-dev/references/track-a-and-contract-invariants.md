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
- **Web Build & SW**: `apps/readest-app/package.json` `build-web` uses `next build --webpack` so `@serwist/next` emits `out/sw.js` (`~82K`). Run with `unset NODE_OPTIONS` on `>= 8 GiB` RAM containers with `experimental.webpackMemoryOptimizations: true`.

## 2. Track A2 — Library Grid & Streaming Search (`edf2fb1e1` + `02be37340`)

- **Zero-Cascade Grid Renders**:
  - `useDirectTransferProgressStore` & `useBookDownloadProgress(hash)` (`src/store/transferStore.ts`) isolate direct/queued progress updates to `BookTransferOverlay` & `BookTransferActionButton` inside `BookItem.tsx`.
  - `library/page.tsx` does NOT keep `booksTransferProgress` React state; `Bookshelf.tsx` does NOT subscribe to `useTransferStore((s) => s.transfers)`.
  - `BookItem`, `BookshelfItem`, `GroupItem`, and `RecentSlide` are wrapped in `React.memo`; `groupSelectedBooks` (`Bookshelf.tsx`) and `handleSetSelectMode` / `handleBookDelete*` (`library/page.tsx`) are memoized via `useCallback`/`useMemo`.
- **Stateful Worker WorkGrouper (`O(k)` per NDJSON flush)**:
  - `IncrementalWorkGrouper` (`src/services/search/workGrouping.ts`) maintains persistent `slots`, `indexByKey`, `authoredSlotsByTitleKey`, and `anonSlotsByTitleKey` maps across `appendBatch()` calls (`mergeCandidatesIntoWorks` delegates directly to it — zero duplicated logic).
  - `src/workers/work-grouping.worker.ts` + `src/services/search/workGrouperClient.ts` run `IncrementalWorkGrouper` + `rankWorksByRelevance` off-thread in browsers (auto-rehydrating WeakMap metadata via `rehydrateAggregatedWork`) and fall back transparently to synchronous `IncrementalWorkGrouper` when `Worker` is undefined (SSR/happy-dom).
- **Product Decision 4 Viewport Pinning**:
  - **Forbidden**: NEVER add `pendingRerankCount`, `scrollerScrolledDeep`, or `search-rerank-banner` (`useServerBookSearch.precision.test.tsx`, `BookshelfStreamSearchControls.test.tsx`).
  - **Mechanism**: `BookshelfStream.tsx` tags items with `data-work-key`, updates `pinnedWorkKeys` (`src/services/search/pinnedWorks.ts`), and anchors `VirtuosoShelf` scroll index via `useLayoutEffect` when `searchActive && (scrollTop > 0 || hoveredWorkKey)`.

## 3. Track A3 Stage 1 — TXT Cache & Consolidated Search DB (`7b6227728` + `02be37340`)

- **Stage 1 Only (Zero CFI Drift)**: `src/utils/txtEpubCache.ts` caches converted EPUBs keyed by `(bookHash, TXT_CONVERTER_VERSION = 1)` in Web OPFS (`txt-epub-cache/`) or Tauri `appCacheDir`, returning `{ file, nativeFilePath }` into `DocumentLoader.open()` (`src/libs/document.ts`) so Tauri hits `tryNativePrefetchEpub`. Do NOT replace with synthetic section stubs (Stage 2 breaks CFI compatibility).
- **Consolidated `library_search.db`**:
  - `src/services/database/migrations/index.ts` & `src/services/librarySearchIndex.ts`: consolidated `library_search.db` (`SEARCH_INDEX_VERSION = 3`) under `'Books'` with composite `(book_hash, ...)` PKs, `runSerializedDbWrite` per-DB write mutex, `50`-section batched `BEGIN`/`COMMIT` transactions (`librarySearchService.ts`), and `deleteSearchIndexBook` per-book isolation when a missing book has no local file.
  - **2 KiB / `4,096`-bit 2-gram Bloom (`ngram_bloom BLOB`)**: 512 bytes per `2,048`-char chunk of `folded` text (`k = 3`). Strictly gated on `contains`/`whole-words` with `folded.length >= 2` (1-char, `regex`, `fuzzy`, `nearby-words`, and unaligned/null blobs bypass or fail open; adjacent chunk overlap handled accurately).
  - **Backups**: `backupService.ts` explicitly excludes `library_search.db*` (`-wal`/`-shm`/`-journal`) in `isRebuildableIndex` alongside rebuildable `<hash>/search.db*`.

## 4. Track A4 — `Book.coverHash`, CacheStorage LRU & Cover Queue (`22ed4b756` + `02be37340`)

- **Immutable Query Parameters**: Propagate `Book.coverHash` across `serverBookToBook`, `SearchCandidate`, `workGrouping.ts`, `importPipeline.ts`, `BookCover.tsx`, and `BookCoverViewer.tsx`. Primary covers request `?v=<coverHash>&w=320` on shelves and `width: 0` (full-res) in `BookCoverViewer`.
- **Caching & Concurrency**:
  - `SERVER_COVER_CACHE_MAX = 2_000` for in-memory Blob URL LRU (`serverCoverCache`) and the shared persistent `CacheStorage` (`readest-covers-v1`, namespaced per `accountScope` = `${userId}@${baseUrl}`). `onAccountReset` calls `clearServerBookCoverCache()`, clearing in-memory Blob URLs/in-flight/meta/queue while persistent `CacheStorage` relies on `accountScope` isolation.
  - Shared `createCoverQueue` (`src/services/bookroom/coverQueue.ts`): 6-slot priority queue in `api.ts` (`'high'` viewport, `'low'` preview), 5-slot queue in `externalClient.ts`. Aborted signals purge pending entries before claiming a slot.
  - `getOrCreateInFlightCoverFetch` validates `(expectedCoverHash, expectedWidth)` against `serverCoverCache` and keys `serverCoverInFlight` by `${sourceId}:${hash}:${coverHash ?? ''}:${width ?? ''}`.
