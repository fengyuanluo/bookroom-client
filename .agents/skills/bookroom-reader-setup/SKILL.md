---
name: bookroom-reader-setup
description: Configure, deploy, and troubleshoot BookRoom-Reader clients (BookRoom-hosted static Web PWA, Tauri Desktop, Android, and KOReader plugin), external search/OPDS sources, BYO AI/TTS providers, and sync/cache/409 integrity errors. Activate when setting up or diagnosing BookRoom-Reader or readest.koplugin from a user or operator perspective.
---

# BookRoom Reader Setup & Operations

Practical user and operator guide for deploying **BookRoom-Reader** (`apps/readest-app`) and **KOReader Sync** (`apps/readest.koplugin`) against a self-hosted **BookRoom** (`SRV`) server and optional **bookroom-search** (`BRS`) / OPDS sources.

> Detailed error playbooks and cache/header diagnostics: [troubleshooting-and-sync.md](./references/troubleshooting-and-sync.md)

## 1. Choosing a Client Surface

| Target | Build / Artifact | Server Addressing | Notes |
| --- | --- | --- | --- |
| **Web PWA (BookRoom-hosted)** | `pnpm --filter @readest/readest-app build-web` → `apps/readest-app/out/` | Same-origin (`BOOKROOM_WEB_DIR=/path/to/out`) | Emits `out/sw.js` (`/offline` precache) via `next build --webpack`; requires COOP/COEP headers for Turso WASM search |
| **Web Local Preview** | `pnpm --filter @readest/readest-app start-web` | Serves `out/` on `PORT` (default `3000`) | Runs `apps/readest-app/scripts/serve-web.mjs` with `same-origin` + `require-corp` headers |
| **Desktop (Tauri v2)** | Release `BookRoom_<ver>_<arch>.*` or `pnpm tauri build` | Configured at `/auth` login | Linux uses CEF runtime (Rust `>= 1.95`); supports local Ollama & Edge TTS directly |
| **Mobile (Android)** | APK (`com.bookroom.reader`) | Configured at `/auth` login | Requires matching keystore (`ANDROID_KEY_*`) across upgrades |
| **KOReader** | `apps/readest.koplugin` release zip / `build-koplugin.mjs` | Configured in plugin UI | Uses KOSync + BookRoom storage/library sync; rejects `HTTP 409` cleanly without retry loops |

## 2. Hosting Web Static Export (`out/`)

1. Initialize submodules if building from source: `git submodule update --init --recursive` and `pnpm --filter @readest/readest-app setup-vendors`.
2. Set optional build-time environment overrides in `apps/readest-app/.env.local` (never commit real client secrets):
   - `NEXT_PUBLIC_WORDLENS_CDN_URL` (override WordLens CDN, default `https://cdn.readest.com/wordlens`).
   - `NEXT_PUBLIC_FONTS_BASE_URL` (or `NEXT_PUBLIC_FONT_BASE_URL`) for self-hosted CJK webfont packs.
   - `NEXT_PUBLIC_GOOGLE_WEB_CLIENT_ID` / `NEXT_PUBLIC_MICROSOFT_CLIENT_ID` (required on non-`localhost` Web origins if Google Drive / OneDrive OAuth is used; omitted safely disables those OAuth buttons instead of throwing `redirect_uri_mismatch`).
3. Build static export:
   ```bash
   cd apps/readest-app
   NEXT_TELEMETRY_DISABLED=1 pnpm build-web
   ```
   Verify `out/sw.js` exists alongside `out/index.html` and `out/offline/index.html`.
4. Serve `out/` behind **BookRoom** (`BOOKROOM_WEB_DIR=$PWD/out bookroom serve`) or a reverse proxy ensuring BOTH headers on all origins:
   - `Cross-Origin-Opener-Policy: same-origin`
   - `Cross-Origin-Embedder-Policy: require-corp`

## 3. Signing In & Isolating Remotes (`ADR 0010`)

- **Primary BookRoom Account (`/auth`)**: Signs in via `POST /api/v1/auth/login` (`BOOKROOM_URL` on native, same-origin on Web). Access tokens refresh proactively via `POST /api/v1/auth/refresh`: primary `session.ts` adopts peer-rotated `refreshToken` on `localStorage` collision, while `src/services/bookroom/externalSession.ts` (`INV-3.2①`) serializes external search source refreshes across tabs via `navigator.locks` + CAS.
- **Multi-Remote Isolation**: Each imported/synced book records a `remote` (`bookroom`, `local`, `webdav`/`gdrive`/`s3`/`onedrive`/`icloud`, `opds:<catalogId>`, `grimmory`, `bookorbit`).
  - Native BookRoom sync only pushes/pulls `remote === 'bookroom'` books.
  - WebDAV/Drive/S3/OneDrive/iCloud backends only sync books belonging to that backend.
  - Client config replicas sync only to BookRoom.

## 4. Configuring Search Sources & AI / Translation

- **Primary + External Search (`BRS` / OPDS)**:
  - Primary BookRoom catalog search runs automatically when signed in.
  - Add external `bookroom-search` endpoints or OPDS catalogs in **Settings → Search Sources** (each supports `public`, static `token`, `account`, or primary-`delegated` auth via `SearchSourceAuthMode`, optional proxy routing, and sub-source filtering).
  - Use the **Precision** pill (`bookroom:searchPrecision`) on active search views to filter Bucket-0 noise while keeping live auto-reranking enabled.
- **BYO AI Assistant & Translators**:
  - Official `/api/ai/*` server proxy routes were removed (`ADR 0009`). Configure direct **Ollama** (`OllamaProvider`) or **OpenAI-compatible / OpenRouter** endpoints (`OpenRouterProvider`).
  - In production builds (`process.env.NODE_ENV === 'production'`), the **AI** settings tab (`AIPanel`) is disabled in `SettingsDialog.tsx`; configure user-facing BYO OpenAI-compatible/Ollama endpoints under **Settings → Language → Custom Translators** (`LangPanel` → `CustomTranslators` / `CustomTranslatorEditor`).
  - Web builds disable `/api/tts/edge` (use browser speech or Tauri desktop/mobile for Edge TTS).

## 5. Installing `readest.koplugin` (KOReader)

1. Package or copy `apps/readest.koplugin/` into KOReader's `plugins/` folder (built archives are attached to Releases via `apps/readest.koplugin/scripts/build-koplugin.mjs`).
2. Configure your BookRoom server URL and credentials inside the plugin menu.
3. BookRoom handles `/api/sync*`, `/api/storage/*`, and `/kosync/*` seamlessly against your BookRoom account.
