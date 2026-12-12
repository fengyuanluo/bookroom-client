---
name: bookroom-reader-dev
description: Develop, test, and maintain BookRoom-Reader (Next.js 16 + Tauri v2) and its OpenAPI contract sync, ADR 0009 fork boundaries, Track A1-A4 frontend/search/cache invariants, and readest.koplugin verification. Activate when editing BookRoom-Reader, syncing OpenAPI types from BookRoom/bookroom-search, or preparing upstream readest merges.
---

# BookRoom Reader Developer & Fork Guide

Engineering playbook for maintaining **BookRoom-Reader** (`apps/readest-app`, `apps/readest.koplugin`) above upstream Readest `4a2a7b43b`.

> Detailed Track A1–A4 architecture & invariant checklists: [track-a-and-contract-invariants.md](./references/track-a-and-contract-invariants.md)

## 1. Fork Hygiene & Strict Boundaries (`ADR 0009`)

1. **Docs & Rules Placement**: Keep BookRoom fork rules at repo root (`AGENTS.md`, `BOOKROOM.md`, `.agents/skills/`). **Do not** overwrite upstream `apps/readest-app/AGENTS.md`, `apps/readest-app/CLAUDE.md`, or `apps/readest-app/.claude/`.
2. **Never Delete Retained Features**:
   - AI Assistant / `Reedy` (`OllamaProvider`, `OpenRouterProvider`, `Notebook` `AIAssistant`, `AgentThread.tsx`)
   - `apps/readest.koplugin/` (KOReader sync/LocalSend/stats plugin)
   - `src-tauri/src/macos/safari_auth.rs` (`auth_with_safari`) & `src-tauri/src/media_proxy.rs` (`get_media_file_url`)
   - `apps/readest-app/src/services/nodeAppService.ts`
   - All 7 reader connectors (`BookOrbit`, `Grimmory`, `Hardcover`, `Pagebound`, `Readwise`, `Notion`, `Obsidian`)
   - `react-window` (`FontDropDown.tsx`) & `virtua` (`AgentThread.tsx`)
   - Upstream tests (keep untouched unless explicitly tasked; the aggregator-era `multiSourceSearch.test.tsx` / `useServerBookSearch*.test.tsx` are gone with `40ee4fafc`, so do not resurrect them)
3. **Hard-Fork Surface (`BOOKROOM.md`)**: Server auth lives in `src/services/bookroom/session.ts` (`/api/v1/auth/*`); the native API client (library, storage, covers) is `src/services/bookroom/api.ts`. Discovery search, Legado book sources / subscriptions / replace rules (summary listing with sort/group/filter, batch actions, group management, import preview + commit, check SSE) live in `src/services/bookroom/discoverApi.ts` (server-executed); user-facing error text comes only from `src/services/bookroom/friendlyError.ts` (never render raw upstream errors). The Legado-parity pages (`/discover`, `/discover/show`, `/search`, `/book`, `/sources`, `/sources/edit`, `/sources/subs`, `/sources/replace`, `/sources/replace/edit`) re-create 阅读Sigma (legado-E, GPL-3.0) screens with shared parts in `src/components/legado/`; files porting legado layouts/strings carry a source header, and i18n keys reuse legado's English text (`scripts/i18n-fill.mjs --glossary <legado tsv>` fills zh-CN/zh-TW from legado and machine-translates the rest). Local-vs-remote dedup helpers are in `src/services/bookroom/unifiedSearch.ts`. There is **no** client-side `services/search/` aggregator or `externalClient`/`externalSession` any more (`40ee4fafc` purged them) — do not reintroduce one, and do not look for search-source config in Settings.

## 2. OpenAPI Contract Workflow (`generate:api` / `check:api`)

`apps/readest-app/src/services/bookroom/contract.gen.ts` is generated from `../BookRoom/api/openapi.yaml` (`BOOKROOM_SRV_OPENAPI`) and `../bookroom-search/api/openapi.yaml` (`BOOKROOM_BRS_OPENAPI`).

```bash
# Check for OpenAPI drift (CI / pre-commit gate)
pnpm --filter @readest/readest-app check:api

# Regenerate contract.gen.ts after Go API changes
pnpm --filter @readest/readest-app generate:api
```

- Root `biome.json` excludes `!apps/readest-app/src/services/bookroom/contract.gen.ts` in both `formatter.includes` and `linter.includes`. Never re-run `biome format --write` against `contract.gen.ts` or hand-edit it.

## 3. Core Verification Commands

```bash
# TypeScript + Biome lint/format (from repo root or apps/readest-app)
pnpm --filter @readest/readest-app exec tsc --noEmit -p tsconfig.json
pnpm exec biome check <changed-files-excluding-contract.gen.ts>
pnpm format:check

# Unit tests (Vitest)
pnpm --filter @readest/readest-app exec vitest run <test-files>

# KOReader plugin LuaJIT specs (soft-skips locally without luajit/busted; fails in CI=1)
pnpm test:lua
pnpm lint:lua

# Web build (server output, not a static export): emits the service worker at public/sw.js
# Use >= 8 GiB RAM with NODE_OPTIONS=--max-old-space-size=8192; `next build --webpack` is required for @serwist/next
NEXT_TELEMETRY_DISABLED=1 pnpm --filter @readest/readest-app build-web
ls -lh apps/readest-app/public/sw.js   # served as /sw.js; nothing is emitted to out/ for Web
```

## 4. Upstream & Cross-Repo Invariants

- **Author Work-Key Parity (`INV-2.4`)**: The Go-side work-key norm lives in `bookroom-sdk` (`NormalizeAuthorForMatchWithLang`), which checks junk placeholders **before** splitting author segments so `'N/A'` does not split on `/` into `'a|n'`. The client-side aggregator that mirrored it (`src/services/search/workGrouping.ts` + `golden_vectors.json`) was deleted in `40ee4fafc` along with client-side work grouping; dedup now happens server-side on merged `DiscoverWork` keys. If a client-side work key is ever reintroduced, it must re-derive the same norm and re-add parity fixtures rather than re-adding the deleted module.
- **`HTTP 409` Integrity Conflicts (`INV-2.1`)**: Preserve `isUploadIntegrityConflictError` (`src/utils/uploadErrors.ts`) so `transferManager.ts` and `syncbooks.lua` treat server content-hash `409` responses as non-retryable.
- **`next build --webpack`**: Required by `build-web` (`apps/readest-app/package.json`) because `@serwist/next` only hooks webpack in Next 16; keep `experimental.webpackMemoryOptimizations: true` in `next.config.mjs`.
- **Web is a server build, not a static export**: `next.config.mjs` sets `output: 'export'` only when `NEXT_PUBLIC_APP_PLATFORM !== 'web'` (Tauri/Android, consumed via `tauri.conf.json` `frontendDist: ../out`). Web keeps the Next server so `src/app/api/**`, `src/pages/api/**` and `src/middleware.ts` (COOP/COEP, proxy gating) exist; `BUILD_STANDALONE=true` (Dockerfile) emits `.next/standalone`. Never gate a Web feature on a prebuilt `out/` tree — it is not produced for `NEXT_PUBLIC_APP_PLATFORM=web`.
