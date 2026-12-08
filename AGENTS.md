# AGENTS.md — BookRoom-Reader

Official cross-platform client for BookRoom (hard fork of `readest/readest` `main` at `4a2a7b43b`, `ADR 0009`), targeting Web static export (`BookRoom` `BOOKROOM_WEB_DIR`), Desktop (Tauri v2), Mobile (Android/iOS), and KOReader (`apps/readest.koplugin/`).

Read [BOOKROOM.md](BOOKROOM.md) before editing fork behavior, and keep repo-level docs at the root rather than modifying upstream `apps/readest-app/AGENTS.md`, `apps/readest-app/CLAUDE.md`, or `apps/readest-app/.claude/`.

## Repo-Root Rules

- **Strict Exclusions (DO NOT delete or break)**:
  - Upstream tests (unless contract-updated per `BOOKROOM.md` / `ADR 0009`–`0014`), AI / `Reedy` (`OllamaProvider`, `OpenRouterProvider`, `AIAssistant`), `apps/readest.koplugin/`, `auth_with_safari` (`src-tauri/src/macos/safari_auth.rs`), `src-tauri/src/media_proxy.rs` (`get_media_file_url`), `apps/readest-app/src/services/nodeAppService.ts`, IAP/billing/StoreKit, and all 7 retained connectors (`BookOrbit`, `Grimmory`, `Hardcover`, `Pagebound`, `Readwise`, `Notion`, `Obsidian`).
- **Contract SSoT (`check:api` / `generate:api`)**:
  - `apps/readest-app/src/services/bookroom/contract.gen.ts` is generated from `../BookRoom/api/openapi.yaml` and `../bookroom-search/api/openapi.yaml` via `apps/readest-app/scripts/generate-bookroom-contract.mjs`.
  - Root `biome.json` intentionally excludes `apps/readest-app/src/services/bookroom/contract.gen.ts` so `pnpm format:check` and `pnpm --filter @readest/readest-app check:api` stay mutually green. Never manually edit or Biome-format `contract.gen.ts`.
- **Track A Performance & Consistency Invariants (`066ace80b..02be37340`)**:
  - **A1 Code Splitting & PWA**: Keep `SettingsDialog` panels, `LangPanel` subpages, `CommandPaletteMount`, `Notebook` `AIAssistant`, `ReaderContent` dialogs, `@dnd-kit` (`BookshelfDragDropDnd`), and non-trivially sized reader connectors (`BookOrbit`, `Grimmory`, `Hardcover`, `Notion`, `Obsidian`, `Readwise`) lazily loaded; keep `react-window` (`FontDropDown.tsx`) and `virtua` (`AgentThread.tsx`); build web via `next build --webpack` (`out/sw.js` emitted by `@serwist/next`) with `webpackMemoryOptimizations: true` and `unset NODE_OPTIONS` on 8 GiB hosts; never re-add `onPointerEnter` `ensureMenu()` prewarming on `BookshelfItem`.
  - **A2 Library & Search**: Keep `BookItem`, `BookshelfItem`, `GroupItem`, and `RecentSlide` memoized with atomic transfer progress (`useDirectTransferProgressStore` / `useBookDownloadProgress`), `useCallback`/`useMemo` handlers in `Bookshelf.tsx` & `library/page.tsx`, stateful off-thread `IncrementalWorkGrouper` (`work-grouping.worker.ts` + `workGrouperClient.ts`), `isJunkPlaceholder(raw)` pre-split author filtering (`workGrouping.ts`), and viewport scroll/hover pinning without `pendingRerankCount`, `scrollerScrolledDeep`, or deferred rerank banners (`Product Decision 4`).
  - **A3 Stage 1 Search & TXT Cache**: Keep `(bookHash, TXT_CONVERTER_VERSION)` EPUB caching (`src/utils/txtEpubCache.ts`) feeding `DocumentLoader.open()` (Stage 1 only — preserves EPUB CFI stability), consolidated `library_search.db` (`SEARCH_INDEX_VERSION = 3`) with `runSerializedDbWrite` + batched `50`-section `COMMIT`, `4,096`-bit 2-gram `ngram_bloom` strictly gated on `contains`/`whole-words` with folded length >= 2, and explicit exclusion of `library_search.db*` and `<hash>/search.db*` in `backupService.ts`.
  - **A4 Covers**: Propagate `Book.coverHash`, fetch `?v=<coverHash>&w=320` (`width: 0` in `BookCoverViewer.tsx`), and preserve per-account `readest-covers-v1` `CacheStorage` (2,000 cap) + 6-slot `createCoverQueue` + `(coverHash, width)` keying in `getOrCreateInFlightCoverFetch`.
- **Verification Gates**:
  - `node apps/readest-app/scripts/generate-bookroom-contract.mjs --check`
  - `pnpm exec biome check ...` / `pnpm format:check`
  - `pnpm --filter @readest/readest-app exec tsc --noEmit -p tsconfig.json`
  - `pnpm --filter @readest/readest-app exec vitest run` or `pnpm --filter @readest/readest-app test:pr:web:unit` (note `pnpm test` runs Vitest in interactive watch mode unless `-- --watch=false` is passed; `pnpm test:lua` runs `readest.koplugin` when `luajit` + `busted` are installed; `CI=1` fails hard if missing)
  - `NEXT_TELEMETRY_DISABLED=1 pnpm --filter @readest/readest-app build-web` (`out/sw.js` must exist)

## Agent Skills Map (`.agents/skills/`)

| Skill | Audience | Use When | Path |
| --- | --- | --- | --- |
| `bookroom-reader-setup` | User / Operator | Deploying Web/Tauri/Android/KOReader clients, configuring BookRoom/external sources/AI, or diagnosing sync, COOP/COEP, TXT, or cover issues | [SKILL.md](.agents/skills/bookroom-reader-setup/SKILL.md) |
| `bookroom-reader-dev` | Maintainer | Working on `BookRoom-Reader` code, OpenAPI contract sync, Track A1–A4 invariants, upstream `readest` merges, or `readest.koplugin` tests | [SKILL.md](.agents/skills/bookroom-reader-dev/SKILL.md) |
