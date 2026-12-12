---
name: bookroom-reader-setup
description: Configure, deploy, and troubleshoot BookRoom-Reader clients (self-hosted Web server build, Tauri Desktop, Android, and KOReader plugin), Legado book sources / subscriptions / replace rules, BYO AI/TTS providers, and sync/cache/409 integrity errors. Activate when setting up or diagnosing BookRoom-Reader or readest.koplugin from a user or operator perspective.
---

# BookRoom Reader Setup & Operations

Practical user and operator guide for running **BookRoom-Reader** (`apps/readest-app`) and **KOReader Sync** (`apps/readest.koplugin`) against a self-hosted **BookRoom** (`SRV`) server, with Legado book sources / subscriptions / replace rules served by it.

> Detailed error playbooks and cache/header diagnostics: [troubleshooting-and-sync.md](./references/troubleshooting-and-sync.md)

## 1. Choosing a Client Surface

| Target | Build / Artifact | Server Addressing | Notes |
| --- | --- | --- | --- |
| **Web (self-hosted server)** | `ghcr.io/<repo>` image (`Dockerfile`, `BUILD_STANDALONE=true`), or `pnpm build-web` + `pnpm start-web` from `apps/readest-app` | Configured at `/auth` login; defaults to the serving origin | Next.js **server** build (not a static export): ships the `src/app/api/**` + `src/pages/api/**` proxies and `middleware.ts` COOP/COEP. Service worker lands in `public/sw.js` (served as `/sw.js`, precaches `/offline`) |
| **Desktop (Tauri v2)** | Release `BookRoom_<ver>_<arch>.*` or `pnpm tauri build` | Configured at `/auth` login | Frontend is the static export in `apps/readest-app/out/` (`tauri.conf.json` `frontendDist`). Linux uses CEF runtime (Rust `>= 1.95`); supports local Ollama & Edge TTS directly |
| **Mobile (Android)** | APK (`com.bookroom.reader`) | Configured at `/auth` login | Same static `out/` frontend; requires matching keystore (`ANDROID_KEY_*`) across upgrades |
| **KOReader** | `apps/readest.koplugin` release zip / `build-koplugin.mjs` | Configured in plugin UI | Uses KOSync + BookRoom storage/library sync; rejects `HTTP 409` cleanly without retry loops |

## 2. Building & Running the Web Server

Web is a **Next.js server build**, not a static export (`next.config.mjs` sets `output: 'export'` only when `NEXT_PUBLIC_APP_PLATFORM !== 'web'`, i.e. for Tauri/Android). The server tree is what ships the `/api/{opds,hardcover,notion}` + `/api/{kosync,bookorbit,grimmory}` proxies and the COOP/COEP middleware, so the app must be served by Node — there is no `out/` directory to host for Web.

1. Initialize submodules if building from source: `git submodule update --init --recursive` and `pnpm --filter @readest/readest-app setup-vendors`.
2. Set optional build-time environment overrides in `apps/readest-app/.env.local` (never commit real client secrets):
   - `NEXT_PUBLIC_WORDLENS_CDN_URL` (override WordLens CDN, default `https://cdn.readest.com/wordlens`).
   - `NEXT_PUBLIC_FONTS_BASE_URL` (or `NEXT_PUBLIC_FONT_BASE_URL`) for self-hosted CJK webfont packs.
   - `NEXT_PUBLIC_GOOGLE_WEB_CLIENT_ID` / `NEXT_PUBLIC_MICROSOFT_CLIENT_ID` (required on non-`localhost` Web origins if Google Drive / OneDrive OAuth is used; omitted safely disables those OAuth buttons instead of throwing `redirect_uri_mismatch`).
3. Build and run:
   ```bash
   # Container (the published artifact): ghcr.io/<repo>
   docker build -t bookroom-reader . && docker run -p 3000:3000 bookroom-reader

   # From source
   cd apps/readest-app
   NEXT_TELEMETRY_DISABLED=1 pnpm build-web   # next build --webpack, NODE_OPTIONS=--max-old-space-size=8192
   pnpm start-web                             # next start on PORT (default 3000)
   ```
   The service worker is emitted to `apps/readest-app/public/sw.js` and served as `/sw.js` (precaches `/offline`). `BUILD_STANDALONE=true` switches the output to `.next/standalone`, which is what the image runs (`node apps/readest-app/server.js`). The image also needs `BOOKROOM_SERVER_URL` (default `http://bookroom:8080`): `middleware.ts` verifies the `bookroom_access` cookie against `${BOOKROOM_SERVER_URL}/api/v1/me` for the third-party-library proxy gate.
4. Terminate TLS in front of it (reverse proxy/CDN) but **preserve the app's own isolation headers** rather than overriding them:
   - `Cross-Origin-Opener-Policy: same-origin`
   - `Cross-Origin-Embedder-Policy: require-corp`

   `src/middleware.ts` sets both on every document response; a proxy that strips or replaces them breaks Turso WASM search (`SharedArrayBuffer` unavailable → in-book search finds nothing).

## 3. Signing In & Isolating Remotes (`ADR 0010`)

- **Primary BookRoom Account (`/auth`)**: Signs in via `POST /api/v1/auth/login`. The server address is typed at sign-in and stored per device (`bookroom:server` in local storage); on Web it defaults to the origin serving the build. Tokens refresh proactively via `POST /api/v1/auth/refresh`; because refresh tokens are single-use, a tab that receives `401` re-reads the stored session and adopts a peer tab's rotated `refreshToken` instead of logging out.
- **Multi-Remote Isolation**: Each imported/synced book records a `remote` (`bookroom`, `local`, `webdav`/`gdrive`/`s3`/`onedrive`/`icloud`, `opds:<catalogId>`, `grimmory`, `bookorbit`).
  - Native BookRoom sync only pushes/pulls `remote === 'bookroom'` books.
  - WebDAV/Drive/S3/OneDrive/iCloud backends only sync books belonging to that backend.
  - Client config replicas sync only to BookRoom.

## 4. Configuring Book Sources, Search & AI / Translation

- **Discover (`/discover`)**: the BookRoom catalog plus every enabled Legado book source. Results arrive as a merged work list streamed over SSE; source failures show per-source error chips instead of failing the whole search.
  - Search across all sources from the header bar; narrow with **Search scope** (`All Sources` / `Library Only` / a single source).
  - **Exact** (`Exact match on title or author`) is a per-search toggle that keeps only strong title/author matches, filtering weak "Bucket 0" hits without disabling live reranking.
  - Source tabs drive the Legado explore rules (`kinds`); a source with no explore rules only supports search.
- **Manage Sources (`/sources`)** — reachable from the library menu, the Discover header, or directly:
  - **Book Sources**: paginated list of imported Legado sources; enable/disable individually or in bulk, filter by subscription/enabled state, run a single or batch smoke test with a keyword, inspect/edit name/group/order/explore flag and the raw JSON, run the source's `loginUi` login flow, delete, and import/export Legado JSON.
  - **Subscriptions**: Legado `RuleSub` / bookroom-search subscription URLs (type 0 book sources, 1 subscriptions, 3 replace rules) with refresh interval, silent background update, pre-fetch JS, trusted flag, and "enable newly imported sources by default". Manual **Sync**; on delete choose whether to also drop disabled orphan sources, and optionally prune removed sources on sync.
  - **Replace Rules**: Legado chapter-purification rules applied **server-side when a book is fetched**, so changes take effect on the next **Full Re-scrape** of a serial. The client lists, toggles, imports, exports, and deletes them; the pattern/replacement/scope fields themselves are edited in the imported JSON.
  - These endpoints are **admin only** on the BookRoom server: a non-admin account gets `403` from `/sources`.
- **OPDS catalogs**: independent of the above; gated behind `NEXT_PUBLIC_ENABLE_UPSTREAM_THIRD_PARTY_LIBRARIES=true` and the `bookroom_access` HttpOnly cookie (`src/middleware.ts`).
- **BYO AI Assistant & Translators**:
  - Official `/api/ai/*` server proxy routes were removed (`ADR 0009`). Configure direct **Ollama** (`OllamaProvider`) or **OpenAI-compatible / OpenRouter** endpoints (`OpenRouterProvider`).
  - In production builds (`process.env.NODE_ENV === 'production'`), the **AI** settings tab (`AIPanel`) is disabled in `SettingsDialog.tsx`; configure user-facing BYO OpenAI-compatible/Ollama endpoints under **Settings → Language → Custom Translators** (`LangPanel` → `CustomTranslators` / `CustomTranslatorEditor`).
  - Web builds disable `/api/tts/edge` (use browser speech or Tauri desktop/mobile for Edge TTS).

## 5. Installing `readest.koplugin` (KOReader)

1. Package or copy `apps/readest.koplugin/` into KOReader's `plugins/` folder (built archives are attached to Releases via `apps/readest.koplugin/scripts/build-koplugin.mjs`).
2. Configure your BookRoom server URL and credentials inside the plugin menu.
3. BookRoom handles `/api/sync*`, `/api/storage/*`, and `/kosync/*` seamlessly against your BookRoom account.
